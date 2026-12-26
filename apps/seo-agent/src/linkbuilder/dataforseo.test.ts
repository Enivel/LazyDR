import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DataForSeo } from "./dataforseo.js";
import { DataForSeoError, reserve } from "./dataforseo-budget.js";
import { CliNotStarted, type CliCall } from "./dataforseo-cli.js";
import { SiteMetricsEnricher } from "./site-metrics.js";
import { SiteBacklinkMiner } from "./site-miner.js";
import { setup } from "./test-helpers.js";
import { Vault } from "./vault.js";

const initial = { source: "cli", enabled: true, dailyLimitUsd: 0.16, monthlyLimitUsd: 5 };
const price = (base: number, row: number) => ({
  live: { priority_normal: [{ cost_type: "per_result", cost: row }, { cost_type: "per_request", cost: base }] },
});
const rate = price(0.024, 0.000036);
const account = {
  login: "fixture@example.test", timezone: "America/Los_Angeles",
  money: { balance: 20, statistics: { day: { total: 0.765432, value: "2026-11-30" } } },
  price: {
    backlinks: { bulk_backlinks: rate, bulk_ranks: rate, backlinks: rate },
    dataforseo_labs: { bulk_traffic_estimation: price(0.012, 0.00012) },
  },
};
const response = (result: unknown[], cost = 0, status_code = 20000) => ({
  status_code: 20000, cost, tasks: [{ status_code, cost, result }],
});
const link = { url_from: "https://directory-fixture.test/page", url_to: "https://rival-fixture.ai",
  domain_from_rank: 23, page_from_status_code: 200, page_from_title: "Demo", dofollow: true, attributes: ["ugc"] };
const success = (cost = 0.024036) => response([{ items: [link] }], cost);

function harness(send?: CliCall, vault?: Vault) {
  const { store, db } = setup();
  let now = Date.parse("2026-11-30T15:59:00Z");
  const calls: string[] = [];
  const tasks: Record<string, unknown>[] = [];
  const cli: CliCall = async (path, auth, task, signal) => {
    calls.push(path);
    if (!task) {
      if (path === "/v3/appendix/user_data") return response([account]);
      if (path.endsWith("/locations_and_languages")) return response([{ location_type: "Country", country_iso_code: "US", location_code: 2840 }]);
      throw new Error("unexpected free endpoint");
    }
    tasks.push(task);
    if (send) return send(path, auth, task, signal);
    if (path === "/v3/backlinks/backlinks/live") return success();
    const targets = task.targets as string[];
    const items = targets.map((target) => ({ target, rank: 22, backlinks: 501, metrics: { organic: { etv: 32.6 } } }));
    return response([{ items }], path.includes("labs/") ? 0.01212 : 0.024036);
  };
  const clock = () => now;
  const dfs = new DataForSeo(cli, vault, clock);
  return { store, db, dfs, cli, calls, tasks, clock, advance(ms: number) { now += ms; } };
}

test("opt-in only, free test, encrypted manual credentials, safe validation and removal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dfs-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = new Vault(join(dir, "vault"));
  const credentials = { login: account.login, apiKey: "fixture-only-value" };
  let matched = false;
  const h = harness(async (_path, auth) => { matched = auth?.apiKey === credentials.apiKey; return success(); }, vault);
  const { store, dfs } = h;
  h.db.run("ALTER TABLE backlink_domain_blacklist ADD COLUMN created_at TEXT");
  const before = dfs.status(store);
  assert.equal(before.config.enabled, false);
  assert.equal(before.config.monthlyLimitUsd, 5);
  await assert.rejects(dfs.backlinks(store, "demo.test", 100), /未启用/);
  assert.deepEqual(h.calls, []);
  const manual = { ...initial, source: "manual", credentials };
  const testResult = await dfs.configure(store, manual, true);
  assert.equal(testResult.account?.spentUsd, 0.765432);
  assert.equal(store.getMeta("dataforseo_config"), null);
  assert.deepEqual(dfs.status(store), before);
  const saved = await dfs.configure(store, manual);
  assert.equal(saved.config.hasCredentials, true);
  assert.equal(h.tasks.length, 0);
  assert.equal(saved.today.requests, 0);
  for (const value of [JSON.stringify(saved), store.getMeta("dataforseo_config")!, JSON.stringify(store.exportSharedSnapshot())]) {
    assert.ok(!value.includes(credentials.apiKey) && !value.includes(credentials.login));
  }
  await dfs.configure(store, { ...initial, source: "manual", dailyLimitUsd: 0.09 });
  await new DataForSeo(h.cli, vault, h.clock).backlinks(store, "demo.test", 100);
  assert.ok(matched);
  await assert.rejects(dfs.configure(store, { ...manual, credentials: { ...credentials, login: "other@example.test" } }), /账号/);
  await assert.rejects(dfs.configure(store, { ...initial, source: "manual", clearCredentials: true }), DataForSeoError);
  await dfs.configure(store, { ...initial, enabled: false, source: "manual", clearCredentials: true });
  assert.equal(dfs.status(store).config.hasCredentials, false);
  assert.equal(dfs.status(store).today.spentUsd, 0.024036);
  for (const monthlyLimitUsd of [-1, "0", NaN, 0.0000001, null, Infinity]) {
    await assert.rejects(dfs.configure(store, { ...initial, monthlyLimitUsd }), DataForSeoError);
  }
});

