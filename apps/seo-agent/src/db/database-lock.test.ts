import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import initSqlJs from "sql.js";
import { DatabaseLockedError, SeoDatabase } from "./seo-database.js";

const require = createRequire(import.meta.url);
const SQL = await initSqlJs({ locateFile: () => require.resolve("sql.js/dist/sql-wasm.wasm") });
const sitesIn = (file: string) => {
  const db = new SQL.Database(readFileSync(file));
  const rows = db.exec("SELECT source_host FROM lb_sites ORDER BY source_host")[0]?.values.flat() ?? [];
  db.close();
  return rows;
};

test("sql.js writes are coalesced, flushed on demand, and only one process may own the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-db-"));
  const file = join(dir, "t.sqlite");
  const prev = { ...process.env };
  process.env.SEO_AGENT_SQLITE_DRIVER = "sqljs";
  process.env.SEO_AGENT_DB_PATH = file;
  process.env.SEO_AGENT_PERSIST_DELAY_MS = "60000"; // timer never fires inside the test: only explicit flushes write
  try {
    const db = await SeoDatabase.open();
    assert.ok(existsSync(`${file}.lock`), "lock file created");
    const before = statSync(file).mtimeMs;
    for (let i = 0; i < 20; i++) db.links.addSite(`https://site${i}.example.com/`);
    assert.equal(statSync(file).mtimeMs, before, "20 changes did not each rewrite the file");
    assert.deepEqual(sitesIn(file), [], "nothing on disk yet");
    db.flush();
    assert.equal(sitesIn(file).length, 20, "flush writes everything at once");

    db.links.addSite("https://late.example.com/");
    db.close();
    assert.ok(sitesIn(file).includes("late.example.com"), "close flushes pending changes");
    assert.equal(existsSync(`${file}.lock`), false, "lock released");

    writeFileSync(`${file}.lock`, String(process.ppid)); // another live process owns the file
    await assert.rejects(() => SeoDatabase.open(), (error) => error instanceof DatabaseLockedError && new RegExp(`pid ${process.ppid}`).test(error.message), "a second owner is refused");

    writeFileSync(`${file}.lock`, "999999"); // a lock left behind by a process that no longer exists
    const again = await SeoDatabase.open();
    assert.ok(again, "a stale lock is taken over");
    again.close();
  } finally {
    for (const key of ["SEO_AGENT_SQLITE_DRIVER", "SEO_AGENT_DB_PATH", "SEO_AGENT_PERSIST_DELAY_MS"]) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
