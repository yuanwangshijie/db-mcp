import pg from "pg";
import Cursor from "pg-cursor";
import type { Config, ConnectionEntry } from "../config.js";
import { Endpoint } from "../ssh-tunnel.js";
import { normalizeRows, splitSqlStatements } from "../util.js";
import type {
  ExecuteResult,
  ProbeResult,
  QueryResult,
  SqlClient,
  Statement,
  StatementResult,
  TableDescription,
  TableInfo,
  TransactionResult,
} from "./types.js";

const { Pool } = pg;

function likePattern(pattern?: string): string {
  const raw = pattern?.trim();
  if (!raw) return "%";
  return raw.includes("%") || raw.includes("_") ? raw : `%${raw}%`;
}

export class PostgresClient implements SqlClient {
  readonly kind = "sql" as const;
  readonly type = "postgres" as const;
  readonly name: string;
  private pool?: pg.Pool;
  private creating?: Promise<pg.Pool>;
  private endpoint: Endpoint;
  private readonly cfg: Config;
  private readonly entry: ConnectionEntry;

  constructor(entry: ConnectionEntry, cfg: Config) {
    this.entry = entry;
    this.cfg = cfg;
    this.name = entry.name;
    this.endpoint = new Endpoint(entry);
  }

  private async getPool(): Promise<pg.Pool> {
    if (this.pool) return this.pool;
    if (this.creating) return this.creating;
    const promise = (async () => {
      const addr = await this.endpoint.address();
      const pool = new Pool({
        host: addr.host,
        port: addr.port,
        user: this.entry.username,
        password: this.entry.password,
        database: this.entry.database,
        ssl: this.entry.ssl ? { rejectUnauthorized: true, ca: this.entry.sslCa } : undefined,
        max: this.entry.poolMax,
        connectionTimeoutMillis: this.entry.timeoutMs,
        idleTimeoutMillis: 30000,
        application_name: "db-mcp",
      });
      pool.on("error", () => undefined);
      this.pool = pool;
      return pool;
    })();
    this.creating = promise;
    try {
      return await promise;
    } finally {
      if (this.creating === promise) this.creating = undefined;
    }
  }

  async probe(): Promise<ProbeResult> {
    const pool = await this.getPool();
    const result = await pool.query("SELECT version() AS version");
    const version = String(result.rows[0]?.version ?? "unknown");
    return { type: "postgres", version };
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    if (pool) {
      try {
        await pool.end();
      } catch {
        // ignore
      }
    }
    this.endpoint.close();
  }

  private async helperRows(sql: string, params: unknown[] = [], maxRows = this.cfg.maxRows): Promise<Record<string, unknown>[]> {
    const pool = await this.getPool();
    const result = await pool.query(sql, params);
    const rows = normalizeRows(result.rows);
    return rows.slice(0, maxRows);
  }

