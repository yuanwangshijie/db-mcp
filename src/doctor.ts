import net from "node:net";
import { loadConfig } from "./config.js";
import { Registry } from "./registry.js";
import { errorMessage } from "./util.js";

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(10, " ")} ${value}`);
}

function tcpCheck(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`TCP 连接超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function runDoctor(): Promise<void> {
  console.log("== DB MCP 自检 ==\n");

  let cfg;
  try {
    cfg = loadConfig();
  } catch (error) {
    console.log(`✗ 配置错误：${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  const registry = new Registry(cfg);
  const list = registry.list();

  line("连接数", String(list.length));
  line("写操作", cfg.allowWrite ? "开启（可写）" : "关闭（只读）");
  line("行数上限", String(cfg.maxRows));
  line("输出上限", `${cfg.maxOutputBytes} bytes`);
  console.log("");

  let allOk = true;
  try {
    for (const item of list) {
      const target = registry.resolve(item.name);
      const via = item.tunnel ? "SSH 隧道" : "直连";
      console.log(`[${item.name}] ${item.type} ${item.host}:${item.port} (${via})`);
      line(
        "配置",
        `database=${item.database ?? "-"} schema=${item.schema ?? "-"}${item.type === "redis" ? ` db=${item.redisDb}` : ""} auth=${item.auth} timeout=${item.timeoutMs}ms`,
      );

      if (!item.tunnel) {
        try {
          await tcpCheck(item.host, item.port, item.timeoutMs);
          line("TCP", "✓ 端口可连接");
        } catch (error) {
          allOk = false;
          line("TCP", `✗ ${errorMessage(error)}`);
          console.log("");
          continue;
        }
      }

      try {
        const probe = await target.client.probe();
        line("认证", `✓ 连接成功（${item.type}）`);
        line("版本", `✓ ${probe.version}`);
      } catch (error) {
        allOk = false;
        line("认证", `✗ ${errorMessage(error)}`);
      }
      console.log("");
    }
  } finally {
    await registry.closeAll();
  }

  if (allOk) {
    console.log("自检通过，可以接入 MCP 客户端。");
  } else {
    console.log("自检未完全通过，请按上面的 ✗ 项排查。");
    process.exitCode = 1;
  }
}
