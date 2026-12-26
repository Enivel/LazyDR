import assert from "node:assert/strict";
import test from "node:test";
import { DataForSeo } from "./dataforseo.js";
import { setup } from "./test-helpers.js";
import {
  SiteMetricsEnricher,
  toRootDomain,
  type SiteMetricsFetcher,
} from "./site-metrics.js";

test("toRootDomain extracts registrable root domains", () => {
  assert.equal(toRootDomain("community.windy.com"), "windy.com");
  assert.equal(toRootDomain("jobs.cnx-software.com"), "cnx-software.com");
  assert.equal(toRootDomain("blog.bbc.co.uk"), "bbc.co.uk");
  assert.equal(toRootDomain("www.macupdate.com"), "macupdate.com");
  assert.equal(toRootDomain("127.0.0.1"), null);
});

test("SiteMetricsEnricher enriches sites in priority order, respects dailyLimit, and supports sorting", async () => {
  const { store } = setup();
  store.addSite("https://alpha.example/");
  store.addSite("https://beta.example/");
  store.addSite("https://gamma.example/");
  store.updateSite("beta.example", { status: "workable" });
  store.updateSite("gamma.example", { status: "blocked", blockCode: "no_entry", blockReason: "test" });

  const batches: string[][] = [];
  const sleeps: number[] = [];
  const fetcher: SiteMetricsFetcher = async (hosts) => {
    batches.push(hosts);
    return {
      capturedAt: "2026-12-04T00:00:00.000Z",
      provider: "dataforseo",
      rpcErrors: [],
      domains: hosts.map((host) => ({
        domain: host,
        authorityScore: host === "alpha.example" ? 65 : host === "beta.example" ? 28 : 10,
        organicTraffic: host === "alpha.example" ? 50000 : host === "beta.example" ? 1200 : 0,
        backlinksCount: 999,
        qualityFlags: host === "gamma.example" ? ["possible_zombie_or_penalized"] : [],
      })),
    };
  };

  const enricher = new SiteMetricsEnricher(
    fetcher,
    async (ms) => {
      sleeps.push(ms);
    },
    () => 0,
    () => Date.parse("2026-12-04T01:00:00+08:00"),
  );

  enricher.start(store, { batchSize: 10, dailyLimit: 50, intervalSec: 60 });
  await enricher.idle();

  assert.equal(batches.length, 1);
  // workable site (beta) should be prioritized before unexplored (alpha); blocked site (gamma) is skipped
  assert.equal(batches[0][0], "beta.example");
  assert.ok(batches[0].includes("alpha.example"));
  assert.equal(batches[0].includes("gamma.example"), false, "blocked site should be skipped during auto enrichment");

  const status = enricher.status(store);
  assert.equal(status.provider, "dataforseo");
  assert.equal(status.daily.processed, batches[0].length);
  assert.equal(status.daily.updated, batches[0].length);
  assert.equal(status.stats.enriched, batches[0].length);
  assert.equal(status.stats.highAuthority, 1);

  const byAs = store.listSites({ sort: "authorityScore", order: "desc" }).records.map((s) => s.sourceHost);
  assert.equal(byAs[0], "alpha.example");
  assert.equal(byAs[1], "beta.example");

  const byTraffic = store.listSites({ sort: "organicTraffic", order: "desc" }).records.map((s) => s.sourceHost);
  assert.equal(byTraffic[0], "alpha.example");
  assert.equal(byTraffic[1], "beta.example");
});

test("SiteMetricsEnricher pauses cleanly when DataForSEO is not enabled", async () => {
  const { store } = setup();
  store.addSite("https://one.example/");
  const dfs = new DataForSeo(async () => { throw new Error("should not call CLI"); });
  const enricher = new SiteMetricsEnricher(undefined, async () => {}, () => 0, () => Date.now(), dfs);
  enricher.start(store, { batchSize: 5, dailyLimit: 100, intervalSec: 60 });
  await enricher.idle();

  const status = enricher.status(store);
  assert.equal(status.pausedKind, "dataforseo");
  assert.match(status.pausedReason ?? "", /DataForSEO/);
  assert.equal(status.daily.processed, 0);
  assert.equal(status.stats.enriched, 0);
});

