import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { drainBoostJudgments, classifyCaptchaControl, CAPTCHA_MAX_REFRESHES, compactSnapshot, createTaskIdentity, detectInteractiveCaptcha, extractAndNormalizeActions, findGoogleLoginRef, findPendingSubmitButton, formatActionParseError, formatCompactElementLine, formatElementsForModel, formatEmailMessagesForModel, isAuthOrRegisterContext, isCloudflareChallenge, isContentFilterError, judgeBoostLinkCandidate, MAX_VISION_CLICKS, randomWesternDisplayName, resolvePublicProfileUrl, runJob, sanitizePasteLinkText, shouldAttachVerificationImage, shouldRollbackSubmissionIntent, verifyJob } from "./agent.js";
import { BrowserSession, chromeExecutable } from "./browser.js";
import { clickAtPoint } from "./click-scheme.js";
import { generateAttachmentFile } from "./doc-generator.js";
import { GoogleSignedOutError, OAUTH_APP_ERROR_TEXT } from "./google-auth.js";
import { mediaFilePath, saveUploadedMedia } from "./media.js";
import { buildThinkingPatch, ModelServiceError, ModelUnavailableError } from "./model.js";
import { describeTarget, RecipeRecorder, resolveTarget } from "./replay.js";
import { setup } from "./test-helpers.js";

const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
after(() => browser.close());

const PAGE = `<!doctype html><html><body><h1>Testing article</h1>
<form onsubmit="event.preventDefault();document.getElementById('done').textContent='Your comment is awaiting moderation'">
<label for="c">Comment</label><textarea id="c"></textarea><input name="url" placeholder="Website"><button type="submit">Post Comment</button></form>
<div id="done"></div></body></html>`;

async function newSession(domains: string[]) {
  const context = await browser.newContext();
  await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
  return new BrowserSession(context, await context.newPage(), domains);
}

type ParsedEl = { ref: string; tag?: string; type?: string; role?: string; name: string };
function parseModelElements(elements: Array<string | ParsedEl>): ParsedEl[] {
  return elements.map((item) => {
    if (typeof item !== "string") return item;
    const m = /^(\S+)\s+([a-z0-9_-]+)(?:\[([^\]]+)\])?(?:\s+"((?:\\.|[^"\\])*)")?/i.exec(item);
    const ref = m?.[1] ?? "";
    const tag = m?.[2] ?? "";
    const quals = (m?.[3] ?? "").split("/").filter(Boolean);
    const name = m?.[4] !== undefined ? (JSON.parse(`"${m[4]}"`) as string) : "";
    const role = quals.find((q) => ["option", "button", "link", "textbox", "combobox", "listbox", "checkbox", "radio", "dialog"].includes(q));
    return { ref, tag, type: quals[0], role, name };
  });
}

type Ctx = { page: { url?: string; elements: ParsedEl[]; text: string; elementsUnchanged?: number }; history: Array<{ action: string; result: string }> };
/** A scripted stand-in for the model: picks refs from the real snapshot (merging same-page incremental diffs), step by step. */
function scripted(plan: Array<(ctx: Ctx) => Record<string, unknown>>) {
  let step = 0;
  let lastUrl = "";
  const knownByRef = new Map<string, ParsedEl>();
  return async (_system: string, user: string) => {
    const raw = JSON.parse(user) as Omit<Ctx, "page"> & { page: { url?: string; elements: Array<string | ParsedEl>; text: string; elementsUnchanged?: number } };
    const parsed = parseModelElements(raw.page.elements);
    const url = raw.page.url ?? "";
    if (!raw.page.elementsUnchanged || url !== lastUrl) {
      knownByRef.clear();
    }
    lastUrl = url;
    for (const el of parsed) knownByRef.set(el.ref, el);
    const ctx: Ctx = { ...raw, page: { ...raw.page, elements: [...knownByRef.values()] } };
    const ref = (name: string) => ctx.page.elements.find((el) => el.name.includes(name))!.ref;
    return { thought: `step ${step}`, action: plan[Math.min(step++, plan.length - 1)]({ ...ctx, ref } as Ctx & { ref: typeof ref }) };
  };
}
const by = (name: string) => (ctx: { page: { elements: Array<string | ParsedEl> } }) =>
  parseModelElements(ctx.page.elements).find((el) => el.name.includes(name))!.ref;

test("publish job: types, auto-detects the submit click, verifies and learns", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Thoughtful comment about testing." }),
    (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
    (ctx) => ({ type: "click", ref: by("Post Comment")(ctx) }),
    (ctx) => {
      assert.match(ctx.page.text, /awaiting moderation/);
      return { type: "finish", outcome: "submitted", reason: "评论进入审核", evidence: "Your comment is awaiting moderation", resultUrl: "https://blog.example.com/post", linkType: "博客评论外链", attributes: { auth: "none", moderation: "pre_moderated", requiredFields: ["comment"] }, playbook: "## 流程\n1. 填写评论与 Website\n2. Post Comment" };
    },
  ]);
  const prompts: string[] = [];
  await runJob(store, job, { cancelled: () => false }, {
    model: async (system, user) => { prompts.push(system); return model(system, user); },
    newSession,
    checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow ugc", method: "http" }),
  });
  assert.match(prompts[0], /禁止抄录任何真实填写值、项目名、域名/);
  assert.match(prompts[0], /在 Website 填 \{landingUrl\}/);
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "live");
  assert.ok(done.submissionIntentAt, "submit click was recorded even without purpose=submit");
  const site = store.getSite("blog.example.com")!;
  assert.equal(site.status, "workable");
  assert.equal(site.attributes.linkRel, "ugc");
  assert.equal(site.attributes.moderation, "pre_moderated");
  assert.equal(store.getPlaybook("blog.example.com")?.author, "ai");
});

test("explore job is not allowed to submit content", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  let refused = "";
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "probe" }),
    (ctx) => ({ type: "click", ref: by("Post Comment")(ctx), purpose: "submit" }),
    (ctx) => { refused = ctx.history.at(-1)!.result; return { type: "finish", outcome: "explored", canPlaceLinks: true, reason: "评论区无需登录", linkType: "博客评论外链", playbook: "评论区无需登录" }; },
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession });
  assert.match(refused, /禁止提交/);
  assert.equal(store.getJob(job.id)!.status, "explored");
  assert.equal(store.getJob(job.id)!.submissionIntentAt, null);
  assert.equal(store.getSite("blog.example.com")!.status, "workable");
});

test("blocked outcome marks the site with a reason code; project-specific codes do not", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  let job = store.claimNextJob()!;
  await runJob(store, job, { cancelled: () => false }, { newSession, model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "missing_project_field", reason: "需要电话" })]) });
  assert.equal(store.getJob(job.id)!.status, "blocked");
  assert.equal(store.getSite("blog.example.com")!.status, "unexplored");
  store.retryJob(job.id);
  job = store.claimNextJob()!;
  await runJob(store, job, { cancelled: () => false }, { newSession, model: scripted([() => ({ type: "finish", outcome: "blocked", blockCode: "paid", reason: "收费 $50" })]) });
  const site = store.getSite("blog.example.com")!;
  assert.equal(site.status, "blocked");
  assert.equal(site.blockCode, "paid");
  assert.equal(site.blockReason, "收费 $50");
});

test("a success claim without a matching quote falls back to the real on-page moderation receipt", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Hello there, nice post." }),
    (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
    (ctx) => ({ type: "click", ref: by("Post Comment")(ctx), purpose: "submit" }),
    (ctx) => {
      assert.match(ctx.history.at(-1)!.result, /awaiting moderation/, "submit result reports new page text");
      return { type: "finish", outcome: "submitted", reason: "已发布", evidence: "Comment published successfully" };
    },
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession, checkLink: async (url) => ({ found: false, checkedUrl: url }) });
  const done = store.getJob(job.id)!;
  // 没有捕获到提交接口时，以页面真实出现的待审核回执为准：判为已提交（待审核），而不是采信模型编造的说法
  assert.equal(done.status, "submitted");
});

test("a failed submit request (4xx) overrides the model's success claim and does not block the site", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let rejection = "";
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Hello there, nice post." }),
    (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
    (ctx) => ({ type: "click", ref: by("Post Comment")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "评论已进入审核", evidence: "Your comment is awaiting moderation" }),
    (ctx) => {
      rejection = ctx.history.at(-1)!.result;
      return { type: "finish", outcome: "submitted", reason: "评论已进入审核", evidence: "Your comment is awaiting moderation" };
    },
  ]);
  const failingSession = async (domains: string[]) => {
    const session = await newSession(domains);
    session.collectSubmitNetwork = async () => [
      {
        method: "POST", url: "https://blog.example.com/wp-comments-post.php", resourceType: "fetch", payloadFormat: "form",
        fieldKeys: ["comment", "url"], hasCsrfOrNonce: false, hasCaptchaField: false,
        status: 422, mimeType: "text/html", state: "ok", errorText: "", responsePreview: "Error: spam detected",
      },
    ];
    return session;
  };
  await runJob(store, job, { cancelled: () => false }, { model, newSession: failingSession, checkLink: async (url) => ({ found: false, checkedUrl: url }) });
  assert.match(rejection, /提交接口返回失败/, "the first success claim is pushed back with the failed receipt");
  const done = store.getJob(job.id)!;
  // 已记录提交意图的任务按规则不能直接判死，只进入待核实；带原因码，批量核验会按「明确未发出」释放
  assert.equal(done.status, "uncertain");
  assert.equal(done.blockCode, "other");
  assert.match(done.reason ?? "", /^提交请求失败（POST blog\.example\.com\/wp-comments-post\.php → 422）/);
  assert.notEqual(store.getSite("blog.example.com")!.status, "blocked", "a failed request belongs to this job, not the whole site");
});

/** A forum whose reply box renders either as plain text or as HTML, like real sites do. */
function forum(render: "text" | "html") {
  const body = `<!doctype html><html><body><h1>Topic</h1><div id="replies"></div>
<form onsubmit="event.preventDefault();const d=document.createElement('p');d.${render === "html" ? "innerHTML" : "textContent"}=document.getElementById('m').value;document.getElementById('replies').append(d)">
<label for="m">Message</label><textarea id="m"></textarea><button type="submit">Reply</button></form></body></html>`;
  return async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
}
const reply = "Great breakdown of the topic, the second point about caching really helped me. ";

test("plain-text URL that does not become a hyperlink is detected and recorded", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let feedback = "";
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}https://zeta.example` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    (ctx) => { feedback = ctx.history.at(-1)!.result; return { type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }; },
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("text"), checkLink: async (url) => ({ found: false, checkedUrl: url }) });
  assert.match(feedback, /没有生成可点击的超链接/);
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "blocked");
  assert.equal(done.blockCode, "no_hyperlink");
});

test("HTML anchor in a plain textarea becomes a link and its rel is recorded", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example" rel="nofollow">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow" }) });
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "live");
  assert.equal(done.linkRel, "nofollow");
});

test("public check that finds our text without a link marks no_hyperlink and notes the playbook", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, { status: "submitted", resultUrl: "https://blog.example.com/t", content: { fields: { Message: `${reply}https://zeta.example` } } });
  await verifyJob(store, store.getJob(job.id)!, undefined, async (url, _landing, snippets) => ({ found: false, checkedUrl: url, textFound: Boolean(snippets?.length) }));
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "blocked");
  assert.equal(done.blockCode, "no_hyperlink");
  assert.match(store.getPlaybook("blog.example.com")!.aiNotes, /纯文本网址/);
});

test("a success claim before any submit click is pushed back to the model", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let pushedBack = "";
  const model = scripted([
    () => ({ type: "finish", outcome: "submitted", reason: "旧回复已在页面上" }),
    (ctx) => { pushedBack = ctx.history.at(-1)!.result; return { type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }; },
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
  assert.match(pushedBack, /还没有点击过提交/);
  assert.equal(store.getJob(job.id)!.status, "live");
  assert.equal(store.getJob(job.id)!.linkRel, "dofollow");
});

test("a link format that already failed cannot be submitted again", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let refused = "";
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}https://zeta.example` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `Another try ${reply}https://zeta.example` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    (ctx) => { refused = ctx.history.at(-1)!.result; return { type: "finish", outcome: "blocked", blockCode: "no_hyperlink", reason: "纯文本" }; },
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("text") });
  assert.match(refused, /纯文本网址」在本站已经证明不会生成超链接/);
  assert.equal(store.getJob(job.id)!.blockCode, "no_hyperlink");
});

test("model context puts stable fields first, trims the page and records token usage", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  const prompts: string[] = [];
  let step = 0;
  const model = async (_system: string, user: string, options?: { onUsage?: (u: { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number }) => void }) => {
    prompts.push(user);
    options?.onUsage?.({ cacheHitTokens: 900, cacheMissTokens: 100, outputTokens: 50 });
    return step++ === 0 ? { action: { type: "note", text: "评论区在底部" } } : { action: { type: "finish", outcome: "explored", canPlaceLinks: true, reason: "ok" } };
  };
  await runJob(store, job, { cancelled: () => false }, { model, newSession });
  const keys0 = Object.keys(JSON.parse(prompts[0]));
  const keys1 = Object.keys(JSON.parse(prompts[1]));
  assert.ok(keys0.indexOf("history") < keys0.indexOf("account"), "append-only history must come before mutable account/notes/filled");
  assert.ok(keys1.indexOf("history") < keys1.indexOf("notes"), "mutable notes must stay after history to preserve prefix cache");
  assert.deepEqual(keys0.slice(-2), ["task", "page"], "per-step task/page come last for prefix caching");
  // 验证前缀缓存不变量：step 1 记了 note 后，step 2 发给模型在 `"history":` 之前的所有字节必须与 step 1 完全相同
  const prefix0 = prompts[0].slice(0, prompts[0].indexOf('"history":'));
  const prefix1 = prompts[1].slice(0, prompts[1].indexOf('"history":'));
  assert.equal(prefix1, prefix0, "static prefix before history must stay byte-identical across steps");
  assert.match(JSON.parse(prompts[1]).page.text, /与上一步相同/);
  const usage = store.usage({ jobId: job.id });
  assert.equal(usage.calls, 2);
  assert.equal(usage.cacheHitRate, 0.9);
});

/** Model stand-in that separates content generation from agent steps and counts both. */
function replayModel(plan: Array<(ctx: Ctx) => Record<string, unknown>>) {
  const agent = scripted(plan);
  const calls = { agent: 0, content: 0 };
  const model = async (system: string, user: string) => {
    if (system.startsWith("你为一个外链发布流程写正文")) {
      calls.content++;
      const slots = (JSON.parse(user) as { slots: Array<{ key: string }> }).slots;
      return { texts: slots.map((slot) => ({ key: slot.key, text: "Really clear explanation, the part about caching helped me think about my own setup.", anchorText: "Other" })) };
    }
    calls.agent++;
    return agent(system, user);
  };
  return { model, calls };
}

test("a successful publish becomes a recipe that the next project replays with a single model call", async () => {
  const { store } = setup();
  // Project 1: the agent finds its own way and the result is recorded.
  store.createBatch({ name: "t1", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const first = store.claimNextJob()!;
  const model1 = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
  ]);
  await runJob(store, first, { cancelled: () => false }, { model: model1, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
  const recipe = store.getRecipe("blog.example.com")!;
  assert.ok(recipe, "recipe saved after a confirmed hyperlink");
  assert.deepEqual(recipe.steps.map((step) => [step.op, step.slot ?? null]), [["type", "content"], ["click", null]]);
  assert.equal(recipe.steps[0].format, "html");

  // Project 2: replay. The agent must not be asked anything; only the content is generated.
  store.createBatch({ name: "t2", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const second = store.claimNextJob()!;
  const { model, calls } = replayModel([() => { throw new Error("agent should not be called"); }]);
  await runJob(store, second, { cancelled: () => false }, { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow" }) });
  assert.deepEqual(calls, { agent: 0, content: 1 });
  const done = store.getJob(second.id)!;
  assert.equal(done.status, "live");
  assert.equal(done.linkRel, "nofollow");
  assert.match(JSON.stringify(done.content), /"completed":true/);
  assert.equal(store.getRecipe("blog.example.com")!.successCount, 2);
  const fields = (done.content as { fields: Record<string, string> }).fields;
  assert.match(Object.values(fields)[0], /https:\/\/other\.example/, "the new project's link, not the old one");
  assert.doesNotMatch(Object.values(fields)[0], /zeta\.example/);
});

test("a replay that cannot find its form hands over to the agent, and repeated handovers retire the recipe", async () => {
  const { store } = setup();
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/post", sourceJobId: "x",
    steps: [{ op: "type", target: { tag: "textarea", name: "Nonexistent field", nth: 0 }, slot: "content", format: "html", example: "x", contentKey: "c1" }, { op: "click", target: { tag: "button", name: "Reply", nth: 0 }, submit: true }],
  });
  const run = async (batch: string, projectId: string) => {
    store.createBatch({ name: batch, kind: "publish", hosts: ["blog.example.com"], projectIds: [projectId] });
    const job = store.claimNextJob()!;
    const { model, calls } = replayModel([
      (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://other.example">Other</a>` }),
      (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
      () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
    ]);
    await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
    return { job: store.getJob(job.id)!, calls };
  };
  const first = await run("a", "p2");
  assert.equal(first.job.status, "live", "the agent finished the job after the handover");
  assert.ok(first.calls.agent >= 2);
  assert.match(JSON.stringify(first.job.content), /handedOver/);
  const fresh = store.getRecipe("blog.example.com")!;
  assert.equal(fresh.sourceJobId, first.job.id, "the agent's confirmed path replaced the broken recipe");
  assert.equal(fresh.steps[0].target?.name, "Message");
});

test("a recipe is skipped when human guidance is newer than it", async () => {
  const { store } = setup();
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/post", sourceJobId: "x",
    steps: [{ op: "type", target: { tag: "textarea", name: "Message", nth: 0 }, slot: "content", format: "html", example: "x", contentKey: "c1" }, { op: "click", target: { tag: "button", name: "Reply", nth: 0 }, submit: true }],
  });
  store.savePlaybook("blog.example.com", { humanGuidance: "这个站现在要先登录", author: "human" });
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const job = store.claimNextJob()!;
  const { model, calls } = replayModel([() => ({ type: "finish", outcome: "blocked", blockCode: "login_failed", reason: "需要登录" })]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html") });
  assert.equal(calls.content, 0, "no replay content was generated");
  assert.equal(calls.agent, 1);
});

test("a recipe is skipped when job has single-run retryGuidance and passes it to the agent", async () => {
  const { store } = setup();
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/post", sourceJobId: "x",
    steps: [{ op: "type", target: { tag: "textarea", name: "Message", nth: 0 }, slot: "content", format: "html", example: "x", contentKey: "c1" }, { op: "click", target: { tag: "button", name: "Reply", nth: 0 }, submit: true }],
  });
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const initial = store.claimNextJob()!;
  store.updateJob(initial.id, { status: "failed", reason: "弹窗遮挡" });
  store.requeueWithGuidance(initial.id, { guidance: "先关闭弹窗再点提交", saveToSitePlaybook: false });
  const job = store.claimNextJob()!;
  let sawRetryGuidance = false;
  const model = async (system: string, user: string) => {
    assert.ok(!system.startsWith("你为一个外链发布流程写正文"), "must not invoke replay content writer when retryGuidance is present");
    const ctx = JSON.parse(user) as { playbook?: { retryGuidance?: string | null } };
    if (ctx.playbook?.retryGuidance === "先关闭弹窗再点提交") sawRetryGuidance = true;
    return { thought: "收到单次指引", action: { type: "finish", outcome: "blocked", blockCode: "other", reason: "已收到单次指引" } };
  };
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html") });
  assert.equal(sawRetryGuidance, true, "agent context must include retryGuidance and skip stale recipe");
});

test("a recipe is learned from a job that needed a retry: the last submit and the last write of each field are kept", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}https://zeta.example` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
  ]);
  const html = forum("html");
  // The forum renders HTML, so the first plain-URL submit already links; use the text renderer for attempt one is not needed here.
  await runJob(store, job, { cancelled: () => false }, { model, newSession: html, checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
  const recipe = store.getRecipe("blog.example.com")!;
  assert.ok(recipe);
  assert.deepEqual(recipe.steps.map((step) => [step.op, step.format ?? null, Boolean(step.submit)]), [["type", "html", false], ["click", null, true]]);
});

test("a job that needs a person is parked with its page, shows up for the user, and resumes where it left off", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let release: (decision: "continue" | "abandon" | "timeout") => void = () => undefined;
  let statusWhileParked = "";
  let parkedContent: unknown = null;
  let lockedForOthers = false;
  const waitForHuman = () => new Promise<"continue" | "abandon" | "timeout">((resolve) => {
    release = resolve;
    // the job record is updated right after this promise is created, so inspect it a moment later
    setTimeout(() => {
      statusWhileParked = store.getJob(job.id)!.status;
      parkedContent = store.getJob(job.id)!.content;
      // while parked, another project must not be started on the same site
      store.createBatch({ name: "other", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
      lockedForOthers = store.claimNextJob() === null;
      release("continue");
    }, 200);
  });
  const model = scripted([
    () => ({ type: "request_human", kind: "cloudflare", instruction: "点击页面中的「确认您是真人」" }),
    (ctx) => { assert.match(ctx.history.at(-1)!.result, /用户已处理完成/); return { type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }; },
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "回复已显示", evidence: reply.trim() }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), waitForHuman, checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
  assert.equal(statusWhileParked, "needs_human");
  assert.equal((parkedContent as { human: { kind: string } }).human.kind, "cloudflare");
  assert.ok(lockedForOthers, "the site stays locked while a job is parked on it");
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "live");
  assert.equal((done.content as { human?: unknown }).human, undefined, "the parked marker is cleared once resumed");
});

test("abandoning a parked job blocks the job and the site; a full waiting list ends the job instead of parking it", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([() => ({ type: "request_human", kind: "captcha", instruction: "输入图片验证码" })]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), waitForHuman: () => Promise.resolve("abandon" as const) });
  assert.equal(store.getJob(job.id)!.status, "blocked");
  assert.equal(store.getJob(job.id)!.blockCode, "captcha_unsolvable");
  assert.equal(store.getSite("blog.example.com")!.status, "blocked");

  store.updateSite("blog.example.com", { status: "unexplored", blockCode: null, blockReason: null });
  store.createBatch({ name: "u", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const second = store.claimNextJob()!;
  await runJob(store, second, { cancelled: () => false }, { model: scripted([() => ({ type: "request_human", kind: "cloudflare", instruction: "过 Cloudflare" })]), newSession: forum("html"), waitForHuman: () => null });
  assert.equal(store.getJob(second.id)!.status, "needs_human");
  assert.match(store.getJob(second.id)!.reason ?? "", /等待人工的任务已满/);
});

