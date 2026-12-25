import type { Config } from "./config.js";

export function text(value: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: value }] };
}

export function json(value: unknown): { content: { type: "text"; text: string }[] } {
  return text(JSON.stringify(value, null, 2));
}

export function guardWrite(cfg: Config, action: string): void {
  if (!cfg.allowWrite) {
    throw new Error(`写操作已禁用：${action} 需要设置 DB_ALLOW_WRITE=true 后才能执行`);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) {
    const str = value.toString("utf8");
    const printable = !str.includes("\uFFFD");
    return { type: "Buffer", bytes: value.length, ...(printable ? { text: str } : { base64: value.toString("base64") }) };
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = normalizeValue(item);
    }
    return out;
  }
  return value;
}

export function normalizeRows(rows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (row && typeof row === "object" && !Array.isArray(row)) return normalizeValue(row) as Record<string, unknown>;
    return { value: normalizeValue(row) };
  });
}

// 按输出字节上限裁剪行，必要时置 truncated
export function fitRows(
  base: Record<string, unknown>,
  rows: Record<string, unknown>[],
  maxBytes: number,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...base, rows, rowCount: rows.length, truncated: false };
  if (Buffer.byteLength(JSON.stringify(payload)) <= maxBytes) return payload;

  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = { ...base, rows: rows.slice(0, mid), rowCount: mid, truncated: true };
    if (Buffer.byteLength(JSON.stringify(candidate)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const limited = { ...base, rows: rows.slice(0, low), rowCount: low, truncated: true };
  if (Buffer.byteLength(JSON.stringify(limited)) > maxBytes) {
    return {
      ...base,
      rows: [],
      rowCount: 0,
      truncated: true,
      note: "单行内容超过输出字节上限，已省略全部行",
    };
  }
  return limited;
}

export function fitJson(value: Record<string, unknown>, maxBytes: number): string {
  const serialized = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(serialized) <= maxBytes) return serialized;
  const fallback = { ...value, truncated: true, note: "输出超过字节上限，已截断" };
  const shortened = JSON.stringify(fallback, null, 2);
  if (Buffer.byteLength(shortened) <= maxBytes) return shortened;
  return Buffer.from(shortened, "utf8").subarray(0, maxBytes).toString("utf8") + "\n...（已截断）";
}

// 切分 SQL 语句（忽略引号与注释中的分号）
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote !== "`") {
        if (next !== undefined) {
          current += next;
          i++;
        }
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end + 1;
      current += sql.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      current += sql.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

export function firstKeyword(sql: string): string {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/^\s+/, "");
  const match = /^([a-zA-Z]+)/.exec(stripped);
  return match ? match[1].toUpperCase() : "";
}

const READONLY_KEYWORDS = new Set(["SELECT", "WITH", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "VALUES", "TABLE"]);

export type ReadonlyKind = "cursor" | "direct";

// 校验只读语句并返回执行方式；不满足只读约束时抛出错误
export function checkReadonlySql(sql: string, allowSessionSideEffects = false): ReadonlyKind {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) throw new Error("SQL 不能为空");
  if (statements.length > 1) throw new Error("只读查询不支持多语句；需要执行多条语句请使用 db_execute（需开启可写）");
  const keyword = firstKeyword(statements[0]);
  if (!READONLY_KEYWORDS.has(keyword)) {
    throw new Error(`只读模式不允许 ${keyword || "该"} 语句；仅允许 SELECT / WITH / SHOW / EXPLAIN / DESCRIBE`);
  }
  if (
    !allowSessionSideEffects &&
    /\b(?:pg_(?:try_)?advisory_(?:xact_)?lock|pg_advisory_(?:xact_)?unlock(?:_all)?|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|dblink(?:_exec)?|lo_(?:import|export)|get_lock|release_lock|release_all_locks|is_free_lock|is_used_lock)\s*\(|\binto\s+(?:outfile|dumpfile)\b/i.test(
      statements[0],
    )
  ) {
    throw new Error("只读查询默认禁止执行具有会话副作用或写服务器文件的函数；可改用受控的 db_execute（需开启可写模式）");
  }
  if (keyword === "SELECT" || keyword === "WITH" || keyword === "VALUES" || keyword === "TABLE") return "cursor";
  return "direct";
}

// 按类型名判断连接是否支持
export function requireType(actual: string, expected: string[], tool: string): void {
  if (!expected.includes(actual)) {
    throw new Error(`${tool} 不支持 ${actual} 连接，仅支持 ${expected.join(" / ")}`);
  }
}
