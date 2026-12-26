import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseLockedError, SeoDatabase } from "./seo-database.js";

test("SeoDatabase opens with NativeSqliteAdapter (WAL), runs full migrations & LinkStore transactions, and writes fast", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-native-wal-"));
  const dbPath = join(dir, "test.sqlite");
  const prevPath = process.env.SEO_AGENT_DB_PATH;
  const prevDriver = process.env.SEO_AGENT_SQLITE_DRIVER;
  process.env.SEO_AGENT_DB_PATH = dbPath;
  process.env.SEO_AGENT_SQLITE_DRIVER = "native";
  let seoDb: SeoDatabase | null = null;
  try {
    seoDb = await SeoDatabase.open();
    assert.equal(seoDb.driver, "native");
    assert.equal(seoDb.storageStats().journalMode, "wal");

    const store = seoDb.links;
    const p = store.saveProject(null, { name: "FastProj", landingPageUrl: "https://fast.example.com" });
    store.addSite("https://dir1.example.com/submit");
    store.applySiteReport("dir1.example.com", { status: "workable", linkType: "目录站收录" });
    const batch = store.createBatch({ name: "wal-test", kind: "publish", hosts: ["dir1.example.com"], projectIds: [p.id] });
    const claimed = store.claimNextJob();
    assert.equal(claimed?.sourceHost, "dir1.example.com");
    assert.equal(batch.created, 1);

    // 基准校验：500 次事件写入应在 1.5 秒内完成（不再全库导出）
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) {
      store.addEvent(claimed!.id, `event-${i}`);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1500, `500 WAL writes should finish well under 1.5s, got ${elapsedMs.toFixed(1)}ms`);
    assert.ok(store.listEvents(claimed!.id).length >= 500);
    assert.ok(seoDb.storageStats().writes >= 500);
    seoDb.close();
    seoDb = null;
    writeFileSync(`${dbPath}.lock`, String(process.ppid));
    await assert.rejects(() => SeoDatabase.open(), DatabaseLockedError);
    writeFileSync(`${dbPath}.lock`, "999999");
    seoDb = await SeoDatabase.open();
    assert.equal(seoDb.links.getJob(claimed!.id)?.status, "running");
    assert.ok(seoDb.links.listEvents(claimed!.id).length >= 500);
  } finally {
    seoDb?.close();
    if (prevPath === undefined) delete process.env.SEO_AGENT_DB_PATH;
    else process.env.SEO_AGENT_DB_PATH = prevPath;
    if (prevDriver === undefined) delete process.env.SEO_AGENT_SQLITE_DRIVER;
    else process.env.SEO_AGENT_SQLITE_DRIVER = prevDriver;
    rmSync(dir, { recursive: true, force: true });
  }
});
