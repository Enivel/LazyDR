// Task prompts carry a verified workspace address and only the inputs needed
// for the selected task. They never embed account details or credentials.
function origin(value, protocol) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === protocol && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash && value.replace(/\/$/, "") === url.origin
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function resolveProjectPromptEnvironment(payload, { local, currentOrigin, expectedApiOrigin }) {
  if (local) {
    const serverOrigin = origin(payload?.serverOrigin, "http:");
    if (payload?.mode !== "local" || !serverOrigin || serverOrigin !== currentOrigin ||
        !["127.0.0.1", "localhost"].includes(new URL(serverOrigin).hostname) || Number(new URL(serverOrigin).port) < 1024) return null;
    return { mode: "local", serverOrigin, workspaceOrigin: serverOrigin };
  }
  const serverOrigin = origin(payload?.serverOrigin, "https:");
  // Older production workers did not return the workspace origin; the one
  // known production pair is safe. Never guess a workspace for another host.
  const knownProduction = serverOrigin === "https://lazydr.com" && currentOrigin === "https://app.lazydr.com";
  const workspaceOrigin = origin(payload?.workspaceOrigin, "https:") ||
    (payload?.workspaceOrigin == null && knownProduction ? "https://app.lazydr.com" : null);
  if (!serverOrigin || !workspaceOrigin || (payload?.mode !== "cloud" && !(payload?.mode == null && knownProduction)) ||
      (expectedApiOrigin && serverOrigin !== expectedApiOrigin) ||
      payload?.mcpUrl !== `${serverOrigin}/mcp`) return null;
  return { mode: "cloud", serverOrigin, workspaceOrigin, mcpUrl: payload.mcpUrl };
}

export function makeProjectPrompt(env, { kind, projectId }) {
  const local = env.mode === "local";
  const heading = kind === "create" ? "请在 LazyDR 中帮我新建一个外链推广项目。" : "请帮我汇报这个 LazyDR 项目的发布进度，只读，不要改动数据。";
  const connection = local
    ? `仅在这台电脑上直连本地工作台 ${env.workspaceOrigin}，不跟随重定向。先用 GET ${env.serverOrigin}/api/auth/me 确认 mode=local、role=admin、isAdmin=true、authenticated=false、tenant=null，再读取同源 ${env.serverOrigin}/skill.md。优先用同源 HTTP API，只有已核实来自本仓库、端口匹配的本机 seo-tools stdio MCP 才能使用。地址或身份不符就停止，不切换到云端，不调用远程或未核实的 MCP。`
    : `使用云端工作台 ${env.workspaceOrigin}，只调用已授权连接到 ${env.mcpUrl} 的 LazyDR MCP。若未连接，请走该地址的官方 OAuth，由我登录。先确认是在我要用的工作台账号下；不能核对地址或账号就停下，不要改连本地、换账号或索取密钥。不需要连接发布浏览器。`;
  const projectLink = `${env.workspaceOrigin}/?tab=publish&view=projects&project=`;
  if (kind === "create") {
    const list = local ? `GET ${env.serverOrigin}/api/publish/projects` : "list_projects";
    const create = local ? `POST ${env.serverOrigin}/api/publish/projects（Content-Type: application/json）` : "create_project";
    return [
      heading,
      connection,
      "使用我明确给出的项目名称和官网 URL（必须是 HTTP(S)）。缺哪项就问我，不要猜。简介等可选字段只保存我提供的资料。",
      `先用 ${list} 核对是否已有相同落地页，有就回报已有项目，不重复新建。如无，再用 ${create} 创建，字段为 name 和 landingPageUrl，可附 projectSummary。写入结果不明时先重新查询，不直接重试。`,
      `只保存项目资料，不抓取网站，不启动发布、不创建批次、不启用自动发、不调用付费接口。核对返回的项目 ID 后，告诉我项目名称和 ID，并给出工作台链接 ${projectLink}<URL 编码后的项目 ID>。`,
      "",
      "项目名称：",
      "官网 URL：",
    ].join("\n");
  }
  if (kind !== "report" || typeof projectId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(projectId)) {
    throw new Error("未能确认当前项目");
  }
  const query = local
    ? `读取 GET ${env.serverOrigin}/api/publish/projects/${encodeURIComponent(projectId)}/overview 的 counts，区分 live（已上线）、submitted（待审）、uncertain（待核实）和 needs_human（待人工）。`
    : `用 list_projects 确认项目 ID ${projectId} 属于当前账号，再用 list_jobs（只查这个 projectId），分别过滤 live、submitted、uncertain 和 needs_human，pageSize=1，读取每次返回的 total，不能用本页条数。分别报告已上线、待审、待核实和待人工。`;
  return [
    heading,
    connection,
    `项目 ID：${projectId}。工作台：${projectLink}${encodeURIComponent(projectId)}`,
    query,
    "只汇报当前状态，不计算未请求的时间趋势。不把待审或待核实算成已上线；无法确认的标注未知。不要创建、提交、重试或修改任何任务，不调用付费接口。",
  ].join("\n");
}

export async function copyProjectPrompt(clipboard, prompt) {
  if (!prompt) throw new Error("接入指令尚未准备好");
  try {
    await clipboard.writeText(prompt);
    return "copied";
  } catch {
    return "manual";
  }
}
