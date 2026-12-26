import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { handleTagRoute } from "./tag-routes.js";
import { TagBackfill, tagSites, TAGGING_SYSTEM } from "./tagging.js";
import { tagKey, tagSimilarity } from "./tags.js";
import { setup } from "./test-helpers.js";

type Proposals = Record<string, Array<{ dimension: string; name: string; confidence?: number }>>;
/** A model stand-in that answers from a table and records every prompt it was sent. */
function fakeModel(answers: Proposals) {
  const calls: Array<{ system: string; user: { vocabulary: Record<string, string[]>; sites: Array<{ host: string }> } }> = [];
  const model = async (system: string, user: string, options?: { onUsage?: (u: { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number }) => void }) => {
    const parsed = JSON.parse(user);
    calls.push({ system, user: parsed });
    options?.onUsage?.({ cacheHitTokens: 100, cacheMissTokens: 50, outputTokens: 20 });
    return { sites: parsed.sites.map((site: { host: string }) => ({ host: site.host, tags: answers[site.host] ?? [] })) };
  };
  return { model, calls };
}
const names = (store: ReturnType<typeof setup>["store"], host: string) => store.tags.siteTags(host).map((tag) => `${tag.dimension}:${tag.name}`).sort();

test("tag keys ignore case, width, spacing, punctuation, plurals and generic Chinese suffixes", () => {
  assert.equal(tagKey("AI Tools"), tagKey("ai-tool"));
  assert.equal(tagKey("ＡＩ  tools"), tagKey("AI_Tool"));
  assert.equal(tagKey("Q&A"), tagKey("q and a"));
  assert.equal(tagKey("论坛"), tagKey("论坛站"));
  assert.equal(tagKey("目录网站"), tagKey("目录"));
  assert.notEqual(tagKey("博客评论"), tagKey("博客"));
  assert.ok(tagSimilarity("AI 工具目录", "AI 工具目录站") > 0.9);
  assert.ok(tagSimilarity("开发者", "开发者工具") < 0.82, "different concepts stay apart");
  assert.equal(tagSimilarity("", "x"), 0);
});

test("migration seeds dimensions and a starting vocabulary once, and is idempotent", () => {
  const { store } = setup();
  const before = store.tags.listTags();
  assert.deepEqual(store.tags.listDimensions().map((d) => d.key), ["site_type", "topic", "language", "region", "audience"]);
  assert.ok(before.length > 20 && before.every((tag) => tag.source === "manual"));
  store.tags.init();
  store.init();
  assert.equal(store.tags.listTags().length, before.length, "seed is not written twice");
  store.tags.deleteTag(before[0].id);
  store.tags.init();
  assert.equal(store.tags.listTags().length, before.length - 1, "a deleted seed tag does not come back");
});

test("an AI proposal reuses the existing tag for synonyms, other casing and near-duplicates instead of creating one", () => {
  const { store } = setup();
  const before = store.tags.listTags().length;
  const applied = store.tags.applyAiTags("blog.example.com", [
    { dimension: "site_type", name: "Forum", confidence: 0.9 }, // alias of 论坛
    { dimension: "topic", name: "ai", confidence: 0.9 }, // exact key of AI
    { dimension: "topic", name: "Marketing", confidence: 0.8 }, // alias
  ], "h1");
  assert.equal(applied.created, 0);
  assert.equal(store.tags.listTags().length, before);
  assert.deepEqual(names(store, "blog.example.com"), ["site_type:论坛", "topic:AI", "topic:营销"]);
  assert.deepEqual(applied.tags.map((t) => t.matchedBy).sort(), ["alias", "alias", "exact"]);
  // near duplicate of a name that was created by the AI
  store.tags.applyAiTags("dir.example.net", [{ dimension: "topic", name: "Pet Supplies", confidence: 0.9 }], "h2");
  const again = store.tags.applyAiTags("news.example.org", [{ dimension: "topic", name: "pet supply", confidence: 0.9 }], "h3");
  assert.equal(again.created, 0, "singular/plural variant maps to the existing tag");
  assert.equal(store.tags.listTags({ dimension: "topic" }).filter((tag) => tagKey(tag.name) === tagKey("pet supply")).length, 1);
});

