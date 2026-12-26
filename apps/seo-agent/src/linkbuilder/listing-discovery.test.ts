import test from "node:test";
import assert from "node:assert/strict";
import { verifyJob } from "./agent.js";
import {
  buildProjectTokens,
  discoverDirectoryListings,
  shouldDiscoverDirectoryListing,
} from "./listing-discovery.js";
import { setup } from "./test-helpers.js";

function mockFetch(
  routes: Record<string, { status?: number; body?: string; url?: string; headers?: Record<string, string> }>,
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hit = routes[reqUrl];
    if (!hit) {
      const r = new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
      Object.defineProperty(r, "url", { value: reqUrl });
      return r;
    }
    const resp = new Response(hit.body ?? "", {
      status: hit.status ?? 200,
      headers: { "content-type": "text/html; charset=utf-8", ...(hit.headers ?? {}) },
    });
    Object.defineProperty(resp, "url", { value: hit.url ?? reqUrl });
    return resp;
  }) as typeof fetch;
}

test("buildProjectTokens extracts clean slugs and search queries", () => {
  const tokens = buildProjectTokens("https://zeta.example/features", "Zeta AI", { tool_name: "Zeta Studio" });
  assert.equal(tokens.landingHost, "zeta.example");
  assert.equal(tokens.domainStem, "zeta");
  assert.ok(tokens.slugs.includes("zeta-ai"));
  assert.ok(tokens.slugs.includes("zeta"));
  assert.ok(tokens.slugs.includes("zeta-studio"));
  assert.equal(tokens.searchQueries[0], "Zeta AI");
});

test("shouldDiscoverDirectoryListing detects directory link types, submit/dashboard URLs, and cross-host submit forms", () => {
  assert.equal(shouldDiscoverDirectoryListing({ sourceHost: "toolsbot.com", linkType: "目录站收录", entryUrl: "https://toolsbot.com/", resultUrl: "https://toolsbot.com/" }), true);
  assert.equal(shouldDiscoverDirectoryListing({ sourceHost: "seogant.ai", linkType: null, entryUrl: "https://seogant.ai/tools/foo", resultUrl: "https://seogant.ai/dashboard/" }), true);
  assert.equal(shouldDiscoverDirectoryListing({ sourceHost: "saassoftware.org", linkType: null, entryUrl: "https://saassoftware.org/", resultUrl: "https://directory-submit.vercel.app/" }), true);
  assert.equal(shouldDiscoverDirectoryListing({ sourceHost: "blog.example.com", linkType: "博客评论外链", entryUrl: "https://blog.example.com/post-1", resultUrl: "https://blog.example.com/post-1#comment-12" }), false);
});

test("discoverDirectoryListings finds listing via sitemapindex latest child sitemap", async () => {
  const fake = mockFetch({
    "https://aitools.example.org/": {
      body: "<html><body><h1>AI Tools</h1><a href='/submit'>Submit</a></body></html>",
    },
    "https://aitools.example.org/sitemap.xml": {
      headers: { "content-type": "application/xml" },
      body: `<?xml version="1.0"?><sitemapindex>
        <sitemap><loc>https://aitools.example.org/sitemap-static.xml</loc></sitemap>
        <sitemap><loc>https://aitools.example.org/sitemap-tools-1.xml</loc></sitemap>
        <sitemap><loc>https://aitools.example.org/sitemap-tools-2.xml</loc></sitemap>
      </sitemapindex>`,
    },
    "https://aitools.example.org/sitemap-tools-2.xml": {
      headers: { "content-type": "application/xml" },
      body: `<?xml version="1.0"?><urlset>
        <url><loc>https://aitools.example.org/tool/other-app</loc></url>
        <url><loc>https://aitools.example.org/tool/zeta-ai</loc></url>
      </urlset>`,
    },
  });

  const hits = await discoverDirectoryListings({
    sourceHost: "aitools.example.org",
    entryUrl: "https://aitools.example.org/submit",
    resultUrl: "https://aitools.example.org/submit/thanks",
    landingUrl: "https://zeta.example",
    projectName: "Zeta AI",
    fetchImpl: fake,
  });

  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, "https://aitools.example.org/tool/zeta-ai");
  assert.equal(hits[0].source, "sitemap");
});

