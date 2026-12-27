// Run after building @seo-tools/web. Starts only temporary loopback listeners;
// the publish calls hit a fake backend and can't submit jobs or spend credits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import test from "node:test";

const webDir = fileURLToPath(new URL("..", import.meta.url));
const bind = async (listener) => {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
};
const sparePort = async () => {
  const server = await bind();
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};
const call = (port, path, options = {}) => new Promise((done, fail) => {
  const req = request({ port, host: "127.0.0.1", path, method: options.method || "GET",
    headers: options.headers ?? {}, timeout: 5000 }, async (res) => {
    try {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() });
    } catch (error) { fail(error); }
  });
  req.on("error", fail);
  req.on("timeout", () => req.destroy(new Error("HTTP request timed out")));
  req.end(options.body);
});

test("production local entry serves full admin without credentials, and standard Next cannot enable local admin", { timeout: 60_000 }, async (t) => {
  const agentHits = [];
  const agent = await bind((req, res) => {
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    agentHits.push(`${req.method} ${new URL(req.url, "http://127.0.0.1").pathname}`);
    const pages = new Map([
      ["GET /api/publish/projects", [{ id: "isolated", name: "本地测试项目" }]],
      ["GET /api/publish/meta", { environment: "fixture" }],
      ["GET /api/publish/dataforseo", { status: "fixture" }],
      ["GET /api/publish/cloud/status", { enabled: true, configured: false }],
      ["PATCH /api/publish/cloud/config", { enabled: false, configured: false }],
      ["GET /api/backlink-blacklist", { blacklist: [] }],
      ["POST /api/publish/projects", { fixtureOnly: true }],
      ["POST /api/publish/sites/import", { added: 1, queued: 1 }],
    ]);
    const payload = pages.get(agentHits.at(-1));
    res.writeHead(payload ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload ?? { error: "fixture endpoint not found" }));
  });
  t.after(() => agent.close());
  const cloud = await bind((req, res) => {
    assert.equal(req.url, "/api/publish/projects");
    const ok = req.headers.cookie === "fixture_session=viewer";
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? [{ id: "authenticated-cloud" }] : { error: "请登录" }));
  });
  t.after(() => cloud.close());
  async function start(args, env, port) {
    const child = spawn(process.execPath, args, { cwd: webDir, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
    let log = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (c) => { log += c.toString(); });
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      if (await call(port, "/").catch(() => null)) return;
      await setTimeout(100);
    }
    assert.fail(log || "workbench did not start");
  }

  const port = await sparePort();
  const origin = `http://127.0.0.1:${port}`;
  const localInstance = "00000000-0000-4000-8000-000000000001";
  await start(["runtime/local-server.mjs"], {
    SEO_LOCAL_WEB_PORT: String(port),
    LAZYDR_LOCAL_INSTANCE: localInstance,
    SEO_LOCAL_AGENT_PORT: String(agent.address().port),
    CF_SAAS_API_URL: `http://127.0.0.1:${cloud.address().port}`,
  }, port);
  const home = await call(port, "/");
  assert.equal(home.status, 200);
  assert.match(home.text, /data-local-admin="true"/);
  assert.match(home.text, /本地管理员/);
  assert.doesNotMatch(home.text, /找站与采集/);
  assert.equal(home.headers["set-cookie"], undefined);
  assert.equal(home.headers["content-security-policy"], "frame-ancestors 'self'");
  const externalFrame = await call(port, "/publish", { headers: {
    "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe",
    referer: "http://127.0.0.1:3081/",
  } });
  assert.equal(externalFrame.status, 403);
  const me = await call(port, "/api/auth/me");
  assert.deepEqual(JSON.parse(me.text), { mode: "local", role: "admin", isAdmin: true, authenticated: false, tenant: null, agentPort: agent.address().port, localInstance });
  assert.equal(me.headers["set-cookie"], undefined);
  assert.equal((await call(port, "/login?returnTo=https://elsewhere.example")).headers.location, "/");
  assert.equal((await call(port, "/api/auth/google/start")).status, 404);
  for (const path of ["/api/publish/projects", "/api/publish/meta", "/api/publish/dataforseo", "/api/backlink-blacklist"]) {
    assert.equal((await call(port, path, { headers: { cookie: "old_cloud_session=unused", authorization: "Bearer fake" } })).status, 200, path);
  }
  const prompt = JSON.parse((await call(port, "/api/bridge/setup-prompt")).text);
  assert.equal(JSON.parse((await call(port, "/api/publish/cloud/status")).text).enabled, true);
  const toggle = await call(port, "/api/publish/cloud/config", {
    method: "PATCH", headers: { origin, "content-type": "application/json" }, body: '{"enabled":false}',
  });
  assert.equal(toggle.status, 200);
  assert.equal(JSON.parse(toggle.text).enabled, false);
  assert.equal((await call(port, "/api/publish/cloud/config", {
    method: "PATCH", headers: { origin: "https://other.example", "content-type": "application/json" }, body: '{"enabled":true}',
  })).status, 403);
  assert.equal(prompt.serverOrigin, origin);
  assert.ok(prompt.prompt.includes(`${origin}/skill.md`));
  assert.match(prompt.prompt, /无需登录/);
  assert.ok(prompt.prompt.indexOf("/api/auth/me") > 0 && prompt.prompt.indexOf("/api/auth/me") < prompt.prompt.indexOf("/skill.md"));
  assert.match(prompt.prompt, /seo-tools stdio MCP/);
  const alt = JSON.parse((await call(port, "/api/bridge/setup-prompt", { headers: { host: `localhost:${port}` } })).text);
  assert.equal(alt.serverOrigin, `http://localhost:${port}`);
  const skill = await call(port, "/skill.md");
  assert.match(skill.headers["content-type"], /^text\/markdown/);
  assert.ok(skill.text.includes(`${origin}/api/publish/projects`));
  assert.ok(skill.text.includes(`http://127.0.0.1:${agent.address().port}`));
  assert.equal((await call(port, "/setup.md")).text, skill.text);
  assert.ok(skill.text.includes("POST /api/publish/sites/import") && skill.text.includes("import_sites"));
  const siteImport = await call(port, "/api/publish/sites/import", {
    method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ urls: ["https://catalog.example.org/submit"] }),
  });
  assert.deepEqual(JSON.parse(siteImport.text), { added: 1, queued: 1 });
  assert.equal(agentHits.at(-1), "POST /api/publish/sites/import");
  assert.doesNotMatch(skill.text, /Bearer |ebk_|mcp_|\/api\/auth\/device\//);
  assert.equal((await call(port, "/api/publish/projects", {
    method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: "{}",
  })).status, 200);
  const hitCount = agentHits.length;
  for (const headers of [
    { host: `bad.example:${port}` },
    { host: `192.168.0.24:${port}` },
    { "x-forwarded-host": `127.0.0.1:${port}` },
    { forwarded: "for=192.0.2.10" },
    { origin: "https://bad.example" },
    { origin: `http://127.0.0.1:${port + 1}`, "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal((await call(port, "/api/backlink-blacklist", { headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal((await call(port, "/api/publish/projects", {
    method: "POST", headers: { "content-type": "text/plain" }, body: "{}",
  })).status, 415);
  assert.equal(agentHits.length, hitCount);

  const standardPort = await sparePort();
  const nextBin = resolve(webDir, "node_modules/next/dist/bin/next");
  await start([nextBin, "start", "-H", "127.0.0.1", "-p", String(standardPort)], {
    SEO_AGENT_API_URL: `http://127.0.0.1:${agent.address().port}`,
    CF_SAAS_API_URL: `http://127.0.0.1:${cloud.address().port}`,
  }, standardPort);
  const standard = await call(standardPort, "/", { headers: { "x-local-admin": "true", cookie: "localAdmin=1" } });
  assert.doesNotMatch(standard.text, /data-local-admin="true"/);
  assert.equal((await call(standardPort, "/skill.md")).status, 404);
  assert.equal((await call(standardPort, "/api/backlink-blacklist")).status, 403);
  assert.equal((await call(standardPort, "/api/publish/dataforseo")).status, 403);
  assert.equal((await call(standardPort, "/api/publish/cloud/status")).status, 403);
  assert.equal((await call(standardPort, "/api/publish/cloud/token", {
    method: "PUT", headers: { "content-type": "application/json" }, body: "{}",
  })).status, 403);
  assert.equal((await call(standardPort, "/api/publish/projects")).status, 401);
  assert.deepEqual(JSON.parse((await call(standardPort, "/api/publish/projects", { headers: { cookie: "fixture_session=viewer" } })).text), [{ id: "authenticated-cloud" }]);
  assert.equal(agentHits.length, hitCount);
});
