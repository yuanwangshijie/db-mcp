import mysql from "mysql2/promise";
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

function likePattern(pattern?: string): string {
  const raw = pattern?.trim();
  if (!raw) return "%";
  return raw.includes("%") || raw.includes("_") ? raw : `%${raw}%`;
}

function mapMysqlResult(raw: unknown, index: number, maxRows: number): StatementResult {
  if (Array.isArray(raw)) {
    const rows = normalizeRows(raw);
    const truncated = rows.length > maxRows;
    const result: StatementResult = { index, affectedRows: null, insertId: null };
    if (rows.length > 0) {
      result.rows = rows.slice(0, maxRows);
      if (truncated) result.rowsTruncated = true;
    }
    return result;
  }
  const header = raw as { affectedRows?: number; insertId?: number; warningStatus?: number };
  return {
    index,
    affectedRows: typeof header?.affectedRows === "number" ? header.affectedRows : null,
    insertId: typeof header?.insertId === "number" ? header.insertId : null,
  };
}

export class MysqlClient implements SqlClient {
  readonly kind = "sql" as const;
  readonly type = "mysql" as const;
  readonly name: string;
  private pool?: mysql.Pool;
  private creating?: Promise<mysql.Pool>;
  private address?: { host: string; port: number };
  private endpoint: Endpoint;
  private readonly cfg: Config;
  private readonly entry: ConnectionEntry;

  constructor(entry: ConnectionEntry, cfg: Config) {
    this.entry = entry;
    this.cfg = cfg;
    this.name = entry.name;
    this.endpoint = new Endpoint(entry);
  }

