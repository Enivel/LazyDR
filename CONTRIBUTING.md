# Contributing

Bug reports, documentation improvements and small, focused pull requests are welcome. Describe what users see, what you changed and how you verified it. For sensitive issues, use [private reporting](SECURITY.md).

Please submit only work you have the right to share under the [PolyForm Noncommercial License 1.0.0](LICENSE). Preserve third-party license notices.

## Local checks

Use a clean checkout with Node.js 24 and pnpm 10.20.0. The workbench uses [Ego Lite](https://lite.ego.app/) for publishing. The automated browser tests run local fixtures in Chrome or Chromium. For those tests, set `PUBLISH_CHROME_EXECUTABLE` in your test shell if the executable is outside the default macOS Chrome path. Run the build before the web smoke test.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

For UI development, use `pnpm dev`. For a production-style local session, use `pnpm services`. Set `SEO_CLOUD_ENABLED=false` before first launch when working with fixtures. Use a separate checkout for testing. A saved community setting overrides the default.

## Review checklist

- Use synthetic projects, mock providers and the [local submission fixture](apps/seo-agent/test-fixtures). Do not publish test posts to third-party sites.
- Keep exploration free of submissions. Preserve duplicate checks, durable submission intent, verification and human review. Replays must follow the same safeguards.
- Keep local and hosted identities separate. Cover both community-enabled and local-only operation when changing sync.
- Check the staged diff for credentials, project names, contact details, exports, media, recordings, database files, profiles and logs. Only commit sanitized fixtures.
- When a bug depends on an OS or browser, include the relevant versions. Keep screenshots free of private information.

## Optional site classification

When Gemini site classification is enabled, a separate headless Chromium process reads public pages. It operates independently of the Ego session used for publishing. The classifier requires a Gemini API key and a compatible executable. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` if the classifier cannot locate it. Model calls may incur charges.

发布、登录和回放默认使用 Ego Lite。启用 Gemini 站点分类时，分类器会在后台单独使用无界面的 Chromium 读取公开页面。该功能需要 Gemini API 密钥，模型调用可能产生费用。若分类器找不到浏览器，可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定可执行文件路径。日常发布无需配置此项。

## Optional macOS helper

The screenshot matching helper is a separate Swift package for macOS 14+. Build its CLI with `bash services/visual-anchor/build.sh`. Run the helper's own checks with `swift test -c release --package-path services/visual-anchor`.

Three matching tests currently fail on the tested macOS setup. They cover same-shape icons in different colors, partial graphic crops, and a combined disappearance check. Review target identity manually before using image-based click schemes. The general element replay path does not require this helper.

## 中文贡献说明

请用虚构数据和本地测试站复现，避免在真实站点发布测试内容。提交前完成上面的构建、类型检查、测试和静态检查。修改回放或同步时，覆盖重复提交保护、人工确认、授权范围、断网和纯本地模式。请检查最终暂存内容，移除真实项目信息、令牌、日志、数据库和浏览器资料。

可选的 macOS 找图模块独立于常规元素回放。当前在 macOS 实测中，同形异色图标、局部截图和组合消失条件有三项测试未通过。使用自定义图片点击方案前请人工核对定位结果。
