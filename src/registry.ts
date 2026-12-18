import type { Config, ConnectionEntry, DbType } from "./config.js";
import { MysqlClient } from "./db/mysql.js";
import { PostgresClient } from "./db/postgres.js";
import { RedisConnection } from "./db/redis.js";
import type { DbClient, RedisClient, SqlClient } from "./db/types.js";

export type Target = {
  connection: string;
  entry: ConnectionEntry;
  client: DbClient;
};

type Entry = { cfg: ConnectionEntry; client: DbClient };

function createClient(entry: ConnectionEntry, cfg: Config): DbClient {
  if (entry.type === "postgres") return new PostgresClient(entry, cfg);
  if (entry.type === "mysql") return new MysqlClient(entry, cfg);
  return new RedisConnection(entry, cfg);
}

export class Registry {
  private entries: Entry[];

  constructor(private readonly config: Config) {
    this.entries = config.connections.map((cfg) => ({
      cfg,
      client: createClient(cfg, config),
    }));
  }

  private describe(): string {
    return this.entries.map((entry) => `${entry.cfg.name}(${entry.cfg.type})`).join(", ");
  }

  list(): {
    name: string;
    type: DbType;
    host: string;
    port: number;
    database: string | null;
    schema: string | null;
    redisDb: number | null;
    auth: "password" | "none";
    tunnel: boolean;
    allowWrite: boolean;
    timeoutMs: number;
  }[] {
    return this.entries.map((entry) => ({
      name: entry.cfg.name,
      type: entry.cfg.type,
      host: entry.cfg.host,
      port: entry.cfg.port,
      database: entry.cfg.database ?? null,
      schema: entry.cfg.schema ?? null,
      redisDb: entry.cfg.type === "redis" ? entry.cfg.redisDb : null,
      auth: entry.cfg.password ? "password" : "none",
      tunnel: Boolean(entry.cfg.ssh),
      allowWrite: this.config.allowWrite,
      timeoutMs: entry.cfg.timeoutMs,
    }));
  }

  // 所有业务工具都必须显式传 connection
  resolve(input: string | undefined): Target {
    const raw = input?.trim().toLowerCase();
    if (!raw) {
      throw new Error(`必须传 connection（连接名）。可选：${this.describe()}`);
    }
    const entry = this.entries.find((item) => item.cfg.name === raw);
    if (!entry) {
      throw new Error(`未知的连接 "${input}"。已配置：${this.describe()}`);
    }
    return { connection: entry.cfg.name, entry: entry.cfg, client: entry.client };
  }

  resolveSql(input: string | undefined, tool: string): { connection: string; entry: ConnectionEntry; client: SqlClient } {
    const target = this.resolve(input);
    if (target.client.kind !== "sql") {
      throw new Error(`${tool} 不支持 ${target.client.type} 连接，${tool} 仅支持 postgres / mysql`);
    }
    return { connection: target.connection, entry: target.entry, client: target.client };
  }

  resolveRedis(input: string | undefined, tool: string): { connection: string; entry: ConnectionEntry; client: RedisClient } {
    const target = this.resolve(input);
    if (target.client.kind !== "redis") {
      throw new Error(`${tool} 不支持 ${target.client.type} 连接，${tool} 仅支持 redis`);
    }
    return { connection: target.connection, entry: target.entry, client: target.client };
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(this.entries.map((entry) => entry.client.close()));
  }
}
