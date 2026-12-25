import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { isBlockedRedisCommand, isDangerousRedisReadCommand, isReadonlyRedisCommand } from "../db/redis.js";
import type { Registry } from "../registry.js";
import { errorMessage, fitJson, text } from "../util.js";
import { connectionParam } from "./read.js";

export function registerRedisTools(server: McpServer, registry: Registry, cfg: Config): void {
  server.registerTool(
    "db_redis_scan",
    {
      title: "扫描 Redis 键",
      description:
        "使用 SCAN 游标分页遍历键（不阻塞 Redis）。返回 keys、cursor、done；未完成时把 cursor 作为下次调用的 cursor 继续翻页。",
      inputSchema: {
        connection: connectionParam,
        match: z.string().optional().describe("键匹配模式，如 user:*"),
        type: z.string().optional().describe("按键类型过滤（Redis 6+）：string / hash / list / set / zset / stream"),
        cursor: z.string().optional().describe("游标，默认 0"),
        count: z.number().int().min(1).max(1000).optional().describe("每次扫描建议数量，默认 100"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ connection, match, type, cursor, count }) => {
      try {
        const target = registry.resolveRedis(connection, "db_redis_scan");
        const result = await target.client.scan({ match, type, cursor: cursor ?? "0", count: count ?? 100 });
        return text(
          fitJson(
            { connection: target.connection, ...result, nextCursor: result.cursor, done: result.done },
            cfg.maxOutputBytes,
          ),
        );
      } catch (error) {
        return text(`扫描失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_redis_command",
    {
      title: "执行 Redis 命令",
      description:
        "在 redis 连接上执行单条命令。只读模式仅允许只读命令（GET/HGETALL/LRANGE/SCAN/INFO 等）；" +
        "可写模式自动允许所有命令。SUBSCRIBE/MONITOR 等阻塞命令始终拒绝。" +
        "command 可写命令名（如 HGETALL），多词命令可写 'CONFIG GET' 或 command='CONFIG' + args=['GET','maxmemory']。",
      inputSchema: {
        connection: connectionParam,
        command: z.string().min(1).describe("Redis 命令名，如 GET / HGETALL / SET"),
        args: z.array(z.union([z.string(), z.number()])).optional().describe("命令参数列表"),
        allowDangerous: z
          .boolean()
          .optional()
          .describe("显式允许 KEYS、HGETALL、大范围读取等可能阻塞或返回大量数据的命令"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ connection, command, args, allowDangerous }) => {
      try {
        const target = registry.resolveRedis(connection, "db_redis_command");
        const argList = (args ?? []).map((item) => String(item));
        const parts = command.trim().split(/\s+/).filter(Boolean);
        const head = parts[0] ?? "";
        if (!head) return text("命令不能为空");
        if (isBlockedRedisCommand(head)) {
          return text(`命令 ${head.toUpperCase()} 会阻塞连接或持续推送数据，已禁止执行`);
        }
        const effectiveArgs = [...parts.slice(1), ...argList];
        if (isDangerousRedisReadCommand(head, effectiveArgs) && allowDangerous !== true) {
          return text(
            `命令 ${head.toUpperCase()} 可能阻塞 Redis 或返回大量数据；请缩小范围或改用 SCAN/HSCAN/SSCAN。确认执行时传 allowDangerous=true`,
          );
        }
        const readonly = isReadonlyRedisCommand(head, effectiveArgs);
        if (!cfg.allowWrite) {
          if (!readonly) {
            return text(
              `只读模式不允许执行 ${head.toUpperCase()}；如确需写入请设置 DB_ALLOW_WRITE=true 后重启服务`,
            );
          }
        }
        const result = await target.client.command(command, argList);
        return text(
          fitJson(
            {
              connection: target.connection,
              command: [command.trim(), ...argList].join(" "),
              readonly,
              result,
            },
            cfg.maxOutputBytes,
          ),
        );
      } catch (error) {
        return text(`执行失败：${errorMessage(error)}`);
      }
    },
  );
}
