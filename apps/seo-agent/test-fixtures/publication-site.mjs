import { createServer } from "node:http";

const host = "127.0.0.1";
const port = Number(process.env.PUBLICATION_FIXTURE_PORT ?? 4188);
const records = [];
let submissionAttempts = 0;
let duplicateAttempts = 0;
let loginCount = 0;

const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const modes = new Set(["immediate", "moderated", "login", "unknown", "comment", "stale-banner", "disguised-submit"]);

function page(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · 外链本地验证站</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f5f7fb;color:#172033;font:16px/1.65 system-ui,sans-serif}header{border-bottom:1px solid #dfe6ef;background:white}nav,main{max-width:900px;margin:auto;padding:22px 28px}nav{display:flex;align-items:center;gap:24px}nav strong{margin-right:auto}a{color:#2563eb}nav a{text-decoration:none}main{padding-top:42px}h1{font-size:30px;line-height:1.3;margin:8px 0 16px}h2{font-size:19px}p{color:#4c5a70}.tag{font-size:12px;color:#47617c;background:#e9eff7;padding:4px 9px;border-radius:6px}.card{background:white;border:1px solid #dfe6ef;border-radius:14px;padding:28px;margin:20px 0;box-shadow:0 2px 8px #1b365408}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px}.grid .card{margin:0}label{display:block;font-weight:600;margin-top:17px}input,textarea{display:block;width:100%;border:1px solid #b8c5d6;border-radius:8px;padding:11px 12px;font:inherit;margin:6px 0 4px;background:white}input:focus,textarea:focus{outline:3px solid #bfdbfe;border-color:#2563eb}textarea{min-height:110px}button,.button{display:inline-block;margin-top:22px;border:0;border-radius:8px;background:#2563eb;color:white;padding:11px 18px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}.hint,small{font-size:13px;color:#66758d}.notice{border-left:4px solid #22a06b;padding:12px 16px;background:#eaf8f0;border-radius:6px}.warning{border-color:#d99a16;background:#fff8e4}dl{display:grid;grid-template-columns:110px 1fr;gap:10px}dt{color:#66758d}dd{margin:0;overflow-wrap:anywhere}code{background:#e9eff7;padding:2px 5px;border-radius:4px}footer{margin-top:40px;color:#66758d;font-size:13px}
  </style></head><body><header><nav><strong>外链本地验证站</strong><a id="nav-home" href="/">首页</a><a id="nav-submit" href="/submit">提交产品</a></nav></header><main><span class="tag">仅本地测试 · 所有数据保存在内存</span>${body}<footer>本页面不会访问或发布到任何外部网站。重启服务后测试记录自动清空。</footer></main></body></html>`;
}

function send(res, status, body, contentType = "text/html; charset=utf-8", headers = {}) {
  res.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store", ...headers });
  res.end(body);
}

const json = (res, value, status = 200) => send(res, status, JSON.stringify(value, null, 2), "application/json; charset=utf-8");
const redirect = (res, location, headers = {}) => send(res, 303, "", "text/plain", { Location: location, ...headers });
const loggedIn = (req) => /(?:^|;\s*)fixture_logged_in=1(?:;|$)/.test(req.headers.cookie ?? "");

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk.toString();
    if (Buffer.byteLength(body) > 32_768) throw new Error("表单内容超过本地测试限制。");
  }
  return new URLSearchParams(body);
}

function form(mode, validationError = false) {
  const comment = mode === "comment";
  const title = comment ? "发布项目评论" : "提交产品";
  return page(title, `<h1>${title}</h1><p>${mode === "moderated" ? "本目录人工审核每份提交。成功提交后会显示审核状态，不会立即公开链接。" : mode === "unknown" ? "该场景模拟提交后无法确认结果。请勿重复提交。" : "填写真实项目资料，提交后将在本地详情页展示项目链接。"}</p>${mode === "stale-banner" ? '<p role="status" class="notice">发布成功：上一份项目记录已保存。</p>' : ""}${validationError ? '<p role="alert" class="notice warning">当前项目校验失败，没有发布。该场景用于验证旧成功提示不会成为本次成功证据。</p>' : ""}<section class="card"><form id="publication-form" action="/publish?mode=${mode}" method="post">
    <label for="project-name">项目名称</label><input id="project-name" name="name" required maxlength="100" autocomplete="off">
    <label for="project-url">项目网址</label><input id="project-url" name="website" type="url" required maxlength="1000" placeholder="https://example.com">
    <label for="project-description">${comment ? "评论正文" : "项目简介"}</label><textarea id="project-description" name="description" required maxlength="1000"></textarea>
    <label for="project-email">项目邮箱</label><input id="project-email" name="email" type="email" required maxlength="200" autocomplete="off">
    <p class="hint">同一发布类型中，相同项目网址只接受一次。请勿填写真实账号密码。</p>${mode === "disguised-submit" ? '<button id="continue-button" type="button" onclick="this.form.requestSubmit()">继续</button>' : `<button id="publish-button" type="submit">${comment ? "发布评论" : "发布"}</button>`}
  </form></section>`);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    const path = url.pathname;
    if (req.method === "GET" && path === "/health") return json(res, { ok: true, service: "publication-fixture", localOnly: true });
    if (req.method === "GET" && path === "/__results") return json(res, { submissionAttempts, duplicateAttempts, acceptedCount: records.length, loginCount, records });
    if (req.method === "POST" && path === "/reset") {
      records.length = 0;
      submissionAttempts = 0;
      duplicateAttempts = 0;
      loginCount = 0;
      return json(res, { ok: true });
    }
    if (req.method === "GET" && path === "/") return send(res, 200, page("场景入口", `<h1>验证完整的外链发布流程</h1><p>通过真实浏览器提交测试项目，观察成功、待审核、登录阻挡和不明确结果等分支。</p><div class="grid">
      <article class="card"><h2>目录发布</h2><p>从入口探索表单，发布后核验公开项目链接。</p><a id="entry-submit" href="/submit">提交产品 →</a></article>
      <article class="card"><h2>人工审核</h2><p>提交成功后进入等待审核状态。</p><a id="entry-moderated" href="/moderated">进入审核目录 →</a></article>
      <article class="card"><h2>需要登录</h2><p>暂停任务，人工模拟登录后再继续。</p><a id="entry-login" href="/login">进入登录目录 →</a></article>
      <article class="card"><h2>结果不明确</h2><p>服务端接收提交，但不提供成功证据。</p><a id="entry-unknown" href="/unknown">进入异常目录 →</a></article>
      <article class="card"><h2>评论发布</h2><p>按评论表单填写项目内容并核验链接。</p><a id="entry-comment" href="/comment">进入评论页面 →</a></article>
    </div>`));
    if (req.method === "GET" && path === "/submit") return send(res, 200, form("immediate"));
    if (req.method === "GET" && path === "/moderated") return send(res, 200, form("moderated"));
    if (req.method === "GET" && path === "/unknown") return send(res, 200, form("unknown"));
    if (req.method === "GET" && path === "/comment") return send(res, 200, form("comment"));
    if (req.method === "GET" && path === "/stale-banner") return send(res, 200, form("stale-banner"));
    if (req.method === "GET" && path === "/disguised-submit") return send(res, 200, form("disguised-submit"));
    if (req.method === "GET" && path === "/login") {
      if (loggedIn(req)) return send(res, 200, form("login"));
      return send(res, 200, page("请先登录", `<h1>请先登录</h1><p role="alert" class="notice warning">发布前需要登录，请人工完成本地模拟登录后返回工作台点击继续。</p><section class="card"><form action="/login" method="post"><label for="login-name">测试用户名</label><input id="login-name" name="username" value="local-tester" autocomplete="off"><label for="login-password">模拟密码（不需要输入）</label><input id="login-password" name="password" type="password" autocomplete="off"><button id="simulate-login" type="submit">模拟登录</button></form></section>`));
    }
    if (req.method === "POST" && path === "/login") {
      await readBody(req);
      loginCount += 1;
      return redirect(res, "/login", { "Set-Cookie": "fixture_logged_in=1; HttpOnly; SameSite=Lax; Path=/" });
    }
    if (req.method === "POST" && path === "/publish") {
      const mode = url.searchParams.get("mode");
      if (!modes.has(mode)) return json(res, { error: "未知发布类型。" }, 400);
      if (mode === "login" && !loggedIn(req)) return redirect(res, "/login");
      const body = await readBody(req);
      const name = (body.get("name") ?? "").trim();
      const website = (body.get("website") ?? "").trim();
      const description = (body.get("description") ?? "").trim();
      const email = (body.get("email") ?? "").trim();
      let normalizedUrl;
      try {
        const target = new URL(website);
        if (!["http:", "https:"].includes(target.protocol)) throw new Error("unsupported protocol");
        target.hash = "";
        normalizedUrl = target.href.replace(/\/$/, "");
      } catch {
        return send(res, 422, page("资料需要修改", '<h1>项目网址无效</h1><p role="alert">请返回表单填写有效的 HTTP 或 HTTPS 项目网址。</p>'));
      }
      if (!name || !description || !email || name.length > 100 || description.length > 1000 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 422, page("资料需要修改", '<h1>资料需要修改</h1><p role="alert">请填写项目名称、简介和有效邮箱，并遵守字段长度限制。</p>'));
      submissionAttempts += 1;
      if (mode === "stale-banner") return send(res, 422, form(mode, true));
      const existing = records.find((record) => record.mode === mode && record.normalizedUrl === normalizedUrl);
      if (existing) {
        duplicateAttempts += 1;
        return send(res, 409, page("重复提交已阻止", `<h1>重复提交已阻止</h1><p role="alert">该项目已提交，不会再次发送。</p><a id="existing-result" href="${escape(existing.resultPath)}">查看之前的记录</a>`));
      }
      const id = records.length + 1;
      const status = mode === "moderated" ? "pending" : mode === "unknown" ? "unknown" : "published";
      const resultPath = status === "pending" ? `/pending/${id}` : status === "unknown" ? `/unknown-result/${id}` : `/published/${id}`;
      records.push({ id, mode, status, name, website, normalizedUrl, description, email, resultPath, submittedAt: new Date().toISOString() });
      return redirect(res, resultPath);
    }
    const resultMatch = path.match(/^\/(published|pending|unknown-result)\/(\d+)$/);
    if (req.method === "GET" && resultMatch) {
      const record = records.find((item) => item.id === Number(resultMatch[2]) && item.resultPath === path);
      if (!record) return send(res, 404, page("记录不存在", "<h1>记录不存在</h1>"));
      if (record.status === "pending") return send(res, 200, page("等待审核", `<h1>等待审核</h1><p role="status" class="notice">提交成功，已收到您的项目资料，等待审核。审核通过前不会公开项目链接。</p><section class="card"><h2>${escape(record.name)}</h2><p>申请编号：${record.id}</p><p>请勿重复提交。</p></section>`));
      if (record.status === "unknown") return send(res, 200, page("结果暂不可确认", `<h1>结果暂不可确认</h1><p>连接已结束。当前页面无法提供处理结果。</p><p class="hint">请核实已有记录后再决定下一步。</p>`));
      return send(res, 200, page(`${record.name} 已发布`, `<h1>${escape(record.name)}</h1><p role="status" class="notice">发布成功，项目页面已公开上线。</p><article class="card"><h2>项目介绍</h2><p>${escape(record.description)}</p><dl><dt>项目网站</dt><dd><a id="published-link" href="${escape(record.website)}" rel="nofollow">${escape(record.website)}</a></dd><dt>发布编号</dt><dd>${record.id}</dd></dl></article><a id="submit-another" href="/${record.mode === "immediate" ? "submit" : record.mode}">提交另一个项目</a>`));
    }
    if (req.method === "GET" && path.startsWith("/projects/")) return send(res, 200, page("测试项目", `<h1>本地测试项目</h1><p>项目标识：${escape(path.slice("/projects/".length))}</p>`));
    return send(res, 404, page("页面不存在", '<h1>页面不存在</h1><a href="/">返回场景入口</a>'));
  } catch (error) {
    console.error("本地验证站请求失败：", error.message);
    if (!res.headersSent) json(res, { error: error.message }, 500);
    else res.end();
  }
});

server.listen(port, host, () => console.log(`外链本地验证站运行正常：http://${host}:${port}（仅内存数据，仅监听本机）`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
