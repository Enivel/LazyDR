import { lstatSync } from "node:fs";
import { join } from "node:path";
import { localPorts, requireNode24, root } from "./local-runtime.mjs";

requireNode24();
const { webPort, agentPort } = localPorts(process.env);
const entry = join(root, "apps/mcp/dist/index.js");
if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) {
  throw new Error("未找到本仓库编译的 MCP 入口，请先执行 pnpm build:mcp。");
}

console.log(JSON.stringify({
  mcpServers: {
    "seo-tools": {
      command: process.execPath,
      args: [entry],
      env: {
        SEO_AGENT_BASE_URL: `http://127.0.0.1:${agentPort}`,
        SEO_LOCAL_WEB_PORT: String(webPort),
      },
    },
  },
}, null, 2));
