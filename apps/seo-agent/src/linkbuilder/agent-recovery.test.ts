import test from "node:test";
import assert from "node:assert/strict";
import { auditUncertainJobs, drainBoostJudgments, isAuthOrRegisterContext, isIntermediateFormOrAuthUrl, runJob, shouldRollbackSubmissionIntent, verifyJob } from "./agent.js";
import type { IBrowserSession, Snapshot } from "./ego-browser.js";
import { setup } from "./test-helpers.js";

type ParsedEl = { ref: string; tag?: string; type?: string; name: string };
function parseModelElements(elements: Array<string | ParsedEl>): ParsedEl[] {
  return elements.map((item) => {
    if (typeof item !== "string") return item;
    const m = /^(\S+)\s+([a-z0-9_-]+)(?:\[([^\]]+)\])?(?:\s+"((?:\\.|[^"\\])*)")?/i.exec(item);
    const ref = m?.[1] ?? "";
    const tag = m?.[2] ?? "";
    const quals = (m?.[3] ?? "").split("/").filter(Boolean);
    const name = m?.[4] !== undefined ? (JSON.parse(`"${m[4]}"`) as string) : "";
    return { ref, tag, type: quals[0], name };
  });
}

type Ctx = { page: { url?: string; elements: ParsedEl[]; text: string; elementsUnchanged?: number }; history: Array<{ action: string; result: string }> };
function scripted(plan: Array<(ctx: Ctx) => Record<string, unknown>>) {
  let step = 0;
  let lastUrl = "";
  const knownByRef = new Map<string, ParsedEl>();
  return async (_system: string, user: string) => {
    const raw = JSON.parse(user) as Omit<Ctx, "page"> & { page: { url?: string; elements: Array<string | ParsedEl>; text: string; elementsUnchanged?: number } };
    const parsed = parseModelElements(raw.page.elements);
    const url = raw.page.url ?? "";
    if (!raw.page.elementsUnchanged || url !== lastUrl) knownByRef.clear();
    lastUrl = url;
    for (const el of parsed) knownByRef.set(el.ref, el);
    const ctx: Ctx = { ...raw, page: { ...raw.page, elements: [...knownByRef.values()] } };
    const fn = plan[step++];
    assert.ok(fn, `unexpected extra model step ${step}: ${JSON.stringify(ctx.history.slice(-3))}`);
    return { thought: `step ${step}`, action: fn(ctx) };
  };
}
const by = (name: string) => (ctx: Ctx) => {
  const found = ctx.page.elements.find((e) => e.name.toLowerCase().includes(name.toLowerCase()));
  assert.ok(found, `element matching "${name}" not found in ${JSON.stringify(ctx.page.elements)}`);
  return found.ref;
};

function createFakeSession(opts: {
  url: string;
  elements: Snapshot["elements"];
  onType?: (ref: string, text: string) => void;
  onClick?: (ref: string) => void;
  getPageText: () => string;
  getValidationErrors?: () => string[];
  getOverlays?: () => string[];
  hasPublishedLink?: () => boolean;
}): IBrowserSession {
  const typedMap = new Map<string, string>();
  return {
    extraAllowedUrls: new Set(),
    isAllowedUrl: () => true,
    goto: async () => {},
    settle: async () => {},
    snapshot: async () => ({
      pageId: 1,
      url: opts.url,
      title: "Test Page",
      pages: [{ id: 1, url: opts.url, title: "Test Page" }],
      text: opts.getPageText(),
      elements: opts.elements.map((e) => ({ ...e, value: typedMap.get(e.ref) ?? e.value })),
      dialogs: [],
      captchas: [],
      scroll: { y: 0, viewport: 800, height: 1200 },
    }),
    click: async (ref) => {
      opts.onClick?.(ref);
    },
    type: async (ref, text) => {
      typedMap.set(ref, text);
      opts.onType?.(ref, text);
    },
    fillPassword: async () => {},
    insertLinkedHtml: async () => "paste",
    select: async () => {},
    check: async () => {},
    press: async () => {},
    upload: async () => {},
    scroll: async () => {},
    switchTo: async () => {},
    findLink: async (targetUrl) => (opts.hasPublishedLink?.() ? { href: targetUrl, rel: "dofollow" } : null),
    countTexts: async () => [opts.hasPublishedLink?.() ? 1 : 0],
    pageText: async () => opts.getPageText(),
    currentUrl: async () => opts.url,
    wait: async () => {},
    bringToFront: async () => {},
    evalString: async <T = unknown>(expr: string): Promise<T> => {
      if (expr.includes("input:invalid")) {
        return (opts.getValidationErrors?.() ?? []) as T;
      }
      if (expr.includes("overlays")) {
        return { scrollY: 0, innerHeight: 800, scrollHeight: 1200, overlays: opts.getOverlays?.() ?? [] } as T;
      }
      if (expr.includes("document.body?.innerText")) {
        return opts.getPageText() as T;
      }
      // PAGE_SIGNATURE_JS or generic probe
      return `${opts.url}|${opts.getPageText()}` as T;
    },
    screenshot: async () => {},
    captureLinkScreenshot: async () => false,
    beginNetworkCapture: async () => {},
    collectSubmitNetwork: async () => [],
    googleSignIn: async () => ({ status: "failed", reason: "none" }),
    searchGmail: async () => [],
    close: async () => {},
  };
}