test("checks worst-case cost of complete batches, bills actual cost once, and groups by purpose", async () => {
  const { dfs, store, tasks } = harness();
  await dfs.configure(store, { ...initial, dailyLimitUsd: 0.06 });
  await assert.rejects(dfs.metrics(store, ["demo.test"], "us"), /今日预算不足/);
  assert.equal(tasks.length, 0);
  await dfs.configure(store, initial);
  const first = await dfs.metrics(store, ["demo.test"]);
  assert.equal(first.domains[0].organicTraffic, null);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].rank_scale, "one_hundred");
  const batch = await dfs.metrics(store, ["demo.test", "demo.test"], "us");
  assert.equal(batch.domains[0].organicTraffic, 32.6);
  assert.equal(batch.domains[0].authorityScore, 22);
  assert.equal(tasks[4].location_code, 2840);
  assert.equal("database" in tasks[4], false);
  assert.deepEqual(tasks[4].targets, ["demo.test"]);
  await dfs.backlinks(store, "rival-fixture.ai", 100);
  assert.equal(tasks[5].mode, "one_per_domain");
  const bill = dfs.status(store);
  assert.equal(bill.today.requests, 6);
  assert.equal(bill.today.reservedUsd, 0);
  assert.equal(bill.today.spentUsd, 0.1323);
  assert.equal(bill.today.remainingUsd, 0.0277);
  assert.equal(bill.history[0].screeningUsd, 0.048072);
  assert.equal(bill.history[0].metricsUsd, 0.060192);
  assert.equal(bill.history[0].backlinksUsd, 0.024036);
  await assert.rejects(dfs.metrics(store, ["demo.test"], "xx"), /市场/);
  assert.equal(tasks.length, 6);
});

test("calendar rollover, previous months, exact boundaries, zero and account changes do not bypass a cap", async () => {
  const { dfs, store, advance, tasks } = harness();
  const config = { ...initial, monthlyLimitUsd: 0.0276, dailyLimitUsd: null };
  await dfs.configure(store, config);
  await dfs.backlinks(store, "demo.test", 100);
  await assert.rejects(dfs.backlinks(store, "demo.test", 100), (e) => e instanceof DataForSeoError && e.resumeOn === "2026-12-01");
  advance(60_000);
  assert.equal(dfs.status(store).today.spentUsd, 0);
  assert.equal(dfs.status(store).thisMonth.spentUsd, 0);
  assert.equal(dfs.status(store, "2026-11").history[0].backlinksUsd, 0.024036);
  await dfs.backlinks(store, "demo.test", 100);
  advance(86_400_000);
  assert.equal(dfs.status(store).today.spentUsd, 0);
  assert.equal(dfs.status(store).thisMonth.spentUsd, 0.024036);
  await assert.rejects(dfs.backlinks(store, "demo.test", 100), /本月/);
  for (const limits of [{ dailyLimitUsd: 0 }, { monthlyLimitUsd: 0 }]) {
    await dfs.configure(store, { ...initial, ...limits });
    await assert.rejects(dfs.backlinks(store, "demo.test", 10), /预算/);
  }
  assert.equal(tasks.length, 2);
  assert.throws(() => dfs.status(store, "2026-13"), DataForSeoError);
});

