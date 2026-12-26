import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./test-helpers.js";
import { allocateMixQuotas, classifyPublishBucket, computePublishWindow, normalizePublishMix } from "./store.js";
import { LinkRunner } from "./runner.js";

test("sites come from backlinks with blacklist and pre-analysis applied", () => {
  const { store } = setup();
  const sites = store.listSites({ pageSize: 50 });
  assert.equal(sites.total, 3, "blacklisted host is excluded from totals");
  assert.equal(store.getSite("news.example.org")?.status, "unsupported");
  assert.equal(store.getSite("blog.example.com")?.linkType, "博客评论外链");
  assert.equal(store.getSite("blog.example.com")?.reference?.anchorText, "rival");
  assert.deepEqual(store.listSiteHosts({ statuses: ["unexplored"] }).sort(), ["blog.example.com", "dir.example.net"]);
});

test("publish batches skip duplicates and blocked sites", () => {
  const { store } = setup();
  const result = store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com", "dir.example.net", "news.example.org", "spam.bad.net"], projectIds: ["p1"] });
  assert.equal(result.created, 2);
  assert.deepEqual(result.skipped, { "站点不支持": 1, "黑名单": 1 });
  assert.throws(() => store.createBatch({ name: "again", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] }), /已在队列中/);
});

test("a submit click makes later failures uncertain and forbids retry", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  assert.equal(job.status, "running");
  assert.equal(store.claimNextJob(), null, "one job per site at a time");
  store.markSubmissionIntent(job.id);
  assert.throws(() => store.markSubmissionIntent(job.id), /重复提交/);
  assert.equal(store.updateJob(job.id, { status: "failed", reason: "boom" }).status, "uncertain");
  assert.throws(() => store.retryJob(job.id), /只能核验/);
  assert.throws(() => store.createBatch({ name: "x", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] }), /已发送过/);
});

test("playbooks are versioned and AI saves keep human guidance", () => {
  const { store } = setup();
  store.savePlaybook("blog.example.com", { aiNotes: "v1", author: "ai" });
  store.savePlaybook("blog.example.com", { humanGuidance: "用 Website 字段放链接", author: "human" });
  const latest = store.savePlaybook("blog.example.com", { aiNotes: "v3", humanGuidance: "ignored", author: "ai" });
  assert.equal(latest.version, 3);
  assert.equal(latest.humanGuidance, "用 Website 字段放链接");
  assert.equal(store.getSite("blog.example.com")?.hasGuidance, true);
  assert.equal(store.listSites({ guidance: ["yes"] }).total, 1);
});

test("human guidance retries blocked jobs of the site", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "blocked", blockCode: "no_entry", reason: "找不到" });
  store.applySiteReport("blog.example.com", { status: "blocked", blockCode: "no_entry", blockReason: "找不到" });
  assert.equal(store.retrySiteJobs("blog.example.com"), 1);
  assert.equal(store.getJob(job.id)?.status, "queued");
  assert.equal(store.getSite("blog.example.com")?.status, "unexplored");
});

test("posted projects show on the site, are skipped, and deleting a project removes its jobs", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, { status: "live", resultUrl: "https://blog.example.com/post#c1" });
  assert.deepEqual(store.getSite("blog.example.com")!.postedProjects.map((p) => [p.name, p.status]), [["Zeta", "live"]]);
  assert.equal(store.postedSites("p1")[0].sourceHost, "blog.example.com");
  const again = store.createBatch({ name: "x", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  assert.deepEqual(again.skipped, { "已发送过": 1 });
  const running = store.claimNextJob()!;
  assert.throws(() => store.deleteProject("p1"), /正在执行/);
  store.updateJob(running.id, { status: "failed" });
  store.deleteProject("p1");
  assert.equal(store.getProject("p1"), null);
  assert.equal(store.listJobs().total, 0);
  assert.deepEqual(store.getSite("blog.example.com")!.postedProjects, []);
});

test("project overview counts only eligible candidates and distinct non-blacklisted live hosts", () => {
  const { store, db } = setup();
  store.addSite("https://article.example.org/");
  store.updateSite("article.example.org", { status: "workable", linkType: "长期发文阵地" });
  store.createBatch({ name: "report", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "live", resultUrl: "https://blog.example.com/result" });
  const report = store.projectOverview("p1");
  assert.equal(report.liveHosts, 1);
  assert.equal(report.candidates.workable + report.candidates.unexplored,
    store.countBatchSites({ notPostedFor: "p1", statuses: ["workable", "unexplored"] }).total);
  assert.equal(store.projectOverview("p2").liveHosts, 0);
  db.run("INSERT INTO backlink_domain_blacklist (domain) VALUES ('example.com')");
  assert.equal(store.projectOverview("p1").liveHosts, 0);
  assert.equal(store.projectStats("p1").live ?? 0, 0);
});

test("attention list, manual resolution and per-project candidates", () => {
  const { store } = setup();
  assert.deepEqual(store.projectOverview("p1").candidates, { workable: 0, unexplored: 2, blocked: 1 });
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  assert.equal(store.projectOverview("p1").candidates.unexplored, 1, "queued sites are no longer candidates");
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, { status: "uncertain", nextCheckAt: null });
  assert.equal(store.listJobs({ attention: true }).total, 1);
  // 按项目统计待处理：p1 为 1，其他项目为 0，全局为 1
  const other = store.saveProject(null, { name: "Other", landingPageUrl: "https://other.example.com" });
  assert.equal(store.projectOverview("p1").attention, 1);
  assert.equal(store.projectOverview(other.id).attention, 0);
  assert.equal(store.projectOverview(other.id).globalAttention, 1);
  assert.throws(() => store.dismissJob(job.id), /确认已上线或未发出/);
  store.markNotPosted(job.id);
  assert.equal(store.listJobs({ attention: true }).total, 0);
  assert.equal(store.projectOverview("p1").candidates.unexplored, 2, "site is available again");
  assert.equal(store.retryJob(job.id).status, "queued");
});

test("a post without a hyperlink can be redone with a clean submission state", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, { status: "blocked", blockCode: "no_hyperlink", reason: "纯文本" });
  assert.equal(store.getJob(job.id)!.status, "blocked", "no_hyperlink stays blocked even after a submit click");
  store.createBatch({ name: "redo", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const redo = store.getJob(job.id)!;
  assert.equal(redo.status, "queued");
  assert.equal(redo.submissionIntentAt, null);
  assert.deepEqual((redo.content as { previous: { blockCode: string } }).previous.blockCode, "no_hyperlink");
});

test("jobs that stopped only for lack of a Google login are re-queued after a confirmed login", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const a = store.claimNextJob()!;
  const b = store.claimNextJob()!;
  store.updateJob(a.id, { status: "needs_human", reason: "专用浏览器没有登录 Google（页面在要求输入邮箱）。" });
  store.updateJob(b.id, { status: "needs_human", reason: "需要在页面完成验证码" });
  assert.equal(store.requeueGoogleSignedOutJobs(), 1);
  assert.equal(store.getJob(a.id)!.status, "queued");
  assert.equal(store.getJob(b.id)!.status, "needs_human", "unrelated human tasks are not touched");
});

test("smart site ordering prioritizes recipe & friction-free workable sites, and batch-resolves lost human jobs", () => {
  const { store } = setup();
  store.applySiteReport("dir.example.net", { status: "workable", attributes: { auth: "none", captcha: "none" } });
  store.applySiteReport("blog.example.com", { status: "workable", attributes: { auth: "google", captcha: "manual" } });
  assert.deepEqual(store.listSiteHosts({ statuses: ["workable"] }, 2), ["dir.example.net", "blog.example.com"]);
  // 给 blog.example.com 写入 active recipe 后应跃升至最前
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/post", sourceJobId: "j1",
    steps: [{ op: "type", target: { tag: "textarea", name: "Comment", nth: 0 }, slot: "content", format: "html", contentKey: "c1" }, { op: "click", target: { tag: "button", name: "Post", nth: 0 }, submit: true }],
  });
  assert.equal(store.listSiteHosts({ statuses: ["workable"] }, 1)[0], "blog.example.com");

  store.createBatch({ name: "h", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const lost = store.claimNextJob()!;
  const active = store.claimNextJob()!;
  store.updateJob(lost.id, { status: "needs_human", reason: "重启丢失页面" });
  store.updateJob(active.id, { status: "needs_human", reason: "正在挂起", content: { human: { kind: "captcha", instruction: "过验证" } } });
  assert.equal(store.resolveAllLostHumanJobs("abandon"), 1, "only lost needs_human job is resolved in batch");
  assert.equal(store.getJob(lost.id)!.status, "blocked");
  assert.equal(store.getSite("blog.example.com")!.status, "workable", "abandoning an old job must not downgrade a workable site");
  assert.equal(store.getJob(active.id)!.status, "needs_human");
});

test("listJobs filters cancelled/no_hyperlink cleanly and batch-clears blocked uncertain jobs", () => {
  const { store } = setup();
  store.createBatch({ name: "c", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const a = store.claimNextJob()!;
  const b = store.claimNextJob()!;
  // a: 提交遇阻的 uncertain（带 blockCode，停止复查）
  store.markSubmissionIntent(a.id);
  store.updateJob(a.id, { status: "blocked", blockCode: "captcha_unsolvable", reason: "reCAPTCHA 拦截" });
  // b: 无超链接失败
  store.markSubmissionIntent(b.id);
  store.updateJob(b.id, { status: "blocked", blockCode: "no_hyperlink", reason: "纯文本" });
  // 默认成果列表只统计 live/submitted/uncertain（不含 no_hyperlink），开启 includeNoHyperlink 才包含
  assert.equal(store.listJobs({ projectIds: ["p1"], posted: true }).total, 1);
  assert.equal(store.listJobs({ projectIds: ["p1"], posted: true, includeNoHyperlink: true }).total, 2);
  // 一键确认未发出，只清理带 blockCode 的 uncertain，且将其转为 cancelled
  assert.equal(store.markBlockedUncertainNotPosted(), 1);
  assert.equal(store.getJob(a.id)!.status, "cancelled");
  // excludeCancelled 默认隐藏已取消记录
  assert.equal(store.listJobs({ projectIds: ["p1"], excludeCancelled: true }).total, 1);
  assert.equal(store.listJobs({ projectIds: ["p1"] }).total, 2);
});

test("auto daily publish enforces daily cap on unattended jobs while allowing manual CAPTCHA tasks", () => {
  const { store } = setup();
  store.addSite("https://third.example.org/blog");
  store.addSite("https://captcha.example.org/comment");
  store.applySiteReport("captcha.example.org", { status: "blocked", blockCode: "captcha_unsolvable", blockReason: "图片验证码" });
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });

  // 未开启自动发时不自动补给
  assert.equal(store.enqueueAutoDailyJobs(), 0);

  // 为 p1 开启每日自动发，上限 1 条（24 小时全天窗口，便于测试随时验证）
  store.saveProject("p1", { assets: { autoDailyPublish: true, dailyPublishLimit: 1, autoPublishStartHour: 0, autoPublishEndHour: 0 } });
  const q0 = store.getProjectDailyQuota("p1");
  assert.equal(q0.autoEnabled, true);
  assert.equal(q0.limit, 1);
  assert.equal(q0.manualCandidates, 1);

  // 第一次自动补给按剩余上限创建 1 条无人值守任务
  assert.equal(store.enqueueAutoDailyJobs(), 1);
  assert.equal(store.enqueueAutoDailyJobs(), 0, "do not enqueue again while queued > 0");

  const autoJob = store.claimNextJob()!;
  assert.equal(autoJob.projectId, "p1");
  assert.equal((autoJob.content as { skipHuman?: boolean } | null)?.skipHuman, true);
  store.markSubmissionIntent(autoJob.id);
  store.updateJob(autoJob.id, { status: "live", resultUrl: "https://blog.example.com/p#c1" });

  // 今日已发达到上限 1 后，不再自动补给
  assert.equal(store.enqueueAutoDailyJobs(), 0);

  // 再给 p1 建一条无人值守任务和给 p2 建一条无人值守任务（使用未发过的新站）：claimNextJob 应跳过已达上限的 p1，优先执行 p2
  store.addSite("https://fourth.example.org/submit");
  store.createBatch({ name: "unattended-p1", kind: "publish", hosts: ["fourth.example.org"], projectIds: ["p1"], skipHuman: true });
  store.createBatch({ name: "unattended-p2", kind: "publish", hosts: ["fourth.example.org"], projectIds: [p2.id], skipHuman: true });
  const next = store.claimNextJob()!;
  assert.equal(next.projectId, p2.id, "p1 daily limit must not block p2");
  store.updateJob(next.id, { status: "live", resultUrl: "https://fourth.example.org/submit#c1" });
  assert.equal(store.claimNextJob(), null, "p1 unattended job stays paused until next day");

  // 但用户主动发起的「手工攻克验证码」（skipHuman=false）不受每日自动发上限阻挡
  store.createBatch({ name: "手工攻克待人工站", kind: "publish", hosts: ["captcha.example.org"], projectIds: ["p1"], includeBlocked: true, skipHuman: false });
  const manualJob = store.claimNextJob()!;
  assert.equal(manualJob.projectId, "p1");
  assert.equal(manualJob.sourceHost, "captcha.example.org");
});

