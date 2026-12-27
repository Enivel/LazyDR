import assert from "node:assert/strict";
import test from "node:test";
import { cloudSync, CloudSyncClient, type CloudEnrichedSitePayload } from "./cloud-sync.js";
import { dataForSeo } from "./dataforseo.js";
import { applyPrescreenToSite, prescreenQueue, type PrescreenResult } from "./prescreen.js";
import { setup } from "./test-helpers.js";
import {
  enrichAndPublishMinedSites,
  extractCleanSeedsFromMarkdown,
  isBlockedReferrer,
  isBlockedSeedDomain,
  parseProjectCompetitors,
  SiteBacklinkMiner,
  type BacklinkRow,
  type BulkMetricsFetcher,
  type DevtoSeedFetcher,
  type ProjectCompetitorFetcher,
  type ProjectSerpCompetitorFetcher,
  type SeedBacklinksFetcher,
  type ShowHnSeedFetcher,
} from "./site-miner.js";

const mockOkMetrics: BulkMetricsFetcher = async (hosts) => ({
  domains: hosts.map((domain) => ({ domain, authorityScore: 20, backlinksCount: 150 })),
});

const mockEmptyShowHn: ShowHnSeedFetcher = async () => ({ seeds: [], fetchedItemIds: [] });

test("extractCleanSeedsFromMarkdown keeps independent tools and filters giants, docs, and images", () => {
  const md = `
    Check out [Fastino AI](https://fastino.ai/pricing) and [MindStudio](https://www.mindstudio.ai/)!
    Skip [GitHub](https://github.com/foo/bar), [Docs](https://docs.lmstudio.ai/start),
    [Twitter](https://x.com/test), [Img](https://cdn.example.com/a.png),
    [Vercel](https://demo.vercel.app/), and bare link https://opencode.ai/docs.
  `;
  const seeds = extractCleanSeedsFromMarkdown(md);
  const domains = seeds.map((s) => s.domain).sort();
  assert.deepEqual(domains, ["fastino.ai", "mindstudio.ai", "opencode.ai"]);
});

test("SiteBacklinkMiner runs 3-step pipeline and promotes only intersection referrers meeting minSeedCount and minAS", async (t) => {
  // 单机模式会排入后台验活队列，这里只验证入队，禁止对测试域名发起真实探测。
  const queue = t.mock.method(prescreenQueue, "enqueue", (_store: unknown, hosts: string[]) => hosts.length);
  const { store } = setup();
  const devtoFetcher: DevtoSeedFetcher = async () => ({
    fetchedArticleIds: [101, 102],
    seeds: [
      { domain: "tool-a.ai", url: "https://tool-a.ai/", sourceArticleUrl: "https://dev.to/a", anchorText: "Tool A" },
      { domain: "tool-b.ai", url: "https://tool-b.ai/", sourceArticleUrl: "https://dev.to/b", anchorText: "Tool B" },
      { domain: "tool-c.ai", url: "https://tool-c.ai/", sourceArticleUrl: "https://dev.to/c", anchorText: "Tool C" },
    ],
  });

  const backlinksFetcher: SeedBacklinksFetcher = async (seed) => {
    const sharedHigh: BacklinkRow = {
      referrerHost: "shared-dir.io",
      sourceUrl: `https://shared-dir.io/tool/${seed}`,
      sourceTitle: "Shared AI Directory",
      targetUrl: `https://${seed}/`,
      anchorText: seed,
      authorityScore: 42,
      linkRel: "dofollow",
      lang: "en",
    };
    const sharedLowAs: BacklinkRow = {
      referrerHost: "tiny-dir.io",
      sourceUrl: `https://tiny-dir.io/${seed}`,
      sourceTitle: "Tiny Dir",
      targetUrl: `https://${seed}/`,
      anchorText: seed,
      authorityScore: 4,
      linkRel: "dofollow",
      lang: "en",
    };
    const uniqueOne: BacklinkRow = {
      referrerHost: `only-${seed.replace(".", "-")}.org`,
      sourceUrl: `https://only-${seed.replace(".", "-")}.org/`,
      sourceTitle: "Single Ref",
      targetUrl: `https://${seed}/`,
      anchorText: seed,
      authorityScore: 55,
      linkRel: "dofollow",
      lang: "en",
    };
    return [sharedHigh, sharedLowAs, uniqueOne];
  };

  const miner = new SiteBacklinkMiner(backlinksFetcher, devtoFetcher, async () => {}, () => 0, () => Date.now(), async (items) => items, mockOkMetrics, mockEmptyShowHn);
  miner.start(store, { dailySeedLimit: 3, minSeedCount: 3, minAuthorityScore: 10, intervalSec: 15 });
  await miner.idle();

  const st = miner.status(store);
  assert.equal(st.daily.seedsMined, 3);
  assert.equal(st.daily.sitesPromoted, 1);
  assert.equal(st.stats.promotedTotal, 1);

  assert.deepEqual(queue.mock.calls.map((c) => c.arguments[1]), [["shared-dir.io"]]);
  const promotedSite = store.getSite("shared-dir.io");
  assert.ok(promotedSite);
  assert.equal(promotedSite.attributes.authorityScore, 42);
  assert.equal(promotedSite.attributes.linkRel, "dofollow");
  assert.ok(promotedSite.tags.some((t) => t.name === "竞品反链挖掘"));

  // Below minAuthorityScore (4 < 10) must not be promoted
  assert.equal(store.getSite("tiny-dir.io"), null);
  // Only referenced by 1 seed (< 3) must not be promoted
  assert.equal(store.getSite("only-tool-a-ai.org"), null);
});

