import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { apiRequest, getBaseUrl } from "../dist/client.js";

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

async function fixture(t) {
  const calls = [];
  const localInstance = randomUUID();
  const user = { mode: "local", role: "admin", isAdmin: true, authenticated: false, tenant: null, localInstance };
  const health = { service: "seo-agent", mode: "local", ok: true, localInstance };
  const opts = { redirect: null, hits: 0 };
  const proxy = await listen(t, (_, res) => { opts.hits++; res.writeHead(500).end(); });
  const send = (res, path, data) => {
    res.setHeader("Content-Type", "application/json");
    if (opts.redirect === path) return res.writeHead(307, { location: `http://127.0.0.1:${proxy}/` }).end();
    res.end(JSON.stringify(data));
  };
  user.agentPort = await listen(t, async (req, res) => {
    if (req.url === "/health") return send(res, req.url, health);
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const part of req) raw += part;
    calls.push({ path: url.pathname, query: url.searchParams, method: req.method, body: raw && JSON.parse(raw) });
    const data = req.url === "/api/publish/projects" && req.method === "GET"
      ? [{ id: "p", assets: {}, name: "Fixture", landingPageUrl: "https://project.example" }]
      : { records: [], batch: { id: "b" }, jobIds: ["j"], mock: true };
    send(res, url.pathname, data);
  });
  health.webPort = await listen(t, (req, res) => {
    assert.equal(req.url, "/api/auth/me");
    send(res, req.url, user);
  });
  const env = {
    SEO_LOCAL_WEB_PORT: String(health.webPort), SEO_LOCAL_AGENT_PORT: String(user.agentPort),
    SEO_AGENT_BASE_URL: `http://localhost:${user.agentPort}`,
  };
  return { env, user, health, calls, proxy, opts };
}

test("拒绝远程、别名、端口混用、路径与凭据注入", async (t) => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {};
  assert.equal(getBaseUrl(), "http://127.0.0.1:4111");
  for (const host of ["0.0.0.0", "127.0.0.2", "127.1", "[::1]", "2130706433", "localhost.", "remote.example", "user@127.0.0.1", "127.0.0.1@remote.example", "192.168.1.3"]) {
    process.env.SEO_AGENT_BASE_URL = `http://${host}:4111`;
    assert.throws(getBaseUrl, /本机/);
  }
  for (const value of ["https://localhost:4111", "http://localhost:80", "http://localhost:65536", "http://localhost:4111/.", "http://localhost:4111/?q=x", "http://localhost:4111\\"]) {
    process.env.SEO_AGENT_BASE_URL = value;
    assert.throws(getBaseUrl);
  }
  process.env.SEO_AGENT_BASE_URL = "http://localhost:4111/";
  for (const path of ["//remote.example/path", "/api/publish/jobs/../runner", "/api/publish/%2E%2e/health", "/api/publish/jobs/%2f"]) {
    await assert.rejects(apiRequest("POST", path), /路径/);
  }
  process.env.SEO_LOCAL_AGENT_PORT = "4222";
  assert.throws(getBaseUrl, /不一致/);
});

test("逐次核实本机管理员、同一启动标识和双端口，任何重定向都不跟随", async (t) => {
  const { env, user, health, calls, opts } = await fixture(t);
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = env;
  const post = () => apiRequest("POST", "/api/publish/batches", { body: { kind: "explore" } });
  await post();
  for (const [object, key, invalid] of [[user, "mode", "cloud"], [user, "role", "viewer"], [user, "authenticated", true],
    [user, "isAdmin", false], [user, "tenant", {}], [user, "localInstance", null], [user, "agentPort", 0],
    [health, "localInstance", randomUUID()], [health, "webPort", 0], [health, "service", "another"], [health, "ok", false]]) {
    const saved = object[key];
    object[key] = invalid;
    await assert.rejects(post);
    object[key] = saved;
  }
  for (const path of ["/api/auth/me", "/health", "/api/publish/batches"]) {
    opts.redirect = path;
    await assert.rejects(post, /重定向/);
  }
  assert.equal(calls.length, 2);
  assert.equal(opts.hits, 0);
});

