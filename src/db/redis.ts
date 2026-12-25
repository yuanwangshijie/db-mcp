import { Redis } from "ioredis";
import type { Config, ConnectionEntry } from "../config.js";
import { Endpoint } from "../ssh-tunnel.js";
import { normalizeValue } from "../util.js";
import type { BatchResult, ProbeResult, RedisClient, ScanResult } from "./types.js";

const READONLY_COMMANDS = new Set([
  "PING",
  "ECHO",
  "GET",
  "MGET",
  "STRLEN",
  "EXISTS",
  "TYPE",
  "TTL",
  "PTTL",
  "HGET",
  "HMGET",
  "HGETALL",
  "HKEYS",
  "HVALS",
  "HLEN",
  "HEXISTS",
  "HSTRLEN",
  "LLEN",
  "LRANGE",
  "LINDEX",
  "LPOS",
  "SMEMBERS",
  "SCARD",
  "SISMEMBER",
  "SMISMEMBER",
  "SMEMBERS",
  "SINTER",
  "SUNION",
  "SDIFF",
  "SINTERCARD",
  "ZCARD",
  "ZRANGE",
  "ZREVRANGE",
  "ZSCORE",
  "ZMSCORE",
  "ZCOUNT",
  "ZRANK",
  "ZREVRANK",
  "ZRANGEBYSCORE",
  "ZREVRANGEBYSCORE",
  "ZRANGEBYLEX",
  "ZREVRANGEBYLEX",
  "ZLEXCOUNT",
  "SCAN",
  "SSCAN",
  "HSCAN",
  "ZSCAN",
  "KEYS",
  "DBSIZE",
  "INFO",
  "TIME",
  "RANDOMKEY",
  "DUMP",
  "XLEN",
  "XRANGE",
  "XREVRANGE",
  "XINFO",
  "GETRANGE",
  "GETBIT",
  "BITCOUNT",
  "BITPOS",
  "PFCOUNT",
  "GEODIST",
  "GEOHASH",
  "GEOPOS",
  "GEOSEARCH",
  "GEORADIUS_RO",
  "GEORADIUSBYMEMBER_RO",
  "LCS",
]);

const BLOCKED_COMMANDS = new Set([
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "MONITOR",
  "SYNC",
  "PSYNC",
]);

// 只读模式下判断命令是否允许
export function isReadonlyRedisCommand(command: string, args: string[]): boolean {
  const cmd = command.toUpperCase();
  if (cmd === "CONFIG") return (args[0] ?? "").toUpperCase() === "GET";
  if (cmd === "OBJECT") return ["ENCODING", "FREQ", "IDLETIME", "REFCOUNT"].includes((args[0] ?? "").toUpperCase());
  if (cmd === "MEMORY") return (args[0] ?? "").toUpperCase() === "USAGE";
  if (cmd === "CLIENT") return (args[0] ?? "").toUpperCase() === "LIST" || (args[0] ?? "").toUpperCase() === "INFO";
  return READONLY_COMMANDS.has(cmd);
}

export function isBlockedRedisCommand(command: string): boolean {
  return BLOCKED_COMMANDS.has(command.toUpperCase());
}

export function isDangerousRedisReadCommand(command: string, args: string[]): boolean {
  const cmd = command.toUpperCase();
  if (cmd === "KEYS") return true;
  if (["HGETALL", "HKEYS", "HVALS", "SMEMBERS", "SINTER", "SUNION", "SDIFF", "DUMP", "LCS"].includes(cmd)) {
    return true;
  }
  if (cmd === "MGET") return args.length > 1000;
  if (cmd === "HMGET" || cmd === "SMISMEMBER") return Math.max(0, args.length - 1) > 1000;
  if (cmd === "XRANGE" || cmd === "XREVRANGE") {
    const countAt = args.findIndex((item) => item.toUpperCase() === "COUNT");
    const count = countAt >= 0 ? Number(args[countAt + 1]) : undefined;
    return count === undefined || !Number.isFinite(count) || count > 1000;
  }
  if (["SCAN", "SSCAN", "HSCAN", "ZSCAN"].includes(cmd)) {
    const countAt = args.findIndex((item) => item.toUpperCase() === "COUNT");
    const count = countAt >= 0 ? Number(args[countAt + 1]) : undefined;
    return count !== undefined && (!Number.isFinite(count) || count > 1000);
  }
  if (["LRANGE", "GETRANGE", "ZRANGE", "ZREVRANGE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE", "ZRANGEBYLEX", "ZREVRANGEBYLEX"].includes(cmd)) {
    if (cmd.startsWith("ZRANGEBY") || cmd.startsWith("ZREVRANGEBY")) {
      const limitAt = args.findIndex((item) => item.toUpperCase() === "LIMIT");
      const count = limitAt >= 0 ? Number(args[limitAt + 2]) : undefined;
      return count === undefined || !Number.isFinite(count) || count > 1000;
    }
    const start = Number(args[1]);
    const stop = Number(args[2]);
    if (!Number.isInteger(start) || !Number.isInteger(stop)) return true;
    return start < 0 || stop < 0 || stop < start || stop - start + 1 > 1000;
  }
  return false;
}