test("shouldRollbackSubmissionIntent rolls back on form validation errors only when no 2xx submit occurred", () => {
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: false,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "",
      validationErrors: ["字段「Description」校验未通过 [当前 12 字, 最少 50]：Please lengthen this text"],
    }),
    false,
    "without reliable capture the absence of a receipt is inconclusive",
  );

  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [{ method: "POST", url: "https://dir.test/api/submit", state: "ok", status: 200 } as never],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "",
      validationErrors: ["字段「Description」校验未通过"],
    }),
    false,
    "must NEVER roll back after a real 2xx submit response",
  );
});

test("form validation error probe detects minlength failure, unlocks submit intent, and succeeds on retry", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let descVal = "";
  let published = false;
  let rollbackFeedback = "";

  const session = createFakeSession({
    url: "https://blog.example.com/submit",
    elements: [
      { ref: "e1", tag: "input", type: "url", name: "Website", value: "", required: true },
      { ref: "e2", tag: "textarea", type: "textarea", name: "Description", value: "", required: true },
      { ref: "e3", tag: "button", type: "submit", name: "Submit Tool", value: "" },
    ],
    onType: (ref, text) => {
      if (ref === "e2") descVal = text;
    },
    onClick: (ref) => {
      if (ref === "e3" && descVal.length >= 40) published = true;
    },
    getPageText: () => (published ? "Submit Tool\nZeta published! https://zeta.example" : "Submit Tool"),
    getValidationErrors: () =>
      !published && descVal.length < 40
        ? [`字段「Description」校验未通过 [当前 ${descVal.length} 字, 最少 40]：Detailed Description must contain at least 40 characters`]
        : [],
    hasPublishedLink: () => published,
  });

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
      (ctx) => ({ type: "type", ref: by("Description")(ctx), text: "Too short" }),
      (ctx) => ({ type: "click", ref: by("Submit Tool")(ctx), purpose: "submit" }),
      (ctx) => {
        rollbackFeedback = ctx.history.at(-1)?.result ?? "";
        return {
          type: "type",
          ref: by("Description")(ctx),
          text: "Zeta is a comprehensive AI bookmark manager and knowledge hub built for fast research teams.",
        };
      },
      (ctx) => ({ type: "click", ref: by("Submit Tool")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "修正字数后提交成功", evidence: "Zeta published" }),
    ]),
    checkLink: async () => ({ found: true, checkedUrl: "https://blog.example.com/submit", rel: "dofollow" }),
  });

  assert.match(rollbackFeedback, /表单校验报错/, "first failed submit should surface structured form validation error");
  assert.match(rollbackFeedback, /已自动撤销提交锁定/, "submission lock should be safely unlocked for retry");
  assert.equal(store.getJob(job.id)!.status, "live", "job should recover and succeed after fixing field length");
});

test("stuck action guard intercepts 3rd identical non-progress click with DOM overlay diagnosis before 4-repeat abort", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let deadClicks = 0;
  let published = false;
  let interceptedMsg = "";

  const session = createFakeSession({
    url: "https://blog.example.com/thread/1",
    elements: [
      { ref: "e1", tag: "button", type: "button", name: "Dead Button", value: "" },
      { ref: "e2", tag: "textarea", type: "textarea", name: "Reply", value: "" },
      { ref: "e3", tag: "button", type: "submit", name: "Post Reply", value: "" },
    ],
    onClick: (ref) => {
      if (ref === "e1") deadClicks++;
      if (ref === "e3") published = true;
    },
    getPageText: () => (published ? "Forum\nZeta reply https://zeta.example" : "Forum"),
    getOverlays: () => ["Cookie Consent Notice - Accept All"],
    hasPublishedLink: () => published,
  });

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      (ctx) => ({ type: "click", ref: by("Dead Button")(ctx), purpose: "normal" }),
      (ctx) => ({ type: "click", ref: by("Dead Button")(ctx), purpose: "normal" }),
      (ctx) => ({ type: "click", ref: by("Dead Button")(ctx), purpose: "normal" }),
      (ctx) => {
        interceptedMsg = ctx.history.slice(-2).map((h) => h.result).join("\n");
        return { type: "type", ref: by("Reply")(ctx), text: "Helpful link: https://zeta.example" };
      },
      (ctx) => ({ type: "click", ref: by("Post Reply")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "换用回复框提交成功", evidence: "Zeta" }),
    ]),
    checkLink: async () => ({ found: true, checkedUrl: "https://blog.example.com/thread/1", rel: "ugc" }),
  });

  assert.equal(deadClicks, 2, "3rd repeated click must be intercepted BEFORE calling session.click");
  assert.match(interceptedMsg, /已拦截重复动作/, "3rd identical click should be intercepted");
  assert.match(interceptedMsg, /Cookie Consent Notice/, "intercept message should include real DOM overlay diagnosis");
  assert.equal(store.getJob(job.id)!.status, "live", "agent should pivot after intercept and finish successfully");
});

