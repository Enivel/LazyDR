import assert from "node:assert/strict";
import test from "node:test";
import { assessDiscoverability } from "./discoverability.js";

const site = "https://directory.example.org";
const page = site + "/tools/one";
const link = '<a href="/tools/one#details">详情</a>';
type Route = string | (() => Response);

function fixture(routes: Record<string, Route> = {}) {
  const requests: string[] = [];
  const pages: Record<string, Route> = { "/": "<h1>首页</h1>", "/tools/one": "<h1>独立详情</h1>", ...routes };
  const fetchImpl: typeof fetch = async (input, init) => {
    const href = String(input);
    requests.push(href);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.credentials, "omit");
    const route = pages[href.slice(site.length)];
    if (!route) return new Response("未找到", { status: 404 });
    return typeof route === "function" ? route() : new Response(route);
  };
  return { fetchImpl, requests };
}

test("免登录命中页可复用，Sitemap 不含 URL 时首页内链也足以证明可发现", async () => {
  const mock = fixture({
    "/": link,
    "/sitemap.xml": "<urlset><url><loc>https://directory.example.org/tools/one-two</loc></url></urlset>",
  });
  const state = await assessDiscoverability(page + "#features", {
    fetchImpl: mock.fetchImpl,
    page: { html: '<link href="/tools/one" rel="canonical"><meta name="robots" content="index, follow">' },
  });
  assert.equal(state.status, "discoverable");
  assert.equal(state.robots, "allowed");
  assert.equal(state.noindex, false);
  assert.equal(state.canonical, page);
  assert.equal(state.sitemap, "not_found");
  assert.equal(state.internal, "found");
  assert.equal(state.entryUrl, site + "/");
  assert.ok(!mock.requests.includes(page));
});

test("从页面分类链接反查实际指向详情的链接，不能把详情页自身的链接当成入口", async () => {
  const mock = fixture({
    "/tools/one": '<a href="/category/tools">工具</a>' + link,
    "/category/tools": '<a href="../tools/one">工具详情</a>',
    "/": '<a href="/newest">最新</a>',
  });
  const state = await assessDiscoverability(page, mock);
  assert.equal(state.status, "discoverable");
  assert.equal(state.entryUrl, site + "/category/tools");
  assert.equal(state.sitemap, "not_found");
});

test("首页本身可公开发现但不虚构入链，公开作者归档优先于弱链接", async () => {
  const root = await assessDiscoverability(site + "/", fixture());
  assert.equal(root.status, "discoverable");
  assert.equal(root.internal, "unknown");
  assert.equal(root.entryUrl, undefined);
  const result = await assessDiscoverability(page, fixture({
    "/": '<a href="/tools/one" rel="nofollow">详情</a><a href="/people/one" rel="author">作者</a>',
    "/people/one": link,
  }));
  assert.equal(result.status, "discoverable");
  assert.equal(result.entryUrl, site + "/people/one");
});

test("可从 robots.txt 声明的 Sitemap Index 的分片发现条目，查询参数需准确对应", async () => {
  const mock = fixture({
    "/robots.txt": "User-agent: *\nDisallow: /api/\nSitemap: " + site + "/map.xml",
    "/map.xml": "<sitemapindex><sitemap><loc>" + site + "/map-1.xml</loc></sitemap></sitemapindex>",
    "/map-1.xml": "<urlset><url><loc><![CDATA[" + page + "?q=a&amp;b=c]]></loc></url></urlset>",
  });
  const hit = await assessDiscoverability(page + "?q=a&b=c", { ...mock, page: { html: "<h1>详情</h1>" } });
  assert.equal(hit.status, "discoverable");
  assert.equal(hit.sitemap, "found");
  assert.equal(hit.sitemapUrl, site + "/map-1.xml");
  assert.equal(hit.internal, "not_found");
  const miss = await assessDiscoverability(page, mock);
  assert.equal(miss.sitemap, "not_found");
  assert.equal(miss.status, "suspected_orphan");
});

test("只发现临时动态流、深分页或 nofollow 时是弱入口，有 Sitemap 命中时以强证据为准", async () => {
  for (const path of ["/newest", "/category/tools?page=19", "/page/8", "/page/10", "/page/100", "/activity"]) {
    const mock = fixture({ "/": '<a href="' + path + '">列表</a>', [path]: link });
    const state = await assessDiscoverability(page, mock);
    assert.equal(state.status, "weak", path);
    assert.equal(state.internal, "found");
    assert.equal(state.entryUrl, site + path);
  }
  const nofollow = '<a rel="nofollow" href="/tools/one">详情</a>';
  assert.equal((await assessDiscoverability(page, fixture({ "/": nofollow }))).status, "weak");
  const both = fixture({ "/": nofollow, "/sitemap.xml": "<urlset><url><loc>" + page + "</loc></url></urlset>" });
  assert.equal((await assessDiscoverability(page, both)).status, "discoverable");
});

test("robots 按 Googlebot 专属分组及最长规则判定，禁止抓取时不再请求目标", async () => {
  const denied = fixture({ "/robots.txt": "User-Agent: *\nAllow: /\nUser-agent: Googlebot\nDisallow: /tools/*e$" });
  const blocked = await assessDiscoverability(page, denied);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.robots, "disallowed");
  assert.equal(blocked.noindex, null);
  assert.deepEqual(denied.requests, [site + "/robots.txt"]);
  const allowed = fixture({
    "/robots.txt": "User-Agent: *\nDisallow: /\nUser-agent: googlebot\nDisallow: /tools/\nAllow: /tools/one$ # 例外",
    "/": link,
  });
  assert.equal((await assessDiscoverability(page, allowed)).status, "discoverable");
});

