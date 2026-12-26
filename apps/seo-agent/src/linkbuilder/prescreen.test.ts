import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./test-helpers.js";
import { prescreenSite, probeSite, recheckBlockedSite } from "./prescreen.js";

function mockFetch(routes: Record<string, { status?: number; headers?: Record<string, string>; body?: string; url?: string; error?: Error }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hit = routes[reqUrl];
    if (!hit) throw new Error(`No mock for ${reqUrl}`);
    if (hit.error) throw hit.error;
    const resp = new Response(hit.body ?? "", {
      status: hit.status ?? 200,
      headers: { "content-type": "text/html; charset=utf-8", ...(hit.headers ?? {}) },
    });
    if (hit.url) Object.defineProperty(resp, "url", { value: hit.url });
    else Object.defineProperty(resp, "url", { value: reqUrl });
    return resp;
  }) as typeof fetch;
}

test("prescreen marks truly dead, parked, retired and hijacked sites as blocked(site_broken)", async () => {
  const { store } = setup();
  store.addSite("https://dead.example.org/");
  store.addSite("https://parked.example.org/");
  store.addSite("https://retired.example.org/");
  store.addSite("https://hijacked.example.org/");

  const fake = mockFetch({
    "https://dead.example.org/": { error: new Error("ECONNREFUSED") },
    "https://parked.example.org/": { body: "<html><head><title>Domain is for sale</title></head><body>Buy this domain now on Dan.com for $2999.</body></html>" },
    "https://retired.example.org/": { body: "<html><head><title>Service Notice</title></head><body>ExampleApp has been retired as a standalone service. Thank you for using our product over the years.</body></html>" },
    "https://hijacked.example.org/": { body: "<html><head><title>Best Casino</title></head><body>Play live casino and slot gacor real money slots with huge bonuses today!</body></html>" },
  });

  for (const host of ["dead.example.org", "parked.example.org", "retired.example.org", "hijacked.example.org"]) {
    const { site } = await prescreenSite(store, host, { fetchImpl: fake, probeSubmit: false });
    assert.equal(site?.status, "blocked", `${host} must be marked blocked`);
    assert.equal(site?.blockCode, "site_broken", `${host} must use site_broken`);
  }
});