test("a parked job whose page was lost can still be continued (re-queued) or abandoned", () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.updateJob(job.id, { status: "needs_human", reason: "过验证", content: { human: { kind: "captcha", instruction: "过验证" } } });
  assert.equal(store.recoverInterrupted(), 0);
  assert.equal((store.getJob(job.id)!.content as { human?: unknown }).human, undefined, "restart drops the parked marker");
  assert.equal(store.resolveHumanWithoutSession(job.id, "continue").status, "queued");
});

test("an empty model balance stops the job with a dedicated error instead of burning retries or failing the job", async () => {
  const { callJsonModel, ModelUnavailableError } = await import("./model.js");
  const original = globalThis.fetch;
  process.env.DEEPSEEK_API_KEY = "test-key";
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "Insufficient Balance" } }), { status: 402 })) as typeof fetch;
  try {
    await assert.rejects(() => callJsonModel("s", "u"), (error) => error instanceof ModelUnavailableError && error.reason === "balance");
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u"), (error) => error instanceof ModelUnavailableError && error.reason === "auth");
  } finally {
    globalThis.fetch = original;
  }

  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let calls = 0;
  const model = async () => { calls++; throw new ModelUnavailableError("balance", "模型账户余额不足"); };
  await assert.rejects(() => runJob(store, job, { cancelled: () => false }, { model: model as never, newSession: forum("html") }), ModelUnavailableError);
  assert.equal(calls, 1, "no retry loop on an unusable model");
  assert.equal(store.getJob(job.id)!.status, "running", "the job is left for the runner to requeue, not marked failed");
});

test("an exploration that found nowhere to put a link marks the site blocked; a missing answer is sent back", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  let pushedBack = "";
  const model = scripted([
    () => ({ type: "finish", outcome: "explored", reason: "只有分享按钮", linkType: "无提交入口" }),
    (ctx) => { pushedBack = ctx.history.at(-1)!.result; return { type: "finish", outcome: "explored", canPlaceLinks: false, reason: "只有分享按钮，访客无法放置外链", linkType: "无提交入口" }; },
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession });
  assert.match(pushedBack, /canPlaceLinks/);
  const site = store.getSite("blog.example.com")!;
  assert.equal(site.status, "blocked");
  assert.equal(site.blockCode, "no_entry");
  assert.equal(store.getJob(job.id)!.status, "blocked");
});

const LOGIN_PAGE = `<!doctype html><html><body><h1>Comments</h1>
<div role="dialog"><button aria-label="Sign in with Google">G</button><input type="email" placeholder="Email"><input type="password" placeholder="Password"><button type="button">Sign up</button></div></body></html>`;
function loginSite(domains: string[]) {
  return (async () => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: LOGIN_PAGE }));
    return new BrowserSession(context, await context.newPage(), domains);
  })();
}

test("e-mail sign-up is refused while a Google entry is untried; exploration never registers by e-mail", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const publish = store.claimNextJob()!;
  let refusedPublish = "";
  await runJob(store, publish, { cancelled: () => false }, {
    newSession: loginSite,
    model: scripted([
      (ctx) => ({ type: "fill_password", ref: by("Password")(ctx) }),
      (ctx) => { refusedPublish = ctx.history.at(-1)!.result; return { type: "finish", outcome: "blocked", blockCode: "login_failed", reason: "测试结束" }; },
    ]),
  });
  assert.match(refusedPublish, /必须先用 google_login/);
  assert.equal(store.getAccount("https://blog.example.com")?.passwordCipher ?? null, null, "no password was generated");

  store.createBatch({ name: "e", kind: "explore", hosts: ["blog.example.com"] });
  const explore = store.claimNextJob()!;
  let refusedExplore = "";
  await runJob(store, explore, { cancelled: () => false }, {
    newSession: loginSite,
    model: scripted([
      (ctx) => ({ type: "fill_password", ref: by("Password")(ctx) }),
      (ctx) => { refusedExplore = ctx.history.at(-1)!.result; return { type: "finish", outcome: "explored", canPlaceLinks: true, reason: "需要登录", linkType: "博客评论外链", attributes: { auth: "google" } }; },
    ]),
  });
  assert.match(refusedExplore, /探索任务不用邮箱注册/);
});

test("a signed-out Google session is a global condition: the error leaves the job for the runner to requeue", async () => {
  const { GoogleSignedOutError } = await import("./google-auth.js");
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const newSession = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: `<button aria-label="Sign in with Google" onclick="window.open('https://accounts.google.com/v3/signin/identifier','g','width=500,height=600')">G</button>` }));
    await context.route("https://accounts.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: `<html><body><p>Email or phone</p><button>Next</button></body></html>` }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  let calls = 0;
  const model = scripted([(ctx) => { calls++; return { type: "google_login", ref: by("Sign in with Google")(ctx) }; }]);
  await assert.rejects(() => runJob(store, job, { cancelled: () => false }, { model, newSession }), GoogleSignedOutError);
  assert.equal(calls, 1, "no retry, no e-mail fallback");
  const { browserManager } = await import("./browser.js");
  assert.equal(browserManager.status().googleSession, "signed_out");
  assert.equal(store.getJob(job.id)!.status, "running", "left for the runner to put back in the queue");
});

test("skipHuman (unattended mode) skips captcha instead of parking the job for a person", async () => {
  const { store } = setup();
  store.createBatch({ name: "auto", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
  const job = store.claimNextJob()!;
  let parked = false;
  await runJob(store, job, { cancelled: () => false }, {
    newSession: forum("html"),
    waitForHuman: () => { parked = true; return Promise.resolve("continue" as const); },
    model: scripted([() => ({ type: "request_human", kind: "captcha", instruction: "完成图片验证码" })]),
  });
  assert.equal(parked, false, "unattended job must never park waiting for a person");
  assert.equal(store.getJob(job.id)!.status, "blocked");
  assert.equal(store.getJob(job.id)!.blockCode, "captcha_unsolvable");
  assert.equal(store.getSite("blog.example.com")!.status, "blocked");
});

test("confirmed hyperlink on page prevents false uncertain even when model omits evidence; object playbook is accepted", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    // 模型未提供 evidence，且把 playbook 错写成了对象，程序仍应识别出页面超链接并平稳完成
    () => ({ type: "finish", outcome: "submitted", reason: "评论已发布", playbook: { entry: "/post", format: "html" } }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }) });
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "live");
  assert.match(store.getPlaybook("blog.example.com")?.aiNotes ?? "", /format: html/);
});

test("pre-moderated site with alias name still learns a replayable recipe", async () => {
  const { store } = setup();
  const moderated = async (domains: string[]) => {
    const context = await browser.newContext();
    const html = `<!doctype html><html><body><h1>Article</h1>
      <form onsubmit="event.preventDefault();document.getElementById('done').textContent='Submission received for review'">
      <label for="n">Name</label><input id="n" placeholder="Your Name">
      <label for="c">Comment</label><textarea id="c"></textarea>
      <button type="submit">Submit</button></form><div id="done"></div></body></html>`;
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  store.createBatch({ name: "m1", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const first = store.claimNextJob()!;
  const model1 = scripted([
    // 模型填了一个化名而非 identity.displayName，应被自动归类为 displayName 槽位
    (ctx) => ({ type: "type", ref: by("Name")(ctx), text: "Alex Rivera" }),
    (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Submit")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "进入审核", evidence: "Submission received for review" }),
  ]);
  await runJob(store, first, { cancelled: () => false }, { model: model1, newSession: moderated, checkLink: async (url) => ({ found: false, checkedUrl: url }) });
  assert.equal(store.getJob(first.id)!.status, "submitted");
  const recipe = store.getRecipe("blog.example.com")!;
  assert.ok(recipe, "pre-moderated site with evidence should still save a recipe");
  assert.equal(recipe.steps.find((s) => s.target?.name === "Name")?.slot, "displayName");
});

test("transient navigation timeout throws for retry instead of permanently blocking the site as site_broken", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const fakeSession = async () => ({
    goto: async () => { throw new Error("page.goto: Timeout 45000ms exceeded."); },
    close: async () => undefined,
  }) as unknown as BrowserSession;
  await assert.rejects(() => runJob(store, job, { cancelled: () => false }, { newSession: fakeSession, model: scripted([]) }), /临时访问失败/);
  assert.equal(store.getSite("blog.example.com")!.status, "unexplored", "site must not be permanently marked blocked on transient timeout");
});

test("fill_password remembers typed username in account note for later logins on the same site", async () => {
  const { store } = setup();
  const regSession = async (domains: string[]) => {
    const context = await browser.newContext();
    const html = `<!doctype html><html><body><form><label for="u">Username</label><input id="u"><label for="p">Password</label><input id="p" type="password"></form></body></html>`;
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Username")(ctx), text: "zeta26" }),
    (ctx) => ({ type: "fill_password", ref: by("Password")(ctx) }),
    () => ({ type: "finish", outcome: "blocked", blockCode: "other", reason: "stop" }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, newSession: regSession });
  assert.match(store.getAccount("https://blog.example.com")?.note ?? "", /username: zeta26/);
});

test("findLink ignores Wix optimistic UI failed cards (Unable to publish / Unknown member) and Sign Up modals", async () => {
  const context = await browser.newContext();
  const html = `<!doctype html><html><body>
    <div class="comment-card">
      <div>Unknown member · a few seconds ago</div>
      <p>Great post, check <a href="https://zeta.example">Zeta</a></p>
      <div class="err">Unable to publish. Try again or Edit</div>
    </div>
  </body></html>`;
  await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
  const session = new BrowserSession(context, await context.newPage(), ["blog.example.com"]);
  try {
    await session.goto("https://blog.example.com/post");
    assert.equal(await session.findLink("https://zeta.example"), null, "optimistic failed card must not count as a published link");
  } finally {
    await session.close();
  }
});

test("vision verification rejects false submitted claims with Sign Up modal and blocks instead of saving a bad recipe", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let visionCalls = 0;
  const visionModel = async () => {
    visionCalls++;
    return { verdict: "rejected", reason: "页面被 Sign Up 登录弹窗遮挡，评论未真正发出" };
  };
  const model = scripted([
    (ctx) => ({ type: "type", ref: by("Message")(ctx), text: `${reply}<a href="https://zeta.example">Zeta</a>` }),
    (ctx) => ({ type: "click", ref: by("Reply")(ctx), purpose: "submit" }),
    () => ({ type: "finish", outcome: "submitted", reason: "已提交", evidence: reply.trim() }),
    () => ({ type: "finish", outcome: "submitted", reason: "再次声称已提交", evidence: reply.trim() }),
    () => ({ type: "finish", outcome: "submitted", reason: "第三次声称已提交", evidence: reply.trim() }),
  ]);
  await runJob(store, job, { cancelled: () => false }, { model, visionModel, newSession: forum("html"), checkLink: async (url) => ({ found: false, checkedUrl: url }) });
  const done = store.getJob(job.id)!;
  assert.ok(visionCalls >= 2, "vision verifier must be invoked and push back false claims");
  // 点击提交后视觉核验未通过：受提交意图防重发保护落为 uncertain（而非假阳性 submitted），且不保存坏 recipe
  assert.equal(done.status, "uncertain");
  assert.equal(done.blockCode, "login_failed");
  assert.match(done.reason ?? "", /视觉核验未通过/);
  assert.equal(store.getRecipe("blog.example.com"), null, "bad path rejected by vision must never be saved as a recipe");
});

test("A<->B ping-pong navigation loop is terminated early to save tokens", async () => {
  const { store } = setup();
  const loopSession = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<html><title>Blog</title><body><p>Empty page</p></body></html>" }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let calls = 0;
  const model = async () => {
    calls++;
    return {
      thought: "switch page",
      action: { type: "navigate", url: calls % 2 === 1 ? "https://blog.example.com/a" : "https://blog.example.com/b" },
    };
  };
  await runJob(store, job, { cancelled: () => false }, { model, newSession: loopSession });
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "blocked");
  assert.equal(done.blockCode, "no_entry");
  assert.equal(calls, 6, "ping-pong loop must stop at 6 calls instead of burning all 18 steps");
});

test("extractAndNormalizeActions accepts flat finish, wrapped action keys, string action, and action array", () => {
  const flat = extractAndNormalizeActions({
    thought: "step limit reached",
    outcome: "blocked",
    blockCode: "no_entry",
    reason: "must upvote first",
    playbook: "notes",
  });
  assert.equal(flat.length, 1);
  assert.deepEqual(flat[0], {
    thought: "step limit reached",
    outcome: "blocked",
    blockCode: "no_entry",
    reason: "must upvote first",
    playbook: "notes",
    type: "finish",
  });

  const wrapped = extractAndNormalizeActions({ thought: "done", finish: { outcome: "explored", canPlaceLinks: false, reason: "no form" } });
  assert.deepEqual(wrapped, [{ outcome: "explored", canPlaceLinks: false, reason: "no form", type: "finish" }]);

  const wrappedInsideAction = extractAndNormalizeActions({ thought: "click", action: { click: { ref: "e10", purpose: "normal" } } });
  assert.deepEqual(wrappedInsideAction, [{ ref: "e10", purpose: "normal", type: "click" }]);

  const stringAction = extractAndNormalizeActions({ thought: "done", action: "finish", outcome: "blocked", reason: "closed" });
  assert.deepEqual(stringAction, [{ thought: "done", outcome: "blocked", reason: "closed", type: "finish" }]);

  const actionArray = extractAndNormalizeActions({ thought: "fill", action: [{ type: "type", ref: "e1", text: "hi" }] });
  assert.deepEqual(actionArray, [{ type: "type", ref: "e1", text: "hi" }]);

  const bogus = extractAndNormalizeActions({ thought: "bad", action: { type: "bogus_op", ref: "e1" } });
  assert.deepEqual(bogus, [{ type: "bogus_op", ref: "e1" }]);
});

test("runJob accepts top-level flat finish JSON on forced final step without failing", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const prevMax = process.env.PUBLISH_MAX_STEPS;
  process.env.PUBLISH_MAX_STEPS = "1";
  let calls = 0;
  try {
    const model = async (_system: string, user: string) => {
      calls++;
      const ctx = JSON.parse(user) as { page: { elements: Array<string | ParsedEl> }; task: { mustFinishNow?: string } };
      if (!ctx.task.mustFinishNow) {
        const ref = by("Comment")(ctx);
        return { thought: "type comment", action: { type: "type", ref, text: "Great breakdown of testing setup." } };
      }
      // 模拟真实模型在 forced 步漏写外层 action 与 type:"finish"
      return {
        thought: "步数已用完，结束任务",
        outcome: "blocked",
        blockCode: "no_entry",
        reason: "模拟步数耗尽时模型返回平铺 finish JSON",
        playbook: "先填评论再提交",
      };
    };
    await runJob(store, job, { cancelled: () => false }, { model, newSession });
    const done = store.getJob(job.id)!;
    assert.equal(calls, 2);
    assert.equal(done.status, "blocked");
    assert.equal(done.blockCode, "no_entry");
    assert.match(done.reason ?? "", /平铺 finish JSON/);
  } finally {
    if (prevMax === undefined) delete process.env.PUBLISH_MAX_STEPS;
    else process.env.PUBLISH_MAX_STEPS = prevMax;
  }
});

test("runJob gives forced final step retry chances with clear finish error hint", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const prevMax = process.env.PUBLISH_MAX_STEPS;
  process.env.PUBLISH_MAX_STEPS = "1";
  let calls = 0;
  let sawClearFinishHint = false;
  try {
    const model = async (_system: string, user: string) => {
      calls++;
      const ctx = JSON.parse(user) as {
        page: { elements: Array<string | ParsedEl> };
        task: { mustFinishNow?: string };
        history: Array<{ action: string; result: string }>;
      };
      if (calls === 1) {
        const ref = by("Comment")(ctx);
        return { thought: "step 1", action: { type: "type", ref, text: "Testing comment" } };
      }
      if (calls === 2) {
        assert.ok(ctx.task.mustFinishNow);
        return { thought: "bad", action: { type: "unknown_op" } };
      }
      const last = ctx.history.at(-1);
      if (last?.result.includes('"type":"finish"') && last.result.includes("unknown_op")) {
        sawClearFinishHint = true;
      }
      return {
        thought: "corrected finish",
        action: { type: "finish", outcome: "blocked", blockCode: "other", reason: "纠错重试后正常结束" },
      };
    };
    await runJob(store, job, { cancelled: () => false }, { model, newSession });
    const done = store.getJob(job.id)!;
    assert.equal(calls, 3);
    assert.equal(sawClearFinishHint, true);
    assert.equal(done.status, "blocked");
    assert.match(done.reason ?? "", /纠错重试后正常结束/);
  } finally {
    if (prevMax === undefined) delete process.env.PUBLISH_MAX_STEPS;
    else process.env.PUBLISH_MAX_STEPS = prevMax;
  }
});

test("formatActionParseError preserves finish hint instead of truncating it", () => {
  const err = new Error("模型返回了空 actions 列表");
  assert.equal(formatActionParseError(err, { actions: [] }), "模型返回了空 actions 列表");
});

test("runJob does not mark site blocked when job stops only due to step budget exhaustion", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const prevMax = process.env.PUBLISH_MAX_STEPS;
  process.env.PUBLISH_MAX_STEPS = "1";
  try {
    const model = async (_system: string, user: string) => {
      const ctx = JSON.parse(user) as { page: { elements: Array<string | ParsedEl> }; task: { mustFinishNow?: string } };
      if (!ctx.task.mustFinishNow) {
        const ref = by("Comment")(ctx);
        return { thought: "step 1", action: { type: "type", ref, text: "Testing comment" } };
      }
      return {
        thought: "步数耗尽",
        action: {
          type: "finish",
          outcome: "blocked",
          blockCode: "other",
          reason: "注册成功进入站点，但剩余步数不足以关闭弹窗并完成发帖",
        },
      };
    };
    await runJob(store, job, { cancelled: () => false }, { model, newSession });
    const done = store.getJob(job.id)!;
    assert.equal(done.status, "blocked");
    assert.equal(done.blockCode, "other");
    assert.notEqual(store.getSite("blog.example.com")?.status, "blocked");
    assert.equal(store.getSite("blog.example.com")?.status, "unexplored");
  } finally {
    if (prevMax === undefined) delete process.env.PUBLISH_MAX_STEPS;
    else process.env.PUBLISH_MAX_STEPS = prevMax;
  }
});

