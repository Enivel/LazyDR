import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { cloudSync, CloudSyncClient, type CloudPullDelta } from "./cloud-sync.js";
import { localBinding } from "./device-binding.js";
import { CommunityData } from "./cloud-privacy.js";
import { recipeSlotText, slotValues, type RecipeStep } from "./replay.js";
import { setup } from "./test-helpers.js";
import { Vault } from "./vault.js";

const host = "blog.example.com";
const siteUrl = "https://" + host + "/submit";
const steps: RecipeStep[] = [
  { op: "type", target: { tag: "input", fieldKey: "name", name: "Product name", nth: 0 }, slot: "projectName" },
  { op: "type", target: { tag: "input", fieldKey: "website", name: "Website", nth: 0 }, slot: "landingUrl" },
  { op: "type", target: { tag: "input", fieldKey: "contact", name: "me@zeta.example", nth: 0 }, slot: "contactEmail" },
  { op: "type", target: { tag: "textarea", name: "Description", nth: 0 }, slot: "content", contentKey: "c1", format: "html", example: "private original body" },
  { op: "type", target: { tag: "input", name: "Contact number", nth: 0 }, slot: "dynamic", value: "private original value" },
  { op: "click", target: { tag: "button", name: "Submit", nth: 0 }, submit: true },
];
function delta(): CloudPullDelta {
  return {
    serverTime: "2026-11-15T11:00:00.000Z", hasMoreSites: false, nextSiteOffset: null, hasMoreSiteTags: false,
    nextSiteTagOffset: null, sites: [], siteTags: [], playbooks: [], recipes: [], dimensions: [], tags: [], aliases: [], blacklist: [],
  };
}