test("concurrent calls reserve before sending, late receipt settles the date of the request", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  const { dfs, store, advance, tasks, cli, clock } = harness(() => pending);
  await dfs.configure(store, { ...initial, dailyLimitUsd: 0.05 });
  const one = dfs.backlinks(store, "one.test", 100);
  await assert.rejects(dfs.backlinks(store, "two.test", 100), /今日/);
  assert.equal(tasks.length, 1);
  const restarted = new DataForSeo(cli, undefined, clock);
  assert.equal(restarted.status(store).today.reservedUsd, 0.0276);
  advance(60_000);
  finish(success());
  await one;
  assert.equal(dfs.status(store).today.spentUsd, 0);
  const settled = restarted.status(store, "2026-11").history[0];
  assert.equal(settled.reservedUsd, 0);
  assert.equal(settled.spentUsd, 0.024036);
});

test("unconfirmed bills remain reserved, failed responses settle, missing executable releases, errors never echo credentials", async () => {
  const cases: [CliCall, number, number, number][] = [
    [async () => { throw new Error("sensitive-fixture"); }, 0, 0.0276, 1],
    [async () => ({ status_code: 20000, tasks: [{ status_code: 20000, result: [] }] }), 0, 0.0276, 1],
    [async () => response([], 0.002, 40000), 0.002, 0, 1],
    [async () => { throw new CliNotStarted(); }, 0, 0, 0],
    [async () => success(0.03), 0.03, 0, 1],
  ];
  for (const [send, spent, reserved, requests] of cases) {
    const { dfs, store } = harness(send);
    await dfs.configure(store, initial);
    await assert.rejects(dfs.backlinks(store, "demo.test", 100), (e) => e instanceof DataForSeoError && !e.message.includes("sensitive-fixture"));
    const bill = dfs.status(store).today;
    assert.equal(bill.spentUsd, spent);
    assert.equal(bill.reservedUsd, reserved);
    assert.equal(bill.requests, requests);
  }
});

test("broken account prices and low balance stop before paid queries; a higher account rate increases the reservation", async () => {
  for (const info of [
    { ...account, price: {} },
    { ...account, money: { ...account.money, balance: 0.01 } },
    { ...account, price: { backlinks: { backlinks: price(0.19, 0.000036) } } },
  ]) {
    const { store } = setup();
    let paid = 0;
    const dfs = new DataForSeo(async (_path, _auth, task) => {
      if (task) paid++;
      return response([info]);
    });
    await dfs.configure(store, initial);
    await assert.rejects(dfs.backlinks(store, "demo.test", 100), DataForSeoError);
    assert.equal(paid, 0);
    assert.equal(dfs.status(store).thisMonth.requests, 0);
  }
});

test("in-flight change to the budget blocks subsequent requests without losing settled spend", async () => {
  const h = harness(async (_path, _auth, task) => {
    await h.dfs.configure(h.store, { ...initial, monthlyLimitUsd: 0 });
    return response([{ items: [{ target: (task?.targets as string[])[0], rank: 21 }] }], 0.024036);
  });
  await h.dfs.configure(h.store, initial);
  await assert.rejects(h.dfs.metrics(h.store, ["demo.test"]), /配置已变化/);
  assert.equal(h.tasks.length, 1);
  assert.equal(h.dfs.status(h.store).today.spentUsd, 0.024036);
});

