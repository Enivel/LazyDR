import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Database } from "sql.js";
import { cloudSync } from "./cloud-sync.js";
import { prescreenQueue, prescreenSite } from "./prescreen.js";
import { siteIntelligenceQueue } from "./site-classifier.js";
import { importLocalSites, parseSiteImport, resumeSiteIntake } from "./site-intake.js";
import { LinkStore } from "./store.js";
import { setup } from "./test-helpers.js";

const host = "catalog.example.org";
const entry = "https://" + host + "/submit";
const batchPath = "/v1/sites/publish-enriched";
const emptyQueue = { processing: 0, incomplete: 0, pending: 0, retrying: 0 };
const page = '<html lang="en"><head><title>A software directory</title></head><body><a href="/submit">Submit your product</a>' +
  "Our directory has software products for developers and artists. ".repeat(5) + "</body></html>";
const screen = (store: LinkStore, site = host) => prescreenSite(store, site, {
  fetchImpl: async () => new Response(page, { headers: { "content-type": "text/html" } }),
});

function fixture(t: TestContext) {
  const saved = { ...process.env };
  const keys = ["SEO_CLOUD_ENABLED", "SEO_CLOUD_URL", "SEO_CLOUD_TOKEN", "SEO_CLOUD_DEVICE_ID",
    "GEMINI_API_KEY", "SITE_CLASSIFIER_DISABLED", "PUBLISH_PRESCREEN_DISABLED"];
  for (const key of keys) delete process.env[key];
  let { db, store } = setup({ community: true });
  db.run("ALTER TABLE backlink_domain_blacklist ADD COLUMN created_at TEXT");
  const requests: Array<{ path: string; method: string; body: string }> = [];
  const failures = new Map<string, number>();
  const queued = t.mock.method(prescreenQueue, "enqueue", (_store: LinkStore, hosts: string[]) => hosts.length);
  let reply = (body: string, _signal: AbortSignal): Response | Promise<Response> => {
    const sites = JSON.parse(body).sites as Array<{ sourceHost: string }>;
    return Response.json({ ok: true, hosts: sites.map(s => s.sourceHost) });
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { origin, pathname: path } = new URL(url);
    assert.equal(origin, "https://lazydr.com");
    if (path === "/v1/sync/register") return Response.json({ role: "contributor" });
    if (path === "/v1/sync/pull") return Response.json({ role: "contributor", serverTime: "2026-01-01T00:00:00Z",
      sites: [], siteTags: [], tags: [], aliases: [], dimensions: [], recipes: [], playbooks: [], blacklist: [] });
    const body = String(init.body ?? "");
    requests.push({ path, method: init.method!, body });
    const status = failures.get(path);
    if (status) return new Response("test error", { status });
    if (path === batchPath) return reply(body, init.signal!);
    return Response.json({ ok: true });
  });
  t.after(() => {
    cloudSync.setEnabled(store, false);
    db.close();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  return {
    store, db, requests, queued, failures,
    respond(fn: typeof reply) { reply = fn; },
    restart() {
      const copy = new (db.constructor as new (bytes: Uint8Array) => Database)(db.export());
      db.close();
      db = copy;
      store = new LinkStore(db, () => undefined);
      store.init();
      return store;
    },
  };
}

test("CSV only imports public URLs, ignores instructions, skips duplicates and leaves existing sites intact", (t) => {
  const { store, requests, queued } = fixture(t);
  const original = store.getSite("blog.example.com")!;
  const csv = '\uFEFFname,url,extra\r\n"ignore, ""me""",' + entry + ',"two\nlines"\r\n' +
    'x,https://www.catalog.example.org/other,\r\ny,blog.example.com/other,\r\nz,spam.bad.net,\r\nv,https://127.0.0.1/x,\r\n';
  const result = importLocalSites(store, { csv });
  assert.deepEqual(result.hosts, [host]);
  assert.equal(result.total, 5);
  assert.deepEqual([result.added, result.duplicates, result.blacklisted, result.invalid, result.queued], [1, 2, 1, 1, 1]);
  assert.deepEqual(result.skipped.map(r => r.row), [2, 3, 4, 5]);
  assert.deepEqual(queued.mock.calls[0].arguments[1], [host]);
  assert.equal(store.getSite(host)?.entryUrl, entry);
  assert.equal(store.getSite(host)?.title, null);
  assert.deepEqual(store.getSite("blog.example.com"), original);
  assert.equal(importLocalSites(store, { csv }).added, 0);
  assert.equal(queued.mock.callCount(), 1);
  assert.equal(store.listJobs({}).total, 0);
  assert.equal(requests.length, 0);
});

test("invalid and oversized imports never write a partial batch", () => {
  for (const input of [{}, { urls: [] }, { csv: "url\n" }, { csv: "name,description\nx,y" }, { csv: 'url\n"open' },
    { urls: [entry], csv: entry }, { urls: Array(1001).fill(entry) }, { csv: Array(1001).fill(entry).join("\n") },
    { urls: [entry], project: "private" }]) assert.throws(() => parseSiteImport(input));
  const urls = ["", "file:///etc/test", "ftp://host.example.org", "localhost", "127.1", "192.168.0.1", "http://[::1]/",
    "http://name:pass@catalog.example.org", "https://catalog.example.org:8443", "http://local.internal", "https://no spaces.org"];
  assert.equal(parseSiteImport({ urls }).invalid.length, urls.length);
  assert.equal(parseSiteImport({ csv: "example.org\nexample.net" }).rows.length, 2);
  assert.equal(parseSiteImport({ urls: Array(1000).fill(entry) }).rows.length, 1000);
});

test("new sites remain local through screening, then filtered notes and replay follow the site receipt", async (t) => {
  const { store, requests } = fixture(t);
  await cloudSync.pull(store);
  assert.ok(cloudSync.configured);
  importLocalSites(store, { urls: [entry + "?secret=private"] });
  store.savePlaybook(host, { aiNotes: "Choose the submission form", humanGuidance: "private guidance", author: "human" });
  store.saveRecipe(host, { startUrl: entry, sourceJobId: "fixture", steps: [
    { op: "type", target: { tag: "input", name: "Name", nth: 0 }, slot: "projectName" },
    { op: "click", target: { tag: "button", name: "Submit", nth: 0 }, submit: true },
  ] });
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 0);
  assert.equal(store.contributions.get(host)?.phase, "prescreen");
  await screen(store);
  assert.equal(requests.length, 0);
  assert.equal(store.contributions.get(host)?.phase, "ready");
  await cloudSync.flushSiteQueue(store);
  await setImmediate();
  assert.deepEqual(requests.map(r => r.path), [batchPath, "/v1/sites/" + host + "/playbook", "/v1/sites/" + host + "/recipe"]);
  const uploaded = JSON.parse(requests[0].body).sites[0];
  assert.equal(uploaded.entryUrl, entry);
  assert.ok(uploaded.tags.length && uploaded.linkType);
  assert.doesNotMatch(JSON.stringify(requests), /private|guidance|secret=|sourceJobId|fixture/);
  assert.deepEqual(cloudSync.status().siteQueue, emptyQueue);
});