test("pickSiteHostsForBatch randomizes within tiers and enforces cross-project site cooldown", () => {
  const { store } = setup();
  const hosts = ["alpha.example.org", "beta.example.org", "gamma.example.org", "delta.example.org"];
  for (const h of hosts) {
    store.addSite(`https://${h}/post`);
    store.applySiteReport(h, { status: "workable", attributes: { auth: "none", captcha: "none" } });
  }
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });

  // p1 刚在 alpha.example.org 发成功，且 beta.example.org 正在 p1 队列中
  store.createBatch({ name: "p1-b", kind: "publish", hosts: ["alpha.example.org", "beta.example.org"], projectIds: ["p1"] });
  const j1 = store.claimNextJob()!;
  assert.equal(j1.sourceHost, "alpha.example.org");
  store.markSubmissionIntent(j1.id);
  store.updateJob(j1.id, { status: "live", resultUrl: "https://alpha.example.org/post#c1" });

  // 给 p2 抽 2 个站：必须完全避开刚发过的 alpha 和正排队的 beta，只从 gamma/delta 抽
  const picked = store.pickSiteHostsForBatch({ notPostedFor: p2.id, statuses: ["workable"] }, 2);
  assert.equal(picked.length, 2);
  assert.deepEqual([...picked].sort(), ["delta.example.org", "gamma.example.org"]);

  // 即使手动把 alpha（刚被 p1 发过）和 gamma 同时排给 p2，claimNextJob 也会优先执行非冷却的 gamma，不紧接着连发 alpha
  store.createBatch({ name: "p2-b", kind: "publish", hosts: ["alpha.example.org", "gamma.example.org"], projectIds: [p2.id] });
  // 先消耗掉 p1 的 beta
  const p1Beta = store.claimNextJob()!;
  assert.equal(p1Beta.sourceHost, "beta.example.org");
  // 下一个认领的 p2 任务应自动跳过刚发过的 alpha，先跑 gamma
  const p2First = store.claimNextJob()!;
  assert.equal(p2First.projectId, p2.id);
  assert.equal(p2First.sourceHost, "gamma.example.org");
});

test("night window 22:00-09:00 spans midnight as one cycle and spreads jobs with pacing cooldown", () => {
  const { store } = setup();
  store.addSite("https://s3.example.org/post");
  store.saveProject("p1", { assets: { autoDailyPublish: true, dailyPublishLimit: 10, autoPublishSpread: true, autoPublishStartHour: 22, autoPublishEndHour: 9 } });

  // 北京时间 15:50（白天）：不在 22:00-09:00 窗口内，不自动入队
  const afternoonMs = Date.parse("2026-11-24T15:50:00+08:00");
  const wDay = computePublishWindow(afternoonMs, -480, 22, 9);
  assert.equal(wDay.inWindow, false);
  assert.equal(store.enqueueAutoDailyJobs(-480, afternoonMs), 0);
  const qDay = store.getProjectDailyQuota("p1", -480, afternoonMs);
  assert.equal(qDay.inWindow, false);
  assert.equal(qDay.nextAutoReason, "window");

  // 北京时间 22:15（夜间窗口开始）与次日 02:30 属于同一跨午夜窗口
  const nightMs = Date.parse("2026-11-24T22:15:00+08:00");
  const earlyMorningMs = Date.parse("2026-11-25T02:30:00+08:00");
  const wNight = computePublishWindow(nightMs, -480, 22, 9);
  const wMorning = computePublishWindow(earlyMorningMs, -480, 22, 9);
  assert.equal(wNight.inWindow, true);
  assert.equal(wMorning.inWindow, true);
  assert.equal(wNight.windowKey, wMorning.windowKey, "22:15 and 02:30 belong to the same overnight cycle");

  // 22:15 首次触发：滴灌模式每次只补 1 条
  assert.equal(store.enqueueAutoDailyJobs(-480, nightMs, () => 0.5), 1);
  const first = store.claimNextJob()!;
  store.markSubmissionIntent(first.id);
  // 模拟在 22:16 发出成功（把 live_at/updated_at 对齐到 nightMs + 60s）
  store.updateJob(first.id, { status: "live", resultUrl: "https://blog.example.com/p#c1" });
  const liveIso = new Date(nightMs + 60_000).toISOString();
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE lb_jobs SET live_at = ?, updated_at = ? WHERE id = ?",
    [liveIso, liveIso, first.id],
  );

  // 成功 2 分钟后（22:18）仍在滴灌冷却期内，不能立刻补下一条
  const twoMinLater = nightMs + 3 * 60_000;
  assert.equal(store.enqueueAutoDailyJobs(-480, twoMinLater, () => 0.5), 0);
  const qCool = store.getProjectDailyQuota("p1", -480, twoMinLater);
  assert.equal(qCool.nextAutoReason, "pacing");
  assert.ok(qCool.nextAutoAt && Date.parse(qCool.nextAutoAt) > twoMinLater);

  // 冷却时间过后（2 小时后）顺利补给下一条（依然只补 1 条）
  assert.equal(store.enqueueAutoDailyJobs(-480, nightMs + 120 * 60_000, () => 0.5), 1);
});

test("publishMix normalization and quota allocation keep comment=0 strictly zero", () => {
  assert.deepEqual(normalizePublishMix({ directory: 60, community: 20, other: 20, comment: 0 }), {
    directory: 60, community: 20, other: 20, comment: 0,
  });
  // 非 100 总和按比例归一化，同时保持 comment=0 绝不被舍入成 1
  const norm = normalizePublishMix({ directory: 3, community: 1, other: 1, comment: 0 });
  assert.equal(norm.comment, 0);
  assert.equal(norm.directory + norm.community + norm.other + norm.comment, 100);

  // 20 条 @ 默认 55/25/10/10 => 目录 11 / 社区 5 / 资料与探索 2 / 评论 2
  assert.deepEqual(allocateMixQuotas(20, { directory: 55, community: 25, other: 10, comment: 10 }), {
    directory: 11, community: 5, other: 2, comment: 2,
  });
  // 10 条 @ 评论 0% => 0 条评论
  const q0 = allocateMixQuotas(10, { directory: 60, community: 25, other: 15, comment: 0 });
  assert.equal(q0.comment, 0);
  assert.equal(q0.directory + q0.community + q0.other, 10);
});

test("pickSiteHostsForBatch puts blog comments lowest priority even when workable, and falls back only when non-comment is exhausted", () => {
  const { store } = setup();
  // 模拟真实库场景：大量 workable 的博客评论站 + 未探索的目录/论坛/资料站
  for (let i = 1; i <= 8; i++) {
    store.addSite(`https://c${i}.example.com/post`);
    store.updateSite(`c${i}.example.com`, { linkType: "博客评论外链", status: "workable" });
  }
  for (let i = 1; i <= 6; i++) {
    store.addSite(`https://d${i}.example.com/submit`);
    store.updateSite(`d${i}.example.com`, { linkType: "目录站收录", status: "unexplored" });
  }
  for (let i = 1; i <= 4; i++) {
    store.addSite(`https://f${i}.example.com/forum`);
    store.updateSite(`f${i}.example.com`, { linkType: "论坛帖子外链", status: "unexplored" });
  }
  for (let i = 1; i <= 2; i++) {
    store.addSite(`https://u${i}.example.com/profile`);
    store.updateSite(`u${i}.example.com`, { linkType: "用户资料页", status: "unexplored" });
  }

  // 1) comment = 0%：挑 10 个，必须全部是非评论站（0 条评论），即使博客评论全是 workable！
  const zeroComment = store.pickSiteHostsForBatch(
    { statuses: ["workable", "unexplored"] },
    10,
    { publishMix: { directory: 60, community: 25, other: 15, comment: 0 }, random: () => 0.5 },
  );
  assert.equal(zeroComment.length, 10);
  const zeroBuckets = zeroComment.map((h) => classifyPublishBucket(store.getSite(h)?.linkType));
  assert.equal(zeroBuckets.filter((b) => b === "comment").length, 0, "comment=0% must pick zero blog comments while non-comment exists");

  // 2) comment = 10%：挑 10 个，必须恰好 9 个非评论 + 1 个评论，且评论排在最后
  const tenPct = store.pickSiteHostsForBatch(
    { statuses: ["workable", "unexplored"] },
    10,
    { publishMix: { directory: 55, community: 25, other: 10, comment: 10 }, random: () => 0.5 },
  );
  assert.equal(tenPct.length, 10);
  const tenBuckets = tenPct.map((h) => classifyPublishBucket(store.getSite(h)?.linkType));
  assert.equal(tenBuckets.filter((b) => b === "comment").length, 1);
  assert.equal(tenBuckets[9], "comment", "comment site should be placed at the tail");

  // 3) 兜底：非评论总数（dir.example.net + 6d + 4f + 2u = 13）不足 16 时，先拿完 13 个非评论，再用 3 个评论兜底
  const fallback = store.pickSiteHostsForBatch(
    { statuses: ["workable", "unexplored"] },
    16,
    { publishMix: { directory: 60, community: 25, other: 15, comment: 0 }, random: () => 0.5 },
  );
  assert.equal(fallback.length, 16);
  const fbBuckets = fallback.map((h) => classifyPublishBucket(store.getSite(h)?.linkType));
  assert.equal(fbBuckets.slice(0, 13).every((b) => b !== "comment"), true);
  assert.equal(fbBuckets.slice(13).every((b) => b === "comment"), true);

  // 4) 用户显式限定 linkTypes=['博客评论外链'] 时尊重用户筛选，不被 publishMix 拦截
  const explicitComment = store.pickSiteHostsForBatch(
    { statuses: ["workable", "unexplored"], linkTypes: ["博客评论外链"] },
    5,
    { publishMix: { directory: 100, community: 0, other: 0, comment: 0 }, random: () => 0.5 },
  );
  assert.equal(explicitComment.length, 5);
  assert.equal(explicitComment.every((h) => classifyPublishBucket(store.getSite(h)?.linkType) === "comment"), true);
});

test("enqueueAutoDailyJobs plans the round once from project publishMix and prioritizes non-comment buckets", () => {
  const { store } = setup();
  // blog.example.com(comment) 设为 workable，另加 2 个 unexplored 目录站与 1 个论坛站
  store.updateSite("blog.example.com", { status: "workable", linkType: "博客评论外链" });
  store.addSite("https://dir2.example.net/submit");
  store.updateSite("dir2.example.net", { linkType: "目录站收录" });
  store.addSite("https://forum1.example.net/t");
  store.updateSite("forum1.example.net", { linkType: "论坛帖子外链" });

  store.saveProject("p1", {
    assets: {
      autoDailyPublish: true,
      dailyPublishLimit: 10,
      autoPublishSpread: false,
      autoPublishStartHour: 0,
      autoPublishEndHour: 0,
      publishMix: { directory: 60, community: 30, other: 10, comment: 0 },
    },
  });

  const nowMs = Date.parse("2026-11-25T10:00:00+08:00");
  // 非滴灌模式一次建 5 条（总非评论 3 条：dir.example.net, dir2.example.net, forum1.example.net；评论 1 条兜底）
  const created = store.enqueueAutoDailyJobs(-480, nowMs, () => 0.5);
  assert.equal(created, 4);

  // 列表按最近更新时间及随机任务 ID 排序，验证兜底顺序应看调度器实际领取的顺序。
  const hosts = store.claimNextJobs(4).map((j) => j.sourceHost);
  // 校验前 3 条全是目录/论坛，最后 1 条才是兜底的博客评论
  assert.equal(hosts.length, 4);
  assert.equal(classifyPublishBucket(store.getSite(hosts[hosts.length - 1])?.linkType), "comment");
  assert.equal(hosts.slice(0, 3).every((h) => classifyPublishBucket(store.getSite(h)?.linkType) !== "comment"), true);

  // 校验 getProjectDailyQuota 返回了项目的 publishMix 和 targetQuotas
  const q = store.getProjectDailyQuota("p1", -480, nowMs);
  assert.deepEqual(q.publishMix, { directory: 60, community: 30, other: 10, comment: 0 });
  assert.equal(q.targetQuotas?.comment, 0);
});

