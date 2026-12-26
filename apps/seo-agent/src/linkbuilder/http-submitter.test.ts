import test from "node:test";
import assert from "node:assert/strict";
import { extractDirectHttpTemplateFromHtml, runHttpDirectJob } from "./http-submitter.js";
import { setup } from "./test-helpers.js";
import { anchorsFromHtml, extractHtmlTitleAndExcerpt } from "./verify.js";

test("隐藏容器内的链接和提示不能作为公开核验证据", () => {
  const hidden = '<a href="https://zeta.example">submitted successfully</a>';
  const html = [
    "<script>" + hidden + "</script>",
    "<template>" + hidden + "</template>",
    "<span hidden>" + hidden + "</span>",
    '<div style="display:none">' + hidden + "</div>",
    '<a style="visibility: hidden" href="https://zeta.example">submitted successfully</a>',
    '<a href="/real" rel="ugc">visible</a>',
  ].join("");
  assert.deepEqual(anchorsFromHtml(html, "https://public.example/"), [
    { href: "https://public.example/real", rel: "ugc", text: "visible" },
  ]);
  assert.equal(extractHtmlTitleAndExcerpt(html).fullText, "visible");
});

test("extractDirectHttpTemplateFromHtml detects WP comments & no-auth forms, and strictly skips captcha/password forms", () => {
  const wpHtml = `<!doctype html><html><body>
    <form action="/wp-comments-post.php" method="post" id="commentform">
      <textarea name="comment" placeholder="Comment"></textarea>
      <input name="author" type="text">
      <input name="email" type="email">
      <input name="url" type="url">
      <input type="hidden" name="comment_post_ID" value="42">
      <input type="hidden" name="comment_parent" value="0">
      <input type="submit" name="submit" value="Post Comment">
    </form>
  </body></html>`;
  const tpl = extractDirectHttpTemplateFromHtml("https://wp.example.com/post-1/", wpHtml)!;
  assert.ok(tpl);
  assert.equal(tpl.kind, "wp_comment");
  assert.equal(tpl.endpointUrl, "https://wp.example.com/wp-comments-post.php");
  assert.equal(tpl.fieldMap.comment, "content");
  assert.equal(tpl.fieldMap.url, "landingUrl");
  assert.deepEqual(tpl.hiddenFieldNames, ["comment_post_ID", "comment_parent"]);

  // 严守验证码边界：含 Turnstile/reCAPTCHA/captcha 字段的表单绝不生成 HTTP 直调模板
  const capHtml = wpHtml.replace("</form>", `<div class="cf-turnstile" data-sitekey="abc"></div></form>`);
  assert.equal(extractDirectHttpTemplateFromHtml("https://wp.example.com/post-1/", capHtml), null);

  const pwdHtml = `<form action="/register" method="post"><input type="password" name="pwd"><input name="url"><textarea name="bio"></textarea></form>`;
  assert.equal(extractDirectHttpTemplateFromHtml("https://forum.example.com/reg", pwdHtml), null);
});