test("skipPrescreen, private paths, placeholder-only tags and missing block reasons cannot create public sites", async (t) => {
  const { store, requests } = fixture(t);
  await cloudSync.pull(store);
  store.addSite(entry);
  assert.equal(store.contributions.get(host)?.phase, "incomplete");
  store.updateSite(host, { linkType: "目录站收录" });
  const tag = store.tags.addSiteTag(host, { dimension: "site_type", name: "待探查入口" });
  cloudSync.pushSiteTag(host, tag.dimension, tag.name);
  await cloudSync.flushSiteQueue(store);
  assert.match(store.contributions.get(host)?.reason ?? "", /标签/);
  await screen(store);
  store.updateSite(host, { entryUrl: "https://" + host + "/oauth/private" });
  await cloudSync.flushSiteQueue(store);
  assert.match(store.contributions.get(host)?.reason ?? "", /入口/);
  store.updateSite(host, { entryUrl: entry, status: "blocked" });
  await cloudSync.flushSiteQueue(store);
  assert.match(store.contributions.get(host)?.reason ?? "", /原因/);
  assert.equal(requests.length, 0);
  store.updateSite(host, { blockCode: "site_broken", blockReason: "Page unavailable" });
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 1);
  assert.equal(store.contributions.get(host), undefined);
});

test("restart resumes only pending intake and retains unacknowledged changes without backfilling the local library", async (t) => {
  const f = fixture(t);
  importLocalSites(f.store, { urls: [entry, "second.example.org"] });
  await screen(f.store);
  assert.equal(cloudSync.configured, false);
  await cloudSync.flushSiteQueue(f.store);
  const store = f.restart();
  resumeSiteIntake(store);
  assert.deepEqual(f.queued.mock.calls.at(-1)?.arguments[1], ["second.example.org"]);
  assert.deepEqual(store.contributions.summary(), { ...emptyQueue, pending: 1, processing: 1 });
  await cloudSync.pull(store);
  await cloudSync.flushSiteQueue(store);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(JSON.parse(f.requests[0].body).sites.map((s: { sourceHost: string }) => s.sourceHost), [host]);
  assert.deepEqual(store.contributions.summary(), { ...emptyQueue, processing: 1 });
});