type Call = { url: URL; body: string; method: string; signal: AbortSignal; headers: Headers };
function fixture(t: TestContext, configured = true) {
  const old = { ...process.env };
  delete process.env.SEO_CLOUD_ENABLED;
  const { db, store } = setup({ community: true });
  db.run("ALTER TABLE backlink_domain_blacklist ADD COLUMN created_at TEXT");
  const calls: Call[] = [];
  let respond = (call: Call): Response | Promise<Response> => {
    if (call.url.pathname === "/v1/sync/pull") return Response.json(delta());
    if (call.url.pathname === "/v1/admin/import") return Response.json({ imported: { sites: 1, tags: 0, dimensions: 0, blacklist: 0, aliases: 0, siteTags: 0, playbooks: 1, recipes: 1 } });
    return Response.json({ role: "contributor", published: 1, hosts: [host] });
  };
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    const call = { url: new URL(url), method: opts.method ?? "GET", body: String(opts.body ?? ""), signal: opts.signal!, headers: new Headers(opts.headers) };
    calls.push(call);
    return respond(call);
  });
  process.env.SEO_CLOUD_URL = configured ? "https://hub.example.org" : "";
  process.env.SEO_CLOUD_TOKEN = configured ? "fixture-for-isolated-tests" : "";
  delete process.env.SEO_CLOUD_DEVICE_ID;
  cloudSync.bind(store);
  t.after(() => {
    cloudSync.setEnabled(store, false);
    db.close();
    for (const key of ["SEO_CLOUD_URL", "SEO_CLOUD_TOKEN", "SEO_CLOUD_DEVICE_ID", "SEO_CLOUD_ENABLED"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  return { store, calls, respondWith: (fn: typeof respond) => { respond = fn; } };
}

test("默认开启，关闭后所有共享通道静默，本机可探索、排队、学到回放，重启保留选择且重连不全量上传", async (t) => {
  const { store, calls } = fixture(t);
  assert.equal(cloudSync.status().enabled, true);
  assert.equal(cloudSync.configured, true);
  cloudSync.setEnabled(store, false);
  assert.equal(cloudSync.configured, false);
  const localSite = store.addSite("https://new.example.org/add");
  assert.ok(localSite);
  store.createBatch({ name: "local explore", kind: "explore", hosts: ["new.example.org"], projectIds: [] });
  assert.equal(store.claimNextJob()?.kind, "explore");
  store.createBatch({ name: "local submit", kind: "publish", hosts: [host], projectIds: ["p1"] });
  assert.equal(store.claimNextJob()?.kind, "publish");
  store.savePlaybook(host, { aiNotes: "Click Submit", author: "ai" });
  store.saveRecipe(host, { startUrl: siteUrl, steps, sourceJobId: "private-job" });
  store.recordRecipeOutcome(host, true);
  assert.equal(store.getRecipe(host)?.steps[3].example, "private original body");
  cloudSync.pushSiteTag(host, "topic", "Tools");
  cloudSync.deleteSiteTag(host, "topic", "Tools");
  cloudSync.pushBlacklist(host);
  cloudSync.deleteBlacklist(host);
  cloudSync.pushRecipeStatus(host, "disabled");
  assert.equal((await cloudSync.pull(store, { full: true })).skipped, true);
  await assert.rejects(cloudSync.pushAll(store), /已关闭/);
  await cloudSync.submitMineSeeds(store, [{ domain: host, source: "manual" }]);
  await cloudSync.reportSeedScreenings([{ domain: host, authorityScore: 12 }]);
  await cloudSync.claimMineSeeds(store);
  await cloudSync.releaseMineSeeds(store);
  await cloudSync.fetchMinerStats(true);
  await cloudSync.reportMineResult(store, { seedDomain: host, status: "mined", minSeedCount: 2, minAuthorityScore: 20, referrers: [] });
  await cloudSync.reportMonitorFeedback(store, { targetHost: "zeta.example", referrers: [{ referrerHost: host, sourceUrl: siteUrl }] });
  await cloudSync.publishEnrichedSites([{ sourceHost: host, entryUrl: siteUrl, status: "workable", tags: [] }]);
  cloudSync.bind(store);
  assert.equal(cloudSync.status().enabled, false);
  await setImmediate();
  assert.equal(calls.length, 0);
  cloudSync.setEnabled(store, true);
  await setImmediate();
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/sync/pull"]);
  assert.equal(cloudSync.status().lastPullAt != null, true);
  assert.equal(store.getPlaybook(host)?.aiNotes, "Click Submit");
});

test("关闭会中止在途请求；旧响应不能合并、翻页或触发后续 PATCH", async (t) => {
  const { store, calls, respondWith } = fixture(t);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  respondWith(async () => {
    await pending;
    return Response.json({ ...delta(), hasMoreSites: true, nextSiteOffset: 1, blacklist: [{ domain: "sample.org", created_at: "2026" }] });
  });
  const pull = cloudSync.pull(store);
  cloudSync.pushSite(store.getSite(host)!);
  assert.equal(calls.length, 2);
  cloudSync.setEnabled(store, false);
  assert.ok(calls.every((c) => c.signal.aborted));
  release();
  await pull;
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.equal(store.getMeta("cloud_sync_since"), null);
  assert.equal(cloudSync.status().lastError, null);
  assert.equal(cloudSync.status().pulling, false);
});

test("已配置时自动双向共享，公共回放保留步骤和槽位，另一项目使用自己的数据", async (t) => {
  const { store, calls } = fixture(t);
  store.saveProject("p1", { senderEmail: "me@zeta.example", projectSummary: "confidential summary", assets: { keywords: ["unlisted keyword"] } });
  const notes = "Click Submit to continue. Zeta me@zeta.example https://zeta.example/new confidential summary unlisted keyword\n\n### 站点复用账号\n- 仅本机账号\n\n### 历史执行参考\n- private result";
  store.savePlaybook(host, { aiNotes: notes, humanGuidance: "Choose Free. me@zeta.example", author: "human", changeNote: "private job" });
  store.saveRecipe(host, { startUrl: siteUrl + "?token=private#zeta", steps, sourceJobId: "private-job" });
  cloudSync.pushSite({
    ...store.getSite(host)!, entryUrl: siteUrl + "?project=zeta", title: "Zeta", blockReason: "me@zeta.example",
    attributes: { authorityScore: 28, blogUrl: "https://private.example.com", editorUrl: "https://zeta.example/author", submitUrl: siteUrl, requiredFields: ["website", "Zeta"] },
  });
  cloudSync.pushSiteTag(host, "topic", "Zeta");
  cloudSync.pushSiteTag(host, "site_type", "工具导航");
  cloudSync.pushBlacklist("app.zeta.example");
  await setImmediate();
  const check = () => assert.doesNotMatch(JSON.stringify(calls), /zeta|private|confidential|unlisted|仅本机|@|[?&]token=/i);
  check();
  const note = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/playbook"))!.body);
  assert.match(note.aiNotes, /Click Submit/);
  assert.match(note.humanGuidance, /Choose Free/);
  const site = JSON.parse(calls.find((c) => c.method === "PATCH")!.body);
  assert.equal(site.entryUrl, siteUrl);
  assert.equal(site.attributes.authorityScore, 28);
  assert.deepEqual(site.attributes.requiredFields, ["website"]);
  assert.ok(calls.some((c) => c.body.includes("工具导航")));
  const shared = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/recipe"))!.body);
  assert.equal(shared.startUrl, siteUrl);
  assert.equal(shared.steps.length, steps.length);
  assert.equal(shared.steps.at(-1).submit, true);
  assert.equal(shared.steps[3].contentKey, "c1");
  assert.equal(shared.steps[3].example, '约20字符，1段，1句 {content} <a href="{landingUrl}">{anchorText}</a>');
  assert.equal(shared.steps[4].value, undefined);
  assert.equal(store.getRecipe(host)?.steps[3].example, "private original body");
  assert.equal(store.getPlaybook(host)?.aiNotes, notes);
  const other = store.getProject("p2")!;
  const values = slotValues(other, "test@example.test", "guest", "demo");
  assert.equal(recipeSlotText(shared.steps[0], values), other.name);
  assert.equal(recipeSlotText(shared.steps[1], values), other.landingPageUrl);
  await cloudSync.pushAll(store);
  check();
  assert.ok(calls.some((c) => c.url.pathname === "/v1/admin/import" && c.body.includes("steps_json")));
});

test("挖链、监控、站点模板按字段导出，剔除项目域、查询参数、原文和凭据", async (t) => {
  const { store, calls } = fixture(t);
  const me = "shop.zeta.example";
  await cloudSync.submitMineSeeds(store, [{ domain: me, source: "manual" }, { domain: host, source: "devto", niche: "private" }]);
  await cloudSync.reportSeedScreenings([{ domain: me, authorityScore: 22 }]);
  await cloudSync.claimMineSeeds(store, { preferDomains: [me, host] });
  await cloudSync.releaseMineSeeds(store, [me]);
  const refs = [{ referrerHost: host, sourceUrl: "https://" + host + "/private/path?q=zeta", sourceTitle: "Zeta" }];
  await cloudSync.reportMonitorFeedback(store, { targetHost: "zeta.example", referrers: refs });
  await cloudSync.reportMineResult(store, { seedDomain: host, status: "mined", minSeedCount: 2, minAuthorityScore: 10,
    referrers: [{ referrerHost: me, sourceUrl: "https://" + me }, { referrerHost: host, sourceUrl: siteUrl + "?token=private" }] });
  await cloudSync.publishEnrichedSites([{ sourceHost: host, entryUrl: siteUrl, status: "workable", linkType: "目录站收录",
    tags: [{ name: "Zeta", dimension: "topic", source: "manual", confidence: null },
      { name: "有提交入口", dimension: "site_type", source: "manual", confidence: null }],
    httpTemplate: { kind: "wp_comment", status: "active", method: "POST", pageUrl: siteUrl, endpointUrl: "https://" + host + "/wp-comments-post.php?token=private", payloadFormat: "form",
      fieldMap: { comment: "content" }, staticFields: { owner: "Zeta" }, hiddenFieldNames: ["post_id"], successHints: ["private"], contentFormat: "html" },
  }]);
  assert.doesNotMatch(JSON.stringify(calls), /zeta|private|[?&]token=/i);
  const monitor = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/monitor-feedback"))!.body);
  assert.match(monitor.anonymousSeedKey, /^mon:[a-f0-9]{20}$/);
  assert.equal(monitor.referrers[0].sourceUrl, "https://" + host + "/");
  const enriched = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/publish-enriched"))!.body);
  assert.deepEqual(enriched.sites[0].httpTemplate?.fieldMap, { comment: "content" });
});

test("兼容个人令牌，校验读写权限后加密保存，关闭后不能联网验证", async (t) => {
  const { store, calls, respondWith } = fixture(t, false);
  const dir = mkdtempSync(join(tmpdir(), "community-token-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const client = new CloudSyncClient(new Vault(join(dir, "key")));
  client.bind(store);
  assert.equal(client.status().enabled, true);
  assert.equal(client.status().configured, false);
  assert.equal(client.status().credentialSource, "automatic");
  assert.equal(calls.length, 0);
  const token = "hubc_" + "x".repeat(38);
  respondWith(() => Response.json({ role: "ro" }));
  await assert.rejects(client.setCommunityToken(store, token), /读写/);
  assert.equal(store.getMeta("cloud_sync_token"), null);
  respondWith((call) => Response.json(call.url.pathname === "/v1/sync/access" ? { role: "contributor" } : delta()));
  await client.setCommunityToken(store, token);
  await setImmediate();
  assert.equal(client.status().configured, true);
  assert.equal(JSON.stringify(client.status()).includes(token), false);
  assert.equal(store.getMeta("cloud_sync_token")?.includes(token), false);
  assert.ok(calls.every((c) => c.url.origin === "https://lazydr.com"));
  client.setEnabled(store, false);
  const before = calls.length;
  client.bind(store);
  await assert.rejects(client.setCommunityToken(store, token), /开启/);
  assert.equal(calls.length, before);
  assert.equal(client.status().credentialSource, "local");
  await client.setCommunityToken(store, null);
  assert.equal(client.status().credentialSource, "automatic");
  assert.equal(calls.length, before);
});

test("笔记使用任务当时的资料过滤，保留其他站点的通用步骤，包含项目名的子域名不贡献", async (t) => {
  const { store, calls } = fixture(t);
  store.saveProject("p1", {
    name: "FirstBrand", projectSummary: "secret blurb with https://landing.example/page in a sentence",
  });
  store.createBatch({
    name: "本机推广目标", kind: "publish", hosts: [host], projectIds: ["p1"],
    campaignGoal: { targetUrl: "https://offer.example.org/demo", anchorTexts: ["Confidential anchor"], note: "internal campaign" },
  });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { content: { fields: { comment: "An actual submitted message." } } });
  store.saveProject("p1", { name: "AI", projectSummary: "updated description" });
  const text = [
    "Click Email then Message. 先登录，选择 Free。",
    "secret blurb with https://landing.example/page in a sentence",
    "FirstBrand Confidential anchor internal campaign An actual submitted message.",
    "Authorization: Bearer my-secret-value", "Cookie: session=1234; owner=SOMETHING", "账号：张三",
    "请将 {landingUrl} 填入 Website，点击 Submit。",
  ].join("\n");
  calls.length = 0;
  store.savePlaybook(host, { aiNotes: text, author: "ai" });
  cloudSync.pushSiteTag("ai.example.com", "topic", "Tools");
  cloudSync.pushRecipeSave(host, "https://" + host + "/profile/edit", [
    { op: "type", target: { tag: "input", name: "Email", nth: 0 }, slot: "email" },
    { op: "type", target: { tag: "input", name: "Name", nth: 0 }, slot: "dynamic", value: "SecretPerson" },
    { op: "click", target: { tag: "button", fieldKey: "save", name: "Save SecretPerson", nth: 0 }, submit: true },
  ]);
  await setImmediate();
  assert.equal(calls.length, 2);
  const note = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/playbook"))!.body);
  assert.match(note.aiNotes, /Email then Message/);
  assert.match(note.aiNotes, /landingUrl.*Website.*Submit/);
  const shared = JSON.parse(calls.find((c) => c.url.pathname.endsWith("/recipe"))!.body);
  assert.equal(shared.steps[0].target.name, "Email");
  assert.equal(shared.steps[2].target.fieldKey, "save");
  assert.equal(shared.steps[2].submit, true);
  assert.doesNotMatch(JSON.stringify(calls), /my-secret-value|session=|SOMETHING|张三|FirstBrand|Confidential|internal campaign|submitted message|secret blurb|sentence|SecretPerson|ai\.example/i);
  assert.equal(store.getPlaybook(host)?.aiNotes, text);
});

test("远程错误页不能把请求内容或凭据带回本地健康检查", async (t) => {
  const { store, respondWith } = fixture(t);
  respondWith(() => Response.json({ error: "secret-reflected-in-error" }, { status: 401 }));
  await assert.rejects(cloudSync.pull(store), /401/);
  assert.doesNotMatch(JSON.stringify(cloudSync.status()), /secret-reflected/);
  respondWith(() => new Response("<html>secret-reflected</html>"));
  await assert.rejects(cloudSync.pull(store), /格式无效/);
  assert.doesNotMatch(JSON.stringify(cloudSync.status()), /secret-reflected/);
});

test("旧的只读环境令牌标明权限，不向只读端发送站点内容", async (t) => {
  const { store, calls, respondWith } = fixture(t);
  respondWith(() => Response.json({ ...delta(), role: "ro" }));
  await cloudSync.pull(store);
  assert.equal(cloudSync.status().readOnly, true);
  store.savePlaybook(host, { aiNotes: "Open the form", author: "ai" });
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(store.getPlaybook(host)?.aiNotes, "Open the form");
});

test("个人令牌分享笔记和回放，管理员专属的人工指导、黑名单、全量迁移留在本机", async (t) => {
  const { store, calls, respondWith } = fixture(t);
  respondWith(() => Response.json({ ...delta(), role: "contributor" }));
  await cloudSync.pull(store);
  calls.length = 0;
  store.savePlaybook(host, { author: "human", humanGuidance: "My individual instructions", aiNotes: "Open Submit" });
  store.saveRecipe(host, { steps, startUrl: siteUrl, sourceJobId: "only-local" });
  cloudSync.pushRecipeStatus(host, "disabled");
  cloudSync.pushBlacklist("blacklist.example.com");
  cloudSync.deleteBlacklist("blacklist.example.com");
  cloudSync.deleteSiteTag(host, "topic", "Blogs");
  await assert.rejects(cloudSync.pushAll(store), /管理员/);
  await setImmediate();
  assert.deepEqual(calls.map((c) => c.url.pathname.split("/").pop()), ["playbook", "recipe"]);
  assert.match(calls[0].body, /Open Submit/);
  assert.doesNotMatch(JSON.stringify(calls), /individual instructions|only-local|private original|blacklist/);
  assert.equal(store.getPlaybook(host)?.humanGuidance, "My individual instructions");
});

test("公共回放样例保留篇幅和链接写法，二次导出稳定，不带出原文或 HTML 属性", () => {
  const data = new CommunityData([]);
  const samples = [
    ["html", 'Private body.\n<a href="https://client.example/landing" data-extra="unique">Private text</a>', '<a href="{landingUrl}">{anchorText}</a>'],
    ["bbcode", "Private body [url=https://client.example]unique[/url]", "[url={landingUrl}]{anchorText}[/url]"],
    ["markdown", "Private body [unique](https://client.example)", "[{anchorText}]({landingUrl})"],
    ["plain", "Private body https://client.example", "{content} {landingUrl}"],
    ["anchor", "Private body", "{anchorText} → {landingUrl}"],
  ] as const;
  for (const [format, example, expected] of samples) {
    const step: RecipeStep = { op: format === "anchor" ? "paste_link" : "type", slot: "content", format, contentKey: "c1", example };
    const copy = data.recipe(host, siteUrl, [step])!;
    assert.ok(copy.steps[0].example?.includes(expected));
    assert.doesNotMatch(JSON.stringify(copy), /private|client|unique|data-extra/i);
    assert.deepEqual(data.recipe(host, siteUrl, copy.steps), copy);
    assert.equal(step.example, example);
  }
});

function automaticFixture(t: TestContext) {
  const setup = fixture(t, false);
  const dir = mkdtempSync(join(tmpdir(), "auto-community-"));
  const newClient = (binding?: typeof localBinding) => {
    const client = new CloudSyncClient(new Vault(join(dir, "key")), binding);
    client.bind(setup.store);
    return client;
  };
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return { ...setup, newClient };
}

test("启动自动接入，无需账号，登记只有随机设备和凭据，重开与重启复用同一份加密身份", async (t) => {
  const { store, calls, newClient } = automaticFixture(t);
  process.env.SEO_CLOUD_DEVICE_ID = "do-not-send@example.org";
  const client = newClient();
  assert.equal(client.canPull, true);
  assert.equal(client.configured, false);
  await Promise.all([client.pull(store), client.pull(store)]);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/sync/register", "/v1/sync/pull"]);
  const register = calls[0];
  const bearer = register.headers.get("authorization")!;
  assert.ok(/^Bearer hubn_[\w-]{43}$/.test(bearer));
  assert.equal(register.method, "POST");
  assert.equal(register.body, "");
  assert.match(register.headers.get("x-client-device")!, /^node_[0-9a-f]{16}$/);
  assert.equal(register.headers.get("cookie"), null);
  assert.ok(!store.getMeta("cloud_installation_token")!.includes(bearer.slice(7)));
  assert.ok(!JSON.stringify(client.status()).includes(bearer.slice(7)));
  assert.equal(client.status().credentialSource, "automatic");
  assert.equal(client.configured, true);
  client.pushRecipeSave(host, siteUrl, steps);
  await setImmediate();
  assert.ok(calls[2].url.pathname.endsWith("/recipe"));
  assert.doesNotMatch(calls[2].body, /private original|zeta|do-not-send/i);
  await assert.rejects(client.pushAll(store), /管理员/);
  client.setEnabled(store, false);
  const second = newClient();
  assert.equal(second.canPull, false);
  assert.equal((await second.pull(store)).skipped, true);
  assert.equal(calls.length, 3);
  second.setEnabled(store, true);
  await setImmediate();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].url.pathname, "/v1/sync/pull");
  assert.ok(calls.every((c) => c.headers.get("authorization") === bearer && c.url.origin === "https://lazydr.com"));
});

test("自动登记断线、错误角色和关闭竞态都不放行贡献，不生成第二个身份", async (t) => {
  const { store, calls, newClient, respondWith } = automaticFixture(t);
  const client = newClient();
  respondWith(() => { throw new Error("offline"); });
  await assert.rejects(client.pull(store), /offline/);
  assert.equal(client.configured, false);
  client.pushSite(store.getSite(host)!);
  assert.equal(calls.length, 1);
  respondWith(() => Response.json({ role: "admin" }));
  await assert.rejects(client.pull(store), /暂时无法登记/);
  assert.equal(client.configured, false);
  let finish!: () => void;
  const inflight = new Promise<void>((done) => { finish = done; });
  respondWith(async () => { await inflight; return Response.json({ role: "contributor" }); });
  const pending = client.pull(store);
  client.setEnabled(store, false);
  assert.equal(calls.at(-1)?.signal.aborted, true);
  finish();
  await pending;
  assert.equal(store.getMeta("cloud_installation_status"), null);
  assert.equal(calls.length, 3);
  const retry = newClient();
  respondWith((c) => Response.json(c.url.pathname === "/v1/sync/register" ? { role: "contributor" } : delta()));
  retry.setEnabled(store, true);
  await setImmediate();
  assert.equal(retry.configured, true);
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.headers.get("authorization") === calls[0].headers.get("authorization")));
});