test("discoverDirectoryListings learns custom search form from homepage and extracts detail page link", async () => {
  const fake = mockFetch({
    "https://dirsearch.example.com/": {
      body: `<html><body>
        <form action="/find" method="get"><input type="search" name="keyword" placeholder="Search tools" /></form>
        <a href="/listing/alpha">Alpha</a>
        <a href="/listing/beta">Beta</a>
        <a href="/listing/gamma">Gamma</a>
      </body></html>`,
    },
    "https://dirsearch.example.com/find?keyword=Zeta+AI": {
      body: `<html><body>
        <div class="card"><a href="/listing/zeta-ai">Zeta AI - Smart SEO Tool</a></div>
      </body></html>`,
    },
    "https://dirsearch.example.com/listing/zeta-ai": {
      body: `<html><body><h1>Zeta AI</h1><a href="https://zeta.example/?ref=dirsearch">Visit Website</a></body></html>`,
    },
  });

  const hits = await discoverDirectoryListings({
    sourceHost: "dirsearch.example.com",
    entryUrl: "https://dirsearch.example.com/submit",
    resultUrl: "https://dirsearch.example.com/submit",
    landingUrl: "https://zeta.example",
    projectName: "Zeta AI",
    fetchImpl: fake,
  });

  assert.ok(hits.some((h) => h.url === "https://dirsearch.example.com/listing/zeta-ai"));
});

test("discoverDirectoryListings infers prefix from entryUrl (/skills/other -> /skills/zeta-ai) and rejects soft-404 pages", async () => {
  const fake = mockFetch({
    "https://aiskilldir.example.com/": {
      body: "<html><body><h1>AI Skills Directory</h1></body></html>",
    },
    "https://aiskilldir.example.com/skills/zeta-ai": {
      body: `<html><body><h1>Zeta AI</h1><p>Automate workflows</p><a href="https://zeta.example">Visit</a></body></html>`,
    },
    // 软 404：返回 200 但完全没提项目名和域名，必须被过滤
    "https://aiskilldir.example.com/tool/zeta-ai": {
      body: "<html><body><h1>Page not found</h1><p>Explore other tools</p></body></html>",
    },
  });

  const hits = await discoverDirectoryListings({
    sourceHost: "aiskilldir.example.com",
    entryUrl: "https://aiskilldir.example.com/skills/gh-1c7-other",
    resultUrl: "https://aiskilldir.example.com/my-submissions",
    landingUrl: "https://zeta.example",
    projectName: "Zeta AI",
    fetchImpl: fake,
  });

  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, "https://aiskilldir.example.com/skills/zeta-ai");
  assert.equal(hits[0].source, "slug_probe");
  assert.equal(hits[0].hasDirectLandingLink, true);
});