test("a new tag is created only when nothing fits, with its dimension, source and confidence", () => {
  const { store } = setup();
  const applied = store.tags.applyAiTags("blog.example.com", [{ dimension: "topic", name: "宠物", confidence: 0.85 }], "h");
  assert.equal(applied.created, 1);
  const tag = store.tags.listTags({ dimension: "topic" }).find((t) => t.name === "宠物")!;
  assert.deepEqual([tag.dimension, tag.source, tag.confidence], ["topic", "ai", 0.85]);
  assert.equal(tag.siteCount, 1);
});

test("AI proposals are bounded: unknown dimension, low confidence, per-dimension caps and junk names are dropped", () => {
  const { store } = setup();
  const applied = store.tags.applyAiTags("blog.example.com", [
    { dimension: "mood", name: "开心", confidence: 0.9 },
    { dimension: "topic", name: "全新主题甲", confidence: 0.5 }, // below the creation bar
    { dimension: "topic", name: "   ", confidence: 0.9 },
    { dimension: "language", name: "英语", confidence: 0.9 },
    { dimension: "language", name: "中文", confidence: 0.8 }, // language allows one
    { dimension: "topic", name: "AI", confidence: 0.3 }, // below even the reuse bar
  ], "h");
  assert.deepEqual(names(store, "blog.example.com"), ["language:英语"]);
  assert.equal(applied.dropped, 5);
  assert.equal(store.tags.listTags().some((tag) => tag.name === "全新主题甲"), false);
});

test("re-tagging replaces AI tags but never touches manual tags or tags a human removed", () => {
  const { store } = setup();
  const host = "blog.example.com";
  store.tags.applyAiTags(host, [{ dimension: "site_type", name: "论坛", confidence: 0.9 }, { dimension: "topic", name: "AI", confidence: 0.9 }], "h1");
  const forum = store.tags.listTags().find((t) => t.name === "论坛")!;
  const ai = store.tags.listTags().find((t) => t.name === "AI")!;
  store.tags.removeSiteTag(host, ai.id);
  store.tags.addSiteTag(host, { dimension: "region", name: "美国" });
  store.tags.applyAiTags(host, [{ dimension: "site_type", name: "问答", confidence: 0.9 }, { dimension: "topic", name: "AI", confidence: 0.99 }], "h2");
  assert.deepEqual(names(store, host), ["region:美国", "site_type:问答"], "forum retired, removed AI tag stays removed, manual kept");
  assert.equal(store.tags.getTag(forum.id)?.siteCount, 0);
  assert.equal(store.getSite(host)!.tags.length, 2);
});

test("manual site tags attach existing tags by synonym and create new ones as manual", () => {
  const { store } = setup();
  store.tags.addSiteTag("blog.example.com", { dimension: "site_type", name: "forums" });
  store.tags.addSiteTag("blog.example.com", { dimension: "topic", name: "园艺" });
  assert.deepEqual(names(store, "blog.example.com"), ["site_type:论坛", "topic:园艺"]);
  assert.equal(store.tags.listTags({ dimension: "topic" }).find((t) => t.name === "园艺")!.source, "manual");
  assert.throws(() => store.tags.addSiteTag("nope.example.com", { dimension: "topic", name: "x" }), /站点不存在/);
  assert.throws(() => store.tags.addSiteTag("blog.example.com", { dimension: "weather", name: "x" }), /维度/);
});

test("create rejects duplicates and synonyms; rename keeps the old name as a synonym", () => {
  const { store } = setup();
  assert.throws(() => store.tags.createTag("site_type", "Forum"), /已存在/);
  const created = store.tags.createTag("topic", "金融科技");
  assert.equal(created.source, "manual");
  const forum = store.tags.listTags().find((t) => t.name === "论坛")!;
  assert.throws(() => store.tags.renameTag(forum.id, "问答"), /重复/);
  const renamed = store.tags.renameTag(forum.id, "社区论坛站点");
  assert.equal(renamed.name, "社区论坛站点");
  assert.ok(renamed.aliases.includes("论坛"));
  // the AI saying the old name lands on the renamed tag
  store.tags.applyAiTags("blog.example.com", [{ dimension: "site_type", name: "论坛", confidence: 0.9 }], "h");
  assert.deepEqual(names(store, "blog.example.com"), ["site_type:社区论坛站点"]);
  assert.equal(store.tags.listTags({ dimension: "site_type" }).filter((t) => t.name === "论坛").length, 0);
});

