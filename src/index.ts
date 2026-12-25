#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { runDoctor } from "./doctor.js";
import { Registry } from "./registry.js";
import { registerTools } from "./tools/index.js";

const INSTRUCTIONS = [
  "本服务访问多个数据库连接（PostgreSQL / MySQL / Redis），所有业务工具都必须传 connection（连接名，必填），不确定时先调用 db_list_connections。",
  "SQL 连接（postgres / mysql）使用 db_query / db_explain / db_list_* / db_describe_table；Redis 连接使用 db_redis_scan / db_redis_command。",
  "排查顺序：db_list_connections → db_list_tables → db_describe_table → db_query；Redis：db_redis_scan → db_redis_command。",
  "只读模式（默认）：db_query 仅允许只读语句并在只读事务中执行；Redis 仅允许只读命令。",
  "权限只有两级：只读（默认，只注册只读工具）与可写（DB_ALLOW_WRITE=true，管理员级别，注册全部写工具并自动允许所有操作）。",
].join("\n");

function log(...args: unknown[]): void {
  console.error("[db-mcp]", ...args);
}

async function main(): Promise<void> {
  if (process.argv[2] === "doctor") {
    await runDoctor();
    return;
  }

  const cfg = loadConfig();
  const registry = new Registry(cfg);

  const server = new McpServer({ name: "db", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerTools(server, registry, cfg);

  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    void registry.closeAll().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 16 * 1024 * 1024 }));
  log(
    `ready -> ${cfg.connections.map((item) => `${item.name}(${item.type}:${item.host}:${item.port})`).join(", ")} write=${cfg.allowWrite ? "on" : "off"}`,
  );
}

main().catch((error: unknown) => {
  log("启动失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});
