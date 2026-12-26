import assert from "node:assert/strict";
import test from "node:test";
import { CloudSyncClient } from "./cloud-sync.js";
import { DataForSeo } from "./dataforseo.js";
import type { CliCall } from "./dataforseo-cli.js";
import {
  estimateMonthlyDataForSeoCost,
  extractTargetHost,
  matchPendingJobForBacklink,
  ProjectBacklinkMonitor,
} from "./project-backlink-monitor.js";
import { setup } from "./test-helpers.js";

const price = (base: number, row: number) => ({
  live: { priority_normal: [{ cost_type: "per_result", cost: row }, { cost_type: "per_request", cost: base }] },
});
const rate = price(0.024, 0.000036);
const account = {
  login: "monitor-fixture@example.test",
  timezone: "UTC",
  money: { balance: 25, statistics: { day: { total: 0, value: "2026-12-23" } } },
  price: {
    backlinks: {
      bulk_backlinks: rate,
      bulk_ranks: rate,
      bulk_new_lost_referring_domains: rate,
      backlinks: rate,
    },
    dataforseo_labs: { bulk_traffic_estimation: price(0.012, 0.00012) },
  },
};
const ok = (result: unknown[], cost = 0) => ({
  status_code: 20000,
  cost,
  tasks: [{ status_code: 20000, cost, result }],
});

function createHarness(options: {
  newDomainsByHost?: Record<string, { newDomains: number; lostDomains?: number }>;
  backlinksByHost?: Record<string, Array<Record<string, unknown>>>;
} = {}) {
  const { store } = setup();
  let now = Date.parse("2026-12-23T12:00:00Z");
  const paidCalls: Array<{ path: string; task: Record<string, unknown> }> = [];
  const cli: CliCall = async (path, _auth, task) => {
    if (!task) {
      if (path === "/v3/appendix/user_data") return ok([account]);
      throw new Error(`unexpected free endpoint: ${path}`);
    }
    paidCalls.push({ path, task });
    if (path === "/v3/backlinks/bulk_new_lost_referring_domains/live") {
      const targets = task.targets as string[];
      const items = targets.map((target) => {
        const entry = options.newDomainsByHost?.[target];
        return {
          target,
          new_referring_domains: entry?.newDomains ?? 0,
          lost_referring_domains: entry?.lostDomains ?? 0,
          new_referring_main_domains: entry?.newDomains ?? 0,
          lost_referring_main_domains: entry?.lostDomains ?? 0,
        };
      });
      return ok([{ items }], 0.024 + targets.length * 0.000036);
    }
    if (path === "/v3/backlinks/backlinks/live") {
      const target = String(task.target);
      const rows = options.backlinksByHost?.[target] ?? [];
      return ok([{ items: rows }], 0.024 + rows.length * 0.000036);
    }
    throw new Error(`unexpected paid endpoint: ${path}`);
  };
  const clock = () => now;
  const dfs = new DataForSeo(cli, undefined, clock);
  const monitor = new ProjectBacklinkMonitor(dfs, clock);
  return {
    store,
    dfs,
    monitor,
    paidCalls,
    advance(ms: number) { now += ms; },
  };
}