test("runHttpDirectJob submits with prefetched text (0 LLM calls), marks live on direct anchor, and safely degrades on 403 WAF", async () => {
  const { store } = setup();
  store.addSite("https://wp-fast.example/post-1/");
  store.applySiteReport("wp-fast.example", { status: "workable", linkType: "博客评论外链", attributes: { auth: "none", captcha: "none" } });
  const tpl = store.saveHttpTemplate({
    sourceHost: "wp-fast.example",
    kind: "wp_comment",
    pageUrl: "https://wp-fast.example/post-1/",
    endpointUrl: "https://wp-fast.example/wp-comments-post.php",
    method: "POST",
    payloadFormat: "form",
    fieldMap: { author: "displayName", email: "email", url: "landingUrl", comment: "content" },
    hiddenFieldNames: ["comment_post_ID", "comment_parent"],
    contentFormat: "plain",
  });

  store.createBatch({ name: "l1-fast", kind: "publish", hosts: ["wp-fast.example"], projectIds: ["p1"] });
  const j1 = store.claimNextJob({ channel: "http" })!;
  assert.equal(j1.sourceHost, "wp-fast.example");
  // 注入后台预生成正文，验证 0 模型调用
  store.updateJob(j1.id, {
    content: {
      ...(j1.content ?? {}),
      prefetchedTexts: {
        recipeId: null,
        targetLandingUrl: "https://zeta.example",
        generatedAt: new Date().toISOString(),
        entries: [{ key: "c1", text: "Solid benchmark breakdown of caching strategies for modern web stacks.", anchorText: "Zeta" }],
      },
    },
  });

  let modelCalled = 0;
  let postedBody = "";
  let postedCookie = "";
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") === "GET") {
      if (postedBody) {
        assert.equal(new Headers(init?.headers).has("cookie"), false);
        return new Response('<a href="https://zeta.example" rel="ugc">Author</a><p>Solid benchmark breakdown of caching strategies for modern web stacks.</p>');
      }
      return new Response(
        `<html><head><title>Caching Post</title></head><body>
          <form action="/wp-comments-post.php" method="post">
            <input type="hidden" name="comment_post_ID" value="888">
            <input type="hidden" name="comment_parent" value="0">
          </form></body></html>`,
        { status: 200, headers: { "content-type": "text/html", "set-cookie": "wp_session=abc123; Path=/" } },
      );
    }
    postedBody = String(init?.body ?? "");
    postedCookie = String((init?.headers as Record<string, string>)?.Cookie ?? "");
    return new Response(
      `<html><body><a href="https://zeta.example" rel="ugc">Alex Chen</a><p>Solid benchmark breakdown</p></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  }) as typeof fetch;

  const res1 = await runHttpDirectJob(store, store.getJob(j1.id)!, tpl, {
    fetchImpl: mockFetch,
    model: async () => {
      modelCalled++;
      throw new Error("should not call LLM when prefetchedTexts hits");
    },
  });
  assert.equal(res1.status, "completed");
  assert.equal(res1.outcome, "live");
  assert.equal(modelCalled, 0, "prefetchedTexts hit must execute with 0 LLM calls");
  assert.match(postedBody, /comment_post_ID=888/);
  assert.match(postedBody, /url=https%3A%2F%2Fzeta\.example/);
  assert.equal(postedCookie, "wp_session=abc123");
  assert.equal(store.getJob(j1.id)?.status, "live");
  assert.equal(store.getJob(j1.id)?.linkRel, "ugc");

  // 2) 遇到 403 WAF 拦截时：回滚 submissionIntentAt、不消耗重试、标 httpAttempted=true 退回队列供 L2 Ego 接手，连败 2 次停用模板
  const p2 = store.saveProject(null, { name: "Second", landingPageUrl: "https://second.example.com" });
  const p3 = store.saveProject(null, { name: "Third", landingPageUrl: "https://third.example.com" });
  store.createBatch({ name: "l1-waf", kind: "publish", hosts: ["wp-fast.example"], projectIds: [p2.id, p3.id] });
  const wafFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") {
      return new Response(`<form><input type="hidden" name="comment_post_ID" value="888"></form>`, { status: 200 });
    }
    return new Response("Forbidden by Cloudflare WAF", { status: 403 });
  }) as typeof fetch;

  const j2 = store.claimNextJob({ channel: "http" })!;
  const r2 = await runHttpDirectJob(store, j2, store.getHttpTemplate("wp-fast.example")!, {
    fetchImpl: wafFetch,
    model: async () => ({ texts: [{ key: "c1", text: "Helpful caching note for distributed teams.", anchorText: "Second" }] }),
  });
  assert.equal(r2.status, "degraded");
  const j2After = store.getJob(j2.id)!;
  assert.equal(j2After.status, "queued");
  assert.equal(j2After.submissionIntentAt, null, "403 WAF must roll back submissionIntentAt");
  assert.equal((j2After.content as { httpAttempted?: boolean })?.httpAttempted, true);
  // 降级后的 j2 不再匹配 http 通道，自动转由 ego_fast 通道认领（同站互斥期间 j3 不会并发抢占）
  assert.equal(store.claimNextJob({ channel: "ego_fast" })?.id, j2.id);
  assert.equal(store.claimNextJob({ channel: "http" }), null, "same-site mutex blocks j3 while j2 is running on ego_fast");
  store.updateJob(j2.id, { status: "live", resultUrl: "https://wp-fast.example/post-1/#comment-2" });

  // 第 2 次连续降级后自动停用该站 HTTP 模板
  const j3 = store.claimNextJob({ channel: "http" })!;
  const r3 = await runHttpDirectJob(store, j3, store.getHttpTemplate("wp-fast.example")!, {
    fetchImpl: wafFetch,
    model: async () => ({ texts: [{ key: "c1", text: "Useful practical note on web performance.", anchorText: "Third" }] }),
  });
  assert.equal(r3.status, "degraded");
  assert.equal(store.getHttpTemplate("wp-fast.example"), null, "template must auto-disable after 2 consecutive degradations");
});

function directFixture() {
  const { store } = setup();
  const template = store.saveHttpTemplate({
    sourceHost: "blog.example.com", kind: "html_form", pageUrl: "https://blog.example.com/post",
    endpointUrl: "https://blog.example.com/submit", method: "POST", payloadFormat: "form",
    fieldMap: { website: "landingUrl" }, hiddenFieldNames: [], contentFormat: "plain",
  });
  store.createBatch({ name: "直调", kind: "publish", hosts: ["blog.example.com"], projectIds: ["p1"] });
  return { store, template, job: store.claimNextJob({ channel: "http" })! };
}

test("HTTP 直调在 POST 前中止不发请求，发送后中止只转入核验", async () => {
  for (const when of ["get", "model", "post"]) {
    const { store, template, job } = directFixture();
    const controller = new AbortController();
    let posts = 0;
    if (when === "model") template.fieldMap.comment = "content";
    const run = runHttpDirectJob(store, job, template, {
      signal: controller.signal, cancelled: () => controller.signal.aborted,
      fetchImpl: async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          assert.ok(store.getJob(job.id)?.submissionIntentAt);
          controller.abort();
          assert.equal(init.signal?.aborted, true);
        } else if (when === "get") controller.abort();
        return new Response("<form></form>");
      },
      model: async () => {
        controller.abort();
        return { texts: [{ key: "c1", text: "Helpful caching note for distributed teams.", anchorText: "Zeta" }] };
      },
    });
    if (when === "post") {
      assert.equal((await run).outcome, "uncertain");
      assert.ok(store.getJob(job.id)?.submissionIntentAt);
      assert.ok(store.getJob(job.id)?.nextCheckAt);
      assert.equal(posts, 1);
    } else {
      await assert.rejects(run, { name: "AbortError" });
      assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
      assert.equal(posts, 0);
    }
  }
});

test("HTTP 直调发出后断线、超时、5xx、无效跳转、模板和旧链接均不可重发或虚报上线", async () => {
  const existing = '<a href="https://zeta.example">Zeta</a>';
  for (const mode of ["lost", "timeout", "oversize", "server", "login", "unknown", "captcha", "template", "existing"]) {
    const { store, template, job } = directFixture();
    let posts = 0;
    let aborted = false;
    let cancelled = false;
    const result = await runHttpDirectJob(store, job, template, {
      timeoutMs: 30,
      fetchImpl: async (_url, init) => {
        if (init?.method !== "POST") return new Response(mode === "existing" ? existing : "<form></form>");
        posts++;
        assert.ok(store.getJob(job.id)?.submissionIntentAt);
        if (mode === "lost") throw new Error("connection lost");
        if (mode === "server") return new Response("", { status: 502 });
        if (mode === "captcha") return new Response('<form><div class="g-recaptcha"></div></form>');
        if (mode === "timeout" || mode === "oversize") {
          init.signal?.addEventListener("abort", () => { aborted = true; });
          return new Response(new ReadableStream({
            start(controller) {
              if (mode === "oversize") controller.enqueue(new Uint8Array(250_000));
            },
            cancel() { cancelled = true; },
          }));
        }
        if (mode === "login" || mode === "unknown") {
          return new Response(null, { status: 302, headers: { location: mode === "login" ? "/login?next=/success" : "/account" } });
        }
        return new Response(mode === "template" ? "<template>" + existing + " submitted successfully</template>" : existing);
      },
    });
    assert.equal(result.outcome, "uncertain", mode);
    assert.equal(posts, 1);
    assert.equal(store.getJob(job.id)?.status, "uncertain", mode);
    assert.ok(store.getJob(job.id)?.submissionIntentAt, mode);
    assert.ok(store.getJob(job.id)?.nextCheckAt, mode);
    assert.equal(store.claimNextJob({ channel: "ego_fast" }), null);
    if (mode === "timeout" || mode === "oversize") {
      assert.equal(cancelled, true, mode);
      assert.equal(aborted, mode === "timeout", mode);
    }
  }
});

test("HTTP 直调的 POST 或免登录 GET 出现预览，含本次正文和新增链接仍不能确认上线", async () => {
  for (const previewStep of ["post", "get"]) {
    const { store, template, job } = directFixture();
    template.fieldMap.comment = "content";
    const text = "Helpful caching note for distributed teams.";
    const preview = "Select a plan below to complete your submission.";
    const link = `<a href="https://zeta.example">Zeta</a><p>${text}</p>`;
    let posts = 0;
    const result = await runHttpDirectJob(store, job, template, {
      model: async () => ({ texts: [{ key: "c1", text, anchorText: "Zeta" }] }),
      fetchImpl: async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          return new Response((previewStep === "post" ? preview : "") + link);
        }
        return new Response(posts ? preview + link : "<form></form>");
      },
    });
    assert.equal(result.outcome, "uncertain");
    assert.match(result.reason, /套餐选择/);
    assert.equal(posts, 1);
    assert.ok(store.getJob(job.id)?.submissionIntentAt);
    assert.ok(store.getJob(job.id)?.nextCheckAt);
  }
});

test("HTTP 明确待审或跳转到评论锚点仍保留自动复查", async () => {
  for (const response of [
    new Response("Your comment is awaiting moderation"),
    new Response(null, { status: 302, headers: { location: "/post#comment-9" } }),
  ]) {
    const { store, template, job } = directFixture();
    const result = await runHttpDirectJob(store, job, template, {
      fetchImpl: async (_url, init) => init?.method === "POST" ? response : new Response("<form></form>"),
    });
    assert.equal(result.outcome, "submitted");
    assert.ok(store.getJob(job.id)?.nextCheckAt);
  }
});

test("直调快速上线也按免登录 GET 响应头检测 noindex，不写入页面源码或自动引流", async () => {
  const { drainBoostJudgments } = await import("./agent.js");
  const { assessDiscoverability } = await import("./discoverability.js");
  const { store, template, job } = directFixture();
  template.fieldMap.comment = "content";
  const text = "A quick overview of caching strategies for teams.";
  const html = '<a href="https://zeta.example">Zeta</a><p>' + text + '</p><!-- not-for-storage -->';
  let posts = 0;
  const result = await runHttpDirectJob(store, job, template, {
    model: async (system) => system.includes("质量审核器")
      ? { capture: true, pageRole: "专属详情页", reason: "项目介绍" }
      : { texts: [{ key: "c1", text, anchorText: "Zeta" }] },
    fetchImpl: async (_url, init) => {
      if (init?.method === "POST") { posts++; return new Response(html); }
      return posts ? new Response(html, { headers: { "X-Robots-Tag": "noindex" } }) : new Response("<form></form>");
    },
    assess: (url, options) => assessDiscoverability(url, { ...options, fetchImpl: async () => new Response("ok") }),
  });
  await drainBoostJudgments();
  assert.equal(result.outcome, "live");
  assert.equal(posts, 1);
  const content = store.getJob(job.id)?.content;
  assert.equal((content?.discoverability as { noindex: boolean }).noindex, true);
  assert.equal((content?.boostDecision as { capture: boolean }).capture, false);
  assert.equal(JSON.stringify(content).includes("not-for-storage"), false);
  assert.equal(store.hasBoostLink("p1", template.pageUrl), false);
});

test("directory templates with demo links or stored draft tokens defer to browser review", async () => {
  const pageUrl = "https://dir.example.net/submit";
  const html = `<form action="/submit" method="post">
    <input name="website" type="url"><input name="demoVideoUrl" type="url">
    <textarea name="description"></textarea></form>`;
  assert.equal(extractDirectHttpTemplateFromHtml(pageUrl, html), null);

  const { store } = setup();
  store.addSite(pageUrl);
  store.applySiteReport("dir.example.net", { status: "workable", attributes: { auth: "none", captcha: "none" } });
  const tpl = store.saveHttpTemplate({
    sourceHost: "dir.example.net",
    kind: "html_form",
    pageUrl,
    endpointUrl: pageUrl,
    method: "POST",
    payloadFormat: "form",
    fieldMap: { website: "landingUrl", description: "content" },
    hiddenFieldNames: ["draft_id"],
    contentFormat: "plain",
  });
  store.createBatch({ name: "stored draft", kind: "publish", hosts: ["dir.example.net"], projectIds: ["p1"] });
  const job = store.claimNextJob({ channel: "http" })!;
  const result = await runHttpDirectJob(store, job, tpl, {
    fetchImpl: async () => assert.fail("must not fetch or write the stale template"),
  });
  assert.equal(result.status, "degraded");
  assert.equal(store.getJob(job.id)?.submissionIntentAt, null);
});

test("directory HTTP discovery maps explicit product names and contact names separately", () => {
  const page = `<form method="post" action="/publish"><input name="toolName" placeholder="Tool name *">
    <input name="contact_name" placeholder="Contact name"><input name="website" type="url">
    <textarea name="description"></textarea></form>`;
  const template = extractDirectHttpTemplateFromHtml("https://dir.example.net/submit", page);
  assert.equal(template?.fieldMap.toolName, "projectName");
  assert.equal(template?.fieldMap.contact_name, "displayName");
});

test("HTTP 500 immediately disables template while keeping job uncertain, and 2 ambiguous 200 responses disable template", async () => {
  const { store, template, job } = directFixture();
  const r500 = await runHttpDirectJob(store, job, template, {
    model: async () => ({ texts: [{ key: "c1", text: "Practical notes on engineering workflows.", anchorText: "Zeta" }] }),
    fetchImpl: async (_url, init) => init?.method === "POST"
      ? new Response("Internal Server Error", { status: 500 })
      : new Response("<form></form>"),
  });
  assert.equal(r500.outcome, "uncertain");
  assert.ok(store.getJob(job.id)?.submissionIntentAt, "HTTP 500 must keep submissionIntentAt");
  assert.equal(store.getHttpTemplate(template.sourceHost), null, "single HTTP 500 must immediately disable template");

  // 连续 2 次 HTTP 200 无明确回执后自动停用模板
  const { store: s2, template: t2, job: j1 } = directFixture();
  s2.createBatch({ name: "ambiguous-200-b2", kind: "publish", hosts: [t2.sourceHost], projectIds: ["p2"] });
  const j2Id = s2.listJobs({ sourceHost: t2.sourceHost }).records.find((r) => r.projectId === "p2")!.id;
  const runAmbiguous = (jobItem: typeof j1) => runHttpDirectJob(s2, jobItem, t2, {
    model: async () => ({ texts: [{ key: "c1", text: "Clear technical note on link workflows.", anchorText: "Item" }] }),
    fetchImpl: async (_url, init) => init?.method === "POST"
      ? new Response("<html><body><p>Homepage content</p></body></html>", { status: 200 })
      : new Response("<form></form>"),
  });
  const ra1 = await runAmbiguous(j1);
  assert.equal(ra1.outcome, "uncertain");
  assert.notEqual(s2.getHttpTemplate(t2.sourceHost), null, "first ambiguous 200 keeps template active");
  const j2Before = s2.getJob(j2Id)!;
  const b2Status = s2.getBatch(j2Before.batchId)?.status;
  const j2 = s2.claimNextJob({ onlyJobIds: [j2Id] });
  assert.ok(j2, `expected j2 to be claimable, got status=${j2Before.status}, batch=${b2Status}`);
  const ra2 = await runAmbiguous(j2);
  assert.equal(ra2.outcome, "uncertain");
  assert.equal(s2.getHttpTemplate(t2.sourceHost), null, "second consecutive ambiguous 200 disables template");
});