test("request_human keeps session attached via onSession without auto-handOff and calls takeOver on resume", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let handOffCalls = 0;
  let takeOverCalls = 0;
  const sessionEvents: Array<boolean> = [];
  let sessionWhileParked = false;
  let handOffWhileParked = 0;

  const sessionFactory = async (domains: string[]) => {
    const base = await newSession(domains);
    return Object.assign(base, {
      async handOff() { handOffCalls++; },
      async takeOver() { takeOverCalls++; },
    });
  };

  let activeSession: unknown = null;
  const waitForHuman = () => new Promise<"continue" | "abandon" | "timeout">((resolve) => {
    setTimeout(() => {
      sessionWhileParked = activeSession !== null;
      handOffWhileParked = handOffCalls;
      resolve("continue");
    }, 100);
  });

  const model = scripted([
    () => ({ type: "request_human", kind: "phone", instruction: "填写手机号并完成短信验证" }),
    () => ({ type: "finish", outcome: "blocked", blockCode: "other", reason: "测试结束" }),
  ]);

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      model,
      newSession: sessionFactory,
      waitForHuman,
      onSession: (_id, session) => {
        activeSession = session;
        sessionEvents.push(Boolean(session));
      },
    },
  );

  assert.deepEqual(sessionEvents, [true, false], "onSession attaches on start and detaches on finish");
  assert.equal(sessionWhileParked, true, "session remains attached while parked for human");
  assert.equal(handOffWhileParked, 0, "does not auto-handOff when parking for web live viewport");
  assert.equal(takeOverCalls, 1, "calls takeOver on resume in case user switched to desktop browser");
});

test("request_human(email_code) automatically checks Gmail and continues without parking for human", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
  const job = store.claimNextJob()!;

  let gmailQueries: string[] = [];
  let parked = false;
  let sawAutoEmailResult = "";

  const sessionFactory = async (domains: string[]) => {
    const base = await newSession(domains);
    return Object.assign(base, {
      async searchGmail(query: string) {
        gmailQueries.push(query);
        return [{
          subject: "Verify your email",
          from: "noreply@blog.example.com",
          text: "Your verification code is 773419.",
          links: ["https://blog.example.com/verify?token=abc"],
          codes: ["773419"],
        }];
      },
    });
  };

  const model = scripted([
    () => ({ type: "request_human", kind: "email_code", instruction: "请前往邮箱查看验证码并输入" }),
    (ctx) => {
      sawAutoEmailResult = ctx.history.at(-1)?.result ?? "";
      return { type: "finish", outcome: "blocked", blockCode: "other", reason: "已拿到验证码结束测试" };
    },
  ]);

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      model,
      newSession: sessionFactory,
      waitForHuman: () => {
        parked = true;
        return Promise.resolve("continue" as const);
      },
    },
  );

  assert.equal(parked, false, "even with skipHuman=true, email_code auto-reads Gmail instead of skipping or parking");
  assert.deepEqual(gmailQueries, ["blog.example.com"]);
  assert.match(sawAutoEmailResult, /773419/);
  assert.equal(store.getJob(job.id)!.reason, "已拿到验证码结束测试");
});

test("resumed human session saves sanitized trace into site aiNotes without touching humanGuidance and survives finish playbook", async () => {
  const { store } = setup();
  store.savePlaybook("blog.example.com", { humanGuidance: "必须先点右上角登录按钮", author: "human", changeNote: "人工预设" });
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let traceStarted = false;
  const fakeTrace = [
    { kind: "click" as const, at: 1, tag: "button", type: "button", role: "button", name: "关闭新手弹窗" },
    { kind: "type_sensitive" as const, at: 2, category: "手机号" },
    { kind: "click" as const, at: 3, tag: "button", type: "submit", role: "button", name: "完成验证" },
  ];

  const model = scripted([
    () => ({ type: "request_human", kind: "phone", instruction: "完成手机号验证" }),
    () => ({ type: "finish", outcome: "blocked", blockCode: "other", reason: "记录测试完成", playbook: "## 站点流程\n1. 先关闭弹窗再发帖" }),
  ]);

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      model,
      newSession,
      waitForHuman: () => Promise.resolve("continue" as const),
      startHumanTrace: () => { traceStarted = true; },
      takeHumanTrace: () => fakeTrace,
    },
  );

  assert.equal(traceStarted, true);
  const playbook = store.getPlaybook("blog.example.com")!;
  assert.equal(playbook.humanGuidance, "必须先点右上角登录按钮", "humanGuidance is never altered");
  assert.match(playbook.aiNotes, /先关闭弹窗再发帖/);
  assert.match(playbook.aiNotes, /### 人工实操记录/);
  assert.match(playbook.aiNotes, /点击「关闭新手弹窗」/);
  assert.match(playbook.aiNotes, /填入手机号（已脱敏）/);
});

test("isCloudflareChallenge distinguishes Cloudflare interstitials from normal articles", () => {
  assert.equal(
    isCloudflareChallenge({ title: "Just a moment...", text: "Checking if the site connection is secure", captchas: [], elements: [] }),
    true,
  );
  assert.equal(
    isCloudflareChallenge({ title: "请稍候...", text: "正在进行安全验证，请稍候", captchas: [], elements: [] }),
    true,
  );
  assert.equal(
    isCloudflareChallenge({ title: "parsers.vc", text: "Please verify you are human to continue", captchas: ["Cloudflare Turnstile"], elements: [] }),
    true,
  );
  assert.equal(
    isCloudflareChallenge({
      title: "How Cloudflare Workers scale",
      text: "Long technical article mentioning Cloudflare and verify you are human concepts. ".repeat(35),
      captchas: [],
      elements: [],
    }),
    false,
  );
});

test("repeated wait on Cloudflare challenge rejects 2 waits before request_human and supports skipHuman", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let cleared = false;
  let activeSession: BrowserSession | null = null;
  const cfFactory = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => {
      const body = cleared
        ? PAGE
        : `<!doctype html><html><head><title>Just a moment...</title></head><body><h1>blog.example.com</h1><p>正在进行安全验证，请稍候</p></body></html>`;
      return route.fulfill({ contentType: "text/html", body });
    });
    activeSession = new BrowserSession(context, await context.newPage(), domains);
    return activeSession;
  };

  let calls = 0;
  let parkedCount = 0;
  const model = async (_system: string, user: string) => {
    calls++;
    const ctx = JSON.parse(user) as Ctx;
    if (!cleared) return { thought: "wait cf", action: { type: "wait", seconds: 1 } };
    if (ctx.page.text.includes("Comment") && !ctx.page.text.includes("awaiting moderation")) {
      const cRef = by("Comment")(ctx);
      const uRef = by("Website")(ctx);
      const bRef = by("Post Comment")(ctx);
      return {
        thought: "submit",
        actions: [
          { type: "type", ref: cRef, text: "Great writeup on testing setups, thanks for sharing these details." },
          { type: "type", ref: uRef, text: "https://zeta.example" },
          { type: "click", ref: bRef, purpose: "submit" },
        ],
      };
    }
    return {
      thought: "done",
      action: { type: "finish", outcome: "submitted", reason: "已提交评论", evidence: "Your comment is awaiting moderation", resultUrl: "https://blog.example.com/post" },
    };
  };

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      model,
      newSession: cfFactory,
      waitForHuman: async () => {
        parkedCount++;
        for (let i = 0; i < 50 && store.getJob(job.id)!.status !== "needs_human"; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const parkedJob = store.getJob(job.id)!;
        assert.equal(parkedJob.status, "needs_human");
        assert.equal((parkedJob.content as { human?: { kind?: string } }).human?.kind, "cloudflare");
        cleared = true;
        await activeSession!.goto("https://blog.example.com/");
        return "continue" as const;
      },
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "ugc", method: "http" }),
    },
  );

  assert.equal(parkedCount, 1, "human only after 2 rejected waits");
  assert.equal(calls, 6, "4 calls before human escalation (1 wait + 2 rejected waits + forced human) + 2 after resume");
  assert.equal(store.getJob(job.id)!.status, "live");

  // 无人值守模式：第 2 次 wait 触发 request_human 后自动跳过
  const { store: skipStore } = setup();
  skipStore.createBatch({ name: "t2", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
  const skipJob = skipStore.claimNextJob()!;
  cleared = false;
  let skipCalls = 0;
  await runJob(
    skipStore,
    skipJob,
    { cancelled: () => false },
    {
      model: async () => {
        skipCalls++;
        return { thought: "wait cf", action: { type: "wait", seconds: 1 } };
      },
      newSession: cfFactory,
    },
  );
  assert.equal(skipCalls, 4);
  assert.equal(skipStore.getJob(skipJob.id)!.status, "blocked");
  assert.equal(skipStore.getJob(skipJob.id)!.blockCode, "captcha_unsolvable");
});

test("repeated wait on normal page rejects after 2 waits and terminates blocked on persistent loops", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let calls = 0;
  const rejections: string[] = [];
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession,
      model: async (_system, user) => {
        calls++;
        const ctx = JSON.parse(user) as Ctx;
        const last = ctx.history.at(-1)?.result ?? "";
        if (last.startsWith("拒绝：")) rejections.push(last);
        return { thought: "keep waiting", action: { type: "wait", seconds: 1 } };
      },
    },
  );

  assert.equal(calls, 5, "2 allowed waits + 2 rejected waits + 1 final forced termination");
  assert.equal(rejections.length, 2);
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "blocked");
  assert.equal(done.blockCode, "site_broken");
});

test("vision verification receives agent summary + DOM hyperlink context and accepts generated directory pages without comment submits", async () => {
  const { store } = setup();
  store.addSite("https://dir.example.net/");
  store.createBatch({ name: "v", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  const dirFactory = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://dir.example.net/**", (route) => {
      if (route.request().url().includes("/startup/zeta.example")) {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Zeta AI</h1><a href="https://zeta.example" rel="nofollow">https://zeta.example</a><form><textarea placeholder="Leave a review"></textarea><button type="button">Submit</button></form></body></html>`,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body><h1>Directory</h1><a href="https://dir.example.net/startup/zeta.example/">View Generated Page</a></body></html>`,
      });
    });
    return new BrowserSession(context, await context.newPage(), domains);
  };

  let capturedVisionPrompt = "";
  const visionModel = async (_sys: string, prompt: string) => {
    capturedVisionPrompt = prompt;
    return { verdict: "published", reason: "已生成带官网超链接的专题页" };
  };

  const model = scripted([
    () => ({ type: "navigate", url: "https://dir.example.net/startup/zeta.example/" }),
    () => ({
      type: "finish",
      outcome: "submitted",
      linkType: "目录站收录",
      reason: "已通过目录站生成项目专题页，页面已显示 Zeta AI 与官网链接",
      evidence: "https://zeta.example",
      resultUrl: "https://dir.example.net/startup/zeta.example/",
    }),
  ]);

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      model,
      visionModel: visionModel as never,
      newSession: dirFactory,
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow", method: "http" }),
    },
  );

  assert.match(capturedVisionPrompt, /发链 Agent 操作总结：已通过目录站生成项目专题页/);
  assert.match(capturedVisionPrompt, /站点外链类型：目录站收录/);
  assert.match(capturedVisionPrompt, /DOM 超链接实测：✅/);
  assert.match(capturedVisionPrompt, /最近关键步骤：/);
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "live");
  assert.ok(done.submissionIntentAt);
});

test("auto-boost pool end-to-end: needsBoost saves URL, subsequent jobs carry secondaryBoostLink and auto-complete at target", async () => {
  const { store } = setup();
  store.addSite("https://profile.example.net/");
  store.addSite("https://forum.example.org/");
  store.addSite("https://other.example.org/");

  // 1) First job marks needsBoost: true -> URL auto-saved into lb_boost_links
  const profileFactory = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://profile.example.net/**", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  store.createBatch({ name: "b1", kind: "publish", hosts: ["profile.example.net"], projectIds: ["p1"] });
  const job1 = store.claimNextJob()!;
  await runJob(
    store,
    job1,
    { cancelled: () => false },
    {
      newSession: profileFactory,
      checkLink: async (url) => ({
        found: true,
        checkedUrl: url,
        href: "https://zeta.example",
        rel: "nofollow",
        method: "http",
        pageTitle: "Zeta Profile - profile.example.net",
        pageExcerpt: "Zeta builds macOS desktop widgets. Visit https://zeta.example for live dashboards.",
      }),
      boostJudgeModel: async () => ({
        capture: true,
        pageRole: "公开资料主页",
        reason: "免登录公开可见的独立资料主页，展示项目链接且缺自然入口",
      }),
      model: scripted([
        (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Profile setup with main link." }),
        (ctx) => ({ type: "type", ref: by("Website")(ctx), text: "https://zeta.example" }),
        (ctx) => ({ type: "click", ref: by("Post Comment")(ctx), purpose: "submit" }),
        () => ({
          type: "finish",
          outcome: "submitted",
          linkType: "用户资料页",
          reason: "已保存资料页，生成独立公开页",
          evidence: "Your comment is awaiting moderation",
          resultUrl: "https://profile.example.net/u/zeta",
          needsBoost: true,
          boostReason: "独立资料页无公开目录归档",
        }),
      ]),
    },
  );
  await drainBoostJudgments();
  const poolAfter1 = store.listBoostLinks("p1");
  assert.equal(poolAfter1.records.length, 1);
  assert.equal(poolAfter1.records[0].url, "https://profile.example.net/u/zeta");
  assert.equal(poolAfter1.records[0].source, "auto");
  store.updateBoostLink("p1", poolAfter1.records[0].id, { targetMentions: 2 });

  // Helper to run subsequent jobs on arbitrary host
  const makeCommentSession = (host: string) => async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route(`https://${host}/**`, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    return new BrowserSession(context, await context.newPage(), domains);
  };
  type BoostCtx = Ctx & { project?: { secondaryBoostLink?: { url: string } } | null };

  // 2) Second job sees secondaryBoostLink and includes it in comment -> mentionCount = 1
  store.createBatch({ name: "b2", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job2 = store.claimNextJob()!;
  let sawBoostOnJob2: string | undefined;
  await runJob(
    store,
    job2,
    { cancelled: () => false },
    {
      newSession: makeCommentSession("blog.example.com"),
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "ugc", method: "http" }),
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as BoostCtx;
        sawBoostOnJob2 = ctx.project?.secondaryBoostLink?.url;
        if (ctx.page.text.includes("awaiting moderation")) {
          return { thought: "done", action: { type: "finish", outcome: "submitted", reason: "已发出", evidence: "Your comment is awaiting moderation" } };
        }
        const ref = (n: string) => by(n)(ctx);
        return {
          thought: "submit with boost",
          actions: [
            { type: "type", ref: ref("Comment"), text: `Helpful tool notes; full profile also archived at ${sawBoostOnJob2}.` },
            { type: "type", ref: ref("Website"), text: "https://zeta.example" },
            { type: "click", ref: ref("Post Comment"), purpose: "submit" },
          ],
        };
      },
    },
  );
  assert.equal(sawBoostOnJob2, "https://profile.example.net/u/zeta");
  assert.equal(store.listBoostLinks("p1").records[0].mentionCount, 1);
  assert.equal(store.listBoostLinks("p1").records[0].status, "active");

  // 3) Third job sees secondaryBoostLink and includes it -> reaches target 2 -> status = "done"
  store.createBatch({ name: "b3", kind: "publish", hosts: ["forum.example.org"], projectIds: ["p1"] });
  const job3 = store.claimNextJob()!;
  await runJob(
    store,
    job3,
    { cancelled: () => false },
    {
      newSession: makeCommentSession("forum.example.org"),
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "ugc", method: "http" }),
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as BoostCtx;
        if (ctx.page.text.includes("awaiting moderation")) {
          return { thought: "done", action: { type: "finish", outcome: "submitted", reason: "已发出", evidence: "Your comment is awaiting moderation" } };
        }
        const ref = (n: string) => by(n)(ctx);
        return {
          thought: "submit with boost",
          actions: [
            { type: "type", ref: ref("Comment"), text: `More details on ${ctx.project?.secondaryBoostLink?.url}.` },
            { type: "type", ref: ref("Website"), text: "https://zeta.example" },
            { type: "click", ref: ref("Post Comment"), purpose: "submit" },
          ],
        };
      },
    },
  );
  const doneLink = store.listBoostLinks("p1").records[0];
  assert.equal(doneLink.mentionCount, 2);
  assert.equal(doneLink.status, "done");

  // 4) Fourth job no longer receives the completed boost link
  store.createBatch({ name: "b4", kind: "publish", hosts: ["other.example.org"], projectIds: ["p1"] });
  const job4 = store.claimNextJob()!;
  let sawBoostOnJob4: string | undefined = "unset";
  await runJob(
    store,
    job4,
    { cancelled: () => false },
    {
      newSession: makeCommentSession("other.example.org"),
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as BoostCtx;
        sawBoostOnJob4 = ctx.project?.secondaryBoostLink?.url;
        return { thought: "stop", action: { type: "finish", outcome: "blocked", blockCode: "other", reason: "check context only" } };
      },
    },
  );
  assert.equal(sawBoostOnJob4, undefined);
});

test("runtime failure records sanitized run history into aiNotes without overwriting humanGuidance, and next retry sees it", async () => {
  const { store } = setup();
  store.savePlaybook("blog.example.com", { humanGuidance: "人工指导不可覆盖", author: "human" });
  store.createBatch({ name: "fail-trace", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job1 = store.claimNextJob()!;

  const prevMaxSteps = process.env.PUBLISH_MAX_STEPS;
  process.env.PUBLISH_MAX_STEPS = "2";
  try {
    await assert.rejects(
      runJob(
        store,
        job1,
        { cancelled: () => false },
        {
          newSession,
          model: async (_sys, user) => {
            const ctx = JSON.parse(user) as Ctx;
            const els = parseModelElements(ctx.page.elements);
            const commentRef = els.find((e) => e.name.includes("Comment"))?.ref;
            const submitRef = els.find((e) => e.name.includes("Post Comment"))?.ref ?? "e3";
            if (ctx.history.length === 0 && commentRef) {
              return { thought: "fill comment", action: { type: "type", ref: commentRef, text: "Draft comment for testing" } };
            }
            return { thought: "submit without link", action: { type: "click", ref: submitRef, purpose: "submit" } };
          },
        },
      ),
      /步数用尽仍未完成|模型连续输出无效|步数已用完/,
    );
  } finally {
    if (prevMaxSteps === undefined) delete process.env.PUBLISH_MAX_STEPS;
    else process.env.PUBLISH_MAX_STEPS = prevMaxSteps;
  }

  const pb = store.getPlaybook("blog.example.com")!;
  assert.equal(pb.humanGuidance, "人工指导不可覆盖");
  assert.match(pb.aiNotes, /### 历史执行参考/);
  assert.match(pb.aiNotes, /发布·失败/);
  assert.match(pb.aiNotes, /已填 Comment/);
  assert.match(pb.aiNotes, /踩坑 .*失败：/);

  // Next retry on the same site sees ### 历史执行参考 in context.playbook.aiNotes
  store.updateJob(job1.id, { status: "failed", reason: "step exhausted" });
  store.createBatch({ name: "retry-trace", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const job2 = store.claimNextJob()!;
  let sawHistoryInPrompt = "";
  await runJob(
    store,
    job2,
    { cancelled: () => false },
    {
      newSession,
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as { playbook?: { aiNotes?: string | null } };
        sawHistoryInPrompt = ctx.playbook?.aiNotes ?? "";
        return { thought: "stop", action: { type: "finish", outcome: "blocked", blockCode: "other", reason: "检查历史" } };
      },
    },
  );
  assert.match(sawHistoryInPrompt, /### 历史执行参考/);
  assert.match(sawHistoryInPrompt, /发布·失败/);
});

test("global non-site errors (ModelUnavailableError / GoogleSignedOutError) do not pollute site aiNotes", async () => {
  const { store } = setup();
  store.createBatch({ name: "global-err-1", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job1 = store.claimNextJob()!;
  await assert.rejects(
    runJob(store, job1, { cancelled: () => false }, {
      newSession,
      model: async () => { throw new ModelUnavailableError("balance", "余额不足"); },
    }),
    ModelUnavailableError,
  );
  assert.equal(store.getPlaybook("blog.example.com"), null);

  store.updateJob(job1.id, { status: "failed", reason: "global error" });
  store.createBatch({ name: "global-err-2", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const job2 = store.claimNextJob()!;
  await assert.rejects(
    runJob(store, job2, { cancelled: () => false }, {
      newSession: async (domains) => {
        const s = await newSession(domains);
        s.googleSignIn = async () => ({ status: "needs_human", signedOut: true, reason: "未登录 Google" });
        return s;
      },
      model: async () => ({ thought: "google login", action: { type: "google_login" } }),
    }),
    GoogleSignedOutError,
  );
  assert.equal(store.getPlaybook("blog.example.com"), null);

  // ModelServiceError 同样不能写入站点 aiNotes，也不能扣减回放配方成功率
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/",
    steps: [{ op: "click", target: { tag: "button", name: "Post Comment", nth: 0 }, submit: true }],
    sourceJobId: "seed",
  });
  store.updateJob(job2.id, { status: "failed", reason: "global error" });
  store.addSite("https://model-err.example.com/");
  store.saveRecipe("model-err.example.com", {
    startUrl: "https://model-err.example.com/",
    steps: [{ op: "click", target: { tag: "button", name: "Post Comment", nth: 0 }, submit: true }],
    sourceJobId: "seed",
  });
  store.createBatch({ name: "global-err-3", kind: "publish", hosts: ["model-err.example.com"], projectIds: ["p1"] });
  const job3 = store.claimNextJob()!;
  let modelCalls = 0;
  await assert.rejects(
    runJob(store, job3, { cancelled: () => false }, {
      newSession: async (domains) => {
        const context = await browser.newContext();
        await context.route("https://model-err.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
        return new BrowserSession(context, await context.newPage(), domains);
      },
      model: async () => { modelCalls++; throw new ModelServiceError("模型调用失败（HTTP 403）：blocked", 403); },
    }),
    ModelServiceError,
  );
  assert.equal(modelCalls, 1, "ModelServiceError should abort immediately without 5 retries");
  assert.equal(store.getPlaybook("model-err.example.com"), null);
  const recipe = store.getRecipeAny("model-err.example.com");
  assert.equal(recipe?.status, "active");
  assert.equal(recipe?.consecutiveFailures, 0);
});

test("callJsonModel classifies 403/500/network/200-error as ModelServiceError while keeping content_filter and 401/402 distinct", async () => {
  const { callJsonModel, ModelServiceError, ModelUnavailableError } = await import("./model.js");
  const original = globalThis.fetch;
  process.env.DEEPSEEK_API_KEY = "test-key";
  try {
    const cfg = { provider: "openai" as const, apiKey: "test-key", baseUrl: "https://example.test/v1", model: "test-model", unrestricted: false };

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "model not ticked" } }), { status: 403 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelServiceError && err.status === 403);

    globalThis.fetch = (async () => new Response("server down", { status: 500 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelServiceError && err.status === 500);

    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelServiceError && err.status === undefined);

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "upstream gateway error" } }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelServiceError);

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "content_filter triggered" } }), { status: 400 })) as typeof fetch;
    await assert.rejects(
      () => callJsonModel("s", "u", { configOverride: cfg }),
      (err) => err instanceof Error && !(err instanceof ModelServiceError) && !(err instanceof ModelUnavailableError) && /content_filter/.test(err.message),
    );

    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelUnavailableError && err.reason === "auth");

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "Insufficient Balance" } }), { status: 402 })) as typeof fetch;
    await assert.rejects(() => callJsonModel("s", "u", { configOverride: cfg }), (err) => err instanceof ModelUnavailableError && err.reason === "balance");
  } finally {
    globalThis.fetch = original;
  }
});

