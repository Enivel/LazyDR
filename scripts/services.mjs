#!/usr/bin/env node
// Runs the SEO API (4111) and the web console (3100) together: restarts a crashed one with backoff, writes logs to
// logs/, and on Ctrl-C / SIGTERM stops both so the API can flush its database first.
//   pnpm services
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { proxyEnvironment } from "../apps/seo-agent/src/config/local-network.mjs";
import { toolPath } from "../apps/seo-agent/src/config/local-tools.mjs";
import { agentEnvironment, describePlan, localPorts, preflight, requireNode24, root } from "./local-runtime.mjs";

requireNode24();
const logs = resolve(root, "logs");
const LOCK_EXIT = 78;
const { webPort, agentPort } = localPorts(process.env);
const instance = randomUUID();
const services = [
  { name: "agent", port: agentPort, cwd: resolve(root, "apps/seo-agent"), args: ["--import", "tsx", "src/server.ts"], stopOn: [LOCK_EXIT] },
  { name: "web", port: webPort, cwd: resolve(root, "apps/web"), args: ["runtime/local-server.mjs"], stopOn: [] },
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
const localConfig = agentEnvironment();
const plan = await preflight(localConfig);
for (const line of describePlan(plan)) say(line);
if (plan.database === "unreadable") process.exit(1);
mkdirSync(logs, { recursive: true, mode: 0o700 });
if (!existsSync(resolve(root, "apps/web/.next/BUILD_ID"))) {
  say("Web 尚未构建，先执行 build…");
  const cwd = resolve(root, "apps/web");
  const next = createRequire(resolve(cwd, "package.json")).resolve("next/dist/bin/next");
  execFileSync(process.execPath, [next, "build"], { cwd, env: { ...process.env, PATH: toolPath() }, stdio: "inherit" });
}

let stopping = false;
const children = new Map();

function buildChildEnv(service) {
  const source = service.name === "agent" ? agentEnvironment() : process.env;
  let system = "";
  if (process.platform === "darwin" && source.PUBLISH_SYSTEM_PROXY !== "false") {
    try { system = execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 }); }
    catch { /* 未启用系统代理 */ }
  }
  return proxyEnvironment({
    ...source,
    PATH: toolPath(source),
    SEO_LOCAL_WEB_PORT: String(webPort),
    SEO_LOCAL_AGENT_PORT: String(agentPort),
    LAZYDR_LOCAL_INSTANCE: instance,
  }, system);
}

function start(service, attempt = 0) {
  if (stopping) return;
  const logFd = openSync(resolve(logs, `${service.name}.log`), "a");
  const child = spawn(process.execPath, service.args, { cwd: service.cwd, detached: true, stdio: ["ignore", logFd, logFd], env: buildChildEnv(service) });
  closeSync(logFd);
  children.set(service.name, child);
  const startedAt = Date.now();
  say(`${service.name} 已启动（pid ${child.pid}）`);
  child.on("error", () => {
    children.delete(service.name);
    say(`无法启动 ${service.name}，请用 pnpm doctor 检查本机环境。`);
    void shutdown(1);
  });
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