test("服务端吊销后停止同步，不会在重启或重新打开时绕过吊销", async (t) => {
  const { store, calls, newClient, respondWith } = automaticFixture(t);
  const client = newClient();
  await client.pull(store);
  respondWith(() => Response.json({ code: "installation_revoked" }, { status: 403 }));
  await assert.rejects(client.pull(store), /403/);
  assert.equal(client.status().revoked, true);
  assert.equal(client.canPull, false);
  const before = calls.length;
  const second = newClient();
  second.setEnabled(store, false);
  second.setEnabled(store, true);
  await second.pull(store);
  second.pushRecipeSave(host, siteUrl, steps);
  await setImmediate();
  assert.equal(second.status().revoked, true);
  assert.equal(calls.length, before);
});

test("首次启动可预先关闭，环境变量不完整时不会向官方发送凭据，预设管理员不走自动登记", async (t) => {
  const { store, calls, newClient } = automaticFixture(t);
  process.env.SEO_CLOUD_ENABLED = "false";
  const closed = newClient();
  await closed.pull(store);
  assert.equal(closed.status().enabled, false);
  assert.equal(store.getMeta("cloud_installation_token"), null);
  delete process.env.SEO_CLOUD_ENABLED;
  process.env.SEO_CLOUD_TOKEN = "only-managed-locally";
  const partial = newClient();
  await partial.pull(store);
  assert.equal(partial.status().credentialError, true);
  assert.equal(calls.length, 0);
  process.env.SEO_CLOUD_URL = "https://hub.example.org";
  const admin = newClient();
  await admin.pull(store);
  assert.equal(admin.status().credentialSource, "environment");
  assert.deepEqual(calls.map((c) => c.url.origin + c.url.pathname), ["https://hub.example.org/v1/sync/pull"]);
  assert.equal(store.getMeta("cloud_installation_token"), null);
});

