<p align="center">
  <a href="docs/lazydr.png"><img src="https://cdn.jsdelivr.net/gh/Enivel/LazyDR@2455328776e79d998a004b4c64a1f4479f54304d/docs/lazydr.png" alt="LazyDR 自部署外链工作台" width="100%"></a>
</p>

<div align="center">

[English](README.md) · [官网](https://lazydr.com) · [数据共享说明](PRIVACY.md) · [本地 MCP](apps/mcp/README.md) · [非商业许可](LICENSE)

</div>

# LazyDR 自部署版

**源码公开，仅限非商业用途。** 自部署版采用 [PolyForm Noncommercial 1.0.0](LICENSE)，不允许商用。

在自己的电脑上管理项目、寻找可以提交的站点，用 [Ego Lite 浏览器](https://lite.ego.app/) 完成授权发布，再核验链接是否真正上线。一次成功的操作可以保存为**站点笔记和可回放流程**。

例如，某个目录站要求先填产品名、网址和简介，再选择分类并提交。LazyDR 会记住按钮、字段和顺序。下一个项目复用这套流程时，工作台在本机填入新项目的资料。页面改版导致某一步对不上时，助手会从 Ego 当前打开的页面接着处理。

## 快速开始

准备 Git、Node.js 24 和 pnpm 10.20.0。当前已在 macOS 上验证。启动工作台无需登录 LazyDR，也不用申请协作令牌。

> **公共外链库默认开启。** 首次启动会自动登记、下载公共站点和回放，使用中也会贡献过滤后的站点信息与成功步骤。想从第一次启动就只用本地库，可把下面最后一行换成 `SEO_CLOUD_ENABLED=false pnpm services`。导入项目之前建议先看[数据共享说明](PRIVACY.md)。

```sh
git clone https://github.com/Enivel/LazyDR.git
cd LazyDR
pnpm install --frozen-lockfile
pnpm services
```

访问 [http://127.0.0.1:3100](http://127.0.0.1:3100)。第一次启动会先构建网页。API 监听 `127.0.0.1:4111`。按 **Ctrl+C** 同时停止两个服务。本地工作台有管理员权限，请将这两个端口仅用于本机，避免暴露到公网或局域网。

## 跑通第一个项目

1. 在运行工作台的电脑上安装 [Ego Lite 浏览器](https://lite.ego.app/)，完成首次设置并保持运行。LazyDR 会自动连接 Ego，无需选择浏览器或配置路径。可在新终端运行 `ego-browser skill` 检查命令是否可用。
2. 在 **设置 → 模型与 API 配置** 填写模型接口、模型名与密钥，测试连通性。站点要求 Google 登录时，按提示在 Ego 里登录。
3. 在 **项目** 中添加一个有权管理的项目，在 **外链库管理** 中加入一个允许提交的站点。第一次建议先执行探索，检查表单和要求。执行发布任务会实际向目标网站提交内容。
4. 遇到需要本人验证的步骤，在 Ego 里完成后回到工作台继续。工作台会分别显示已提交、等待审核和已核验上线等状态。

如果 Ego 里登录了多个 Google 账号，可参考[配置示例](apps/seo-agent/.env.example)，在 `apps/seo-agent/.env.local` 中用 `PUBLISH_ACCOUNT_EMAIL` 指定账号。部分站点发现与指标功能需另外配置 DataForSEO CLI，调用可能产生费用。[AI 站点分类](CONTRIBUTING.md#optional-site-classification)另有运行要求。

## 复用公共经验

在 **设置 → 公共外链库** 中切换，作用于本机所有项目。开启后可以下载公共站点、操作笔记和成功回放，同时参与共建。笔记、标签或示例里请勿填写客户资料。关闭后停止后续公共库同步，保留本机已有记录和本地流程，之前的贡献不会自动撤回。本地挖链器还会独立读取 dev.to 和 Show HN 的公开榜单，可在 **外链库管理 → 自动挖链** 中关闭。

[![公共外链库开关与共享范围](https://cdn.jsdelivr.net/gh/Enivel/LazyDR@2455328776e79d998a004b4c64a1f4479f54304d/docs/community-library.png)](docs/community-library.png)

## 接入本机 AI 助手

服务启动后，在同一台电脑打开[本机接入说明](http://127.0.0.1:3100/skill.md)。使用 stdio MCP 客户端时，先运行 `pnpm build:mcp`，再按 [MCP 配置](apps/mcp/README.md)填写本地路径。工具包含创建任务和实际发布的能力，请只授权可信客户端。

## 维护

| 场景 | 操作 |
| --- | --- |
| 修改端口 | 运行 `SEO_LOCAL_WEB_PORT=3200 SEO_LOCAL_AGENT_PORT=4211 pnpm services`，同步修改 MCP 配置和本地提示词里的地址。 |
| 备份 | 停止服务后，妥善保存 `apps/seo-agent/data/`、目录内的凭据密钥和本地环境文件。请勿公开这些文件。 |
| 升级 | 先备份，拉取所需版本，执行 `pnpm install --frozen-lockfile` 和 `pnpm build`，再用 `pnpm services` 启动。 |
| 排查问题 | 在本机查看 `logs/agent.log` 和 `logs/web.log`。同一数据库只运行一套服务。 |

如果旧版通过插件调用模型，升级后请在 **设置 → 模型与 API 配置** 填写兼容 OpenAI 的接口地址、模型名和密钥。工作台不会自动把旧插件的密钥发给新接口。原本直连模型的用户无需重新配置。

## 代码目录

| 目录 | 用途 |
| --- | --- |
| [apps/web](apps/web) | Next.js 工作台与本机启动入口 |
| [apps/seo-agent](apps/seo-agent) | 本地 API、SQLite、浏览器执行、核验、回放和公共库客户端 |
| [apps/mcp](apps/mcp) | 27 个本地 MCP 工具，可管理项目、站点、发布任务与核验结果 |
| [services/ui-pointer](services/ui-pointer) | Ego 按坐标移动指针和点击 |

这个仓库提供可独立运行的自部署工作台。LazyDR 托管服务、生产基础设施和公共库数据库单独运营。关闭公共库后仍可使用本地工作台。

请仅在获得授权的项目和站点上执行任务，遵守目标网站规则。开发时可用[本地测试站](apps/seo-agent/test-fixtures)验证。

[贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

## 使用许可

仓库内的 LazyDR 源码采用 [非商业许可](LICENSE)。第三方组件保留各自协议。托管服务账号和第三方内容的使用权限需另行取得。
