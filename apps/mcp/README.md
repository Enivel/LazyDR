# `@seo-tools/mcp`

`seo-tools` 是本机 stdio 服务。客户端、工作台、API 在同一台电脑上运行。先核对旧客户端中是否有指向云端或其他机器的连接，避免同名误用。只给可信客户端授权。

## 安装与检查

```sh
pnpm install --frozen-lockfile
pnpm doctor
pnpm build:mcp
pnpm -s mcp:config
```

将最后一条命令输出的 JSON 合并进客户端。它只打印配置，不修改客户端。`command` 是当前 Node.js 24 或更高版本的绝对路径，`args` 只包含本仓库 `apps/mcp/dist/index.js` 的绝对路径。GUI 和非交互终端可能不会加载 nvm。升级 Node 后重新生成配置。

检查已有队列和公共库偏好后，用 `pnpm services` 启动工作台及 API。自定义端口时，对 `pnpm services`、`pnpm -s mcp:config` 和 `pnpm skill:install` 使用相同的 `SEO_LOCAL_WEB_PORT`、`SEO_LOCAL_AGENT_PORT`。

```json
{
  "mcpServers": {
    "seo-tools": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/LazyDR/apps/mcp/dist/index.js"],
      "env": {
        "SEO_AGENT_BASE_URL": "http://127.0.0.1:4111",
        "SEO_LOCAL_WEB_PORT": "3100"
      }
    }
  }
}
```

## 核对工作台

1. 先只读请求工作台 `GET http://127.0.0.1:3100/api/auth/me`，核对 `mode=local`、`role=admin`、`isAdmin=true`、`authenticated=false` 和 `tenant=null`。再从同一地址读取 `/skill.md`。只接受 HTTP 回环地址 `127.0.0.1` 或 `localhost` 加实际端口，禁止跟随重定向。
2. 首选同源 HTTP。若使用上面核实过的本机 MCP，每次业务请求前它还会核对两个端口及与 API `/health` 共享的启动标识。该标识用于发现串接实例，不能替代对本机和客户端的信任。分开启动的开发进程没有该标识，此时用工作台同源 HTTP。
3. 连接检查只调用 `list_projects` 和 `get_runner_status`。不要创建任务、启动旧队列或调用付费接口。需要持久化指引时，可在仓库根目录运行 `pnpm skill:install`，已有自定义 [Skill](../../skills/lazydr/SKILL.md) 会保留。
4. 使用 `list_batches({batchId})` 查看 `jobIds`，`list_jobs({jobIds})` 从 `records` 读取结果。调度手动暂停时，显式指定 1 至 5 个站点的批次默认可能直接执行。只要求排队时先确认暂停，再传 `runWhilePaused=false`。全局开启时该参数不会暂停队列。

## 批量导入站点

使用 `import_sites` 将公开站点写入本机外链库。传 `{"urls":["https://directory.example.org/submit"]}` 或 `{"csv":"url\nhttps://directory.example.org/submit"}`。每批最多 1,000 条，JSON 请求体上限 512,000 字节。只提供网址列，工具不读取文件路径。重复域名保留原记录。

`added` 是本地新增数，`queued` 是进入预筛或智能识别的数量。`skipped` 给出重复、无效和黑名单记录的数据行号。后台按本机预算处理，开启共享时定时贡献合格资料。用 `get_site_detail` 查看单站的 `contribution`。导入不会创建发布任务。

## 工具一览（28 个）

- **项目与资料**：`list_projects`、`get_project_overview`、`generate_project_profile`、`create_project`、`update_project`、`upload_project_media`、`get_project_backlink_profile`、`update_project_publish_strategy`
- **任务与调度**：`create_batch`、`list_batches`、`control_batch`、`list_jobs`、`get_job_detail`、`manage_job`、`get_runner_status`、`control_runner`
- **站点与统计**：`list_sites`、`get_site_detail`、`add_site`、`import_sites`、`get_meta_and_tags`、`get_dashboard_stats`、`get_daily_stats`、`get_usage_stats`
- **长期发文阵地**：`list_article_channels`、`list_articles`、`create_article`、`publish_article`
