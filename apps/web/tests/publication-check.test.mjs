import test from "node:test";
import assert from "node:assert/strict";
import { discoveryPending, publicationCheck } from "../src/components/linkbuilder/publication-check.ts";

const pageUrl = "https://directory.example/entry";
const job = { kind: "publish", status: "live", resultUrl: pageUrl };
const discoverability = { pageUrl, status: "discoverable", sitemap: "not_found", internal: "found", reason: "从分类页发现" };

test("正式页待核验优先于原有公开入口和入池判定", () => {
  const publicationReview = { pageUrl, reason: "目前只看到提交预览" };
  const check = publicationCheck({
    ...job, status: "submitted",
    content: { publicationReview, discoverability, boostEvaluatedUrl: pageUrl, boostDecision: { capture: true } },
  });
  assert.equal(check.label, "正式页待核验");
  assert.equal(check.warning, publicationReview.reason);
  assert.equal(check.discovery, undefined);
  assert.equal(check.boost, undefined);
});

test("Sitemap 未命中时仍显示内链证据，未确认和疑似孤岛分别展示", () => {
  const labels = { discoverable: "已找到公开入口", weak: "公开入口较弱", unknown: "可发现性待确认", suspected_orphan: "疑似孤岛页" };
  for (const [status, label] of Object.entries(labels)) {
    const check = publicationCheck({ ...job, content: { discoverability: { ...discoverability, status } } });
    assert.equal(check.label, label);
    assert.equal(check.warning, undefined);
  }
});

test("禁止抓取和禁止索引分别提示，并在手动入池前展示风险", () => {
  for (const [signal, label] of [[{ robots: "disallowed" }, "禁止抓取"], [{ noindex: true }, "禁止索引"]]) {
    const check = publicationCheck({ ...job, content: { discoverability: { pageUrl, status: "blocked", ...signal, reason: label } } });
    assert.equal(check.label, label);
    assert.equal(check.warning, label);
  }
});

test("旧记录保留自动判定，切换结果网址后不沿用核验信息", () => {
  const boostDecision = { capture: false, pageRole: "表单或状态页", reason: "仍需选择套餐" };
  const content = { boostEvaluatedUrl: pageUrl, boostDecision };
  assert.equal(publicationCheck({ ...job, content }).warning, boostDecision.reason);
  assert.equal(publicationCheck({ ...job, resultUrl: pageUrl + "-new", content: { ...content, discoverability } }), null);
});

test("只短时跟进刚入队的已上线任务", () => {
  const discoveryPendingAt = "2026-12-12T13:00:00.000Z";
  const pending = { ...job, content: { discoveryPendingAt } };
  const start = Date.parse(discoveryPendingAt);
  assert.ok(discoveryPending(pending, start + 1_000));
  assert.ok(!discoveryPending(pending, start + 180_000));
  assert.ok(!discoveryPending({ ...pending, status: "submitted" }, start + 1_000));
  assert.ok(!discoveryPending(job, start));
});