test("extractTargetHost and matchPendingJobForBacklink handle subdomains and guard shared hosts", () => {
  assert.equal(extractTargetHost("https://www.example.com/path"), "example.com");
  assert.equal(extractTargetHost("http://localhost:3000"), null);
  assert.equal(extractTargetHost(""), null);

  const { store } = setup();
  const p = store.saveProject(null, { name: "Example", landingPageUrl: "https://example.com" });
  store.addSite("https://submit.dirhub.example/add");
  store.addSite("https://alice.github.io/blog");
  store.createBatch({ name: "b", kind: "publish", hosts: ["submit.dirhub.example", "alice.github.io"], projectIds: [p.id] });
  const jobs = store.listJobs({ projectIds: [p.id] }).records;
  for (const job of jobs) {
    store.updateJob(job.id, { status: "submitted", nextCheckAt: null });
  }
  const pending = store.listJobs({ projectIds: [p.id], statuses: ["submitted"] }).records;

  // 目录站从 submit.dirhub.example 提交，公开页落在 dirhub.example/tools/example：应命中同主域任务
  const matched = matchPendingJobForBacklink(
    {
      urlFrom: "https://dirhub.example/tools/example",
      domainFrom: "dirhub.example",
      urlTo: "https://example.com",
      title: "Example",
      anchor: "Example",
      domainRank: 45,
      backlinkSpamScore: null,
      dofollow: true,
      isLost: false,
      attributes: [],
      firstSeen: "2026-12-20 08:00:00 +00:00",
      lastSeen: "2026-12-23 08:00:00 +00:00",
      httpStatus: 200,
    },
    pending,
  );
  assert.equal(matched?.sourceHost, "submit.dirhub.example");

  // 共享托管平台 bob.github.io 绝不能误匹配 alice.github.io
  const sharedMiss = matchPendingJobForBacklink(
    {
      urlFrom: "https://bob.github.io/other",
      domainFrom: "bob.github.io",
      urlTo: "https://example.com",
      title: "Other",
      anchor: "Example",
      domainRank: 30,
      backlinkSpamScore: null,
      dofollow: true,
      isLost: false,
      attributes: [],
      firstSeen: "2026-12-20 08:00:00 +00:00",
      lastSeen: null,
      httpStatus: 200,
    },
    pending,
  );
  assert.equal(sharedMiss, null);
});

