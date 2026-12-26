import assert from "node:assert/strict";
import test from "node:test";
import { drainBoostJudgments, verifyJob } from "./agent.js";
import { findPublicDetailLink } from "./listing-discovery.js";
import { setup } from "./test-helpers.js";
import type { Discoverability, PublicationReview } from "./types.js";
import { verifiedPages, type LinkCheck } from "./verify.js";

const origin = "https://directory.example.org";
const plan = origin + "/abc/plan";
const link = origin + "/abc/zeta";
function createJob(resultUrl = plan) {
  const { store, db } = setup();
  store.addSite(origin + "/submit");
  store.updateSite("directory.example.org", { linkType: "目录站收录" });
  store.createBatch({ name: "测试", kind: "publish", hosts: ["directory.example.org"], projectIds: ["p1"] });
  const id = store.claimNextJob()!.id;
  store.markSubmissionIntent(id);
  const job = store.updateJob(id, { status: "submitted", resultUrl, content: { checks: 0 } });
  return { store, db, job };
}

const hit = (url: string): LinkCheck => ({
  checkedUrl: url, found: true, href: "https://zeta.example", pageTitle: "Zeta", pageExcerpt: "Zeta details",
});

function preview() {
  const check = { ...hit(plan), pageTitle: "Select Plan - Zeta", textFound: true };
  verifiedPages.set(check, {
    html: '<a href="https://zeta.example">Zeta</a><a href="/abc/zeta">Details</a>',
    xRobotsTag: null,
  });
  return check;
}

const result = (status: Discoverability["status"], pageUrl = link): Discoverability => ({
  status, pageUrl, reason: status, checkedAt: new Date().toISOString(), robots: "allowed",
  noindex: status === "blocked", canonical: pageUrl, sitemap: "not_found", internal: "not_found",
});
const judge = async () => ({ capture: true, pageRole: "专属详情页", reason: "项目介绍" });

test("套餐预览即使命中 dofollow 也要继续查详情和目录；失败后保留意图与下一轮复查", async () => {
  const { store, job } = createJob();
  const calls: string[] = [];
  let discovery = 0;
  let judgments = 0;
  await verifyJob(store, job, undefined, async (url) => {
    calls.push(url);
    if (url === plan) return preview();
    if (url.endsWith("/preview")) return { ...hit(url), pageTitle: "Listing Preview" };
    return { found: false, checkedUrl: url, httpStatus: 404 };
  }, null, {
    discoverListings: async () => {
      discovery++;
      return [{ source: "site_search", url: origin + "/preview", note: "预览", score: 90 }];
    },
    boostJudgeModel: async () => { judgments++; return judge(); },
  });
  await drainBoostJudgments();
  const pending = store.getJob(job.id)!;
  assert.equal(discovery, 1);
  assert.ok(calls.includes(link));
  assert.equal(pending.status, "submitted");
  assert.equal(pending.linkRel, null);
  assert.equal(pending.submissionIntentAt, job.submissionIntentAt);
  assert.ok(pending.nextCheckAt);
  assert.equal((pending.content?.publicationReview as PublicationReview).detailUrl, link);
  assert.equal(pending.content?.checks, 1);
  assert.equal(judgments, 0);

  // 旧套餐页下线后仍复用提取到的详情地址。
  await verifyJob(store, pending, undefined, async url => url === link ? hit(link) : { found: false, checkedUrl: url },
    null, { discoverListings: async () => { throw new Error("已命中详情，无需继续"); }, boostJudgeModel: null });
  const live = store.getJob(job.id)!;
  assert.equal(live.status, "live");
  assert.equal(live.resultUrl, link);
  assert.equal(live.content?.publicationReview, undefined);
  assert.equal(live.content?.discoveredVia, "result_link");
});

test("只读复核不会把网络超时当作下线；历史套餐页的公开标题可以纠正误判", async () => {
  const { store, job } = createJob();
  const miss = async (url: string) => ({ checkedUrl: url, found: false, error: "timeout" });
  const options = { httpOnly: true, discoverListings: async () => [], boostJudgeModel: null };
  const live = store.updateJob(job.id, { status: "live", linkRel: "dofollow" });
  await verifyJob(store, live, undefined, miss, null, options);
  assert.equal(store.getJob(job.id)?.status, "live");
  const stale = store.updateJob(job.id, { content: { verification: preview() } });
  await verifyJob(store, stale, undefined, miss, null, options);
  assert.equal(store.getJob(job.id)?.status, "submitted");
  assert.match(store.getJob(job.id)?.reason ?? "", /套餐/);
  assert.equal(store.getJob(job.id)?.linkRel, null);
});