export class RedisConnection implements RedisClient {
  readonly kind = "redis" as const;
  readonly type = "redis" as const;
  readonly name: string;
  private redis?: Redis;
  private connecting?: Promise<Redis>;
  private endpoint: Endpoint;
  private readonly cfg: Config;
  private readonly entry: ConnectionEntry;

  constructor(entry: ConnectionEntry, cfg: Config) {
    this.entry = entry;
    this.cfg = cfg;
    this.name = entry.name;
    this.endpoint = new Endpoint(entry);
  }

  private async getClient(): Promise<Redis> {
    if (this.redis && this.redis.status === "ready") return this.redis;
    if (this.redis && this.redis.status !== "end" && this.redis.status !== "close") {
      if (this.connecting) return this.connecting;
      if (this.redis.status === "wait") await this.redis.connect();
      if (this.redis.status === "ready") return this.redis;
      if (this.redis.status !== "connecting" && this.redis.status !== "connect") return this.redis;
      return this.redis;
    }
    if (this.connecting) return this.connecting;

    const promise = (async () => {
      const addr = await this.endpoint.address();
      const client = new Redis({
        host: addr.host,
        port: addr.port,
        password: this.entry.password || undefined,
        db: this.entry.redisDb,
        tls: this.entry.ssl ? { rejectUnauthorized: true, ca: this.entry.sslCa } : undefined,
        lazyConnect: true,
        connectTimeout: this.entry.timeoutMs,
        commandTimeout: this.entry.timeoutMs,
        maxRetriesPerRequest: 1,
        retryStrategy: (times) => Math.min(times * 200, 2000),
      });
      client.on("error", () => undefined);
      this.redis = client;
      await client.connect();
      return client;
    })();
    this.connecting = promise;
    try {
      return await promise;
    } catch (error) {
      this.redis?.disconnect();
      this.redis = undefined;
      throw error;
    } finally {
      if (this.connecting === promise) this.connecting = undefined;
    }
  }

  async probe(): Promise<ProbeResult> {
    const client = await this.getClient();
    const pong = await client.ping();
    const info = await client.info("server");
    const versionMatch = /redis_version:([^\r\n]+)/.exec(info);
    return { type: "redis", version: versionMatch?.[1] ?? "unknown", detail: pong };
  }

  async close(): Promise<void> {
    const client = this.redis;
    this.redis = undefined;
    if (client) {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }
    this.endpoint.close();
  }

  async scan(opts: { match?: string; type?: string; cursor?: string; count?: number }): Promise<ScanResult> {
    const client = await this.getClient();
    const args: (string | number)[] = [opts.cursor ?? "0"];
    if (opts.match) args.push("MATCH", opts.match);
    if (opts.count) args.push("COUNT", opts.count);
    if (opts.type) args.push("TYPE", opts.type);
    const [next, keys] = (await client.call("SCAN", ...args)) as [string, string[]];
    return { cursor: String(next), done: String(next) === "0", keys: Array.isArray(keys) ? keys : [] };
  }

  async command(command: string, args: string[]): Promise<unknown> {
    const client = await this.getClient();
    const parts = command.trim().split(/\s+/);
    const result = await client.call(parts[0], ...parts.slice(1), ...args);
    return normalizeValue(result);
  }

  async batch(commands: string[][]): Promise<BatchResult[]> {
    const client = await this.getClient();
    const multi = client.multi();
    const labels: string[] = [];
    for (const parts of commands) {
      const [cmd, ...args] = parts;
      multi.call(cmd, ...args);
      labels.push([cmd, ...args].join(" "));
    }
    const results = await multi.exec();
    if (!results) throw new Error("Redis 事务被中止（EXEC 返回空），可能存在 WATCH 冲突或连接中断");
    return results.map((item, index) => {
      const [error, value] = item as [Error | null, unknown];
      if (error) {
        return { index, command: labels[index], ok: false, error: error.message };
      }
      return { index, command: labels[index], ok: true, result: normalizeValue(value) };
    });
  }
}
