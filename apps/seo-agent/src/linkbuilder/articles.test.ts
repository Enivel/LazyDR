import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright-core";
import { runJob } from "./agent.js";
import { BrowserSession, chromeExecutable } from "./browser.js";
import { extractMarkdownLinks, markdownToHtml, markdownToPlain, parseFrontmatterMarkdown } from "./markdown.js";
import { setup } from "./test-helpers.js";

let browser: Browser;
before(async () => { browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true }); });
after(async () => { await browser.close(); });

function makeStore() {
  const { store } = setup();
  const project = store.saveProject(null, { name: "PreviewPad", landingPageUrl: "https://preview.example", projectSummary: "Online HTML preview tool." });
  const site = store.addSite("https://blog.example.com/new", "Example Blog (DR ~90)");
  store.updateSite(site.sourceHost, { linkType: "长期发文阵地", status: "workable" });
  return { store, project, site };
}

test("parseFrontmatterMarkdown & markdownToHtml preserve links and block javascript URLs", () => {
  const raw = `---
title: Preview HTML Snippets Fast
tags: [html, webdev, frontend]
canonical_url: https://preview.example/blog/preview
cover_image: https://preview.example/og.png
---

## Why preview matters

Try an [online HTML viewer](https://preview.example) or [bad](javascript:alert(1)).

- Fast render
- Clean output
`;
  const parsed = parseFrontmatterMarkdown(raw);
  assert.equal(parsed.title, "Preview HTML Snippets Fast");
  assert.deepEqual(parsed.tags, ["html", "webdev", "frontend"]);
  assert.equal(parsed.canonicalUrl, "https://preview.example/blog/preview");
  assert.equal(parsed.coverImageUrl, "https://preview.example/og.png");

  const html = markdownToHtml(parsed.bodyMarkdown);
  assert.match(html, /<h2>Why preview matters<\/h2>/);
  assert.match(html, /<a href="https:\/\/preview\.example">online HTML viewer<\/a>/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /<ul><li>Fast render<\/li><li>Clean output<\/li><\/ul>/);
  assert.deepEqual(extractMarkdownLinks(parsed.bodyMarkdown), ["https://preview.example"]);
  assert.match(markdownToPlain(parsed.bodyMarkdown), /online HTML viewer/);
});

test("same long-term platform accepts multiple distinct articles but prevents duplicate posting of the same article", async () => {
  const { store, project } = await makeStore();
  const a1 = store.createArticle({
    externalId: "ext-001",
    projectId: project.id,
    title: "First Long-Form Guide on HTML Preview",
    bodyMarkdown: "Use [PreviewPad](https://preview.example) to inspect raw HTML quickly.",
    tags: ["html", "devtools"],
    platforms: ["blog.example.com"],
  });
  assert.equal(a1.dispatch?.created, 1);
  assert.equal(a1.article.publications.length, 1);

  // 同 externalId 幂等更新，不新建重复文章
  const a1Again = store.createArticle({
    externalId: "ext-001",
    projectId: project.id,
    title: "First Long-Form Guide on HTML Preview (Updated)",
    bodyMarkdown: "Use [PreviewPad](https://preview.example) to inspect raw HTML quickly.",
  });
  assert.equal(a1Again.article.id, a1.article.id);

  // 同文章不可重复下发到已在队列的同一平台
  assert.throws(() => store.publishArticle(a1.article.id, ["blog.example.com"]), /没有可创建的文章分发任务/);

  // 第 2 篇新文章可以顺利发往同一个平台！
  const a2 = store.createArticle({
    projectId: project.id,
    title: "Second Long-Form Guide on Email HTML Testing",
    bodyMarkdown: "Debugging email templates is easier with [PreviewPad](https://preview.example).",
    platforms: ["blog.example.com"],
  });
  assert.equal(a2.dispatch?.created, 1);
  assert.equal(store.listArticles().total, 2);
  assert.equal(store.listArticleChannels().length, 1);
});