test("step-budget exhaustion with misclassified blockCode does not mark site blocked, and still records history without finish.playbook", async () => {
  const { store } = setup();
  store.createBatch({ name: "budget-guard", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession,
      model: scripted([
        (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Filled body before timeout" }),
        () => ({ type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "表单已填完，但剩余步数耗尽，未能点击最终提交按钮" }),
      ]),
    },
  );

  const site = store.getSite("blog.example.com")!;
  assert.notEqual(site.status, "blocked", "step-budget exhaustion must not permanently block the site");
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "blocked");
  const pb = store.getPlaybook("blog.example.com")!;
  assert.match(pb.aiNotes, /### 历史执行参考/);
  assert.match(pb.aiNotes, /已填 Comment/);
  assert.match(pb.aiNotes, /剩余步数耗尽/);
});

test("AI aiNotes updates after a recipe do not make older humanGuidance skip recipe replay", async () => {
  const { store } = setup();
  store.savePlaybook("blog.example.com", { humanGuidance: "老的人工指导", author: "human" });
  await new Promise((r) => setTimeout(r, 10));
  store.saveRecipe("blog.example.com", {
    startUrl: "https://blog.example.com/post",
    sourceJobId: "x",
    steps: [
      { op: "type", target: { tag: "textarea", name: "Message", nth: 0 }, slot: "content", format: "html", example: "x", contentKey: "c1" },
      { op: "click", target: { tag: "button", name: "Reply", nth: 0 }, submit: true },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  // Simulated AI update to aiNotes (such as adding ### 历史执行参考)
  store.savePlaybook("blog.example.com", { aiNotes: "## 流程\n1. 提交", author: "ai" });

  store.createBatch({ name: "replay-check", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p2"] });
  const job = store.claimNextJob()!;
  const { model, calls } = replayModel([() => { throw new Error("agent should not be called when replay succeeds"); }]);
  await runJob(
    store,
    job,
    { cancelled: () => false },
    { model, newSession: forum("html"), checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow" }) },
  );
  assert.deepEqual(calls, { agent: 0, content: 1 });
  assert.equal(store.getJob(job.id)!.status, "live");
});

test("compactSnapshot always keeps bottom submit button even on 80-control forms", () => {
  const elements = Array.from({ length: 80 }, (_, idx) => ({
    ref: `e${idx + 1}`,
    tag: "input",
    type: idx < 20 ? "text" : "checkbox",
    name: `Option ${idx + 1}`,
    inViewport: idx < 15,
  }));
  elements.push({
    ref: "e81",
    tag: "button",
    type: "submit",
    name: "提交",
    inViewport: false,
  });
  const compacted = compactSnapshot(
    { pageId: 1, url: "https://example.com/form", title: "Form", pages: [{ id: 1, url: "https://example.com/form", title: "Form" }], text: "Form", elements, dialogs: [] },
    null,
    null,
  );
  assert.ok(compacted.elements.some((el) => el.ref === "e81" && el.name === "提交"), "submit button must never be truncated");
});

test("single-line directory form (without textarea) sets typedContent and records submissionIntentAt", async () => {
  const { store } = setup();
  const singleLineDirPage = `<!doctype html><html><body><h1>Submit Tool</h1>
    <form onsubmit="event.preventDefault();document.getElementById('out').innerHTML='Thanks! Listed <a href=\\'https://zeta.example\\'>Zeta</a>';">
      <input name="name" placeholder="Tool Name">
      <input name="website" placeholder="Website URL">
      <button type="submit">Submit Tool</button>
    </form><div id="out"></div></body></html>`;

  store.addSite("https://dir.example.org/submit");
  store.createBatch({ name: "single-line-dir", kind: "publish", hosts: ["dir.example.org"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://dir.example.org/**", (route) => route.fulfill({ contentType: "text/html", body: singleLineDirPage }));
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "nofollow", method: "http" }),
      model: scripted([
        (ctx) => ({ type: "type", ref: by("Tool Name")(ctx), text: "Zeta" }),
        (ctx) => ({ type: "type", ref: by("Website URL")(ctx), text: "https://zeta.example" }),
        (ctx) => ({ type: "click", ref: by("Submit Tool")(ctx), purpose: "submit" }),
        () => ({ type: "finish", outcome: "submitted", reason: "已提交收录", evidence: "Thanks! Listed" }),
      ]),
    },
  );
  const done = store.getJob(job.id)!;
  assert.ok(done.submissionIntentAt, "submissionIntentAt must be recorded for single-line forms");
  assert.equal(done.status, "live");
});

test("disabled Sending submit button with invisible Turnstile escalates to captcha instead of burning waits", async () => {
  const { store } = setup();
  const stuckHtml = `<!doctype html><html><body>
    <form onsubmit="event.preventDefault(); const b=document.getElementById('sub'); b.disabled=true; b.textContent='Sending…';">
      <input name="website" placeholder="Website URL">
      <div data-ts="1"></div>
      <input type="hidden" name="cf-turnstile-response" value="">
      <button id="sub" type="submit">Submit</button>
    </form>
  </body></html>`;
  const makeSession = async (domains: string[]) => {
    const ctx = await browser.newContext();
    await ctx.route("https://stuck-ts.test/**", (route) => route.fulfill({ contentType: "text/html", body: stuckHtml }));
    return new BrowserSession(ctx, await ctx.newPage(), domains);
  };

  store.addSite("https://stuck-ts.test/submit");
  store.createBatch({ name: "stuck-skip", kind: "publish", hosts: ["stuck-ts.test"], projectIds: ["p1"], skipHuman: true });
  const job = store.claimNextJob()!;
  let waitCalls = 0;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: makeSession,
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as Ctx;
        const els = parseModelElements(ctx.page.elements);
        const websiteEl = els.find((e) => e.name.includes("Website"));
        const subEl = els.find((e) => e.name === "Submit");
        if (ctx.history.length === 0 && websiteEl && subEl) {
          return {
            thought: "fill and submit",
            actions: [
              { type: "type", ref: websiteEl.ref, text: "https://zeta.example" },
              { type: "click", ref: subEl.ref, purpose: "submit" },
            ],
          };
        }
        waitCalls++;
        return { thought: "wait sending", action: { type: "wait", seconds: 1 } };
      },
    },
  );
  const done = store.getJob(job.id)!;
  assert.ok(done.submissionIntentAt);
  assert.equal(done.status, "uncertain");
  assert.equal(done.blockCode, "captcha_unsolvable");
  assert.ok(waitCalls <= 2, `should escalate after 1 wait when Sending button + Turnstile detected (waits=${waitCalls})`);
});

test("disabled Sending submit button without visible captcha stops cleanly after one warning", async () => {
  const { store } = setup();
  const stuckNoCapHtml = `<!doctype html><html><body>
    <form onsubmit="event.preventDefault(); const b=document.getElementById('sub'); b.disabled=true; b.textContent='Submitting…';">
      <input name="website" placeholder="Website URL">
      <button id="sub" type="submit">Submit</button>
    </form>
  </body></html>`;

  store.addSite("https://stuck-nocap.test/submit");
  store.createBatch({ name: "stuck-no-cap", kind: "publish", hosts: ["stuck-nocap.test"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let sawPendingWarning = false;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://stuck-nocap.test/**", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: stuckNoCapHtml }));
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as Ctx;
        if (ctx.history.some((h) => h.result.includes("提交按钮持续处于"))) sawPendingWarning = true;
        const els = parseModelElements(ctx.page.elements);
        const websiteEl = els.find((e) => e.name.includes("Website"));
        const subEl = els.find((e) => e.name === "Submit");
        if (ctx.history.length === 0 && websiteEl && subEl) {
          return {
            thought: "fill and submit",
            actions: [
              { type: "type", ref: websiteEl.ref, text: "https://zeta.example" },
              { type: "click", ref: subEl.ref, purpose: "submit" },
            ],
          };
        }
        return { thought: "wait", action: { type: "wait", seconds: 1 } };
      },
    },
  );
  assert.equal(sawPendingWarning, true);
  const done = store.getJob(job.id)!;
  assert.ok(done.submissionIntentAt);
  assert.equal(done.status, "uncertain");
  assert.equal(done.blockCode, "site_broken");
  assert.match(done.reason ?? "", /Submitting…/);
  assert.equal(findPendingSubmitButton({ pageId: 1, url: "", title: "", pages: [], text: "", elements: [{ ref: "e1", tag: "button", name: "Submitting…", disabled: true }], dialogs: [] })?.name, "Submitting…");
});

test("extractAndNormalizeActions allows up to 15 batched actions per turn and caps at 15", () => {
  const mkBatch = (n: number) => ({
    thought: "fill entire form",
    actions: Array.from({ length: n }, (_, i) => ({ type: "type", ref: `e${i + 1}`, text: `val${i + 1}` })),
  });
  const batch12 = extractAndNormalizeActions(mkBatch(12));
  assert.equal(batch12.length, 12);
  const batch20 = extractAndNormalizeActions(mkBatch(20));
  assert.equal(batch20.length, 15);
});

test("judgeBoostLinkCandidate uses live public page semantics instead of URL keyword blacklists", async () => {
  let receivedPayload: Record<string, unknown> | null = null;
  const mockJudge = async (_sys: string, user: string) => {
    receivedPayload = JSON.parse(user) as Record<string, unknown>;
    const page = (receivedPayload as { publicPage: { title?: string | null; excerpt?: string | null } }).publicPage;
    if (page.excerpt?.includes("Submit a tool form")) {
      return { capture: false, pageRole: "表单或状态页", reason: "公开页仍是投稿表单，不是项目专属详情页" };
    }
    return { capture: true, pageRole: "专属详情页", reason: "已公开上线的独立项目详情页" };
  };

  // 1) 真实公开详情页：通过语义判断入池，并收到真实公开标题与正文
  const detailDecision = await judgeBoostLinkCandidate(
    {
      checkedUrl: "https://dir.example/tools/zeta",
      pageTitle: "Zeta AI - Desktop Widgets",
      pageExcerpt: "Zeta AI turns any website into a macOS desktop widget.",
      foundHref: "https://zeta.example",
      anchorText: "Zeta AI",
      linkRel: "dofollow",
      landingPageUrl: "https://zeta.example",
      projectName: "Zeta",
      linkType: "工具目录",
      jobKind: "publish",
    },
    mockJudge,
  );
  assert.equal(detailDecision.capture, true);
  assert.equal(detailDecision.pageRole, "专属详情页");
  assert.equal((receivedPayload as { publicPage: { title: string } } | null)?.publicPage.title, "Zeta AI - Desktop Widgets");

  // 2) 投稿表单页即使路径不是常规词、或 agent 误设了 agentNeedsBoost=true，语义判断基于公开正文仍拒绝
  const formDecision = await judgeBoostLinkCandidate(
    {
      checkedUrl: "https://dir.example/contribute-app",
      pageTitle: "Contribute Your App",
      pageExcerpt: "Submit a tool form: fill in your product URL and wait for editor approval.",
      landingPageUrl: "https://zeta.example",
      projectName: "Zeta",
      linkType: "工具目录",
      jobKind: "publish",
      agentNeedsBoost: true,
      agentBoostReason: "审核通过后会生成详情页",
    },
    mockJudge,
  );
  assert.equal(formDecision.capture, false);

  // 3) 结构性底线：项目自有域名与第三方根首页直接跳过，不浪费模型调用
  let called = 0;
  const countingModel = async () => {
    called++;
    return { capture: true, pageRole: "专属详情页", reason: "should not be called" };
  };
  assert.equal(
    (await judgeBoostLinkCandidate({ checkedUrl: "https://zeta.example/blog/post", landingPageUrl: "https://zeta.example", projectName: "Zeta", jobKind: "publish" }, countingModel)).capture,
    false,
  );
  assert.equal(
    (await judgeBoostLinkCandidate({ checkedUrl: "https://dir.example/", landingPageUrl: "https://zeta.example", projectName: "Zeta", jobKind: "publish" }, countingModel)).capture,
    false,
  );
  assert.equal(called, 0);

  // 4) 未上线（verifyJob 未命中）任务即使 agent 标了 needsBoost=true，也绝不提前入待引流池
  const { store } = setup();
  store.addSite("https://pending.example/submit");
  store.createBatch({ name: "pending-no-boost", kind: "publish", hosts: ["pending.example"], projectIds: ["p1"] });
  const pendingJob = store.claimNextJob()!;
  store.markSubmissionIntent(pendingJob.id);
  store.updateJob(pendingJob.id, {
    status: "submitted",
    resultUrl: "https://pending.example/submit",
    content: { boostHint: { needsBoost: true, boostReason: "审核后将生成详情页" } },
  });
  await verifyJob(
    store,
    store.getJob(pendingJob.id)!,
    undefined,
    async (url) => ({ found: false, checkedUrl: url, method: "http", textFound: false }),
    null,
    { discoverListings: async () => [], boostJudgeModel: countingModel },
  );
  assert.equal(store.listBoostLinks("p1").records.length, 0);
  assert.equal(called, 0);
});

test("randomWesternDisplayName and createTaskIdentity generate varied Western names without Alex Chen", () => {
  const prevName = process.env.PUBLISH_ACCOUNT_NAME;
  const prevUser = process.env.PUBLISH_ACCOUNT_USERNAME;
  delete process.env.PUBLISH_ACCOUNT_NAME;
  delete process.env.PUBLISH_ACCOUNT_USERNAME;
  try {
    const names = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const name = randomWesternDisplayName();
      assert.notEqual(name, "Alex Chen");
      assert.match(name, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
      names.add(name);
    }
    assert.ok(names.size >= 10, `expected varied Western names, got ${names.size}`);

    const fresh = createTaskIdentity();
    const expectedPrefix = fresh.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "");
    assert.ok(fresh.usernameHint.startsWith(expectedPrefix), `username ${fresh.usernameHint} should match ${fresh.displayName}`);

    // 老站点已保存用户名必须继续复用
    const reused = createTaskIdentity("username: existinguser42");
    assert.equal(reused.usernameHint, "existinguser42");
  } finally {
    if (prevName === undefined) delete process.env.PUBLISH_ACCOUNT_NAME;
    else process.env.PUBLISH_ACCOUNT_NAME = prevName;
    if (prevUser === undefined) delete process.env.PUBLISH_ACCOUNT_USERNAME;
    else process.env.PUBLISH_ACCOUNT_USERNAME = prevUser;
  }
});

test("single blog comment can receive and mention multiple secondaryBoostLinks at once", async () => {
  const { store } = setup();
  const l1 = store.addBoostLink("p1", { url: "https://profile.example.net/u/zeta", sourceHost: "profile.example.net", targetMentions: 3 }).link;
  const l2 = store.addBoostLink("p1", { url: "https://parsers.vc/startup/zeta.example", sourceHost: "parsers.vc", targetMentions: 3 }).link;
  const l3 = store.addBoostLink("p1", { url: "https://aitools.example/tools/zeta", sourceHost: "aitools.example", targetMentions: 3 }).link;

  store.createBatch({ name: "multi-boost", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let sawCount = 0;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession,
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "ugc", method: "http" }),
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as {
          page: { elements: Array<{ ref: string; name: string }>; text: string };
          project?: { secondaryBoostLinks?: Array<{ url: string }> };
        };
        sawCount = ctx.project?.secondaryBoostLinks?.length ?? 0;
        if (ctx.page.text.includes("awaiting moderation")) {
          return { thought: "done", action: { type: "finish", outcome: "submitted", reason: "已发出", evidence: "Your comment is awaiting moderation" } };
        }
        const ref = (n: string) => by(n)(ctx);
        // Include first 2 boost URLs in this single comment
        return {
          thought: "submit comment with 2 boost links",
          actions: [
            { type: "type", ref: ref("Comment"), text: `Great breakdown! More notes archived at ${l1.url} and ${l2.url}.` },
            { type: "type", ref: ref("Website"), text: "https://zeta.example" },
            { type: "click", ref: ref("Post Comment"), purpose: "submit" },
          ],
        };
      },
    },
  );

  assert.equal(sawCount, 3, "agent receives all 3 active secondaryBoostLinks");
  const list = store.listBoostLinks("p1").records;
  assert.equal(list.find((r) => r.id === l1.id)?.mentionCount, 1);
  assert.equal(list.find((r) => r.id === l2.id)?.mentionCount, 1);
  assert.equal(list.find((r) => r.id === l3.id)?.mentionCount, 0);
});