test("跳转、5xx、回执未返回或抓包异常时，无关的校验错误不得解除提交意图", async () => {
  for (const status of [302, 503, null, "failed"] as const) {
    const { store } = setup();
    store.createBatch({ name: "防止重发", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
    const job = store.claimNextJob()!;
    let clicks = 0;
    const session = createFakeSession({
      url: "https://blog.example.com/post",
      elements: [
        { ref: "e1", tag: "input", type: "url", name: "Website" },
        { ref: "e2", tag: "button", type: "submit", name: "Submit" },
      ],
      getPageText: () => "Form",
      getValidationErrors: () => ["订阅邮箱必填"],
      onClick: () => { clicks++; },
    });
    session.collectSubmitNetwork = async () => {
      if (status === "failed") throw new Error("抓包断连");
      return [{ method: "POST", status, state: status === null ? "pending" : status === 503 ? "error" : "ok", url: "https://blog.example.com/submit" } as never];
    };
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: scripted([
        (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
        (ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
        (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
        (ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
        () => ({ type: "finish", outcome: "blocked", reason: "结果未知", blockCode: "other" }),
      ]),
      checkLink: async (url) => ({ found: false, checkedUrl: url }),
    });
    assert.equal(clicks, 1, String(status));
    assert.ok(store.getJob(job.id)?.submissionIntentAt);
    assert.equal(store.getJob(job.id)?.status, "uncertain");
    assert.ok(store.getJob(job.id)?.nextCheckAt);
    if (status === 503) {
      const audit = await auditUncertainJobs(store, {
        checkLink: async (url) => ({ found: false, checkedUrl: url }),
        visionModel: async () => ({ verdict: "rejected", reason: "截图疑似有错误提示" }),
      });
      assert.equal(audit.clearedNotPosted, 0);
      assert.equal(audit.remaining, 1);
      assert.ok(store.getJob(job.id)?.submissionIntentAt);
    }
  }
});

test("套餐预览包含目标链接时，快速结单和回放都应转交核验，不付费、不重发、不学习虚假成果", async () => {
  for (const replay of [false, true]) {
    const { store } = setup();
    const host = "blog.example.com";
    const url = "https://blog.example.com/post";
    const preview = "Please choose a plan to complete your submission. Listing Preview | Free | Join the Waiting List";
    store.savePlaybook(host, { aiNotes: "填写评论后提交", author: "ai", changeNote: "测试" });
    if (replay) store.saveRecipe(host, {
      sourceJobId: "fixture", startUrl: url,
      steps: [
        { op: "type", target: { tag: "input", type: "text", name: "Comment", nth: 0 }, slot: "content", contentKey: "c1", format: "plain" },
        { op: "click", target: { tag: "button", type: "submit", name: "Submit", nth: 0 }, submit: true },
      ],
    });
    store.createBatch({ name: "预览", kind: "publish", hosts: [host], projectIds: ["p1"] });
    const job = store.claimNextJob()!;
    const clicks: string[] = [];
    const session = createFakeSession({
      url,
      elements: [
        { ref: "e1", tag: "input", type: "text", name: "Comment" },
        { ref: "e2", tag: "button", type: "submit", name: "Submit" },
        { ref: "e3", tag: "button", type: "button", name: "Add to cart" },
        { ref: "e4", tag: "button", type: replay ? "submit" : "button", name: "Join the Waiting List" },
      ],
      onClick: (ref) => { clicks.push(ref); },
      getPageText: () => clicks.length ? preview : "Submit",
      hasPublishedLink: () => clicks.length > 0,
    });
    session.collectSubmitNetwork = async () => [{ method: "POST", url, status: 200, state: "ok" } as never];
    let feedback = "";
    const agent = scripted([
      ...(!replay ? [
        (ctx: Ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "I found this comprehensive caching strategy very useful. https://zeta.example" }),
        (ctx: Ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
      ] : []),
      (ctx) => {
        feedback = ctx.history.map((entry) => entry.result).join(" ");
        return { type: "click", ref: by("Add to cart")(ctx) };
      },
      (ctx) => ({ type: "click", ref: by("Waiting List")(ctx), purpose: "normal" }),
      (ctx) => ({ type: "click", ref: by("Waiting List")(ctx), purpose: "normal" }),
      (ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "误判预览", evidence: preview }),
    ]);
    let generated = false;
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: async (system, user) => {
        if (replay && !generated) {
          generated = true;
          return { texts: [{ key: "c1", text: "A useful comparison of caching options for builders.", anchorText: "Zeta" }] };
        }
        return agent(system, user);
      },
      checkLink: async () => ({ checkedUrl: url, found: false }),
    });
    const done = store.getJob(job.id)!;
    assert.match(feedback, /套餐选择/);
    assert.deepEqual(clicks, replay ? ["e2"] : ["e2", "e4"], "免费普通控件可点击一次，表单提交始终走提交锁");
    assert.ok(done.submissionIntentAt);
    assert.equal(done.resultUrl, url);
    assert.ok(done.content?.publicationReview);
    assert.ok(done.nextCheckAt);
    assert.equal(done.status, "uncertain");
    assert.equal(done.linkRel, null);
    assert.equal(store.getHttpTemplate(host), null);
    if (replay) assert.equal(store.getRecipe(host)?.consecutiveFailures, 1);
    else assert.equal(store.getRecipe(host), null);
  }
});

test("回车提交可记录并回放，两个项目均须先持久化本次意图再触发一次按键", async () => {
  const { store } = setup();
  const url = "https://blog.example.com/post";
  for (const projectId of ["p1", "p2"]) {
    store.createBatch({ name: "回放", kind: "publish", hosts: ["blog.example.com"], projectIds: [projectId] });
    const job = store.claimNextJob()!;
    let presses = 0;
    let hadIntent = false;
    let payload = "";
    const session = createFakeSession({
      url, elements: [{ ref: "e1", tag: "input", name: "Comment", type: "text" }],
      getPageText: () => presses ? "Posted successfully" : "Comment",
      hasPublishedLink: () => presses > 0,
      onType: (_ref, value) => { payload = value; },
    });
    session.press = async () => {
      presses++;
      hadIntent = Boolean(store.getJob(job.id)?.submissionIntentAt);
    };
    const model = projectId === "p1" ? scripted([
      (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "This example explains different caching options. https://zeta.example" }),
      () => ({ type: "press", key: "Enter" }),
      () => ({ type: "finish", outcome: "submitted", evidence: "Posted successfully", reason: "已发送" }),
    ]) : async () => ({ texts: [{ key: "c1", text: "A useful comparison of caching options for builders.", anchorText: "Other" }] });
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session, model,
      checkLink: async () => ({ found: true, checkedUrl: url }),
    });
    assert.equal(presses, 1);
    assert.equal(hadIntent, true);
    assert.ok(payload.includes(store.getJobProject(job.id)!.landingPageUrl));
    assert.equal(store.getJob(job.id)?.status, "live");
    const step = store.getRecipe(job.sourceHost)?.steps.at(-1);
    assert.equal(step?.op, "press");
    assert.equal(step?.submit, true);
  }
});

