#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerArticleTools } from "./tools/articles.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerSiteAndStatsTools } from "./tools/sites.js";
import { registerTaskTools } from "./tools/tasks.js";

const server = new McpServer({
  name: "seo-tools",
  version: "0.1.0",
});

registerProjectTools(server);
registerTaskTools(server);
registerSiteAndStatsTools(server);
registerArticleTools(server);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("[seo-tools-mcp] 启动失败:", error);
  process.exit(1);
});