test("SiteMetricsEnricher rank_first mode queries ranks first and fetches traffic only for high-rank or workable sites", async () => {
  const { store } = setup();
  store.addSite("https://high.example/");
  store.addSite("https://low.example/");

  const calls: Array<{ path: string; targets: string[] }> = [];
  const price = (base: number, row: number) => ({
    live: { priority_normal: [{ cost_type: "per_result", cost: row }, { cost_type: "per_request", cost: base }] },
  });
  const ok = (result: unknown[], cost = 0) => ({ status_code: 20000, cost, tasks: [{ status_code: 20000, cost, result }] });
  const dfs = new DataForSeo(async (path, _auth, task) => {
    if (!task) {
      if (path === "/v3/appendix/user_data") {
        return ok([{
          login: "rank-first@example.test",
          timezone: "UTC",
          money: { balance: 20 },
          price: {
            backlinks: {
              bulk_ranks: price(0.024, 0.000036),
              bulk_backlinks: price(0.024, 0.000036),
              bulk_spam_score: price(0.024, 0.000036),
            },
            dataforseo_labs: { bulk_traffic_estimation: price(0.012, 0.00012) },
          },
        }]);
      }
      if (path.endsWith("/locations_and_languages")) {
        return ok([{ location_type: "Country", country_iso_code: "US", location_code: 2840 }]);
      }
    }
    const targets = (task?.targets as string[]) ?? [];
    calls.push({ path, targets });
    const items = targets.map((target) => ({
      target,
      rank: target === "high.example" ? 42 : 6,
      backlinks: 300,
      spam_score: target === "high.example" ? 15 : 74,
      metrics: { organic: { etv: 1200, count: 85 } },
    }));
    const cost = path.includes("labs/")
      ? Number((0.012 + targets.length * 0.00012).toFixed(6))
      : Number((0.024 + targets.length * 0.000036).toFixed(6));
    return ok([{ items }], cost);
  });

  await dfs.configure(store, { source: "cli", enabled: true, dailyLimitUsd: 1, monthlyLimitUsd: 10 });
  const enricher = new SiteMetricsEnricher(undefined, async () => {}, () => 0, () => Date.now(), dfs);
  enricher.start(store, { mode: "rank_first", trafficMinRank: 20, batchSize: 500, dailyLimit: 1000 });
  await enricher.idle();

  // 第 1 步仅 bulk_ranks 查全批站点；第 2 步只给高权 high.example 补反链与流量，低权 low.example 不查流量
  assert.equal(calls.length, 3);
  assert.equal(calls[0].path, "/v3/backlinks/bulk_ranks/live");
  assert.ok(calls[0].targets.includes("high.example") && calls[0].targets.includes("low.example"));
  assert.equal(calls[1].path, "/v3/backlinks/bulk_backlinks/live");
  assert.deepEqual(calls[1].targets, ["high.example"]);
  assert.equal(calls[2].path, "/v3/dataforseo_labs/google/bulk_traffic_estimation/live");
  assert.deepEqual(calls[2].targets, ["high.example"]);

  assert.equal(store.getSite("high.example")?.attributes.authorityScore, 42);
  assert.equal(store.getSite("high.example")?.attributes.organicTraffic, 1200);
  assert.equal(store.getSite("high.example")?.attributes.organicKeywords, 85);
  assert.equal(store.getSite("low.example")?.attributes.authorityScore, 6);
  assert.equal(store.getSite("low.example")?.attributes.organicTraffic, undefined);

  // 垃圾分体检应写入 spamScore 并对 >=60 站点自动打上 high_spam_score 标记
  store.applySiteReport("high.example", { status: "workable" });
  store.applySiteReport("low.example", { status: "workable" });
  const spamRes = await enricher.runSpamScoreCheck(store, { statuses: ["workable"] });
  assert.equal(spamRes.checked, 2);
  assert.equal(spamRes.highSpamCount, 1);
  assert.deepEqual(spamRes.highSpamHosts, ["low.example"]);
  assert.equal(store.getSite("high.example")?.attributes.spamScore, 15);
  assert.equal(store.getSite("low.example")?.attributes.spamScore, 74);
  assert.ok(store.getSite("low.example")?.attributes.metricsFlags?.includes("high_spam_score"));
});