test("只采集同源公开详情链接，跳过付款、编辑、令牌和站外链接", () => {
  const html = ['/checkout', '/edit/zeta', '/tool/zeta?token=abc', 'https://elsewhere.example/zeta', '//127.0.0.1/view/zeta']
    .map(url => '<a href="' + url + '">Details</a>').join("");
  assert.equal(findPublicDetailLink(html, plan, "https://zeta.example"), undefined);
  assert.equal(findPublicDetailLink(html + '<a href="/abc/zeta#top">Zeta</a>', plan, "https://zeta.example"), link);
});

test("可发现性与发布状态独立；仅通过专属页判定的疑似孤岛自动入池", async () => {
  for (const status of ["suspected_orphan", "weak", "blocked", "unknown", "discoverable"] as const) {
    for (const capture of [true, false]) {
      const { store, job } = createJob(link);
      await verifyJob(store, job, undefined, async () => hit(link), null, {
        assess: async () => result(status),
        boostJudgeModel: async () => ({ ...await judge(), capture }),
      });
      await drainBoostJudgments();
      const current = store.getJob(job.id)!;
      assert.equal(current.status, "live");
      assert.equal(current.content?.discoveryPendingAt, undefined);
      assert.equal((current.content?.discoverability as Discoverability).status, status);
      assert.equal(Boolean(current.content?.discoveryRetry), status === "unknown");
      assert.equal(store.hasBoostLink("p1", link), capture && status === "suspected_orphan");
    }
  }
});

test("待确认的探测有延迟复查；证据齐全后复用语义审核，已被人工删除的链接不自动重建", async () => {
  const { store, job } = createJob(link);
  let calls = 0;
  async function recheck(status: Discoverability["status"]) {
    await verifyJob(store, store.getJob(job.id)!, undefined, async () => hit(link), null, {
      assess: async () => result(status),
      boostJudgeModel: async () => { calls++; return judge(); },
    });
    await drainBoostJudgments();
  }
  await recheck("unknown");
  assert.equal(store.dueDiscoveryAudits().length, 0);
  const pending = store.getJob(job.id)!;
  store.updateJob(job.id, { content: { ...pending.content, discoveryRetry: { count: 1, at: new Date(0).toISOString() } } });
  assert.equal(store.dueDiscoveryAudits()[0]?.id, job.id);
  await recheck("suspected_orphan");
  assert.equal(store.dueDiscoveryAudits().length, 0);
  assert.equal(store.pickBoostLinks("p1").length, 1);
  await recheck("blocked");
  assert.equal(store.pickBoostLinks("p1").length, 0);
  const [item] = store.listBoostLinks("p1").records;
  store.deleteBoostLink("p1", item.id);
  await recheck("suspected_orphan");
  assert.equal(store.hasBoostLink("p1", link), false);
  assert.equal(calls, 1);
});

test("检测中人工修改了结果页时，迟到的判定不能覆盖新链接", async () => {
  const { store, job } = createJob(link);
  await verifyJob(store, job, undefined, async () => hit(link), null, {
    assess: async () => {
      store.updateJob(job.id, { status: "submitted" });
      store.markLive(job.id, origin + "/manual");
      return result("suspected_orphan");
    },
    boostJudgeModel: judge,
  });
  await drainBoostJudgments();
  const changed = store.getJob(job.id)!;
  assert.equal(changed.resultUrl, origin + "/manual");
  assert.equal(changed.content?.discoverability, undefined);
  assert.equal(store.hasBoostLink("p1", link), false);
});