test("迁移与无标记旧库独立换发设备和安装凭据，关闭时不登记，不改队列、同步游标及本地选择", async (t) => {
  const { store, calls, newClient } = automaticFixture(t);
  const first = newClient(() => "first");
  await first.pull(store);
  const oldId = first.deviceId;
  assert.ok(oldId);
  first.setEnabled(store, false);
  store.setMeta("runner_enabled", "0");
  store.setMeta("cloud_sync_since", "2026-01-01");
  store.setMeta("runner_bypass_job_ids", '["job-fixture"]');
  const moved = newClient(() => "second");
  assert.ok(moved.deviceId && moved.deviceId !== oldId);
  assert.equal(moved.status().deviceChanged, true);
  assert.equal(moved.status().enabled, false);
  assert.equal(store.getMeta("cloud_installation_token"), null);
  assert.equal(store.getMeta("cloud_installation_status"), null);
  assert.equal(store.getMeta("cloud_sync_since"), "2026-01-01");
  assert.equal(store.getMeta("runner_enabled"), "0");
  assert.equal(store.getMeta("runner_bypass_job_ids"), '["job-fixture"]');
  assert.equal((await moved.pull(store)).skipped, true);
  assert.equal(calls.length, 2);
  moved.setEnabled(store, true);
  await setImmediate();
  assert.equal(calls[2].url.pathname, "/v1/sync/register");
  assert.equal(calls[2].headers.get("x-client-device"), moved.deviceId);
  assert.ok(calls[2].headers.get("authorization") !== calls[0].headers.get("authorization"));
  const restarted = newClient(() => "second");
  assert.equal(restarted.deviceId, moved.deviceId);
  assert.equal(restarted.status().deviceChanged, false);
  await restarted.pull(store);
  assert.equal(calls.length, 5);
  store.setMeta("cloud_device_binding", "");
  const legacy = newClient(() => "second");
  assert.notEqual(legacy.deviceId, moved.deviceId);
  assert.equal(store.getMeta("cloud_installation_token"), null);
  assert.equal(newClient(() => "second").deviceId, legacy.deviceId);
});