test("two-step incremental monitor skips unchanged projects, reconciles pending jobs, and bills monitor ledger", async () => {
  const h = createHarness({
    newDomainsByHost: {
      "alpha.example": { newDomains: 2, lostDomains: 0 },
      "beta.example": { newDomains: 0, lostDomains: 1 },
    },
    backlinksByHost: {
      "alpha.example": [
        {
          url_from: "https://aitools.example/listing/alpha",
          domain_from: "aitools.example",
          url_to: "https://alpha.example/",
          page_from_title: "Alpha Tool",
          anchor: "Alpha",
          domain_from_rank: 52,
          dofollow: true,
          is_lost: false,
          attributes: [],
          first_seen: "2026-12-21 10:00:00 +00:00",
          last_seen: "2026-12-23 09:00:00 +00:00",
          page_from_status_code: 200,
        },
        {
          url_from: "https://forum.example/t/alpha-launch/99",
          domain_from: "forum.example",
          url_to: "https://alpha.example/",
          page_from_title: "Launch",
          anchor: "Alpha",
          domain_from_rank: 35,
          dofollow: false,
          is_lost: false,
          attributes: ["ugc", "nofollow"],
          first_seen: "2026-12-22 14:00:00 +00:00",
          last_seen: "2026-12-23 09:00:00 +00:00",
          page_from_status_code: 200,
        },
        {
          url_from: "https://organicblog.example/review/alpha",
          domain_from: "organicblog.example",
          url_to: "https://alpha.example/",
          page_from_title: "Alpha Review",
          anchor: "Alpha App",
          domain_from_rank: 48,
          backlink_spam_score: 12,
          dofollow: true,
          is_lost: false,
          attributes: [],
          first_seen: "2026-12-23 06:00:00 +00:00",
          last_seen: "2026-12-23 09:00:00 +00:00",
          page_from_status_code: 200,
        },
      ],
    },
  });

  await h.dfs.configure(h.store, {
    source: "cli",
    enabled: true,
    dailyLimitUsd: 1,
    monthlyLimitUsd: 10,
    useForMiner: false,
    useForMetrics: false,
  });
  assert.equal(h.dfs.enabled(h.store), true);
  assert.equal(h.dfs.enabledForMiner(h.store), false);
  assert.equal(h.dfs.enabledForMetrics(h.store), false);

  const pAlpha = h.store.saveProject(null, { name: "Alpha", landingPageUrl: "https://alpha.example" });
  const pBeta = h.store.saveProject(null, { name: "Beta", landingPageUrl: "https://beta.example" });
  h.store.addSite("https://aitools.example/submit");
  h.store.addSite("https://forum.example/new");
  h.store.createBatch({ name: "b1", kind: "publish", hosts: ["aitools.example", "forum.example"], projectIds: [pAlpha.id] });
  const jobs = h.store.listJobs({ projectIds: [pAlpha.id] }).records;
  const dirJob = jobs.find((j) => j.sourceHost === "aitools.example")!;
  const forumJob = jobs.find((j) => j.sourceHost === "forum.example")!;
  h.store.updateJob(dirJob.id, { status: "submitted", nextCheckAt: null, resultUrl: "https://aitools.example/submit" });
  h.store.updateJob(forumJob.id, { status: "uncertain", nextCheckAt: null });

  h.monitor.saveConfig(h.store, {
    autoEnabled: true,
    intervalDays: 7,
    projectIds: [pAlpha.id, pBeta.id],
    maxRowsPerProject: 100,
  });

  const summary = await h.monitor.run(h.store, { source: "manual" });
  assert.equal(summary.checkedProjects, 2);
  assert.equal(summary.fetchedProjects, 1);
  assert.equal(summary.skippedUnchanged, 1);
  assert.equal(summary.newLinksFound, 3);
  assert.equal(summary.promotedLive, 2);

  // 全量外链明细（含未命中待审的自然外链）均落库，历史记录留存，且来源域名 Rank 免费回填至外链库
  const savedLinks = h.store.listProjectBacklinks({ projectIds: [pAlpha.id] });
  assert.equal(savedLinks.total, 3);
  assert.equal(savedLinks.stats.matchedTotal, 2);
  assert.equal(savedLinks.stats.dofollowTotal, 2);
  const organicLink = savedLinks.records.find((r) => r.sourceHost === "organicblog.example");
  assert.ok(organicLink);
  assert.equal(organicLink.matchedJobId, null);
  assert.equal(organicLink.domainRank, 48);
  assert.equal(organicLink.backlinkSpamScore, 12);
  assert.equal(h.store.getSite("aitools.example")?.attributes.authorityScore, 52);
  assert.equal(h.store.listProjectMonitorHistory(pAlpha.id).length, 1);
  assert.equal(h.store.listProjectMonitorHistory(pBeta.id).length, 1);

  // 仅发了 2 次付费请求：1 次批量预检 + 1 次 alpha 明细（beta 0 新增被跳过）
  assert.equal(h.paidCalls.length, 2);
  assert.equal(h.paidCalls[0].path, "/v3/backlinks/bulk_new_lost_referring_domains/live");
  assert.equal(h.paidCalls[1].path, "/v3/backlinks/backlinks/live");
  assert.deepEqual(h.paidCalls[1].task.order_by, ["first_seen,desc"]);
  assert.equal(h.paidCalls[1].task.mode, "one_per_domain");

  // 两条待审/待核实任务均被自动转正并回填真实详情页 URL 与 rel 属性
  const afterDir = h.store.getJob(dirJob.id)!;
  assert.equal(afterDir.status, "live");
  assert.equal(afterDir.resultUrl, "https://aitools.example/listing/alpha");
  assert.equal(afterDir.linkRel, "dofollow");
  assert.equal(afterDir.nextCheckAt, null);

  const afterForum = h.store.getJob(forumJob.id)!;
  assert.equal(afterForum.status, "live");
  assert.equal(afterForum.resultUrl, "https://forum.example/t/alpha-launch/99");
  assert.equal(afterForum.linkRel, "ugc");

  // 账本中记入 monitor 分类
  const bill = h.dfs.status(h.store);
  assert.equal(bill.today.requests, 2);
  assert.ok(bill.history[0].monitorUsd > 0.048);
  assert.equal(bill.history[0].backlinksUsd, 0);

  // 7 天内每周定时调度不会重复触发，满 7 天后自动触发
  assert.equal(await h.monitor.tickAuto(h.store), false);
  h.advance(7 * 86_400_000 + 1000);
  assert.equal(await h.monitor.tickAuto(h.store), true);
  assert.equal(h.paidCalls.length, 4);
});

