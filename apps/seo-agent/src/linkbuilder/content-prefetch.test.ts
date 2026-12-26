import test from "node:test";
import assert from "node:assert/strict";
import { ContentPrefetcher } from "./content-prefetch.js";
import { LinkRunner } from "./runner.js";
import { setup } from "./test-helpers.js";

test("ContentPrefetcher prefetches queued replay jobs with 502 retry and skips claimed jobs", async () => {
  const { store } = setup();
  store.addSite("https://dir-prefetch.example/submit");
  store.applySiteReport("dir-prefetch.example", { status: "workable", linkType: "目录站收录", attributes: { auth: "none", captcha: "none" } });
  store.saveRecipe("dir-prefetch.example", {
    startUrl: "https://dir-prefetch.example/submit",
    steps: [
      { op: "type", target: { tag: "textarea", name: "Description", nth: 0 }, slot: "content", contentKey: "c1", format: "plain", example: "Sample" },
      { op: "click", target: { tag: "button", name: "Submit", nth: 0 }, submit: true },
    ],
    sourceJobId: "seed",
  });
  store.createBatch({ name: "prefetch-b", kind: "publish", hosts: ["dir-prefetch.example"], projectIds: ["p1"] });
  const jobId = store.listJobs({ sourceHost: "dir-prefetch.example" }).records[0].id;

  let attempts = 0;
  const prefetcher = new ContentPrefetcher({
    concurrency: 4,
    retryDelayMs: 5,
    model: async () => {
      attempts++;
      if (attempts === 1) throw new Error("DeepSeek 调用失败：502 Volcengine Ark: an empty reply");
      return {
        texts: [{ key: "c1", text: "Zeta helps engineering teams inspect and share browser workflows quickly.", anchorText: "Zeta" }],
      };
    },
  });

  const launched = prefetcher.kick(store);
  assert.equal(launched, 1);
  await prefetcher.drain(5000);

  const stats = prefetcher.stats();
  assert.equal(stats.generated, 1);
  assert.equal(stats.retried, 1);
  assert.equal(attempts, 2);

  const updated = store.getJob(jobId)!;
  const prefetched = (updated.content as { prefetchedTexts?: { entries: Array<{ key: string; text: string }> } })?.prefetchedTexts;
  assert.ok(prefetched?.entries?.length === 1);
  assert.equal(prefetched.entries[0].key, "c1");
  // 已有缓存的任务不会重复进入预生成候选
  assert.equal(store.listPrefetchCandidates(10).length, 0);
});

test("Three-channel routing isolates http / ego_fast / ego_interactive and LinkRunner persists channel config", () => {
  const { store } = setup();
  // 1) L1 HTTP 站
  store.addSite("https://l1.example/post");
  store.applySiteReport("l1.example", { status: "workable", attributes: { auth: "none", captcha: "none" } });
  store.saveHttpTemplate({
    sourceHost: "l1.example",
    kind: "wp_comment",
    pageUrl: "https://l1.example/post",
    endpointUrl: "https://l1.example/wp-comments-post.php",
    fieldMap: { comment: "content", url: "landingUrl" },
  });
  // 2) L2 Ego Fast 站
  store.addSite("https://l2.example/submit");
  store.applySiteReport("l2.example", { status: "workable", attributes: { auth: "none", captcha: "none" } });
  // 3) L3 Ego Interactive (Google 登录) 站
  store.addSite("https://l3.example/new");
  store.applySiteReport("l3.example", { status: "workable", attributes: { auth: "google", captcha: "none" } });

  store.createBatch({ name: "tri-channel", kind: "publish", hosts: ["l1.example", "l2.example", "l3.example"], projectIds: ["p1"], skipHuman: true });

  assert.equal(store.claimNextJob({ channel: "http" })?.sourceHost, "l1.example");
  assert.equal(store.claimNextJob({ channel: "http" }), null);
  assert.equal(store.claimNextJob({ channel: "ego_fast" })?.sourceHost, "l2.example");
  assert.equal(store.claimNextJob({ channel: "ego_interactive" })?.sourceHost, "l3.example");

  // 验证 LinkRunner 默认三通道并发（桌面安全默认 3+2）及自定义配置持久化
  const r1 = new LinkRunner();
  r1.attachStoreForTest(store);
  r1.setEnabled(false);
  const def = r1.status();
  assert.equal(def.channels.http.concurrency, 50);
  assert.equal(def.channels.ego_fast.concurrency, 3);
  assert.equal(def.channels.ego_interactive.concurrency, 2);
  assert.equal(def.concurrency, 5);
  r1.setChannelConfig({ httpConcurrency: 80, egoFastConcurrency: 8, egoInteractiveConcurrency: 4 });
  const r2 = new LinkRunner();
  r2.attachStoreForTest(store);
  const st = r2.status();
  assert.equal(st.channels.http.concurrency, 80);
  assert.equal(st.channels.ego_fast.concurrency, 8);
  assert.equal(st.channels.ego_interactive.concurrency, 4);
  assert.equal(st.concurrency, 12);
});


test("预生成的重试和降级可定位到任务，不输出模型原始错误或秘密", async t => {
  const { ModelServiceError, ModelUnavailableError } = await import("./model.js");
  const logs: string[] = [];
  t.mock.method(console, "warn", (...values: unknown[]) => { logs.push(values.join(" ")); });
  for (const auth of [false, true]) {
    const { store, db } = setup();
    const host = "prefetch.example";
    store.addSite("https://" + host);
    store.applySiteReport(host, { status: "workable", linkType: "目录站收录" });
    store.saveRecipe(host, {
      startUrl: "https://" + host,
      steps: [{ op: "type", target: { tag: "textarea", name: "Text", nth: 0 }, slot: "content", contentKey: "c1", format: "plain" }],
      sourceJobId: "seed",
    });
    const { jobIds: [id] } = store.createBatch({ name: "fixture", kind: "publish", hosts: [host], projectIds: ["p1"] });
    const prefetch = new ContentPrefetcher({ retryDelayMs: 1, model: async () => {
      const secret = "DO_NOT_LOG fixture@example.test";
      throw auth ? new ModelUnavailableError("auth", secret) : new ModelServiceError(secret, 502, secret);
    } });
    assert.equal(prefetch.kick(store), 1);
    await prefetch.drain();
    const stats = prefetch.stats();
    assert.equal(stats.retried, auth ? 0 : 2);
    assert.equal(stats.failed, auth ? 0 : 1);
    assert.equal(stats.lastIssue?.attempt, auth ? 1 : 3);
    assert.equal(stats.lastIssue?.outcome, auth ? "paused" : "fallback");
    assert.equal(stats.lastIssue?.jobId, id);
    assert.match(stats.lastIssue!.reason, auth ? /认证失败/ : /502/);
    assert.ok(logs.some(item => item.includes(id)));
    assert.doesNotMatch(JSON.stringify([stats, logs, store.listEvents(id)]), /DO_NOT_LOG|fixture@/);
    assert.equal(store.getJob(id)?.status, "queued");
    db.close();
  }
});
