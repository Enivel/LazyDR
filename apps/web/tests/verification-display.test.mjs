import test from "node:test";
import assert from "node:assert/strict";
import { retryModeHint, unattendedSkipRecorded, verificationDisplay } from "../src/components/linkbuilder/verification-display.ts";

const blocked = {
  status: "blocked", blockCode: "captcha_unsolvable",
  content: { skipHuman: true }, reason: "站点暂时没有响应",
};

test("无人值守配置只代表模式，不能当作跳过的证据", () => {
  assert.equal(unattendedSkipRecorded(null), false);
  assert.equal(unattendedSkipRecorded("无人值守模式执行中"), false);
  assert.deepEqual(verificationDisplay(blocked, false, false), {
    label: "无人值守遇阻", reason: blocked.reason,
  });
  assert.equal(verificationDisplay({ ...blocked, content: null }, false, false).label, "验证遇阻");
});

test("明确跳过才显示已跳过，保留站点给出的具体原因", () => {
  const job = { ...blocked, reason: "无人值守模式自动跳过（需要人工处理）：请在原页面完成验证" };
  assert.deepEqual(verificationDisplay(job, false, false), {
    label: "无人值守已跳过", reason: "请在原页面完成验证",
  });
  assert.equal(unattendedSkipRecorded("无人值守模式检测到交互式人机验证，直接标记跳过"), true);
});

test("已提交、保留页面和未保留页面分别提示下一步", () => {
  const job = { ...blocked, status: "needs_human", reason: "无人值守模式自动跳过" };
  assert.equal(verificationDisplay(job, true, false).label, "可接管");
  assert.equal(verificationDisplay(job, false, false).label, "页面未保留");
  assert.equal(verificationDisplay(job, false, true).label, "先核验结果");
  const submitted = verificationDisplay({ ...job, status: "uncertain" }, false, true);
  assert.equal(submitted.label, "先核验结果");
  assert.equal(submitted.reason, undefined);
});

test("两种重试模式都说明自动优先，只有允许接管时说明保留名额", () => {
  assert.match(retryModeHint(true), /先自动处理.*跳过.*不保留/);
  assert.match(retryModeHint(false), /先自动处理.*空余名额.*保留页面/);
});