test("submit click captures POST JSON receipt for the model and saves sanitized API endpoint note to site aiNotes", async () => {
  const { store } = setup();
  store.addSite("https://ajax-dir.test/submit");
  store.createBatch({ name: "net-cap", kind: "publish", hosts: ["ajax-dir.test"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let sawNetworkReceipt = "";

  const makeAjaxSession = async (domains: string[]) => {
    const ctx = await browser.newContext();
    await ctx.route("https://ajax-dir.test/**", async (route) => {
      const req = route.request();
      if (req.url().endsWith("/api/submit") && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ code: 0, msg: "Submission queued for editorial review" }),
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <input id="site_name" placeholder="Tool Name">
          <input id="site_url" placeholder="Website URL">
          <button id="sub" onclick="fetch('/api/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:document.getElementById('site_name').value,website:document.getElementById('site_url').value})})">Submit Tool</button>
        </body></html>`,
      });
    });
    return new BrowserSession(ctx, await ctx.newPage(), domains);
  };

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: makeAjaxSession,
      checkLink: async (url) => ({ found: false, checkedUrl: url, method: "http" }),
      model: async (_sys, user) => {
        const ctx = JSON.parse(user) as Ctx;
        const submitStep = ctx.history.find((h) => h.result.includes("提交接口回执："));
        if (submitStep) {
          sawNetworkReceipt = submitStep.result;
          return {
            thought: "got API receipt",
            action: {
              type: "finish",
              outcome: "submitted",
              reason: "接口已返回 200 提交成功",
              evidence: "Submission queued for editorial review",
              linkType: "工具目录",
              attributes: { auth: "none", captcha: "none" },
            },
          };
        }
        const ref = (n: string) => by(n)(ctx);
        return {
          thought: "fill and submit via ajax",
          actions: [
            { type: "type", ref: ref("Tool Name"), text: "Zeta" },
            { type: "type", ref: ref("Website URL"), text: "https://zeta.example" },
            { type: "click", ref: ref("Submit Tool"), purpose: "submit" },
          ],
        };
      },
    },
  );

  assert.match(sawNetworkReceipt, /POST \/api\/submit → 200/);
  assert.match(sawNetworkReceipt, /Submission queued for editorial review/);
  const done = store.getJob(job.id)!;
  assert.equal(done.status, "submitted");
  const pb = store.getPlaybook("ajax-dir.test")!;
  assert.match(pb.aiNotes, /### 提交接口记录/);
  assert.match(pb.aiNotes, /\[POST ajax-dir\.test\/api\/submit\]/);
  assert.match(pb.aiNotes, /字段: name,website/);
  assert.match(pb.aiNotes, /具备直接接口提交条件（免登录无验证码）/);
});

test("permission prompt parks job for human and resumes after takeOver; skipHuman fails cleanly without closing tabs error", async () => {
  const { store } = setup();
  store.addSite("https://perm-site.test/submit");
  store.createBatch({ name: "perm-interactive", kind: "publish", hosts: ["perm-site.test"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let interrupted = true;
  let takeOverCalls = 0;
  let waitedStatus = "";

  const mockSession = {
    extraAllowedUrls: new Set<string>(),
    isAllowedUrl: (url: string) => url.startsWith("https://perm-site.test"),
    goto: async () => undefined,
    settle: async () => undefined,
    snapshot: async () => ({
      url: "https://perm-site.test/submit",
      title: "Submit Form",
      text: "Submit your link below\nSubmission received!",
      elements: [
        { ref: "e1", tag: "textarea", type: "textarea", name: "Comment", value: "" },
        { ref: "e2", tag: "button", type: "submit", name: "Post Comment", value: "" },
      ],
      pages: [{ id: 1, url: "https://perm-site.test/submit", title: "Submit Form" }],
      pageId: 1,
      scroll: { y: 0, height: 600, viewport: 600 },
      dialogs: [],
      captchas: [],
    }),
    click: async () => {
      if (interrupted) throw new Error("A browser permission prompt for camera has appeared.");
    },
    type: async () => undefined,
    insertLinkedHtml: async () => "dom_insert",
    fillPassword: async () => undefined,
    select: async () => undefined,
    check: async () => undefined,
    upload: async () => undefined,
    press: async () => undefined,
    scroll: async () => "done",
    switchTo: async () => undefined,
    findLink: async () => null,
    countTexts: async (snippets: string[]) => snippets.map(() => 0),
    pageText: async () => "Submit your link below\nSubmission received!",
    currentUrl: async () => "https://perm-site.test/submit",
    wait: async () => undefined,
    bringToFront: async () => undefined,
    evalString: async () => ({ text: "", inputs: 1 }) as never,
    screenshot: async () => undefined,
    captureLinkScreenshot: async () => false,
    beginNetworkCapture: async () => undefined,
    collectSubmitNetwork: async () => [],
    googleSignIn: async () => ({ status: "ok" as const, detail: "" }),
    searchGmail: async () => [],
    handOff: async () => undefined,
    takeOver: async () => {
      takeOverCalls++;
      interrupted = false;
    },
    close: async () => undefined,
  };

  let stepCall = 0;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async () => mockSession,
      checkLink: async (url) => ({ found: false, checkedUrl: url, method: "http" }),
      waitForHuman: async (id) => {
        await new Promise((r) => setTimeout(r, 10));
        waitedStatus = store.getJob(id)?.status ?? "";
        return "continue" as const;
      },
      model: async () => {
        stepCall++;
        if (stepCall === 1) {
          return {
            thought: "fill and submit",
            actions: [
              { type: "type", ref: "e1", text: "Great tool https://zeta.example" },
              { type: "click", ref: "e2", purpose: "submit" },
            ],
          };
        }
        if (stepCall === 2) {
          return {
            thought: "submit again after user dismissed permission prompt",
            action: { type: "click", ref: "e2", purpose: "submit" },
          };
        }
        return {
          thought: "finish submitted",
          action: {
            type: "finish",
            outcome: "submitted",
            reason: "弹窗关闭后提交成功",
            evidence: "Submission received!",
          },
        };
      },
    },
  );

  assert.equal(waitedStatus, "needs_human");
  assert.equal(takeOverCalls, 1);
  assert.equal(store.getJob(job.id)?.status, "submitted");

  // Unattended skipHuman mode should fail with explicit permission prompt message (not closed tabs) and leave site unblocked.
  store.addSite("https://perm-skip.test/submit");
  store.createBatch({ name: "perm-skip", kind: "publish", hosts: ["perm-skip.test"], projectIds: ["p1"], skipHuman: true });
  const skipJob = store.claimNextJob()!;
  await assert.rejects(
    runJob(
      store,
      skipJob,
      { cancelled: () => false },
      {
        newSession: async () => ({
          ...mockSession,
          isAllowedUrl: (url: string) => url.startsWith("https://perm-skip.test"),
          click: async () => {
            throw new Error("A browser permission prompt for notifications has appeared.");
          },
        }),
        checkLink: async (url) => ({ found: false, checkedUrl: url, method: "http" }),
        model: async () => ({
          thought: "click submit",
          action: { type: "click", ref: "e2", purpose: "submit" },
        }),
      },
    ),
    /浏览器弹出权限弹窗/,
  );
  assert.notEqual(store.getSite("perm-skip.test")?.status, "blocked");
});

test("site tags and step-1 thinking guide platform identification", async () => {
  const { store } = setup();
  store.addSite("https://linktr.ee/", "Linktree Profile");
  store.tags.addSiteTag("linktr.ee", { dimension: "site_type", name: "个人资料页" });
  store.createBatch({ name: "tags-think", kind: "explore", hosts: ["linktr.ee"], projectIds: [] });
  const job = store.claimNextJob()!;

  const thinkingFlags: boolean[] = [];
  let sawTagInContext = false;
  let sawPlatformPrompt = false;
  let calls = 0;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async () => ({
        extraAllowedUrls: new Set<string>(),
        isAllowedUrl: (u: string) => u.startsWith("https://linktr.ee"),
        goto: async () => undefined,
        settle: async () => undefined,
        snapshot: async () => ({
          url: "https://linktr.ee/",
          title: "Linktree",
          text: "Create your Linktree profile",
          elements: [{ ref: "e1", tag: "button", type: "button", name: "Sign up free", value: "" }],
          pages: [{ id: 1, url: "https://linktr.ee/", title: "Linktree" }],
          pageId: 1,
          scroll: { y: 0, height: 600, viewport: 600 },
          dialogs: [],
          captchas: [],
        }),
        click: async () => undefined,
        type: async () => undefined,
        insertLinkedHtml: async () => "dom_insert",
        fillPassword: async () => undefined,
        select: async () => undefined,
        check: async () => undefined,
        upload: async () => undefined,
        press: async () => undefined,
        scroll: async () => "done",
        switchTo: async () => undefined,
        findLink: async () => null,
        countTexts: async (snippets: string[]) => snippets.map(() => 0),
        pageText: async () => "Create your Linktree profile",
        currentUrl: async () => "https://linktr.ee/",
        wait: async () => undefined,
        bringToFront: async () => undefined,
        evalString: async () => ({ text: "", inputs: 1 }) as never,
        screenshot: async () => undefined,
        captureLinkScreenshot: async () => false,
        beginNetworkCapture: async () => undefined,
        collectSubmitNetwork: async () => [],
        googleSignIn: async () => ({ status: "ok" as const, detail: "" }),
        searchGmail: async () => [],
        handOff: async () => undefined,
        takeOver: async () => undefined,
        close: async () => undefined,
      }),
      model: async (sys, user, opts) => {
        calls++;
        thinkingFlags.push(Boolean(opts?.enableThinking));
        if (sys.includes("先识别站点定位，再按平台模式行动") && sys.includes("linktr.ee")) sawPlatformPrompt = true;
        const parsed = JSON.parse(user) as { site?: { tags?: string[] } };
        if (parsed.site?.tags?.includes("个人资料页")) sawTagInContext = true;
        if (calls === 1) {
          return { thought: "known link-in-bio platform", action: { type: "click", ref: "e1", purpose: "normal" } };
        }
        return {
          thought: "done exploring",
          action: {
            type: "finish",
            outcome: "explored",
            canPlaceLinks: true,
            linkType: "用户资料页",
            reason: "已识别个人主页平台入口",
          },
        };
      },
    },
  );

  assert.equal(sawPlatformPrompt, true);
  assert.equal(sawTagInContext, true);
  assert.deepEqual(thinkingFlags, [true, false]);
  assert.equal(store.getSite("linktr.ee")?.status, "workable");
});

test("reusable account identity avoids project names, blocks manual password typing, and records reuse note for next project", async () => {
  const { store } = setup();
  store.addSite("https://bio-site.test/signup");
  store.createBatch({ name: "acct-reuse", kind: "publish", hosts: ["bio-site.test"], projectIds: ["p1"] });
  const job1 = store.claimNextJob()!;

  const makeBioSession = async (domains: string[]) => {
    const ctx = await browser.newContext();
    await ctx.route("https://bio-site.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <form onsubmit="event.preventDefault();document.getElementById('msg').innerHTML='<a href=\\'https://zeta.example\\'>Zeta</a>';">
            <label for="u">Username</label><input id="u">
            <label for="p">Password</label><input id="p" type="password">
            <label for="w">Website</label><input id="w">
            <button type="submit">Create Profile</button>
          </form>
          <div id="msg"></div>
        </body></html>`,
      }),
    );
    return new BrowserSession(ctx, await ctx.newPage(), domains);
  };

  let firstIdentity: { displayName?: string; usernameHint?: string } = {};
  let refusedPwdType = "";
  let step1 = 0;

  await runJob(
    store,
    job1,
    { cancelled: () => false },
    {
      newSession: makeBioSession,
      checkLink: async (url) => ({ found: true, checkedUrl: url, method: "http", rel: "nofollow" }),
      model: async (_sys, user) => {
        step1++;
        const ctx = JSON.parse(user) as Ctx & { identity?: { displayName?: string; usernameHint?: string } };
        if (step1 === 1) {
          firstIdentity = ctx.identity ?? {};
          return { thought: "try manual pwd type", action: { type: "type", ref: by("Password")(ctx), text: "manual123" } };
        }
        if (step1 === 2) {
          refusedPwdType = ctx.history.at(-1)?.result ?? "";
          return {
            thought: "fill generic reusable account",
            actions: [
              { type: "type", ref: by("Username")(ctx), text: "alexchen26" },
              { type: "fill_password", ref: by("Password")(ctx) },
              { type: "type", ref: by("Website")(ctx), text: "https://zeta.example" },
              { type: "click", ref: by("Create Profile")(ctx), purpose: "submit" },
            ],
          };
        }
        return {
          thought: "profile created",
          action: {
            type: "finish",
            outcome: "submitted",
            reason: "已注册通用资料页账号并发布链接",
            resultUrl: "https://bio-site.test/u/alexchen26",
            linkType: "用户资料页",
            evidence: "Zeta",
          },
        };
      },
    },
  );

  assert.doesNotMatch(firstIdentity.displayName ?? "", /zeta/i);
  assert.doesNotMatch(firstIdentity.usernameHint ?? "", /zeta/i);
  assert.match(refusedPwdType, /密码框严禁用 type 手动输入/);

  const savedAcc = store.getAccount("https://bio-site.test")!;
  assert.equal(savedAcc.status, "verified");
  assert.match(savedAcc.note ?? "", /username: alexchen26/);
  const notes = store.getPlaybook("bio-site.test")!.aiNotes;
  assert.match(notes, /### 站点复用账号/);
  assert.match(notes, /用户名: alexchen26/);
  assert.match(notes, /已加密存入本站账号库/);
  assert.match(notes, /主页: https:\/\/bio-site\.test\/u\/alexchen26/);
  assert.doesNotMatch(notes, /manual123/);

  store.createBatch({ name: "acct-reuse-2", kind: "publish", hosts: ["bio-site.test"], projectIds: ["p2"] });
  const job2 = store.claimNextJob()!;
  let reusedIdentityHint = "";
  let sawAccountNoteInSecondProject = false;
  await runJob(
    store,
    job2,
    { cancelled: () => false },
    {
      newSession: makeBioSession,
      checkLink: async (url) => ({ found: false, checkedUrl: url, method: "http" }),
      model: async (_sys, user) => {
        const parsed = JSON.parse(user) as { identity?: { usernameHint?: string }; playbook?: { aiNotes?: string } };
        reusedIdentityHint = parsed.identity?.usernameHint ?? "";
        sawAccountNoteInSecondProject = /### 站点复用账号/.test(parsed.playbook?.aiNotes ?? "");
        return {
          thought: "stop check",
          action: { type: "finish", outcome: "blocked", blockCode: "other", reason: "测试退出" },
        };
      },
    },
  );
  assert.equal(reusedIdentityHint, "alexchen26");
  assert.equal(sawAccountNoteInSecondProject, true);
});

test("upload_document generates valid PDF/DOC/TXT attachment and SYSTEM enforces proactive backlink strategy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-doc-gen-"));
  try {
    const pdfPath = generateAttachmentFile({
      dir,
      fileStem: "guide",
      format: "pdf",
      title: "Study Aid & Resource",
      body: "Helpful online tool guide for students and creators.",
      url: "https://zeta.example",
    });
    const pdfRaw = readFileSync(pdfPath, "latin1");
    assert.match(pdfRaw, /^%PDF-1\.4/);
    assert.match(pdfRaw, /xref/);
    assert.match(pdfRaw, /%%EOF/);
    assert.match(pdfRaw, /Study Aid & Resource/);
    assert.match(pdfRaw, /https:\/\/zeta\.example/);

    const docPath = generateAttachmentFile({
      dir,
      fileStem: "guide",
      format: "doc",
      title: "Study Resource",
      body: "Summary body",
      url: "https://zeta.example",
    });
    assert.match(readFileSync(docPath, "utf8"), /^\{\\rtf1/);

    const txtPath = generateAttachmentFile({
      dir,
      fileStem: "guide",
      format: "txt",
      title: "Study Resource",
      body: "Summary body",
      url: "https://zeta.example",
    });
    assert.match(readFileSync(txtPath, "utf8"), /https:\/\/zeta\.example/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const { store } = setup();
  store.addSite("https://edu-doc.test/submit");
  store.createBatch({ name: "doc-upload", kind: "publish", hosts: ["edu-doc.test"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let uploadedMeta = "";
  let sawProactivePrompt = false;
  let step = 0;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://edu-doc.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault();const f=document.getElementById('doc').files[0];document.getElementById('out').textContent=f?('Uploaded:'+f.name+':'+f.size):'NoFile';">
                <label for="desc">Description</label><textarea id="desc"></textarea>
                <label for="doc">Attachment</label><input id="doc" type="file" accept=".pdf,.doc,.docx">
                <button type="submit">Submit Resource</button>
              </form>
              <div id="out"></div>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: false, checkedUrl: url, method: "http" }),
      model: async (sys, user) => {
        step++;
        if (sys.includes("积极发链原则（竞品能发就能发）") && sys.includes("upload_document")) sawProactivePrompt = true;
        const ctx = JSON.parse(user) as Ctx;
        if (step === 1) {
          return {
            thought: "fill description and upload pdf",
            actions: [
              { type: "type", ref: by("Description")(ctx), text: "Helpful student reference https://zeta.example" },
              { type: "upload_document", ref: by("Attachment")(ctx), format: "pdf", title: "Student Reference Guide", body: "Resource overview for learners." },
              { type: "click", ref: by("Submit Resource")(ctx), purpose: "submit" },
            ],
          };
        }
        uploadedMeta = ctx.page.text;
        return {
          thought: "submitted with attachment",
          action: {
            type: "finish",
            outcome: "submitted",
            reason: "已附带 PDF 文档提交审核",
            evidence: "Uploaded:",
          },
        };
      },
    },
  );

  assert.equal(sawProactivePrompt, true);
  assert.match(uploadedMeta, /Uploaded:[^\s:]+\.pdf:\d{3,}/);
  assert.equal(store.getJob(job.id)?.status, "submitted");
});

test("campaignGoal overrides target inner page URL, anchorTexts and passes goal note to agent", async () => {
  const { store } = setup();
  store.addSite("https://inner-blog.test/post");
  store.createBatch({
    name: "inner-goal",
    kind: "publish",
    hosts: ["inner-blog.test"],
    projectIds: ["p1"],
    campaignGoal: {
      targetUrl: "https://zeta.example/tools/lyrics-video",
      anchorTexts: ["lyrics video maker"],
      note: "围绕歌词视频工具卖点推荐内页",
    },
  });
  const job = store.claimNextJob()!;

  let observedProject: { landingPageUrl?: string; anchorTexts?: string[]; campaignGoal?: { targetUrl?: string; note?: string } } = {};
  let verifiedTarget = "";
  let step = 0;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://inner-blog.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault();document.getElementById('out').innerHTML='<a href=\\'https://zeta.example/tools/lyrics-video\\'>lyrics video maker</a>';">
                <label for="c">Comment</label><textarea id="c"></textarea>
                <button type="submit">Post Comment</button>
              </form>
              <div id="out"></div>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (pageUrl, landingUrl) => {
        verifiedTarget = landingUrl;
        return { found: true, checkedUrl: pageUrl, href: landingUrl, rel: "dofollow", method: "http" };
      },
      model: async (_sys, user) => {
        step++;
        const ctx = JSON.parse(user) as Ctx & {
          project?: { landingPageUrl?: string; anchorTexts?: string[]; campaignGoal?: { targetUrl?: string; note?: string } };
        };
        if (step === 1) {
          observedProject = ctx.project ?? {};
          return {
            thought: "post comment linking to inner page",
            actions: [
              { type: "type", ref: by("Comment")(ctx), text: `Check this <a href="${ctx.project!.landingPageUrl}">lyrics video maker</a> out.` },
              { type: "click", ref: by("Post Comment")(ctx), purpose: "submit" },
            ],
          };
        }
        return {
          thought: "submitted inner page link",
          action: {
            type: "finish",
            outcome: "submitted",
            reason: "已按建设目标发布内页外链",
            evidence: "lyrics video maker",
          },
        };
      },
    },
  );

  assert.equal(observedProject.landingPageUrl, "https://zeta.example/tools/lyrics-video");
  assert.deepEqual(observedProject.anchorTexts, ["lyrics video maker"]);
  assert.equal(observedProject.campaignGoal?.note, "围绕歌词视频工具卖点推荐内页");
  assert.equal(verifiedTarget, "https://zeta.example/tools/lyrics-video");
  assert.equal(store.getJob(job.id)?.status, "live");
});

test("formatEmailMessagesForModel prioritizes confirmation links and runJob keeps full check_email links without 220-char truncation", async () => {
  const formatted = JSON.parse(
    formatEmailMessagesForModel([
      {
        subject: "Ernie Ball Forums - Account confirmation required",
        from: "tester8294@example.org",
        codes: ["82674"],
        links: [
          "https://forums.ernieball.com/",
          "https://forums.ernieball.com/account-confirmation/demo-site26.82674/email?c=4oig0_dD1sBYvAAD",
          "https://forums.ernieball.com/help/terms/",
        ],
        text: "A".repeat(800),
      },
    ]),
  ) as Array<{ links: string[]; text: string }>;
  assert.equal(
    formatted[0].links[0],
    "https://forums.ernieball.com/account-confirmation/demo-site26.82674/email?c=4oig0_dD1sBYvAAD",
  );
  assert.equal(formatted[0].text.length, 400);

  const { store } = setup();
  store.createBatch({ name: "mail-check", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const confirmUrl = "https://blog.example.com/account-confirmation/demo-site26.82674/email?c=4oig0_dD1sBYvAAD";
  let step = 0;
  let observedHistoryResult = "";
  let navigatedConfirmUrl = "";

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) => {
          const url = route.request().url();
          if (url === confirmUrl) {
            navigatedConfirmUrl = url;
            return route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body>Confirmed</body></html>" });
          }
          return route.fulfill({ contentType: "text/html", body: PAGE });
        });
        const session = new BrowserSession(ctx, await ctx.newPage(), domains);
        session.searchGmail = async () => [
          {
            subject: "Account confirmation required — please verify your registration today",
            from: "webmaster@blog.example.com",
            codes: ["82674"],
            links: ["https://blog.example.com/", confirmUrl],
            text: "Please confirm your email address by clicking the link inside this message. " + "x".repeat(300),
          },
        ];
        return session;
      },
      model: async (_sys, user) => {
        step++;
        const parsed = JSON.parse(user) as Ctx & { history: Array<{ action: string; result: string }> };
        if (step === 1) {
          return { thought: "check confirmation email", action: { type: "check_email", query: "blog.example.com" } };
        }
        if (step === 2) {
          observedHistoryResult = parsed.history.at(-1)?.result ?? "";
          const msg = JSON.parse(observedHistoryResult) as Array<{ links: string[] }>;
          return { thought: "open full confirmation url", action: { type: "navigate", url: msg[0].links[0] } };
        }
        return {
          thought: "stop",
          action: { type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "测试结束" },
        };
      },
    },
  );

  assert.ok(observedHistoryResult.length > 220, "check_email result must not be truncated to 220 chars");
  assert.ok(observedHistoryResult.includes("?c=4oig0_dD1sBYvAAD"), "full confirmation query token must reach model");
  assert.equal(navigatedConfirmUrl, confirmUrl);
});

