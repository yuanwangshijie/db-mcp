import process from "node:process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type DbType = "postgres" | "mysql" | "redis";

export type SshConfig = {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  hostFingerprint?: string;
};

export type ConnectionEntry = {
  name: string;
  type: DbType;
  host: string;
  port: number;
  username?: string;
  password?: string;
  database?: string;
  schema?: string;
  redisDb: number;
  ssl: boolean;
  sslCa?: string;
  charset: string;
  timeoutMs: number;
  poolMax: number;
  ssh?: SshConfig;
};

export type Config = {
  connections: ConnectionEntry[];
  allowWrite: boolean;
  maxRows: number;
  maxOutputBytes: number;
};

export const MAX_ROWS_LIMIT = 10000;
const DEFAULT_PORTS: Record<DbType, number> = { postgres: 5432, mysql: 3306, redis: 6379 };

function env(key: string): string | undefined {
  const direct = process.env[key] ?? process.env[key.toUpperCase()];
  if (direct !== undefined && direct.trim() !== "") return direct.trim();
  const target = key.toUpperCase();
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() !== target || value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

function num(key: string, fallback: number): number {
  const value = env(key);
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(key: string, fallback = false): boolean {
  const value = env(key)?.toLowerCase();
  if (value === undefined) return fallback;
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function toBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

// 按长度降序匹配，避免 _HOST 误匹配 _SSH_HOST
const KEY_SUFFIXES = [
  "_SSH_HOST_FINGERPRINT",
  "_SSH_PRIVATE_KEY",
  "_SSH_USERNAME",
  "_SSH_PASSPHRASE",
  "_SSH_PASSWORD",
  "_SSH_HOST",
  "_SSH_PORT",
  "_REDIS_DB",
  "_TIMEOUT_MS",
  "_USERNAME",
  "_PASSWORD",
  "_DATABASE",
  "_CHARSET",
  "_POOL_MAX",
  "_SCHEMA",
  "_TYPE",
  "_PORT",
  "_HOST",
  "_URL",
  "_SSL",
];
const ENV_PREFIX = "DB_";

function toName(raw: string): string {
  return /^\d+$/.test(raw) ? `db${raw}` : raw.toLowerCase();
}

function parsePort(name: string, raw: string | undefined, type: DbType): number {
  const port = Number(raw ?? DEFAULT_PORTS[type]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`数据库连接 "${name}" 的 PORT 无效：${raw}`);
  }
  return port;
}

function parseTimeout(name: string, raw: string | undefined): number {
  if (raw === undefined) return 15000;
  const timeout = Number(raw);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error(`数据库连接 "${name}" 的 TIMEOUT_MS 无效：${raw}`);
  }
  return timeout;
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type ParsedUrl = {
  type: DbType;
  host: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  redisDb?: number;
  ssl?: boolean;
  sslCaPath?: string;
  charset?: string;
  schema?: string;
  timeoutMs?: number;
};

function parseDbUrl(name: string, raw: string): ParsedUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`数据库连接 "${name}" 的 URL 格式无效`);
  }
  const protocol = url.protocol.toLowerCase();
  let type: DbType;
  if (protocol === "postgres:" || protocol === "postgresql:") type = "postgres";
  else if (protocol === "mysql:") type = "mysql";
  else if (protocol === "redis:" || protocol === "rediss:") type = "redis";
  else {
    throw new Error(
      `数据库连接 "${name}" 的 URL 协议不支持：${protocol}（仅支持 postgresql:// / mysql:// / redis:// / rediss://）`,
    );
  }

  if (!url.hostname) throw new Error(`数据库连接 "${name}" 的 URL 缺少主机名`);
  const portRaw = url.port ? Number(url.port) : undefined;
  if (portRaw !== undefined && (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535)) {
    throw new Error(`数据库连接 "${name}" 的 URL 端口无效：${url.port}`);
  }

  const parsed: ParsedUrl = {
    type,
    host: url.hostname,
    port: portRaw,
    username: url.username ? decodePart(url.username) : undefined,
    password: url.password ? decodePart(url.password) : undefined,
    ssl: protocol === "rediss:" ? true : undefined,
  };

  const pathRaw = url.pathname.replace(/^\/+/, "");
  const pathValue = pathRaw ? decodePart(pathRaw) : "";
  if (type === "redis") {
    if (pathValue) {
      const db = Number(pathValue);
      if (!Number.isInteger(db) || db < 0) {
        throw new Error(`数据库连接 "${name}" 的 Redis URL 库号无效：${pathValue}`);
      }
      parsed.redisDb = db;
    }
  } else if (type === "postgres") {
    parsed.database = pathValue || "postgres";
  } else {
    parsed.database = pathValue || undefined;
  }

  const scheme = url.searchParams.get("sslmode")?.toLowerCase();
  if (scheme) {
    if (scheme === "disable") parsed.ssl = false;
    else if (["require", "verify-ca", "verify-full", "prefer", "allow"].includes(scheme)) parsed.ssl = true;
    else throw new Error(`数据库连接 "${name}" 的 sslmode 不支持：${scheme}`);
  }
  const sslCaPath = url.searchParams.get("sslrootcert");
  if (sslCaPath) parsed.sslCaPath = sslCaPath;
  const charset = url.searchParams.get("charset");
  if (charset) parsed.charset = charset;
  const schema = url.searchParams.get("schema");
  if (schema) parsed.schema = schema;
  const timeout = url.searchParams.get("timeout_ms") ?? url.searchParams.get("timeout");
  if (timeout) {
    const value = Number(timeout);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`数据库连接 "${name}" 的 URL timeout 参数无效：${timeout}`);
    }
    parsed.timeoutMs = value;
  }
  const redisDbParam = url.searchParams.get("db");
  if (redisDbParam && type === "redis") {
    const db = Number(redisDbParam);
    if (!Number.isInteger(db) || db < 0) {
      throw new Error(`数据库连接 "${name}" 的 URL db 参数无效：${redisDbParam}`);
    }
    parsed.redisDb = db;
  }

  return parsed;
}

