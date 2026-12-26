import assert from "node:assert/strict";
import test from "node:test";
import { SUBMISSION_RECEIPT, submissionPageReason } from "./submission-page.js";

test("套餐中间页可由配套标题或明确的提交提示识别，允许截短正文", () => {
  assert.match(submissionPageReason({ url: "https://catalog.test/id/plan?confirmed=1", title: "Select Plan - Demo", text: "Home | News" })!, /套餐/);
  assert.match(submissionPageReason({ url: "https://catalog.test/next", text: "Please select a plan below to complete your submission for Demo." })!, /套餐/);
  assert.match(submissionPageReason({ url: "https://catalog.test/preview", title: "Listing Preview" })!, /预览/);
  assert.match(submissionPageReason({ url: "https://catalog.test/preview?id=12", text: "Listing Preview" })!, /预览/);
  assert.match(submissionPageReason({ url: "https://catalog.test/posts/12", text: "Your post has not yet been published." })!, /草稿/);
});

test("只有回执路径和提交状态相符才当作回执，文章、目录详情和普通评论保留", () => {
  for (const [path, text] of [
    ["/thank-you/", "Thank you for your submission!"],
    ["/submitted", "Submission received."],
    ["/confirmation?item=7", "Your listing is awaiting review"],
    ["/confirmation", "Your submission is now in the review queue"],
    ["/my-listings", "您的条目正在审核"],
  ]) assert.equal(submissionPageReason({ url: "https://catalog.test" + path, text }), SUBMISSION_RECEIPT, path);
  for (const [path, text] of [
    ["/tools/plan", "Free plan. Upgrade now."],
    ["/reviews/confirmation", "Review: Confirmation bias in testing"],
    ["/post", "Your comment is awaiting moderation. Thank you for your submission!"],
    ["/tools/demo", "Basic listing. Upgrade to featured today! Submit a URL."],
    ["/review/demo", "This copy editor lets you preview files."],
  ]) assert.equal(submissionPageReason({ url: "https://catalog.test" + path, text }), null, path);
});
