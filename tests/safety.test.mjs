import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isDangerousRedisReadCommand } from "../dist/db/redis.js";
import { registerTools } from "../dist/tools/index.js";
import { checkReadonlySql } from "../dist/util.js";

test("SQL readonly rejects session side effects unless explicitly allowed", () => {
  assert.equal(checkReadonlySql("SELECT 1"), "cursor");
  assert.throws(() => checkReadonlySql("SELECT pg_terminate_backend(123)"), /会话副作用/);
  assert.equal(checkReadonlySql("SELECT pg_terminate_backend(123)", true), "cursor");
  assert.throws(() => checkReadonlySql("SELECT GET_LOCK('job', 0)"), /会话副作用/);
});

test("Redis dangerous reads require an explicit opt-in", () => {
  assert.equal(isDangerousRedisReadCommand("KEYS", ["*"]), true);
  assert.equal(isDangerousRedisReadCommand("HGETALL", ["hash"]), true);
  assert.equal(isDangerousRedisReadCommand("SCAN", ["0", "COUNT", "1000"]), false);
  assert.equal(isDangerousRedisReadCommand("SCAN", ["0", "COUNT", "1001"]), true);
  assert.equal(isDangerousRedisReadCommand("LRANGE", ["list", "0", "999"]), false);
  assert.equal(isDangerousRedisReadCommand("LRANGE", ["list", "0", "1000"]), true);
  assert.equal(isDangerousRedisReadCommand("ZRANGEBYSCORE", ["z", "-inf", "+inf", "LIMIT", "0", "50"]), false);
  assert.equal(isDangerousRedisReadCommand("XRANGE", ["stream", "-", "+"]), true);
  assert.equal(isDangerousRedisReadCommand("XRANGE", ["stream", "-", "+", "COUNT", "50"]), false);
});

test("all tool schemas register with the current MCP SDK", () => {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  assert.doesNotThrow(() =>
    registerTools(server, {}, {
      connections: [],
      allowWrite: true,
      maxRows: 100,
      maxOutputBytes: 10000,
    }),
  );
});