test("引流模型慢响应不占发布会话，瞬时失败退避后能再次判定", async () => {
  const { store } = setup();
  store.createBatch({ name: "引流", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const url = "https://blog.example.com/post";
  let closed = false;
  let releasedBeforeJudge = false;
  let clicks = 0;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const session = createFakeSession({
    url,
    elements: [
      { ref: "e1", tag: "textarea", name: "Message", type: "textarea" },
      { ref: "e2", tag: "button", type: "submit", name: "Publish" },
    ],
    getPageText: () => clicks ? "Your article is published" : "Submit",
    hasPublishedLink: () => clicks > 0,
    onClick: () => { clicks++; },
  });
  session.close = async () => { closed = true; };
  const checkLink = async () => ({ checkedUrl: url, found: true, href: "https://zeta.example", pageTitle: "Zeta" });
  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session, checkLink,
    model: scripted([
      (ctx) => ({ type: "type", ref: by("Message")(ctx), text: "A helpful guide at https://zeta.example" }),
      (ctx) => ({ type: "click", ref: by("Publish")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "已发表", evidence: "Your article is published" }),
    ]),
    boostJudgeModel: async () => {
      releasedBeforeJudge = closed;
      await waiting;
      throw new Error("timeout");
    },
  });
  assert.ok(releasedBeforeJudge);
  assert.equal(store.getJob(job.id)?.status, "live");
  const stale = store.getJob(job.id)!;
  release();
  await drainBoostJudgments();
  const failed = store.getJob(job.id)!;
  assert.equal(failed.content?.boostEvaluatedUrl, undefined);
  assert.ok(failed.content?.boostRetry);
  let calls = 0;
  const retry = async () => {
    await verifyJob(store, stale, undefined, checkLink, null, {
      boostJudgeModel: async () => {
        calls++;
        return { capture: true, pageRole: "公开文章", reason: "文章含项目介绍" };
      },
    });
    await drainBoostJudgments();
  };
  await retry();
  assert.equal(calls, 0);
  store.updateJob(job.id, { content: { ...failed.content, boostRetry: { url, after: Date.now() - 1 } } });
  await retry();
  assert.equal(calls, 1);
  assert.equal(store.listBoostLinks("p1").records.length, 1);
  assert.equal(store.getJob(job.id)?.content?.boostEvaluatedUrl, url);
});

test("接管期间人工确认或重新排队后，旧会话关闭且不会改写新状态", async () => {
  for (const [action, expected] of [["live", "live"], ["not-posted", "cancelled"], ["retry", "queued"], ["site", "queued"], ["dismiss", "cancelled"]]) {
    const { store, db } = setup();
    store.createBatch({ name: "人工结单", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
    const job = store.claimNextJob()!;
    const session = createFakeSession({ url: job.entryUrl, elements: [], getPageText: () => "验证码" });
    let closed = false;
    session.close = async () => { closed = true; };
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: scripted([() => ({ type: "request_human", kind: "captcha", instruction: "输入图片验证码" })]),
      waitForHuman: () => new Promise<"resolved">((resolve, reject) => {
        setImmediate(() => {
          try {
            assert.equal(store.getJob(job.id)?.status, "needs_human");
            if (action === "live") store.markLive(job.id);
            if (action === "not-posted") store.markNotPosted(job.id);
            if (action === "retry") store.retryJob(job.id);
            if (action === "dismiss") store.dismissJob(job.id);
            if (action === "site") {
              const resumed: string[] = [];
              store.retrySiteJobs(job.sourceHost, id => resumed.push(id));
              assert.deepEqual(resumed, [job.id]);
            }
            resolve("resolved");
          } catch (error) { reject(error); }
        });
      }),
    });
    const updated = store.getJob(job.id)!;
    assert.equal(updated.status, expected);
    assert.equal((updated.content as { human?: unknown } | null)?.human, undefined);
    assert.equal(closed, true);
    db.close();
  }
});