test("本机 stdio 协议下 28 个工具均可调用模拟后端，任务选项与 ID 查询完整透传", async (t) => {
  const { env, calls, opts, proxy } = await fixture(t);
  const client = new Client({ name: "local-fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { ...env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${proxy}`, NO_PROXY: "", no_proxy: "",
      ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) },
  });
  await client.connect(transport);
  t.after(async () => client.close());
  const projectId = "p", url = "https://project.example", host = "site.example", batchId = "b", jobId = "j";
  const examples = {
    list_projects: {}, get_project_overview: { projectId }, generate_project_profile: { url },
    create_project: { name: "Fixture", landingPageUrl: url }, update_project: { projectId, name: "Updated" },
    upload_project_media: { mode: "capture", url }, get_project_backlink_profile: { projectId },
    update_project_publish_strategy: { projectId, dailyPublishLimit: 2 },
    create_batch: { kind: "publish", projectIds: [projectId], hosts: [host], expectedLandingPageUrl: url,
      skipHuman: true, runWhilePaused: false, targetUrl: url + "/tool" },
    list_batches: { batchId }, control_batch: { batchId, action: "pause" },
    list_jobs: { jobIds: ["j", "k"], statuses: ["queued", "running"] }, get_job_detail: { jobId },
    manage_job: { jobId, action: "retry", skipHuman: true }, get_runner_status: {}, control_runner: { enabled: false },
    list_sites: {}, get_site_detail: { host }, add_site: { url: "https://site.example", skipPrescreen: true },
    import_sites: { urls: ["https://catalog.example.org/submit", "https://second.example.net/"] },
    get_meta_and_tags: {}, get_dashboard_stats: {}, get_daily_stats: {}, get_usage_stats: {},
    list_article_channels: {}, list_articles: {}, create_article: { title: "Fixture", bodyMarkdown: "test" },
    publish_article: { articleId: "a", platforms: [host], publishMode: "draft" },
  };
  const { tools } = await client.listTools();
  assert.equal(tools.length, 28);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(examples).sort());
  for (const [name, args] of Object.entries(examples)) {
    const count = calls.length;
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name} ${result.content[0]?.text}`);
    assert.ok(calls.length > count, name);
  }
  assert.ok((await client.callTool({ name: "list_jobs", arguments: { jobIds: [] } })).isError);
  assert.ok(calls.every((call) => call.path.startsWith("/api/publish/")));
  const find = (path) => calls.find((call) => call.path === "/api/publish/" + path);
  assert.equal(find("sites/import").method, "POST");
  assert.deepEqual(find("sites/import").body, examples.import_sites);
  const csv = "url\nhttps://catalog.example.org/submit";
  assert.ok(!(await client.callTool({ name: "import_sites", arguments: { csv } })).isError);
  assert.deepEqual(calls.at(-1).body, { csv });
  const beforeInvalid = calls.length;
  for (const args of [{}, { urls: [] }, { filePath: "/tmp/input.csv" }, { csv, ...examples.import_sites }]) {
    assert.ok((await client.callTool({ name: "import_sites", arguments: args })).isError);
  }
  assert.equal(calls.length, beforeInvalid);
  assert.deepEqual(find("jobs").query.getAll("jobId"), ["j", "k"]);
  assert.deepEqual(find("jobs").query.getAll("status"), ["queued", "running"]);
  assert.equal(find("batches").body.runWhilePaused, false);
  assert.equal(find("batches").body.skipHuman, true);
  assert.equal(find("batches").body.expectedLandingPageUrl, url);
  assert.equal(find("batches").body.campaignGoal.targetUrl, url + "/tool");
  assert.equal(find("jobs/j/retry").body.skipHuman, true);
  assert.equal(find("batches/b").method, "GET");
  assert.equal(opts.hits, 0);
});