test("isAuthOrRegisterContext and shouldRollbackSubmissionIntent prevent register lockouts and false 0-POST/4xx submission intents", async () => {
  assert.equal(isAuthOrRegisterContext("https://www.modwiggler.com/forum/ucp.php?mode=register"), true);
  assert.equal(isAuthOrRegisterContext("https://blog.example.com/post-1", { name: "Register" }), true);
  assert.equal(isAuthOrRegisterContext("https://blog.example.com/post-1", { name: "Post Comment" }), false);

  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "",
    }),
    true,
  );
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      networkCaptured: true,
      netReqs: [{
        method: "POST", url: "https://blog.example.com/submit", resourceType: "fetch",
        payloadFormat: "json", fieldKeys: [], hasCsrfOrNonce: false, hasCaptchaField: false,
        status: 422, mimeType: "application/json", state: "error", errorText: "", responsePreview: "validation error",
      }],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "",
    }),
    true,
  );
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      networkCaptured: true,
      netReqs: [{
        method: "POST", url: "https://blog.example.com/submit", resourceType: "fetch",
        payloadFormat: "json", fieldKeys: [], hasCsrfOrNonce: false, hasCaptchaField: false,
        status: 200, mimeType: "application/json", state: "ok", errorText: "", responsePreview: "ok",
      }],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "",
    }),
    false,
  );
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: true,
      networkCaptured: true,
      netReqs: [],
      sameUrl: true,
      hasLink: false,
      textShown: false,
      addedText: "Your comment is awaiting moderation",
    }),
    false,
  );

  // End-to-end 1: register page click with purpose=submit must NOT reject for missing project link or set submissionIntentAt
  const { store } = setup();
  store.updateSite("blog.example.com", { entryUrl: "https://blog.example.com/forum/ucp.php?mode=register" });
  store.createBatch({ name: "reg-guard", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const regJob = store.claimNextJob()!;
  let regStep = 0;
  let regClickResult = "";
  await runJob(
    store,
    regJob,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault()"><label for="why">Why join?</label><textarea id="why"></textarea><button type="submit">Submit</button></form>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      model: async (_sys, user) => {
        regStep++;
        const ctx = JSON.parse(user) as Ctx;
        if (regStep === 1) {
          return {
            thought: "fill reason and click register submit",
            actions: [
              { type: "type", ref: by("Why join?")(ctx), text: "I build modular synths as a hobby and follow DIY power supply threads." },
              { type: "click", ref: by("Submit")(ctx), purpose: "submit" },
            ],
          };
        }
        regClickResult = ctx.history.at(-1)?.result ?? "";
        return { thought: "stop", action: { type: "finish", outcome: "blocked", blockCode: "captcha_unsolvable", reason: "注册页验证" } };
      },
    },
  );
  assert.ok(regClickResult.includes("注册/登录环节"), `unexpected register click result: ${regClickResult}`);
  assert.equal(store.getJob(regJob.id)?.submissionIntentAt, null, "register page click must not set submissionIntentAt");
  assert.equal(store.getJob(regJob.id)?.status, "blocked");

  // End-to-end 2: 0 POST + empty diff rolls back submissionIntentAt and prevents false uncertain
  store.createBatch({ name: "zero-post", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  const submitJob = store.claimNextJob()!;
  let sStep = 0;
  let zeroPostResult = "";
  await runJob(
    store,
    submitJob,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://dir.example.net/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault()"><label for="c">Comment</label><textarea id="c"></textarea><button type="submit">Post Comment</button></form>
            </body></html>`,
          }),
        );
        const session = new BrowserSession(ctx, await ctx.newPage(), domains);
        session.collectSubmitNetwork = async () => [];
        return session;
      },
      model: async (_sys, user) => {
        sStep++;
        const ctx = JSON.parse(user) as Ctx;
        if (sStep === 1) {
          return {
            thought: "submit comment",
            actions: [
              { type: "type", ref: by("Comment")(ctx), text: `Check out <a href="https://zeta.example">Zeta</a> for AI workflows.` },
              { type: "click", ref: by("Post Comment")(ctx), purpose: "submit" },
            ],
          };
        }
        zeroPostResult = ctx.history.at(-1)?.result ?? "";
        return { thought: "blocked cleanly", action: { type: "finish", outcome: "blocked", blockCode: "captcha_unsolvable", reason: "前端拦截未发出" } };
      },
    },
  );
  assert.ok(zeroPostResult.startsWith("失败：提交未发出（已自动撤销提交锁定）"), `unexpected rollback result: ${zeroPostResult}`);
  assert.equal(store.getJob(submitJob.id)?.submissionIntentAt, null, "0-POST rollback must clear submissionIntentAt");
  assert.equal(store.getJob(submitJob.id)?.status, "blocked", "must end blocked instead of uncertain");
});

test("captcha auto-pass: vision click runs first and only falls back to human/skip when it cannot", async () => {
  assert.equal(
    shouldAttachVerificationImage({
      pageId: 1,
      url: "https://futuretools.io/submit-a-tool",
      title: "Submit A Tool",
      text: "Submit A Tool\nPlease complete the captcha before submitting.\nSubmit Tool",
      elements: [],
      pages: [],
      dialogs: [],
    }),
    true,
  );
  assert.equal(
    shouldAttachVerificationImage({
      pageId: 1,
      url: "https://futuretools.io/submit-a-tool",
      title: "Submit A Tool",
      text: "驗證您是人類",
      elements: [],
      pages: [],
      dialogs: [],
    }),
    true,
  );
  assert.deepEqual(
    detectInteractiveCaptcha({ title: "Submit", text: "Form", captchas: ["reCAPTCHA v3"], elements: [] }, ["弹窗右上角无编号关闭叉号"]),
    null,
    "invisible reCAPTCHA v3 badge must not block normal UI vision_click",
  );
  assert.deepEqual(
    detectInteractiveCaptcha({ title: "Submit", text: "Form", captchas: ["hCaptcha"], elements: [] }, ["任意控件"]),
    { kind: "captcha", label: "hCaptcha" },
  );
  assert.deepEqual(
    detectInteractiveCaptcha({ title: "Submit", text: "Form", captchas: [], elements: [] }, ["九宫格第一行中间的黄色公交车"]),
    { kind: "captcha", label: "人机验证码" },
  );
  assert.equal(MAX_VISION_CLICKS, 16, "restored budget: image-grid clicking needs more than a handful of tries");

  const captchaSession = (solvedFlag: { value: boolean }) => async (domains: string[]) => {
    const ctx = await browser.newContext();
    await ctx.route("https://blog.example.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body><p>Submit A Tool</p></body></html>`,
      }),
    );
    const page = await ctx.newPage();
    const session = new BrowserSession(ctx, page, domains);
    const origSnapshot = session.snapshot.bind(session);
    session.snapshot = async () => ({ ...(await origSnapshot()), captchas: solvedFlag.value ? [] : ["Cloudflare Turnstile"] });
    return session;
  };

  // 1) 无人值守 + 有能力：先自动点验证框，失败后尝试视觉兜底，都不行才按原因码跳过
  {
    const { store } = setup();
    store.createBatch({ name: "auto-captcha-unattended", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
    const job = store.claimNextJob()!;
    let locateCalls = 0;
    let pointerCalls = 0;
    let stepCount = 0;
    const solved = { value: false };
    await runJob(
      store,
      job,
      { cancelled: () => false },
      {
        visionLocateBatch: async ({ targets }) => {
          locateCalls++;
          return targets.map(() => ({ hit: false as const, detail: "not found" }));
        },
        visionClick: async () => {
          pointerCalls++;
          return { hit: false as const, detail: "not found", attempts: 1 };
        },
        newSession: captchaSession(solved),
        model: async () => {
          stepCount++;
          if (stepCount === 1) {
            return { thought: "先点验证框", action: { type: "vision_click", target: "Turnstile 验证复选框" } };
          }
          return { thought: "交给兜底", action: { type: "request_human", kind: "captcha", instruction: "请完成验证" } };
        },
      },
    );
    assert.ok(locateCalls >= 1, "captcha vision_click must reach the locator when the capability is available");
    assert.ok(pointerCalls >= 1, "request_human captcha must try the vision fallback before skipping");
    assert.equal(store.getJob(job.id)?.status, "blocked");
    assert.equal(store.getJob(job.id)?.blockCode, "captcha_unsolvable");
  }

  // 2) 能力被关掉（PUBLISH_VISION_CLICK=false）：零空转，直接按原因码跳过
  {
    process.env.PUBLISH_VISION_CLICK = "false";
    try {
      const { store } = setup();
      store.createBatch({ name: "auto-captcha-disabled", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
      const job = store.claimNextJob()!;
      const solved = { value: false };
      await runJob(
        store,
        job,
        { cancelled: () => false },
        {
          // 不注入任何视觉能力：这条路径必须零空转，绝不能落到真实视觉定位上
          newSession: captchaSession(solved),
          model: async () => ({ thought: "点验证框", action: { type: "vision_click", target: "Turnstile 验证复选框" } }),
        },
      );
      assert.equal(store.getJob(job.id)?.blockCode, "captcha_unsolvable");
      assert.match(store.getJob(job.id)?.reason ?? "", /直接标记跳过/, "with the capability disabled the job is skipped without a single vision call");
    } finally {
      delete process.env.PUBLISH_VISION_CLICK;
    }
  }

  // 3) 有人值守 + 有能力：自动尝试失败后停靠共享实时窗口，人工完成后继续提交
  {
    const { store } = setup();
    store.createBatch({ name: "auto-captcha-supervised", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: false });
    const job = store.claimNextJob()!;
    const solved = { value: false };
    let parked = false;
    let stepCount = 0;
    await runJob(
      store,
      job,
      { cancelled: () => false },
      {
        visionLocateBatch: async ({ targets }) => targets.map(() => ({ hit: false as const, detail: "not found" })),
        visionClick: async () => ({ hit: false as const, detail: "not found", attempts: 1 }),
        waitForHuman: async (jobId) => {
          await new Promise((r) => setTimeout(r, 100));
          parked = store.getJob(jobId)?.status === "needs_human";
          solved.value = true;
          return "continue" as const;
        },
        newSession: async (domains: string[]) => {
          const ctx = await browser.newContext();
          await ctx.route("https://blog.example.com/**", (route) =>
            route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><html><body>
                <form onsubmit="event.preventDefault(); document.body.insertAdjacentHTML('beforeend', '<p>Your submission is pending review</p>');">
                  <label for="c">Message</label><textarea id="c"></textarea>
                  <button type="submit">Submit A Tool</button>
                </form>
              </body></html>`,
            }),
          );
          const page = await ctx.newPage();
          const session = new BrowserSession(ctx, page, domains);
          const origSnapshot = session.snapshot.bind(session);
          session.snapshot = async () => ({ ...(await origSnapshot()), captchas: solved.value ? [] : ["hCaptcha"] });
          return session;
        },
        checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "dofollow" }),
        model: async (_sys, user) => {
          stepCount++;
          const ctx = JSON.parse(user) as Ctx;
          if (stepCount === 1) {
            return { thought: "先自动点", action: { type: "vision_click", target: "hCaptcha 验证复选框" } };
          }
          if (stepCount === 2) {
            return { thought: "自动点不中，交给实时窗口", action: { type: "request_human", kind: "captcha", instruction: "请完成验证" } };
          }
          if (stepCount === 3) {
            return { thought: "人工已完成，填表", action: { type: "type", ref: by("Message")(ctx), text: "Check out <a href=\"https://zeta.example\">Zeta</a> for AI workflows." } };
          }
          if (stepCount === 4) {
            return { thought: "提交", action: { type: "click", ref: by("Submit A Tool")(ctx), purpose: "submit" } };
          }
          return { thought: "done", action: { type: "finish", outcome: "submitted", reason: "提交后进入审核", evidence: "Your submission is pending review" } };
        },
      },
    );
    assert.equal(parked, true, "job parks into the shared live window after the automatic attempts fail");
    assert.equal(store.getJob(job.id)?.status, "live");
  }
});

test("hCaptcha image challenge: dedup is scoped to one round, skip feedback points to Next/refresh, and rounds are capped", async () => {
  assert.equal(classifyCaptchaControl("挑战框右下角的 Next 按钮"), "advance");
  assert.equal(classifyCaptchaControl("hCaptcha 底部的 Verify 按钮"), "advance");
  assert.equal(classifyCaptchaControl("挑战框左下角的刷新图标"), "refresh");
  assert.equal(classifyCaptchaControl("验证码图片右侧的白色绵羊"), null);
  assert.equal(classifyCaptchaControl("九宫格 checkbox 旁的公交车"), null);

  const hcaptchaSession = (clicks: Array<{ x: number; y: number }>) => async (domains: string[]) => {
    const ctx = await browser.newContext();
    await ctx.route("https://blog.example.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: `<!doctype html><html><body><p>Sign up</p></body></html>` }),
    );
    const page = await ctx.newPage();
    const session = new BrowserSession(ctx, page, domains);
    const origSnapshot = session.snapshot.bind(session);
    session.snapshot = async () => ({ ...(await origSnapshot()), captchas: ["hCaptcha"] });
    session.pointerClick = async (x, y) => {
      clicks.push({ x, y });
      return { landedAt: { x, y }, points: 6, hz: 60 };
    };
    return session;
  };
  const locate = async ({ targets }: { targets: string[] }) =>
    targets.map((t) =>
      classifyCaptchaControl(t) === "refresh"
        ? { hit: true as const, x: 40, y: 600, coarse: { x: 40, y: 600 }, detail: "refresh" }
        : classifyCaptchaControl(t)
          ? { hit: true as const, x: 500, y: 600, coarse: { x: 500, y: 600 }, detail: "next" }
          : { hit: true as const, x: 878, y: 416, coarse: { x: 878, y: 416 }, detail: "sheep" },
    );

  // 1) 同一轮重复点同一目标被拦，并提示去点「下一步」；点了「下一步」后同一位置可以再次点击
  {
    const { store } = setup();
    store.createBatch({ name: "hcaptcha-round", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
    const job = store.claimNextJob()!;
    const clicks: Array<{ x: number; y: number }> = [];
    let step = 0;
    let sawDupHint = false;
    await runJob(store, job, { cancelled: () => false }, {
      visionLocateBatch: locate,
      visionClick: async () => ({ hit: false as const, detail: "not found", attempts: 1 }),
      newSession: hcaptchaSession(clicks),
      model: async (_sys, user) => {
        step++;
        if (/下一步 \/ Next \/ 验证 \/ Verify」按钮/.test(user) && /本轮已经点过/.test(user)) sawDupHint = true;
        if (step === 1 || step === 2) return { thought: "点绵羊", action: { type: "vision_click", target: "验证码图片右侧的白色绵羊" } };
        if (step === 3) return { thought: "下一步", action: { type: "vision_click", target: "挑战框右下角的 Next 按钮" } };
        if (step === 4) return { thought: "第二页同位置", action: { type: "vision_click", target: "验证码图片右侧的白色绵羊" } };
        return { thought: "结束", action: { type: "finish", outcome: "blocked", blockCode: "captcha_unsolvable", reason: "test end" } };
      },
    });
    assert.equal(sawDupHint, true, "the dedup skip must tell the agent to click Next/Verify or refresh");
    assert.deepEqual(clicks.map((c) => `${c.x},${c.y}`), ["878,416", "500,600", "878,416"], "same spot is clickable again after advancing to a new round");
  }

  // 2) 换题达到上限还在点选：无人值守直接停止并标记跳过，不再烧步数
  {
    const { store } = setup();
    store.createBatch({ name: "hcaptcha-cap", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
    const job = store.claimNextJob()!;
    const clicks: Array<{ x: number; y: number }> = [];
    let step = 0;
    await runJob(store, job, { cancelled: () => false }, {
      visionLocateBatch: locate,
      visionClick: async () => ({ hit: false as const, detail: "not found", attempts: 1 }),
      newSession: hcaptchaSession(clicks),
      model: async () => {
        step++;
        if (step % 2 === 1) return { thought: "点绵羊", action: { type: "vision_click", target: "验证码图片右侧的白色绵羊" } };
        return { thought: "换题", action: { type: "vision_click", target: "挑战框左下角的刷新图标" } };
      },
    });
    const final = store.getJob(job.id)!;
    assert.equal(final.blockCode, "captcha_unsolvable");
    assert.match(final.reason ?? "", /已换题 3 次/);
    assert.equal(clicks.filter((c) => c.x === 40).length, CAPTCHA_MAX_REFRESHES, "no more refreshes after the cap");
  }
});

test("content_filter 400 strips third-party page text and consecutive normal UI vision_clicks coalesce into 1 batch locate + deduped rapid clicks with a task-wide cap", async () => {
  assert.equal(
    isContentFilterError('DeepSeek 调用失败：400 {"error":{"message":"Volcengine Ark: content_filter"}}'),
    true,
  );
  assert.equal(MAX_VISION_CLICKS, 16);

  const { store } = setup();
  store.createBatch({ name: "cf-and-batch-vc", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"], skipHuman: true });
  const job = store.claimNextJob()!;

  const batchLocateCalls: string[][] = [];
  const clickedCoords: Array<{ x: number; y: number }> = [];
  let modelCalls = 0;
  let sawSanitizedText = false;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      visionLocateBatch: async ({ targets }) => {
        batchLocateCalls.push(targets);
        // 第 1 批返回 3 个目标，其中第 2 个与第 1 个距离 < 24px 应被去重过滤；后续单次调用返回不同新坐标
        if (batchLocateCalls.length === 1) {
          return [
            { hit: true, x: 120, y: 200, coarse: { x: 120, y: 200 }, detail: "hit-0" },
            { hit: true, x: 130, y: 205, coarse: { x: 130, y: 205 }, detail: "hit-dup" },
            { hit: true, x: 260, y: 200, coarse: { x: 260, y: 200 }, detail: "hit-2" },
          ];
        }
        return targets.map((_, idx) => ({
          hit: true as const,
          x: 300 + batchLocateCalls.length * 40 + idx * 40,
          y: 260,
          coarse: { x: 300, y: 260 },
          detail: "hit-more",
        }));
      },
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <p>Sensitive third-party forum thread title causing upstream filter</p>
              <a href="/thread/bad">Sensitive thread link</a>
              <a href="/post-thread">Post thread</a>
              <form onsubmit="event.preventDefault(); document.body.insertAdjacentHTML('beforeend', '<p><a href=\\'https://zeta.example\\'>Zeta</a></p>');">
                <label for="c">Message</label><textarea id="c"></textarea>
                <button type="submit">Post Comment</button>
              </form>
            </body></html>`,
          }),
        );
        const page = await ctx.newPage();
        const session = new BrowserSession(ctx, page, domains);
        session.pointerClick = async (x, y) => {
          clickedCoords.push({ x, y });
          return { landedAt: { x, y }, points: 6, hz: 60 };
        };
        return session;
      },
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "dofollow" }),
      model: async (_sys, user) => {
        modelCalls++;
        const ctx = JSON.parse(user) as Ctx & { page: { elements: Array<{ ref: string; tag?: string; name: string }>; text: string } };
        if (modelCalls === 1) {
          assert.match(ctx.page.text, /Sensitive third-party forum/);
          throw new Error('DeepSeek 调用失败：400 {"error":{"message":"Volcengine Ark: content_filter"}}');
        }
        if (modelCalls === 2) {
          sawSanitizedText = ctx.page.text.includes("第三方正文因触发上游接口内容风控已自动隐藏");
          const els = parseModelElements(ctx.page.elements);
          assert.equal(els.some((e) => e.name === "Sensitive thread link"), false, "non-action forum links stripped");
          assert.equal(els.some((e) => e.name === "Post thread"), true, "key action links preserved");
          return {
            thought: "coalesce 3 consecutive unnumbered UI vision_clicks in one batch",
            actions: [
              { type: "vision_click", target: "无编号引导浮层右上角关闭叉号" },
              { type: "vision_click", target: "重叠在右上角同一位置的关闭图标" },
              { type: "vision_click", target: "无编号标签建议项 AI" },
            ],
          };
        }
        if (modelCalls === 3) {
          // 把剩余配额一次用完（此前实际点下 2 次，再点 MAX_VISION_CLICKS - 2 次正好触顶）
          return {
            thought: "use the remaining UI vision click budget",
            actions: Array.from({ length: MAX_VISION_CLICKS - 2 }, (_, i) => ({
              type: "vision_click",
              target: `无编号标签建议项 Budget-${i}`,
            })),
          };
        }
        if (modelCalls === 4) {
          // 超出的那一次必须被任务级上限拦截
          return {
            thought: "exceed the vision_click limit",
            action: { type: "vision_click", target: "无编号死控件重试" },
          };
        }
        if (modelCalls === 5) {
          assert.match(ctx.history.at(-1)?.result ?? "", new RegExp(`已达上限（${MAX_VISION_CLICKS} 次）`));
          // 验证严禁用 vision_click 绕过提交锁点最终提交按钮
          return {
            thought: "try forbidden vision submit",
            action: { type: "vision_click", target: "Post Comment" },
          };
        }
        if (modelCalls === 6) {
          assert.match(ctx.history.at(-1)?.result ?? "", /拒绝：表单最终提交按钮必须使用 click/);
          return {
            thought: "fill and submit properly",
            actions: [
              { type: "type", ref: by("Message")(ctx), text: `Helpful workflow via <a href="https://zeta.example">Zeta</a>.` },
              { type: "click", ref: by("Post Comment")(ctx), purpose: "submit" },
            ],
          };
        }
        return {
          thought: "done",
          action: { type: "finish", outcome: "submitted", reason: "Posted", evidence: "Zeta" },
        };
      },
    },
  );

  assert.equal(sawSanitizedText, true);
  assert.deepEqual(
    batchLocateCalls[0],
    ["无编号引导浮层右上角关闭叉号", "重叠在右上角同一位置的关闭图标", "无编号标签建议项 AI"],
    "consecutive vision_click actions must be coalesced into a single batch locate call",
  );
  assert.equal(batchLocateCalls.length, 2, "consecutive vision_click actions stay coalesced into 2 batch locate calls; the over-cap one never reaches the locator");
  assert.deepEqual(
    clickedCoords.slice(0, 2),
    [{ x: 120, y: 200 }, { x: 260, y: 200 }],
    "duplicate point (< 24px) must be filtered out before pointerClick",
  );
  assert.equal(clickedCoords.length, MAX_VISION_CLICKS, "total dispatched vision clicks capped at the task budget");
  assert.equal(store.getJob(job.id)?.status, "live");
});