test("同轮第四次人工请求不再占用等待名额，每轮等待均有独立开始和到期时间", async () => {
  const { store, db } = setup();
  store.createBatch({ name: "等待计时", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const starts = new Set<string>();
  let calls = 0;
  const session = createFakeSession({ url: job.entryUrl, elements: [], getPageText: () => "等待人工" });
  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted(Array.from({ length: 4 }, (_, index) => () => ({
      type: "request_human", kind: "other", instruction: "需要人工处理 " + (index + 1),
    }))),
    waitForHuman: async (_id, window) => {
      calls++;
      starts.add(window.since);
      assert.ok(Date.parse(window.expiresAt) > Date.parse(window.since));
      await Promise.resolve();
      assert.deepEqual(store.getJob(job.id)?.content?.human, window);
      return "continue" as const;
    },
  });
  assert.equal(calls, 3);
  assert.equal(starts.size, 3);
  assert.equal(store.getJob(job.id)?.content?.human, undefined);
  assert.match(store.getJob(job.id)?.reason ?? "", /多次请求人工/);
  db.close();
});

test("人工接管前以已落盘的提交意图为准，保留现场且不再执行提交后的点击兜底", async () => {
  const { store, db } = setup();
  store.createBatch({ name: "提交后交接", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const session = createFakeSession({ url: job.entryUrl, elements: [], getPageText: () => "等待人工" });
  let pointerClicks = 0;
  session.pointerClick = async () => { pointerClicks++; throw new Error("提交后不允许点击"); };
  let closed = false;
  session.close = async () => { closed = true; };
  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([() => {
      store.markSubmissionIntent(job.id);
      return { type: "request_human", kind: "other", instruction: "确认提交进度" };
    }]),
    waitForHuman: async () => {
      await Promise.resolve();
      const pending = store.getJob(job.id)!;
      assert.equal(pending.status, "needs_human");
      const updated = store.markManualSubmission(job.id);
      assert.equal(updated.submissionIntentAt, pending.submissionIntentAt);
      return "resolved" as const;
    },
  });
  assert.ok(closed);
  assert.equal(pointerClicks, 0);
  assert.ok(store.listEvents(job.id).some(event => event.message.includes("视觉点击跳过：该任务已提交过")));
  assert.equal(store.getJob(job.id)?.status, "uncertain");
  db.close();
});

test("shouldRollbackSubmissionIntent unlocks on hard reject or newly appeared login wall, without false rollback on static header or 2xx", () => {
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "Some unrelated lazy-loaded paragraph text",
      rejectHit: "Publishing...",
    }),
    true,
    "stuck Publishing... with 0 POST must roll back submission lock",
  );

  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "Sign Up | Already a member? Log In | Sign up with Google",
      rejectHit: "Sign up with Google",
    }),
    true,
    "newly appeared login modal with 0 POST must roll back submission lock",
  );

  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "Some unrelated dynamic widget update",
      rejectHit: "Sign in with Google",
    }),
    false,
    "static header Sign in with Google not newly added must not cause false rollback",
  );

  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [{ method: "POST", url: "https://blog.example.com/comment", state: "ok", status: 200 } as never],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "Publishing...",
      rejectHit: "Publishing...",
    }),
    false,
    "real 200 POST must never roll back even if Publishing... text is still present",
  );
});

test("超长文章省略中间段落时，未登录触发 Publishing... 会干净撤销提交锁并在自动登录后顺利发布", async () => {
  const { store, db } = setup();
  store.createBatch({ name: "长文回滚", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  const head = `${"Header intro sentence. ".repeat(220)}\n`;
  const omittedMiddle = "After a day full of activities, retreat to the comfort of our luxurious cabins.\n".repeat(60);
  const tailBase = `${"Footer ranch notes. ".repeat(120)}\nLog in to publish as a member\nPublish`;

  let loggedIn = false;
  let stuckPublishing = false;
  let published = false;
  let rollbackMsg = "";

  const fullText = () =>
    `${head}${omittedMiddle}${tailBase}${stuckPublishing ? "\nPublishing..." : ""}${published ? "\nDemo User\nZeta published https://zeta.example" : ""}`;
  const compactSnapText = () => {
    const body = fullText().replace(/\n{3,}/g, "\n\n").trim();
    return `${body.slice(0, 4500)}\n…（中间省略 ${body.length - 7000} 字）…\n${body.slice(-2500)}`;
  };

  const session = createFakeSession({
    url: "https://blog.example.com/post/ranch",
    elements: [
      { ref: "e1", tag: "div", type: "richtext", role: "textbox", name: "Rich text editor", value: "" },
      { ref: "e2", tag: "button", type: "submit", name: "Publish", value: "" },
      { ref: "e3", tag: "button", type: "button", name: "Sign up with Google", value: "" },
    ],
    onClick: (ref) => {
      if (ref === "e2") {
        if (!loggedIn) stuckPublishing = true;
        else {
          stuckPublishing = false;
          published = true;
        }
      }
    },
    getPageText: fullText,
    hasPublishedLink: () => published,
  });
  const origSnap = session.snapshot.bind(session);
  session.snapshot = async () => ({ ...(await origSnap()), text: compactSnapText() });
  session.googleSignIn = async () => {
    loggedIn = true;
    return { status: "ok", detail: "已通过 Google 账号 tester9f86@example.org 授权，执行了 2 个步骤" };
  };

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      (ctx) => ({ type: "paste_link", ref: by("Rich text editor")(ctx), text: "Helpful Zeta tool for photos", anchorText: "Zeta" }),
      (ctx) => ({ type: "click", ref: by("Publish")(ctx), purpose: "submit" }),
      (ctx) => {
        rollbackMsg = ctx.history.at(-1)?.result ?? "";
        return { type: "google_login", ref: by("Sign up with Google")(ctx) };
      },
      (ctx) => ({ type: "click", ref: by("Publish")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "登录后发布成功", evidence: "Zeta published" }),
    ]),
    checkLink: async () => ({ found: true, checkedUrl: "https://blog.example.com/post/ranch", rel: "dofollow" }),
  });

  assert.match(rollbackMsg, /已自动撤销提交锁定/, "unlogged submit on long page must roll back submission lock");
  assert.doesNotMatch(rollbackMsg, /After a day full of activities/, "omitted middle paragraphs must not pollute addedText diff");
  assert.match(rollbackMsg, /Publishing\.\.\./, "real Publishing... rejection signal should surface in rollback feedback");
  assert.equal(store.getJob(job.id)?.status, "live", "after unlocking and Google sign-in, retry submit should publish cleanly");
  db.close();
});