test("verifyJob promotes submitted /submit directory job to live via discovered detail URL and never false-blocks search cards", async () => {
  const { store } = setup();
  store.addSite("https://toolsbot.example.com/submit");
  store.updateSite("toolsbot.example.com", { linkType: "目录站收录" });
  store.createBatch({ name: "dir-batch", kind: "publish", hosts: ["toolsbot.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, {
    status: "submitted",
    stage: "等待审核，24 小时后复查",
    resultUrl: "https://toolsbot.example.com/submit",
    nextCheckAt: "2026-12-10T00:00:00.000Z",
    content: { checks: 2, fields: { Name: "Zeta AI" } },
  });

  const checkedUrls: Array<{ url: string; httpOnly?: boolean; checkRedirectsAlways?: boolean }> = [];
  let judgedUrl = "";
  await verifyJob(
    store,
    store.getJob(job.id)!,
    undefined,
    async (url, _landing, _snippets, opts) => {
      checkedUrls.push({ url, httpOnly: opts?.httpOnly, checkRedirectsAlways: opts?.checkRedirectsAlways });
      if (url === "https://toolsbot.example.com/tool/zeta-ai") {
        return {
          found: true,
          checkedUrl: url,
          href: "https://zeta.example",
          rel: "dofollow",
          method: "http",
          textFound: true,
          pageTitle: "Zeta AI - AI Tools Directory",
          pageExcerpt: "Zeta AI turns any web page into a macOS desktop widget. Visit https://zeta.example.",
        };
      }
      // 搜索卡片页只包含文字、不含外链，绝不能把任务误判成 no_hyperlink
      if (url === "https://toolsbot.example.com/search?q=Zeta") {
        return { found: false, checkedUrl: url, method: "http", textFound: true };
      }
      return { found: false, checkedUrl: url, method: "http", textFound: false };
    },
    null,
    {
      discoverListings: async () => [
        { url: "https://toolsbot.example.com/search?q=Zeta", source: "site_search", score: 85, note: "search page" },
        { url: "https://toolsbot.example.com/tool/zeta-ai", source: "sitemap", score: 96, note: "sitemap hit" },
      ],
      boostJudgeModel: async (_sys, user) => {
        const parsed = JSON.parse(user) as { publicPage: { url: string; title: string } };
        judgedUrl = parsed.publicPage.url;
        return { capture: true, pageRole: "专属详情页", reason: "目录站已公开上线 Zeta AI 独立产品详情页" };
      },
    },
  );

  // /submit 页应启用 httpOnly 避免无效浏览器滚动
  assert.equal(checkedUrls[0].url, "https://toolsbot.example.com/submit");
  assert.equal(checkedUrls[0].httpOnly, true);

  const after = store.getJob(job.id)!;
  assert.equal(after.status, "live");
  assert.equal(after.resultUrl, "https://toolsbot.example.com/tool/zeta-ai");
  assert.equal(after.linkRel, "dofollow");
  assert.equal(after.nextCheckAt, null);
  assert.match(after.reason ?? "", /目录站自动发现收录页/);
  assert.equal(judgedUrl, "https://toolsbot.example.com/tool/zeta-ai");
  const pool = store.listBoostLinks("p1").records;
  assert.equal(pool.length, 1);
  assert.equal(pool[0].url, "https://toolsbot.example.com/tool/zeta-ai");
});

test("verifyJob with preserveScheduleOnMiss keeps checks and nextCheckAt intact when still pending", async () => {
  const { store } = setup();
  store.addSite("https://pendingdir.example.com/submit");
  store.updateSite("pendingdir.example.com", { linkType: "目录站收录" });
  store.createBatch({ name: "dir-batch-2", kind: "publish", hosts: ["pendingdir.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, {
    status: "submitted",
    stage: "等待审核，72 小时后复查",
    resultUrl: "https://pendingdir.example.com/submit",
    nextCheckAt: "2026-12-12T00:00:00.000Z",
    content: { checks: 3 },
  });

  await verifyJob(
    store,
    store.getJob(job.id)!,
    undefined,
    async (url) => ({ found: false, checkedUrl: url, method: "http", textFound: false }),
    null,
    {
      preserveScheduleOnMiss: true,
      discoverListings: async () => [],
    },
  );

  const after = store.getJob(job.id)!;
  assert.equal(after.status, "submitted");
  assert.equal(after.stage, "等待审核，72 小时后复查");
  assert.equal(after.nextCheckAt, "2026-12-12T00:00:00.000Z");
  assert.equal((after.content as { checks?: number }).checks, 3);
});

test("routine verifyJob miss preserves updatedAt and listJobs sorts submitted jobs by submittedAt", async () => {
  const { store } = setup();
  store.addSite("https://old-pending.example.com/submit");
  store.addSite("https://newer-done.example.com/submit");
  store.createBatch({ name: "order-batch", kind: "publish", hosts: ["old-pending.example.com", "newer-done.example.com"], projectIds: ["p1"] });
  const oldJob = store.claimNextJob()!;
  store.markSubmissionIntent(oldJob.id);
  store.updateJob(oldJob.id, {
    status: "submitted",
    stage: "等待审核",
    resultUrl: "https://old-pending.example.com/verify/1",
    nextCheckAt: "2026-12-08T00:00:00.000Z",
    content: { checks: 1 },
  });
  const newerJob = store.claimNextJob()!;
  store.markSubmissionIntent(newerJob.id);
  store.updateJob(newerJob.id, {
    status: "submitted",
    stage: "等待审核",
    resultUrl: "https://newer-done.example.com/verify/2",
  });

  // 模拟 oldJob 实际提交于两天前，即使历史巡检曾把 updated_at 刷新到今天
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE lb_jobs SET submitted_at = ?, updated_at = ? WHERE id = ?",
    ["2026-12-07T10:00:00.000Z", "2026-12-07T10:00:00.000Z", oldJob.id],
  );
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE lb_jobs SET submitted_at = ?, updated_at = ? WHERE id = ?",
    ["2026-12-09T02:00:00.000Z", "2026-12-09T02:00:00.000Z", newerJob.id],
  );

  // 对两天前的 oldJob 跑一次常规未命中复查
  await verifyJob(
    store,
    store.getJob(oldJob.id)!,
    undefined,
    async (url) => ({ found: false, checkedUrl: url, method: "http", textFound: false }),
    null,
    { discoverListings: async () => [] },
  );

  const afterOld = store.getJob(oldJob.id)!;
  assert.equal(afterOld.status, "submitted");
  assert.equal((afterOld.content as { checks?: number }).checks, 2);
  assert.equal(afterOld.updatedAt, "2026-12-07T10:00:00.000Z");

  // 即使历史脏数据 updated_at 比新任务更新，按 recent 排序仍以 submitted_at 为准
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE lb_jobs SET updated_at = ? WHERE id = ?",
    ["2026-12-09T09:00:00.000Z", oldJob.id],
  );
  const recent = store.listJobs({ sort: "recent", pageSize: 10 }).records;
  assert.equal(recent[0]?.id, newerJob.id);
  assert.equal(recent[1]?.id, oldJob.id);
});

