import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataForSeoReadiness, hasExecutable, toolPath } from "../apps/seo-agent/src/config/local-tools.mjs";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentRoot = join(root, "apps/seo-agent");
const requireAgent = createRequire(join(agentRoot, "package.json"));

export function requireNode24(version = process.versions.node) {
  if (!(Number(version.split(".")[0]) >= 24)) throw new Error("LazyDR 需要 Node.js 24 或更高版本。请检查当前进程使用的 Node 绝对路径。");
}

export function localPorts(env) {
  function port(value) {
    if (!/^\d{4,5}$/.test(String(value)) || Number(value) < 1024 || Number(value) > 65535) throw new Error("本地端口必须是 1024 到 65535 的整数");
    return Number(value);
  }
  const webPort = port(env.SEO_LOCAL_WEB_PORT ?? 3100);
  const agentPort = port(env.SEO_LOCAL_AGENT_PORT ?? 4111);
  if (webPort === agentPort) throw new Error("Web 和 API 必须使用不同端口");
  return { webPort, agentPort };
}

export function agentEnvironment(env = process.env, dir = agentRoot) {
  let parse;
  try { ({ parse } = requireAgent("dotenv")); }
  catch { throw new Error("未找到运行依赖，请先执行 pnpm install --frozen-lockfile。"); }
  const load = (name) => {
    const file = join(dir, name);
    return existsSync(file) ? parse(readFileSync(file)) : {};
  };
  // 与 config/env.ts 的加载顺序一致。不要把 API 凭据复制给 Web、构建或 MCP 进程。
  return { ...load(".env"), ...env, ...load(".env.local") };
}

// 只打开未被服务占用的库。所有过滤和计数都在 SQLite 内完成，不输出项目、凭据、域名或任务 ID。
async function inspectSaved(file) {
  if ([file + ".lock", file + "-wal", file + "-journal"].some((path) => existsSync(path))) return { state: "busy" };
  if (!existsSync(file)) return { state: "new" };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    const table = (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const info = { state: "existing" };
    if (table("lb_meta")) {
      const setting = (key) => db.prepare("SELECT value FROM lb_meta WHERE key=? AND value IN ('0','1','true','false')").get(key)?.value;
      info.runner = setting("runner_enabled");
      info.cloud = setting("cloud_sync_enabled");
      info.hasDevice = !!db.prepare("SELECT 1 FROM lb_meta WHERE key='cloud_node_id' AND length(value)>0").get();
      info.bound = !!db.prepare("SELECT 1 FROM lb_meta WHERE key='cloud_device_binding' AND length(value)>0").get();
      info.dfs = db.prepare(`SELECT json_extract(value,'$.enabled')=1 AS enabled,
        json_extract(value,'$.source')='manual' AS manual, length(json_extract(value,'$.encrypted'))>0 AS saved
        FROM lb_meta WHERE key='dataforseo_config' AND json_valid(value)`).get();
      info.model = db.prepare(`SELECT CASE WHEN json_extract(value,'$.provider') NOT IN ('openai') THEN 0
        ELSE length(trim(json_extract(value,'$.apiKey')))>0 END AS saved FROM lb_meta WHERE key='model.config' AND json_valid(value)`).get()?.saved;
    }
    if (table("lb_jobs") && table("lb_batches")) {
      const bypass = table("lb_meta") ? `j.id IN (SELECT i.value FROM lb_meta m,
        json_each(CASE WHEN json_valid(m.value) THEN m.value ELSE '[]' END) i WHERE m.key='runner_bypass_job_ids')` : "0";
      info.queue = db.prepare(`SELECT count(CASE WHEN j.status='queued' THEN 1 END) AS queued,
        count(CASE WHEN j.status='queued' AND b.status='running' THEN 1 END) AS runnable,
        count(CASE WHEN j.status='queued' AND b.status='running' AND ${bypass} THEN 1 END) AS bypass,
        count(CASE WHEN j.status='running' THEN 1 END) AS interrupted
        FROM lb_jobs j LEFT JOIN lb_batches b ON j.batch_id=b.id WHERE j.status IN ('queued','running')`).get();
    }
    return info;
  } finally { db.close(); }
}