test("Google 登录成功次数与点错失败次数分开计数：1 次成功 + 1 次点错不会误封 google_login，但连续 2 次循环仍会拦截", async () => {
  const { store, db } = setup();
  store.createBatch({ name: "google计数", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let callNum = 0;
  const results: string[] = [];
  const session = createFakeSession({
    url: "https://blog.example.com/login",
    elements: [
      { ref: "e1", tag: "button", type: "button", name: "Continue with Google", value: "" },
      { ref: "e2", tag: "button", type: "button", name: "Wrong Button", value: "" },
    ],
    getPageText: () => "Log in",
  });
  session.googleSignIn = async (_email, ref) => {
    callNum++;
    if (ref === "e2") return { status: "failed", reason: "点击后没有出现 Google 登录窗口，可能点错了按钮" };
    return { status: "ok", detail: `已授权 #${callNum}` };
  };

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      (ctx) => ({ type: "google_login", ref: by("Continue with Google")(ctx) }),
      (ctx) => {
        results.push(ctx.history.at(-1)?.result ?? "");
        return { type: "google_login", ref: by("Wrong Button")(ctx) };
      },
      (ctx) => {
        results.push(ctx.history.at(-1)?.result ?? "");
        return { type: "google_login", ref: by("Continue with Google")(ctx) };
      },
      (ctx) => {
        results.push(ctx.history.at(-1)?.result ?? "");
        return { type: "google_login", ref: by("Continue with Google")(ctx) };
      },
      (ctx) => {
        results.push(ctx.history.slice(-2).map((h) => h.result).join("\n"));
        return { type: "finish", outcome: "blocked", blockCode: "login_failed", reason: "测试结束" };
      },
    ]),
  });

  assert.match(results[0], /已授权 #1/);
  assert.match(results[1], /没有出现 Google 登录窗口/);
  assert.match(results[2], /已授权 #3/, "1 ok + 1 misclick must NOT lock out google_login prematurely");
  assert.match(results[3], /已成功返回 2 次但仍未完成登录/, "2 ok bounces must still stop google_login loops");
  db.close();
});

test("shouldRollbackSubmissionIntent rolls back on 0-POST Publishing/validation even with noisy lazy text, but never on WP #comment anchor", () => {
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      beforeUrl: "https://blog.example.com/post-1",
      afterUrl: "https://blog.example.com/post-1",
      hasLink: false,
      textShown: false,
      addedText: "Lazy loaded section: we created a review of gear",
      rejectHit: "Publishing...",
    }),
    true,
  );
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: false,
      beforeUrl: "https://chapterbreak.net/2026/12/23/cowboy-feature/#respond",
      afterUrl: "https://chapterbreak.net/2026/12/23/cowboy-feature/#comment-203535",
      hasLink: false,
      textShown: false,
      addedText: "",
    }),
    false,
  );
});

test("isAuthOrRegisterContext recognizes /forum/register.php and Complete Registration", () => {
  assert.equal(isAuthOrRegisterContext("https://www.rctech.net/forum/register.php", { name: "Complete Registration" }), true);
  assert.equal(isAuthOrRegisterContext("https://example.com/login.php", { name: "Submit" }), true);
  assert.equal(isAuthOrRegisterContext("https://example.com/post-1", { name: "Complete Registration" }), true);
});

test("search form click and disabled submit diagnostics behave safely without recording submission intent", async () => {
  const { store, db } = setup();
  store.createBatch({ name: "search-and-disabled", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const session = createFakeSession({
    url: "https://blog.example.com/submit",
    elements: [
      { ref: "e1", tag: "button", type: "submit", name: "Search" },
      { ref: "e2", tag: "button", type: "submit", name: "Go" },
      { ref: "e3", tag: "button", type: "submit", name: "Submit Product", disabled: true },
    ],
    getPageText: () => "Submit form",
  });
  const baseEval = session.evalString.bind(session);
  session.evalString = async <T>(expr: string) => {
    if (expr.includes("closest(\"form\")")) return "https://blog.example.com/cgi-bin/search/search.pl" as T;
    if (expr.includes("必填未填/未勾选")) return ["必填未填/未勾选：「Newsletter Email」"] as T;
    return baseEval<T>(expr);
  };
  const results: string[] = [];
  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      () => ({ type: "click", ref: "e1", purpose: "submit" }),
      (ctx) => {
        results.push(ctx.history.at(-1)?.result ?? "");
        return { type: "click", ref: "e3", purpose: "submit" };
      },
      (ctx) => {
        results.push(ctx.history.at(-1)?.result ?? "");
        return { type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "测试结束" };
      },
    ]),
  });
  assert.match(results[0], /站内搜索表单/);
  assert.match(results[1], /disabled 禁用态/);
  assert.match(results[1], /Newsletter Email/);
  assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
  db.close();
});