test("monthly cost estimator accurately calculates buckets and reacts to module toggles", () => {
  const monitorOnly = estimateMonthlyDataForSeoCost({
    enabled: true,
    useForMiner: false,
    useForMetrics: false,
    monitorAutoEnabled: true,
    selectedProjects: 10,
    intervalDays: 7,
    maxRowsPerProject: 100,
    minerAutoEnabled: true,
    minerDailySeedLimit: 10,
    minerPageSize: 100,
    metricsAutoEnabled: true,
    metricsDailyLimit: 300,
    metricsBatchSize: 100,
    metricsStaleDays: 30,
    metricsPendingSites: 500,
    metricsTotalSites: 2000,
  });
  assert.equal(monitorOnly.monitor.active, true);
  assert.equal(monitorOnly.miner.active, false);
  assert.equal(monitorOnly.metrics.active, false);
  assert.ok(monitorOnly.monitor.minUsd > 0.3 && monitorOnly.monitor.maxUsd < 1.5);
  assert.equal(monitorOnly.totalMaxUsd, monitorOnly.monitor.maxUsd);

  const allOn = estimateMonthlyDataForSeoCost({
    enabled: true,
    useForMiner: true,
    useForMetrics: true,
    monitorAutoEnabled: true,
    selectedProjects: 10,
    intervalDays: 7,
    maxRowsPerProject: 100,
    minerAutoEnabled: true,
    minerDailySeedLimit: 10,
    minerPageSize: 150,
    minerScheduleIntervalDays: 7,
    minerMaxHighRankUnexplored: 500,
    minerHighRankUnexplored: 100,
    metricsAutoEnabled: true,
    metricsDailyLimit: 1000,
    metricsBatchSize: 500,
    metricsStaleDays: 180,
    metricsMode: "rank_first",
    metricsTrafficMinRank: 20,
    metricsPendingSites: 200,
    metricsTotalSites: 2000,
  });
  assert.equal(allOn.miner.active, true);
  assert.equal(allOn.metrics.active, true);
  assert.ok(allOn.miner.maxUsd > 1 && allOn.miner.maxUsd < 3);
  assert.ok(allOn.metrics.maxUsd > 0 && allOn.metrics.maxUsd < 0.5);
  assert.ok(allOn.totalMaxUsd > monitorOnly.totalMaxUsd);

  // 库存水位充足时，自动挖链自动待机省钱（月估为 0）
  const standby = estimateMonthlyDataForSeoCost({
    enabled: true,
    useForMiner: true,
    useForMetrics: false,
    monitorAutoEnabled: false,
    selectedProjects: 0,
    intervalDays: 7,
    maxRowsPerProject: 100,
    minerAutoEnabled: true,
    minerDailySeedLimit: 10,
    minerPageSize: 150,
    minerScheduleIntervalDays: 7,
    minerMaxHighRankUnexplored: 500,
    minerHighRankUnexplored: 2000,
    metricsAutoEnabled: false,
    metricsDailyLimit: 1000,
    metricsBatchSize: 500,
    metricsStaleDays: 180,
    metricsPendingSites: 0,
    metricsTotalSites: 2000,
  });
  assert.equal(standby.miner.active, false);
  assert.equal(standby.miner.maxUsd, 0);
  assert.match(standby.miner.summary, /待机/);
});