test("SiteBacklinkMiner stop() aborts in-flight backlinksFetcher immediately and allows restart", async () => {
  const { store } = setup();
  store.upsertMineSeeds([{ domain: "small-tool.ai", url: "https://small-tool.ai/", source: "manual" }]);

  let capturedSignal: AbortSignal | undefined;
  let fetchStartedResolve!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    fetchStartedResolve = resolve;
  });

  let callCount = 0;
  const backlinksFetcher: SeedBacklinksFetcher = async (_seed, _pageSize, signal) => {
    callCount += 1;
    if (callCount === 1) {
      capturedSignal = signal;
      fetchStartedResolve();
      return await new Promise<BacklinkRow[]>((_, reject) => {
        if (signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    }
    return [];
  };

  const miner = new SiteBacklinkMiner(backlinksFetcher, async () => ({ seeds: [], fetchedArticleIds: [] }), async () => {}, () => 0, () => Date.now(), async (items) => items, mockOkMetrics, mockEmptyShowHn);
  miner.start(store, { dailySeedLimit: 1, minSeedCount: 2, minAuthorityScore: 0, intervalSec: 15 });

  await fetchStarted;
  assert.equal(capturedSignal?.aborted, false);

  miner.stop(store);
  assert.equal(capturedSignal?.aborted, true);

  await miner.idle();
  const afterStop = miner.status(store);
  assert.equal(afterStop.running, false);
  assert.equal(afterStop.stage, "idle");
  assert.equal(afterStop.lastError, null);
  assert.equal(afterStop.pausedKind, null);
  assert.equal(afterStop.stats.pendingSeeds, 1);

  // Can restart immediately after stopping
  miner.start(store, { dailySeedLimit: 1, minSeedCount: 2, minAuthorityScore: 0, intervalSec: 15 });
  await miner.idle();
  const afterRestart = miner.status(store);
  assert.equal(afterRestart.running, false);
  assert.equal(afterRestart.daily.seedsMined, 1);
  assert.equal(callCount, 2);
});

test("isBlockedSeedDomain filters gov/edu/giants/unicorns and org seeds from devto", () => {
  assert.equal(isBlockedSeedDomain("nasa.gov", "devto"), true);
  assert.equal(isBlockedSeedDomain("stanford.edu", "devto"), true);
  assert.equal(isBlockedSeedDomain("aws.com", "devto"), true);
  assert.equal(isBlockedSeedDomain("chrome.com", "devto"), true);
  assert.equal(isBlockedSeedDomain("perplexity.ai", "manual"), true);
  assert.equal(isBlockedSeedDomain("beneficialaifoundation.org", "devto"), true);
  assert.equal(isBlockedSeedDomain("my-indie-tool.ai", "devto"), false);
});

test("isBlockedReferrer filters news media, VCs, big tech blogs, and legal/privacy pages", () => {
  assert.equal(isBlockedReferrer("theguardian.com", "https://www.theguardian.com/tech"), true);
  assert.equal(isBlockedReferrer("a16z.com", "https://a16z.com/ai-canon"), true);
  assert.equal(isBlockedReferrer("blog.google", "https://blog.google/technology/ai"), true);
  assert.equal(isBlockedReferrer("example-tool.com", "https://example-tool.com/privacy-policy.html"), true);
  assert.equal(isBlockedReferrer("ai-directory.io", "https://ai-directory.io/submit"), false);
});

test("SiteBacklinkMiner screens out giant seeds by AS range and blocks media promotion", async (t) => {
  // 单机模式会排入后台验活队列，这里只验证入队，禁止对测试域名发起真实探测。
  const queue = t.mock.method(prescreenQueue, "enqueue", (_store: unknown, hosts: string[]) => hosts.length);
  const { store } = setup();
  store.upsertMineSeeds([
    { domain: "giant-saas.ai", url: "https://giant-saas.ai/", source: "manual" },
    { domain: "tiny-zero.ai", url: "https://tiny-zero.ai/", source: "manual" },
    { domain: "indie-one.ai", url: "https://indie-one.ai/", source: "manual" },
    { domain: "indie-two.ai", url: "https://indie-two.ai/", source: "manual" },
  ]);

  // Seed legacy media referrer into lb_mine_referrers to ensure promoteMineCandidates filters it too
  store.recordMineReferrers("legacy-seed.ai", [
    { referrerHost: "theguardian.com", sourceUrl: "https://www.theguardian.com/ai", authorityScore: 95 },
  ]);

  const minedSeeds: string[] = [];
  const bulkMetricsFetcher: BulkMetricsFetcher = async (hosts) => ({
    domains: hosts.map((domain) => {
      if (domain === "giant-saas.ai") return { domain, authorityScore: 78, backlinksCount: 50000 };
      if (domain === "tiny-zero.ai") return { domain, authorityScore: 2, backlinksCount: 3 };
      return { domain, authorityScore: 18, backlinksCount: 180 };
    }),
  });

  const backlinksFetcher: SeedBacklinksFetcher = async (seed) => {
    minedSeeds.push(seed);
    return [
      {
        referrerHost: "good-dir.io",
        sourceUrl: `https://good-dir.io/tool/${seed}`,
        sourceTitle: "Good AI Directory",
        targetUrl: `https://${seed}/`,
        anchorText: seed,
        authorityScore: 28,
        linkRel: "dofollow",
        lang: "en",
      },
      {
        referrerHost: "theguardian.com",
        sourceUrl: "https://www.theguardian.com/ai",
        sourceTitle: "Guardian",
        targetUrl: `https://${seed}/`,
        anchorText: seed,
        authorityScore: 95,
        linkRel: "nofollow",
        lang: "en",
      },
    ];
  };

  const miner = new SiteBacklinkMiner(
    backlinksFetcher,
    async () => ({ seeds: [], fetchedArticleIds: [] }),
    async () => {},
    () => 0,
    () => Date.now(),
    async (items) => items,
    bulkMetricsFetcher,
    mockEmptyShowHn,
  );
  miner.start(store, { dailySeedLimit: 5, minSeedCount: 2, minAuthorityScore: 10, seedMinAs: 5, seedMaxAs: 45, intervalSec: 15 });
  await miner.idle();

  assert.deepEqual(minedSeeds.sort(), ["indie-one.ai", "indie-two.ai"]);
  assert.deepEqual(queue.mock.calls.map((c) => c.arguments[1]), [["good-dir.io"]]);
  assert.ok(store.getSite("good-dir.io"));
  assert.equal(store.getSite("theguardian.com"), null);
});

test("SiteBacklinkMiner collectSeeds merges dev.to + Show HN and runs independently of daily mining quota", async () => {
  const { store } = setup();
  let fakeNow = Date.parse("2026-12-04T02:00:00.000Z"); // 10:00 Asia/Shanghai

  const devtoFetcher: DevtoSeedFetcher = async () => ({
    fetchedArticleIds: [201],
    seeds: [
      { domain: "devto-app.ai", url: "https://devto-app.ai/", sourceArticleUrl: "https://dev.to/a", anchorText: "Devto App" },
      { domain: "shared-app.io", url: "https://shared-app.io/", sourceArticleUrl: "https://dev.to/b", anchorText: "Shared" },
    ],
  });
  const showHnFetcher: ShowHnSeedFetcher = async () => ({
    fetchedItemIds: ["9001", "9002"],
    seeds: [
      { domain: "hn-launch.dev", url: "https://hn-launch.dev/", sourceArticleUrl: "https://news.ycombinator.com/item?id=9001", anchorText: "HN Launch" },
      { domain: "shared-app.io", url: "https://shared-app.io/", sourceArticleUrl: "https://news.ycombinator.com/item?id=9002", anchorText: "Shared" },
    ],
  });

  const miner = new SiteBacklinkMiner(
    async () => [],
    devtoFetcher,
    async () => {},
    () => 0,
    () => fakeNow,
    async (items) => items,
    mockOkMetrics,
    showHnFetcher,
  );

  // Simulate daily mining quota already exhausted (10 / 10)
  store.setMeta(
    "site_miner_daily",
    JSON.stringify({ date: "2026-12-04", seedsMined: 10, seedsDiscovered: 0, referrersRecorded: 100, sitesPromoted: 2 }),
  );
  miner.saveConfig(store, { dailySeedLimit: 10 });

  assert.equal(miner.shouldAutoCollectSeeds(store), true);
  const res = await miner.collectSeeds(store, { source: "auto" });

  assert.equal(res.devtoAdded, 2);
  assert.equal(res.showhnAdded, 1); // shared-app.io deduplicated
  assert.equal(res.added, 3);
  assert.equal(res.total, 3);

  const st = miner.status(store);
  assert.equal(st.collectingSeeds, false);
  assert.equal(st.lastSeedCollectAt, new Date(fakeNow).toISOString());
  assert.equal(st.daily.seedsDiscovered, 3);
  assert.equal(st.daily.seedsMined, 10);
  assert.equal(miner.shouldAutoCollectSeeds(store), false);

  // Advance across Shanghai midnight -> shouldAutoCollectSeeds becomes true again
  fakeNow = Date.parse("2026-12-04T16:05:00.000Z"); // 2026-12-05 00:05 Asia/Shanghai
  assert.equal(miner.shouldAutoCollectSeeds(store), true);
});

test("pendingMineSeeds prioritizes AS 10-35 fresh seeds and skips zero-yield stale mined seeds", () => {
  const { store } = setup();
  store.upsertMineSeeds([
    { domain: "fresh-high.ai", url: "https://fresh-high.ai/", source: "devto" },
    { domain: "fresh-sweetspot.ai", url: "https://fresh-sweetspot.ai/", source: "devto" },
    { domain: "stale-productive.ai", url: "https://stale-productive.ai/", source: "devto" },
    { domain: "stale-zero.ai", url: "https://stale-zero.ai/", source: "devto" },
  ]);
  store.updateMineSeedMetrics([
    { domain: "fresh-high.ai", authorityScore: 42 },
    { domain: "fresh-sweetspot.ai", authorityScore: 22 },
  ]);
  // 模拟两个 40 天前查过的老种子：一个有高权反链产出，一个零产出
  store.markMineSeed("stale-productive.ai", "mined", 12);
  store.markMineSeed("stale-zero.ai", "mined", 0);
  store.recordMineReferrers("stale-productive.ai", [
    { referrerHost: "good-dir.example.com", sourceUrl: "https://good-dir.example.com/submit", authorityScore: 25, linkRel: "dofollow" },
  ]);
  const oldTs = new Date(Date.now() - 40 * 86_400_000).toISOString();
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE lb_mine_seeds SET last_mined_at = ? WHERE domain IN ('stale-productive.ai','stale-zero.ai')",
    [oldTs],
  );

  const picked = store.pendingMineSeeds(10, 30).map((s) => s.domain);
  assert.equal(picked[0], "fresh-sweetspot.ai", "AS 10-35 fresh seed must come first");
  assert.equal(picked[1], "fresh-high.ai", "other fresh seed follows sweet-spot seed");
  assert.ok(picked.includes("stale-productive.ai"), "productive stale seed should be eligible for incremental re-mining");
  assert.equal(picked.includes("stale-zero.ai"), false, "zero-yield stale seed must be skipped");
});

