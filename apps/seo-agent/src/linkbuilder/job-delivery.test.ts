import test from "node:test";
import assert from "node:assert/strict";
import { submittedSweepTargets, verifyJob } from "./agent.js";
import { maxJobAttempts } from "./store.js";
import { setup } from "./test-helpers.js";

test("待处理与批次完成共用自动尝试上限，支持修改默认上限", () => {
  const previous = process.env.PUBLISH_MAX_ATTEMPTS;
  try {
    for (const attempts of [2, 4]) {
      if (attempts === 2) delete process.env.PUBLISH_MAX_ATTEMPTS;
      else process.env.PUBLISH_MAX_ATTEMPTS = String(attempts);
      assert.equal(maxJobAttempts(), attempts);
      const { db, store } = setup();
      const { batch } = store.createBatch({ name: "重试", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
      const job = store.claimNextJob()!;
      for (const n of [attempts - 1, attempts]) {
        db.run("UPDATE lb_jobs SET attempts = ? WHERE id = ?", [n, job.id]);
        store.updateJob(job.id, { status: "failed", reason: "测试失败" });
        const count = n === attempts ? 1 : 0;
        assert.equal(store.attentionSummary(["p1"]).failed, count);
        assert.equal(store.listJobs({ attention: true, attentionBucket: "failed" }).total, count);
        assert.equal(store.getBatch(batch.id)!.status, count ? "completed" : "running");
      }
      db.close();
    }
  } finally {
    if (previous === undefined) delete process.env.PUBLISH_MAX_ATTEMPTS;
    else process.env.PUBLISH_MAX_ATTEMPTS = previous;
  }
});

test("补检严格按项目、站点、类型、链接属性与复查计划筛选，草稿不混入待审", () => {
  const { store, db } = setup();
  store.createBatch({ name: "本批", includeBlocked: true, kind: "publish", hosts: ["blog.example.com", "news.example.org"], projectIds: ["p1", "p2"] });
  db.run("UPDATE lb_jobs SET status='submitted', link_rel='ugc'");
  db.run("UPDATE lb_sites SET link_type='评论' WHERE source_host='blog.example.com'");
  db.run("UPDATE lb_jobs SET next_check_at='2026-11-10T12:00:00Z' WHERE project_id='p1' AND source_host='blog.example.com'");
  const scope = { projectIds: ["p1"], linkTypes: ["评论"], linkRels: ["ugc"], search: "blog.", directoryOnly: false };
  const hits = submittedSweepTargets(store, { ...scope, trackMode: "rechecking" });
  assert.deepEqual(hits.map(j => [j.sourceHost, j.projectId]), [["blog.example.com", "p1"]]);
  for (const extra of [{ projectIds: ["p2"] }, { linkTypes: ["论坛"] }, { linkRels: ["sponsored"] }, { search: "news" }]) {
    assert.equal(submittedSweepTargets(store, { ...scope, ...extra, trackMode: "rechecking" }).length, 0);
  }
  assert.equal(submittedSweepTargets(store, { ...scope, trackMode: "stale" }).length, 0);
  assert.equal(submittedSweepTargets(store, { directoryOnly: false }).length, 4);
  db.run("UPDATE lb_jobs SET kind='article', content_json=json_object('publishMode','draft') WHERE project_id='p2'");
  db.run("UPDATE lb_jobs SET status='uncertain' WHERE source_host='news.example.org'");
  assert.equal(store.listJobs({ trackMode: "stale" }).total, 1);
  assert.equal(store.getPendingTrackSummary().staleTotal, 1);
  assert.equal(submittedSweepTargets(store, { directoryOnly: false }).length, 1);
  db.run("INSERT INTO backlink_domain_blacklist (domain) VALUES ('example.com')");
  assert.equal(submittedSweepTargets(store, { directoryOnly: false }).length, 0);
  db.close();
});

test("导出跨越历史上限，以开始时的筛选和顺序为准，显式截断仍返回真实总数", () => {
  const { store, db } = setup();
  db.run(`WITH RECURSIVE sequence(n) AS (
    SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n < 5001
  ) INSERT INTO lb_jobs (id,batch_id,kind,project_id,source_host,entry_url,status,created_at,updated_at)
    SELECT 'job-' || n, 'b', 'publish', 'p1', n || '.example.org', 'https://' || n || '.example.org', 'live', '2026-11-11', '2026-11-11' FROM sequence`);
  const scope = { batchId: "b", statuses: ["live"], projectIds: ["p1"] };
  const limited = store.prepareJobExport(scope, 7);
  assert.equal(limited.total, 5001);
  assert.equal(Array.from(limited.pages).flat().length, 7);
  const result = store.prepareJobExport(scope);
  const ids = new Set<string>();
  for (const page of result.pages) {
    assert.ok(page.length <= 200);
    if (!ids.size) db.run("UPDATE lb_jobs SET status='failed' WHERE id='job-5000'");
    for (const job of page) ids.add(job.id);
  }
  assert.equal(result.total, 5001);
  assert.equal(ids.size, result.total);
  assert.ok(ids.has("job-5000"));
  assert.equal(store.listJobs(scope).total, 5000);
  db.close();
});

test("补检期间人工确认或同任务新一轮提交，迟到的核验结果不能覆盖", async () => {
  for (const next of ["live", "cancelled", "submitted"]) {
    const { store, db } = setup();
    store.createBatch({ name: "竞态", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
    const job = store.claimNextJob()!;
    store.markSubmissionIntent(job.id);
    const old = store.updateJob(job.id, { status: "submitted" });
    await verifyJob(store, old, undefined, async (url) => {
      if (next === "live") {
        store.markLive(job.id, "https://blog.example.com/manual");
      } else {
        store.markNotPosted(job.id);
        if (next === "submitted") {
          store.retryJob(job.id);
          assert.equal(store.claimNextJob()?.id, job.id);
          store.markSubmissionIntent(job.id);
          store.updateJob(job.id, { status: "submitted", resultUrl: "https://blog.example.com/new" });
        }
      }
      return { found: next !== "live", checkedUrl: url, href: "https://zeta.example" };
    }, null, { boostJudgeModel: null, discoverListings: async () => [] });
    const fresh = store.getJob(job.id)!;
    assert.equal(fresh.status, next);
    if (next === "live") assert.equal(fresh.resultUrl, "https://blog.example.com/manual");
    if (next === "submitted") assert.equal(fresh.resultUrl, "https://blog.example.com/new");
    db.close();
  }
});

test("验证队列以真实待处理范围为准，剔除黑名单、已处理和自动复查，先列等待最久的现场", () => {
  const { store, db } = setup();
  const hosts = ["one", "two", "lost", "blocked", "ignored", "scheduled", "blacklisted", "other"].map(v => v + ".test");
  hosts.forEach(host => store.addSite("https://" + host));
  store.createBatch({ name: "验证队列", kind: "publish", hosts, projectIds: ["p1"] });
  const id = (host: string) => store.listJobs({ sourceHost: host + ".test" }).records[0].id;
  for (const [host, since] of [["one", "2026-11-01"], ["two", "2026-11-02"], ["blacklisted", "2026-10-01"]]) {
    store.updateJob(id(host), { status: "needs_human", content: { human: { kind: "captcha", instruction: "输入验证", since } } });
  }
  store.updateJob(id("lost"), { status: "needs_human" });
  store.updateJob(id("blocked"), { status: "blocked", blockCode: "captcha_unsolvable" });
  store.updateJob(id("ignored"), { status: "blocked", blockCode: "captcha_unsolvable", content: { blockedReviewed: true } });
  store.updateJob(id("scheduled"), { status: "uncertain", blockCode: "captcha_unsolvable", nextCheckAt: new Date().toISOString() });
  store.updateJob(id("other"), { status: "blocked", blockCode: "other" });
  db.run("INSERT INTO backlink_domain_blacklist (domain) VALUES ('blacklisted.test')");
  assert.equal(store.attentionSummary().verification, 4);
  assert.equal(store.attentionSummary(["p2"]).verification, 0);
  assert.equal(store.attentionSummary().activeHuman, 2);
  const page = store.listJobs({ attention: true, attentionBucket: "verification", pageSize: 2, sort: "recent" });
  assert.equal(page.total, 4);
  assert.deepEqual(page.records.map(job => job.sourceHost), ["one.test", "two.test"]);
  assert.deepEqual(store.listJobs({ attentionBucket: "active_human" }).records.map(job => job.id), page.records.map(job => job.id));
  assert.equal(store.listJobs({ attentionBucket: "verification", search: "blocked" }).total, 1);
  db.close();
});
