import test from "node:test";
import assert from "node:assert/strict";
import { extractVerificationCodes } from "./gmail.js";
import {
  appendHumanTextEvent,
  formatAccountReuseNote,
  mergeAccountIntoAiNotes,
  mergeApiEndpointIntoAiNotes,
  mergeHumanTraceIntoAiNotes,
  mergeRunHistoryIntoAiNotes,
  preserveHumanTraceSection,
  preservePlaybookSections,
  summarizeHumanTrace,
  summarizeRunAttempt,
  type HumanTraceEvent,
} from "./human-trace.js";

test("extractVerificationCodes extracts codes from subject/body with keywords, hyphen normalization, and ignores years", () => {
  assert.deepEqual(extractVerificationCodes("Your verification code is 482910", "Copyright 2026 Example Inc."), ["482910"]);
  assert.deepEqual(extractVerificationCodes("登录确认", "您的验证码：739-281，请在 2026 年前使用"), ["739281"]);
  assert.deepEqual(extractVerificationCodes("Security code", "Use OTP: AB94K2 to continue."), ["AB94K2"]);
  assert.deepEqual(extractVerificationCodes("Newsletter 2026", "Published in 2025 and 2026. Code: 9041."), ["9041"]);
});

test("appendHumanTextEvent and summarizeHumanTrace strictly redact sensitive inputs while keeping workflow steps", () => {
  const trace: HumanTraceEvent[] = [];

  // 1. 点击打开注册弹窗
  trace.push({ kind: "click", at: 1, tag: "button", type: "button", role: "button", name: "Close Cookie Banner" });
  // 2. 手机号输入（拆分成逐字符输入）
  const phoneFocus = { tag: "input", type: "tel", role: "textbox", name: "手机号码" };
  for (const ch of "13800138000") appendHumanTextEvent(trace, phoneFocus, ch);
  // 3. 短信验证码
  appendHumanTextEvent(trace, { tag: "input", type: "text", role: "textbox", name: "短信验证码" }, "654321");
  // 4. 密码框
  appendHumanTextEvent(trace, { tag: "input", type: "password", role: "textbox", name: "设置密码" }, "MySuperSecret!99");
  // 5. 邮箱输入（即使字段名普通，邮箱值也脱敏）
  appendHumanTextEvent(trace, { tag: "input", type: "text", role: "textbox", name: "Contact" }, "user@secret.io");
  // 6. 非敏感字段（如选择分类/昵称）保留正常文本，但抹除长数字
  const bioFocus = { tag: "input", type: "text", role: "textbox", name: "Category" };
  for (const ch of "Developer Tools") appendHumanTextEvent(trace, bioFocus, ch);
  // 7. 勾选协议 & 点击提交
  trace.push({ kind: "click", at: 2, tag: "input", type: "checkbox", role: "checkbox", name: "我已阅读协议", checked: true });
  trace.push({ kind: "click", at: 3, tag: "button", type: "submit", role: "button", name: "立即注册" });

  const summary = summarizeHumanTrace({
    kind: "phone",
    instruction: "输入手机号 13800138000 完成短信注册",
    beforeUrl: "https://example.com/login",
    afterUrl: "https://example.com/dashboard",
    trace,
  });

  // 严禁包含任何敏感原文
  assert.doesNotMatch(summary.shortSummary, /13800138000|654321|MySuperSecret|user@secret\.io/);
  assert.doesNotMatch(summary.markdownEntry, /13800138000|654321|MySuperSecret|user@secret\.io/);
  assert.match(summary.shortSummary, /Close Cookie Banner/);
  assert.match(summary.shortSummary, /填入手机号（已脱敏）/);
  assert.match(summary.shortSummary, /填入验证码（已脱敏）/);
  assert.match(summary.shortSummary, /填入密码（已脱敏）/);
  assert.match(summary.shortSummary, /填入邮箱（已脱敏）/);
  assert.match(summary.shortSummary, /在「Category」输入「Developer Tools」/);
  assert.match(summary.shortSummary, /勾选「我已阅读协议」/);
  assert.match(summary.shortSummary, /点击「立即注册」/);
  assert.match(summary.shortSummary, /页面跳转：example\.com\/login → example\.com\/dashboard/);
});

