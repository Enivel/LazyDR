import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { apply } from "../src/index.js";

const SECRET = "test-only-bridge-secret-32-characters";

async function fixture(t, stream, options = {}) {
  const routes = new Map();
  const disposers = [];
  const calls = [];
  const server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url, "http://localhost").pathname);
    if (handler) void handler(req, res);
    else { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const old = process.env.SEO_DSH_BRIDGE_TOKEN;
  process.env.SEO_DSH_BRIDGE_TOKEN = SECRET;
  const ctx = {
    webServer: { host: "127.0.0.1", port, register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    effect(effect) { disposers.push(effect()); },
    agentDefaultModel: { currentSelection() { return { provider: "configured-provider", model: "configured-model", reasoningEffort: "high" }; } },
    connection: { authenticatedUrl(base) { const url = new URL(base); url.pathname = "/"; url.search = ""; url.hash = ""; url.searchParams.set("token", "test-launch-token"); return url.href; } },
    llm: { listProviders() { return [{ id: "configured-provider" }]; }, stream(request) { calls.push(request); return stream(request); } },
  };
  apply(ctx, options);
  if (old === undefined) delete process.env.SEO_DSH_BRIDGE_TOKEN;
  else process.env.SEO_DSH_BRIDGE_TOKEN = old;
  t.after(async () => {
    disposers.reverse().forEach((dispose) => dispose());
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/seo/plan`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}`, ...headers }, body: JSON.stringify(body),
  });
  return { post, calls, port };
}

async function* successful() {
  yield { type: "reasoning-delta", index: 0, text: "private reasoning" };
  yield { type: "text-delta", index: 1, text: '{"action":"' };
  yield { type: "text-delta", index: 1, text: 'observe"}' };
  yield { type: "finish", reason: { kind: "stop" } };
}

test("模型调用继承 dsh 当前配置，返回严格 JSON 并隔离推理文本", async (t) => {
  const { post, calls } = await fixture(t, successful);
  const response = await post({ system: "只观察页面", user: "目标网站内容", maxTokens: 2048 });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { action: "observe" });
  assert.equal(calls[0].provider, "configured-provider");
  assert.equal(calls[0].model, "configured-model");
  assert.equal(calls[0].reasoningEffort, "high");
  assert.equal(calls[0].maxTokens, 2048);
  assert.equal(calls[0].messages[0].content[0].text, "目标网站内容");
  assert.ok(Object.isFrozen(calls[0].messages[0].content[0]));
});

test("认证失败、跨站请求、浏览器直接调用均不会消耗模型", async (t) => {
  const { post, calls, port } = await fixture(t, successful);
  assert.equal((await post({ system: "s", user: "u" }, { authorization: "Bearer invalid" })).status, 401);
  assert.equal((await post({ system: "s", user: "u" }, { origin: "https://untrusted.example" })).status, 403);
  assert.equal((await post({ system: "s", user: "u" }, { origin: `http://127.0.0.1:${port}` })).status, 403);
  const rejectedHost = await new Promise((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/seo/plan`, { method: "POST", headers: { host: `attacker.example:${port}`, "content-type": "application/json", authorization: `Bearer ${SECRET}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(JSON.stringify({ system: "s", user: "u" }));
  });
  assert.equal(rejectedHost, 403);
  assert.equal(calls.length, 0);
});

test("非法参数与超大输入被拒绝，不能从请求覆盖 provider", async (t) => {
  const { post, calls } = await fixture(t, successful);
  assert.equal((await post({ system: "", user: "u" })).status, 400);
  assert.equal((await post({ system: "s", user: "u", provider: "other" })).status, 400);
  assert.equal((await post({ system: "s", user: "u", maxTokens: 1 })).status, 400);
  assert.equal((await post({ system: "s", user: "u".repeat(270_000) })).status, 413);
  assert.equal(calls.length, 0);
});

test("截断、失败和无效 JSON 不能被当成发布动作", async (t) => {
  for (const [text, reason, expected] of [
    ['{"action":"submit"}', { kind: "max-tokens" }, "MODEL_INCOMPLETE"],
    ['{"action":"submit"}', { kind: "error", failure: { code: "AUTH", message: "hidden credential diagnostic" } }, "MODEL_AUTH"],
    ["not-json", { kind: "stop" }, "MODEL_INVALID_JSON"],
    ["[]", { kind: "stop" }, "MODEL_INVALID_JSON"],
  ]) {
    await t.test(expected, async (sub) => {
      const { post } = await fixture(sub, async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason };
      });
      const response = await post({ system: "s", user: "u" });
      const body = await response.json();
      assert.equal(body.error, expected);
      assert.ok(!JSON.stringify(body).includes("hidden credential"));
    });
  }
});

test("请求超时取消底层模型流", async (t) => {
  let aborted = false;
  const { post } = await fixture(t, async function* ({ signal }) {
    await new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true }));
  }, { requestTimeoutMs: 50 });
  const response = await post({ system: "s", user: "u" });
  assert.equal(response.status, 504);
  assert.equal(aborted, true);
});

test("模型状态只返回当前路由事实，不披露凭据", async (t) => {
  const { port } = await fixture(t, successful);
  const response = await fetch(`http://127.0.0.1:${port}/seo/status`, { headers: { authorization: `Bearer ${SECRET}` } });
  assert.deepEqual(await response.json(), { ready: true, provider: "configured-provider", model: "configured-model", reasoningEffort: "high", pluginVersion: "0.1.0" });
});

test("浏览器授权入口只对认证服务开放，保留工作台选中位置", async (t) => {
  const { port } = await fixture(t, successful);
  const denied = await fetch(`http://127.0.0.1:${port}/seo/browser-entry`);
  assert.equal(denied.status, 401);
  const response = await fetch(`http://127.0.0.1:${port}/seo/browser-entry`, { headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(response.status, 200);
  const result = await response.json();
  const url = new URL(result.url);
  assert.equal(url.hash, "#seo-workbench");
  assert.equal(url.searchParams.get("token"), "test-launch-token");
});

test("浏览器插件使用 dsh 正式 main 与 sidebar.panellist 注册", async () => {
  const source = await readFile(new URL("../src/client.js", import.meta.url), "utf8");
  let module;
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { module = value; } }, location: { search: "" } }, URLSearchParams });
  assert.equal(module.id, "@seo-tools/dsh-seo");
  const client = module.factory((name) => { assert.equal(name, "react"); return { createElement() {} }; });
  const entries = [];
  client.apply({ slots: { inject(_name, effect) { return effect(); }, register(options, Component) { entries.push({ options, Component }); return () => {}; } } });
  assert.equal(entries[0].options.name, "main");
  assert.equal(entries[0].options.key, "seo-workbench");
  assert.equal(entries[1].options.name, "sidebar.panellist");
  assert.equal(entries[1].options.label, "外链工作台");
});