  async query(
    sql: string,
    opts: { params?: unknown[]; maxRows: number; timeoutMs?: number; kind: "cursor" | "direct" },
  ): Promise<QueryResult> {
    const pool = await this.getPool();
    const client = await pool.connect();
    const timeoutMs = opts.timeoutMs ?? this.entry.timeoutMs;
    const started = Date.now();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
      await client.query(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);

      let rawRows: unknown[] = [];
      let truncated = false;
      const params = opts.params ?? [];

      if (opts.kind === "cursor") {
        const cursor = new Cursor(sql, params as never[]);
        client.query(cursor as never);
        rawRows = await cursor.read(opts.maxRows + 1);
        await cursor.close();
      } else {
        const result = await client.query(sql, params);
        rawRows = result.rows ?? [];
      }

      if (rawRows.length > opts.maxRows) {
        truncated = true;
        rawRows = rawRows.slice(0, opts.maxRows);
      }
      await client.query("ROLLBACK");

      const rows = normalizeRows(rawRows);
      return { rows, rowCount: rows.length, truncated, elapsedMs: Date.now() - started };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private mapResult(result: pg.QueryResult, index: number, maxRows: number): StatementResult {
    const rows = normalizeRows(result.rows ?? []);
    const truncated = rows.length > maxRows;
    const out: StatementResult = {
      index,
      command: result.command,
      affectedRows: result.rowCount ?? null,
      insertId: null,
    };
    if (rows.length > 0) {
      out.rows = rows.slice(0, maxRows);
      if (truncated) out.rowsTruncated = true;
    }
    return out;
  }

  async execute(
    sql: string,
    params?: unknown[],
    maxRows = this.cfg.maxRows,
    timeoutMs = this.entry.timeoutMs,
  ): Promise<ExecuteResult> {
    const pool = await this.getPool();
    const client = await pool.connect();
    let releaseError: Error | undefined;
    try {
      const timeout = Math.max(1, Math.floor(timeoutMs));
      await client.query(`SET statement_timeout = ${timeout}`);
      await client.query(`SET lock_timeout = ${timeout}`);
      const hasParams = Boolean(params && params.length > 0);
      const count = splitSqlStatements(sql).length;
      if (hasParams) {
        if (count > 1) throw new Error("带 params 参数时只支持单条 SQL 语句");
        const result = await client.query(sql, params);
        return { results: [this.mapResult(result, 0, maxRows)] };
      }
      const result = await client.query(sql);
      const list = Array.isArray(result) ? result : [result];
      return { results: list.map((item, index) => this.mapResult(item, index, maxRows)) };
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      try {
        await client.query("ROLLBACK");
        await client.query("RESET statement_timeout");
        await client.query("RESET lock_timeout");
      } catch (error) {
        releaseError ??= error instanceof Error ? error : new Error(String(error));
      }
      client.release(releaseError);
    }
  }

  async transaction(statements: Statement[], timeoutMs?: number): Promise<TransactionResult> {
    const pool = await this.getPool();
    const client = await pool.connect();
    const started = Date.now();
    const results: StatementResult[] = [];
    const effectiveTimeout = Math.max(1, Math.floor(timeoutMs ?? this.entry.timeoutMs));
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${effectiveTimeout}`);
      await client.query(`SET LOCAL lock_timeout = ${effectiveTimeout}`);
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i];
        const result = await client.query(stmt.sql, stmt.params ?? []);
        results.push(this.mapResult(result, i, this.cfg.maxRows));
      }
      await client.query("COMMIT");
      return { results, elapsedMs: Date.now() - started };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`事务已回滚（第 ${results.length + 1} 条语句执行失败）：${message}`);
    } finally {
      client.release();
    }
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.helperRows(
      "SELECT datname AS name FROM pg_database WHERE datistemplate = false ORDER BY datname",
      [],
      10000,
    );
    return rows.map((row) => String(row.name));
  }

  async listSchemas(): Promise<string[]> {
    const rows = await this.helperRows(
      "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg\\_%' AND schema_name <> 'information_schema' ORDER BY schema_name",
      [],
      10000,
    );
    return rows.map((row) => String(row.schema_name));
  }

  async listTables(schema?: string, pattern?: string): Promise<TableInfo[]> {
    const ns = schema?.trim() || this.entry.schema || "public";
    const rows = await this.helperRows(
      [
        "SELECT n.nspname AS schema, c.relname AS name,",
        "CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END AS type,",
        "CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS estimated_rows",
        "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
        "WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') AND c.relname ILIKE $2",
        "ORDER BY c.relname",
      ].join(" "),
      [ns, likePattern(pattern)],
      10000,
    );
    return rows.map((row) => ({
      schema: String(row.schema),
      name: String(row.name),
      type: String(row.type ?? "table"),
      estimatedRows: row.estimated_rows === null || row.estimated_rows === undefined ? null : Number(row.estimated_rows),
    }));
  }

  async describeTable(table: string, schema?: string): Promise<TableDescription> {
    const ns = schema?.trim() || this.entry.schema || "public";
    const name = table.trim();
    if (!name) throw new Error("table 不能为空");

    const columns = await this.helperRows(
      [
        "SELECT a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,",
        "NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default_value,",
        "col_description(a.attrelid, a.attnum) AS comment",
        "FROM pg_attribute a",
        "JOIN pg_class c ON c.oid = a.attrelid",
        "JOIN pg_namespace n ON n.oid = c.relnamespace",
        "LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum",
        "WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped",
        "ORDER BY a.attnum",
      ].join(" "),
      [ns, name],
      2000,
    );
    if (columns.length === 0) {
      const check = await this.helperRows(
        "SELECT 1 AS ok FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
        [ns, name],
        1,
      );
      if (check.length === 0) throw new Error(`表不存在：${ns}.${name}`);
    }

    const indexes = await this.helperRows(
      [
        "SELECT i.relname AS index_name, ix.indisprimary AS primary, ix.indisunique AS unique,",
        "pg_get_indexdef(ix.indexrelid) AS definition",
        "FROM pg_index ix",
        "JOIN pg_class i ON i.oid = ix.indexrelid",
        "JOIN pg_class t ON t.oid = ix.indrelid",
        "JOIN pg_namespace n ON n.oid = t.relnamespace",
        "WHERE n.nspname = $1 AND t.relname = $2",
        "ORDER BY i.relname",
      ].join(" "),
      [ns, name],
      500,
    );

    const foreignKeys = await this.helperRows(
      "SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'f' AND conrelid = format('%I.%I', $1, $2)::regclass ORDER BY conname",
      [ns, name],
      500,
    );

    const pkRows = await this.helperRows(
      [
        "SELECT a.attname AS column",
        "FROM pg_index ix JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ANY(ix.indkey)",
        "JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace",
        "WHERE ix.indisprimary AND n.nspname = $1 AND t.relname = $2",
      ].join(" "),
      [ns, name],
      100,
    );
    const primaryKey = pkRows.map((row) => String(row.column));

    return {
      schema: ns,
      table: name,
      columns,
      primaryKey,
      indexes,
      foreignKeys,
    };
  }
}
