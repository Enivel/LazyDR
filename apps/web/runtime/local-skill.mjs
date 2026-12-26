import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../../skills/lazydr/SKILL.md", import.meta.url), "utf8");

export function buildLocalSetupPrompt(origin) {
  return `请只连接这台电脑上自部署的 LazyDR 工作台 ${origin}。只允许 HTTP 回环地址 127.0.0.1 或 localhost 加实际端口，直连且不跟随重定向。先只读 GET ${origin}/api/auth/me，确认 mode=local、role=admin、isAdmin=true、authenticated=false、tenant=null，再读取同源 ${origin}/skill.md。无需登录、OAuth 或设备授权。优先用同源 API，只有已核实来自本仓库、端口匹配的本机 seo-tools stdio MCP 才能使用。停用冲突的旧连接需要先征得我同意。地址或身份不符就停止，不切换到云端。只读验证连接，不创建或发布任务，不改设置。`;
}

export function buildLocalSkill(origin, agentPort = 4111) {
  return source.replace(/http:\/\/127\.0\.0\.1:(3100|4111)/g, (_, port) =>
    port === "3100" ? origin : `http://127.0.0.1:${agentPort}`);
}
