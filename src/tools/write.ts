import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { isBlockedRedisCommand } from "../db/redis.js";
import type { Registry } from "../registry.js";
import { errorMessage, fitJson, guardWrite, text } from "../util.js";
import { connectionParam } from "./read.js";

const paramsParam = z
  .array(z.unknown())
  .optional()
  .describe("参数化语句参数；postgres 用 $1/$2 占位，mysql 用 ? 占位");

function isTrue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return String(value).trim().toLowerCase() === "true";
}

export function registerWriteTools(server: McpServer, registry: Registry, cfg: Config): void {
  server.registerTool(
    "db_execute",
    {
      title: "执行写 SQL",
      description:
        "在 postgres / mysql 连接上执行写语句（INSERT/UPDATE/DELETE/DDL，支持多语句，postgres 支持 RETURNING）。" +
        "写操作，必须显式传 confirm=true；执行前请确认目标连接、SQL 与影响范围。多语句不做隐式事务。",
      inputSchema: {
        connection: connectionParam,
        sql: z.string().min(1).describe("要执行的 SQL 语句，多条语句用分号分隔（仅无 params 时支持多语句）"),
        params: paramsParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ connection, sql, params, confirm }) => {
      try {
        guardWrite(cfg, "db_execute");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认目标连接、SQL 与影响范围。");
        }
        const target = registry.resolveSql(connection, "db_execute");
        const result = await target.client.execute(sql, params, cfg.maxRows);
        return text(
          fitJson({ connection: target.connection, executed: true, ...result }, cfg.maxOutputBytes),
        );
      } catch (error) {
        return text(`执行失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_transaction",
    {
      title: "执行 SQL 事务",
      description:
        "在 postgres / mysql 连接上以单事务顺序执行多条语句：全部成功提交，任一失败自动回滚并返回失败序号。" +
        "写操作，必须显式传 confirm=true；执行前请确认目标连接与全部语句。",
      inputSchema: {
        connection: connectionParam,
        statements: z
          .array(
            z.object({
              sql: z.string().min(1).describe("单条 SQL 语句"),
              params: z.array(z.unknown()).optional().describe("该语句的参数"),
            }),
          )
          .min(1)
          .max(200)
          .describe("按顺序执行的语句列表（每条应为单条语句）"),
        timeoutMs: z.number().int().min(1000).max(600000).optional().describe("单条语句超时毫秒数"),
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ connection, statements, timeoutMs, confirm }) => {
      try {
        guardWrite(cfg, "db_transaction");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认目标连接与事务内的全部语句。");
        }
        const target = registry.resolveSql(connection, "db_transaction");
        const result = await target.client.transaction(statements, timeoutMs);
        return text(
          fitJson({ connection: target.connection, committed: true, ...result }, cfg.maxOutputBytes),
        );
      } catch (error) {
        return text(`事务失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_redis_batch",
    {
      title: "批量执行 Redis 命令",
      description:
        "在 redis 连接上通过 MULTI/EXEC 原子执行一组命令（commands 每项为 [命令名, 参数...]），返回每条结果。" +
        "写操作，必须显式传 confirm=true；阻塞类命令（SUBSCRIBE/MONITOR 等）始终拒绝。",
      inputSchema: {
        connection: connectionParam,
        commands: z
          .array(z.array(z.string()).min(1))
          .min(1)
          .max(500)
          .describe("命令列表，如 [[\"SET\",\"k\",\"v\"],[\"EXPIRE\",\"k\",\"60\"]]"),
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ connection, commands, confirm }) => {
      try {
        guardWrite(cfg, "db_redis_batch");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认目标连接与命令列表。");
        }
        for (const parts of commands) {
          if (isBlockedRedisCommand(parts[0] ?? "")) {
            return text(`命令 ${String(parts[0]).toUpperCase()} 会阻塞连接或持续推送数据，已禁止执行`);
          }
        }
        const target = registry.resolveRedis(connection, "db_redis_batch");
        const results = await target.client.batch(commands);
        return text(
          fitJson({ connection: target.connection, executed: true, count: results.length, results }, cfg.maxOutputBytes),
        );
      } catch (error) {
        return text(`批量执行失败：${errorMessage(error)}`);
      }
    },
  );
}