test("daily quota excludes explicit blocked/failed, conservatively counts uncertain, and enforces configurable dailyMaxAttempts", () => {
  const { store } = setup();
  for (let i = 1; i <= 6; i++) {
    store.addSite(`https://q${i}.example.net/submit`);
    store.updateSite(`q${i}.example.net`, { linkType: "目录站收录", status: "workable" });
  }
  // 目标成功 2 条，总尝试硬上限 4 次（全天窗口 + 非滴灌）
  store.saveProject("p1", {
    assets: {
      autoDailyPublish: true,
      dailyPublishLimit: 2,
      dailyMaxAttempts: 4,
      autoPublishSpread: false,
      autoPublishStartHour: 0,
      autoPublishEndHour: 0,
    },
  });

  // 1) 1 条明确失败(blocked) + 1 条明确失败(failed) 不占 2 条目标成功额度，但计入 attemptsToday=2
  const b1 = store.createBatch({ name: "t1", kind: "publish", hosts: ["q1.example.net", "q2.example.net"], projectIds: ["p1"], skipHuman: true });
  assert.equal(b1.created, 2);
  const j1 = store.claimNextJob()!;
  store.updateJob(j1.id, { status: "blocked", blockCode: "no_entry", reason: "无入口" });
  const j2 = store.claimNextJob()!;
  store.updateJob(j2.id, { status: "failed", reason: "页面超时" });

  let q = store.getProjectDailyQuota("p1");
  assert.equal(q.postedToday, 0, "explicit blocked/failed must NOT consume target success quota");
  assert.equal(q.attemptsToday, 2, "explicit blocked/failed MUST count toward attemptsToday");
  assert.equal(q.maxDailyAttempts, 4);

  // 2) 1 条 submitted + 1 条 uncertain（已点提交但结果待核实）：保守计入 postedToday=2，立即停发防超标
  store.createBatch({ name: "t2", kind: "publish", hosts: ["q3.example.net", "q4.example.net"], projectIds: ["p1"], skipHuman: true });
  const j3 = store.claimNextJob()!;
  store.markSubmissionIntent(j3.id);
  store.updateJob(j3.id, { status: "submitted" });
  const j4 = store.claimNextJob()!;
  store.markSubmissionIntent(j4.id);
  store.updateJob(j4.id, { status: "uncertain", reason: "提交后跳转超时" });

  q = store.getProjectDailyQuota("p1");
  assert.equal(q.postedToday, 2, "submitted + uncertain must count conservatively toward dailyPublishLimit");
  assert.deepEqual(q.postedByStatus, { live: 0, submitted: 1, uncertain: 1, running: 0 });
  assert.equal(q.attemptsToday, 4);
  assert.equal(store.enqueueAutoDailyJobs(), 0, "must stop when limit or maxDailyAttempts reached");

  // 3) 若人工点「确认未发出」（markNotPosted -> cancelled），则 postedToday 降回 1；总尝试硬上限=3 时 enqueue 与 claimNextJob 均拦截
  store.markNotPosted(j4.id);
  q = store.getProjectDailyQuota("p1");
  assert.equal(q.postedToday, 1, "cancelling uncertain job releases its success quota");
  assert.deepEqual(q.postedByStatus, { live: 0, submitted: 1, uncertain: 0, running: 0 });
  assert.equal(q.attemptsToday, 3);

  store.saveProject("p1", {
    assets: {
      autoDailyPublish: true,
      dailyPublishLimit: 2,
      dailyMaxAttempts: 3,
      autoPublishSpread: false,
      autoPublishStartHour: 0,
      autoPublishEndHour: 0,
    },
  });
  store.createBatch({ name: "t3", kind: "publish", hosts: ["q5.example.net"], projectIds: ["p1"], skipHuman: true });
  assert.equal(store.enqueueAutoDailyJobs(), 0, "enqueueAutoDailyJobs stops at dailyMaxAttempts=3");
  assert.equal(store.claimNextJob(), null, "claimNextJob also enforces dailyMaxAttempts=3 for unattended jobs");
});

test("quality tier boosts verified submit-entry sites over WAF/unverified and circuit-breaker skips failing bucket", () => {
  const { store } = setup();
  store.addSite("https://gooddir.example.net/submit");
  store.updateSite("gooddir.example.net", { linkType: "目录站收录" });
  store.tags.addSiteTag("gooddir.example.net", { dimension: "site_type", name: "有提交入口" });

  store.addSite("https://wafdir.example.net/");
  store.updateSite("wafdir.example.net", { linkType: "目录站收录" });
  store.tags.addSiteTag("wafdir.example.net", { dimension: "site_type", name: "WAF拦截" });

  const picked = store.pickSiteHostsForBatch(
    { statuses: ["unexplored"], linkTypes: ["目录站收录"] },
    2,
    { random: () => 0.5 },
  );
  assert.equal(picked[0], "gooddir.example.net", "verified submit-entry site should rank ahead of WAF site");
  assert.equal(picked[1], "wafdir.example.net", "WAF site stays publishable as lower priority");

  // 模拟社区桶本轮连败 6 次且 0 成功，自动熔断把名额让给目录桶
  for (let i = 1; i <= 7; i++) {
    store.addSite(`https://badforum${i}.example.net/forum`);
    store.updateSite(`badforum${i}.example.net`, { linkType: "论坛帖子外链" });
  }
  store.saveProject("p1", {
    assets: {
      autoDailyPublish: true,
      dailyPublishLimit: 10,
      dailyMaxAttempts: 50,
      autoPublishSpread: true,
      autoPublishStartHour: 0,
      autoPublishEndHour: 0,
      publishMix: { directory: 50, community: 50, other: 0, comment: 0 },
    },
  });
  const failBatch = store.createBatch({
    name: "fails",
    kind: "publish",
    hosts: [1, 2, 3, 4, 5, 6].map((i) => `badforum${i}.example.net`),
    projectIds: ["p1"],
    skipHuman: true,
  });
  assert.equal(failBatch.created, 6);
  for (let i = 0; i < 6; i++) {
    const j = store.claimNextJob()!;
    store.updateJob(j.id, { status: "blocked", blockCode: "no_entry", reason: "无入口" });
  }
  // 先触发一次记录重试冷却（2~4 分钟），10 分钟后冷却到期再触发应直接跳过熔断的社区桶并选中 gooddir.example.net
  const baseMs = Date.now();
  store.enqueueAutoDailyJobs(-480, baseMs, () => 0.5);
  assert.equal(store.enqueueAutoDailyJobs(-480, baseMs + 10 * 60_000, () => 0.5), 1);
  const nextJob = store.claimNextJob()!;
  assert.equal(nextJob.sourceHost, "gooddir.example.net", "tripped community bucket must yield to healthy directory bucket");
});

test("requeueWithGuidance requires confirmNotPosted for submitted-intent jobs, saves guidance atomically, and preserves workable site status", () => {
  const { store } = setup();
  store.savePlaybook("blog.example.com", { aiNotes: "原有AI笔记", author: "ai" });
  store.applySiteReport("blog.example.com", { status: "workable" });
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, { status: "uncertain", blockCode: "other", reason: "被订阅弹窗遮挡", nextCheckAt: null });

  // 原 retryJob 依然严格拒绝
  assert.throws(() => store.retryJob(job.id), /只能核验/);
  // 未传 confirmNotPosted=true 时，requeueWithGuidance 也拒绝
  assert.throws(() => store.requeueWithGuidance(job.id, { guidance: "先关闭弹窗" }), /必须先确认未发出/);

  // 确认未发出 + 写入站点长期指导
  const res = store.requeueWithGuidance(job.id, {
    confirmNotPosted: true,
    guidance: "先关闭右下角订阅弹窗再点提交",
    saveToSitePlaybook: true,
    entryUrl: "https://blog.example.com/submit",
  });
  assert.equal(res.job.status, "queued");
  assert.equal(res.job.submissionIntentAt, null);
  assert.equal(res.job.entryUrl, "https://blog.example.com/submit");
  assert.equal((res.job.content as { retryGuidance?: string; previous?: { reason?: string } }).retryGuidance, "先关闭右下角订阅弹窗再点提交");
  assert.equal((res.job.content as { previous?: { reason?: string } }).previous?.reason, "被订阅弹窗遮挡");
  assert.equal(res.playbookSaved, true);
  assert.equal(store.getPlaybook("blog.example.com")?.aiNotes, "原有AI笔记");
  assert.equal(store.getPlaybook("blog.example.com")?.humanGuidance, "先关闭右下角订阅弹窗再点提交");
  // workable 站点不被降级为 unexplored
  assert.equal(store.getSite("blog.example.com")?.status, "workable");

  // 仅本次重跑指引（saveToSitePlaybook: false）不污染站点 playbook，但会更新任务单次 retryGuidance；blocked 站点应被重置为 unexplored
  store.updateJob(res.job.id, { status: "live" });
  store.applySiteReport("dir.example.net", { status: "blocked", blockCode: "no_entry", blockReason: "找不到" });
  store.createBatch({ name: "t2", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"], includeBlocked: true });
  const j2 = store.claimNextJob()!;
  assert.equal(j2.sourceHost, "dir.example.net");
  store.updateJob(j2.id, { status: "blocked", blockCode: "no_entry", reason: "找不到" });
  const res2 = store.requeueWithGuidance(j2.id, {
    guidance: "试试右上角 Submit",
    saveToSitePlaybook: false,
  });
  assert.equal(res2.playbookSaved, false);
  assert.equal(store.getPlaybook("dir.example.net"), null);
  assert.equal((res2.job.content as { retryGuidance?: string }).retryGuidance, "试试右上角 Submit");
  assert.equal(store.getSite("dir.example.net")?.status, "unexplored");
});

test("attentionSummary matches listJobs attentionBucket counts across project and global views", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "P2", landingPageUrl: "https://p2.example.com" });
  store.addSite("https://s1.example.net/");
  store.addSite("https://s2.example.net/");
  store.addSite("https://s3.example.net/");
  store.addSite("https://s4.example.net/");
  store.addSite("https://s5.example.net/");

  store.createBatch({ name: "b1", kind: "publish", hosts: ["blog.example.com", "dir.example.net", "s1.example.net", "s2.example.net"], projectIds: ["p1"] });
  store.createBatch({ name: "b2", kind: "publish", hosts: ["s3.example.net", "s4.example.net"], projectIds: [p2.id] });

  const j1 = store.claimNextJob()!; // uncertain_blocked
  store.markSubmissionIntent(j1.id);
  store.updateJob(j1.id, { status: "uncertain", blockCode: "other", nextCheckAt: null });

  const j2 = store.claimNextJob()!; // uncertain_unverified
  store.markSubmissionIntent(j2.id);
  store.updateJob(j2.id, { status: "uncertain", blockCode: null, nextCheckAt: null });

  const j3 = store.claimNextJob()!; // submitted_stale
  store.markSubmissionIntent(j3.id);
  store.updateJob(j3.id, { status: "submitted", nextCheckAt: null });

  const j4 = store.claimNextJob()!; // needs_human (active)
  store.updateJob(j4.id, { status: "needs_human", content: { human: { kind: "captcha", instruction: "输入验证码", since: new Date().toISOString() } } });

  const j5 = store.claimNextJob()!; // p2 failed >= 3
  for (let i = 0; i < 3; i++) store.updateJob(j5.id, { status: "failed", reason: "超时" });
  // 将 j5 重新 claim? 上面 updateJob 后尝试次数递增需要通过 claimNextJob 模拟，这里直接设 attempts=3 验证口径
  const j6 = store.claimNextJob()!; // p2 lost human
  store.updateJob(j6.id, { status: "needs_human", reason: "服务重启失去页面" });

  // 确认 j5 在 p2，且仅在 attempts >= 3 时进入 failed 待处理
  const p1Summary = store.attentionSummary(["p1"]);
  assert.equal(p1Summary.uncertainBlocked, 1);
  assert.equal(p1Summary.uncertainUnverified, 1);
  assert.equal(p1Summary.totalUncertain, 2);
  assert.equal(p1Summary.submittedStale, 1);
  assert.equal(p1Summary.needsHuman, 1);
  assert.equal(p1Summary.activeHuman, 1);
  assert.equal(p1Summary.total, 4);

  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"], attentionBucket: "uncertain_blocked" }).total, 1);
  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"], attentionBucket: "uncertain_unverified" }).total, 1);
  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"], attentionBucket: "submitted_stale" }).total, 1);
  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"], attentionBucket: "needs_human" }).total, 1);

  const globalSummary = store.attentionSummary();
  assert.equal(globalSummary.needsHuman, 2);
  assert.equal(globalSummary.activeHuman, 1);
  assert.equal(globalSummary.lostHuman, 1);
  assert.equal(globalSummary.total, store.listJobs({ attention: true }).total);
});

test("retryJob and requeueWithGuidance clear skipHuman by default, and claimNextJob prioritizes interactive jobs", () => {
  const { store } = setup();
  store.addSite("https://auto.example.org/");
  store.addSite("https://manual.example.org/");

  // 先创建一个无人值守批次，再创建一个人工交互批次；claimNextJob 应优先取出交互式任务
  store.createBatch({ name: "unattended", kind: "publish", hosts: ["auto.example.org"], projectIds: ["p1"], skipHuman: true });
  store.createBatch({ name: "interactive", kind: "publish", hosts: ["manual.example.org"], projectIds: ["p1"], skipHuman: false });

  const first = store.claimNextJob()!;
  assert.equal(first.sourceHost, "manual.example.org", "interactive job is claimed before unattended job");

  const second = store.claimNextJob()!;
  assert.equal(second.sourceHost, "auto.example.org");
  assert.equal((second.content as { skipHuman?: boolean } | null)?.skipHuman, true);

  store.updateJob(second.id, { status: "blocked", blockCode: "other", reason: "无人值守模式自动跳过" });
  const retried = store.retryJob(second.id);
  assert.equal(retried.status, "queued");
  assert.equal((retried.content as { skipHuman?: boolean } | null)?.skipHuman, undefined, "retryJob clears skipHuman by default");

  // 若重新置回 skipHuman=true 并走带指引重排，同样会清除 skipHuman
  store.updateJob(second.id, { status: "blocked", blockCode: "other", content: { skipHuman: true } });
  const guided = store.requeueWithGuidance(second.id, { guidance: "遇到注册弹窗等人工处理", saveToSitePlaybook: false });
  assert.equal(guided.job.status, "queued");
  assert.equal((guided.job.content as { skipHuman?: boolean } | null)?.skipHuman, undefined, "requeueWithGuidance clears skipHuman");
});