test("a zero cap leaves the seed and enrichment queues unchanged, raising the cap continues with the same shared ledger", async () => {
  const { store, dfs, tasks, clock } = harness();
  const noLegacy = async (): Promise<never> => { throw new Error("unexpected legacy fetch"); };
  const miner = new SiteBacklinkMiner(noLegacy, async () => ({ seeds: [], fetchedArticleIds: [] }), async () => {}, () => 0, clock,
    async (items) => items, noLegacy, async () => ({ seeds: [], fetchedItemIds: [] }), dfs);
  const metrics = new SiteMetricsEnricher(noLegacy, async () => {}, () => 0, clock, dfs);
  const site = "demo-fixture.ai";
  store.addSite("https://" + site);
  await dfs.configure(store, { ...initial, monthlyLimitUsd: 0 });
  miner.addManualSeeds(store, "rival-fixture.ai");
  miner.start(store, { dailySeedLimit: 1 });
  metrics.start(store, { hosts: [site] });
  await Promise.all([miner.idle(), metrics.idle()]);
  assert.equal(miner.status(store).pausedKind, "budget");
  assert.equal(miner.status(store).stats.pendingSeeds, 1);
  assert.equal(metrics.status(store).pausedKind, "budget");
  assert.equal(metrics.status(store).daily.failed, 0);
  assert.equal(tasks.length, 0);

  await dfs.configure(store, { ...initial, dailyLimitUsd: 0.04 });
  miner.dataForSeoChanged(false);
  miner.start(store, { source: "auto" });
  await miner.idle();
  assert.equal(miner.status(store).pausedKind, "budget");
  assert.equal(miner.status(store).stats.pendingSeeds, 1);
  assert.equal(miner.status(store).daily.seedsMined, 0);
  // 优化后预筛仅发 1 次 bulk_ranks 请求，省去一半预筛基础费
  assert.equal(tasks.length, 1);

  await dfs.configure(store, initial);
  miner.dataForSeoChanged(false);
  metrics.dataForSeoChanged(false);
  miner.start(store, { resetDaily: true });
  metrics.start(store, { hosts: [site] });
  await Promise.all([miner.idle(), metrics.idle()]);
  assert.equal(miner.status(store).daily.seedsMined, 1);
  assert.equal(miner.status(store).daily.referrersRecorded, 1);
  assert.equal(metrics.status(store).daily.updated, 1);
  assert.equal(store.getSite(site)?.attributes.metricsProvider, "dataforseo");
  assert.equal(store.getSite(site)?.attributes.organicTraffic, 33);
  assert.equal(dfs.status(store).today.spentUsd, 0.108264);
  assert.equal(tasks.length, 5);
  // 反查请求在 DataForSEO 服务端自动附带 domain_from_rank 过滤低权垃圾站
  const backlinkTask = tasks.find((t) => "mode" in t && t.mode === "one_per_domain");
  assert.ok(Array.isArray(backlinkTask?.filters));
  assert.ok(JSON.stringify(backlinkTask?.filters).includes("domain_from_rank"));
});

test("reservations and corrupt ledgers cannot silently reset the hard limit", () => {
  const { store, dfs, clock } = harness();
  const settle = reserve(store, initial, clock(), "metrics", 60_000, 60_000);
  settle(30_000);
  assert.throws(() => settle(30_000), DataForSeoError);
  store.setMeta("dataforseo_usage_2026-11", "{");
  assert.throws(() => dfs.status(store), /账本/);
  assert.throws(() => reserve(store, initial, clock(), "backlinks", 20, 20), /账本/);
});

test("incomplete metrics are marked for review, not zero, and missing seed data never triggers a threshold decision", async () => {
  const { store, dfs } = harness(async (path) => response([{ items: path.endsWith("/bulk_ranks/live") ? [{ target: "demo.test", rank: 21 }] : [] }], 0.001));
  await dfs.configure(store, initial);
  const data = await dfs.metrics(store, ["demo.test"], "us");
  assert.equal(data.domains[0].organicTraffic, null);
  assert.equal(data.domains[0].backlinksCount, null);
  assert.deepEqual(data.domains[0].qualityFlags, ["missing_backlinks", "missing_traffic"]);
  await assert.rejects(dfs.metrics(store, ["demo.test"]), /待核实/);
  assert.equal(dfs.status(store).today.spentUsd, 0.005);
});

test("the receipt is billed even if its payload cannot be read, and invalid credentials are never echoed", async () => {
  const { store, dfs } = harness(async () => ({ status_code: 20000, cost: 0.021, tasks: [{ status_code: 20000, result: "not usable" }] }));
  await dfs.configure(store, initial);
  await assert.rejects(dfs.backlinks(store, "demo.test", 100), DataForSeoError);
  assert.equal(dfs.status(store).today.spentUsd, 0.021);
  const broken = new DataForSeo(async () => { throw new Error("fixture-credential-not-for-display"); });
  await assert.rejects(broken.configure(store, initial, true), (e) => e instanceof DataForSeoError && !e.message.includes("fixture-credential"));
});
