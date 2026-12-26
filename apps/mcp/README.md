# `@seo-tools/mcp`

SEO 外链工作台的本地 MCP Server（Stdio 协议），通过本机 HTTP 调用运行中的 `seo-agent`（默认 `http://127.0.0.1:4111`）。

## 前置条件

1. 编译 MCP Server：
   ```bash
   pnpm build:mcp
   ```
2. 确保本地工作台后端已启动：
   ```bash
   pnpm services
   ```

## 客户端接入配置

将示例路径替换为实际的绝对路径。在任意支持 Stdio MCP 的客户端（Antigravity、Claude Code、Cursor、Claude Desktop 等）中加入如下配置：

```json
{
  "mcpServers": {
    "seo-tools": {
      "command": "node",
      "args": ["/absolute/path/to/LazyDR/apps/mcp/dist/index.js"],
      "env": {
        "SEO_AGENT_BASE_URL": "http://127.0.0.1:4111"
      }
    }
  }
}
```

## 工具一览（27 个）

- **项目与资料**：`list_projects`、`get_project_overview`、`generate_project_profile`、`create_project`、`update_project`、`upload_project_media`、`get_project_backlink_profile`、`update_project_publish_strategy`
- **任务与调度**：`create_batch`、`list_batches`、`control_batch`、`list_jobs`、`get_job_detail`、`manage_job`、`get_runner_status`、`control_runner`
- **站点与统计**：`list_sites`、`get_site_detail`、`add_site`、`get_meta_and_tags`、`get_dashboard_stats`、`get_daily_stats`、`get_usage_stats`
- **长期发文阵地**：`list_article_channels`、`list_articles`、`create_article`、`publish_article`
