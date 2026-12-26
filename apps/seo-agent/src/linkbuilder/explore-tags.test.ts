import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { runJob } from "./agent.js";
import { BrowserSession, chromeExecutable } from "./browser.js";
import { setup } from "./test-helpers.js";

const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
after(() => browser.close());

const PAGE = `<!doctype html><html><head><title>Garden Blog</title></head><body><h1>Tomato growing guide</h1><form><label for="c">Comment</label><textarea id="c"></textarea></form></body></html>`;
async function newSession(domains: string[]) {
  const context = await browser.newContext();
  await context.route("https://blog.example.com/**", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
  return new BrowserSession(context, await context.newPage(), domains);
}
const finishExplored = async () => ({ action: { type: "finish", outcome: "explored", reason: "评论区无需登录", linkType: "博客评论外链", playbook: "评论区在底部" } });

test("an explore job tags the site automatically, reusing the dictionary, and a re-run with no change costs nothing", async () => {
  const { store } = setup();
  const prompts: string[] = [];
  const tagModel = async (_system: string, user: string) => {
    prompts.push(user);
    return { sites: [{ host: "blog.example.com", tags: [
      { dimension: "site_type", name: "Blog comments", confidence: 0.9 },
      { dimension: "topic", name: "园艺", confidence: 0.8 },
      { dimension: "language", name: "English", confidence: 0.9 },
    ] }] };
  };
  store.createBatch({ name: "t", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  await runJob(store, job, { cancelled: () => false }, { model: finishExplored, tagModel, newSession });
  assert.equal(store.getJob(job.id)!.status, "explored");
  assert.deepEqual(store.getSite("blog.example.com")!.tags.map((t) => `${t.dimension}:${t.name}`).sort(), ["language:英语", "site_type:博客评论", "topic:园艺"]);
  assert.match(prompts[0], /Tomato growing guide/, "a snippet of the explored page helps the model");
  assert.ok(store.listEvents(job.id).some((event) => event.message.includes("已为站点打标签")));

  store.createBatch({ name: "again", kind: "explore", hosts: ["blog.example.com"] });
  const again = store.claimNextJob()!;
  await runJob(store, again, { cancelled: () => false }, { model: finishExplored, tagModel, newSession });
  assert.equal(prompts.length, 1, "playbook and type unchanged → the tagging call is skipped");
});

test("a tagging failure never fails the exploration", async () => {
  const { store } = setup();
  store.createBatch({ name: "t", kind: "explore", hosts: ["blog.example.com"] });
  const job = store.claimNextJob()!;
  await runJob(store, job, { cancelled: () => false }, { model: finishExplored, tagModel: async () => { throw new Error("DeepSeek 超时"); }, newSession });
  assert.equal(store.getJob(job.id)!.status, "explored");
  assert.deepEqual(store.getSite("blog.example.com")!.tags, []);
  assert.ok(store.listEvents(job.id).some((event) => event.level === "warn" && event.message.includes("自动打标签失败")));
});