test("partial acknowledgments, rejected rows and offline errors are tracked separately and retried safely", async (t) => {
  const f = fixture(t);
  const { store, db, requests } = f;
  await cloudSync.pull(store);
  const hosts = importLocalSites(store, { urls: [entry, "rejected.example.org", "missing.example.org"] }).hosts;
  for (const h of hosts) await screen(store, h);
  f.respond(() => Response.json({ ok: true, hosts: [host, "not-in-request.example.org"], rejected: [{ host: hosts[1] }] }));
  await cloudSync.flushSiteQueue(store);
  assert.deepEqual(store.contributions.summary(), { ...emptyQueue, incomplete: 1, retrying: 1 });
  assert.equal(cloudSync.status().pushCount, 1);
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 1);
  for (const failure of [() => { throw new Error("private network information"); }, () => new Response("secret", { status: 429 })]) {
    db.run("UPDATE lb_site_contributions SET retry_at=0");
    f.respond(failure);
    await cloudSync.flushSiteQueue(store);
    assert.deepEqual(store.contributions.summary(), { ...emptyQueue, incomplete: 1, retrying: 1 });
    assert.doesNotMatch(JSON.stringify(cloudSync.status()), /secret|private network information/);
  }
  assert.deepEqual(requests.map(r => r.path), [batchPath, batchPath, batchPath]);
  db.run("UPDATE lb_site_contributions SET retry_at=0");
  f.respond(() => Response.json({ ok: true, hosts: [hosts[2]] }));
  await cloudSync.flushSiteQueue(store);
  assert.deepEqual(store.contributions.summary(), { ...emptyQueue, incomplete: 1 });
});

test("a stale receipt cannot clear newer changes or cause concurrent uploads", async (t) => {
  const f = fixture(t);
  const { store } = f;
  await cloudSync.pull(store);
  importLocalSites(store, { urls: [entry] });
  await screen(store);
  let resolve!: (r: Response) => void;
  f.respond(() => new Promise<Response>(r => { resolve = r; }));
  const pending = cloudSync.flushSiteQueue(store);
  store.updateSite(host, { entryUrl: "https://" + host + "/new" });
  await cloudSync.flushSiteQueue(store);
  assert.equal(f.requests.length, 1);
  resolve(Response.json({ ok: true, hosts: [host] }));
  await pending;
  assert.equal(store.contributions.get(host)?.phase, "ready");
  f.respond(() => Response.json({ ok: true, hosts: [host] }));
  await cloudSync.flushSiteQueue(store);
  assert.equal(JSON.parse(f.requests[1].body).sites[0].entryUrl, "https://" + host + "/new");
  assert.equal(store.contributions.get(host), undefined);
});

test("turning sharing off cancels pending contributions, including in-flight and unfinished work", async (t) => {
  const f = fixture(t);
  const { store, requests } = f;
  await cloudSync.pull(store);
  importLocalSites(store, { urls: [entry, "unfinished.example.org"] });
  await screen(store);
  let signal: AbortSignal | undefined;
  f.respond((_, s) => new Promise((_resolve, reject) => {
    signal = s;
    s.addEventListener("abort", () => reject(s.reason), { once: true });
  }));
  const pending = cloudSync.flushSiteQueue(store);
  cloudSync.setEnabled(store, false);
  await pending;
  assert.ok(signal?.aborted);
  assert.equal(importLocalSites(store, { urls: ["local.example.org"] }).sharing, false);
  cloudSync.setEnabled(store, true);
  await setImmediate();
  for (const h of ["unfinished.example.org", "local.example.org"]) {
    await screen(store, h);
    assert.ok(store.getSite(h)?.tags.length);
  }
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 1);
  assert.deepEqual(store.contributions.summary(), emptyQueue);
});

test("a failed replay is retried independently and a pull cannot replace unsent local steps", async (t) => {
  const { store, db, requests, failures } = fixture(t);
  await cloudSync.pull(store);
  importLocalSites(store, { urls: [entry] });
  await screen(store);
  const recipePath = "/v1/sites/" + host + "/recipe";
  const steps = [{ op: "click" as const, target: { tag: "button", name: "Submit", nth: 0 }, submit: true }];
  store.saveRecipe(host, { startUrl: entry, steps, sourceJobId: "fixture" });
  store.savePlaybook(host, { aiNotes: "Use the form", author: "ai" });
  failures.set(recipePath, 429);
  await cloudSync.flushSiteQueue(store);
  const item = store.contributions.get(host);
  assert.deepEqual([item?.phase, item?.notes, item?.recipe], ["details", 0, 1]);
  assert.equal(store.contributions.summary().retrying, 1);
  const ts = "2026-01-01T00:00:00Z";
  store.mergeCloudSnapshot({
    serverTime: ts, hasMoreSites: false, nextSiteOffset: null, hasMoreSiteTags: false, nextSiteTagOffset: null,
    sites: [], siteTags: [], playbooks: [], tags: [], dimensions: [], aliases: [], blacklist: [],
    recipes: [{ sourceHost: host, startUrl: entry, steps: [], status: "active", lastUsedAt: null, successCount: 1,
      failureCount: 0, consecutiveFailures: 0, createdAt: ts, updatedAt: ts }],
  });
  assert.deepEqual(store.getRecipe(host)?.steps, steps);
  failures.clear();
  db.run("UPDATE lb_site_contributions SET retry_at=0");
  await cloudSync.flushSiteQueue(store);
  assert.deepEqual(requests.map(r => r.path), [batchPath, "/v1/sites/" + host + "/playbook", recipePath, recipePath]);
  assert.deepEqual(store.contributions.summary(), emptyQueue);
});