test("换机不覆盖不可解密、已吊销的凭据；标记异常仅阻止共享，本机可继续工作", async (t) => {
  const { store, calls, newClient } = automaticFixture(t);
  await newClient(() => "initial").pull(store);
  const prior = store.getMeta("cloud_node_id");
  const unavailable = newClient(() => { throw new Error("fixture-local-detail"); });
  assert.equal(unavailable.status().deviceId, null);
  assert.equal(unavailable.canPull, false);
  assert.doesNotMatch(JSON.stringify(unavailable.status()), /fixture-local-detail/);
  assert.match(unavailable.anonymizeMonitorTarget(store, host), /^mon:/);
  await assert.rejects(unavailable.setCommunityToken(store, "hubc_" + "a".repeat(38)), /标记/);
  for (const status of ["active", "revoked"]) {
    store.setMeta("cloud_installation_token", "broken");
    store.setMeta("cloud_installation_status", status);
    const moved = newClient(() => "new");
    assert.equal(moved.canPull, false);
    assert.equal((await moved.pull(store)).skipped, true);
    assert.equal(store.getMeta("cloud_node_id"), prior);
    assert.equal(store.getMeta("cloud_installation_token"), "broken");
    assert.equal(store.getMeta("cloud_installation_status"), status);
  }
  assert.equal(calls.length, 2);
});