test("接管记录在焦点不可靠、输入被拆分或验证链接携带参数时不保留原文", () => {
  const trace: HumanTraceEvent[] = [];
  for (const ch of "Ab9CD4") appendHumanTextEvent(trace, null, ch);
  appendHumanTextEvent(trace, { tag: "button", type: "button", role: "button", name: "Next" }, "private-value");
  appendHumanTextEvent(trace, { tag: "input", type: "text", role: "textbox", name: "Field 1" }, "unknown-value");
  assert.ok(trace.every(event => event.kind === "type_sensitive"));
  const summary = summarizeHumanTrace({
    kind: "email_code",
    instruction: "输入验证码 AB9CD4 后前往 https://test.example/check?token=discard-this",
    beforeUrl: "https://test.example/check?ticket=discard-this#fragment",
    afterUrl: "https://test.example/done?user=other-private-value",
    trace: [...trace, { kind: "type", field: "Category", text: "stale-focus", at: 12 }],
  });
  assert.doesNotMatch(summary.markdownEntry, /AB9CD4|private-value|unknown-value|discard-this|fragment|stale-focus/i);
  assert.match(summary.markdownEntry, /已脱敏/);
  assert.match(summary.markdownEntry, /test\.example\/done/);
});

test("mergeHumanTraceIntoAiNotes & preserveHumanTraceSection deduplicate, cap at 5 entries, and survive AI rewrites", () => {
  let notes = "## 流程\n1. 打开首页";
  for (let i = 1; i <= 7; i++) {
    notes = mergeHumanTraceIntoAiNotes(notes, `- [other] 步骤 ${i}`);
  }
  // 重复写入第 7 条，应去重并保持最新顺序
  notes = mergeHumanTraceIntoAiNotes(notes, "- [other] 步骤 7");
  assert.match(notes, /### 人工实操记录/);
  assert.doesNotMatch(notes, /步骤 1\b|步骤 2\b/);
  assert.match(notes, /步骤 3/);
  assert.match(notes, /步骤 7/);
  const matches = notes.match(/^- \[other\]/gm) ?? [];
  assert.equal(matches.length, 5);

  // AI 在 finish 时写新笔记覆盖，人工实操记录小节仍被保留
  const rewritten = preserveHumanTraceSection(notes, "## 新笔记\n1. 直接点右上角 Submit", ["- [captcha] 过图片验证码"]);
  assert.match(rewritten, /直接点右上角 Submit/);
  assert.match(rewritten, /### 人工实操记录/);
  assert.match(rewritten, /过图片验证码/);
  assert.match(rewritten, /步骤 7/);
  assert.equal((rewritten.match(/^- \[/gm) ?? []).length, 5);
});

test("summarizeRunAttempt redacts secrets and sensitive fields while preserving actionable progress", () => {
  const entry = summarizeRunAttempt({
    kind: "publish",
    outcome: "failed",
    reason: "步数用尽，邮箱 owner@secret.io 密码 password=SuperSecret99 验证码 482910 手机号 13800138000",
    startUrl: "https://thehiveindex.com/submit",
    lastUrl: "https://thehiveindex.com/submit/add/",
    filledFields: ["Community Name", "Password", "Email", "OTP Code", "Description", "Logo URL"],
    failedSteps: ["click submit-btn→失败：元素被遮罩拦截"],
    notes: ["需先关闭弹窗"],
    stepsUsed: 28,
    maxSteps: 28,
    date: new Date("2026-12-05T10:00:00Z"),
  });

  assert.match(entry, /^- \[12\/05 发布·失败\]/);
  assert.match(entry, /到达 thehiveindex\.com\/submit\/add\//);
  assert.match(entry, /已填 Community Name\/Email\/Description\/Logo URL/);
  assert.doesNotMatch(entry, /Password|OTP Code/);
  assert.match(entry, /发现 需先关闭弹窗/);
  assert.match(entry, /踩坑 click submit-btn→失败：元素被遮罩拦截/);
  assert.match(entry, /\(28\/28步\)/);
  assert.doesNotMatch(entry, /owner@secret\.io|SuperSecret99|482910|13800138000/);
});

test("mergeRunHistoryIntoAiNotes & preservePlaybookSections cap at 5 and coexist with human trace section", () => {
  let notes = mergeHumanTraceIntoAiNotes("## 流程\n1. 先登录", "- [other] 人工点关闭");
  for (let i = 1; i <= 7; i++) {
    notes = mergeRunHistoryIntoAiNotes(notes, `- [12/0${i} 发布·失败] 结果 尝试 ${i}`);
  }
  // 重复写入第 7 条，应去重并保留最近 5 条
  notes = mergeRunHistoryIntoAiNotes(notes, "- [12/07 发布·失败] 结果 尝试 7");
  assert.match(notes, /### 人工实操记录/);
  assert.match(notes, /### 历史执行参考/);
  assert.doesNotMatch(notes, /结果 尝试 1\b|结果 尝试 2\b/);
  assert.match(notes, /结果 尝试 3/);
  assert.match(notes, /结果 尝试 7/);
  assert.equal((notes.match(/^- \[12\/0/gm) ?? []).length, 5);

  // AI 重写主笔记时，同时保留「人工实操记录」与「历史执行参考」并追加本次执行记录
  const next = preservePlaybookSections(notes, "## 新版总结\n1. 直接打开 /submit/add/", {
    runHistoryEntry: "- [12/08 发布·已提交] 结果 已发出",
  });
  assert.match(next, /新版总结/);
  assert.match(next, /### 人工实操记录/);
  assert.match(next, /人工点关闭/);
  assert.match(next, /### 历史执行参考/);
  assert.match(next, /12\/08 发布·已提交/);
  assert.doesNotMatch(next, /结果 尝试 3\b/);
  assert.equal((next.match(/^- \[12\/0/gm) ?? []).length, 5);
});

test("mergeApiEndpointIntoAiNotes deduplicates same endpoint key and coexists with trace & history", () => {
  let notes = mergeHumanTraceIntoAiNotes("## 流程\n1. 提交", "- [other] 人工点关闭");
  notes = mergeRunHistoryIntoAiNotes(notes, "- [12/05 发布·已提交] 结果 已发出");
  notes = mergeApiEndpointIntoAiNotes(
    notes,
    "- [POST example.com/api/submit] 格式: json；字段: name,url；回执: 500 error；直调评估: 待确认（状态 500）",
  );
  notes = mergeApiEndpointIntoAiNotes(
    notes,
    "- [POST example.com/api/submit] 格式: json；字段: name,url；回执: 200 ok；直调评估: 具备直接接口提交条件（免登录无验证码）",
  );
  assert.equal((notes.match(/POST example\.com\/api\/submit/g) ?? []).length, 1);
  assert.match(notes, /200 ok/);
  assert.doesNotMatch(notes, /500 error/);
  assert.match(notes, /### 人工实操记录/);
  assert.match(notes, /### 提交接口记录/);
  assert.match(notes, /### 历史执行参考/);
});

test("formatAccountReuseNote and mergeAccountIntoAiNotes keep reusable account summary without leaking passwords", () => {
  const entry = formatAccountReuseNote({
    method: "email_password",
    email: "shared@example.com",
    hasPassword: true,
    note: "username: alexchen26 password=MyPlainPassword",
    profileUrl: "https://linktr.ee/alexchen26",
  })!;
  assert.match(entry, /^-\s+\[邮箱密码·通用复用\]/);
  assert.match(entry, /邮箱: shared@example\.com/);
  assert.match(entry, /用户名: alexchen26/);
  assert.match(entry, /已加密存入本站账号库/);
  assert.match(entry, /主页: https:\/\/linktr\.ee\/alexchen26/);
  assert.doesNotMatch(entry, /MyPlainPassword/);

  let notes = mergeHumanTraceIntoAiNotes("## 流程\n1. 先登录", "- [other] 人工点关闭");
  notes = mergeAccountIntoAiNotes(notes, entry);
  const updatedEntry = formatAccountReuseNote({
    method: "email_password",
    email: "shared@example.com",
    hasPassword: true,
    note: "username: alexchen99",
    profileUrl: "https://linktr.ee/alexchen99",
  })!;
  const merged = preservePlaybookSections(notes, "## 新笔记", { accountEntry: updatedEntry });
  assert.match(merged, /### 站点复用账号/);
  assert.match(merged, /alexchen99/);
  assert.doesNotMatch(merged, /alexchen26/);
  assert.match(merged, /### 人工实操记录/);
  assert.equal((merged.match(/\[邮箱密码·通用复用\]/g) ?? []).length, 1);
});