test("rollback covers pre-submit paywall/root redirects, 404 entry auto-recovers to home, and scroll up/down never triggers ping-pong block", async () => {
  assert.equal(
    shouldRollbackSubmissionIntent({
      isFirstSubmit: false,
      everDispatched: false,
      networkCaptured: true,
      netReqs: [],
      sameUrl: false,
      afterUrl: "https://launch.diy/submit/123/plans",
      hasLink: false,
      textShown: false,
      addedText: "Choose a paid plan",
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
      afterUrl: "https://www.websurl.com/",
      hasLink: false,
      textShown: false,
      addedText: "Directory Home",
    }),
    true,
  );

  const { store } = setup();
  store.updateSite("blog.example.com", { entryUrl: "https://blog.example.com/deleted-old-post" });
  store.createBatch({ name: "404-recover", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let callIdx = 0;
  let firstStepUrl = "";
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) => {
          const reqUrl = route.request().url();
          if (reqUrl.includes("deleted-old-post")) {
            return route.fulfill({
              status: 404,
              contentType: "text/html",
              body: "<!doctype html><html><head><title>404 Page Not Found</title></head><body><h1>404 Not Found</h1></body></html>",
            });
          }
          if (reqUrl.includes("confirmation")) {
            return route.fulfill({
              contentType: "text/html",
              body: "<!doctype html><html><body><h1>Confirmation</h1><p>Thank you for your submission! Tool submitted for review.</p></body></html>",
            });
          }
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body style="height:2400px">
              <h1>Home Directory</h1>
              <form onsubmit="event.preventDefault(); location.href='https://blog.example.com/confirmation';">
                <label for="u">Website</label><input id="u" name="url" />
                <button type="submit">Send Entry</button>
              </form>
            </body></html>`,
          });
        });
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: false, checkedUrl: url, rel: "" }),
      model: async (_sys, user) => {
        callIdx++;
        const ctx = JSON.parse(user) as Ctx & { page: { url?: string } };
        if (callIdx === 1) {
          firstStepUrl = ctx.page.url ?? "";
          // 连续上下滚动 6 次，验证 scroll 不会触发 A<->B 乒乓误杀
          return {
            thought: "scroll around",
            actions: [
              { type: "scroll", direction: "bottom" },
              { type: "scroll", direction: "up" },
              { type: "scroll", direction: "bottom" },
              { type: "scroll", direction: "up" },
              { type: "scroll", direction: "bottom" },
              { type: "scroll", direction: "up" },
            ],
          };
        }
        if (callIdx === 2) {
          // 故意用 purpose: "normal" 点击提交跳转到 /confirmation，验证漏标 submit 自动纠偏
          return {
            thought: "fill and normal-click submit",
            actions: [
              { type: "type", ref: by("Website")(ctx), text: "https://zeta.example" },
              { type: "click", ref: by("Send Entry")(ctx), purpose: "normal" },
            ],
          };
        }
        return {
          thought: "confirmed on thank-you page",
          action: {
            type: "finish",
            outcome: "submitted",
            reason: "Submitted on confirmation page",
            evidence: "Thank you for your submission",
          },
        };
      },
    },
  );

  assert.equal(firstStepUrl, "https://blog.example.com/", "404 entryUrl automatically recovered to site root home");
  assert.equal(store.getJob(job.id)?.status, "submitted", "normal-click to confirmation page recovered as submitted instead of blocked");
});

test("findPendingSubmitButton ignores occluded background Submitting button behind post-submit modal and runJob tolerates mailto submitUrl", async () => {
  const modalSnap = {
    pageId: 1,
    url: "https://www.indieneed.com/submit",
    title: "Submit - IndieNeed",
    pages: [],
    dialogs: [],
    text: "Check out these 3 products\n0 of 3 done\nYour listing is submitted for review automatically when all 3 are done.",
    elements: [
      { ref: "e1", tag: "button", name: "Submitting…", disabled: true },
      { ref: "e2", tag: "a", name: "Open page" },
      { ref: "e3", tag: "button", name: "Upvote" },
    ],
  };
  assert.equal(findPendingSubmitButton(modalSnap as never), null);

  const { store } = setup();
  store.applySiteReport("blog.example.com", {
    attributes: { submitUrl: "mailto:contact@example.com" },
  });
  store.createBatch({ name: "mailto-attr", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession,
      model: async () => ({
        thought: "guest post via email only",
        action: { type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "仅邮件投稿" },
      }),
    },
  );
  assert.equal(store.getJob(job.id)?.status, "blocked");
});

test("wizard Review & Submit step does not blacklist URL format, Pending Review listing stays submitted, and upload_image pairs do not trigger ping-pong", async () => {
  const pngDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAYAAAC0VX7mAAAAIUlEQVR4nGO8o6Hxn4GKgImahoHAqIGUAyYqmMEwwg0EAPmWAj8uC4PxAAAAAElFTkSuQmCC";
  const shot0 = await saveUploadedMedia({ dataUrl: pngDataUrl, kind: "screenshot", label: "s0.png" });
  const shot1 = await saveUploadedMedia({ dataUrl: pngDataUrl, kind: "screenshot", label: "s1.png" });
  try {
  const { store } = setup();
  const p1 = store.getProject("p1")!;
  store.saveProject(p1.id, { assets: { ...(p1.assets ?? {}), media: { screenshots: [shot0, shot1] } } });
  store.createBatch({ name: "wizard-and-pending", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let call = 0;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) => {
          if (route.request().url().endsWith("/my-tools.php")) {
            return route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><html><body>
                <h1>My Tools</h1>
                <div class="card">Zeta — Pending Review<p>Zeta automates complex AI agent workflows across teams effortlessly.</p></div>
              </body></html>`,
            });
          }
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form id="wiz" onsubmit="event.preventDefault(); document.getElementById('msg').innerText = 'Your submission is Pending Review and awaiting moderation.';">
                <label for="u">Website URL</label><input id="u" type="url" />
                <label for="d">Description</label><textarea id="d"></textarea>
                <label for="f">Screenshots</label><input id="f" type="file" accept="image/png" multiple />
                <button type="button" id="step4" onclick="document.getElementById('preview').innerText = 'STEP 4 OF 4 | Final review: ' + document.getElementById('d').value">STEP 4: Review & Submit</button>
                <div id="preview"></div>
                <div id="msg"></div>
                <button type="submit">Submit Tool</button>
              </form>
            </body></html>`,
          });
        });
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      // 模拟事后核验扫到个人后台 my-tools.php 时发现摘要文字但尚无公开外链
      checkLink: async (url) => ({
        found: false,
        checkedUrl: url,
        textFound: url.endsWith("/my-tools.php"),
      }),
      model: async (_sys, user) => {
        call++;
        const ctx = JSON.parse(user) as Ctx;
        if (call === 1) {
          // 交替调用两次 upload_image(index:0 <-> index:1) 验证绝不触发 A<->B 乒乓熔断，并点击向导进入 STEP 4 预览页
          return {
            thought: "fill wizard fields, upload 2 screenshots twice, and enter step 4 review",
            actions: [
              { type: "type", ref: by("Website URL")(ctx), text: "https://zeta.example" },
              { type: "type", ref: by("Description")(ctx), text: "Zeta automates complex AI agent workflows across teams effortlessly." },
              { type: "upload_image", ref: by("Screenshots")(ctx), kind: "screenshot", index: 0 },
              { type: "upload_image", ref: by("Screenshots")(ctx), kind: "screenshot", index: 1 },
              { type: "upload_image", ref: by("Screenshots")(ctx), kind: "screenshot", index: 0 },
              { type: "upload_image", ref: by("Screenshots")(ctx), kind: "screenshot", index: 1 },
              { type: "click", ref: by("STEP 4: Review & Submit")(ctx), purpose: "normal" },
            ],
          };
        }
        if (call === 2) {
          // 此时预览区已渲染纯文本摘要，但最终 Submit Tool 不应被误判成「网址字段不会生成超链接」拦死
          return {
            thought: "submit final listing on step 4",
            action: { type: "click", ref: by("Submit Tool")(ctx), purpose: "submit" },
          };
        }
        return {
          thought: "submitted and pending review",
          action: {
            type: "finish",
            outcome: "submitted",
            resultUrl: "https://blog.example.com/my-tools.php",
            reason: "Submitted to directory, Pending Review",
            evidence: "Pending Review and awaiting moderation",
          },
        };
      },
    },
  );

  const done = store.getJob(job.id)!;
  assert.equal(done.status, "submitted", "Pending Review directory submission must stay submitted for scheduled re-checks instead of no_hyperlink");
  assert.equal(done.blockCode, null);
  assert.ok(done.nextCheckAt, "scheduled next public re-check");
  } finally {
    try { unlinkSync(mediaFilePath(shot0.fileName)); } catch { /* ignore */ }
    try { unlinkSync(mediaFilePath(shot1.fileName)); } catch { /* ignore */ }
  }
});

test("broken site Google OAuth (redirect_uri_mismatch) unlocks email fill_password fallback and Discourse select-kit options are exposed", async () => {
  assert.equal(
    OAUTH_APP_ERROR_TEXT.test("禁止访问：此应用的请求无效\n无法登录，因为此应用发送的请求无效。\n错误 400： redirect_uri_mismatch"),
    true,
  );
  assert.equal(
    OAUTH_APP_ERROR_TEXT.test("Google 要求验证您的身份：两步验证"),
    false,
  );

  const { store } = setup();
  store.createBatch({ name: "oauth-and-discourse", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;

  let call = 0;
  let sawCategoryOption = false;

  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <button id="gbtn" type="button">Connect to Google</button>
              <form id="postForm" onsubmit="event.preventDefault(); if (window.__cat === 'Show and Tell') { document.body.insertAdjacentHTML('beforeend', '<p><a href=\\'https://zeta.example\\'>Zeta</a></p>'); }">
                <label for="pwd">Password</label><input id="pwd" type="password" />
                <details class="select-kit single-select category-chooser">
                  <summary role="listbox" aria-label="Select category">Select category</summary>
                  <div class="select-kit-body">
                    <ul class="select-kit-collection">
                      <li class="select-kit-row" role="menuitemradio" onclick="window.__cat='Show and Tell'; this.closest('details').open=false;">Show and Tell</li>
                    </ul>
                  </div>
                </details>
                <label for="body">Topic Body</label><textarea id="body"></textarea>
                <button type="submit">Create Topic</button>
              </form>
            </body></html>`,
          }),
        );
        const page = await ctx.newPage();
        const session = new BrowserSession(ctx, page, domains);
        session.googleSignIn = async () => ({
          status: "failed",
          reason: "目标网站自身的 Google 登录配置损坏（redirect_uri_mismatch），无法通过 Google 登录；请直接改用页面上的邮箱密码注册/登录（fill_password）",
        });
        return session;
      },
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "dofollow" }),
      model: async (_sys, user) => {
        call++;
        const ctx = JSON.parse(user) as Omit<Ctx, "page"> & { page: { elements: Array<{ ref: string; name: string; role?: string }>; text: string } };
        if (call === 1) {
          return {
            thought: "try Connect to Google first",
            action: { type: "google_login", ref: by("Connect to Google")(ctx) },
          };
        }
        if (call === 2) {
          assert.match(ctx.history.at(-1)?.result ?? "", /已解锁邮箱通道/);
          // Google 损坏后 fill_password 已解锁，且点击 Discourse <summary role="listbox"> 会自动中断批次刷新快照
          return {
            thought: "fallback to fill_password and open Discourse category chooser",
            actions: [
              { type: "fill_password", ref: by("Password")(ctx) },
              { type: "click", ref: by("Select category")(ctx), purpose: "normal" },
            ],
          };
        }
        if (call === 3) {
          const catOpt = parseModelElements(ctx.page.elements).find((e) => e.name === "Show and Tell" && e.role === "option");
          sawCategoryOption = Boolean(catOpt);
          assert.ok(catOpt, "Discourse .select-kit-row option must be exposed with role=option");
          return {
            thought: "select Show and Tell category, fill body and create topic",
            actions: [
              { type: "click", ref: catOpt.ref, purpose: "normal" },
              { type: "type", ref: by("Topic Body")(ctx), text: `Practical workflow demo with <a href="https://zeta.example">Zeta</a>.` },
              { type: "click", ref: by("Create Topic")(ctx), purpose: "submit" },
            ],
          };
        }
        return {
          thought: "done",
          action: { type: "finish", outcome: "submitted", reason: "Topic published", evidence: "Zeta" },
        };
      },
    },
  );

  assert.equal(sawCategoryOption, true);
  assert.equal(store.getJob(job.id)?.status, "live");
});

test("P0/P1/P2 token savers: thinking patch for Magpie/Volcengine, compact element diff, polluted target recovery, and post-submit fast finish", async () => {
  // 1) P0: Magpie 本地代理调用火山引擎 DeepSeek 必须发 { thinking: { type: "disabled" } }
  assert.deepEqual(
    buildThinkingPatch("http://127.0.0.1:3425/v1", "volcengine/deepseek-v4-1-flash-261017", true),
    { thinking: { type: "disabled" } },
  );
  assert.deepEqual(
    buildThinkingPatch("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max", true),
    { enable_thinking: false },
  );
  assert.deepEqual(buildThinkingPatch("http://127.0.0.1:3425/v1", "volcengine/deepseek-v4-1-flash-261017", false), {});

  // 2) P1: 紧凑行格式大幅压缩体积并完整保留全部 ref 与批量填表提示
  const rawEls = [
    { ref: "e1", tag: "input", type: "text", name: "Your Name", placeholder: "Name", required: true },
    { ref: "e2", tag: "input", type: "email", name: "Email", placeholder: "you@example.com", required: true },
    { ref: "e3", tag: "input", type: "url", name: "Website", placeholder: "https://..." },
    { ref: "e4", tag: "textarea", name: "Comment", placeholder: "Write here..." },
    { ref: "e5", tag: "button", type: "submit", name: "Post Comment" },
    { ref: "e6", tag: "a", name: "Home", href: "/" },
  ];
  const jsonBytes = JSON.stringify(rawEls).length;
  const firstFmt = formatElementsForModel(rawEls);
  const compactBytes = JSON.stringify(firstFmt.elements).length;
  assert.ok(compactBytes < jsonBytes * 0.65, `compact lines should save >=35% chars (${compactBytes} vs ${jsonBytes})`);
  assert.equal(firstFmt.elements.length, rawEls.length, "single-turn context must retain every current element ref");
  assert.ok(firstFmt.formHint?.includes("4 个待填表单项"));
  assert.match(formatCompactElementLine(rawEls[0]), /^e1 input\[text\] "Your Name" ph="Name" \[req\]$/);

  // 3) P2: 配方录制与解析忽略被 URL/长正文污染的 name，凭 fieldKey 精准命中
  const dirtyEl = {
    ref: "e2",
    tag: "input",
    type: "url",
    name: "https://pixel.example/",
    value: "https://pixel.example/",
    fieldKey: "website_url",
  };
  const snap1 = { pageId: 1, url: "https://dir.test/submit", title: "Submit", pages: [], text: "", dialogs: [], elements: [dirtyEl] };
  const target = describeTarget(dirtyEl, snap1);
  assert.equal(target.name, "", "polluted URL must not be saved as target.name");
  assert.equal(target.fieldKey, "website_url");
  const cleanEl = { ref: "e9", tag: "input", type: "url", name: "Homepage", fieldKey: "website_url" };
  const snap2 = { ...snap1, elements: [cleanEl] };
  assert.equal(resolveTarget(target, snap2)?.ref, "e9", "resolveTarget matches stably via fieldKey");

  // 4) P1: 提交已确认后若模型试图继续 scroll/wait 空转，程序立即截停并自动秒结
  const { store } = setup();
  store.createBatch({ name: "fast-settle", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  let modelCalls = 0;
  await runJob(
    store,
    job,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://blog.example.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault(); history.replaceState(null,'','/?unapproved=99&moderation-hash=abc'); document.getElementById('msg').textContent='Your comment is awaiting moderation';">
                <label for="c">Comment</label><textarea id="c"></textarea>
                <label for="u">Website</label><input id="u" name="url">
                <button type="submit">Post Comment</button>
              </form>
              <div id="msg"></div>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: false, checkedUrl: url }),
      model: async (_sys, user) => {
        modelCalls++;
        const ctx = JSON.parse(user) as Ctx;
        if (modelCalls === 1) {
          return {
            thought: "fill and submit in one batch",
            actions: [
              { type: "type", ref: by("Comment")(ctx), text: "Helpful caching breakdown for practical SEO setups." },
              { type: "type", ref: by("Website")(ctx), text: "https://zeta.example" },
              { type: "click", ref: by("Post Comment")(ctx), purpose: "submit" },
            ],
          };
        }
        // 模拟真实模型在提交已确认（?unapproved=99）后仍试图多余滚屏确认
        return { thought: "scroll to double check", action: { type: "scroll", direction: "bottom" } };
      },
    },
  );
  assert.equal(modelCalls, 2, "must intercept post-submit scroll/wait immediately without looping");
  assert.equal(store.getJob(job.id)?.status, "submitted");
});