test("merge moves sites without duplicates, keeps the stronger relation, and registers the old name as a synonym", () => {
  const { store } = setup();
  const a = store.tags.createTag("topic", "加密货币");
  const b = store.tags.createTag("topic", "区块链");
  store.tags.addSiteTag("blog.example.com", { tagId: a.id });
  store.tags.addSiteTag("dir.example.net", { tagId: a.id });
  store.tags.addSiteTag("dir.example.net", { tagId: b.id });
  store.tags.applyAiTags("news.example.org", [{ dimension: "topic", name: "加密货币", confidence: 0.9 }], "h");
  const merged = store.tags.mergeTags(a.id, b.id);
  assert.equal(store.tags.getTag(a.id), null);
  assert.equal(merged.siteCount, 3);
  assert.ok(merged.aliases.includes("加密货币"));
  assert.deepEqual(names(store, "dir.example.net"), ["topic:区块链"]);
  assert.equal(store.tags.siteTags("news.example.org")[0].source, "ai");
  // synonyms of the merged-away tag resolve to the target afterwards
  assert.equal(store.tags.findTag("topic", "加密货币")?.tag.id, b.id);
  assert.throws(() => store.tags.mergeTags(b.id, b.id), /自己/);
  const other = store.tags.listTags({ dimension: "language" })[0];
  assert.throws(() => store.tags.mergeTags(b.id, other.id), /同一维度/);
});

test("deleting a tag removes it from every site, and the dictionary no longer offers it", () => {
  const { store } = setup();
  store.tags.applyAiTags("blog.example.com", [{ dimension: "topic", name: "AI", confidence: 0.9 }], "h");
  const ai = store.tags.listTags().find((t) => t.name === "AI")!;
  store.tags.deleteTag(ai.id);
  assert.deepEqual(store.getSite("blog.example.com")!.tags, []);
  assert.ok(!store.tags.vocabulary().topic.includes("AI"));
  assert.throws(() => store.tags.deleteTag(ai.id), /不存在/);
});

test("site list filters by tag: same dimension is OR, different dimensions are AND, plus tagged/untagged and sorting", () => {
  const { store } = setup();
  const id = (name: string) => store.tags.listTags().find((t) => t.name === name)!.id;
  store.tags.applyAiTags("blog.example.com", [{ dimension: "site_type", name: "博客评论", confidence: 0.9 }, { dimension: "topic", name: "AI", confidence: 0.9 }], "a");
  store.tags.applyAiTags("dir.example.net", [{ dimension: "site_type", name: "论坛", confidence: 0.9 }, { dimension: "topic", name: "AI", confidence: 0.9 }], "b");
  store.tags.applyAiTags("news.example.org", [{ dimension: "site_type", name: "论坛", confidence: 0.9 }, { dimension: "topic", name: "营销", confidence: 0.9 }], "c");
  const hosts = (filter: Parameters<typeof store.listSites>[0]) => store.listSites({ pageSize: 50, sort: "host", order: "asc", ...filter }).records.map((s) => s.sourceHost);
  assert.deepEqual(hosts({ tags: [id("论坛")] }), ["dir.example.net", "news.example.org"]);
  assert.deepEqual(hosts({ tags: [id("论坛"), id("博客评论")] }), ["blog.example.com", "dir.example.net", "news.example.org"], "OR inside a dimension");
  assert.deepEqual(hosts({ tags: [id("论坛"), id("AI")] }), ["dir.example.net"], "AND across dimensions");
  assert.deepEqual(hosts({ tags: [999999] }), [], "unknown tag matches nothing");
  assert.deepEqual(store.listSiteHosts({ tags: [id("AI")] }).sort(), ["blog.example.com", "dir.example.net"], "batch operations use the same filter");
  assert.deepEqual(hosts({ tagged: "no" }), [], "blacklisted spam.bad.net is excluded");
  assert.equal(store.listSites({ tagged: "yes" }).total, 3);
  assert.deepEqual(hosts({ sort: "host", order: "desc" }), ["news.example.org", "dir.example.net", "blog.example.com"]);
  assert.equal(store.listSites({ tags: [id("论坛")], pageSize: 1 }).total, 2, "total comes from the whole filter, not the page");
  assert.deepEqual(store.getSite("dir.example.net")!.tags.map((t) => t.name).sort(), ["AI", "论坛"]);
  assert.equal(store.tags.getTag(id("论坛"))!.siteCount, 2);
  const stats = store.getStats().tagging;
  assert.deepEqual([stats.siteTotal, stats.tagged, stats.untagged], [3, 3, 0]);
});