test("原上线页静态复核未命中时，入口页的预览和 JS 延迟显示都不推翻原结果", async () => {
  const { store, job } = createJob(link);
  const live = store.updateJob(job.id, { status: "live", linkRel: "ugc" });
  await verifyJob(store, live, undefined, async url => url === link
    ? { found: false, checkedUrl: url, textFound: true }
    : { ...hit(url), pageTitle: "Preview your listing" },
    null, { httpOnly: true, discoverListings: async () => [], boostJudgeModel: null });
  const after = store.getJob(job.id)!;
  assert.equal(after.status, "live");
  assert.equal(after.linkRel, "ugc");
  assert.equal(after.content?.publicationReview, undefined);
});

test("无标题的历史记录可以根据同轮同 URL 提交回执确认套餐页，不采信其他网址的回执", async () => {
  const { store, job } = createJob();
  const live = store.updateJob(job.id, { status: "live", content: { verification: { found: true, checkedUrl: plan } } });
  const check = async (url: string) => ({ found: false, checkedUrl: url, error: "timeout" });
  const options = { httpOnly: true, discoverListings: async () => [], boostJudgeModel: null };
  const event = (url: string) => store.addEvent(job.id, "已点击提交；当前 " + url + "；页面新出现的文字：Please select a plan below to complete your submission.");
  event(origin + "/other/plan");
  await verifyJob(store, live, undefined, check, null, options);
  assert.equal(store.getJob(job.id)?.status, "live");
  event(plan);
  await verifyJob(store, live, undefined, check, null, options);
  assert.equal(store.getJob(job.id)?.status, "submitted");
  assert.match(store.getJob(job.id)?.reason ?? "", /套餐/);
});

test("延迟复查须重新确认原外链仍在，旧页变为预览或丢链均不能入池", async () => {
  const { resumePublicPageAudits } = await import("./agent.js");
  for (const response of [preview(), { checkedUrl: link, found: false }, hit(link)]) {
    const { store, job } = createJob(link);
    store.updateJob(job.id, { status: "live", content: { verification: hit(link),
      discoveryRetry: { count: 1, at: new Date(0).toISOString() } } });
    let calls = 0;
    resumePublicPageAudits(store, {
      assess: async () => result("suspected_orphan"), boostJudgeModel: judge,
      refresh: async (_url, _target, _snippets, opts) => {
        assert.ok(opts?.httpOnly);
        calls++;
        return response;
      },
    });
    await drainBoostJudgments();
    assert.equal(calls, 1);
    assert.equal(store.hasBoostLink("p1", link), response.found && response.checkedUrl === link);
  }
});

test("同址重复核验后，较慢的旧判定不能覆盖新的 noindex", async () => {
  const { store, job } = createJob(link);
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  await verifyJob(store, job, undefined, async () => hit(link), null, {
    assess: async () => { await wait; return result("suspected_orphan"); }, boostJudgeModel: judge,
  });
  await verifyJob(store, store.getJob(job.id)!, undefined, async () => hit(link), null, {
    assess: async () => result("blocked"), boostJudgeModel: judge,
  });
  finish();
  await drainBoostJudgments();
  assert.equal(store.hasBoostLink("p1", link), false);
  assert.equal((store.getJob(job.id)?.content?.discoverability as Discoverability).status, "blocked");
});

test("原自动入池地址被纠正后不再引用，不影响手动记录", () => {
  const { store, job } = createJob();
  store.updateJob(job.id, { status: "live" });
  store.addBoostLink("p1", { url: plan, source: "auto", sourceJobId: job.id });
  store.addBoostLink("p1", { url: origin + "/manual", source: "manual", sourceJobId: job.id });
  assert.equal(store.pickBoostLinks("p1")[0]?.url, plan);
  store.updateJob(job.id, { resultUrl: link });
  assert.deepEqual(store.pickBoostLinks("p1").map(row => row.url), [origin + "/manual"]);
  assert.equal(store.listBoostLinks("p1").records.length, 2);
});

test("疑似孤岛的语义审核失败也会安排延迟复查", async () => {
  const { store, job } = createJob(link);
  await verifyJob(store, job, undefined, async () => hit(link), null, {
    assess: async () => result("suspected_orphan"), boostJudgeModel: async () => { throw new Error("timeout"); },
  });
  await drainBoostJudgments();
  const current = store.getJob(job.id)!;
  assert.equal(current.status, "live");
  assert.ok(current.content?.discoveryRetry);
  assert.equal(store.hasBoostLink("p1", link), false);
});