test("project backlink monitor feeds anonymized public referrers to cloud intersection pool and saves promoted sites", async () => {
  const h = createHarness({
    newDomainsByHost: { "secret-proj.example": { newDomains: 2, lostDomains: 0 } },
    backlinksByHost: {
      "secret-proj.example": [
        {
          url_from: "https://fresh-niche-dir.example/apps/secret",
          domain_from: "fresh-niche-dir.example",
          url_to: "https://secret-proj.example/",
          page_from_title: "Fresh Niche Directory",
          anchor: "Secret",
          domain_from_rank: 33,
          dofollow: true,
          is_lost: false,
          attributes: [],
          page_from_status_code: 200,
          first_seen: "2026-12-22T08:00:00Z",
          last_seen: "2026-12-23T08:00:00Z",
        },
        {
          url_from: "https://www.theguardian.com/tech/article",
          domain_from: "theguardian.com",
          url_to: "https://secret-proj.example/",
          domain_from_rank: 95,
          dofollow: false,
          is_lost: false,
          attributes: ["nofollow"],
          page_from_status_code: 200,
        },
      ],
    },
  });
  await h.dfs.configure(h.store, { enabled: true, source: "cli", dailyLimitUsd: 5, monthlyLimitUsd: 20 });
  const proj = h.store.saveProject(null, { name: "SecretProj", landingPageUrl: "https://secret-proj.example/" });

  const feedbackPayloads: Array<{ targetHost: string; referrers: Array<{ referrerHost: string }>; deferPromotion?: boolean }> = [];
  const enrichedHosts: string[] = [];
  let anonKey = "";
  const fakeCloud = Object.create(CloudSyncClient.prototype) as CloudSyncClient;
  Object.defineProperty(fakeCloud, "configured", { get: () => true });
  fakeCloud.getNodeId = () => "node_mon_test";
  fakeCloud.reportMonitorFeedback = async (store, input) => {
    feedbackPayloads.push(input);
    anonKey = fakeCloud.anonymizeMonitorTarget(store, input.targetHost);
    return {
      recorded: input.referrers.length,
      skippedExisting: 0,
      promoted: [],
      readyToEnrich: [
        {
          host: "fresh-niche-dir.example",
          entryUrl: "https://fresh-niche-dir.example/apps/secret",
          title: "Fresh Niche Directory",
          seedCount: 2,
          contributorCount: 2,
          authorityScore: 33,
          linkRel: "dofollow",
        },
      ],
    };
  };

  const monitor = new ProjectBacklinkMonitor(
    h.dfs,
    () => Date.parse("2026-12-23T12:00:00Z"),
    fakeCloud,
    async (_store, hosts) => {
      enrichedHosts.push(...hosts);
      return { processed: hosts.length, live: hosts.length, dead: 0, unsupported: 0, aiTagged: hosts.length, published: hosts.length };
    },
  );
  monitor.saveConfig(h.store, { autoEnabled: true, intervalDays: 7, projectIds: [proj.id], maxRowsPerProject: 50 });
  await monitor.run(h.store, { source: "manual" });

  assert.equal(feedbackPayloads.length, 1);
  assert.equal(feedbackPayloads[0].deferPromotion, true);
  // 媒体域名被过滤，只反哺干净的公共目录来源
  assert.deepEqual(feedbackPayloads[0].referrers.map((r) => r.referrerHost), ["fresh-niche-dir.example"]);
  // 脱敏键满足 mon:<hex> 格式，不含任何项目域名明文
  assert.match(anonKey, /^mon:[a-f0-9]{20}$/);
  assert.equal(anonKey.includes("secret-proj"), false);
  assert.deepEqual(enrichedHosts, ["fresh-niche-dir.example"]);

  // 达标站点已由本地建档并交给本机加工器预筛打标后再打包上传
  const promoted = h.store.getSite("fresh-niche-dir.example");
  assert.ok(promoted);
  assert.equal(promoted.attributes.authorityScore, 33);
  assert.equal(promoted.attributes.linkRel, "dofollow");
});
