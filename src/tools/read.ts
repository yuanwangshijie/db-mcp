import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ROWS_LIMIT, type Config } from "../config.js";
import type { Registry } from "../registry.js";
import { checkReadonlySql, errorMessage, fitJson, fitRows, text } from "../util.js";

export const connectionParam = z
  .string()
  .min(1)
  .describe("连接名（DB_<名称>_* 中的小写名称，必填）；不确定时先调用 db_list_connections");

const paramsParam = z
  .array(z.unknown())
  .optional()
  .describe("参数化查询参数；postgres 用 $1/$2 占位，mysql/redis 用 ? 占位");

export function registerReadTools(server: McpServer, registry: Registry, cfg: Config): void {
  server.registerTool(
    "db_list_connections",
    {
      title: "列出数据库连接",
      description:
        "列出已配置的数据库连接（名称、类型、host:port、库名、认证方式、是否走 SSH 隧道、是否可写）。所有业务工具的 connection 参数取这里的名称；这是唯一不需要 connection 参数的工具。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      text(
        fitJson(
          {
            usage: "其他工具的 connection 传连接名（必填）；postgres / mysql 用 SQL 工具，redis 用 db_redis_* 工具",
            allowWrite: cfg.allowWrite,
            maxRows: cfg.maxRows,
            connections: registry.list(),
          },
          cfg.maxOutputBytes,
        ),
      ),
  );

  server.registerTool(
    "db_probe",
    {
      title: "探测数据库连接",
      description: "实时探活：建立数据库连接并返回服务端版本（postgres/mysql 返回 version()，redis 返回 PING 与 redis_version）。",
      inputSchema: { connection: connectionParam },
      annotations: { readOnlyHint: true },
    },
    async ({ connection }) => {
      try {
        const target = registry.resolve(connection);
        const probe = await target.client.probe();
        return text(fitJson({ connection: target.connection, ...probe }, cfg.maxOutputBytes));
      } catch (error) {
        return text(`探测失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_query",
    {
      title: "执行只读 SQL 查询",
      description:
        "在 postgres / mysql 连接上执行只读查询（仅允许 SELECT / WITH / SHOW / EXPLAIN / DESCRIBE，单条语句），" +
        "在只读事务中执行，受超时与行数上限限制；返回 rows、rowCount、truncated、elapsedMs。" +
        "需要写操作或事务请使用 db_execute / db_transaction（需可写模式）。",
      inputSchema: {
        connection: connectionParam,
        sql: z.string().min(1).describe("只读 SQL 语句"),
        params: paramsParam,
        maxRows: z
          .number()
          .int()
          .min(1)
          .max(MAX_ROWS_LIMIT)
          .optional()
          .describe(`最多返回行数（1~${MAX_ROWS_LIMIT}），默认 ${cfg.maxRows}`),
        timeoutMs: z.number().int().min(1000).max(600000).optional().describe("语句超时毫秒数，默认用连接配置"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ connection, sql, params, maxRows, timeoutMs }) => {
      try {
        const target = registry.resolveSql(connection, "db_query");
        const kind = checkReadonlySql(sql, cfg.allowWrite);
        const limit = maxRows ?? cfg.maxRows;
        const result = await target.client.query(sql, { params, maxRows: limit, timeoutMs, kind });
        const payload = fitRows(
          {
            connection: target.connection,
            type: target.entry.type,
            elapsedMs: result.elapsedMs,
            maxRows: limit,
          },
          result.rows,
          cfg.maxOutputBytes,
        );
        if (result.truncated) payload.truncated = true;
        return text(fitJson(payload, cfg.maxOutputBytes));
      } catch (error) {
        return text(`查询失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_explain",
    {
      title: "查看 SQL 执行计划",
      description:
        "对只读 SQL 执行 EXPLAIN 返回执行计划（postgres / mysql）。analyze=true 时使用 EXPLAIN ANALYZE 真实执行（仅允许只读语句）。",
      inputSchema: {
        connection: connectionParam,
        sql: z.string().min(1).describe("要分析的只读 SQL 语句"),
        analyze: z.boolean().optional().describe("是否使用 EXPLAIN ANALYZE 真实执行，默认 false"),
        params: paramsParam,
      },
      annotations: { readOnlyHint: true, destructiveHint: true },
    },
    async ({ connection, sql, analyze, params }) => {
      try {
        const target = registry.resolveSql(connection, "db_explain");
        checkReadonlySql(sql, cfg.allowWrite);
        const trimmed = sql.trim().replace(/;+\s*$/, "");
        const explainSql = `EXPLAIN${analyze ? " ANALYZE" : ""} ${trimmed}`;
        const result = await target.client.query(explainSql, { params, maxRows: cfg.maxRows, kind: "direct" });
        const payload = fitRows(
          { connection: target.connection, type: target.entry.type, analyze: Boolean(analyze), elapsedMs: result.elapsedMs },
          result.rows,
          cfg.maxOutputBytes,
        );
        return text(fitJson(payload, cfg.maxOutputBytes));
      } catch (error) {
        return text(`分析失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_list_databases",
    {
      title: "列出数据库",
      description: "列出 postgres / mysql 连接上的数据库（库 / schema 列表），用于定位可查询的库。",
      inputSchema: { connection: connectionParam },
      annotations: { readOnlyHint: true },
    },
    async ({ connection }) => {
      try {
        const target = registry.resolveSql(connection, "db_list_databases");
        const databases = await target.client.listDatabases();
        return text(fitJson({ connection: target.connection, count: databases.length, databases }, cfg.maxOutputBytes));
      } catch (error) {
        return text(`列出数据库失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_list_schemas",
    {
      title: "列出 schema",
      description: "列出 postgres 连接的 schema（mysql 返回当前库名）。",
      inputSchema: { connection: connectionParam },
      annotations: { readOnlyHint: true },
    },
    async ({ connection }) => {
      try {
        const target = registry.resolveSql(connection, "db_list_schemas");
        const schemas = await target.client.listSchemas();
        return text(fitJson({ connection: target.connection, count: schemas.length, schemas }, cfg.maxOutputBytes));
      } catch (error) {
        return text(`列出 schema 失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_list_tables",
    {
      title: "列出表",
      description: "列出 postgres / mysql 连接上指定 schema（或库）的表与视图，以及行数估算。支持 pattern 模糊过滤（如 user% 或包含 user 的名称）。",
      inputSchema: {
        connection: connectionParam,
        schema: z.string().optional().describe("postgres 的 schema 或 mysql 的库名；省略用连接配置的 schema / 当前库"),
        pattern: z.string().optional().describe("表名匹配模式，支持 % 通配；不含 % 时按包含匹配"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ connection, schema, pattern }) => {
      try {
        const target = registry.resolveSql(connection, "db_list_tables");
        const tables = await target.client.listTables(schema, pattern);
        return text(fitJson({ connection: target.connection, count: tables.length, tables }, cfg.maxOutputBytes));
      } catch (error) {
        return text(`列出表失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "db_describe_table",
    {
      title: "查看表结构",
      description: "查看 postgres / mysql 指定表的列（类型、可空、默认值、注释）、主键、索引与外键。",
      inputSchema: {
        connection: connectionParam,
        table: z.string().min(1).describe("表名"),
        schema: z.string().optional().describe("postgres 的 schema 或 mysql 的库名；省略用默认"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ connection, table, schema }) => {
      try {
        const target = registry.resolveSql(connection, "db_describe_table");
        const description = await target.client.describeTable(table, schema);
        return text(fitJson({ connection: target.connection, ...description }, cfg.maxOutputBytes));
      } catch (error) {
        return text(`查看表结构失败：${errorMessage(error)}`);
      }
    },
  );
}