test("retryJob with prioritize=true pushes the job to the very front of claimNextJob queue", () => {
  const { store } = setup();
  store.addSite("https://explore-first.example.org/");
  store.addSite("https://interactive-queued.example.org/");
  store.addSite("https://retry-target.example.org/");

  // 先有一个 blocked 的无人值守任务
  store.createBatch({ name: "unattended", kind: "publish", hosts: ["retry-target.example.org"], projectIds: ["p1"], skipHuman: true });
  const target = store.claimNextJob()!;
  store.updateJob(target.id, { status: "blocked", blockCode: "captcha_unsolvable", reason: "无人值守模式自动跳过" });

  // 队列里已有高优先级的 explore 任务与人工交互 publish 任务
  store.createBatch({ name: "explore-batch", kind: "explore", hosts: ["explore-first.example.org"] });
  store.createBatch({ name: "interactive-batch", kind: "publish", hosts: ["interactive-queued.example.org"], projectIds: ["p1"], skipHuman: false });

  // 点击立即重试（保持原 skipHuman=true 并置顶插队）
  const retried = store.retryJob(target.id, { skipHuman: true, prioritize: true });
  assert.equal(retried.status, "queued");
  assert.equal((retried.content as { skipHuman?: boolean; prioritizeAt?: string } | null)?.skipHuman, true);
  assert.ok((retried.content as { prioritizeAt?: string } | null)?.prioritizeAt);

  // claimNextJob 应立刻最先领出这个插队重试的任务，甚至先于 explore 与 interactive 任务
  const claimed = store.claimNextJob()!;
  assert.equal(claimed.id, target.id);
  assert.equal(claimed.sourceHost, "retry-target.example.org");
});

test("blocked jobs enter attention, saveJobGuidanceOnly saves for next time, confirmJobSiteUnpublishable excludes site, and abandon stays out of attention", () => {
  const { store } = setup();
  store.addSite("https://blocked-guide.example.org/");
  store.addSite("https://dead-site.example.org/");
  store.addSite("https://abandon-site.example.org/");

  store.createBatch({ name: "b", kind: "publish", hosts: ["blocked-guide.example.org", "dead-site.example.org", "abandon-site.example.org"], projectIds: ["p1"] });

  // 1) 未复核的 blocked 任务进入 attentionSummary.blocked 与列表
  const j1 = store.claimNextJob()!;
  store.updateJob(j1.id, { status: "blocked", blockCode: "no_entry", reason: "没找到提交入口" });
  store.applySiteReport(j1.sourceHost, { status: "blocked", blockCode: "no_entry", blockReason: "没找到提交入口" });

  const j2 = store.claimNextJob()!;
  store.updateJob(j2.id, { status: "blocked", blockCode: "paid", reason: "仅限付费提交" });
  store.applySiteReport(j2.sourceHost, { status: "blocked", blockCode: "paid", blockReason: "仅限付费提交" });

  const j3 = store.claimNextJob()!;
  store.updateJob(j3.id, { status: "needs_human", reason: "需要短信验证", content: { human: { kind: "phone", instruction: "填手机号" } } });

  const summary1 = store.attentionSummary(["p1"]);
  assert.equal(summary1.blocked, 2);
  assert.equal(summary1.needsHuman, 1);
  assert.equal(summary1.total, 3);
  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"], attentionBucket: "blocked" }).total, 2);

  // 2) saveJobGuidanceOnly 写入指导、把 blocked 站点复位为 unexplored、移出待处理且不重排
  const savedRes = store.saveJobGuidanceOnly(j1.id, { guidance: "顶部菜单 Submit 里有免费入口" });
  assert.equal(savedRes.playbookSaved, true);
  assert.equal(savedRes.job.status, "blocked", "job is not re-queued");
  assert.equal((savedRes.job.content as { blockedReviewed?: boolean } | null)?.blockedReviewed, true);
  assert.equal(store.getSite(j1.sourceHost)?.status, "unexplored");
  assert.match(store.getPlaybook(j1.sourceHost)?.humanGuidance ?? "", /顶部菜单 Submit/);
  assert.equal(store.attentionSummary(["p1"]).blocked, 1);

  // 3) confirmJobSiteUnpublishable 把站点标为 unsupported、清理待处理并永久排除后续拉取
  const unpubRes = store.confirmJobSiteUnpublishable(j2.id, { reason: "确认纯付费目录站" });
  assert.equal(unpubRes.site?.status, "unsupported");
  assert.equal(store.attentionSummary(["p1"]).blocked, 0);
  const candidatesAfter = store.listSiteHosts({ statuses: ["workable", "unexplored", "blocked"], notPostedFor: "p2" });
  assert.equal(candidatesAfter.includes("dead-site.example.org"), false, "unsupported site is excluded from candidate queries");
  assert.throws(
    () => store.createBatch({ name: "retry-dead", kind: "publish", hosts: ["dead-site.example.org"], projectIds: ["p2"] }),
    /没有可创建的任务：站点不支持 1/,
  );

  // 4) resolveHumanWithoutSession(..., "abandon") 放弃后不会回流到 attention
  const abandoned = store.resolveHumanWithoutSession(j3.id, "abandon");
  assert.equal(abandoned.status, "blocked");
  assert.equal((abandoned.content as { blockedReviewed?: boolean } | null)?.blockedReviewed, true);
  assert.equal(store.attentionSummary(["p1"]).total, 0);
  assert.equal(store.listJobs({ attention: true, projectIds: ["p1"] }).total, 0);
});

test("boost link pool deduplicates, rejects main landing URL, picks lowest mentions avoiding same host, and marks done at target", () => {
  const { store } = setup();
  // p1 landingPageUrl is https://zeta.example
  assert.throws(() => store.addBoostLink("p1", { url: "https://zeta.example/" }), /不能把项目主官网/);

  const a1 = store.addBoostLink("p1", { url: "https://parsers.vc/startup/zeta.example/", note: "专题页", targetMentions: 2, source: "auto", sourceHost: "parsers.vc" });
  assert.equal(a1.created, true);
  assert.equal(a1.link.status, "active");

  // auto add respects existing done/paused and deduplicates trailing slash / www
  store.updateBoostLink("p1", a1.link.id, { status: "paused" });
  const a1Dup = store.addBoostLink("p1", { url: "http://www.parsers.vc/startup/zeta.example", source: "auto" });
  assert.equal(a1Dup.created, false);
  assert.equal(a1Dup.link.status, "paused");

  // Re-activating raises target if needed
  store.updateBoostLink("p1", a1.link.id, { status: "active" });
  const b1 = store.addBoostLink("p1", { url: "https://profile.example.org/u/zeta", targetMentions: 3, source: "manual" }).link;

  // Same-host & sourceHost exclusion
  const pickedForParsers = store.pickBoostLink("p1", "parsers.vc");
  assert.equal(pickedForParsers?.id, b1.id);

  // Lowest mention count wins first (both 0 -> parsers.vc created first)
  assert.equal(store.pickBoostLink("p1", "blog.example.com")?.id, a1.link.id);

  // Idempotent recordBoostMention by jobId
  const m1 = store.recordBoostMention(a1.link.id, { jobId: "j1", host: "blog.example.com", url: "https://blog.example.com/post#c1" })!;
  assert.equal(m1.link.mentionCount, 1);
  assert.equal(m1.completedNow, false);
  const m1Repeat = store.recordBoostMention(a1.link.id, { jobId: "j1", host: "blog.example.com" })!;
  assert.equal(m1Repeat.link.mentionCount, 1);

  // Cannot pick same mentioning host again
  assert.equal(store.pickBoostLink("p1", "blog.example.com")?.id, b1.id);

  // Second mention completes targetMentions=2 -> status="done"
  const m2 = store.recordBoostMention(a1.link.id, { jobId: "j2", host: "forum.example.org" })!;
  assert.equal(m2.link.mentionCount, 2);
  assert.equal(m2.link.status, "done");
  assert.equal(m2.completedNow, true);

  // Summary in overview reflects done=1, active=1
  const overview = store.projectOverview("p1");
  assert.deepEqual(overview.boostLinks, { total: 2, active: 1, done: 1, paused: 0 });

  // deleteProject cleans up boost links
  const p2 = store.saveProject(null, { name: "P2", landingPageUrl: "https://p2.example.com" });
  store.addBoostLink(p2.id, { url: "https://parsers.vc/startup/p2.example.com/" });
  assert.equal(store.listBoostLinks(p2.id).summary.total, 1);
  store.deleteProject(p2.id);
  assert.equal(store.boostLinkSummary(p2.id).total, 0);
});

test("claimNextJob with onlyJobIds picks only targeted jobs, ignores quota/cooldown, and respects same-site mutex", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "P2", landingPageUrl: "https://p2.example.com", assets: { dailyPublishLimit: 1 } });
  store.createBatch({ name: "b", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: [p2.id], skipHuman: true });
  const jobs = store.listJobs({ projectIds: [p2.id] }).records;
  const jBlog = jobs.find((j) => j.sourceHost === "blog.example.com")!;
  const jDir = jobs.find((j) => j.sourceHost === "dir.example.net")!;

  // Mark jBlog as already posted today so p2 hits dailyPublishLimit=1
  store.updateJob(jBlog.id, { status: "live", resultUrl: "https://blog.example.com/p#1" });

  // Normal claim respects daily limit -> returns null
  assert.equal(store.claimNextJob(), null);

  // Empty onlyJobIds -> null
  assert.equal(store.claimNextJob({ onlyJobIds: [] }), null);

  // Targeted claim bypasses daily cap and picks only requested job
  const picked = store.claimNextJob({ onlyJobIds: [jDir.id] });
  assert.equal(picked?.id, jDir.id);
  assert.equal(picked?.status, "running");

  // Same-site mutex still prevents claiming a second job on dir.example.net while jDir is running
  const p3 = store.saveProject(null, { name: "P3", landingPageUrl: "https://p3.example.com" });
  store.createBatch({ name: "b3", kind: "publish", hosts: ["dir.example.net"], projectIds: [p3.id] });
  const jDirP3 = store.listJobs({ projectIds: [p3.id] }).records[0];
  assert.equal(store.claimNextJob({ onlyJobIds: [jDirP3.id] }), null);
});