test("重新分发使用这次的文章模式，普通重试保留模式，已提交的任务不能借切换模式重发", () => {
  const { store, project, site } = makeStore();
  const { article } = store.createArticle({
    projectId: project.id, title: "Article dispatch modes", bodyMarkdown: "A test article for mode changes.",
    platforms: [site.sourceHost], publishMode: "publish",
  });
  const original = store.claimNextJob()!;
  for (const mode of ["draft", "publish"] as const) {
    store.updateJob(original.id, { status: "failed", reason: "测试未提交" });
    const dispatch = store.publishArticle(article.id, [site.sourceHost], mode);
    assert.equal(dispatch.created, 1);
    const job = store.claimNextJob()!;
    assert.equal(job.id, original.id);
    assert.equal(job.content?.articleId, article.id);
    assert.equal(job.content?.publishMode, mode);
    assert.equal(store.getArticle(article.id)?.publications[0]?.publishMode, mode);
    store.updateJob(job.id, { status: "failed", reason: "测试再次重试" });
    store.retryJob(job.id);
    assert.equal(store.claimNextJob()?.content?.publishMode, mode);
  }
  store.markSubmissionIntent(original.id);
  store.updateJob(original.id, { status: "failed", reason: "已点击提交" });
  assert.throws(() => store.publishArticle(article.id, [site.sourceHost], "draft"), /没有可创建的文章分发任务/);
  assert.ok(store.getJob(original.id)?.submissionIntentAt);
  assert.equal(store.getArticle(article.id)?.publications[0]?.publishMode, "publish");
});

test("article job injects title and richtext body verbatim, publishes, verifies and syncs publication status", async () => {
  const { store, project } = await makeStore();
  const created = store.createArticle({
    projectId: project.id,
    title: "Debugging HTML Templates in Seconds",
    bodyMarkdown: "## Fast Workflow\n\nPreview raw markup directly with [PreviewPad](https://preview.example) without setup.",
    tags: ["html"],
    platforms: ["blog.example.com"],
  });
  const job = store.claimNextJob()!;
  assert.equal(job.kind, "article");

  const newSession = async (domains: string[]) => {
    const context = await browser.newContext();
    await context.route("https://blog.example.com/**", (route) => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body>
        <h1>New Article</h1>
        <input id="title" aria-label="Article Title" />
        <div id="body" contenteditable="true" aria-label="Article Body" style="min-height:80px;border:1px solid #ccc"></div>
        <button id="pub">Publish</button>
        <article id="out"></article>
        <script>
          document.getElementById("pub").addEventListener("click", () => {
            document.getElementById("out").innerHTML =
              "<h2>" + document.getElementById("title").value + "</h2>" +
              document.getElementById("body").innerHTML +
              "<p>Article published successfully</p>";
          });
        </script>
      </body></html>`,
    }));
    return new BrowserSession(context, await context.newPage(), domains);
  };

  let step = 0;
  const model = async (_sys: string, user: string) => {
    const ctx = JSON.parse(user) as { page: { elements: Array<string | { ref: string; name: string }> } };
    const refOf = (name: string) => {
      const hit = ctx.page.elements.find((e) => (typeof e === "string" ? e.includes(name) : e.name.includes(name)));
      return typeof hit === "string" ? hit.split(/\s+/)[0] : hit!.ref;
    };
    if (step++ === 0) {
      return {
        thought: "一次填入标题、富文本正文并点击发布",
        actions: [
          { type: "fill_article_title", ref: refOf("Article Title") },
          { type: "fill_article_body", ref: refOf("Article Body"), format: "richtext" },
          { type: "click", ref: refOf("Publish"), purpose: "submit" },
        ],
      };
    }
    return {
      thought: "已发布成功，记录编辑器地址与结果",
      action: {
        type: "finish",
        outcome: "submitted",
        reason: "文章已公开发布",
        evidence: "Article published successfully",
        resultUrl: "https://blog.example.com/posts/debugging-html",
        attributes: { blogUrl: "https://blog.example.com", editorUrl: "https://blog.example.com/new" },
      },
    };
  };

  const checkLink = async (pageUrl: string) => ({
    found: true,
    checkedUrl: pageUrl,
    href: "https://preview.example",
    rel: "dofollow",
    anchorText: "PreviewPad",
    method: "http" as const,
  });

  await runJob(store, job, { cancelled: () => false }, { model, newSession, checkLink });

  const doneArticle = store.getArticle(created.article.id)!;
  assert.equal(doneArticle.publications[0].status, "live");
  assert.equal(doneArticle.publications[0].publishedUrl, "https://blog.example.com/posts/debugging-html");
  assert.equal(doneArticle.publications[0].linkRel, "dofollow");
  assert.equal(doneArticle.counts.live, 1);

  const channel = store.listArticleChannels()[0];
  assert.equal(channel.publishedCount, 1);
  assert.equal(channel.blogUrl, "https://blog.example.com");
  assert.equal(channel.editorUrl, "https://blog.example.com/new");
});