function buildSsh(name: string, get: (suffix: string) => string | undefined): SshConfig | undefined {
  const sshHost = get("SSH_HOST");
  if (!sshHost) return undefined;
  const sshPort = Number(get("SSH_PORT") ?? 22);
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error(`数据库连接 "${name}" 的 SSH_PORT 无效：${get("SSH_PORT")}`);
  }
  const sshPassword = get("SSH_PASSWORD");
  const sshPrivateKey = get("SSH_PRIVATE_KEY");
  if (!sshPassword && !sshPrivateKey) {
    throw new Error(`数据库连接 "${name}" 配置了 SSH_HOST，需要同时配置 SSH_PASSWORD 或 SSH_PRIVATE_KEY`);
  }
  return {
    host: sshHost,
    port: sshPort,
    username: get("SSH_USERNAME") ?? "root",
    password: sshPassword,
    privateKey: sshPrivateKey,
    passphrase: get("SSH_PASSPHRASE"),
    hostFingerprint: get("SSH_HOST_FINGERPRINT"),
  };
}

function buildFromUrl(name: string, rawUrl: string, get: (suffix: string) => string | undefined): ConnectionEntry {
  const parsed = parseDbUrl(name, rawUrl);
  const type = parsed.type;

  const host = get("HOST") ?? parsed.host;
  const port = parsePort(name, get("PORT") ?? (parsed.port !== undefined ? String(parsed.port) : undefined), type);
  const username = get("USERNAME") ?? parsed.username;
  const password = get("PASSWORD") ?? parsed.password;
  const database = get("DATABASE") ?? parsed.database;
  const schema = get("SCHEMA") ?? parsed.schema ?? (type === "postgres" ? "public" : undefined);
  const redisDbRaw = get("REDIS_DB") ?? (parsed.redisDb !== undefined ? String(parsed.redisDb) : undefined);
  const redisDb = Math.max(0, Math.floor(Number(redisDbRaw ?? 0) || 0));
  const sslEnv = toBool(get("SSL"));
  const ssl = sslEnv ?? parsed.ssl ?? false;
  let sslCa: string | undefined;
  if (parsed.sslCaPath && parsed.sslCaPath !== "system") {
    const caPath = parsed.sslCaPath.startsWith("~/") ? join(homedir(), parsed.sslCaPath.slice(2)) : parsed.sslCaPath;
    try {
      sslCa = readFileSync(caPath, "utf8");
    } catch {
      throw new Error(`数据库连接 "${name}" 的 CA 证书无法读取：${caPath}`);
    }
  }
  const charset = get("CHARSET") ?? parsed.charset ?? "utf8mb4";
  const timeoutRaw = get("TIMEOUT_MS") ?? (parsed.timeoutMs !== undefined ? String(parsed.timeoutMs) : undefined);
  const timeoutMs = parseTimeout(name, timeoutRaw);
  const poolMax = Math.max(1, Math.floor(Number(get("POOL_MAX") ?? 10) || 10));

  if (type !== "redis" && !username) {
    throw new Error(`数据库连接 "${name}"（${type}）的 URL 缺少用户名，可用 DB_<名称>_USERNAME 补充`);
  }

  return {
    name,
    type,
    host,
    port,
    username,
    password,
    database,
    schema,
    redisDb,
    ssl,
    sslCa,
    charset,
    timeoutMs,
    poolMax,
    ssh: buildSsh(name, get),
  };
}

