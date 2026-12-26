<p align="center">
  <a href="docs/lazydr.png"><img src="https://cdn.jsdelivr.net/gh/Enivel/LazyDR@2455328776e79d998a004b4c64a1f4479f54304d/docs/lazydr.png" alt="LazyDR, a self-hosted backlink workbench" width="100%"></a>
</p>

<div align="center">

[简体中文](README.zh-CN.md) · [Website](https://lazydr.com) · [Data sharing](PRIVACY.md) · [Local MCP](apps/mcp/README.md) · [Noncommercial license](LICENSE)

</div>

# LazyDR

**Source available for noncommercial use only.** The [PolyForm Noncommercial License 1.0.0](LICENSE) applies to the self-hosted edition. Commercial use is not permitted under this license.

Run a backlink workbench on your own machine. Organize projects, find submission forms, use [Ego Lite](https://lite.ego.app/) to publish on sites where you have permission, and check whether links went live. Successful runs become reusable **playbooks** and **replays**. The interface is currently in Chinese.

A directory may ask for a product name, homepage and description. LazyDR can remember the sequence of fields and the final button. When you use the same directory for another project, LazyDR fills those slots with the new project's details. If the site changes, the agent can continue from the current page in Ego.

## Quick start

Use **Node.js 24**, **pnpm 10.20.0** and Git. The tested setup is macOS. The local workbench needs no LazyDR sign-in or community token.

> **Sharing is on by default.** A new installation automatically connects to the community catalog to download public sites and contribute filtered site information and replay steps. To start with a local catalog only, replace the last command below with `SEO_CLOUD_ENABLED=false pnpm services`. [Read what is exchanged](PRIVACY.md) before importing private data.

```sh
git clone https://github.com/Enivel/LazyDR.git
cd LazyDR
pnpm install --frozen-lockfile
pnpm services
```

Open [127.0.0.1:3100](http://127.0.0.1:3100). The first start builds the web app. The API listens on `127.0.0.1:4111`. Use **Ctrl+C** to stop both processes. Keep both ports private. Anyone who can access this local workbench has local administrator capabilities.

### Run your first project

1. Install [Ego Lite](https://lite.ego.app/) on the same computer, complete its setup and keep it open. LazyDR connects to Ego automatically. Run `ego-browser skill` in a new terminal to check that its command is available.
2. In **设置 → 模型与 API 配置**, enter your model endpoint, model name and key, then test the connection. If a site requires Google sign-in, sign in through Ego when prompted.
3. Create a project under **项目**. Add a site you have permission to use in **外链库管理**. Start with an exploration task to inspect the form without submitting. A publishing task can make a real public submission.
4. Complete any manual verification in Ego and resume the task in LazyDR. The workbench tracks submission, pending moderation and verified links separately.

If you use multiple Google accounts in Ego, you can set `PUBLISH_ACCOUNT_EMAIL` in `apps/seo-agent/.env.local` to select one. See the [configuration example](apps/seo-agent/.env.example). Some discovery and metrics features require a separately configured DataForSEO CLI and may incur charges. [AI site classification](CONTRIBUTING.md#optional-site-classification) has its own requirements.

## Community catalog

Toggle **设置 → 公共外链库** for all projects on this installation. You can reuse public site information, instructions and successful replay steps. While connected, you also contribute filtered updates. Keep identifying details out of free-text notes, labels and examples. Turning sharing off stops future catalog traffic and leaves the local workflow available. It does not recall previous contributions. The local miner checks public dev.to and Show HN feeds separately. [Manage those requests](PRIVACY.md#other-connections-and-storage).

[![Community library controls and data scope](https://cdn.jsdelivr.net/gh/Enivel/LazyDR@2455328776e79d998a004b4c64a1f4479f54304d/docs/community-library.png)](docs/community-library.png)

## Local AI tools

After starting the workbench, open [the local setup guide](http://127.0.0.1:3100/skill.md) on the same machine. For a stdio MCP client, run `pnpm build:mcp` and follow the [MCP configuration](apps/mcp/README.md). Give access only to trusted clients. Several tools can create jobs and publish content.

## Operations

| Need | Action |
| --- | --- |
| Different ports | Run `SEO_LOCAL_WEB_PORT=3200 SEO_LOCAL_AGENT_PORT=4211 pnpm services`. Update MCP and local prompts to use the new ports. |
| Backup | Stop both services. Securely back up `apps/seo-agent/data/` together with its encryption key and your local environment file. Never post them in an issue. |
| Upgrade | Back up first, pull the reviewed version, run `pnpm install --frozen-lockfile` and `pnpm build`, then restart with `pnpm services`. |
| Troubleshoot | Check `logs/agent.log` and `logs/web.log` locally. Use a single running instance per database. |

If you used a model plugin in an earlier release, enter an OpenAI-compatible endpoint, model name and API key under **设置 → 模型与 API 配置** after upgrading. LazyDR won't forward the old plugin key to the new endpoint. Existing direct API connections need no changes.

## What's here

| Component | Purpose |
| --- | --- |
| [apps/web](apps/web) | Next.js workbench and loopback-only launcher |
| [apps/seo-agent](apps/seo-agent) | Local API, SQLite, browser agent, verification, replay and catalog client |
| [apps/mcp](apps/mcp) | 27 local MCP tools for projects, sites, publishing and verification |
| [services/ui-pointer](services/ui-pointer) | Pointer movement and coordinate clicks in Ego |

This repository contains the self-hosted workbench. The hosted LazyDR service, production infrastructure and shared catalog database are operated separately. You can run the workbench with community sync off.

Use only projects and websites you are authorized to manage. Follow each site's rules. Use the [local test fixture](apps/seo-agent/test-fixtures) for development.

[Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## License and permitted use

LazyDR's own code is provided under the [PolyForm Noncommercial License 1.0.0](LICENSE). This public license does not authorize paid hosting, resale, use for a revenue-generating product or commercial client work. Keep the license and [required notice](NOTICE) with redistributed copies. Third-party components retain their own licenses. The hosted service has separate terms.