export async function preflight(env, dir = agentRoot, home = homedir()) {
  const file = resolve(dir, env.SEO_AGENT_DB_PATH ?? "data/seo-tools.sqlite");
  const saved = await inspectSaved(file).catch(() => ({ state: "unreadable" }));
  if (["busy", "unreadable"].includes(saved.state)) return { database: saved.state };
  const runner = saved.runner === undefined ? env.PUBLISH_RUNNER_ENABLED !== "false" : !["0","false"].includes(saved.runner);
  const cloud = saved.cloud === undefined ? !/^(0|false|off)$/i.test(env.SEO_CLOUD_ENABLED?.trim() ?? "") : saved.cloud === "1";
  const source = (value, variable) => value !== undefined ? "数据库" : variable != null ? "环境" : "默认";
  const modelDefault = (!env.PUBLISH_MODEL_PROVIDER || env.PUBLISH_MODEL_PROVIDER === "openai") && Boolean(env.DEEPSEEK_API_KEY);
  return {
    database: saved.state,
    runner, runnerSource: source(saved.runner, env.PUBLISH_RUNNER_ENABLED),
    cloud, cloudSource: source(saved.cloud, env.SEO_CLOUD_ENABLED),
    legacyDevice: Boolean(saved.hasDevice && !saved.bound),
    queue: saved.queue ?? { queued: 0, runnable: 0, bypass: 0, interrupted: 0 },
    model: Boolean(saved.model ?? modelDefault),
    dataForSeo: dataForSeoReadiness({ enabled: !!saved.dfs?.enabled, source: saved.dfs?.manual ? "manual" : "cli",
      hasCredentials: !!saved.dfs?.saved }, env, home),
  };
}

export function describePlan(plan) {
  if (plan.database === "busy") return ["数据库有运行锁或事务文件，已跳过读取。请在停服备份后检查旧队列与同步开关。"];
  if (plan.database === "unreadable") return ["无法读取数据库，旧队列与公共库状态未知。请先检查权限和备份。"];
  const { queued, runnable, bypass, interrupted } = plan.queue;
  return [
    `调度器${plan.runner ? "开启" : "暂停"}（${plan.runnerSource}），公共外链库${plan.cloud ? "开启" : "关闭"}（${plan.cloudSource}）。数据库内已保存的开关优先于环境变量。`,
    `已有 ${queued} 条排队，其中 ${runnable} 条属于运行中批次，${bypass} 条已单独放行，${interrupted} 条执行中断待恢复。`,
    "启动会恢复中断任务，已提交的仅核验。排队遵循原调度顺序，暂停时已放行任务仍可运行。旧队列可能产生实际发布和模型费用。",
    plan.cloud ? "公共库会自动登记或复用凭据、下载与贡献过滤后的共享数据。换机或更换数据库路径会绑定独立设备。" : "公共库已关闭，本地流程可继续。",
    ...(plan.legacyDevice ? ["检测到未绑定的旧设备身份。首次升级会为本机换发随机身份，请勿复制本机状态目录。"] : []),
    `模型凭据${plan.model ? "已设置，未验证" : "未设置"}。${plan.dataForSeo.message}`,
  ];
}

export function installation(env = process.env) {
  const deps = ["apps/seo-agent/node_modules/tsx", "apps/seo-agent/node_modules/undici", "apps/web/node_modules/next", "apps/mcp/node_modules/zod"];
  const missing = deps.filter((item) => !existsSync(join(root, item)));
  const path = toolPath(env);
  return {
    ready: !missing.length,
    lines: [
      `Node ${process.versions.node} · ${process.execPath}`,
      missing.length ? "依赖不完整，请执行 pnpm install --frozen-lockfile。" : "依赖已安装。",
      hasExecutable(env.EGO_BROWSER_BIN || "ego-browser", path) ? "已找到 ego-browser，尚未连接浏览器。" : "未找到 ego-browser，浏览器派单前请安装 Ego Lite 并检查 PATH。",
      existsSync(join(root, "apps/web/.next/BUILD_ID")) ? "Web 有构建产物，升级后请重新构建。" : "Web 未构建，首次启动将自动构建。",
      existsSync(join(root, "apps/mcp/dist/index.js")) ? "本地 MCP 有构建产物，升级后请重新构建。" : "使用本地 MCP 前请执行 pnpm build:mcp。",
    ],
  };
}