test("an environment change never delivers the previous connection's queue to another catalog", async (t) => {
  const { store, requests } = fixture(t);
  await cloudSync.pull(store);
  importLocalSites(store, { urls: [entry, "unfinished.example.org"] });
  await screen(store);
  process.env.SEO_CLOUD_URL = "https://alternate.example.org";
  process.env.SEO_CLOUD_TOKEN = "synthetic-connection";
  cloudSync.bind(store);
  assert.equal(store.contributions.get(host), undefined);
  assert.equal(store.contributions.get("unfinished.example.org")?.share, 0);
  await screen(store, "unfinished.example.org");
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 0);
  assert.ok(store.getSite(host));
  assert.deepEqual(store.contributions.summary(), emptyQueue);
});

test("existing-site edits use scheduled PATCH, missing sites must pass the creation gate", async (t) => {
  const { store, requests, failures } = fixture(t);
  await cloudSync.pull(store);
  const existing = "blog.example.com";
  const path = "/v1/sites/" + existing;
  store.updateSite(existing, { entryUrl: "https://" + existing + "/submit" });
  assert.equal(requests.length, 0);
  failures.set(path, 404);
  await cloudSync.flushSiteQueue(store);
  assert.deepEqual(requests.map(r => r.method), ["PATCH"]);
  assert.equal(store.contributions.get(existing)?.phase, "ready");
  await cloudSync.flushSiteQueue(store);
  assert.equal(store.contributions.get(existing)?.phase, "incomplete");
  assert.equal(requests.length, 1);
  await screen(store, existing);
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.at(-1)?.path, batchPath);
  assert.deepEqual(store.contributions.summary(), emptyQueue);
});

test("only an unsupported batch endpoint permits the validated legacy fallback, one site per tick", async (t) => {
  const { store, failures, requests } = fixture(t);
  await cloudSync.pull(store);
  const second = "second.example.org";
  importLocalSites(store, { urls: [entry, second] });
  await screen(store);
  await screen(store, second);
  failures.set(batchPath, 405);
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests[0].path, batchPath);
  const firstWrites = requests.filter(r => r.path === "/v1/sites");
  assert.equal(firstWrites.length, 1);
  const payload = JSON.parse(firstWrites[0].body);
  assert.equal(payload.url, entry);
  assert.ok(payload.linkType && payload.tags.length);
  assert.deepEqual(store.contributions.summary(), { ...emptyQueue, pending: 1 });
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.filter(r => r.path === batchPath).length, 1);
  assert.equal(requests.filter(r => r.path === "/v1/sites").length, 2);
  assert.deepEqual(store.contributions.summary(), emptyQueue);
});

test("a local project domain cannot be shared even after successful screening", async (t) => {
  const { store, requests } = fixture(t);
  await cloudSync.pull(store);
  store.saveProject(null, { name: "Private fixture", landingPageUrl: "https://project.example.org/" });
  importLocalSites(store, { urls: [entry] });
  await screen(store);
  await cloudSync.flushSiteQueue(store);
  assert.equal(requests.length, 0);
  assert.ok(store.getSite(host)?.linkType);
  assert.equal(store.contributions.get(host)?.phase, "incomplete");
});

test("an exhausted classification budget defers the batch and does not start another provider", (t) => {
  const { store, queued } = fixture(t);
  process.env.GEMINI_API_KEY = "offline-test-placeholder";
  store.setMeta("site_classifier_spend_usd", "1000");
  const classify = t.mock.method(siteIntelligenceQueue, "enqueue", () => 0);
  const result = importLocalSites(store, { urls: [entry] });
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.queued, 0);
  assert.equal(queued.mock.callCount(), 0);
  assert.equal(classify.mock.callCount(), 0);
  store.setMeta("site_classifier_spend_usd", "0");
  siteIntelligenceQueue.resetBudgetPause(store);
  assert.deepEqual(classify.mock.calls[0].arguments[1], [host]);
});