function buildEntry(name: string, get: (suffix: string) => string | undefined): ConnectionEntry {
  const rawType = get("TYPE")?.toLowerCase();
  if (rawType !== "postgres" && rawType !== "mysql" && rawType !== "redis") {
    throw new Error(`数据库连接 "${name}" 的 TYPE 必须是 postgres / mysql / redis，当前为：${get("TYPE") ?? "未配置"}`);
  }
  const type: DbType = rawType;

  const port = parsePort(name, get("PORT"), type);
  const username = get("USERNAME");
  const database = get("DATABASE");
  if (type !== "redis") {
    if (!username) throw new Error(`数据库连接 "${name}"（${type}）缺少 USERNAME`);
    if (!database) throw new Error(`数据库连接 "${name}"（${type}）缺少 DATABASE`);
  }

  return {
    name,
    type,
    host: get("HOST") ?? "127.0.0.1",
    port,
    username,
    password: get("PASSWORD"),
    database,
    schema: get("SCHEMA") ?? (type === "postgres" ? "public" : undefined),
    redisDb: Math.max(0, Math.floor(Number(get("REDIS_DB") ?? 0) || 0)),
    ssl: toBool(get("SSL")) ?? false,
    charset: get("CHARSET") ?? "utf8mb4",
    timeoutMs: parseTimeout(name, get("TIMEOUT_MS")),
    poolMax: Math.max(1, Math.floor(Number(get("POOL_MAX") ?? 10) || 10)),
    ssh: buildSsh(name, get),
  };
}

function namedFromEnv(): ConnectionEntry[] {
  const rawNames = new Set<string>();
  for (const key of Object.keys(process.env)) {
    const upperKey = key.toUpperCase();
    if (!upperKey.startsWith(ENV_PREFIX)) continue;
    const rest = upperKey.slice(ENV_PREFIX.length);
    const suffix = KEY_SUFFIXES.find((item) => rest.endsWith(item));
    if (!suffix) continue;
    const raw = rest.slice(0, -suffix.length);
    if (raw) rawNames.add(raw);
  }

  return [...rawNames].sort().map((raw) => {
    const name = toName(raw);
    const get = (suffix: string) => env(`${ENV_PREFIX}${raw}_${suffix}`);
    const url = get("URL");
    return url ? buildFromUrl(name, url, get) : buildEntry(name, get);
  });
}

export function loadConfig(): Config {
  const connections = namedFromEnv();
  if (connections.length === 0) {
    throw new Error(
      "未配置任何数据库连接，请设置 DB_<名称>_URL（如 mysql://user:pass@host:3306/db），或逐项设置 DB_<名称>_TYPE / _HOST / _USERNAME / _PASSWORD / _DATABASE",
    );
  }

  const names = new Set<string>();
  for (const entry of connections) {
    if (names.has(entry.name)) throw new Error(`数据库连接名重复：${entry.name}`);
    names.add(entry.name);
  }

  const maxRowsRaw = Math.floor(num("DB_MAX_ROWS", 100));
  return {
    connections,
    allowWrite: bool("DB_ALLOW_WRITE"),
    maxRows: Math.min(MAX_ROWS_LIMIT, Math.max(1, maxRowsRaw)),
    maxOutputBytes: Math.max(1024, Math.floor(num("DB_MAX_OUTPUT_BYTES", 65536))),
  };
}