test("the library list shows every project's publish status and the latest failure reason", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "blocked", blockCode: "paid", reason: "收费 $50" });
  const site = store.getSite("blog.example.com")!;
  assert.deepEqual(site.projectJobs.map((p) => [p.name, p.status, p.blockCode]), [["Zeta", "blocked", "paid"]]);
  assert.equal(site.lastFailure?.reason, "收费 $50");
  assert.equal(store.getSite("dir.example.net")!.lastFailure, null);
});

test("tagging prompts are small, send the shared vocabulary, and skip sites whose input did not change", async () => {
  const { store } = setup();
  const { model, calls } = fakeModel({
    "blog.example.com": [{ dimension: "site_type", name: "博客评论", confidence: 0.9 }],
    "dir.example.net": [{ dimension: "topic", name: "宠物", confidence: 0.9 }],
  });
  const first = await tagSites(store, ["blog.example.com", "dir.example.net"], { model });
  assert.equal(first.tagged, 2);
  assert.equal(calls.length, 1, "one call for the whole batch");
  assert.ok(calls[0].system === TAGGING_SYSTEM && JSON.stringify(calls[0].user).length < 4000);
  assert.ok(calls[0].user.vocabulary.site_type.includes("论坛"), "existing tags are offered for reuse");
  const second = await tagSites(store, ["blog.example.com", "dir.example.net"], { model });
  assert.deepEqual([second.tagged, second.skipped, calls.length], [0, 2, 1], "unchanged sites cost no model call");
  // a changed playbook is a changed input
  store.savePlaybook("blog.example.com", { aiNotes: "评论区在文章底部", author: "ai" });
  const third = await tagSites(store, ["blog.example.com", "dir.example.net"], { model });
  assert.deepEqual([third.tagged, third.skipped, calls.length], [1, 1, 2]);
  assert.deepEqual(calls[1].user.sites.map((s) => s.host), ["blog.example.com"]);
  const forced = await tagSites(store, ["dir.example.net"], { model, force: true });
  assert.equal(forced.tagged, 1);
});

test("a site the model skipped is reported as failed and stays pending", async () => {
  const { store } = setup();
  const model = async () => ({ sites: [{ host: "blog.example.com", tags: [{ dimension: "topic", name: "AI", confidence: 0.9 }] }] });
  const result = await tagSites(store, ["blog.example.com", "dir.example.net"], { model });
  assert.deepEqual(result.failed, ["dir.example.net"]);
  assert.deepEqual(store.tags.pendingHosts({ hosts: ["blog.example.com", "dir.example.net"] }), ["dir.example.net"]);
});

