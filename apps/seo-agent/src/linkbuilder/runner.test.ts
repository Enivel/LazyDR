import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./test-helpers.js";
import { LinkRunner } from "./runner.js";
import { GoogleSignedOutError } from "./google-auth.js";
import { ModelServiceError, ModelUnavailableError } from "./model.js";

test("single-site page op timeout never pauses global runner, cools down, and fails after 3 attempts", () => {
  const prevCooldown = process.env.PUBLISH_PAGE_TIMEOUT_COOLDOWN_MS;
  process.env.PUBLISH_PAGE_TIMEOUT_COOLDOWN_MS = "60000";
  try {
    const { store } = setup();
    store.createBatch({ name: "b", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
    const runner = new LinkRunner();
    (runner as unknown as { tick: () => Promise<void> }).tick = async () => {};
    runner.attachStoreForTest(store);
    runner.setEnabled(true);

    const job1 = store.claimNextJob()!;
    const job2 = store.claimNextJob()!;

    // 连续 4 次单站页面操作超时（覆盖不同站、不同 RPC 方法）都不应触发全局暂停
    runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_RPC_TIMEOUT(session.snapshot): The operation was aborted due to timeout"));
    assert.equal(runner.status().pausedKind, null);
    assert.equal(store.getJob(job1.id)?.status, "queued");

    // 冷却期内该任务不应被立刻重新认领，优先跳过
    const claimedWhileCooling = store.claimNextJob({ excludeJobIds: [job1.id] });
    assert.equal(claimedWhileCooling, null, "cooling job should be excluded from immediate re-claim");

    runner.handleJobError(store, job2, { cancelled: false }, new Error("EGO_RPC_TIMEOUT(session.pointerClick): The operation was aborted due to timeout"));
    assert.equal(runner.status().pausedKind, null);

    runner.handleJobError(store, job1, { cancelled: false }, new Error("The operation was aborted due to timeout"));
    assert.equal(runner.status().pausedKind, null);
    assert.equal(store.getJob(job1.id)?.status, "queued");

    // 同一任务第 3 次页面操作超时后标记为失败，停止无限重试，且仍不暂停全局队列
    runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_RPC_TIMEOUT(session.goto): The operation was aborted due to timeout"));
    assert.equal(runner.status().pausedKind, null);
    assert.equal(runner.status().enabled, true);
    assert.equal(store.getJob(job1.id)?.status, "failed");
    assert.match(store.getJob(job1.id)?.reason ?? "", /页面操作超时/);
  } finally {
    if (prevCooldown === undefined) delete process.env.PUBLISH_PAGE_TIMEOUT_COOLDOWN_MS;
    else process.env.PUBLISH_PAGE_TIMEOUT_COOLDOWN_MS = prevCooldown;
  }
});

test("real Ego session.create / pool busy timeouts pause after 3 consecutive errors and auto-recover via health probe", async () => {
  const prevDelays = process.env.PUBLISH_EGO_AUTO_RESUME_DELAYS_MS;
  const prevStable = process.env.PUBLISH_EGO_STABLE_WINDOW_MS;
  process.env.PUBLISH_EGO_AUTO_RESUME_DELAYS_MS = "50,100,150";
  process.env.PUBLISH_EGO_STABLE_WINDOW_MS = "60000";
  try {
    const { store } = setup();
    store.createBatch({ name: "b", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
    const runner = new LinkRunner();
    (runner as unknown as { tick: () => Promise<void> }).tick = async () => {};
    runner.attachStoreForTest(store);
    runner.setEnabled(true);

    const job1 = store.claimNextJob()!;
    const job2 = store.claimNextJob()!;

    // 连续 3 次真正的建窗超时 / 并发池繁忙触发自动暂停，并安排自动健康探测
    runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_RPC_TIMEOUT(session.create): The operation was aborted due to timeout"));
    assert.equal(runner.status().pausedKind, null);
    runner.handleJobError(store, job2, { cancelled: false }, new Error("EGO_POOL_BUSY: 当前 Ego 并发标签已达安全上限"));
    assert.equal(runner.status().pausedKind, null);
    runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_RPC_TIMEOUT(session.create): The operation was aborted due to timeout"));

    const paused = runner.status();
    assert.equal(paused.enabled, false);
    assert.equal(paused.pausedKind, "ego");
    assert.ok(paused.egoNextProbeAt && paused.egoNextProbeAt > Date.now() - 1000, "should schedule next health probe");

    // 首次探测仍繁忙：保持暂停并推迟下一次探测
    const firstTry = await runner.tryAutoRecoverEgo(async () => ({ ok: false, bridgeRunning: true, reason: "busy" }));
    assert.equal(firstTry, false);
    assert.equal(runner.status().pausedKind, "ego");
    assert.ok(runner.status().egoNextProbeAt !== null);

    // 探测通过：自动恢复调度
    const recovered = await runner.tryAutoRecoverEgo(async () => ({ ok: true, bridgeRunning: true }));
    assert.equal(recovered, true);
    assert.equal(runner.status().enabled, true);
    assert.equal(runner.status().pausedKind, null);
    assert.equal(runner.status().egoAutoResumeCount, 1);

    // 再触发 2 次自动恢复达到上限 3 次后，再次短时间内暂停则停止自动恢复
    for (let round = 0; round < 2; round++) {
      const hostA = `r${round}a.example.com`;
      const hostB = `r${round}b.example.com`;
      store.addSite(`https://${hostA}/`);
      store.addSite(`https://${hostB}/`);
      const batch = store.createBatch({ name: `r${round}`, kind: "explore", hosts: [hostA, hostB], projectIds: [] });
      const batchJobs = store.listJobs({ batchId: batch.batch.id }).records;
      const ja = store.claimNextJob({ onlyJobIds: [batchJobs[0].id] })!;
      const jb = store.claimNextJob({ onlyJobIds: [batchJobs[1].id] })!;
      runner.handleJobError(store, ja, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
      runner.handleJobError(store, jb, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
      runner.handleJobError(store, ja, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
      assert.equal(runner.status().pausedKind, "ego");
      const ok = await runner.tryAutoRecoverEgo(async () => ({ ok: true, bridgeRunning: true }));
      assert.equal(ok, true);
    }
    assert.equal(runner.status().egoAutoResumeCount, 3);

    // 第 4 次短时间内再触发建窗繁忙：应停止自动恢复，交由人工处理
    store.addSite("https://final-a.example.com/");
    store.addSite("https://final-b.example.com/");
    const finalBatch = store.createBatch({ name: "extra", kind: "explore", hosts: ["final-a.example.com", "final-b.example.com"], projectIds: [] });
    const finalJobs = store.listJobs({ batchId: finalBatch.batch.id }).records;
    const exploreJob1 = store.claimNextJob({ onlyJobIds: [finalJobs[0].id] })!;
    const exploreJob2 = store.claimNextJob({ onlyJobIds: [finalJobs[1].id] })!;
    runner.handleJobError(store, exploreJob1, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
    runner.handleJobError(store, exploreJob2, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
    runner.handleJobError(store, exploreJob1, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));

    assert.equal(runner.status().pausedKind, "ego");
    assert.equal(runner.status().egoNextProbeAt, null, "should stop auto-recovering after hitting max limit");
    assert.match(runner.status().pausedReason ?? "", /已停止自动恢复/);
  } finally {
    if (prevDelays === undefined) delete process.env.PUBLISH_EGO_AUTO_RESUME_DELAYS_MS;
    else process.env.PUBLISH_EGO_AUTO_RESUME_DELAYS_MS = prevDelays;
    if (prevStable === undefined) delete process.env.PUBLISH_EGO_STABLE_WINDOW_MS;
    else process.env.PUBLISH_EGO_STABLE_WINDOW_MS = prevStable;
  }
});

test("when Ego Lite has exited (bridgeRunning=false), auto-recover stops and never force-launches Ego", async () => {
  const { store } = setup();
  store.createBatch({ name: "b", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const runner = new LinkRunner();
  (runner as unknown as { tick: () => Promise<void> }).tick = async () => {};
  runner.attachStoreForTest(store);
  runner.setEnabled(true);

  const job1 = store.claimNextJob()!;
  const job2 = store.claimNextJob()!;

  runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
  runner.handleJobError(store, job2, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
  runner.handleJobError(store, job1, { cancelled: false }, new Error("EGO_POOL_BUSY: busy"));
  assert.equal(runner.status().pausedKind, "ego");
  assert.ok(runner.status().egoNextProbeAt !== null);

  const ok = await runner.tryAutoRecoverEgo(async () => ({ ok: false, bridgeRunning: false, reason: "bridge_stopped" }));
  assert.equal(ok, false);
  assert.equal(runner.status().enabled, false);
  assert.equal(runner.status().pausedKind, "ego");
  assert.equal(runner.status().egoNextProbeAt, null);
  assert.match(runner.status().pausedReason ?? "", /绝不强行拉起 Ego/);
});

test("late pool failures cannot override Google, balance or auth pauses", async () => {
  for (const kind of ["google", "balance", "auth"] as const) {
    const { store } = setup();
    const hosts = Array.from({ length: 4 }, (_, i) => "busy" + i + ".test");
    hosts.forEach((host) => store.addSite("https://" + host));
    store.createBatch({ name: "parallel", kind: "publish", hosts, projectIds: ["p1"] });
    const runner = new LinkRunner();
    Object.assign(runner, { tick: async () => {}, sweepZombieSpaces: async () => {} });
    runner.attachStoreForTest(store);
    runner.setEnabled(true);
    const [first, ...others] = store.claimNextJobs(4);
    const error = kind === "google" ? new GoogleSignedOutError("signed out") : new ModelUnavailableError(kind, "model unavailable");
    store.markSubmissionIntent(first.id);
    runner.handleJobError(store, first, { cancelled: false }, error);
    assert.equal(store.getJob(first.id)?.status, "uncertain");
    assert.ok(store.getJob(first.id)?.nextCheckAt);
    for (const job of others) runner.handleJobError(store, job, { cancelled: false }, new Error("EGO_POOL_BUSY"));
    assert.equal(runner.status().pausedKind, kind);
    assert.equal(await runner.tryAutoRecoverEgo(async () => ({ ok: true, bridgeRunning: true })), false);
    assert.equal(runner.status().enabled, false);
    if (kind === "google") {
      assert.equal(runner.setEnabled(true).enabled, false);
      assert.equal((await runner.afterGoogleLogin("signed_out")).resumed, false);
    } else {
      assert.equal(runner.setEnabled(true).pausedKind, "ego");
      assert.equal(await runner.tryAutoRecoverEgo(async () => ({ ok: true, bridgeRunning: true })), true);
    }
  }
});

test("manual pause during an in-flight Ego probe stays in effect", async () => {
  const { store } = setup();
  const runner = new LinkRunner();
  Object.assign(runner, { tick: async () => {}, sweepZombieSpaces: async () => {} });
  runner.attachStoreForTest(store);
  runner.setEnabled(true);
  (runner as unknown as { pauseEgo(cause: "busy", reason: string): void }).pauseEgo("busy", "busy");
  const recovered = await runner.tryAutoRecoverEgo(async () => {
    runner.setEnabled(false);
    return { ok: true, bridgeRunning: true };
  });
  assert.equal(recovered, false);
  assert.equal(runner.status().enabled, false);
});

function localHandoff() {
  const { store, db } = setup();
  const runner = new LinkRunner();
  Object.assign(runner, { tick: async () => {} });
  runner.attachStoreForTest(store);
  store.createBatch({ name: "人工交接", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const session = {
    currentUrl: async () => job.entryUrl,
    evalString: async () => null,
    bringToFront: async () => {},
    input: async (events: unknown[]) => ({ sent: events.length }),
  } as unknown as import("./ego-browser.js").IBrowserSession;
  runner["onSession"](job.id, session);
  const since = new Date().toISOString();
  const hint = { since, expiresAt: new Date(Date.now() + 60_000).toISOString(), kind: "captcha", instruction: "需要人工" };
  const waiting = runner["waitForHuman"](job.id, hint)!;
  store.updateJob(job.id, { status: "needs_human", content: { human: hint } });
  return { store, db, runner, session, since, id: job.id, waiting };
}

test("旧轮次的继续、放弃、仅核验和输入全部拒绝，桌面交接失败仍保留原等待", async () => {
  const { store, db, runner, session, since, id, waiting } = localHandoff();
  try {
    for (const action of ["continue", "abandon", "verify-only"] as const) {
      await assert.rejects(runner.answerHuman(store, id, { action, since: "old" }), /等待已结束/);
    }
    await assert.rejects(runner.jobInput(id, [], false, "old"), /等待已结束/);
    await assert.rejects(runner.handOffJob(id, "old"), /等待已结束/);
    await assert.rejects(runner.takeOverJob(id, "old"), /等待已结束/);
    await assert.rejects(runner.answerHuman(store, id, { action: "continue", requeue: true }), /等待已结束/);
    session.handOff = async () => { throw new Error("移交失败"); };
    await assert.rejects(runner.handOffJob(id, since), /移交失败/);
    assert.equal((await runner.liveInfo(id)).handedOff, false);
    session.handOff = async () => {};
    await runner.handOffJob(id, since);
    session.takeOver = async () => { throw new Error("恢复失败"); };
    await assert.rejects(runner.answerHuman(store, id, { action: "continue", since }), /恢复失败/);
    assert.equal((await runner.liveInfo(id)).handedOff, true);
    assert.deepEqual(runner.status().waiting, [id]);
    assert.deepEqual(runner.status().waitingRounds, [{ jobId: id, since }]);
    session.takeOver = async () => {};
    const response = await runner.answerHuman(store, id, { action: "continue", since });
    assert.equal("resumed" in response && response.resumed, true);
    assert.equal(await waiting, "resumed");
    assert.deepEqual(runner.status().waiting, []);
  } finally {
    runner["onSession"](id, null);
    db.close();
  }
});

test("会话退出清理定时器，旧继续不能静默重排，无现场仅显式重排且必须没有意图", async () => {
  for (const hasIntent of [false, true]) {
    const { store, db, runner, since, id, waiting } = localHandoff();
    runner["onSession"](id, null);
    assert.equal(await waiting, "resolved");
    assert.deepEqual(runner.status().waiting, []);
    if (hasIntent) db.run("UPDATE lb_jobs SET submission_intent_at=? WHERE id=?", [since, id]);
    store.recoverInterruptedDetails();
    await assert.rejects(runner.answerHuman(store, id, { action: "continue", since }), /等待已结束/);
    await assert.rejects(runner.answerHuman(store, id, { action: "continue" }), /等待已结束/);
    assert.equal(store.getJob(id)?.status, "needs_human");
    const request = runner.answerHuman(store, id, { action: "continue", requeue: true });
    if (hasIntent) {
      await assert.rejects(request, /提交意图/);
      assert.match(store.getJob(id)?.stage ?? "", /核验/);
    } else {
      assert.equal((await request).status, "queued");
    }
    db.close();
  }
});

test("人工仅核验原子落意图并关闭等待，无证据保持待核实，禁止普通重试", async () => {
  const { store, db, runner, since, id, waiting } = localHandoff();
  try {
    let flushed = false;
    Object.assign(store, { persistNow: () => {
      const saved = store.getJob(id)!;
      assert.ok(saved.submissionIntentAt);
      assert.equal(saved.content?.human, undefined);
      assert.equal(saved.status, "uncertain");
      flushed = true;
    } });
    const reported = await runner.answerHuman(store, id, { action: "verify-only", since });
    assert.equal(await waiting, "resolved");
    assert.ok(flushed);
    assert.deepEqual(runner.status().waiting, []);
    assert.equal(reported.content?.verifyOnly, true);
    assert.equal(reported.liveAt, null);
    assert.equal(store.dueVerifications(1)[0]?.id, id);
    assert.throws(() => store.retryJob(id), /不能重发/);
    assert.throws(() => store.requeueWithGuidance(id, {}), /确认未发出/);
    await assert.rejects(runner.answerHuman(store, id, { action: "continue", since }), /等待已结束/);
    const { verifyJob } = await import("./agent.js");
    await verifyJob(store, reported, undefined, async url => ({ found: false, checkedUrl: url }), null, {
      discoverListings: async () => [], boostJudgeModel: null,
    });
    assert.equal(store.getJob(id)?.status, "uncertain");
    assert.equal(store.getJob(id)?.submissionIntentAt, reported.submissionIntentAt);
  } finally {
    runner["onSession"](id, null);
    db.close();
  }
});

test("继续等待正在发送的人工输入，焦点变化或探测失败不会沿用旧字段", async () => {
  const { store, db, runner, session, since, id, waiting } = localHandoff();
  try {
    const entry = runner["sessions"].get(id)!;
    const click = [{ kind: "mouse", type: "mousePressed" }];
    session.evalString = async <T>() => ({ tag: "input", type: "text", role: "", name: "项目名", checked: null, url: "https://example.test/private" }) as T;
    await runner.jobInput(id, click, false, since);
    assert.equal(entry.lastFocus?.name, "项目名");
    assert.ok(!JSON.stringify(entry.humanTrace).includes("private"));
    await runner.jobInput(id, [{ kind: "key", type: "rawKeyDown", key: "Tab" }], false, since);
    assert.equal(entry.lastFocus, null);
    await runner.jobInput(id, click, false, since);
    session.evalString = async () => { throw new Error("探测失败"); };
    await runner.jobInput(id, click, false, since);
    assert.equal(entry.lastFocus, null);
    const events: string[] = [];
    session.input = async () => {
      await new Promise(resolve => setImmediate(resolve));
      events.push("input");
      return { sent: 1 };
    };
    session.takeOver = async () => { events.push("resume"); };
    await Promise.all([
      runner.jobInput(id, [{ kind: "key", type: "rawKeyDown", key: "Enter" }], false, since),
      runner.answerHuman(store, id, { action: "continue" }),
    ]);
    assert.deepEqual(events, ["input", "resume"]);
    assert.equal(await waiting, "resumed");
  } finally {
    runner["onSession"](id, null);
    db.close();
  }
});

test("等待到期从活动列表移除，旧计时器与请求不会影响同一任务的新一轮", async () => {
  const { store, db, runner, id, waiting, since } = localHandoff();
  try {
    runner.resumeHuman(id, "resolved");
    await waiting;
    const expired = { since: "2020-11-05T00:00:00.000Z", expiresAt: "2020-11-05T01:00:00.000Z", instruction: "过期" };
    const timeout = runner["waitForHuman"](id, expired);
    store.updateJob(id, { content: { human: expired } });
    assert.equal(await timeout, "timeout");
    assert.equal(store.attentionSummary().activeHuman, 0);
    assert.equal(store.listJobs({ attentionBucket: "active_human" }).total, 0);
    const fresh = { since: new Date(Date.parse(since) + 1).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), instruction: "新一轮" };
    const second = runner["waitForHuman"](id, fresh);
    store.updateJob(id, { content: { human: fresh } });
    await assert.rejects(runner.answerHuman(store, id, { since, action: "continue" }), /等待已结束/);
    assert.equal(store.attentionSummary().activeHuman, 1);
    await runner.answerHuman(store, id, { since: fresh.since, action: "abandon" });
    assert.equal(await second, "abandon");
    assert.equal(runner.status().waitingRounds.length, 0);
  } finally {
    runner["onSession"](id, null);
    db.close();
  }
});

test("手动提交排除探索和平台草稿，无目标文章即便已有网址也不直接判上线", async () => {
  const { db, store } = setup();
  store.createBatch({ name: "交接边界", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "needs_human", resultUrl: job.entryUrl });
  assert.throws(() => store.markManualSubmission(job.id), /探索/);
  db.run("UPDATE lb_jobs SET kind='article', content_json=json_object('publishMode','draft') WHERE id=?", [job.id]);
  assert.throws(() => store.markManualSubmission(job.id), /草稿/);
  assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
  db.run("UPDATE lb_jobs SET content_json=json_object('publishMode','publish') WHERE id=?", [job.id]);
  const pending = store.markManualSubmission(job.id);
  assert.equal(pending.nextCheckAt, null);
  assert.ok(pending.submissionIntentAt);
  const { verifyJob } = await import("./agent.js");
  await verifyJob(store, pending, null, async () => { throw new Error("没有核验目标时不应发起访问"); });
  assert.equal(store.getJob(job.id)?.status, "uncertain");
  assert.equal(store.getJob(job.id)?.liveAt, null);
  db.close();
});

test("ModelServiceError requeues with refunded attempts, cools down, and pauses after threshold without skipping jobs", () => {
  const prevThreshold = process.env.PUBLISH_MODEL_ERROR_PAUSE_THRESHOLD;
  const prevCooldown = process.env.PUBLISH_MODEL_ERROR_COOLDOWN_MS;
  process.env.PUBLISH_MODEL_ERROR_PAUSE_THRESHOLD = "3";
  process.env.PUBLISH_MODEL_ERROR_COOLDOWN_MS = "15000";
  try {
    const { store } = setup();
    store.createBatch({ name: "model-err", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
    const runner = new LinkRunner();
    Object.assign(runner, { tick: async () => {}, sweepZombieSpaces: async () => {} });
    runner.attachStoreForTest(store);
    runner.setEnabled(true);

    const job1 = store.claimNextJob()!;
    const job2 = store.claimNextJob()!;
    assert.equal(store.getJob(job1.id)?.attempts, 1);

    // 第 1、2 次模型调用失败：退回 queued、退还 attempts、不暂停
    runner.handleJobError(store, job1, { cancelled: false }, new ModelServiceError("模型调用失败（HTTP 403）：model not ticked", 403));
    assert.equal(store.getJob(job1.id)?.status, "queued");
    assert.equal(store.getJob(job1.id)?.attempts, 0);
    assert.equal(runner.status().pausedKind, null);
    assert.equal(runner.status().enabled, true);

    const claimedWhileCooling = store.claimNextJob({ excludeJobIds: [job1.id, job2.id] });
    assert.equal(claimedWhileCooling, null);

    runner.handleJobError(store, job2, { cancelled: false }, new ModelServiceError("模型请求失败：fetch failed"));
    assert.equal(store.getJob(job2.id)?.status, "queued");
    assert.equal(store.getJob(job2.id)?.attempts, 0);
    assert.equal(runner.status().pausedKind, null);

    // 第 3 次：放回 queued、退还 attempts，并触发全局暂停（pausedKind="model"）
    const job1Retry = store.claimNextJob({ onlyJobIds: [job1.id] })!;
    runner.handleJobError(store, job1Retry, { cancelled: false }, new ModelServiceError("模型调用失败（HTTP 403）：model not ticked", 403));
    assert.equal(store.getJob(job1.id)?.status, "queued");
    assert.equal(store.getJob(job1.id)?.attempts, 0);
    assert.equal(runner.status().enabled, false);
    assert.equal(runner.status().pausedKind, "model");
    assert.match(runner.status().pausedReason ?? "", /模型连续 3 次调用失败/);

    // 迟到的 EGO_POOL_BUSY 不能覆盖 model 暂停
    runner.handleJobError(store, job2, { cancelled: false }, new Error("EGO_POOL_BUSY"));
    assert.equal(runner.status().pausedKind, "model");

    // 已有提交意图的任务遇到模型失败必须转 uncertain，不得重新排队
    const job2Retry = store.claimNextJob({ onlyJobIds: [job2.id] })!;
    store.markSubmissionIntent(job2Retry.id);
    runner.handleJobError(store, job2Retry, { cancelled: false }, new ModelServiceError("模型调用失败（HTTP 500）", 500));
    assert.equal(store.getJob(job2.id)?.status, "uncertain");
    assert.ok(store.getJob(job2.id)?.nextCheckAt);

    // 手动恢复后解除 model 暂停并重置连续失败计数
    const resumed = runner.setEnabled(true);
    assert.equal(resumed.enabled, true);
    assert.equal(resumed.pausedKind, null);

    const job1Again = store.claimNextJob({ onlyJobIds: [job1.id] })!;
    runner.handleJobError(store, job1Again, { cancelled: false }, new ModelServiceError("模型调用失败（HTTP 503）", 503));
    assert.equal(runner.status().pausedKind, null, "consecutive counter should reset after resume");
    assert.equal(store.getJob(job1.id)?.status, "queued");
    assert.equal(store.getJob(job1.id)?.attempts, 0);
  } finally {
    if (prevThreshold === undefined) delete process.env.PUBLISH_MODEL_ERROR_PAUSE_THRESHOLD;
    else process.env.PUBLISH_MODEL_ERROR_PAUSE_THRESHOLD = prevThreshold;
    if (prevCooldown === undefined) delete process.env.PUBLISH_MODEL_ERROR_COOLDOWN_MS;
    else process.env.PUBLISH_MODEL_ERROR_COOLDOWN_MS = prevCooldown;
  }
});


test("Google 暂停仅在确认登录后解除，不重排有提交意图的任务，尊重手动暂停", async () => {
  for (const manualPause of [false, true]) {
    const { store, db } = setup();
    const runner = new LinkRunner();
    Object.assign(runner, { tick: async () => {} });
    runner.attachStoreForTest(store);
    runner.setEnabled(true);
    store.createBatch({ name: "session", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
    const [a, b] = store.claimNextJobs(2);
    runner.handleJobError(store, a, { cancelled: false }, new GoogleSignedOutError("signed out"));
    assert.equal(store.getJob(a.id)?.status, "queued");
    store.markSubmissionIntent(b.id);
    for (const job of [a, b]) store.updateJob(job.id, { status: "needs_human", reason: "专用浏览器没有登录 Google" });
    if (manualPause) runner.setEnabled(false);
    for (const state of ["signed_out", "unknown"] as const) {
      const response = await runner.afterGoogleLogin(state);
      assert.equal(response.resumed, false);
      assert.equal(response.requeued, 0);
      assert.equal(runner.status().pausedKind, "google");
      if (state === "unknown") assert.match(runner.status().pausedReason!, /无法确认/);
      assert.equal(store.getJob(a.id)?.status, "needs_human");
    }
    const ok = await runner.afterGoogleLogin("ok");
    assert.equal(ok.resumed, !manualPause);
    assert.equal(ok.requeued, 1);
    assert.equal(store.getJob(a.id)?.status, "queued");
    assert.equal(store.getJob(b.id)?.status, "needs_human");
    assert.ok(store.getJob(b.id)?.submissionIntentAt);
    db.close();
  }
});

test("已连接的空闲浏览器冷启动探测一次，网络失败不会误暂停，登录页才暂停", async t => {
  const { browserManager } = await import("./browser.js");
  const runner = new LinkRunner();
  const { store, db } = setup();
  Object.assign(runner, { tick: async () => {} });
  runner.attachStoreForTest(store);
  runner.setEnabled(true);
  const status = browserManager.status();
  t.mock.method(browserManager, "status", () => ({ ...status, launched: true, googleSession: "unknown" }));
  const probe = t.mock.method(browserManager, "checkGoogleSession", async () => { throw new Error("offline"); });
  await Promise.all([runner["keepGoogleAlive"](), runner["keepGoogleAlive"]()]);
  await runner["keepGoogleAlive"]();
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(runner.status().enabled, true);
  runner["lastGoogleCheck"] = 0;
  probe.mock.mockImplementation(async () => "signed_out" as const);
  await runner["keepGoogleAlive"]();
  assert.equal(runner.status().pausedKind, "google");
  runner["lastGoogleCheck"] = 0;
  await runner["keepGoogleAlive"]();
  assert.equal(probe.mock.callCount(), 2);
  db.close();
});

test("Ego 手动确认和恢复共用三态页面探测，过期的肯定结果不能覆盖退出状态", async () => {
  const { EgoBrowserManager } = await import("./ego-browser.js");
  const ego = new EgoBrowserManager();
  let calls = 0;
  Object.assign(ego["bridge"], { call: async (method: string) => {
    assert.ok(["finishManualLogin", "checkGoogleSession"].includes(method));
    calls++;
    if (calls === 1) throw new Error("timeout");
    return { state: "ok" };
  } });
  const failed = await ego.finishManualLogin();
  assert.equal(failed.googleSession, "unknown");
  assert.equal(failed.loggedIn, false);
  assert.equal((await ego.finishManualLogin()).loggedIn, true);
  const pending = ego.checkGoogleSession();
  ego.setGoogleSession("signed_out");
  assert.equal(await pending, "unknown");
  assert.equal(ego.status().googleSession, "signed_out");
  assert.deepEqual(await Promise.all([ego.checkGoogleSession(), ego.checkGoogleSession()]), ["ok", "ok"]);
  assert.equal(calls, 4);
  const outdated = ego.finishManualLogin();
  ego.setGoogleSession("ok");
  const receipt = await outdated;
  assert.equal(receipt.loggedIn, false);
  assert.equal(receipt.googleSession, "unknown");
});


test("空间快照必须同时匹配空间与会话，复用池列出全部关联任务且不绑定过期会话", async () => {
  const { inspectTaskSpaces } = await import("./ego-window-registry.mjs");
  const { store, db } = setup();
  const runner = new LinkRunner();
  runner.attachStoreForTest(store);
  const batch = store.createBatch({ name: "space", kind: "publish", hosts: ["blog.example.com", "dir.example.net"], projectIds: ["p1"] });
  const [a, b] = batch.jobIds;
  for (const [jobId, sessionId] of [[a, "first"], [b, "second"]]) {
    runner["onSession"](jobId, { spaceId: 77, sessionId } as import("./ego-browser.js").IBrowserSession);
  }
  const raw = { id: 77, name: "SEO · 任务 · stale.example · #7", createdBy: "agent", ownership: "agent" };
  const [space] = inspectTaskSpaces([raw], [{ spaceId: 77, sessionId: "second", kind: "task", createdAt: 5 }]).spaces;
  const view = runner.describeSpace(space);
  assert.equal(view.jobId, b);
  assert.equal(view.jobSourceHost, "dir.example.net");
  assert.equal(view.name, "SEO · 任务 · dir.example.net · #7");
  assert.equal(runner.describeSpace({ ...space, sessionId: "expired" }).jobId, null);
  assert.equal(runner.describeSpace({ ...space, spaceId: 78 }).jobId, null);
  assert.equal(runner.describeSpace({ ...space, managed: false }).jobId, null);
  const pool = runner.describeSpace({ ...space, kind: "pool", sessionId: null, sessionIds: ["first", "second"] });
  assert.deepEqual(pool.jobs.map(j => j.id), [a, b]);
  assert.equal(pool.jobId, null);
  runner["onSession"](a, null);
  runner["onSession"](b, null);
  db.close();
});

test("手动暂停的冷启动只探测已就绪浏览器，不改变调度状态和任务顺序", async t => {
  const { browserManager } = await import("./browser.js");
  const { store, db } = setup();
  const runner = new LinkRunner();
  runner.attachStoreForTest(store);
  runner.setEnabled(false);
  const batch = store.createBatch({ name: "cold", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const status = browserManager.status();
  let launched = false;
  t.mock.method(browserManager, "status", () => ({ ...status, launched, googleSession: "unknown" }));
  const probe = t.mock.method(browserManager, "checkGoogleSession", async () => "ok" as const);
  await runner["keepGoogleAlive"](true);
  assert.equal(probe.mock.callCount(), 0);
  launched = true;
  await runner["keepGoogleAlive"](true);
  await runner["keepGoogleAlive"]();
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(runner.status().enabled, false);
  assert.equal(store.getMeta("runner_enabled"), "0");
  assert.equal(store.getJob(batch.jobIds[0])?.status, "queued");
  db.close();
});
