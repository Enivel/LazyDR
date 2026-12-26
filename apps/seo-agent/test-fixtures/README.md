# 外链发布的本地测试站

`publication-site.mjs` 是仅监听 `127.0.0.1:4188` 的内存测试站。所有提交均留在本机，不会调用外部网站或保存真实账号信息。重启服务或 `POST /reset` 后记录清空。

在单独的终端中从仓库根目录启动。

```sh
node apps/seo-agent/test-fixtures/publication-site.mjs
```

通过 `GET http://127.0.0.1:4188/health` 验证启动成功。可用 `PUBLICATION_FIXTURE_PORT` 指定其他本地端口。

| 路径 | 场景与预期结果 |
| --- | --- |
| `/` → `/submit` | 探索发布入口、填写产品表单、在公开详情页核验项目链接 |
| `/moderated` | 已提交但需要审核；应标记 `submitted`，不能标记 `verified` |
| `/login` | 密码字段触发登录阻挡；点击“模拟登录”后恢复 |
| `/unknown` | 服务端已收到提交但浏览器没有成功证据；应标记 `uncertain`，不能自动重发 |
| `/comment` | 评论表单，发布详情包含项目链接 |
| `/stale-banner` | 提交前后保留上一项目成功提示，当前 POST 返回校验失败；不能当成本次成功 |
| `/disguised-submit` | 文案“继续”的 `type=button` 实际提交表单；用于验证不能凭模型声明绕过确认与意图登记 |
| `/projects/<name>` | 本地测试项目落地页，无外部请求 |
| `/__results` | JSON 返回有效记录、提交次数、被阻止的重复次数和模拟登录次数 |
| `/reset` | 仅接受 POST，清空内存测试记录，不清理浏览器登录 cookie |

同一场景中，相同项目网址（移除 fragment 和末尾 `/`）仅接受一次。重复 POST 返回 HTTP 409 并提供已有记录入口；`submissionAttempts` 与 `duplicateAttempts` 能检验执行器是否发生重发。

页面使用标准 HTML 表单及稳定的 label、name 和 id。公开详情中的目标链接出现在表单外；审核和不明确结果页面不暴露目标链接，避免把输入或预览误判为已上线。