  private async getPool(): Promise<mysql.Pool> {
    if (this.pool) return this.pool;
    if (this.creating) return this.creating;
    const promise = (async () => {
      const addr = await this.endpoint.address();
      this.address = addr;
      const pool = mysql.createPool({
        host: addr.host,
        port: addr.port,
        user: this.entry.username,
        password: this.entry.password,
        database: this.entry.database,
        ssl: this.entry.ssl ? { rejectUnauthorized: true, ca: this.entry.sslCa } : undefined,
        charset: this.entry.charset,
        connectionLimit: this.entry.poolMax,
        connectTimeout: this.entry.timeoutMs,
        waitForConnections: true,
        multipleStatements: true,
      });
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

  private async killQuery(threadId: number): Promise<void> {
    const addr = this.address;
    if (!addr) return;
    const control = await mysql.createConnection({
      host: addr.host,
      port: addr.port,
      user: this.entry.username,
      password: this.entry.password,
      database: this.entry.database,
      ssl: this.entry.ssl ? { rejectUnauthorized: true, ca: this.entry.sslCa } : undefined,
      charset: this.entry.charset,
      connectTimeout: this.entry.timeoutMs,
    });
    try {
      await control.query(`KILL QUERY ${Math.floor(threadId)}`);
    } finally {
      await control.end().catch(() => undefined);
    }
  }

  private runWithTimeout<T>(conn: mysql.PoolConnection, timeoutMs: number, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const threadId = conn.threadId;
        conn.destroy();
        void this.killQuery(threadId).catch(() => undefined);
        reject(new Error(`MySQL 执行超过 ${timeoutMs}ms，已终止查询`));
      }, timeoutMs);
      run().then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  async probe(): Promise<ProbeResult> {
    const pool = await this.getPool();
    const [rows] = await pool.query("SELECT VERSION() AS version");
    const list = rows as Record<string, unknown>[];
    return { type: "mysql", version: String(list[0]?.version ?? "unknown") };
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
    const [rows] = await pool.query(sql, params);
    return normalizeRows(rows).slice(0, maxRows);
  }

  async query(
    sql: string,
    opts: { params?: unknown[]; maxRows: number; timeoutMs?: number; kind: "cursor" | "direct" },
  ): Promise<QueryResult> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    const timeoutMs = opts.timeoutMs ?? this.entry.timeoutMs;
    const started = Date.now();
    const params = opts.params ?? [];
    try {
      await conn.query("START TRANSACTION READ ONLY");
      try {
        await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.max(1, Math.floor(timeoutMs))}`);
      } catch {
        // MySQL 5.6 / MariaDB 等不支持时忽略
      }

      let rawRows: unknown[] = [];
      let truncated = false;

      if (opts.kind === "cursor") {
        const trimmed = sql.trim().replace(/;+\s*$/, "");
        const keyword = /^\s*\(?\s*([a-zA-Z]+)/.exec(trimmed)?.[1]?.toUpperCase() ?? "";
        if (keyword === "SELECT" || keyword === "WITH") {
          const wrapped = `SELECT * FROM (${trimmed}) AS __db_mcp_sub LIMIT ${opts.maxRows + 1}`;
          try {
            const [rows] = await conn.query(wrapped, params);
            rawRows = Array.isArray(rows) ? rows : [];
          } catch (error) {
            const errno = (error as { errno?: number }).errno;
            // 子查询存在重复列名时退回直接查询再裁剪
            if (errno === 1060) {
              const [rows] = await conn.query(trimmed, params);
              rawRows = Array.isArray(rows) ? rows : [];
            } else {
              throw error;
            }
          }
        } else {
          const [rows] = await conn.query(trimmed, params);
          rawRows = Array.isArray(rows) ? rows : [];
        }
      } else {
        const [rows] = await conn.query(sql, params);
        rawRows = Array.isArray(rows) ? rows : [];
      }

      if (rawRows.length > opts.maxRows) {
        truncated = true;
        rawRows = rawRows.slice(0, opts.maxRows);
      }
      await conn.query("ROLLBACK");

      const rows = normalizeRows(rawRows);
      return { rows, rowCount: rows.length, truncated, elapsedMs: Date.now() - started };
    } catch (error) {
      try {
        await conn.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      conn.release();
    }
  }

  async execute(
    sql: string,
    params?: unknown[],
    maxRows = this.cfg.maxRows,
    timeoutMs = this.entry.timeoutMs,
  ): Promise<ExecuteResult> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    try {
      const timeout = Math.max(1, Math.floor(timeoutMs));
      await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${timeout}`);
      await conn.query(`SET SESSION innodb_lock_wait_timeout = ${Math.max(1, Math.ceil(timeout / 1000))}`);
      const hasParams = Boolean(params && params.length > 0);
      const count = splitSqlStatements(sql).length;
      if (hasParams) {
        if (count > 1) throw new Error("带 params 参数时只支持单条 SQL 语句");
        const [raw] = await this.runWithTimeout(conn, timeout, () => conn.query(sql, params));
        return { results: [mapMysqlResult(raw, 0, maxRows)] };
      }
      if (count > 1) {
        const [raw] = await this.runWithTimeout(conn, timeout, () => conn.query(sql));
        const list = Array.isArray(raw) ? raw : [raw];
        return { results: list.map((item, index) => mapMysqlResult(item, index, maxRows)) };
      }
      const [raw] = await this.runWithTimeout(conn, timeout, () => conn.query(sql));
      return { results: [mapMysqlResult(raw, 0, maxRows)] };
    } finally {
      if (!(conn as any).destroyed) conn.release();
    }
  }