test("LinkRunner persists manual pause state and allows targeted bypass without unpausing queue", () => {
  const { store } = setup();
  const r1 = new LinkRunner();
  r1.attachStoreForTest(store);
  r1.setEnabled(true);
  assert.equal(store.getMeta("runner_enabled"), "1");
  r1.setEnabled(false);
  assert.equal(store.getMeta("runner_enabled"), "0");

  // Fresh runner instance restores paused state from lb_meta
  const r2 = new LinkRunner();
  r2.attachStoreForTest(store);
  assert.equal(r2.status().enabled, false);

  // Create a normal queued job in DB; bypass targeting another ID leaves queued job untouched and keeps enabled=false
  store.createBatch({ name: "queued-batch", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const queuedJob = store.listJobs({ statuses: ["queued"] }).records[0];
  const allowed = r2.allowWhilePaused("non-existent-bypass-id");
  assert.equal(allowed, true);
  assert.equal(r2.status().enabled, false);
  assert.equal(store.getJob(queuedJob.id)?.status, "queued");

  // Global error pause blocks bypass
  (r2 as unknown as { pause: (kind: "google", reason: string) => void }).pause("google", "需要登录 Google");
  assert.equal(r2.allowWhilePaused("another-id"), false);
});

test("pickBoostLinks returns up to limit distinct-host active links ordered by lowest mentions", () => {
  const { store } = setup();
  store.addBoostLink("p1", { url: "https://dir1.example/startup/zeta-a", sourceHost: "dir1.example", targetMentions: 3 });
  store.addBoostLink("p1", { url: "https://dir1.example/startup/zeta-b", sourceHost: "dir1.example", targetMentions: 3 });
  const link2 = store.addBoostLink("p1", { url: "https://dir2.example/u/zeta", sourceHost: "dir2.example", targetMentions: 3 }).link;
  store.addBoostLink("p1", { url: "https://dir3.example/tools/zeta", sourceHost: "dir3.example", targetMentions: 3 });
  store.addBoostLink("p1", { url: "https://dir4.example/p/zeta", sourceHost: "dir4.example", targetMentions: 3 });

  // Give link2 one mention so it sorts after 0-mention items
  store.recordBoostMention(link2.id, { jobId: "old-j", host: "other.example" });

  // Pick 3 excluding dir1.example and excluding previously mentioned host
  const forBlog = store.pickBoostLinks("p1", "blog.example.com", 3);
  assert.equal(forBlog.length, 3);
  assert.deepEqual(
    forBlog.map((l) => l.host),
    ["dir1.example", "dir3.example", "dir4.example"],
    "distinct hosts only, and 0-mention links come before 1-mention dir2.example",
  );

  const forOther = store.pickBoostLinks("p1", "other.example", 4);
  assert.equal(forOther.some((l) => l.id === link2.id), false, "already-mentioned host cannot be picked again");
});

test("createBatch with campaignGoal overrides snapshot landingPageUrl/anchorTexts and preserves goal across retryJob", () => {
  const { store } = setup();
  store.createBatch({
    name: "inner-page",
    kind: "publish",
    hosts: ["blog.example.com"],
    projectIds: ["p1"],
    campaignGoal: {
      targetUrl: "https://zeta.example/features/beat-sync",
      anchorTexts: ["beat-synced MV generator", "Zeta beat sync"],
      note: "主推节奏卡点生成内页",
    },
  });
  const job = store.claimNextJob()!;
  const snap = store.getJobProject(job.id)!;
  assert.equal(snap.landingPageUrl, "https://zeta.example/features/beat-sync");
  assert.deepEqual(snap.assets?.anchorTexts, ["beat-synced MV generator", "Zeta beat sync"]);
  assert.deepEqual((job.content as { campaignGoal?: unknown })?.campaignGoal, {
    targetUrl: "https://zeta.example/features/beat-sync",
    anchorTexts: ["beat-synced MV generator", "Zeta beat sync"],
    note: "主推节奏卡点生成内页",
  });
  // Original project remains untouched
  assert.equal(store.getProject("p1")?.landingPageUrl, "https://zeta.example");

  store.updateJob(job.id, { status: "failed", reason: "模拟超时" });
  const retried = store.retryJob(job.id);
  assert.equal(store.getJobProject(retried.id)?.landingPageUrl, "https://zeta.example/features/beat-sync");
  assert.equal((retried.content as { campaignGoal?: { note?: string } })?.campaignGoal?.note, "主推节奏卡点生成内页");
});

test("LinkRunner persists bypassJobIds and restores interrupted running jobs during global pause", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "P2", landingPageUrl: "https://p2.example.com" });
  const p3 = store.saveProject(null, { name: "P3", landingPageUrl: "https://p3.example.com" });
  store.createBatch({ name: "b-hold", kind: "publish", hosts: ["blog.example.com"], projectIds: [p3.id] });
  const jHold = store.claimNextJob()!; // 占住 blog.example.com，确保测试内 tick 不会拉起真实浏览器

  store.createBatch({ name: "b-main", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1", p2.id] });
  const allJobs = store.listJobs({ statuses: ["queued"], pageSize: 20 }).records;
  const j1 = allJobs.find((j) => j.projectId === "p1" && j.sourceHost === "blog.example.com")!;
  const j2 = allJobs.find((j) => j.projectId === p2.id && j.sourceHost === "blog.example.com")!;
  const j3 = allJobs.find((j) => j.projectId === "p1" && j.sourceHost === "dir.example.net")!;

  const r1 = new LinkRunner();
  r1.attachStoreForTest(store);
  r1.setEnabled(false);

  assert.equal(r1.allowWhilePaused([j1.id, j2.id]), true);
  assert.equal(r1.status().bypassQueued, 2);

  // 释放占位后，模拟 j1 已被 tick 领取进入 running（并从白名单移除），j2 仍在 queued
  store.updateJob(jHold.id, { status: "blocked", reason: "测试结束" });
  assert.equal(store.claimNextJob({ onlyJobIds: [j1.id] })?.id, j1.id);
  store.setMeta("runner_bypass_job_ids", JSON.stringify([j2.id]));
  assert.equal(store.getJob(j1.id)?.status, "running");
  assert.equal(store.getJob(j2.id)?.status, "queued");
  assert.equal(store.getJob(j3.id)?.status, "queued");

  // 模拟服务重启：新实例加载暂停状态并恢复中断任务
  const r2 = new LinkRunner();
  r2.attachStoreForTest(store);
  const recovered = r2.recoverOnStartup(store);
  assert.equal(recovered.count, 1);
  assert.deepEqual(recovered.requeuedIds, [j1.id]);
  assert.equal(r2.status().enabled, false);
  assert.equal(r2.status().bypassQueued, 2);
  assert.equal(store.getJob(j1.id)?.status, "queued");
  const persisted = JSON.parse(store.getMeta("runner_bypass_job_ids") ?? "[]") as string[];
  assert.equal(persisted.includes(j1.id), true);
  assert.equal(persisted.includes(j2.id), true);
  assert.equal(persisted.includes(j3.id), false, "ordinary queued job must not enter bypass list");

  // 模拟 j1 已有提交意图时，重启应转 uncertain 且不回流到 bypassJobIds
  store.claimNextJob({ onlyJobIds: [j1.id] });
  store.markSubmissionIntent(j1.id);
  const r3 = new LinkRunner();
  r3.attachStoreForTest(store);
  const recovered2 = r3.recoverOnStartup(store);
  assert.equal(recovered2.count, 1);
  assert.deepEqual(recovered2.requeuedIds, []);
  assert.equal(store.getJob(j1.id)?.status, "uncertain");
  assert.equal(r3.status().bypassQueued, 1);
  const persisted2 = JSON.parse(store.getMeta("runner_bypass_job_ids") ?? "[]") as string[];
  assert.deepEqual(persisted2, [j2.id]);
});

test("reopens prematurely completed batches on job resume and startup recovery without touching paused or stopped batches", () => {
  const { store, db } = setup();
  const { batch } = store.createBatch({ name: "single", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "needs_human", reason: "Turnstile" });
  assert.equal(store.getBatch(batch.id)?.status, "completed");

  // 人工继续执行时，所属 completed 批次必须自动重开为 running
  store.updateJob(job.id, { status: "running", reason: null });
  assert.equal(store.getBatch(batch.id)?.status, "running");

  // 模拟历史遗留：queued 任务所在批次被误标为 completed，启动恢复应修回 running
  store.updateJob(job.id, { status: "needs_human", reason: "Turnstile" });
  store.retryJob(job.id);
  db.run("UPDATE lb_batches SET status = 'completed' WHERE id = ?", [batch.id]);
  assert.equal(store.claimNextJob(), null);

  const p2 = store.saveProject(null, { name: "P2", landingPageUrl: "https://p2.example.com" });
  const pausedBatch = store.createBatch({ name: "paused-batch", kind: "publish", hosts: ["dir.example.net"], projectIds: [p2.id] }).batch;
  store.setBatchStatus(pausedBatch.id, "paused");
  const p3 = store.saveProject(null, { name: "P3", landingPageUrl: "https://p3.example.com" });
  const stoppedBatch = store.createBatch({ name: "stopped-batch", kind: "publish", hosts: ["dir.example.net"], projectIds: [p3.id] }).batch;
  store.setBatchStatus(stoppedBatch.id, "stopped");

  store.recoverInterruptedDetails();
  assert.equal(store.getBatch(batch.id)?.status, "running");
  assert.equal(store.getBatch(pausedBatch.id)?.status, "paused");
  assert.equal(store.getBatch(stoppedBatch.id)?.status, "stopped");
  assert.equal(store.claimNextJob()?.id, job.id);
});

test("filter-based publish batch replenishes explicit failures by bucket mix, respects guards, and forwards to paused runner bypass", () => {
  const { store, db } = setup();
  const ts = "2026-12-05T12:00:00.000Z";
  for (const [host, linkType] of [
    ["dir1.example", "目录站收录"],
    ["dir2.example", "目录站收录"],
    ["dir3.example", "目录站收录"],
    ["com1.example", "论坛帖子外链"],
    ["com2.example", "论坛帖子外链"],
  ]) {
    db.run(
      "INSERT INTO lb_sites (source_host,entry_url,title,link_type,status,attributes_json,created_at,updated_at) VALUES (?,?,?,?,'workable','{}',?,?)",
      [host, `https://${host}/submit`, host, linkType, ts, ts],
    );
  }

  const mix = { directory: 50, community: 50, other: 0, comment: 0 };
  const filter = { statuses: ["workable"], notPostedFor: "p1" };
  const quotas = allocateMixQuotas(2, mix);
  assert.deepEqual(quotas, { directory: 1, community: 1, other: 0, comment: 0 });

  // 让 p2 先占住唯一可能替补前先锁定一个目录站测试 bypass：先只留 dir1/dir2 可选，或者直接在 runner 绑定后测 bypass
  const runner = new LinkRunner();
  runner.attachStoreForTest(store);
  runner.setEnabled(false);

  // 让 p2 占住 dir2.example 和 dir3.example，保证后续无论抽到哪一个替补目录站，都会因同站互斥留在 bypassJobIds 而不在测试里启动真实浏览器
  store.createBatch({ name: "hold-dirs", kind: "publish", hosts: ["dir2.example", "dir3.example"], projectIds: ["p2"] });
  while (store.claimNextJob()) { /* 占位运行中 */ }

  const initialHosts = store.pickSiteHostsForBatch(filter, 2, { publishMix: mix });
  // dir1.example 处于 cooldown=0 必被优先选中，另一个名额选中 com1/com2 之一
  assert.equal(initialHosts.length, 2);
  const initialDir = initialHosts.find((h) => h.startsWith("dir"))!;
  const initialCom = initialHosts.find((h) => h.startsWith("com"))!;
  assert.equal(initialDir, "dir1.example");

  const campaignGoal = { targetUrl: "https://zeta.example/features/beat-sync", anchorTexts: ["beat sync"], note: "主推内页" };
  const created = store.createBatch({
    name: "筛选发布",
    kind: "publish",
    hosts: initialHosts,
    projectIds: ["p1"],
    skipHuman: true,
    campaignGoal,
    replenishPlan: {
      targetPerProject: 2,
      filter,
      publishMix: mix,
      quotas,
      includeBlocked: false,
      skipHuman: true,
      campaignGoal,
      runWhilePaused: true,
      maxAttemptsPerProject: 4,
    },
  });
  const batchId = created.batch.id;
  assert.deepEqual(store.getBatch(batchId)?.replenish, { target: 2, effective: 0, failed: 0, replenished: 0, maxAttempts: 4 });

  const jobs0 = store.listJobs({ batchId, pageSize: 20 }).records;
  const dirJob = jobs0.find((j) => j.sourceHost === initialDir)!;
  const comJob = jobs0.find((j) => j.sourceHost === initialCom)!;

  // 1) 目录站明确 blocked -> 立即补入一个新的目录站（且继承 skipHuman / campaignGoal / 进入 runner bypass）
  store.claimNextJob({ onlyJobIds: [dirJob.id] });
  store.updateJob(dirJob.id, { status: "blocked", blockCode: "no_entry", reason: "无可用入口" });

  const jobs1 = store.listJobs({ batchId, pageSize: 20 }).records;
  assert.equal(jobs1.length, 3);
  const replenishedDir = jobs1.find((j) => j.sourceHost !== initialDir && j.sourceHost !== initialCom)!;
  assert.ok(replenishedDir.sourceHost.startsWith("dir"), `应优先补同类目录站，实际为 ${replenishedDir.sourceHost}`);
  assert.equal(replenishedDir.status, "queued");
  assert.equal((replenishedDir.content as { skipHuman?: boolean })?.skipHuman, true);
  assert.equal(store.getJobProject(replenishedDir.id)?.landingPageUrl, "https://zeta.example/features/beat-sync");
  assert.equal(store.getBatch(batchId)?.status, "running");
  assert.equal(store.getBatch(batchId)?.replenish?.replenished, 1);
  assert.equal(runner.status().bypassQueued, 1, "runWhilePaused=true 时新补任务应自动进入 bypassJobIds");
  const bypassMeta = JSON.parse(store.getMeta("runner_bypass_job_ids") ?? "[]") as string[];
  assert.deepEqual(bypassMeta, [replenishedDir.id]);

  // 释放 p2 对 dir2/dir3 的占位（先阻断以免 tick 拉起）并关闭回调测试后续规则
  for (const hJob of store.listJobs({ projectIds: ["p2"], statuses: ["running"] }).records) {
    store.updateJob(hJob.id, { status: "blocked", reason: "释放占位" });
  }
  store.setOnBatchReplenished(null);

  // 2) failed 在 attempts < 3 时不提前补站；达到 attempts >= 3 才补入社区站
  store.claimNextJob({ onlyJobIds: [comJob.id] }); // attempts = 1
  store.updateJob(comJob.id, { status: "failed", reason: "第1次网络超时" });
  assert.equal(store.listJobs({ batchId, pageSize: 20 }).records.length, 3);
  db.run("UPDATE lb_jobs SET status='queued', attempts=2 WHERE id=?", [comJob.id]);
  store.claimNextJob({ onlyJobIds: [comJob.id] }); // attempts = 3
  store.updateJob(comJob.id, { status: "failed", reason: "第3次彻底失败" });

  const jobs2 = store.listJobs({ batchId, pageSize: 20 }).records;
  assert.equal(jobs2.length, 4);
  const replenishedCom = jobs2.find((j) => ![dirJob.id, comJob.id, replenishedDir.id].includes(j.id))!;
  assert.ok(replenishedCom.sourceHost.startsWith("com"), `应补入社区站，实际为 ${replenishedCom.sourceHost}`);
  assert.equal(store.getBatch(batchId)?.replenish?.replenished, 2);

  // 3) maxAttemptsPerProject=4 到达硬上限后，后续再 blocked 也不再补站，且批次正常完成
  store.claimNextJob({ onlyJobIds: [replenishedDir.id] });
  store.updateJob(replenishedDir.id, { status: "blocked", reason: "达到尝试上限测试" });
  assert.equal(store.listJobs({ batchId, pageSize: 20 }).records.length, 4, "超过 maxAttemptsPerProject 后停止补站");

  // 4) needs_human 与 uncertain 占用名额，不触发补站
  store.claimNextJob({ onlyJobIds: [replenishedCom.id] });
  store.updateJob(replenishedCom.id, { status: "needs_human", reason: "需手工验证" });
  assert.equal(store.listJobs({ batchId, pageSize: 20 }).records.length, 4);

  // 新建一个未满额批次测试 paused/stopped 与 uncertain 不补站
  const created2 = store.createBatch({
    name: "暂停停止测试",
    kind: "publish",
    hosts: ["dir2.example", "com2.example"],
    projectIds: ["p2"],
    replenishPlan: {
      targetPerProject: 2,
      filter: { statuses: ["workable"], notPostedFor: "p2" },
      publishMix: mix,
      quotas,
      includeBlocked: false,
      skipHuman: false,
      campaignGoal: null,
      runWhilePaused: false,
      maxAttemptsPerProject: 6,
    },
  });
  const b2Jobs = store.listJobs({ batchId: created2.batch.id, pageSize: 10 }).records;
  store.claimNextJob({ onlyJobIds: [b2Jobs[0].id] });
  store.markSubmissionIntent(b2Jobs[0].id);
  store.updateJob(b2Jobs[0].id, { status: "failed", reason: "提交后未知" });
  assert.equal(store.getJob(b2Jobs[0].id)?.status, "uncertain");
  assert.equal(store.listJobs({ batchId: created2.batch.id, pageSize: 10 }).records.length, 2, "正常待核实 uncertain 占用有效名额，不触发补站");

  // 带 blockCode 的提交遇阻（uncertain_blocked）不占有效名额，立即自动补站
  store.updateJob(b2Jobs[0].id, { status: "uncertain", blockCode: "requires_reciprocal", reason: "要求放置回链徽章", nextCheckAt: null });
  assert.equal(store.listJobs({ batchId: created2.batch.id, pageSize: 10 }).records.length, 3, "带 blockCode 的提交遇阻 uncertain 自动补站");

  store.setBatchStatus(created2.batch.id, "paused");
  store.claimNextJob({ onlyJobIds: [b2Jobs[1].id] });
  store.updateJob(b2Jobs[1].id, { status: "blocked", reason: "暂停时失败" });
  assert.equal(store.listJobs({ batchId: created2.batch.id, pageSize: 10 }).records.length, 3, "paused 批次不触发补站");
});

test("P1/P2: hard global block cancels sibling queued jobs and batch picker prioritizes workable+recipe over unexplored while skipping paid/reciprocal traps", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });

  // 1) 跨项目硬阻塞隔离：p1 与 p2 同时排队同一个坑站 trap.example，p1 确认 paid 后 p2 排队任务自动取消
  store.addSite("https://trap.example/submit");
  store.createBatch({ name: "b1", kind: "publish", hosts: ["trap.example"], projectIds: ["p1", p2.id] });
  const j1 = store.claimNextJob()!;
  assert.equal(j1.sourceHost, "trap.example");
  store.applySiteReport("trap.example", { status: "blocked", blockCode: "paid", blockReason: "强制收费 $29" });
  const remaining = store.listJobs({ sourceHost: "trap.example", pageSize: 10 }).records;
  const sibling = remaining.find((j) => j.id !== j1.id)!;
  assert.equal(sibling.status, "cancelled", "queued sibling job on hard-blocked site must be auto-cancelled");
  assert.match(sibling.reason ?? "", /自动取消/);

  // 2) 选站优先吃光 workable（含冷却中的 active recipe 站）而不是去撞 unexplored，且自动过滤已标 paid/无提交入口 的 unexplored 明坑站
  store.addSite("https://workable-recipe.example/submit");
  store.applySiteReport("workable-recipe.example", { status: "workable", linkType: "目录站收录", attributes: { auth: "none", captcha: "none" } });
  store.saveRecipe("workable-recipe.example", {
    startUrl: "https://workable-recipe.example/submit",
    steps: [{ op: "click", target: { tag: "button", name: "Submit", nth: 0 }, submit: true }],
    sourceJobId: "seed-job",
  });
  // 模拟 p1 刚刚发过 workable-recipe.example（进入 72h 冷却）
  store.createBatch({ name: "cool", kind: "publish", hosts: ["workable-recipe.example"], projectIds: ["p1"] });
  const jCool = store.claimNextJob()!;
  store.markSubmissionIntent(jCool.id);
  store.updateJob(jCool.id, { status: "live", resultUrl: "https://workable-recipe.example/tool/p1" });

  store.addSite("https://fresh-unexplored.example/submit");
  store.applySiteReport("fresh-unexplored.example", { status: "unexplored", linkType: "目录站收录" });
  store.addSite("https://paid-unexplored.example/submit");
  store.applySiteReport("paid-unexplored.example", { status: "unexplored", linkType: "目录站收录", attributes: { paid: true } });
  store.addSite("https://noentry-unexplored.example/");
  store.applySiteReport("noentry-unexplored.example", { status: "unexplored", linkType: "无提交入口" });

  const picked = store.pickSiteHostsForBatch({ notPostedFor: p2.id, statuses: ["workable", "unexplored"] }, 10);
  const idxWorkable = picked.indexOf("workable-recipe.example");
  const idxUnexplored = picked.indexOf("fresh-unexplored.example");
  assert.ok(idxWorkable >= 0 && idxUnexplored >= 0);
  assert.ok(idxWorkable < idxUnexplored, "workable site with active recipe must outrank unexplored even when in cross-project cooldown");
  assert.equal(picked.includes("paid-unexplored.example"), false, "paid unexplored site must be filtered out");
  assert.equal(picked.includes("noentry-unexplored.example"), false, "no_entry unexplored site must be filtered out");
});