test("settle promotes inherent platform topic_mismatch to site-level no_entry while keeping normal forums project-specific", async () => {
  const { store, db } = setup();
  store.addSite("https://papyrus.uservoice.com/");
  store.addSite("https://l-camera-forum.com/");
  store.createBatch({ name: "platform-no-entry", kind: "publish", hosts: ["papyrus.uservoice.com", "l-camera-forum.com"], projectIds: ["p1"] });

  const j1 = store.claimNextJob({ onlyJobIds: store.listJobs({ sourceHost: "papyrus.uservoice.com" }).records.map((r) => r.id) })!;
  await runJob(store, j1, { cancelled: () => false }, {
    newSession: async () => createFakeSession({ url: "https://papyrus.uservoice.com/", elements: [], getPageText: () => "UserVoice" }),
    model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "topic_mismatch", reason: "UserVoice 产品反馈板" })]),
  });
  assert.equal(store.getJob(j1.id)?.blockCode, "no_entry");
  assert.equal(store.getSite("papyrus.uservoice.com")?.status, "blocked");

  const j2 = store.claimNextJob({ onlyJobIds: store.listJobs({ sourceHost: "l-camera-forum.com" }).records.map((r) => r.id) })!;
  await runJob(store, j2, { cancelled: () => false }, {
    newSession: async () => createFakeSession({ url: "https://l-camera-forum.com/", elements: [], getPageText: () => "Leica Forum" }),
    model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "topic_mismatch", reason: "摄影论坛与当前工具无关" })]),
  });
  assert.equal(store.getJob(j2.id)?.blockCode, "topic_mismatch");
  assert.notEqual(store.getSite("l-camera-forum.com")?.status, "blocked");
  db.close();
});

test("isIntermediateFormOrAuthUrl distinguishes submit/edit pages from real public landing pages and finish rejects premature noindex_page", async () => {
  for (const url of [
    "https://openhunts.com/projects/submit",
    "https://repocloud.io/submitapp",
    "https://nxgntools.com/launches/new",
    "https://www.justsimple.tools/submit/form?plan=free_backlink",
    "https://wakelet.com/new-collection?parent=123",
    "https://experienceleaguecommunities.adobe.com/topic/new",
    "https://www.appropedia.org/User:Ethanbennett17?oldid=0&veaction=edit",
    "https://www.11880.marketing/firma-eintragen/",
    "https://admin.firmy.cz/add",
  ]) {
    assert.equal(isIntermediateFormOrAuthUrl(url), true, `expected intermediate: ${url}`);
  }
  for (const url of [
    "https://www.owler.com/company/draftsite",
    "https://speakerdeck.com/alicehayes40",
    "https://www.appropedia.org/User:Ethanbennett17",
    "https://zeta.example/blog/how-to-create-a-widget",
    "https://www.bluehillsranch.com/post/the-joy-of-family-bonding-on-a-texas-ranch-vacation",
  ]) {
    assert.equal(isIntermediateFormOrAuthUrl(url), false, `expected public landing page: ${url}`);
  }

  const { store, db } = setup();
  store.updateSite("blog.example.com", { entryUrl: "https://blog.example.com/projects/submit" });
  store.createBatch({ name: "noindex-guard", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let rejectFeedback = "";
  let published = false;
  const session = createFakeSession({
    url: "https://blog.example.com/projects/submit",
    elements: [
      { ref: "e1", tag: "input", type: "url", name: "Website", value: "" },
      { ref: "e2", tag: "button", type: "submit", name: "Submit", value: "" },
    ],
    onClick: (ref) => { if (ref === "e2") published = true; },
    getPageText: () => (published ? "Submitted https://zeta.example" : "Submit your tool"),
    hasPublishedLink: () => published,
  });

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async () => session,
    model: scripted([
      () => ({ type: "finish", outcome: "blocked", blockCode: "noindex_page", reason: "提交页 noindex" }),
      (ctx) => {
        rejectFeedback = ctx.history.at(-1)?.result ?? "";
        return { type: "type", ref: by("Website")(ctx), text: "https://zeta.example" };
      },
      (ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "已正常提交", evidence: "Submitted" }),
    ]),
    checkLink: async () => ({ found: true, checkedUrl: "https://blog.example.com/projects/submit", rel: "dofollow" }),
  });

  assert.match(rejectFeedback, /提交表单\/登录\/创建中间页/, "premature noindex_page on /projects/submit must be rejected");
  assert.equal(store.getJob(job.id)?.status, "live");
  db.close();
});

