import net from "node:net";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import type { Client as SshConn, ClientChannel, ConnectConfig } from "ssh2";
import type { ConnectionEntry, SshConfig } from "./config.js";

const { Client } = ssh2;

function normalizeFingerprint(value: string): string {
  const trimmed = value.trim().replace(/^SHA256:/i, "");
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  return Buffer.from(trimmed, "base64").toString("hex").toLowerCase();
}

async function resolvePrivateKey(raw: string): Promise<string> {
  if (raw.includes("-----BEGIN")) return raw.replace(/\\n/g, "\n");
  const file = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  return await readFile(file, "utf8");
}

// 数据库连接端点：配置了 SSH 跳板机时，通过 SSH forwardOut 建立本地端口转发
export class Endpoint {
  private server?: net.Server;
  private localPort?: number;
  private serverStarting?: Promise<number>;
  private ssh?: SshConn;
  private sshReady = false;
  private sshConnecting?: Promise<SshConn>;
  private closed = false;

  constructor(private readonly entry: ConnectionEntry) {}

  get usesTunnel(): boolean {
    return Boolean(this.entry.ssh);
  }

  async address(): Promise<{ host: string; port: number }> {
    const sshCfg = this.entry.ssh;
    if (!sshCfg) return { host: this.entry.host, port: this.entry.port };
    const port = await this.ensureServer();
    // 先建立 SSH 连接，让认证/指纹错误直接暴露给调用方
    await this.getSsh(sshCfg);
    return { host: "127.0.0.1", port };
  }

  private ensureServer(): Promise<number> {
    if (this.localPort) return Promise.resolve(this.localPort);
    if (this.serverStarting) return this.serverStarting;

    const entry = this.entry;
    const promise = new Promise<number>((resolve, reject) => {
      const server = net.createServer((socket) => {
        void this.pipeSocket(socket);
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (typeof addr === "string" || !addr) {
          reject(new Error("本地转发端口启动失败"));
          return;
        }
        this.server = server;
        this.localPort = addr.port;
        server.on("error", () => undefined);
        resolve(addr.port);
      });
    });
    this.serverStarting = promise;
    promise.catch(() => {
      if (this.serverStarting === promise) this.serverStarting = undefined;
    });
    void entry;
    return promise;
  }

  private async pipeSocket(socket: net.Socket): Promise<void> {
    try {
      const entry = this.entry;
      if (!entry.ssh) {
        socket.destroy();
        return;
      }
      const ssh = await this.getSsh(entry.ssh);
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        ssh.forwardOut("127.0.0.1", socket.remotePort ?? 0, entry.host, entry.port, (error, stream) => {
          if (error) reject(error);
          else resolve(stream);
        });
      });
      socket.pipe(channel).pipe(socket);
      const closeSocket = () => {
        if (!socket.destroyed) socket.destroy();
      };
      const closeChannel = () => {
        try {
          channel.close();
        } catch {
          // ignore
        }
      };
      channel.on("close", closeSocket);
      channel.on("error", closeSocket);
      socket.on("close", closeChannel);
      socket.on("error", closeSocket);
    } catch {
      if (!socket.destroyed) socket.destroy();
    }
  }

  private getSsh(sshCfg: SshConfig): Promise<SshConn> {
    if (this.ssh && this.sshReady) return Promise.resolve(this.ssh);
    if (this.sshConnecting) return this.sshConnecting;

    const promise = (async () => {
      const cfg: ConnectConfig = {
        host: sshCfg.host,
        port: sshCfg.port,
        username: sshCfg.username,
        password: sshCfg.password,
        privateKey: sshCfg.privateKey ? await resolvePrivateKey(sshCfg.privateKey) : undefined,
        passphrase: sshCfg.passphrase,
        readyTimeout: this.entry.timeoutMs,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
      };
      let handshakeError: Error | undefined;
      if (sshCfg.hostFingerprint) {
        const expected = normalizeFingerprint(sshCfg.hostFingerprint);
        cfg.hostHash = "sha256";
        cfg.hostVerifier = (hashedKey: string) => {
          const actual = normalizeFingerprint(hashedKey);
          if (actual === expected) return true;
          handshakeError = new Error(
            `SSH 主机指纹不匹配：期望 ${sshCfg.hostFingerprint}，实际 SHA256:${Buffer.from(actual, "hex").toString("base64")}`,
          );
          return false;
        };
      }

      return await new Promise<SshConn>((resolve, reject) => {
        const client = new Client();
        let settled = false;
        const fail = (error: Error) => {
          if (this.ssh === client) {
            this.ssh = undefined;
            this.sshReady = false;
          }
          if (!settled) {
            settled = true;
            reject(handshakeError ?? error);
          }
        };
        client.on("ready", () => {
          if (settled) return;
          settled = true;
          this.ssh = client;
          this.sshReady = true;
          resolve(client);
        });
        client.on("error", fail);
        client.on("close", () => {
          if (this.ssh === client) {
            this.ssh = undefined;
            this.sshReady = false;
          }
        });
        client.connect(cfg);
      });
    })();

    this.sshConnecting = promise;
    promise.then(
      () => {
        if (this.sshConnecting === promise) this.sshConnecting = undefined;
      },
      () => {
        if (this.sshConnecting === promise) this.sshConnecting = undefined;
      },
    );
    return promise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = undefined;
    }
    this.localPort = undefined;
    if (this.ssh) {
      try {
        this.ssh.end();
      } catch {
        // ignore
      }
      this.ssh = undefined;
      this.sshReady = false;
    }
  }
}
