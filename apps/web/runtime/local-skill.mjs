export function buildLocalSetupPrompt(origin) {
  return `请在运行 LazyDR 的这台 Mac 上使用本地管理员工作台（${origin}）。先读取 \`curl -fsS "${origin}/skill.md"\`，然后只连接该地址；本地无需登录、OAuth、设备授权或密钥，不要切换到云端。先用只读请求确认连接，不要自动创建或发布任务。`;
}

export function buildLocalSkill(origin) {
  return [
    "# LazyDR 本地工作台 Skill",
    "",
    `当前环境：本地管理员；工作台与 API 地址：${origin}`,
    "",
    "仅在运行 LazyDR 的同一台 Mac 上使用。工作台无需登录，不需要建立 Google 账号、会话、OAuth、远程设备连接或任何 MCP 密钥。",
    "直接通过本页指定的工作台 HTTP 接口工作，不要使用已配置的 MCP（可能指向别处）。不用编译 Skill，也无需下载或执行接入脚本。若服务未启动，告知用户在 SEO 项目目录运行 `pnpm services`；不要回退到线上。",
    "",
    "先用只读请求确认环境与权限：",
    "",
    "```bash",
    `curl -fsS "${origin}/api/auth/me"`,
    `curl -fsS "${origin}/api/publish/projects"`,
    "```",
    "",
    "第一条应返回 `mode: local` 和 `role: admin`。没有账号或会话，因此 `authenticated: false` 是正常的。查询项目、站点与任务时，用同一地址下的 `/api/publish/projects`、`/api/publish/sites` 和 `/api/publish/jobs`，或打开工作台对应页面。",
    "",
    "## 新建一个项目",
    "",
    "仅在用户明确要求时操作，先确认项目名称和 HTTP(S) 官网；缺失就询问。先查询现有项目核对网址，避免重复。",
    `在 \`${origin}/api/publish/projects\` 发送 JSON POST，必填字段为 \`name\` 与 \`landingPageUrl\`，可按用户已提供的资料带 \`projectSummary\`。只保存资料，不启动任务。返回的 \`id\` 是项目 ID；重新查询确认后，可以回传 ${origin}/?tab=publish&view=projects&project=<URL 编码后的 ID>。`,
    "",
    "## 查看项目发布状态",
    "",
    `通过 \`GET ${origin}/api/publish/projects/<项目 ID>/overview\` 获得项目汇总，读取 \`counts\` 分别报告已上线、待审、待核实和待人工。该操作只读，不启动或重试任务。`,
    "",
    "只执行用户当前要求的操作。不要把连通性检查当成发布许可，不要为测试排队、发布或调用付费接口，也不要读取或转发已有密钥。",
    "这不替代第三方网站登录。只有实际执行任务、且目标站点需要账号时，才沿用工作台原有的浏览器登录流程。",
  ].join("\n") + "\n";
}