test("backfill works in batches, reports progress, honours the limit, skips tagged sites and stops on repeated errors", async () => {
  const { store } = setup();
  const { model, calls } = fakeModel({});
  const backfill = new TagBackfill(store, model);
  const estimate = backfill.estimate({ batchSize: 2 });
  assert.deepEqual([estimate.pending, estimate.batches], [3, 2], "blacklisted sites are not counted");
  backfill.start({ batchSize: 2 });
  await backfill.idle();
  const done = backfill.status();
  assert.deepEqual([done.total, done.processed, done.tagged, done.failed, calls.length], [3, 3, 3, 0, 2]);
  assert.ok(done.tokens > 0);
  assert.equal(store.tags.pendingHosts().length, 0);
  backfill.start();
  await backfill.idle();
  assert.deepEqual([backfill.status().total, calls.length], [0, 2], "nothing pending, nothing sent");

  const fresh = setup().store;
  const failing = new TagBackfill(fresh, async () => { throw new Error("DeepSeek 调用失败：401"); });
  failing.start({ batchSize: 1 });
  await failing.idle();
  assert.equal(failing.status().processed, 3);
  assert.match(failing.status().error!, /401/);
  const limited = new TagBackfill(setup().store, fakeModel({}).model);
  limited.start({ limit: 1 });
  await limited.idle();
  assert.equal(limited.status().tagged, 1);
  assert.throws(() => { limited.start({ limit: 1, force: true }); limited.start(); }, /进行中/);
  await limited.idle();
});

test("tag HTTP API: list, create, rename, merge, delete, attach/detach and backfill status", async () => {
  const { store } = setup();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const reply = (status: number, body: unknown) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
    try {
      const handled = await handleTagRoute(store, {
        method: request.method!, url, path: url.pathname.slice("/api/publish/".length).split("/").map(decodeURIComponent),
        body: async () => JSON.parse(Buffer.concat(chunks).toString() || "{}"), reply,
      });
      if (!handled) reply(404, { error: "接口不存在" });
    } catch (error) { reply(400, { error: error instanceof Error ? error.message : String(error) }); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/publish`;
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${base}/${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    const list = await call("tags");
    assert.equal(list.status, 200);
    assert.equal(list.body.dimensions.length, 5);
    assert.ok(list.body.tags.length > 20 && list.body.stats.siteTotal === 3);

    const created = await call("tags", "POST", { dimension: "topic", name: "旅行" });
    assert.equal(created.status, 201);
    assert.equal((await call("tags", "POST", { dimension: "topic", name: "旅行" })).status, 400, "duplicate rejected");
    assert.equal((await call("tags", "POST", { dimension: "bad", name: "x" })).status, 400);

    const attached = await call("sites/blog.example.com/tags", "POST", { tagId: created.body.id });
    assert.deepEqual(attached.body.map((t: { name: string }) => t.name), ["旅行"]);
    const byName = await call("sites/blog.example.com/tags", "POST", { dimension: "site_type", name: "Forum" });
    assert.deepEqual(byName.body.map((t: { name: string }) => t.name).sort(), ["旅行", "论坛"]);

    const renamed = await call(`tags/${created.body.id}`, "PATCH", { name: "旅游" });
    assert.equal(renamed.body.name, "旅游");
    assert.equal((await call(`tags/${created.body.id}`, "PATCH", { name: "AI" })).status, 400, "rename into a duplicate is refused");

    const target = await call("tags", "POST", { dimension: "topic", name: "出行" });
    const merged = await call(`tags/${created.body.id}/merge`, "POST", { intoId: target.body.id });
    assert.equal(merged.body.siteCount, 1);
    assert.deepEqual((await call("sites/blog.example.com")).status, 404, "unrelated routes are left to the caller");

    const filtered = await call(`tags?dimension=topic`);
    assert.ok(filtered.body.tags.every((t: { dimension: string }) => t.dimension === "topic"));

    const detached = await call(`sites/blog.example.com/tags/${target.body.id}`, "DELETE");
    assert.deepEqual(detached.body.map((t: { name: string }) => t.name), ["论坛"]);
    assert.equal((await call(`tags/${target.body.id}`, "DELETE")).body.deleted, true);
    assert.equal((await call("tags/abc", "DELETE")).status, 400);

    const status = await call("tags/backfill");
    assert.equal(status.body.status.running, false);
    assert.equal(status.body.estimate.pending, 3);
    assert.equal((await call("tags/backfill/stop", "POST", {})).status, 200);
  } finally { server.close(); }
});
