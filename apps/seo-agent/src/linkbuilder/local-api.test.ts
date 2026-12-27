import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { verifyLocalAgentRequest } from "../config/local-request.js";
import { getSeoDatabase } from "../db/seo-database.js";
import { browserManager } from "./browser.js";
import { GoogleSignedOutError } from "./google-auth.js";
import { linkRunner } from "./runner.js";
import { handleLinkbuilderRequest } from "./routes.js";

test("本地 HTTP 任务契约、FIFO 与 Google 恢复保护在同一隔离库中生效", async (t) => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.equal(process.env.SEO_CLOUD_ENABLED, "false");
  const db = await getSeoDatabase();
  const store = db.links;
  t.after(() => db.close());
  linkRunner.attachStoreForTest(store);
  // 仅手动认领一条合成任务检查顺序。调度器、真实浏览器和模型都不会启动。
  Object.assign(linkRunner, { tick: async () => {} });
  linkRunner.setEnabled(false);
  const server = createServer(async (req, res) => {
    const denied = verifyLocalAgentRequest(req);
    if (denied) return res.writeHead(denied.status).end();
    if (!await handleLinkbuilderRequest(req, res, new URL(req.url!, "http://127.0.0.1"))) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const request = async (path: string, body?: object, expected = 200) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/publish/${path}`, {
      redirect: "error", method: body ? "POST" : "GET", headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, expected, path + " " + (data.error ?? ""));
    return data;
  };
  // Skill 只录入来源网址，不要求已有项目，不能让导入触发外链发布或远端请求。
  const screenDisabled = process.env.PUBLISH_PRESCREEN_DISABLED;
  process.env.PUBLISH_PRESCREEN_DISABLED = "true";
  try {
    const csv = "url,extra\nhttps://intake.example.net/submit,private\nintake.example.net,other\n127.0.0.1,skip";
    const imported = await request("sites/import", { csv }, 201);
    assert.deepEqual([imported.added, imported.duplicates, imported.invalid, imported.queued], [1, 1, 1, 0]);
    assert.equal(imported.sharing, false);
    assert.equal(imported.processingDisabled, true);
    assert.doesNotMatch(JSON.stringify(imported), /private/);
    const info = await request("sites/intake.example.net");
    assert.equal(info.site.entryUrl, "https://intake.example.net/submit");
    assert.equal(info.contribution.phase, "prescreen");
    assert.equal((await request("cloud/status")).siteQueue.processing, 1);
    await request("sites/import", { urls: ["extra.example.org"], csv }, 400);
    await request("sites/import", { urls: Array(1001).fill("extra.example.org") }, 400);
    assert.equal(store.getSite("extra.example.org"), null);
    assert.equal((await request("jobs")).total, 0);
  } finally {
    if (screenDisabled == null) delete process.env.PUBLISH_PRESCREEN_DISABLED;
    else process.env.PUBLISH_PRESCREEN_DISABLED = screenDisabled;
  }
  const landingPageUrl = "https://project.example/";
  const project = await request("projects", { name: "Fixture", landingPageUrl }, 201);
  assert.ok(project.id);
  const create = (hosts: string[]) => ({
    hosts, kind: "publish", projectIds: [project.id], expectedLandingPageUrl: project.landingPageUrl,
    runWhilePaused: false, skipHuman: true, targetUrl: landingPageUrl + "landing",
  });
  const hosts = ["earlier.example", "second.example", "third.example"];
  for (const host of hosts) store.addSite("https://" + host + "/submit");
  await request("batches", { ...create(hosts), expectedLandingPageUrl: "https://wrong.example/" }, 409);
  const old = await request("batches", create(hosts.slice(0, 1)), 201);
  const batch = await request("batches", create(hosts.slice(1)), 201);
  assert.equal(batch.runningWhilePaused, false);
  assert.equal(batch.jobIds.length, 2);
  assert.equal((await request("runner/status")).bypassQueued, 0);
  const detail = await request("batches/" + batch.batch.id);
  assert.deepEqual(detail.jobIds, batch.jobIds);
  await request("batches/missing", undefined, 404);
  const jobs = await request(`jobs?jobId=${batch.jobIds[0]}&jobId=${batch.jobIds[1]}&pageSize=1`);
  assert.equal(jobs.total, 2);
  assert.equal(jobs.totalPages, 2);
  assert.equal(jobs.records.length, 1);
  assert.equal(jobs.records[0].targetUrl, landingPageUrl + "landing");
  assert.ok("linkType" in jobs.records[0]);
  const job = await request("jobs/" + jobs.records[0].id);
  assert.equal(job.job.targetUrl, jobs.records[0].targetUrl);
  assert.equal(job.job.content.skipHuman, true);
  await request("jobs?jobId=", undefined, 400);
  await request("jobs?" + Array(201).fill("jobId=test").join("&"), undefined, 400);
  const health = await request("health");
  assert.equal(health.runner.queued, 3);
  assert.equal(health.runner.queuedInRunningBatches, 3);
  assert.equal(health.cloud.enabled, false);
  assert.equal(health.dataForSeo.state, "disabled");
  assert.equal((await request("runner/status")).queued, health.runner.queued);
  await request("batches/" + batch.batch.id + "/pause", {});
  assert.equal((await request("runner/status")).queuedInRunningBatches, 1);
  assert.equal((await request("runner/status")).queued, 3);
  await request("batches/" + batch.batch.id + "/resume", {});
  const current = store.claimNextJob()!;
  assert.equal(current.id, old.jobIds[0]);
  linkRunner.setEnabled(true);
  linkRunner.handleJobError(store, current, { cancelled: false }, new GoogleSignedOutError("fixture"));
  assert.equal((await request("runner/status")).pausedKind, "google");
  let state: "unknown" | "signed_out" | "ok" = "unknown";
  t.mock.method(browserManager, "checkGoogleSession", async () => state);
  t.mock.method(browserManager, "finishManualLogin", async () => ({ ...browserManager.status(), googleSession: state, loggedIn: state === "ok" }));
  assert.equal((await request("browser/login-done", {})).resumed, false);
  assert.equal((await request("runner", { enabled: true })).enabled, false);
  state = "signed_out";
  assert.equal((await request("runner", { enabled: true })).pausedKind, "google");
  state = "ok";
  assert.equal((await request("browser/check-google", {})).googleSession, "ok");
  assert.equal((await request("runner/status")).enabled, false);
  assert.equal((await request("runner", { enabled: true })).enabled, true);
  assert.equal((await request("runner/status")).queued, 3);
  linkRunner.setEnabled(false);
});
