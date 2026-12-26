# dsh 外链工作台插件

这个包把 SEO 项目的可视化发布工作台安装到 dsh Web 的正式全局面板，并把 dsh 当前配置的模型提供给 SEO 发布执行器。浏览器操作、发布状态、去重与经验归档仍由 SEO 服务负责；插件不运行第二套发送器，也不直接写数据库。

## 启动

需要已安装的 `dsh`、Node.js 22 或更新版本，以及已经运行的 SEO API（4111）与 Web（3100）。先在 `apps/seo-agent/.env.local` 中配置相同的本地桥接凭据：

```dotenv
SEO_DSH_URL=http://127.0.0.1:3081
SEO_DSH_BRIDGE_TOKEN=<至少32字符的随机凭据>
```

环境文件权限应为 `600`。不把实际凭据提交到 Git、写进命令参数或日志。DeepSeek 或其他模型的凭据继续使用 dsh 原有设置，无需另外填写。

在另一个终端从仓库根目录启动插件。

```sh
pnpm --filter @seo-tools/dsh-seo start
```

启动器通过 Node 原生 `--env-file` 读取同一环境文件，在项目根目录启动 `dsh --profile web`，用 `--patch` 加载本地插件，固定监听 `127.0.0.1:3081`。它不修改全局安装和默认 profile，不影响已有 3080 实例。退出或中断启动器会中断其 dsh 子进程。

补丁关闭 dsh 默认的带认证令牌 URL 日志与自动打开浏览器。首次访问仍遵循 dsh 自身的浏览器认证机制。登录 dsh Web 后点击左侧「外链工作台」；`?panel=seo-workbench` 可在已认证页面上直接选中面板。

## 正式扩展点

本机验证版本是 dsh CLI `0.1.5-rc.1`；其实际安装的 Web 与模型组件版本为 `0.1.5-rc.2`。

- `package.json` 的 `dsh.client` 声明客户端组件和依赖，`./client` 导出由 dsh 的模块注册器发现。
- `sidebar.panellist` 注册中文导航条目，`main` keyed slot 注册中心面板；保留原有对话与侧栏。
- 客户端使用宿主共享的 React。包没有独立 React、副本构建器或额外依赖。
- 工作台通过 iframe 载入 `http://127.0.0.1:3100/publish?embedded=1`，保证业务界面只有一个实现。
- Host 通过 `ctx.webServer.register` 注册路由，使用 `ctx.agentDefaultModel.currentSelection()` 和 `ctx.llm.stream()`。每次请求实时读取 dsh 默认模型及 reasoning 配置。

## 模型桥接口

所有接口仅支持 loopback，检查 Host 和 Origin。`/seo/plan` 与 `/seo/status` 必须由本地 SEO 服务发送 `Authorization: Bearer <SEO_DSH_BRIDGE_TOKEN>`，拒绝浏览器直接调用，不启用 CORS。

### `POST /seo/plan`

请求：

```json
{
  "system": "只根据提供的页面证据选择动作，按既定 schema 输出。",
  "user": "项目资料、页面观察、已有经验和执行历史",
  "maxTokens": 4096
}
```

`system`、`user` 必须是非空字符串；`maxTokens` 可省略，范围 256–16384。请求上限 256 KiB，默认模型调用超时 120 秒。客户端断开或插件卸载会取消底层调用。

成功响应直接返回模型产生的单个 JSON 对象。SEO 执行器必须继续按动作 schema 校验，桥接成功不代表动作合法，也不代表发布成功。推理文本不返回，截断、模型错误、流中断、非对象 JSON 或解析失败均拒绝。插件不会执行任何模型返回的命令。

失败响应为 `{ "error": "稳定错误码", "message": "中文原因" }`。主要错误码：

| 错误码 | HTTP | 处理 |
| --- | --- | --- |
| `BRIDGE_NOT_CONFIGURED` / `UNAUTHORIZED` | 503 / 401 | 检查两个服务的共享环境配置 |
| `MODEL_NOT_CONFIGURED` / `MODEL_AUTH` | 503 | 在 dsh 中修复模型或凭据 |
| `MODEL_RATE_LIMIT` | 429 | 保留当前观察，稍后继续 |
| `MODEL_TIMEOUT` | 504 | 本次调用取消，不执行动作 |
| `MODEL_FAILED` / `MODEL_INCOMPLETE` / `MODEL_INVALID_JSON` | 502 | 保留现场，重新请求前先记录失败 |
| `INVALID_REQUEST` / `REQUEST_TOO_LARGE` | 400 / 413 | 修正请求或缩小页面观察 |

### `GET /seo/status`

返回 `{ ready, provider, model, reasoningEffort?, pluginVersion }`。`ready` 仅表示当前 provider 已注册，不保证远端认证或模型请求一定成功；真实请求以 `/seo/plan` 结果为准。

### `GET /seo/config`

供 dsh 页面同源读取非敏感 UI 配置：`workbenchUrl`、SEO API 的健康状态、桥接是否已配置及当前模型名称。不返回任何凭据。

### `GET /seo/browser-entry`

与 `/seo/plan` 相同的本地服务认证要求。返回 `{ url }`，值是 dsh 官方 `ctx.connection.authenticatedUrl()` 生成的当前实例登录入口，含 `#seo-workbench` 用于登录后选中工作台。该地址含短期启动令牌，只能由服务在内存中接收并跳转，禁止写入日志、通知或页面文案。浏览器完成 dsh 的令牌交换后使用正常 cookie，会清理地址栏认证参数。

## 验证

```sh
pnpm --filter @seo-tools/dsh-seo build
pnpm --filter @seo-tools/dsh-seo test
```

测试使用短生命周期本机 HTTP 服务器与模拟 dsh 模型流，覆盖当前模型继承、JSON 结果、身份校验、跨站拒绝、请求上限、provider 覆盖拒绝、截断/错误拒绝、取消以及正式 UI slot 注册；不会发出外链或消耗真实模型额度。
