<p align="center">
  <img src="docs/lazydr.png" alt="LazyDR, a self-hosted backlink workbench" width="100%">
</p>

<div align="center">

[简体中文](README.zh-CN.md) · [Website](https://lazydr.com) · [Data sharing](PRIVACY.md) · [Local MCP](apps/mcp/README.md) · [Noncommercial license](LICENSE)

</div>

# LazyDR

**Source available for noncommercial use only.** The [PolyForm Noncommercial License 1.0.0](LICENSE) applies to the self-hosted edition. Commercial use is not permitted under this license.

Run a backlink workbench on your own machine. Organize projects, find submission forms, automate authorized submissions in a browser, and check whether links actually went live. Successful runs become reusable **playbooks** and **replays**. The interface is currently in Chinese.

A directory may ask for a product name, homepage and description. LazyDR can remember the sequence of fields and the final button. When you use the same directory for another project, LazyDR fills those slots with the new project's details. If the site changes, the browser agent can take over from the current page.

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

1. In **设置 → 模型与 API 配置**, choose your model endpoint and key for AI tasks. You supply your own model access.
2. Choose a browser. The default driver expects a separately installed `ego-browser` command with `nodejs` support. For Chrome, copy [the example](apps/seo-agent/.env.example) to `apps/seo-agent/.env.local` and set the two values below. Restart after editing the file.
3. Create a project under **项目**. Add a site you have permission to use in **外链库管理**. Start with an exploration task to inspect the form without submitting. A publishing task can make a real public submission.
4. Review the result, including any moderation or human verification step. A submitted form and a verified live backlink are tracked separately.

```dotenv
PUBLISH_BROWSER_DRIVER=playwright
PUBLISH_CHROME_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

Use the actual path to your installed browser. Set `PUBLISH_ACCOUNT_EMAIL` to your own account for sites that need it. Use the dedicated browser profile for sign-in. Some discovery and metrics features also require a separately configured DataForSEO CLI and may incur charges.

## Community catalog

Toggle **设置 → 公共外链库** for all projects on this installation. You can reuse public site information, instructions and successful replay steps. While connected, you also contribute filtered updates. Keep identifying details out of free-text notes, labels and examples. Turning sharing off stops future catalog traffic and leaves the local workflow available. It does not recall previous contributions. The local miner checks public dev.to and Show HN feeds separately. [Manage those requests](PRIVACY.md#other-connections-and-storage).

![Community library controls and data scope](docs/community-library.png)

## Local AI tools

After starting the workbench, open [the local setup guide](http://127.0.0.1:3100/skill.md) on the same machine. For a stdio MCP client, run `pnpm build:mcp` and follow the [MCP configuration](apps/mcp/README.md). Give access only to trusted clients. Several tools can create jobs and publish content.

## Operations

| Need | Action |
| --- | --- |
| Different ports | Run `SEO_LOCAL_WEB_PORT=3200 SEO_LOCAL_AGENT_PORT=4211 pnpm services`. Update MCP and local prompts to use the new ports. |
| Backup | Stop both services. Securely back up `apps/seo-agent/data/` together with its encryption key and your local environment file. Never post them in an issue. |
| Upgrade | Back up first, pull the reviewed version, run `pnpm install --frozen-lockfile` and `pnpm build`, then restart with `pnpm services`. |
| Troubleshoot | Check `logs/agent.log` and `logs/web.log` locally. Use a single running instance per database. |

## What's here

| Component | Purpose |
| --- | --- |
| [apps/web](apps/web) | Next.js workbench and loopback-only launcher |
| [apps/seo-agent](apps/seo-agent) | Local API, SQLite, browser agent, verification, replay and catalog client |
| [apps/mcp](apps/mcp) | Local MCP server over stdio |
| [apps/dsh-seo](apps/dsh-seo) | Optional dsh integration |
| [services](services) | Pointer helpers and macOS visual anchoring source |

This repository contains the self-hosted workbench. The hosted LazyDR service, production infrastructure and shared catalog database are operated separately. You can run the workbench with community sync off.

Use only projects and websites you are authorized to manage. Follow each site's rules. Use the [local test fixture](apps/seo-agent/test-fixtures) for development.

[Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## License and permitted use

LazyDR's own code is provided under the [PolyForm Noncommercial License 1.0.0](LICENSE). This public license does not authorize paid hosting, resale, use for a revenue-generating product or commercial client work. Keep the license and [required notice](NOTICE) with redistributed copies. Third-party components retain their own licenses. The hosted service has separate terms.