test("正确识别与 Google 相关的 noindex 和 none，忽略其他爬虫和模板", async () => {
  for (const sample of [
    { html: '<meta content="noindex,follow" name="Googlebot">' },
    { html: '<META NAME=robots CONTENT=none>' },
    { html: "<html/>", xRobotsTag: "googlebot: noindex, follow" },
    { html: "<html/>", xRobotsTag: "none" },
  ]) {
    const state = await assessDiscoverability(page, { ...fixture({ "/": link }), page: sample });
    assert.equal(state.status, "blocked");
    assert.equal(state.noindex, true);
  }
  const mock = fixture({
    "/": link,
    "/tools/one": () => new Response('<!-- <meta name="robots" content="noindex"> --><meta name="bingbot" content="none">',
      { headers: { "X-Robots-Tag": "bingbot: noindex, googlebot: index, max-image-preview: none" } }),
  });
  assert.equal((await assessDiscoverability(page, mock)).status, "discoverable");
  const header = fixture({ "/tools/one": () => new Response("<html/>", { headers: { "X-Robots-Tag": "noindex" } }) });
  assert.equal((await assessDiscoverability(page, header)).status, "blocked");
});

test("规范页另有所指时保留依据且不探测其他域名", async () => {
  const mock = fixture({ "/tools/one": '<link rel="canonical" href="https://external.example.org/post">' });
  const state = await assessDiscoverability(page, mock);
  assert.equal(state.status, "unknown");
  assert.equal(state.canonical, "https://external.example.org/post");
  assert.ok(mock.requests.every((href) => href.startsWith(site + "/")));
});

test("抽查未命中只标记疑似孤岛，脚本、注释和伪链接都不算内链", async () => {
  const mock = fixture({ "/": '<script>' + link + '</script><!--' + link + '--><a href="/tools/one-more">其他</a>' });
  const state = await assessDiscoverability(page, mock);
  assert.equal(state.status, "suspected_orphan");
  assert.equal(state.internal, "not_found");
  assert.equal(state.sitemap, "not_found");
  assert.match(state.reason, /抽查/);
});

test("网络失败、受限、Sitemap 被截断或采样不完整均不得误判孤岛", async () => {
  for (const [path, response] of [
    ["/robots.txt", () => new Response(null, { status: 429 })],
    ["/", () => { throw new Error("offline"); }],
    ["/", "<html><title>Just a moment...</title></html>"],
    ["/tools/one", () => new Response("拒绝访问", { status: 403 })],
    ["/sitemap.xml", "<urlset><url><loc>https://elsewhere.example.org/"],
    ["/sitemap.xml", "<sitemapindex><loc>/1</loc><loc>/2</loc><loc>/3</loc></sitemapindex>"],
    ["/sitemap.xml", "<html>Verify you are human</html>"],
  ] as const) {
    const state = await assessDiscoverability(page, fixture({ [path]: response }));
    assert.equal(state.status, "unknown", path);
  }
  const timedOut = await assessDiscoverability(page, { fetchImpl: () => new Promise(() => {}), timeoutMs: 10 });
  assert.equal(timedOut.status, "unknown");
  assert.match(timedOut.reason, /超时/);
});

test("一方超时仍保留另一方已取得的明确证据，不把超时当作未命中", async () => {
  for (const slow of ["/", "/sitemap.xml"]) {
    const mock = fixture({ "/": link, "/sitemap.xml": "<urlset><url><loc>" + page + "</loc></url></urlset>" });
    const state = await assessDiscoverability(page, {
      timeoutMs: 20,
      fetchImpl: (url, init) => String(url) === site + slow ? new Promise(() => {}) : mock.fetchImpl(url, init),
    });
    assert.equal(state.status, "discoverable");
    assert.equal(slow === "/" ? state.sitemap : state.internal, "found");
    assert.equal(slow === "/" ? state.internal : state.sitemap, "unknown");
  }
});

test("拒绝私网和非 HTTP 目标，站内发现与跳转不能跨源访问，采样有上限", async () => {
  const mock = fixture();
  for (const url of ["http://127.0.0.1", "http://[::ffff:127.0.0.1]", "http://10.0.0.1", "http://localhost",
    "http://169.254.169.254/", "http://private.local/", "http://198.18.0.1/", "http://[2001:2::1]/",
    "https://a:b@directory.example.org/", "ftp://directory.example.org/file"]) {
    assert.equal((await assessDiscoverability(url, mock)).status, "unknown");
  }
  assert.deepEqual(mock.requests, []);
  const many = fixture({
    "/robots.txt": "Sitemap: https://outside.example.org/map.xml\nSitemap: " + site + "/map",
    "/map": () => new Response(null, { status: 302, headers: { Location: "http://localhost/private" } }),
    "/": Array.from({ length: 30 }, (_, n) => '<a href="/category/' + n + '">列表</a>').join(""),
    "/tools/one": '<a href="https://outside.example.org/category/1">列表</a><a href="/category/logout">退出</a>',
  });
  assert.equal((await assessDiscoverability(page, many)).status, "unknown");
  assert.ok(many.requests.every((href) => href.startsWith(site + "/") && !href.endsWith("logout")));
  assert.equal(many.requests.filter((href) => href.includes("/category/")).length, 3);
  assert.ok(many.requests.length <= 9);
});
