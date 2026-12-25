import type { Config, DbType } from "../config.js";
import type { ReadonlyKind } from "../util.js";

export type ProbeResult = {
  type: DbType;
  version: string;
  detail?: string;
};

export type QueryResult = {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
};

export type StatementResult = {
  index: number;
  command?: string;
  affectedRows: number | null;
  insertId: string | number | null;
  rows?: Record<string, unknown>[];
  rowsTruncated?: boolean;
};

export type ExecuteResult = {
  results: StatementResult[];
};

export type Statement = { sql: string; params?: unknown[] };

export type TransactionResult = {
  results: StatementResult[];
  elapsedMs: number;
};

export type TableInfo = {
  schema: string;
  name: string;
  type: string;
  estimatedRows: number | null;
};

export type TableDescription = {
  schema: string;
  table: string;
  columns: Record<string, unknown>[];
  primaryKey: string[];
  indexes: Record<string, unknown>[];
  foreignKeys: Record<string, unknown>[];
};

export interface SqlClient {
  readonly kind: "sql";
  readonly type: DbType;
  readonly name: string;
  probe(): Promise<ProbeResult>;
  close(): Promise<void>;
  query(
    sql: string,
    opts: { params?: unknown[]; maxRows: number; timeoutMs?: number; kind: ReadonlyKind },
  ): Promise<QueryResult>;
  execute(sql: string, params?: unknown[], maxRows?: number, timeoutMs?: number): Promise<ExecuteResult>;
  transaction(statements: Statement[], timeoutMs?: number): Promise<TransactionResult>;
  listDatabases(): Promise<string[]>;
  listSchemas(): Promise<string[]>;
  listTables(schema?: string, pattern?: string): Promise<TableInfo[]>;
  describeTable(table: string, schema?: string): Promise<TableDescription>;
}

export type ScanResult = {
  cursor: string;
  done: boolean;
  keys: string[];
};

export type BatchResult = {
  index: number;
  command: string;
  ok: boolean;
  result?: unknown;
  error?: string;
};

export interface RedisClient {
  readonly kind: "redis";
  readonly type: "redis";
  readonly name: string;
  probe(): Promise<ProbeResult>;
  close(): Promise<void>;
  scan(opts: { match?: string; type?: string; cursor?: string; count?: number }): Promise<ScanResult>;
  command(command: string, args: string[]): Promise<unknown>;
  batch(commands: string[][]): Promise<BatchResult[]>;
}

export type DbClient = SqlClient | RedisClient;

export function isSqlClient(client: DbClient): client is SqlClient {
  return client.kind === "sql";
}

export function isRedisClient(client: DbClient): client is RedisClient {
  return client.kind === "redis";
}

export type ClientFactory = (config: Config) => DbClient | Promise<DbClient>;