test("expanded cross-project block isolation (login_failed/no_hyperlink/IP ban) and 2-consecutive-failure circuit breaker", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });
  const p3 = store.saveProject(null, { name: "Third", landingPageUrl: "https://third.example.com" });

  // 1) login_failed / no_hyperlink / 账号永久封禁 other 均应跨项目取消同站 queued 任务；但 captcha_unsolvable 不触碰
  for (const [host, blockCode, reason] of [
    ["sso-bad.example", "login_failed", "Discourse SSO login error"],
    ["nolink.example", "no_hyperlink", "内容已显示但没有超链接"],
    ["ipban.example", "other", "New registrations are not allowed from your IP address"],
  ] as const) {
    store.addSite(`https://${host}/`);
    store.createBatch({ name: `b-${host}`, kind: "publish", hosts: [host], projectIds: ["p1", p2.id] });
    const first = store.claimNextJob()!;
    store.applySiteReport(host, { status: "blocked", blockCode, blockReason: reason });
    const jobs = store.listJobs({ sourceHost: host, pageSize: 10 }).records;
    const sibling = jobs.find((j) => j.id !== first.id)!;
    assert.equal(sibling.status, "cancelled", `${host} (${blockCode}) must cancel sibling queued job`);
    store.updateJob(first.id, { status: "blocked", blockCode, reason });
  }

  // 2) captcha_unsolvable 不走跨项目强制取消（严守不改动验证码行为）
  store.addSite("https://cap-only.example/");
  store.createBatch({ name: "b-cap", kind: "publish", hosts: ["cap-only.example"], projectIds: ["p1", p2.id] });
  const cap1 = store.claimNextJob()!;
  store.applySiteReport("cap-only.example", { status: "blocked", blockCode: "captcha_unsolvable", blockReason: "Cloudflare challenge" });
  const capSibling = store.listJobs({ sourceHost: "cap-only.example", pageSize: 10 }).records.find((j) => j.id !== cap1.id)!;
  assert.equal(capSibling.status, "queued", "captcha_unsolvable must not alter existing sibling queueing");

  // 3) 连续 2 次 uncertain 熔断：第 1 次失败不误杀，第 2 次连续失败后自动取消第 3 个项目的 queued 任务并将站点标为 blocked
  store.addSite("https://flaky-editor.example/reply");
  store.applySiteReport("flaky-editor.example", { status: "workable", linkType: "论坛帖子外链" });
  store.createBatch({ name: "b-flaky", kind: "publish", hosts: ["flaky-editor.example"], projectIds: ["p1", p2.id, p3.id] });
  const f1 = store.claimNextJob()!;
  store.markSubmissionIntent(f1.id);
  store.updateJob(f1.id, { status: "uncertain", blockCode: "other", reason: "提交后未落库 #1" });
  // 仅 1 次失败时，p2 和 p3 仍应保持 queued，站点仍为 workable
  assert.equal(store.getSite("flaky-editor.example")?.status, "workable");
  const afterFirst = store.listJobs({ sourceHost: "flaky-editor.example", pageSize: 10 }).records;
  assert.equal(afterFirst.filter((j) => j.status === "queued").length, 2);

  const f2 = store.claimNextJob()!;
  assert.equal(f2.sourceHost, "flaky-editor.example");
  store.markSubmissionIntent(f2.id);
  store.updateJob(f2.id, { status: "uncertain", blockCode: "other", reason: "提交后未落库 #2" });
  // 连续 2 次失败后，p3 排队任务应自动取消且站点熔断为 blocked
  assert.equal(store.getSite("flaky-editor.example")?.status, "blocked");
  const afterSecond = store.listJobs({ sourceHost: "flaky-editor.example", pageSize: 10 }).records;
  const f3 = afterSecond.find((j) => j.id !== f1.id && j.id !== f2.id)!;
  assert.equal(f3.status, "cancelled", "3rd queued sibling job must be cancelled after 2 consecutive failures");
  assert.match(f3.reason ?? "", /连续 2 次/);
});

test("getStats four-bucket readiness counts and listSites({ readiness }) stay strictly consistent", () => {
  const { store } = setup();
  store.addSite("https://r-workable.example/");
  store.applySiteReport("r-workable.example", { status: "workable", linkType: "目录站收录" });
  store.addSite("https://r-fresh.example/");
  store.applySiteReport("r-fresh.example", { status: "unexplored", linkType: "目录站收录" });
  store.addSite("https://r-skip-noentry.example/");
  store.applySiteReport("r-skip-noentry.example", { status: "unexplored", linkType: "无提交入口" });
  store.addSite("https://r-skip-paid.example/");
  store.applySiteReport("r-skip-paid.example", { status: "unexplored", linkType: "目录站收录", attributes: { paid: true } });
  store.addSite("https://r-blocked.example/");
  store.applySiteReport("r-blocked.example", { status: "blocked", blockCode: "site_broken" });
  store.addSite("https://r-unsupported.example/");
  store.applySiteReport("r-unsupported.example", { status: "unsupported", blockCode: "paid" });

  const stats = store.getStats();
  assert.equal(stats.readySiteTotal, (stats.sites.workable ?? 0) + stats.freshSiteTotal);
  assert.equal(stats.excludedSiteTotal, stats.autoSkippedSiteTotal + stats.unusableSiteTotal);
  assert.equal(stats.readySiteTotal + stats.excludedSiteTotal, stats.siteTotal);

  assert.equal(store.listSites({ readiness: "ready", pageSize: 50 }).total, stats.readySiteTotal);
  assert.equal(store.listSites({ readiness: "fresh", pageSize: 50 }).total, stats.freshSiteTotal);
  assert.equal(store.listSites({ readiness: "auto_skipped", pageSize: 50 }).total, stats.autoSkippedSiteTotal);
  assert.equal(store.listSites({ readiness: "excluded", pageSize: 50 }).total, stats.excludedSiteTotal);

  assert.equal(store.getSite("r-fresh.example")?.autoSkip, false);
  assert.equal(store.getSite("r-skip-noentry.example")?.autoSkip, true);
  assert.equal(store.getSite("r-skip-paid.example")?.autoSkip, true);
});

test("每日已核实按真实待审或待核实转上线计数，包含快速核验与人工确认", () => {
  const { store, db } = setup();
  const hosts = ["fast", "manual", "human", "direct", "blocked", "draft"].map(name => name + ".example");
  for (const host of hosts) store.addSite(`https://${host}/`);
  store.createBatch({ name: "verified", kind: "publish", hosts, projectIds: ["p1"] });
  const jobs = store.listJobs({ projectIds: ["p1"] }).records;
  const [fast, manual, human, direct, blocked, draft] = hosts.map(host => jobs.find(j => j.sourceHost === host)!.id);
  store.updateJob(fast, { status: "submitted" });
  store.updateJob(fast, { status: "live" });
  store.updateJob(fast, { status: "uncertain" });
  store.updateJob(fast, { status: "live" });
  store.updateJob(manual, { status: "uncertain" });
  store.markLive(manual);
  store.updateJob(human, { status: "needs_human" });
  store.markLive(human);
  store.updateJob(direct, { status: "live" });
  for (const id of [blocked, draft]) {
    store.updateJob(id, { status: "submitted" });
    store.updateJob(id, { status: "live" });
  }
  db.run("INSERT INTO backlink_domain_blacklist (domain) VALUES (?)", [hosts[4]]);
  db.run("UPDATE lb_jobs SET kind='article', content_json=? WHERE id=?", [JSON.stringify({ publishMode: "draft" }), draft]);
  const { daily } = store.getDailyStats({ days: 7, projectId: "p1" });
  assert.equal(daily.at(-1)?.verified, 2);
  assert.equal(daily.at(-1)?.promoted, 0, "5 分钟转正口径不变");
  assert.equal(store.getDailyStats({ days: 7, projectId: "p2" }).daily.at(-1)?.verified, 0);
});