  async transaction(statements: Statement[], timeoutMs?: number): Promise<TransactionResult> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    const started = Date.now();
    const results: StatementResult[] = [];
    const effectiveTimeout = Math.max(1, Math.floor(timeoutMs ?? this.entry.timeoutMs));
    try {
      await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${effectiveTimeout}`);
      await conn.query(`SET SESSION innodb_lock_wait_timeout = ${Math.max(1, Math.ceil(effectiveTimeout / 1000))}`);
      await conn.beginTransaction();
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i];
        const [raw] = await this.runWithTimeout(conn, effectiveTimeout, () =>
          conn.query(stmt.sql, stmt.params && stmt.params.length > 0 ? stmt.params : undefined),
        );
        results.push(mapMysqlResult(raw, i, this.cfg.maxRows));
      }
      await conn.commit();
      return { results, elapsedMs: Date.now() - started };
    } catch (error) {
      try {
        await conn.rollback();
      } catch {
        // ignore
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`事务已回滚（第 ${results.length + 1} 条语句执行失败）：${message}`);
    } finally {
      if (!(conn as any).destroyed) conn.release();
    }
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.helperRows("SHOW DATABASES", [], 10000);
    return rows.map((row) => String(row.Database ?? Object.values(row)[0]));
  }

  async listSchemas(): Promise<string[]> {
    if (this.entry.database) return [this.entry.database];
    return this.listDatabases();
  }

  private resolveDatabase(schema?: string): string {
    const db = schema?.trim() || this.entry.database;
    if (!db) {
      throw new Error("该 MySQL 连接未指定默认库，请传 schema（库名）；可先调用 db_list_databases 查看可用库");
    }
    return db;
  }

  async listTables(schema?: string, pattern?: string): Promise<TableInfo[]> {
    const db = this.resolveDatabase(schema);
    const rows = await this.helperRows(
      [
        "SELECT table_schema AS `schema`, table_name AS name,",
        "CASE table_type WHEN 'BASE TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' ELSE LOWER(table_type) END AS type,",
        "table_rows AS estimated_rows",
        "FROM information_schema.tables",
        "WHERE table_schema = ? AND table_name LIKE ?",
        "ORDER BY table_name",
      ].join(" "),
      [db, likePattern(pattern)],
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
    const db = this.resolveDatabase(schema);
    const name = table.trim();
    if (!name) throw new Error("table 不能为空");

    const columns = await this.helperRows(
      [
        "SELECT column_name AS `column`, column_type AS type, is_nullable AS nullable,",
        "column_default AS default_value, column_key AS `key`, extra, column_comment AS comment",
        "FROM information_schema.columns",
        "WHERE table_schema = ? AND table_name = ?",
        "ORDER BY ordinal_position",
      ].join(" "),
      [db, name],
      2000,
    );
    if (columns.length === 0) {
      const check = await this.helperRows(
        "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
        [db, name],
        1,
      );
      if (check.length === 0) throw new Error(`表不存在：${db}.${name}`);
    }

    const primaryKey = columns
      .filter((row) => String(row.key ?? "").toUpperCase() === "PRI")
      .map((row) => String(row.column));

    const indexRows = await this.helperRows(
      [
        "SELECT index_name, non_unique, seq_in_index, column_name, index_type",
        "FROM information_schema.statistics",
        "WHERE table_schema = ? AND table_name = ?",
        "ORDER BY index_name, seq_in_index",
      ].join(" "),
      [db, name],
      2000,
    );
    const grouped = new Map<string, { name: string; unique: boolean; type: string; columns: string[] }>();
    for (const row of indexRows) {
      const indexName = String(row.index_name);
      const entry = grouped.get(indexName) ?? {
        name: indexName,
        unique: Number(row.non_unique) === 0,
        type: String(row.index_type ?? ""),
        columns: [],
      };
      entry.columns.push(String(row.column_name));
      grouped.set(indexName, entry);
    }

    const foreignKeys = await this.helperRows(
      [
        "SELECT k.constraint_name AS name, k.column_name AS `column`,",
        "k.referenced_table_schema AS referenced_schema, k.referenced_table_name AS referenced_table,",
        "k.referenced_column_name AS referenced_column",
        "FROM information_schema.key_column_usage k",
        "WHERE k.table_schema = ? AND k.table_name = ? AND k.referenced_table_name IS NOT NULL",
        "ORDER BY k.constraint_name, k.ordinal_position",
      ].join(" "),
      [db, name],
      1000,
    );

    const indexes = [...grouped.values()].map((item) => ({
      name: item.name,
      unique: item.unique,
      primary: item.name === "PRIMARY",
      type: item.type,
      columns: item.columns,
    }));

    return {
      schema: db,
      table: name,
      columns: columns.map((row) => ({
        column: row.column,
        type: row.type,
        nullable: String(row.nullable).toUpperCase() === "YES",
        default_value: row.default_value ?? null,
        extra: row.extra ?? "",
        comment: row.comment ?? "",
      })),
      primaryKey,
      indexes,
      foreignKeys,
    };
  }
}