test("pickSiteHostsForBatch prioritizes high-value dofollow (AS>=15) and high-AS nofollow (AS>=30) over low-AS sites", () => {
  const { store } = setup();
  store.addSite("https://dofollow-mid.example.com/");
  store.addSite("https://nofollow-high.example.com/");
  store.addSite("https://low-as.example.com/");
  store.updateSite("dofollow-mid.example.com", { linkType: "目录站收录", status: "unexplored" });
  store.updateSite("nofollow-high.example.com", { linkType: "目录站收录", status: "unexplored" });
  store.updateSite("low-as.example.com", { linkType: "目录站收录", status: "unexplored" });
  const rawDb = (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db;
  rawDb.run("UPDATE lb_sites SET attributes_json = ? WHERE source_host = ?", [JSON.stringify({ authorityScore: 20, linkRel: "dofollow" }), "dofollow-mid.example.com"]);
  rawDb.run("UPDATE lb_sites SET attributes_json = ? WHERE source_host = ?", [JSON.stringify({ authorityScore: 38, linkRel: "nofollow" }), "nofollow-high.example.com"]);
  rawDb.run("UPDATE lb_sites SET attributes_json = ? WHERE source_host = ?", [JSON.stringify({ authorityScore: 4, linkRel: "nofollow" }), "low-as.example.com"]);

  const picked = store.pickSiteHostsForBatch({ linkTypes: ["目录站收录"], statuses: ["unexplored"] }, 10, { random: () => 0 });
  assert.equal(picked[0], "dofollow-mid.example.com", "dofollow AS>=15 should rank first");
  assert.equal(picked[1], "nofollow-high.example.com", "nofollow AS>=30 should rank second");
  assert.equal(picked[picked.length - 1], "low-as.example.com", "low AS<10 site should rank last");
});

test("project-driven competitor discovery syncs manual competitors, expands backlink & SERP peers, and keeps project domains private", async () => {
  const { store } = setup();
  // 项目 1：有外链同行的垂直站 + 手填竞品
  store.saveProject(null, {
    name: "MyPDF",
    landingPageUrl: "https://mypdf-app.example/",
    assets: { competitors: ["https://handpicked-pdf.example/pricing", "mypdf-app.example"] },
  });
  // 项目 2：全新无外链站，但配置了关键词 -> 回退走 SERP 竞品
  store.saveProject(null, {
    name: "FreshPet",
    landingPageUrl: "https://freshpet-app.example/",
    assets: { keywords: ["cat nutrition calculator", "raw cat food guide"] },
  });

  const submittedToCloud: Array<{ domain: string; source: string; authorityScore?: number | null }> = [];
  const fakeCloud = Object.create(CloudSyncClient.prototype) as CloudSyncClient;
  Object.defineProperty(fakeCloud, "configured", { get: () => true });
  fakeCloud.getNodeId = () => "node_test_privacy";
  fakeCloud.fetchMinerStats = async () => null;
  fakeCloud.getCachedMinerStats = () => null;
  fakeCloud.submitMineSeeds = async (_s, seeds) => {
    submittedToCloud.push(...seeds);
    return { added: seeds.length, total: seeds.length, existing: [] };
  };

  const backlinkCompFetcher: ProjectCompetitorFetcher = async (target) => {
    if (target === "mypdf-app.example") {
      return [
        { domain: "peer-pdf-one.example", authorityScore: 24, intersections: 8 },
        { domain: "peer-pdf-two.example", authorityScore: 19, intersections: 5 },
        { domain: "mypdf-app.example", authorityScore: 15, intersections: 100 }, // 自身必须被排除
      ];
    }
    return [];
  };
  const serpCompFetcher: ProjectSerpCompetitorFetcher = async (keywords) => {
    assert.ok(keywords.includes("cat nutrition calculator"));
    return [
      { domain: "pet-peer-serp.example", avgPosition: 4, keywordsCount: 2, etv: 1200 },
      { domain: "freshpet-app.example", avgPosition: 2, keywordsCount: 2, etv: 800 }, // 自身必须被排除
    ];
  };

  const miner = new SiteBacklinkMiner(
    async () => [],
    async () => ({ seeds: [], fetchedArticleIds: [] }),
    async () => {},
    () => 0,
    () => Date.now(),
    async (items) => items,
    mockOkMetrics,
    mockEmptyShowHn,
    dataForSeo,
    fakeCloud,
    backlinkCompFetcher,
    serpCompFetcher,
    async (items) => items,
  );

  const res = await miner.collectProjectCompetitorSeeds(store, { source: "manual" });
  assert.equal(res.manualAdded, 1);
  assert.equal(res.discoveredAdded, 3);
  assert.equal(res.checkedProjects, 4); // setup() 预置 2 个项目 + 本测试新建 2 个项目

  // 项目自身域名绝不入种子池、也绝不上报云端
  const pending = store.pendingMineSeeds(20, 60).map((s) => s.domain);
  assert.ok(pending.includes("handpicked-pdf.example"));
  assert.ok(pending.includes("peer-pdf-one.example"));
  assert.ok(pending.includes("peer-pdf-two.example"));
  assert.ok(pending.includes("pet-peer-serp.example"));
  assert.equal(pending.includes("mypdf-app.example"), false);
  assert.equal(pending.includes("freshpet-app.example"), false);

  const cloudDomains = submittedToCloud.map((s) => s.domain);
  assert.equal(cloudDomains.includes("mypdf-app.example"), false);
  assert.equal(cloudDomains.includes("freshpet-app.example"), false);
  assert.ok(submittedToCloud.some((s) => s.domain === "peer-pdf-one.example" && s.authorityScore === 24));
  assert.equal(parseProjectCompetitors(["https://www.a.io/x", "b.io, c.io"]).length, 3);
});

test("cloud miner coordination skips already-claimed seeds and applies cross-user promoted sites", async () => {
  const { store } = setup();
  store.upsertMineSeeds([
    { domain: "already-taken.example", url: "https://already-taken.example/", source: "project_competitor", authorityScore: 22 },
    { domain: "mine-this-one.example", url: "https://mine-this-one.example/", source: "project_competitor", authorityScore: 25 },
  ]);

  let claimedOnce = false;
  let reportedSeed: string | null = null;
  let reportedDeferred = false;
  const enrichedHosts: string[] = [];
  const fakeCloud = Object.create(CloudSyncClient.prototype) as CloudSyncClient;
  Object.defineProperty(fakeCloud, "configured", { get: () => true });
  fakeCloud.getNodeId = () => "node_test_coord";
  fakeCloud.fetchMinerStats = async () => null;
  fakeCloud.getCachedMinerStats = () => null;
  fakeCloud.submitMineSeeds = async (_s, seeds) => ({ added: 0, total: seeds.length, existing: [] });
  fakeCloud.reportSeedScreenings = async () => true;
  fakeCloud.releaseMineSeeds = async () => true;
  fakeCloud.claimMineSeeds = async () => {
    if (claimedOnce) return { claimed: [], skippedHandled: [] };
    claimedOnce = true;
    return {
      skippedHandled: [
        { domain: "already-taken.example", status: "mined", authorityScore: 22, lastMinedAt: new Date().toISOString(), reason: "recently_mined" },
      ],
      claimed: [
        { domain: "mine-this-one.example", url: "https://mine-this-one.example/", source: "project_competitor", niche: null, authorityScore: 25, leaseExpiresAt: new Date(Date.now() + 1800_000).toISOString() },
      ],
    };
  };
  fakeCloud.reportMineResult = async (_s, input) => {
    reportedSeed = input.seedDomain;
    reportedDeferred = Boolean(input.deferPromotion);
    return {
      recorded: input.referrers.length,
      skippedExisting: 0,
      promoted: [],
      readyToEnrich: [
        {
          host: "cross-user-dir.example",
          entryUrl: "https://cross-user-dir.example/submit",
          title: "Cross User Niche Dir",
          seedCount: 2,
          contributorCount: 2,
          authorityScore: 37,
          linkRel: "dofollow",
        },
      ],
    };
  };

  const minedDomains: string[] = [];
  const backlinksFetcher: SeedBacklinksFetcher = async (seed) => {
    minedDomains.push(seed);
    return [
      {
        referrerHost: "cross-user-dir.example",
        sourceUrl: "https://cross-user-dir.example/submit",
        sourceTitle: "Cross User Niche Dir",
        targetUrl: `https://${seed}/`,
        anchorText: seed,
        authorityScore: 37,
        linkRel: "dofollow",
        lang: "en",
      },
    ];
  };

  const miner = new SiteBacklinkMiner(
    backlinksFetcher,
    async () => ({ seeds: [], fetchedArticleIds: [] }),
    async () => {},
    () => 0,
    () => Date.now(),
    async (items) => items,
    mockOkMetrics,
    mockEmptyShowHn,
    dataForSeo,
    fakeCloud,
    undefined,
    undefined,
    undefined,
    async (_store, hosts) => {
      enrichedHosts.push(...hosts);
      return { processed: hosts.length, live: hosts.length, dead: 0, unsupported: 0, aiTagged: hosts.length, published: hosts.length };
    },
  );

  miner.start(store, {
    dailySeedLimit: 2,
    minSeedCount: 2,
    minAuthorityScore: 10,
    intervalSec: 15,
    enablePublicSeeds: false,
    enableProjectCompetitors: false,
    enableCloudCoordination: true,
  });
  await miner.idle();

  // already-taken.example 由云端防撞车跳过，未花钱反查；只反查了 mine-this-one.example
  assert.deepEqual(minedDomains, ["mine-this-one.example"]);
  assert.equal(reportedSeed, "mine-this-one.example");
  assert.equal(reportedDeferred, true, "云端协同上报应启用 deferPromotion，由挖掘方加工后再上传成品");
  assert.deepEqual(enrichedHosts, ["cross-user-dir.example"]);
  assert.equal(miner.status(store).daily.skippedByCloud, 1);

  // 本地仅 1 条种子命中不够 2 家门槛，但云端跨用户交集返回待加工清单并立即在本地建档交给挖掘方加工
  const site = store.getSite("cross-user-dir.example");
  assert.ok(site);
  assert.equal(site.attributes.authorityScore, 37);
  assert.equal(site.attributes.linkRel, "dofollow");
  assert.ok(site.tags.some((t) => t.name === "竞品反链挖掘"));
});

test("enrichAndPublishMinedSites runs local prescreen + AI batch tagging before scheduled upload to LazyDR", async (t) => {
  const { store, db } = setup();
  t.after(() => db.close());
  store.setMeta("cloud_sync_enabled", "1");
  cloudSync.bind(store);
  store.applyCloudPromotedSites([
    { host: "live-ai-dir.example.org", entryUrl: "https://live-ai-dir.example.org/", title: null, seedCount: 2, authorityScore: 38, linkRel: "dofollow" },
    { host: "dead-parked.example.org", entryUrl: "https://dead-parked.example.org/", title: null, seedCount: 2, authorityScore: 18, linkRel: "nofollow" },
  ]);

  const publishedBatches: CloudEnrichedSitePayload[][] = [];
  let barePushCalls = 0;
  const fakeCloud = cloudSync;
  t.mock.getter(fakeCloud, "configured", () => true);
  t.mock.method(fakeCloud, "pushSite", () => { barePushCalls++; });
  t.mock.method(fakeCloud, "pushSiteTag", () => { barePushCalls++; });
  t.mock.method(fakeCloud, "publishEnrichedSites", async (sites: CloudEnrichedSitePayload[]) => {
    publishedBatches.push(sites);
    return { ok: true, published: sites.length, skipped: 0, rejected: [], deferred: [], hosts: sites.map((s) => s.sourceHost) };
  });

  const mockPrescreen = async (s: typeof store, host: string, opts?: { syncCloud?: boolean }) => {
    assert.equal(opts?.syncCloud, false, "预筛阶段不得提前零散推送裸站或单条标签");
    const result: PrescreenResult =
      host === "dead-parked.example.org"
        ? { outcome: "dead", blockCode: "site_broken", reason: "域名停放页", topics: [] }
        : {
            outcome: "live",
            httpStatus: 200,
            title: "Awesome AI Tools Directory",
            lang: "en",
            languageTag: "英语",
            entryTag: "有提交入口",
            inferredLinkType: "目录站收录",
            discoveredSubmitUrl: "https://live-ai-dir.example.org/submit",
            topics: ["AI"],
            pageSample: "Discover and submit the best AI tools and indie SaaS startups.",
            reason: "预筛通过",
          };
    const updated = applyPrescreenToSite(s, host, result, { syncCloud: opts?.syncCloud });
    return { site: updated, result };
  };

  let aiRequestedHosts: string[] = [];
  const mockTagModel = async (_sys: string, user: string) => {
    const payload = JSON.parse(user) as { sites: Array<{ host: string; pageSample?: string }> };
    aiRequestedHosts = payload.sites.map((x) => x.host);
    // 确认预筛免费提取的 pageSample 已传入 AI 打标模型
    assert.ok(payload.sites[0].pageSample?.includes("AI tools"));
    return {
      sites: payload.sites.map((x) => ({
        host: x.host,
        tags: [
          { dimension: "site_type", name: "目录站", confidence: 0.95 },
          { dimension: "topic", name: "AI", confidence: 0.96 },
          { dimension: "audience", name: "开发者", confidence: 0.88 },
        ],
      })),
    };
  };

  const res = await enrichAndPublishMinedSites(store, ["live-ai-dir.example.org", "dead-parked.example.org"], {
    cloud: fakeCloud,
    publishToCloud: true,
    prescreenFn: mockPrescreen as any,
    tagModel: mockTagModel as any,
  });

  assert.equal(res.live, 1);
  assert.equal(res.dead, 1);
  assert.equal(res.aiTagged, 1);
  assert.equal(res.published, 0);
  assert.equal(res.pendingSync, 2);
  assert.equal(publishedBatches.length, 0);
  await fakeCloud.flushSiteQueue(store);
  assert.equal(barePushCalls, 0, "加工过程中禁止中途推送裸站");
  // 死站不进入 AI 打标，省去无效 Token
  assert.deepEqual(aiRequestedHosts, ["live-ai-dir.example.org"]);

  assert.equal(publishedBatches.length, 1);
  const livePayload = publishedBatches[0].find((p) => p.sourceHost === "live-ai-dir.example.org")!;
  assert.equal(publishedBatches[0].length, 1);
  const deadPayload = store.getSite("dead-parked.example.org")!;
  assert.equal(store.contributions.get(deadPayload.sourceHost)?.phase, "incomplete");
  assert.equal(store.contributions.get("live-ai-dir.example.org"), undefined);
  assert.equal(livePayload.entryUrl, "https://live-ai-dir.example.org/submit");
  assert.equal(livePayload.linkType, "目录站收录");
  assert.equal(livePayload.attributes?.authorityScore, 38);
  assert.ok(livePayload.tags.some((t) => t.name === "竞品反链挖掘"));
  assert.ok(livePayload.tags.some((t) => t.name === "有提交入口"));
  assert.ok(livePayload.tags.some((t) => t.dimension === "language" && t.name === "英语"));
  assert.ok(livePayload.tags.some((t) => t.dimension === "audience" && t.name === "开发者" && t.source === "ai"));

  assert.equal(deadPayload.status, "blocked");
  assert.equal(deadPayload.blockCode, "site_broken");
});