test("旧版上线事件按变更日分组，跨日可再计，人工确认只看最后一次状态", () => {
  const { store, db } = setup();
  store.createBatch({ name: "history", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const [a, b] = store.listJobs({ projectIds: ["p1"] }).records;
  const date = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  const event = (id: string, message: string, time = "16:00:00.000") => db.run(
    "INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,'info',?,?)", [id, message, `${date}T${time}Z`],
  );
  event(b.id, "人工确认链接已上线", "15:47:00.000");
  event(b.id, "状态：running → submitted", "15:48:00.000");
  event(b.id, "状态：submitted → needs_human", "15:49:00.000");
  event(b.id, "人工确认链接已上线", "15:50:00.000");
  event(a.id, "状态：submitted → live（公开核验通过）", "15:59:59.999");
  event(a.id, "状态：uncertain → live");
  event(b.id, "状态：running → uncertain（待核实）");
  event(b.id, "人工确认链接已上线");
  db.run("INSERT INTO lb_job_events (job_id,level,message,created_at,data_json) VALUES (?,'info','截断日志',?,'{')", [b.id, new Date().toISOString()]);
  const { daily } = store.getDailyStats({ days: 7, tzOffsetMinutes: -480 });
  const first = daily.findIndex(d => d.date === date);
  assert.equal(daily[first].verified, 1);
  assert.equal(daily[first + 1].verified, 2);
  assert.equal(daily[first + 1].live, 0, "历史核实不依赖当前任务状态或首次上线日期");
  assert.equal(store.getDailyStats({ days: 7, tzOffsetMinutes: 0 }).daily.find(d => d.date === date)?.verified, 2);
});

test("getDailyStats promoted/pending metrics and getPendingTrackSummary / listJobs({ trackMode }) stay accurate and exclude blacklist", () => {
  const { store, db } = setup();
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });
  const nowMs = Date.now();
  const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();

  // 准备 5 个站点：4 个正常站 + 1 个后续拉黑的站
  for (const host of ["instant.example", "promoted.example", "recheck.example", "stale.example", "blacklisted.example"]) {
    store.addSite(`https://${host}/submit`);
  }
  store.createBatch({
    name: "track-b1",
    kind: "publish",
    hosts: ["instant.example", "promoted.example", "recheck.example", "stale.example", "blacklisted.example"],
    projectIds: ["p1"],
  });
  store.createBatch({
    name: "track-b2",
    kind: "publish",
    hosts: ["recheck.example"],
    projectIds: [p2.id],
  });

  const p1Jobs = store.listJobs({ projectIds: ["p1"], pageSize: 20 }).records;
  const byHost = (h: string) => p1Jobs.find((j) => j.sourceHost === h)!;

  // 1) 即时上线：submitted_at 与 live_at 相差 30 秒（< 5 分钟，不算待审转正）
  const instant = byHost("instant.example");
  db.run("UPDATE lb_jobs SET status='live', submitted_at=?, live_at=?, updated_at=? WHERE id=?", [
    isoAgo(90_000),
    isoAgo(60_000),
    isoAgo(60_000),
    instant.id,
  ]);

  // 2) 待审转正：10 小时前提交，今天刚上线（600 分钟 >= 5 分钟，计入 promoted 与 avgPromoteHours）
  const promoted = byHost("promoted.example");
  db.run("UPDATE lb_jobs SET status='live', submitted_at=?, live_at=?, updated_at=? WHERE id=?", [
    isoAgo(10 * 3600_000),
    isoAgo(120_000),
    isoAgo(120_000),
    promoted.id,
  ]);

  // 3) 自动复查中（20 天前提交，超过 14 天统计窗口，但实时待审存量必须计入）：且已到期
  const recheck = byHost("recheck.example");
  db.run("UPDATE lb_jobs SET status='submitted', submitted_at=?, next_check_at=?, updated_at=? WHERE id=?", [
    isoAgo(20 * 86_400_000),
    isoAgo(60_000),
    isoAgo(20 * 86_400_000),
    recheck.id,
  ]);

  // 4) 超时未上线（next_check_at IS NULL）
  const stale = byHost("stale.example");
  db.run("UPDATE lb_jobs SET status='uncertain', submitted_at=?, next_check_at=NULL, updated_at=? WHERE id=?", [
    isoAgo(15 * 86_400_000),
    isoAgo(15 * 86_400_000),
    stale.id,
  ]);

  // 5) 黑名单站点（即便 status='live' 且转正，也必须被完全排除）
  const bl = byHost("blacklisted.example");
  db.run("UPDATE lb_jobs SET status='live', submitted_at=?, live_at=?, updated_at=? WHERE id=?", [
    isoAgo(6 * 3600_000),
    isoAgo(60_000),
    isoAgo(60_000),
    bl.id,
  ]);
  db.run("INSERT OR IGNORE INTO backlink_domain_blacklist (domain) VALUES ('blacklisted.example')");

  // p2 的一条自动复查中（未来才到期，不算 dueNow）
  const p2Job = store.listJobs({ projectIds: [p2.id], pageSize: 10 }).records[0];
  db.run("UPDATE lb_jobs SET status='submitted', submitted_at=?, next_check_at=?, updated_at=? WHERE id=?", [
    isoAgo(3600_000),
    new Date(nowMs + 3600_000).toISOString(),
    isoAgo(3600_000),
    p2Job.id,
  ]);

  const tzOffsetMinutes = new Date().getTimezoneOffset();
  const p1Stats = store.getDailyStats({ days: 14, projectId: "p1", tzOffsetMinutes });
  assert.equal(p1Stats.summary.todayLive, 2);
  assert.equal(p1Stats.summary.todayPromoted, 1);
  assert.equal(p1Stats.summary.rangePromoted, 1);
  assert.equal(p1Stats.summary.promotedLast7Days, 1);
  assert.equal(p1Stats.summary.pendingTotal, 2, "实时待审存量不受 14 天窗口截断");
  assert.equal(p1Stats.summary.pendingRechecking, 1);
  assert.equal(p1Stats.summary.pendingStale, 1);
  assert.equal(p1Stats.summary.avgPromoteHours, 10);
  assert.equal(p1Stats.daily.at(-1)?.promoted, 1);
  assert.equal(p1Stats.byProject[0]?.promoted, 1);

  const globalSummary = store.getPendingTrackSummary();
  assert.equal(globalSummary.promotedTotal, 1);
  assert.equal(globalSummary.promotedLast7Days, 1);
  assert.equal(globalSummary.liveTotal, 2);
  assert.equal(globalSummary.recheckingTotal, 2);
  assert.equal(globalSummary.staleTotal, 1);
  assert.equal(globalSummary.dueNow, 1);

  const p1Summary = store.getPendingTrackSummary("p1");
  assert.equal(p1Summary.promotedTotal, 1);
  assert.equal(p1Summary.liveTotal, 2);
  assert.equal(p1Summary.recheckingTotal, 1);
  assert.equal(p1Summary.staleTotal, 1);
  assert.equal(p1Summary.dueNow, 1);

  assert.equal(store.listJobs({ trackMode: "promoted", pageSize: 20 }).total, globalSummary.promotedTotal);
  assert.equal(store.listJobs({ trackMode: "live", pageSize: 20 }).total, globalSummary.liveTotal);
  assert.equal(store.listJobs({ trackMode: "rechecking", pageSize: 20 }).total, globalSummary.recheckingTotal);
  assert.equal(store.listJobs({ trackMode: "stale", pageSize: 20 }).total, globalSummary.staleTotal);
  assert.equal(store.listJobs({ trackMode: "rechecking", projectIds: ["p1"], sort: "next_check", pageSize: 20 }).total, 1);

  const todayKey = p1Stats.daily.at(-1)!.date;
  const todayLiveFromList = store.listJobs({
    kinds: ["publish", "article"],
    statuses: ["live"],
    projectIds: ["p1"],
    dateFrom: todayKey,
    dateTo: todayKey,
    tzOffsetMinutes,
    excludeBlacklist: true,
    pageSize: 50,
  });
  assert.equal(todayLiveFromList.total, p1Stats.summary.todayLive, "listJobs date range total must strictly match getDailyStats.summary.todayLive");
  const todayDofollow = store.listJobs({
    kinds: ["publish", "article"],
    statuses: ["live"],
    projectIds: ["p1"],
    linkRels: ["dofollow"],
    dateFrom: todayKey,
    dateTo: todayKey,
    tzOffsetMinutes,
    excludeBlacklist: true,
    pageSize: 50,
  }).total;
  const todayNonDofollow = store.listJobs({
    kinds: ["publish", "article"],
    statuses: ["live"],
    projectIds: ["p1"],
    linkRels: ["nofollow", "ugc", "sponsored", "__none"],
    dateFrom: todayKey,
    dateTo: todayKey,
    tzOffsetMinutes,
    excludeBlacklist: true,
    pageSize: 50,
  }).total;
  assert.equal(todayDofollow + todayNonDofollow, p1Stats.summary.todayLive, "dofollow + non-dofollow must sum exactly to todayLive");
});

test("a matching channel and eligible jobs after the first 250 candidates are reachable", () => {
  const { db, store } = setup();
  db.run(`INSERT INTO lb_batches VALUES ('b','b','explore','running','t','t');
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 251)
    INSERT INTO lb_jobs (id, batch_id, kind, source_host, entry_url, status, content_json, created_at, updated_at)
    SELECT 'j'||i, 'b','explore','host'||i||'.test','https://example.test','queued',
      CASE WHEN i <= 250 THEN '{"skipHuman":false}' END,'t','t' FROM ids`);
  assert.equal(store.claimNextJob({ channel: "ego_fast" })?.id, "j251");
  db.run("UPDATE lb_jobs SET status = 'queued'");
  const excludeJobIds = Array.from({ length: 250 }, (_, i) => "j" + (i + 1));
  assert.equal(store.claimNextJob({ excludeJobIds })?.id, "j251");
  assert.equal(store.claimNextJobs(10, { channel: "ego_interactive" }).length, 10);
});

test("bulk claim reserves same-host slots and respects the remaining daily quota", () => {
  const { store } = setup();
  store.saveProject("p1", { assets: { autoDailyPublish: true, dailyPublishLimit: 1, autoPublishStartHour: 0, autoPublishEndHour: 0 } });
  const hosts = ["blog.example.com", "dir.example.net"];
  store.createBatch({ name: "limited", kind: "publish", projectIds: ["p1"], hosts, skipHuman: true });
  assert.equal(store.claimNextJobs(10).length, 1);
  store.createBatch({ name: "shared", kind: "publish", projectIds: ["p2"], hosts, skipHuman: true });
  assert.equal(store.claimNextJobs(10).length, 1);
  const running = store.listJobs({ statuses: ["running"] }).records;
  assert.equal(new Set(running.map(j => j.sourceHost)).size, 2);
  assert.equal(new Set(running.map(j => j.projectId)).size, 2);
});