test("管理端固定 ID 随库迁移必须更换，重启不能跳过冲突保护", async (t) => {
  const { store, calls } = fixture(t, true);
  const client = (device: string) => {
    const c = new CloudSyncClient(undefined, () => device);
    c.bind(store);
    return c;
  };
  process.env.SEO_CLOUD_DEVICE_ID = "fixture-a";
  const source = client("initial");
  assert.equal(source.deviceId, "fixture-a");
  await source.pull(store);
  for (let i = 0; i < 2; i++) {
    const copy = client("copy");
    assert.equal(copy.configured, false);
    assert.match(copy.status().lastError!, /SEO_CLOUD_DEVICE_ID/);
    await copy.pull(store);
  }
  assert.equal(calls.length, 1);
  process.env.SEO_CLOUD_DEVICE_ID = "fixture-b";
  const fixed = client("copy");
  assert.equal(fixed.deviceId, "fixture-b");
  await fixed.pull(store);
  assert.equal(calls[1].headers.get("x-client-device"), "fixture-b");
});

test("本地标记按库独立、重启稳定、损坏不会覆盖", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "device-fixture-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const a = localBinding(dir, "first");
  const [file] = readdirSync(dir);
  assert.equal(a, localBinding(dir, "first"));
  assert.notEqual(a, localBinding(dir, "second"));
  writeFileSync(join(dir, file), "broken");
  assert.throws(() => localBinding(dir, "first"), /标记无效/);
});