test("prescreen marks noindex and paid-only link sellers as unsupported", async () => {
  const { store } = setup();
  store.addSite("https://noindex.example.org/");
  store.addSite("https://paidonly.example.org/");

  const fake = mockFetch({
    "https://noindex.example.org/": {
      body: `<html><head><meta name="robots" content="noindex, nofollow"><title>Private Dir</title></head><body>${"Submit tool ".repeat(20)}</body></html>`,
    },
    "https://paidonly.example.org/": {
      body: `<html><head><title>Link Packages</title></head><body>Order backlinks and buy guest post packages starting at $99 per placement on our partner blogs today.</body></html>`,
    },
  });

  const a = await prescreenSite(store, "noindex.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(a.site?.status, "unsupported");
  assert.equal(a.site?.blockCode, "link_not_allowed");

  const b = await prescreenSite(store, "paidonly.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(b.site?.status, "unsupported");
  assert.equal(b.site?.blockCode, "paid");
});

test("prescreen keeps WAF sites and foreign non-tech comment blogs publishable with accurate tags", async () => {
  const { store } = setup();
  store.addSite("https://waf.example.org/");
  store.addSite("https://hundeblog.example.de/post-1");

  const fake = mockFetch({
    "https://waf.example.org/": { status: 403, headers: { server: "cloudflare" }, body: "Just a moment... Verify you are human" },
    "https://hundeblog.example.de/post-1": {
      body: `<html lang="de-DE"><head><title>Mein Hund &amp; Pet Blog</title></head><body><article>${"Alles über Hunde und Reisen. ".repeat(10)}</article><form id="commentform"><textarea name="comment"></textarea><button>Kommentar schreiben</button></form></body></html>`,
    },
  });

  const waf = await prescreenSite(store, "waf.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(waf.site?.status, "unexplored", "WAF site must stay publishable");
  assert.ok(waf.site?.tags.some((t) => t.name === "WAF拦截"));

  const deBlog = await prescreenSite(store, "hundeblog.example.de", { fetchImpl: fake, probeSubmit: false });
  assert.equal(deBlog.site?.status, "unexplored", "non-tech foreign blog must stay publishable");
  assert.equal(deBlog.site?.linkType, "博客评论外链");
  assert.equal(deBlog.site?.title, "Mein Hund & Pet Blog");
  const tagNames = new Set(deBlog.site?.tags.map((t) => t.name));
  assert.ok(tagNames.has("有评论框"), "must detect comment form");
  assert.ok(tagNames.has("德语"), "must detect German language tag");
  assert.ok(tagNames.has("生活"), "must tag lifestyle topic without rejecting");
});

test("prescreen detects footer submit links past 60KB, probes clean /submit paths, and never overwrites workable sites", async () => {
  const { store } = setup();
  store.addSite("https://footerdir.example.ai/");
  store.addSite("https://probedir.example.ai/");
  store.addSite("https://alreadygood.example.org/");
  store.updateSite("alreadygood.example.org", { status: "workable", linkType: "目录站收录" });

  const padding = "<div>" + "a".repeat(70_000) + "</div>";
  const fake = mockFetch({
    "https://footerdir.example.ai/": {
      body: `<html lang="en"><head><title>Footer AI Tools Directory</title></head><body>${padding}<footer><a href="/submit-tool">Submit Tool</a></footer></body></html>`,
    },
    "https://probedir.example.ai/": {
      body: `<html lang="en"><head><title>AI Tool Index</title></head><body><p>${"Discover the best AI SaaS products every day. ".repeat(5)}</p></body></html>`,
    },
    "https://probedir.example.ai/submit": {
      body: `<html lang="en"><head><title>Submit Your AI Tool</title></head><body><form><input name="url" /></form></body></html>`,
    },
    "https://alreadygood.example.org/": { error: new Error("temporary network blip") },
  });

  const footerRes = await prescreenSite(store, "footerdir.example.ai", { fetchImpl: fake });
  assert.equal(footerRes.site?.status, "unexplored");
  assert.equal(footerRes.site?.linkType, "目录站收录");
  assert.ok(footerRes.site?.tags.some((t) => t.name === "有提交入口"));
  assert.ok(footerRes.site?.tags.some((t) => t.name === "AI"));
  assert.ok(footerRes.site?.tags.some((t) => t.name === "英语"));

  const probeRes = await prescreenSite(store, "probedir.example.ai", { fetchImpl: fake });
  assert.equal(probeRes.site?.entryUrl, "https://probedir.example.ai/submit", "should upgrade entryUrl to verified clean /submit page");
  assert.equal(probeRes.site?.linkType, "目录站收录");
  assert.ok(probeRes.site?.tags.some((t) => t.name === "有提交入口"));

  // Already-workable site must NEVER be downgraded even if probe would fail
  const untouched = await prescreenSite(store, "alreadygood.example.org", { fetchImpl: fake });
  assert.equal(untouched.site?.status, "workable");
  assert.equal(untouched.result, null);
});

test("probeSite ignores noisy WordPress prefix redirects when probing /submit", async () => {
  const fake = mockFetch({
    "https://wpblog.example.com/": {
      body: `<html lang="en"><head><title>Tech &amp; SaaS Blog</title></head><body><p>${"Read SaaS tutorials and software guides here. ".repeat(5)}</p></body></html>`,
    },
    "https://wpblog.example.com/submit": {
      url: "https://wpblog.example.com/submit-photo-spheres-tutorial/",
      body: `<html><head><title>Tutorial</title></head><body><form><input name="q" /></form></body></html>`,
    },
    "https://wpblog.example.com/submit-tool": { status: 404, body: "Not Found" },
  });
  const res = await probeSite("https://wpblog.example.com/", { fetchImpl: fake });
  assert.equal(res.discoveredSubmitUrl, undefined);
  assert.equal(res.entryTag, "待探查入口");
});

test("prescreen keeps timed-out or transiently reset sites unexplored instead of marking site_broken", async () => {
  const { store } = setup();
  store.addSite("https://slow-overseas.example.jp/");
  store.addSite("https://tls-reset.example.com/");

  const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const resetErr = new Error("read ECONNRESET (UNEXPECTED_EOF_WHILE_READING)");
  const fake = mockFetch({
    "https://slow-overseas.example.jp/": { error: timeoutErr },
    "https://tls-reset.example.com/": { error: resetErr },
  });

  const slowRes = await prescreenSite(store, "slow-overseas.example.jp", { fetchImpl: fake, probeSubmit: false });
  assert.equal(slowRes.site?.status, "unexplored", "timeout must NOT permanently mark site blocked");
  assert.equal(slowRes.site?.blockCode, null);
  assert.ok(slowRes.site?.tags.some((t) => t.name === "待探查入口"));

  const resetRes = await prescreenSite(store, "tls-reset.example.com", { fetchImpl: fake, probeSubmit: false });
  assert.equal(resetRes.site?.status, "unexplored", "transient TLS/ECONNRESET must NOT permanently mark site blocked");
  assert.equal(resetRes.site?.blockCode, null);
});

test("store.restoreFalsePrescreenBlocks restores timeout false-blocks while preserving real blocks", () => {
  const { store } = setup();
  store.addSite("https://fp-timeout-4s.example.org/");
  store.addSite("https://fp-timeout-old.example.org/");
  store.addSite("https://fp-reset.example.org/");
  store.addSite("https://fp-hist-ssl.example.org/");
  store.addSite("https://real-dead.example.org/");
  store.addSite("https://real-paid.example.org/");

  store.updateSite("fp-timeout-4s.example.org", {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: "入库自动预筛：连接或读取超时 (>4s)",
  });
  store.updateSite("fp-timeout-old.example.org", {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: "入库自动预筛：连接或读取超时",
  });
  store.updateSite("fp-reset.example.org", {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: "入库自动预筛：无法连接或 SSL/TLS 握手失败：TypeError: fetch failed (ECONNRESET)",
  });
  store.updateSite("fp-hist-ssl.example.org", {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: "程序化连通性检测：SSL错误: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol",
  });
  store.updateSite("real-dead.example.org", {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: "入库自动预筛：HTTP 404",
  });
  store.updateSite("real-paid.example.org", {
    status: "unsupported",
    blockCode: "paid",
    blockReason: "纯付费卖链",
  });

  const r1 = store.restoreFalsePrescreenBlocks({ includeHistoricalSsl: false });
  assert.equal(r1.restoredPrescreenTimeouts, 3);
  assert.equal(r1.restoredHistoricalSsl, 0);
  assert.equal(r1.totalRestored, 3);
  assert.equal(store.getSite("fp-timeout-4s.example.org")?.status, "unexplored");
  assert.equal(store.getSite("fp-timeout-old.example.org")?.status, "unexplored");
  assert.equal(store.getSite("fp-reset.example.org")?.status, "unexplored");
  assert.equal(store.getSite("fp-hist-ssl.example.org")?.status, "blocked");
  assert.equal(store.getSite("real-dead.example.org")?.status, "blocked");
  assert.equal(store.getSite("real-paid.example.org")?.status, "unsupported");

  const r2 = store.restoreFalsePrescreenBlocks({ includeHistoricalSsl: true });
  assert.equal(r2.restoredPrescreenTimeouts, 0);
  assert.equal(r2.restoredHistoricalSsl, 1);
  assert.equal(store.getSite("fp-hist-ssl.example.org")?.status, "unexplored");
  assert.equal(store.getSite("real-dead.example.org")?.status, "blocked");
});

test("recheckBlockedSite only restores proven-HTTP-live sites and keeps timed-out/dead sites blocked", async () => {
  const { store } = setup();
  store.addSite("https://alive-dir.example.ai/");
  store.addSite("https://still-timeout.example.org/");
  store.addSite("https://still-404.example.org/");
  store.addSite("https://now-noindex.example.org/");

  for (const h of ["alive-dir.example.ai", "still-timeout.example.org", "still-404.example.org", "now-noindex.example.org"]) {
    store.updateSite(h, {
      status: "blocked",
      blockCode: "site_broken",
      blockReason: "程序化连通性检测：SSL错误: [SSL: UNEXPECTED_EOF_WHILE_READING]",
    });
  }

  assert.equal(store.listHistoricalConnectivityBlockedHosts().length, 4);

  const fake = mockFetch({
    "https://alive-dir.example.ai/": {
      body: `<html lang="en"><head><title>Alive AI Directory</title></head><body><p>${"Submit your AI product today. ".repeat(5)}</p><a href="/submit">Submit</a></body></html>`,
    },
    "https://still-timeout.example.org/": {
      error: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    },
    "https://still-404.example.org/": { status: 404, body: "Not Found" },
    "https://now-noindex.example.org/": {
      body: `<html><head><meta name="robots" content="noindex"><title>Private</title></head><body>${"Hello world ".repeat(15)}</body></html>`,
    },
  });

  const live = await recheckBlockedSite(store, "alive-dir.example.ai", { fetchImpl: fake, probeSubmit: false });
  assert.equal(live.outcome, "restored");
  assert.equal(live.site?.status, "unexplored");
  assert.equal(live.site?.blockCode, null);
  assert.equal(live.site?.title, "Alive AI Directory");
  assert.ok(live.site?.tags.some((t) => t.name === "有提交入口"));

  const timedOut = await recheckBlockedSite(store, "still-timeout.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(timedOut.outcome, "still_blocked");
  assert.equal(timedOut.site?.status, "blocked");
  assert.match(timedOut.site?.blockReason ?? "", /^代理复检仍不可用：/);

  const dead = await recheckBlockedSite(store, "still-404.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(dead.outcome, "still_blocked");
  assert.equal(dead.site?.status, "blocked");
  assert.match(dead.site?.blockReason ?? "", /HTTP 404/);

  const unsupported = await recheckBlockedSite(store, "now-noindex.example.org", { fetchImpl: fake, probeSubmit: false });
  assert.equal(unsupported.outcome, "unsupported");
  assert.equal(unsupported.site?.status, "unsupported");
  assert.equal(unsupported.site?.blockCode, "link_not_allowed");
});