test("unknown HTTP post outcome never clears intent or requeues a settled job", () => {
  const { store } = setup();
  store.createBatch({ name: "HTTP", kind: "publish", projectIds: ["p1"], hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  const uncertain = store.requeueFromHttpDegrade(job.id, "连接中断");
  assert.equal(uncertain?.status, "uncertain");
  assert.ok(uncertain?.submissionIntentAt && uncertain.nextCheckAt);
  assert.equal(store.requeueFromHttpDegrade(job.id, "延迟回调", { confirmedRejected: true })?.status, "uncertain");
  assert.equal(store.claimNextJob(), null);
});

test("promoted filtering, pending summary and daily stats agree on 299999/300000/300001 milliseconds", () => {
  const { db, store } = setup();
  store.createBatch({ name: "boundary", kind: "publish", projectIds: ["p1"], hosts: ["dir.example.net"] });
  const job = store.claimNextJob()!;
  const submitted = new Date(Date.now() - 86_400_000);
  submitted.setUTCHours(1, 2, 0, 0);
  for (const elapsed of [299999, 300000, 300001]) {
    const live = new Date(+submitted + elapsed).toISOString();
    db.run("UPDATE lb_jobs SET status='live', submitted_at=?, live_at=?, updated_at=? WHERE id=?", [submitted.toISOString(), live, live, job.id]);
    const expected = Number(elapsed >= 300000);
    assert.equal(store.getPendingTrackSummary().promotedTotal, expected);
    assert.equal(store.listJobs({ trackMode: "promoted" }).total, expected);
    assert.equal(store.getDailyStats({ days: 7, tzOffsetMinutes: 0 }).summary.promotedLast7Days, expected);
  }
});

test("deep subdomains are excluded and unrelated tags do not opt into long-term publishing", () => {
  const { store, db } = setup();
  const host = "blog.example.com";
  store.applySiteReport(host, { status: "workable", linkType: "长期发文阵地" });
  const topic = store.tags.addSiteTag(host, { dimension: "topic", name: "艺术" });
  const longTerm = store.tags.addSiteTag(host, { dimension: "site_type", name: "长期发文阵地" });
  assert.deepEqual(store.listSiteHosts({ tags: [topic.id] }), []);
  assert.equal(store.countBatchSites({ tags: [topic.id] }).total, 0);
  assert.equal(store.countBatchSites({ tags: [longTerm.id] }).total, 1);
  assert.deepEqual(store.pickSiteHostsForBatch({ tags: [topic.id] }), []);
  assert.deepEqual(store.pickSiteHostsForBatch({ tags: [longTerm.id] }), [host]);
  assert.deepEqual(store.listSiteHosts({ tags: [longTerm.id] }), [host]);
  assert.deepEqual(store.listSiteHosts({ linkTypes: ["长期发文阵地"] }), [host]);
  store.addSite("https://x.y.z.bad.test/");
  store.addSite("https://notbad.test/");
  db.run("INSERT INTO backlink_domain_blacklist (domain) VALUES ('bad.test')");
  assert.deepEqual(store.listSiteHosts({ search: "bad.test" }), ["notbad.test"]);
});

test("startup repairs legacy queued submission intents without dispatching them", () => {
  const { db, store } = setup();
  store.createBatch({ name: "interrupted", kind: "publish", projectIds: ["p1"], hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  db.run("UPDATE lb_jobs SET status='queued' WHERE id=?", [job.id]);
  assert.equal(store.claimNextJob(), null);
  assert.deepEqual(store.recoverInterruptedDetails(), { count: 1, requeuedIds: [] });
  assert.equal(store.getJob(job.id)?.status, "uncertain");
  assert.ok(store.getJob(job.id)?.nextCheckAt);
  assert.equal(store.claimNextJobs(5).length, 0);
});

test("pickSiteHostsForBatch hard-excludes risky/spam/zombie sites while keeping healthy and unmeasured sites", () => {
  const { store } = setup();
  const capturedAt = new Date().toISOString();
  const candidates = [
    "healthy.example",
    "unmeasured.example",
    "high-spam.example",
    "zombie.example",
    "high-as-zero.example",
    "low-as-zero.example",
  ];
  for (const host of candidates) {
    store.addSite(`https://${host}/submit`);
    store.applySiteReport(host, { status: "workable", linkType: "目录站收录" });
  }
  store.updateSiteMetrics([
    { host: "healthy.example", authorityScore: 32, organicTraffic: 4500, organicKeywords: 220, backlinksCount: 900, database: "us", qualityFlags: [], capturedAt },
    { host: "zombie.example", authorityScore: 15, organicTraffic: 0, backlinksCount: 500, database: "us", qualityFlags: [], capturedAt },
    { host: "high-as-zero.example", authorityScore: 40, organicTraffic: 12, backlinksCount: 2000, database: "us", qualityFlags: [], capturedAt },
    { host: "low-as-zero.example", authorityScore: 4, organicTraffic: 0, backlinksCount: 10, database: "us", qualityFlags: [], capturedAt },
    { host: "high-spam.example", authorityScore: 28, organicTraffic: 800, backlinksCount: 500, database: "us", qualityFlags: [], capturedAt },
  ]);
  store.updateSiteSpamScores([
    { host: "healthy.example", spamScore: 10, capturedAt },
    { host: "high-spam.example", spamScore: 68, capturedAt },
  ]);

  // 自动挑站必须硬拦截高垃圾分、僵尸站、高权低流量、低权零流量站，只放行健康站与未查指标站
  const picked = store.pickSiteHostsForBatch({ statuses: ["workable"] }, 20);
  assert.deepEqual([...picked].sort(), ["healthy.example", "unmeasured.example"]);

  // 风险筛选视图应精确识别全部 4 个风险站
  const riskyOnly = store.listSites({ statuses: ["workable"], risky: "only" });
  assert.deepEqual(
    riskyOnly.records.map((s) => s.sourceHost).sort(),
    ["high-as-zero.example", "high-spam.example", "low-as-zero.example", "zombie.example"],
  );
  // 附赠的自然词数与垃圾分正确落库
  assert.equal(store.getSite("healthy.example")?.attributes.organicKeywords, 220);
  assert.equal(store.getSite("high-spam.example")?.attributes.spamScore, 68);
});

test("stopAllActiveBatches stops all matching batches, cancels queued jobs, preserves posted jobs, and isolates single project", () => {
  const { store } = setup();
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });
  store.addSite("https://s1.example.org/submit");
  store.addSite("https://s2.example.org/submit");
  store.addSite("https://s3.example.org/submit");
  store.applySiteReport("s1.example.org", { status: "workable" });
  store.applySiteReport("s2.example.org", { status: "workable" });
  store.applySiteReport("s3.example.org", { status: "workable" });

  const b1 = store.createBatch({ name: "p1-b1", kind: "publish", projectIds: ["p1"], hosts: ["s1.example.org", "s2.example.org"] });
  const b2 = store.createBatch({ name: "p2-b1", kind: "publish", projectIds: [p2.id], hosts: ["s3.example.org"] });
  // s1 已上线，绝不能被清空批次删除或改写
  const s1Job = store.listJobs({ batchId: b1.batch.id }).records.find((j) => j.sourceHost === "s1.example.org")!;
  store.updateJob(s1Job.id, { status: "live", resultUrl: "https://s1.example.org/item/1" });

  // 单项目清理只影响 p1，不影响 p2
  const p1Res = store.stopAllActiveBatches({ projectId: "p1", kinds: ["publish", "article"] });
  assert.equal(p1Res.stoppedBatches, 1);
  assert.equal(p1Res.cancelledQueued, 1);
  assert.equal(store.getBatch(b1.batch.id)?.status, "stopped");
  assert.equal(store.getBatch(b2.batch.id)?.status, "running");
  assert.equal(store.getJob(s1Job.id)?.status, "live");

  // 全部项目清理停掉剩余全部活跃批次
  const allRes = store.stopAllActiveBatches({ kinds: ["publish", "article"] });
  assert.equal(allRes.stoppedBatches, 1);
  assert.equal(allRes.cancelledQueued, 1);
  assert.equal(store.getBatch(b2.batch.id)?.status, "stopped");
});

test("mergeCloudSnapshot imports httpTemplates and respects updated_at ordering without losing local success counts", () => {
  const { store, db } = setup();
  store.mergeCloudSnapshot({
    serverTime: "2026-12-25T10:00:00.000Z",
    hasMoreSites: false,
    nextSiteOffset: null,
    hasMoreSiteTags: false,
    nextSiteTagOffset: null,
    sites: [],
    siteTags: [],
    playbooks: [],
    recipes: [],
    dimensions: [],
    tags: [],
    aliases: [],
    blacklist: [],
    httpTemplates: [
      {
        source_host: "wp-shared.example",
        kind: "wp_comment",
        status: "active",
        page_url: "https://wp-shared.example/hello-world/",
        endpoint_url: "https://wp-shared.example/wp-comments-post.php",
        method: "POST",
        payload_format: "form",
        field_map_json: JSON.stringify({ content: "comment", name: "author" }),
        static_fields_json: "{}",
        hidden_field_names_json: JSON.stringify(["comment_post_ID"]),
        success_hints_json: JSON.stringify(["awaiting moderation"]),
        content_format: "plain",
        success_count: 5,
        failure_count: 1,
        consecutive_failures: 0,
        last_used_at: "2026-12-25T09:00:00.000Z",
        created_at: "2026-12-24T00:00:00.000Z",
        updated_at: "2026-12-25T09:00:00.000Z",
      },
    ],
  });

  const imported = store.getHttpTemplate("wp-shared.example", true);
  assert.ok(imported);
  assert.equal(imported.kind, "wp_comment");
  assert.equal(imported.successCount, 5);

  // 本地较新时，旧的云端模板不得回退覆盖本地记录
  db.run("UPDATE lb_http_templates SET endpoint_url = 'https://wp-shared.example/v2', success_count = 9, updated_at = '2026-12-25T11:00:00.000Z' WHERE source_host = 'wp-shared.example'");
  store.mergeCloudSnapshot({
    serverTime: "2026-12-25T10:30:00.000Z",
    hasMoreSites: false,
    nextSiteOffset: null,
    hasMoreSiteTags: false,
    nextSiteTagOffset: null,
    sites: [],
    siteTags: [],
    playbooks: [],
    recipes: [],
    dimensions: [],
    tags: [],
    aliases: [],
    blacklist: [],
    httpTemplates: [
      {
        source_host: "wp-shared.example",
        kind: "wp_comment",
        status: "active",
        page_url: "https://wp-shared.example/hello-world/",
        endpoint_url: "https://wp-shared.example/old-endpoint",
        method: "POST",
        payload_format: "form",
        field_map_json: "{}",
        static_fields_json: "{}",
        hidden_field_names_json: "[]",
        success_hints_json: "[]",
        content_format: "plain",
        success_count: 2,
        failure_count: 0,
        consecutive_failures: 0,
        last_used_at: null,
        created_at: "2026-12-24T00:00:00.000Z",
        updated_at: "2026-12-25T10:00:00.000Z",
      },
    ],
  });
  const afterOlder = store.getHttpTemplate("wp-shared.example", true)!;
  assert.equal(afterOlder.endpointUrl, "https://wp-shared.example/v2");
  assert.equal(afterOlder.successCount, 9);

  // 云端更新版本到达时更新端点，同时保留较大的 success_count
  store.mergeCloudSnapshot({
    serverTime: "2026-12-25T12:00:00.000Z",
    hasMoreSites: false,
    nextSiteOffset: null,
    hasMoreSiteTags: false,
    nextSiteTagOffset: null,
    sites: [],
    siteTags: [],
    playbooks: [],
    recipes: [],
    dimensions: [],
    tags: [],
    aliases: [],
    blacklist: [],
    httpTemplates: [
      {
        source_host: "wp-shared.example",
        kind: "wp_comment",
        status: "active",
        page_url: "https://wp-shared.example/hello-world/",
        endpoint_url: "https://wp-shared.example/v3",
        method: "POST",
        payload_format: "form",
        field_map_json: "{}",
        static_fields_json: "{}",
        hidden_field_names_json: "[]",
        success_hints_json: "[]",
        content_format: "plain",
        success_count: 4,
        failure_count: 0,
        consecutive_failures: 0,
        last_used_at: "2026-12-25T12:00:00.000Z",
        created_at: "2026-12-24T00:00:00.000Z",
        updated_at: "2026-12-25T12:00:00.000Z",
      },
    ],
  });
  const afterNewer = store.getHttpTemplate("wp-shared.example", true)!;
  assert.equal(afterNewer.endpointUrl, "https://wp-shared.example/v3");
  assert.equal(afterNewer.successCount, 9);
});

test("mergeCloudSnapshot applies cloud purge tombstones for sites/playbooks/recipes/templates/tags while preserving local jobs", () => {
  const { store } = setup();
  store.addSite("https://bad-community.example/submit");
  store.savePlaybook("blog.example.com", { aiNotes: "clean v1", author: "ai" });
  store.savePlaybook("blog.example.com", { aiNotes: "bad v2", author: "ai" });
  const badTag = store.tags.addSiteTag("blog.example.com", { dimension: "topic", name: "恶意垃圾词" });
  store.saveHttpTemplate({
    sourceHost: "blog.example.com",
    kind: "wp_comment",
    pageUrl: "https://blog.example.com/post",
    endpointUrl: "https://blog.example.com/wp-comments-post.php",
    fieldMap: { comment: "content" },
  });
  store.createBatch({ name: "local-job", kind: "publish", hosts: ["bad-community.example"], projectIds: ["p1"] });

  store.mergeCloudSnapshot({
    serverTime: "2026-12-25T13:00:00.000Z",
    hasMoreSites: false,
    nextSiteOffset: null,
    hasMoreSiteTags: false,
    nextSiteTagOffset: null,
    sites: [],
    siteTags: [],
    playbooks: [],
    recipes: [],
    dimensions: [],
    tags: [],
    aliases: [],
    blacklist: [],
    tombstones: [
      { id: 1, entityType: "site", entityKey: "bad-community.example", payload: { sourceHost: "bad-community.example" }, purgedAt: "2026-12-25T13:00:00.000Z", reason: "purge" },
      { id: 2, entityType: "playbook", entityKey: "blog.example.com#v2", payload: { sourceHost: "blog.example.com", version: 2 }, purgedAt: "2026-12-25T13:00:00.000Z", reason: "purge" },
      { id: 3, entityType: "http_template", entityKey: "blog.example.com", payload: { sourceHost: "blog.example.com" }, purgedAt: "2026-12-25T13:00:00.000Z", reason: "purge" },
      { id: 4, entityType: "site_tag", entityKey: "blog.example.com|topic|恶意垃圾词", payload: { sourceHost: "blog.example.com", dimension: "topic", tagName: "恶意垃圾词" }, purgedAt: "2026-12-25T13:00:00.000Z", reason: "purge" },
      { id: 5, entityType: "tag", entityKey: `topic:${badTag.name}`, payload: { dimension: "topic", name: badTag.name, nameKey: badTag.name }, purgedAt: "2026-12-25T13:00:00.000Z", reason: "purge" },
    ],
  });

  assert.equal(store.getSite("bad-community.example"), null, "墓碑应删除垃圾共享站点");
  assert.equal(store.listJobs({ projectIds: ["p1"] }).total, 1, "墓碑清理绝不得误删本机历史任务");
  assert.equal(store.getPlaybook("blog.example.com")?.version, 1, "恶意笔记 v2 应被删除并回退到 v1");
  assert.equal(store.getHttpTemplate("blog.example.com", true), null, "恶意 HTTP 模板应被删除");
  assert.equal(store.tags.siteTags("blog.example.com").some((t) => t.name === "恶意垃圾词"), false, "恶意站点标签应被删除");
  assert.equal(store.tags.listTags().some((t) => t.name === "恶意垃圾词"), false, "孤立恶意词典标签应被删除");
});


test("批次包含完整 ID 清单，任务摘要保留目标快照和来源类型，查询不会改变领取顺序", () => {
  const { store, db } = setup();
  const target = "https://zeta.example/first";
  store.applySiteReport("blog.example.com", { linkType: "博客评论", status: "workable" });
  const first = store.createBatch({ name: "first", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], campaignGoal: { targetUrl: target } });
  const second = store.createBatch({ name: "second", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  assert.deepEqual(first.jobIds, store.batchJobIds(first.batch.id));
  const list = store.listJobs({ jobIds: first.jobIds });
  assert.equal(list.total, 1);
  assert.equal(list.records[0].targetUrl, target);
  assert.equal(list.records[0].linkType, "博客评论外链");
  assert.equal(store.getJob(first.jobIds[0])?.siteLinkType, "博客评论外链");
  assert.equal(store.listJobs({ jobIds: [...first.jobIds, ...second.jobIds], pageSize: 1 }).total, 2);
  store.setBatchStatus(second.batch.id, "paused");
  assert.deepEqual(store.queueCounts(), { queued: 2, queuedInRunningBatches: 1 });
  assert.equal(store.claimNextJob()?.id, first.jobIds[0]);
  db.close();
});
