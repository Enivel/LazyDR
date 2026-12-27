# Community sharing and local data

[中文说明](#公共库与本机数据) · [Quick start](README.md)

This page describes a fresh self-hosted installation using the default community connection. The hosted web service has a separate [privacy page](https://lazydr.com/privacy).

## Choose before first launch

Sharing with `https://lazydr.com` is **on by default**. The first connection is automatic. The workbench generates a random device identifier and installation credential. The credential is encrypted on disk using the local vault. The service stores its hash, device association, timestamps, a daily network digest for registration limits, and contribution history for attribution and moderation. There is no cloud account or administrator grant.

To avoid contacting the community catalog on first start, set `SEO_CLOUD_ENABLED=false` in `apps/seo-agent/.env.local` before launching, or run `SEO_CLOUD_ENABLED=false pnpm services`. The preference saved under **设置 → 公共外链库** takes precedence once set. The switch covers all projects in this installation and persists across restarts.

| Category | What the default connection does |
| --- | --- |
| Public catalog | Downloads public site information, tags, instructions, replay steps and form structures. Contributes eligible public source domains, entry paths, labels, metrics, requirements, status and filtered notes. |
| Successful runs | Shares reusable steps, field names, action order, content format, template field mappings, outcomes and examples using placeholders. Actual project values are filled on the local machine. |
| Optional collaborative discovery | Exchanges public peer domains, referring domains and scores. Monitoring uses a pseudonymous project identifier and public referral signals. Treat these as potentially linkable. |
| Local records | Project records, landing-page fields, contact data, account secrets, submission text, screenshots, job logs, local human guidance and local blacklist entries are excluded from the default contribution payload. |

Bulk import reads only the URL column. Screening can contact the source sites and, if configured, your classification provider. The community catalog does not receive the CSV. New sites need a public entry URL, status, link type and a useful tag. Blocked and unsupported sites also need a reason code and explanation. Turning sharing off cancels pending contributions without stopping local processing. Turning it back on does not automatically publish the local backlog.

Do not write private information into notes, labels, page titles or public paths. The assistant is instructed to record only generic actions. The sync client filters known project fields and sensitive patterns, but free text and unusual identifiers can still reveal context. Use the local-only setting for confidential work.

When switched off, the workbench stops future catalog sync and collaborative discovery. Local projects, locally stored sites and replay remain available. Turning off the switch does not retract data already sent or remove copies downloaded by others. Previously configured personal or administrator connections can have different permissions.

## Other connections and storage

- The local site miner independently checks public lists from dev.to and Show HN (via Algolia) by default. These requests ask for public articles and listings. To stop them, open **外链库管理 → 自动挖链**, clear **同时收集公共新品榜单种子（dev.to + Show HN）** and save the rules. Catalog sync can be off while these feeds are on.
- AI providers receive the task context required for the operations you request. Optional research providers receive queries. Publishing sends information to your chosen destinations. Web fonts may be fetched from Google. The community switch does not control these connections.
- Treat `apps/seo-agent/data/`, `.env.local`, profiles, backups, evidence, and `logs/` as private. Some credentials are encrypted with `data/publication-auth.key`. The database and media as a whole are not encrypted by this feature.
- This workbench is designed for a trusted machine and a local administrator. Keep the loopback ports private. Report accidental exposure via [private security reporting](SECURITY.md).

## Device migration

Each database path has a random marker under `~/.local/state/lazydr/`. Only its digest is saved alongside the database identity. The marker stays local and uses no hardware identifier. Keep it on the original computer and outside portable backups. Copying the entire user profile, including that marker and database at the same path, can duplicate the binding. Exclude the marker directory when migrating.

On first upgrade of an unbound database, or when its marker changes, LazyDR replaces the random device ID and automatic installation credential together. It registers only when sharing is enabled. Existing projects, jobs, preferences, administrator configuration and personal tokens are preserved. A revoked or unreadable installation stops sharing until reviewed. A copied fixed identifier requires a unique administrator setting on the destination. Never share the database or its vault key in support logs.

## 公共库与本机数据

以上说明适用于默认自动连接的自部署实例。首次运行会自动连接 `https://lazydr.com`，本地随机生成设备标识和安装凭据，凭据通过本机密钥加密保存。服务端保存凭据摘要、设备关联、时间、用于登记限流的每日网络摘要和贡献记录，便于追溯与纠错。无需创建云端账号，普通安装只有贡献者权限。

如果第一次启动就想关闭公共库，请先在 `apps/seo-agent/.env.local` 写入 `SEO_CLOUD_ENABLED=false`，或运行 `SEO_CLOUD_ENABLED=false pnpm services`。在 **设置 → 公共外链库** 保存偏好后，已保存的开关优先，作用于本机所有项目，重启后仍有效。

- **参与共建**时会交换公开来源域名、入口路径、标签、指标、提交要求、站点状态、过滤后的操作说明和成功回放。回放保留字段、操作顺序、格式、表单映射和成败统计。样例使用占位符，执行时才填入当前项目资料。
- **协同挖链**启用后还会交换公开同行域名、反链来源和评分。项目监控使用化名标识和公开来源信号，仍可能通过上下文建立关联。
- **默认贡献范围之外**包括项目档案、落地页字段、联系方式、账号凭据、提交正文、截图、任务日志、本机人工指导与黑名单。提示词要求只写通用步骤，客户端也会过滤已知项目字段和敏感格式。自由文本和特殊路径仍可能暴露信息，请勿把客户资料写进笔记、标签、标题或网址。保密项目建议直接关闭。
- **批量导入**只读取网址列。预筛会访问来源站点，智能识别按已有配置调用模型。公共库不接收 CSV 文件。新站须有公开入口、状态、外链类型和有效标签。无法发送或不支持的站点还须提供原因码和说明。
- **关闭后**停止后续公共库同步和协同挖链，取消待上传的站点贡献，保留本地站点、项目、回放和本机处理。重新开启不会自动补传全部历史记录。已上传的内容和他人下载的副本不会自动撤回。旧个人令牌及管理员预设连接的权限可能不同。
- **公开榜单**由本地挖链器独立读取，默认开启。即使关闭公共库，程序仍可能请求 dev.to 文章列表和详情，以及 Show HN（通过 Algolia）的公开列表。可在 **外链库管理 → 自动挖链** 中取消勾选 **同时收集公共新品榜单种子（dev.to + Show HN）** 并保存规则。
- **其他网络连接**由具体操作决定。模型会接收任务上下文，数据服务接收查询，目标站点接收提交内容，网页可能加载 Google 字体。公共库开关只管理公共库相关请求。
- **本机安全**请妥善保管 `apps/seo-agent/data/`、环境文件、浏览器目录、证据、备份和日志。部分凭据采用本机密钥加密，项目库和素材并未整体加密。不要把免登录的本机端口暴露给其他人。发现泄漏请使用[私密反馈渠道](SECURITY.md)。

### 换机与设备标识

每个数据库路径对应一份随机标记，保存在本机 `~/.local/state/lazydr/`。数据库只保存标记摘要。随机标记不依赖硬件序列号，也不会上传。请勿跨设备复制该目录，整机克隆时连同标记和相同路径一起复制可能导致身份重复。

旧版未绑定数据库首次升级、换机或更换库路径后，本机会同时更换随机设备 ID 和自动安装凭据。只在共享开启时登记。项目、任务、同步开关、个人令牌和管理员配置保留。原安装已撤销或密文不可读时，先检查备份与本机密钥。管理员使用固定 ID 时，迁移后要设置独立值。请勿把数据文件或密钥提交到仓库。
