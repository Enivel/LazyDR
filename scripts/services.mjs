#!/usr/bin/env node
// Runs the SEO API (4111) and the web console (3100) together: restarts a crashed one with backoff, writes logs to
// logs/, and on Ctrl-C / SIGTERM stops both so the API can flush its database first.
//   pnpm services
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const logs = resolve(root, "logs");
mkdirSync(logs, { recursive: true });
const LOCK_EXIT = 78; // the API refuses to start when another process owns the database; retrying cannot help

const webPort = Number(process.env.SEO_LOCAL_WEB_PORT ?? 3100);
const agentPort = Number(process.env.SEO_LOCAL_AGENT_PORT ?? 4111);
for (const port of [webPort, agentPort]) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("本地服务端口必须是 1024 到 65535 的整数");
}
if (webPort === agentPort) throw new Error("Web 和 API 必须使用不同端口");

const services = [
  { name: "agent", port: agentPort, cwd: resolve(root, "apps/seo-agent"), args: ["exec", "tsx", "src/server.ts"], stopOn: [LOCK_EXIT] },
  { name: "web", port: webPort, cwd: resolve(root, "apps/web"), args: ["start"], stopOn: [] },
];

const stamp = () => new Date().toISOString();
const say = (message) => console.log(`${stamp()} [services] ${message}`);
const portOpen = (port) => new Promise((done) => {
  const socket = createConnection({ port, host: "127.0.0.1" });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", () => done(false));
});

for (const service of services) {
  if (await portOpen(service.port)) {
    say(`端口 ${service.port} 已被占用（${service.name}），请先停止已有进程再运行。`);
    process.exit(1);
  }
}
if (!existsSync(resolve(root, "apps/web/.next/BUILD_ID"))) {
  say("web 尚未构建，先执行 build…");
  execFileSync("pnpm", ["--filter", "@seo-tools/web", "build"], { cwd: root, stdio: "inherit" });
}

let stopping = false;
const children = new Map();

/** 读取 macOS 系统代理（如 Clash 127.0.0.1:7897），让 Node 24 子进程 fetch 自动走系统代理访问海外站点 */
function buildChildEnv() {
  const env = {
    ...process.env,
    SEO_LOCAL_WEB_PORT: String(webPort),
    SEO_LOCAL_AGENT_PORT: String(agentPort),
  };
  if (!env.HTTP_PROXY && !env.HTTPS_PROXY && process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 });
      const host = /HTTPSProxy\s*:\s*(\S+)/.exec(out)?.[1] || /HTTPProxy\s*:\s*(\S+)/.exec(out)?.[1];
      const port = /HTTPSPort\s*:\s*(\d+)/.exec(out)?.[1] || /HTTPPort\s*:\s*(\d+)/.exec(out)?.[1];
      const enabled = /HTTPSEnable\s*:\s*1/.test(out) || /HTTPEnable\s*:\s*1/.test(out);
      if (enabled && host && port) {
        env.HTTP_PROXY = `http://${host}:${port}`;
        env.HTTPS_PROXY = `http://${host}:${port}`;
      }
    } catch { /* ignore */ }
  }
  if (env.HTTP_PROXY || env.HTTPS_PROXY) {
    env.NODE_USE_ENV_PROXY = env.NODE_USE_ENV_PROXY || "1";
    env.NO_PROXY = env.NO_PROXY || "127.0.0.1,localhost,::1";
  }
  return env;
}

function start(service, attempt = 0) {
  if (stopping) return;
  const logFd = openSync(resolve(logs, `${service.name}.log`), "a");
  const child = spawn("pnpm", service.args, { cwd: service.cwd, detached: true, stdio: ["ignore", logFd, logFd], env: buildChildEnv() });
  closeSync(logFd);
  children.set(service.name, child);
  const startedAt = Date.now();
  say(`${service.name} 已启动（pid ${child.pid}）`);
  child.on("exit", (code, signal) => {
    children.delete(service.name);
    if (stopping) return;
    if (service.stopOn.includes(code)) {
      say(`${service.name} 以退出码 ${code} 结束（见 logs/${service.name}.log），不再重试。`);
      shutdown(1);
      return;
    }
    // A service that ran for a while was healthy, so its failure counter starts over.
    const next = Date.now() - startedAt > 60_000 ? 0 : attempt + 1;
    const delay = Math.min(30_000, 2_000 * 2 ** next);
    say(`${service.name} 退出（${signal ?? code}），${Math.round(delay / 1000)} 秒后重启`);
    setTimeout(() => start(service, next), delay);
  });
}

function stopChild(child) {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode) return done();
    child.once("exit", done);
    try { process.kill(-child.pid, "SIGTERM"); } catch { done(); }
    setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } done(); }, 10_000).unref();
  });
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  say("正在停止服务（等待数据库落盘）…");
  await Promise.all([...children.values()].map(stopChild));
  say("已停止");
  process.exit(code);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

for (const service of services) start(service);
say(`本地管理员工作台：http://127.0.0.1:${webPort}（仅本机访问，无需登录）`);