test("replay reuses static non-captcha dynamic fields, skips transient popups, fast-settles Discourse Saved!, and still hands captcha fields to Agent", async () => {
  // 1) RecipeRecorder 去重后重新连续编号 c1/c2 并把瞬态按钮标为 optional
  const recorder = new RecipeRecorder({
    email: "a@example.com",
    displayName: "Alex",
    contactEmail: null,
    landingUrl: "https://zeta.example",
    projectName: "Zeta",
    username: "alex26",
  });
  recorder.add({ op: "click", target: { tag: "button", name: "OK", nth: 0 } });
  recorder.add({ op: "type", target: { tag: "textarea", name: "Bio", fieldKey: "bio", nth: 0 }, slot: "content", format: "plain", example: "old draft" });
  recorder.add({ op: "type", target: { tag: "textarea", name: "Bio", fieldKey: "bio", nth: 0 }, slot: "content", format: "plain", example: "final draft" });
  recorder.add({ op: "click", target: { tag: "button", name: "Save Changes", nth: 0 }, submit: true });
  const built = recorder.build("https://disc.test/u/alex26/preferences/profile", () => "disc.test")!;
  assert.equal(built.steps[0].optional, true, "OK modal button should be marked optional");
  assert.equal(built.steps.find((s) => s.slot === "content")?.contentKey, "c1", "contentKey must be renumbered sequentially from c1 after dedup");
  assert.equal(
    resolvePublicProfileUrl("https://discuss.kotlinlang.org/u/alexchen26/preferences/profile"),
    "https://discuss.kotlinlang.org/u/alexchen26/summary",
  );

  // 2) 回放复用静态辅助字段（Location）、跳过缺失瞬态按钮（OK/div）、兼容 c2 跳号与 null anchorText，并在 Discourse Saved! 时 1 次调用秒结
  const { store } = setup();
  store.addSite("https://disc.test/u/alex26/preferences/profile");
  store.applySiteReport("disc.test", { status: "workable", linkType: "用户资料页" });
  store.saveRecipe("disc.test", {
    startUrl: "https://disc.test/u/alex26/preferences/profile",
    steps: [
      { op: "click", target: { tag: "button", name: "OK", nth: 0 } },
      { op: "click", target: { tag: "div", name: "div", nth: 0 } },
      { op: "type", target: { tag: "input", type: "text", name: "Location", fieldKey: "location", nth: 0 }, slot: "dynamic", value: "San Francisco" },
      { op: "type", target: { tag: "textarea", name: "About me", fieldKey: "bio", nth: 0 }, slot: "content", contentKey: "c2", format: "markdown", example: "Dev notes" },
      { op: "type", target: { tag: "input", type: "url", name: "Web Site", fieldKey: "website", nth: 0 }, slot: "landingUrl" },
      { op: "click", target: { tag: "button", name: "Save Changes", nth: 0 }, submit: true },
    ],
    sourceJobId: "seed-disc",
  });
  store.createBatch({ name: "disc-replay", kind: "publish", hosts: ["disc.test"], projectIds: ["p1"] });
  const jDisc = store.claimNextJob()!;
  let discModelCalls = 0;
  await runJob(
    store,
    jDisc,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://disc.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault(); document.getElementById('status').textContent='Saved!';">
                <label for="loc">Location</label><input id="loc" name="location" type="text">
                <label for="bio">About me</label><textarea id="bio" name="bio"></textarea>
                <label for="web">Web Site</label><input id="web" name="website" type="url">
                <button type="submit">Save Changes</button>
              </form>
              <div id="status"></div>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: false, checkedUrl: url }),
      model: async () => {
        discModelCalls++;
        // 故意返回 key="c1"（对应老配方跳号 c2）且 anchorText=null，验证稳健兼容
        return { texts: [{ key: "c1", text: "Building browser automation utilities for everyday developers.", anchorText: null }] };
      },
    },
  );
  const doneDisc = store.getJob(jDisc.id)!;
  assert.equal(discModelCalls, 1, "Discourse profile replay with Saved! must finish in 1 model call with 0 Agent loops");
  assert.equal(doneDisc.status, "submitted");
  assert.equal(doneDisc.resultUrl, "https://disc.test/u/alex26/summary", "Discourse preferences/profile resultUrl must map to public /summary");

  // 3) 严守验证码边界：命中验证码关键词的 dynamic 字段（edt_site_captcha）必须继续中断回放交给 Agent 处理
  store.addSite("https://cap-replay.test/submit");
  store.applySiteReport("cap-replay.test", { status: "workable", linkType: "目录站收录" });
  store.saveRecipe("cap-replay.test", {
    startUrl: "https://cap-replay.test/submit",
    steps: [
      { op: "type", target: { tag: "input", type: "text", name: "edt_site_captcha", fieldKey: "edt_site_captcha", nth: 0 }, slot: "dynamic", value: "9381" },
      { op: "type", target: { tag: "textarea", name: "Description", fieldKey: "desc", nth: 0 }, slot: "content", contentKey: "c1", format: "plain", example: "Desc" },
      { op: "click", target: { tag: "button", name: "Submit", nth: 0 }, submit: true },
    ],
    sourceJobId: "seed-cap",
  });
  store.createBatch({ name: "cap-replay", kind: "publish", hosts: ["cap-replay.test"], projectIds: ["p1"] });
  const jCap = store.claimNextJob()!;
  let capCalls = 0;
  await runJob(
    store,
    jCap,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://cap-replay.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <input id="c" name="edt_site_captcha" placeholder="edt_site_captcha">
              <textarea name="desc" placeholder="Description"></textarea>
              <button>Submit</button>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      model: async () => {
        capCalls++;
        if (capCalls === 1) return { texts: [{ key: "c1", text: "Useful developer toolkit for inspecting HTML snippets.", anchorText: "Zeta" }] };
        return { thought: "captcha requires agent/human", action: { type: "finish", outcome: "blocked", blockCode: "captcha_unsolvable", reason: "captcha field handed to agent" } };
      },
    },
  );
  assert.equal(capCalls, 2, "captcha dynamic field must still abort replay and hand over to Agent");
  const capEvents = store.listEvents(jCap.id).map((e) => e.message).join("\n");
  assert.match(capEvents, /回放中断.*edt_site_captcha/);
});

test("repeat-action detector stops on 4th identical click despite system reminder, and post-submit multi-URL navigate loop converges cleanly", async () => {
  // 1) 同动作连续重复 4 次（含第 3 次插入系统提醒）必须在第 4 步准确熔断为 blocked，不再无限循环
  const { store } = setup();
  store.addSite("https://stuck-combo.test/new");
  store.createBatch({ name: "repeat-guard", kind: "publish", hosts: ["stuck-combo.test"], projectIds: ["p1"] });
  const jRep = store.claimNextJob()!;
  let repCalls = 0;
  await runJob(
    store,
    jRep,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://stuck-combo.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <iframe src="about:blank"></iframe>
              <button id="dead">Choose Category</button>
            </body></html>`,
          }),
        );
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      model: async (_sys, user) => {
        repCalls++;
        const ctx = JSON.parse(user) as Ctx;
        return { thought: "click category again", action: { type: "click", ref: by("Choose Category")(ctx), purpose: "normal" } };
      },
    },
  );
  assert.equal(repCalls, 4, "must abort cleanly on 4th repeated identical click despite system reminder at step 3");
  assert.equal(store.getJob(jRep.id)?.status, "blocked");

  // 2) 提交后在 /activity -> /summary -> /activity 之间来回 navigate 验证链接时，必须在第 3 次重复跳转时自动收敛为 submitted
  store.addSite("https://nav-loop.test/u/alex26/preferences/profile");
  store.createBatch({ name: "nav-guard", kind: "publish", hosts: ["nav-loop.test"], projectIds: ["p1"] });
  const jNav = store.claimNextJob()!;
  let navCalls = 0;
  const navTargets = [
    "https://nav-loop.test/u/alex26/activity",
    "https://nav-loop.test/u/alex26/summary",
    "https://nav-loop.test/u/alex26/activity",
    "https://nav-loop.test/u/alex26/summary",
  ];
  await runJob(
    store,
    jNav,
    { cancelled: () => false },
    {
      newSession: async (domains) => {
        const ctx = await browser.newContext();
        await ctx.route("https://nav-loop.test/**", (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
          }
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form onsubmit="event.preventDefault(); fetch('/u/alex26.json',{method:'POST',body:'{}'});">
                <label for="w">Website</label><input id="w" name="website" type="url">
                <button type="submit">Save Profile</button>
              </form>
            </body></html>`,
          });
        });
        return new BrowserSession(ctx, await ctx.newPage(), domains);
      },
      checkLink: async (url) => ({ found: false, checkedUrl: url }),
      model: async (_sys, user) => {
        navCalls++;
        const ctx = JSON.parse(user) as Ctx;
        if (navCalls === 1) {
          return {
            thought: "save website",
            actions: [
              { type: "type", ref: by("Website")(ctx), text: "https://zeta.example" },
              { type: "click", ref: by("Save Profile")(ctx), purpose: "submit" },
            ],
          };
        }
        return { thought: "check profile tab", action: { type: "navigate", url: navTargets[Math.min(navCalls - 2, navTargets.length - 1)] } };
      },
    },
  );
  assert.equal(navCalls, 4, "must converge on 3rd post-submit navigate revisiting an already checked page (1 submit + 3 navs)");
  assert.equal(store.getJob(jNav.id)?.status, "submitted");
});

test("a normal click that changes nothing tells the model right away instead of letting it repeat", async () => {
  const { store } = setup();
  store.createBatch({ name: "dead-btn", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const results: string[] = [];
  const model = scripted([
    (ctx) => ({ type: "click", ref: by("Dead button")(ctx), purpose: "normal" }),
    (ctx) => {
      results.push(ctx.history.at(-1)!.result);
      return { type: "click", ref: by("Live button")(ctx), purpose: "normal" };
    },
    (ctx) => {
      results.push(ctx.history.at(-1)!.result);
      return { type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "test end" };
    },
  ]);
  await runJob(store, job, { cancelled: () => false }, {
    model,
    newSession: async (domains: string[]) => {
      const context = await browser.newContext();
      await context.route("https://blog.example.com/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><p>Hello</p><button>Dead button</button>
            <button onclick="setTimeout(() => document.body.insertAdjacentHTML('beforeend','<p>Panel opened</p>'), 200)">Live button</button></body></html>`,
        }),
      );
      return new BrowserSession(context, await context.newPage(), domains);
    },
  });
  assert.match(results[0], /页面没有任何变化/, "a dead click is reported as having no effect");
  assert.doesNotMatch(results[1], /页面没有任何变化/, "a slightly delayed UI change still counts as a reaction");
});

test("compactSnapshot caps repetitive comment buttons and keeps modal/login buttons", () => {
  const elements = [
    ...Array.from({ length: 20 }, (_, i) => ({
      ref: `e${i + 1}`,
      tag: "button",
      name: "Reply",
      inViewport: i >= 18,
    })),
    ...Array.from({ length: 18 }, (_, i) => ({
      ref: `e${21 + i}`,
      tag: "button",
      role: "combobox",
      name: "More Actions",
      inViewport: false,
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      ref: `e39`,
      tag: "button",
      name: "Like post",
      inViewport: false,
    })).map((item, i) => ({ ...item, ref: `e${39 + i}` })),
    { ref: "e43", tag: "button", name: "Log in", inViewport: true },
    { ref: "e44", tag: "button", name: "Sign up with Google", inViewport: true, inModal: true },
    { ref: "e45", tag: "button", name: "Sign up with email", inViewport: true, inModal: true },
  ];
  const compacted = compactSnapshot(
    {
      pageId: 1,
      url: "https://www.lisatharp.com/post/example",
      title: "Post",
      pages: [{ id: 1, url: "https://www.lisatharp.com/post/example", title: "Post" }],
      text: "Post content",
      elements,
      dialogs: [],
    },
    null,
    null,
  );
  const countByName = (target: string) => compacted.elements.filter((el) => el.name === target).length;
  assert.ok(countByName("Reply") <= 3, "Reply buttons should be capped at 3");
  assert.ok(countByName("More Actions") <= 3, "More Actions buttons should be capped at 3");
  assert.ok(countByName("Like post") <= 3, "Like post buttons should be capped at 3");
  assert.ok(compacted.elements.some((el) => el.ref === "e43" && el.name === "Log in"), "Log in button must be preserved");
  const googleEl = compacted.elements.find((el) => el.ref === "e44");
  assert.ok(googleEl && googleEl.name === "Sign up with Google", "modal Google button must be preserved");
  assert.ok(compacted.elements.some((el) => el.ref === "e45" && el.name === "Sign up with email"), "modal email button must be preserved");
  assert.equal("inModal" in googleEl, false, "internal inModal flag must not leak into model output");
});

test("google_login resolves Google button ref automatically and avoids false unavailability when none exists", async () => {
  const foundRef = findGoogleLoginRef({
    pageId: 1,
    url: "https://example.com",
    title: "Login",
    pages: [{ id: 1, url: "https://example.com", title: "Login" }],
    text: "Sign Up",
    dialogs: [],
    elements: [
      { ref: "e1", tag: "button", name: "Sign up with Google", inViewport: false },
      { ref: "e2", tag: "button", name: "Sign up with Google", inViewport: true, inModal: true },
    ],
  });
  assert.equal(foundRef, "e2", "modal Google button should win over background Google button");

  const { store } = setup();
  store.createBatch({ name: "google-auto-ref", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const passedRefs: Array<string | undefined> = [];
  const results: string[] = [];
  let hasGoogleBtn = false;

  await runJob(store, job, { cancelled: () => false }, {
    newSession: async (domains: string[]) => {
      const s = await newSession(domains);
      const origSnap = s.snapshot.bind(s);
      s.snapshot = async () => {
        const snap = await origSnap();
        if (hasGoogleBtn) {
          snap.elements.push({ ref: "e99", tag: "button", name: "Sign up with Google", inViewport: true, inModal: true });
        }
        return snap;
      };
      s.googleSignIn = async (_email, clickRef) => {
        passedRefs.push(clickRef);
        if (!clickRef) return { status: "failed", reason: "点击后没有出现 Google 登录窗口，可能点错了按钮" };
        return { status: "ok", detail: "已授权" };
      };
      return s;
    },
    model: scripted([
      () => ({ type: "google_login" }),
      (ctx) => {
        results.push(ctx.history.at(-1)!.result);
        hasGoogleBtn = true;
        return { type: "wait", seconds: 1 };
      },
      () => ({ type: "google_login" }),
      (ctx) => {
        results.push(ctx.history.at(-1)!.result);
        return { type: "finish", outcome: "blocked", blockCode: "no_entry", reason: "test done" };
      },
    ]),
  });

  assert.deepEqual(passedRefs, [undefined, "e99"]);
  assert.doesNotMatch(results[0], /本站 Google 登录不可用/, "missing ref failure must not mark Google login unavailable");
  assert.match(results[1], /已授权/, "subsequent google_login should auto-pick modal Google button ref and succeed");
});

test("sanitizePasteLinkText strips accidental HTML <a> and Markdown links from paste_link body", () => {
  const htmlDirty = 'For anyone converting PNGs, this <a href="https://pixel.example/editor/">editor de imágenes en línea</a> tool keeps quality.';
  assert.equal(
    sanitizePasteLinkText(htmlDirty, "editor de imágenes en línea"),
    "For anyone converting PNGs, this editor de imágenes en línea tool keeps quality.",
  );

  const mdDirty = "I use [PreviewPad](https://preview.example/preview) to preview files.";
  assert.equal(sanitizePasteLinkText(mdDirty, "PreviewPad"), "I use PreviewPad to preview files.");

  const clean = "Check out PreviewPad for instant sandboxed previews.";
  assert.equal(sanitizePasteLinkText(clean, "PreviewPad"), clean);
});

test("回车提交与显式点击共用探索禁发、发布意图和重复保护", async () => {
  for (const kind of ["explore", "publish"] as const) {
    const { store } = setup();
    store.createBatch({ name: "回车", kind, hosts: ["blog.example.com"], projectIds: kind === "publish" ? ["p1"] : [] });
    const job = store.claimNextJob()!;
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.route("**/*", (route) => route.fulfill({
      contentType: "text/html",
      body: `<form onsubmit="event.preventDefault();window.count++;document.getElementById('done').textContent='Your comment is awaiting moderation'">
        <input name="comment" placeholder="Comment"><button type="submit">Send</button>
        </form><form><input required placeholder="Subscribe"></form><div id="done"></div><script>window.count=0</script>`,
    }));
    let count = -1;
    const session = new BrowserSession(context, page, ["blog.example.com"]);
    const press = session.press.bind(session);
    session.press = async (key) => {
      assert.ok(store.getJob(job.id)?.submissionIntentAt, "先记录意图，后按键");
      await press(key);
    };
    const close = session.close.bind(session);
    session.close = async () => {
      count = await page.evaluate("window.count");
      await close();
    };
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async () => session,
      model: scripted([
        (ctx) => ({ type: "type", ref: by("Comment")(ctx), text: "Try this resource https://zeta.example" }),
        () => ({ type: "press", key: "Enter" }),
        (ctx) => ({ type: "click", ref: by("Send")(ctx), purpose: "normal" }),
        () => kind === "explore"
          ? { type: "finish", outcome: "explored", canPlaceLinks: true, reason: "已找到入口" }
          : { type: "finish", outcome: "submitted", evidence: "Your comment is awaiting moderation", reason: "等待审核" },
      ]),
      checkLink: async (url) => ({ found: false, checkedUrl: url }),
    });
    assert.equal(count, kind === "explore" ? 0 : 1, kind);
    assert.equal(Boolean(store.getJob(job.id)?.submissionIntentAt), kind === "publish");
  }
});

test("表单探针区分搜索、下拉、普通换行与当前表单的真实 invalid 事件", async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const session = new BrowserSession(context, page, []);
    await page.setContent(`<form><input type="search" id="s"></form>
      <form><select id="d"><option>one</option></select><textarea id="t"></textarea>
      <input id="c" required><button data-lb-ref="e1">Send</button></form>
      <form><input required name="email"></form><b role="alert">Unrelated</b>`);
    for (const id of ["s", "d", "t"]) {
      await page.focus("#" + id);
      assert.equal((await session.submissionContext({ key: "Enter" })).kind, "normal", id);
    }
    await page.focus("#c");
    assert.equal((await session.submissionContext({ key: "Enter" })).kind, "submit");
    assert.equal((await session.submissionContext()).validationBlocked, false);
    assert.equal((await session.submissionContext({ ref: "e1" })).kind, "submit");
    await page.click("[data-lb-ref=e1]");
    const validation = await session.submissionContext();
    assert.equal(validation.validationBlocked, true);
    assert.equal(validation.validationErrors.length, 1);
  } finally {
    await context.close();
  }
});

test("directory publish stops before editing another project's prefilled draft", async () => {
  const { store } = setup();
  store.createBatch({ name: "stale directory draft", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const context = await browser.newContext();
  try {
    await context.route("https://dir.example.net/**", (route) => route.fulfill({ contentType: "text/html", body: `
      <h1>Review your listing</h1>
      <form><label>Product name<input name="product_name" value="Draft Site"></label>
      <label>Website URL<input name="website_url" value="https://draftsite.example/"></label>
      <button type="submit">Confirm and submit</button></form>` }));
    const browserPage = await context.newPage();
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async (hosts) => new BrowserSession(context, browserPage, hosts),
      model: async () => assert.fail("must stop before using the model to modify the draft"),
    });
    assert.equal(store.getJob(job.id)?.blockCode, "listing_draft_conflict");
    assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
    assert.notEqual(store.getSite("dir.example.net")?.status, "blocked");
  } finally { await context.close(); }
});

test("directory publish prevents a fabricated demo from reaching the form", async () => {
  const { store } = setup();
  store.createBatch({ name: "fake demo", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  const context = await browser.newContext();
  try {
    await context.route("https://dir.example.net/**", (route) => route.fulfill({ contentType: "text/html", body: `
      <h1>Submit your tool</h1><form>
      <label>Product name<input name="product_name" value="Zeta"></label>
      <label>Website URL<input name="website_url" value="https://zeta.example/"></label>
      <label>YouTube video link (optional)<input name="demoVideoUrl"></label>
      <button type="submit">Submit tool</button></form>` }));
    const p = await context.newPage();
    const model = scripted([
      (ctx) => ({ type: "type", ref: by("YouTube video link")(ctx), text: "https://youtu.be/abcdefghijk" }),
      (ctx) => {
        assert.ok(ctx.history.some((h) => h.result.includes("禁止使用样例或占位视频")));
        return { type: "finish", outcome: "blocked", blockCode: "missing_project_field", reason: "测试：没有真实演示" };
      },
    ]);
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async (hosts) => new BrowserSession(context, p, hosts), model,
    });
    assert.equal(store.getJob(job.id)?.blockCode, "missing_project_field");
    assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
  } finally { await context.close(); }
});

test("legacy directory replay fills Tool name with the current product, not the submitter", async () => {
  const { store } = setup();
  const host = "dir.example.net";
  store.saveRecipe(host, {
    startUrl: `https://${host}/submit`, sourceJobId: "legacy-title-recipe",
    steps: [
      { op: "type", target: { tag: "input", type: "text", name: "Tool name *", nth: 0 }, slot: "displayName" },
      { op: "type", target: { tag: "input", type: "url", name: "Website URL", nth: 0 }, slot: "landingUrl" },
      { op: "type", target: { tag: "textarea", name: "Description", nth: 0 }, slot: "content", contentKey: "c1", format: "plain" },
      { op: "click", target: { tag: "button", name: "Submit tool", nth: 0 }, submit: true },
    ],
  });
  store.createBatch({ name: "legacy AIMarketly-style recipe", kind: "publish", hosts: [host], projectIds: ["p2"] });
  const job = store.claimNextJob()!;
  const context = await browser.newContext();
  try {
    const posted: URLSearchParams[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== host) return route.abort();
      if (url.pathname === "/mock-accept") {
        posted.push(new URLSearchParams(route.request().postData() ?? ""));
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<h1>Submit your tool</h1><form onsubmit="event.preventDefault();fetch('/mock-accept',{method:'POST',body:new URLSearchParams(new FormData(this))});document.querySelector('#link').href=this.website.value;">
        <label>Tool name *<input name="tool_name" required></label><label>Website URL<input name="website" type="url" required></label>
        <label>Description<textarea name="description"></textarea></label><button type="submit">Submit tool</button>
        </form><a id="link">Published listing</a>`,
      });
    });
    const p = await context.newPage();
    const { model } = replayModel([() => assert.fail("the old recipe must be fixed during replay")]);
    await runJob(store, job, { cancelled: () => false }, {
      newSession: async (hosts) => new BrowserSession(context, p, hosts), model,
      checkLink: async (url) => ({ found: true, checkedUrl: url, rel: "" }),
    });
    assert.equal(posted.length, 1, JSON.stringify(store.getJob(job.id)?.content));
    assert.equal(posted[0].get("tool_name"), "Other");
    assert.equal(new URL(posted[0].get("website")!).hostname, "other.example");
  } finally { await context.close(); }
});