test("verifyJob with httpOnly=true enforces pure HTTP across non-submit URLs and discovered listings", async () => {
  const { store } = setup();
  store.addSite("https://recent.example.com/");
  store.updateSite("recent.example.com", { linkType: "目录站收录" });
  store.createBatch({ name: "http-only-batch", kind: "publish", hosts: ["recent.example.com"], projectIds: ["p1"] });
  const job = store.claimNextJob()!;
  store.markSubmissionIntent(job.id);
  store.updateJob(job.id, {
    status: "submitted",
    stage: "等待审核",
    resultUrl: "https://recent.example.com/info",
    content: { checks: 1 },
  });

  const calls: Array<{ url: string; httpOnly?: boolean }> = [];
  await verifyJob(
    store,
    store.getJob(job.id)!,
    undefined,
    async (url, _landing, _snippets, opts) => {
      calls.push({ url, httpOnly: opts?.httpOnly });
      return { found: false, checkedUrl: url, method: "http", textFound: false };
    },
    null,
    {
      httpOnly: true,
      discoverListings: async () => [
        { url: "https://recent.example.com/tool/zeta-ai", source: "sitemap", score: 95, note: "sitemap" },
      ],
    },
  );

  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((c) => c.url),
    ["https://recent.example.com/info", "https://recent.example.com/", "https://recent.example.com/tool/zeta-ai"],
  );
  assert.ok(calls.every((c) => c.httpOnly === true), "every verify check must stay pure HTTP when httpOnly=true");
});