test("同一站点跨 3 个不同项目命中 topic_mismatch 且无历史成功记录时自动隔离为 unsupported，有历史成功记录则不隔离", async () => {
  const { store, db } = setup();
  db.run("INSERT INTO outreach_tasks VALUES ('p3','Project 3','Tool 3','https://p3.example.test',NULL,'active','2026-01-01 00:00:00','2026-01-01 00:00:00',NULL,NULL)");
  db.run("INSERT INTO outreach_tasks VALUES ('p4','Project 4','Tool 4','https://p4.example.test',NULL,'active','2026-01-01 00:00:00','2026-01-01 00:00:00',NULL,NULL)");
  store.addSite("https://niche.example.org/forum");

  for (const [idx, pid] of ["p1", "p2", "p3"].entries()) {
    store.createBatch({ name: `tm-${idx}`, kind: "publish", hosts: ["niche.example.org"], projectIds: [pid] });
    const job = store.claimNextJob()!;
    const session = createFakeSession({ url: job.entryUrl, elements: [], getPageText: () => "Niche forum" });
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "topic_mismatch", reason: "无关极小众论坛" })]),
    });
    if (idx < 2) {
      assert.notEqual(store.getSite("niche.example.org")?.status, "unsupported", `project #${idx + 1} must not isolate site yet`);
    }
  }
  assert.equal(store.getSite("niche.example.org")?.status, "unsupported", "3rd distinct project topic_mismatch with 0 successes must auto-isolate site");
  assert.match(store.getSite("niche.example.org")?.blockReason ?? "", /3 个不同项目/);

  // 反向验证：已有历史成功记录的站点，即使后续 3 个项目 topic_mismatch 也不得隔离
  store.addSite("https://worked.example.org/post");
  store.createBatch({ name: "ok-1", kind: "publish", hosts: ["worked.example.org"], projectIds: ["p1"] });
  const okJob = store.claimNextJob()!;
  store.updateJob(okJob.id, { status: "live", stage: "已上线" });
  for (const pid of ["p2", "p3", "p4"]) {
    store.createBatch({ name: `tm-w-${pid}`, kind: "publish", hosts: ["worked.example.org"], projectIds: [pid] });
    const job = store.claimNextJob()!;
    const session = createFakeSession({ url: job.entryUrl, elements: [], getPageText: () => "Worked blog" });
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "topic_mismatch", reason: "主题不符" })]),
    });
  }
  assert.notEqual(store.getSite("worked.example.org")?.status, "unsupported", "site with historical live link must not be auto-isolated");
  db.close();
});


test("无人值守覆盖 Google 账号不匹配、直接结束和人工登录请求，只影响当前任务", async () => {
  for (const mode of ["auto", "supervised", "intent", "finish", "request", "click", "replay", "signed-out"]) {
    const { store, db } = setup();
    store.createBatch({ name: "handoff", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: mode !== "supervised" });
    const job = store.claimNextJob()!;
    const name = mode === "click" ? "Sign in" : "Continue with Google";
    let clicks = 0;
    let authCalls = 0;
    if (mode === "replay") {
      store.saveRecipe(job.sourceHost, {
        sourceJobId: "fixture", startUrl: job.entryUrl,
        steps: [
          { op: "google_login", target: { tag: "button", type: "button", name, nth: 0 } },
          { op: "type", target: { tag: "input", type: "text", name: "Comment", nth: 0 }, slot: "content", contentKey: "c1" },
        ],
      });
    }
    const session = createFakeSession({
      url: job.entryUrl,
      elements: [{ ref: "e1", tag: "button", type: "button", name, value: "" }],
      getPageText: () => "Sign in",
      onClick: () => { clicks++; },
    });
    if (mode === "click") session.currentUrl = async () => clicks ? "https://accounts.google.com/fixture" : job.entryUrl;
    session.googleSignIn = async () => {
      authCalls++;
      if (mode === "intent") store.markSubmissionIntent(job.id);
      return { status: "needs_human", signedOut: mode === "signed-out", reason: "Google 账号列表中没有 fixture@example.test" };
    };
    const execute = () => runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      waitForHuman: () => { throw new Error("unexpected park"); },
      model: mode === "replay"
        ? async () => ({ texts: [{ key: "c1", text: "Synthetic comment for the fixture.", anchorText: "Example" }] })
        : scripted([() => {
            if (mode === "finish") return { type: "finish", outcome: "needs_human", reason: "Google 账号列表中没有 " };
            if (mode === "request") return { type: "request_human", kind: "login", instruction: "登录 Google fixture@example.test" };
            if (mode === "click") return { type: "click", ref: "e1", purpose: "normal" };
            return { type: "google_login", ref: "e1" };
          }]),
    });
    if (mode === "signed-out") {
      const { GoogleSignedOutError } = await import("./google-auth.js");
      await assert.rejects(execute(), GoogleSignedOutError);
      assert.equal(store.getJob(job.id)?.status, "running");
    } else {
      await execute();
      const updated = store.getJob(job.id)!;
      assert.equal(updated.status, mode === "supervised" ? "needs_human" : mode === "intent" ? "uncertain" : "blocked", mode + updated.reason);
      assert.match(updated.reason ?? "", /指定账号/, mode);
      assert.doesNotMatch(updated.reason ?? "", /fixture@|没有\s*$/);
      if (mode === "click" || mode === "replay") {
        assert.equal(clicks, mode === "click" ? 1 : 0);
        assert.equal(authCalls, 1);
        const events = store.listEvents(job.id).map(event => event.message).join("\n");
        if (mode === "replay") assert.match(events, /回放 1\/2/);
        assert.doesNotMatch(events, /fixture@example\.test/);
      }
      if (mode !== "supervised") assert.equal(updated.blockCode, "login_failed", mode);
      if (mode === "intent") assert.ok(updated.submissionIntentAt && updated.nextCheckAt);
      assert.notEqual(store.getSite(job.sourceHost)?.status, "blocked");
    }
    db.close();
  }
});
