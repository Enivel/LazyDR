import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { buildLocalSetupPrompt, buildLocalSkill } from "../apps/web/runtime/local-skill.mjs";
import { dataForSeoReadiness, toolPath } from "../apps/seo-agent/src/config/local-tools.mjs";
import { agentEnvironment, describePlan, localPorts, preflight, requireNode24, root } from "./local-runtime.mjs";

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "lazydr-fixture-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("Node 24 绝对路径在无交互式 PATH 时仍优先，两端端口独立", () => {
  assert.equal(toolPath({ PATH: "/fixture:/bin" }, "/mock").split(delimiter)[0], dirname(process.execPath));
  assert.throws(() => requireNode24("23.6.1"), /24/);
  assert.doesNotThrow(() => requireNode24("24.0.0"));
  for (const value of ["", "-1", "65536", "0xCAFE", "1e4", "4111"]) assert.throws(() => localPorts({ SEO_LOCAL_WEB_PORT: value }));
  assert.deepEqual(localPorts({}), { webPort: 3100, agentPort: 4111 });
});

test("新库自检不建库，环境覆盖顺序与运行时一致，未知和运行锁不误报", async (t) => {
  const dir = sandbox(t);
  const fresh = await preflight({}, dir, dir);
  assert.equal(fresh.database, "new");
  assert.equal(fresh.runner, true);
  assert.equal(fresh.cloud, true);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, ".env"), "SEO_CLOUD_ENABLED=true\nPUBLISH_RUNNER_ENABLED=false");
  writeFileSync(join(dir, ".env.local"), "PUBLISH_RUNNER_ENABLED=false");
  const env = agentEnvironment({ SEO_CLOUD_ENABLED: "false", PUBLISH_RUNNER_ENABLED: "true" }, dir);
  const off = await preflight(env, dir, dir);
  assert.equal(off.runner, false);
  assert.equal(off.cloud, false);
  const db = join(dir, "broken.sqlite");
  writeFileSync(db, "invalid sql fixture");
  const withFile = { ...env, SEO_AGENT_DB_PATH: db };
  assert.equal((await preflight(withFile, dir, dir)).database, "unreadable");
  writeFileSync(db + ".lock", "");
  assert.equal((await preflight(withFile, dir, dir)).database, "busy");
  assert.equal(readFileSync(db, "utf8"), "invalid sql fixture");
});

test("只读统计旧库的可执行、已放行与中断任务，保存设置优先，不回显明细和凭据", async (t) => {
  const dir = sandbox(t);
  const file = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE lb_meta(key TEXT, value TEXT);
    INSERT INTO lb_meta VALUES ('runner_enabled','0'),('cloud_sync_enabled','1'),('cloud_node_id','private-fixture-device'),
      ('runner_bypass_job_ids','["private-fixture-job","stale"]'),
      ('model.config','{"apiKey":"private-fixture-key"}'),
      ('dataforseo_config','{"enabled":true,"source":"cli","encrypted":null}');
    CREATE TABLE lb_jobs(id TEXT, batch_id TEXT, status TEXT);
    CREATE TABLE lb_batches(id TEXT, status TEXT);
    INSERT INTO lb_batches VALUES ('b','running'),('p','paused');
    INSERT INTO lb_jobs VALUES ('private-fixture-job','b','queued'),('two','b','queued'),('three','p','queued'),('other','b','running'),('past','p','live');`);
  db.close();
  const before = readFileSync(file);
  const plan = await preflight({ SEO_AGENT_DB_PATH: file, PUBLISH_RUNNER_ENABLED: "true", SEO_CLOUD_ENABLED: "false" }, dir, dir);
  assert.equal(plan.runner, false);
  assert.equal(plan.cloud, true);
  assert.equal(plan.runnerSource, "数据库");
  assert.equal(plan.cloudSource, "数据库");
  assert.equal(plan.legacyDevice, true);
  assert.equal(plan.model, true);
  assert.equal(plan.dataForSeo.enabled, true);
  assert.deepEqual({ ...plan.queue }, { queued: 3, runnable: 2, bypass: 1, interrupted: 1 });
  assert.doesNotMatch(JSON.stringify([plan, describePlan(plan)]), /private-fixture/);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ["fixture.sqlite"]);
});

test("DataForSEO 区分未安装、CLI 未核实、凭据来源与手动凭据，不读取或执行 CLI", (t) => {
  const dir = sandbox(t);
  const cli = { enabled: true, source: "cli", hasCredentials: false };
  const check = (config, env = {}) => dataForSeoReadiness(config, env, dir, dir);
  assert.equal(check(cli).state, "cli_missing");
  writeFileSync(join(dir, "dataforseo"), "must not execute", { mode: 0o700 });
  assert.equal(check(cli).state, "cli_unverified");
  assert.equal(check({ ...cli, source: "manual" }).state, "manual_missing");
  assert.equal(check({ ...cli, source: "manual", hasCredentials: true }).state, "saved");
  const value = check(cli, { DATAFORSEO_LOGIN: "private-fixture", DATAFORSEO_PASSWORD: "private-fixture" });
  assert.equal(value.state, "cli_detected");
  assert.doesNotMatch(JSON.stringify(value), /private-fixture/);
  mkdirSync(join(dir, ".config/dataforseo"), { recursive: true });
  writeFileSync(join(dir, ".config/dataforseo/env"), "must not parse", { mode: 0o600 });
  assert.equal(check(cli).state, "cli_detected");
});

test("本机 Skill 从同一文件生成，互换端口也不会串线。安装仅写隔离 HOME，保留自定义内容", (t) => {
  const home = sandbox(t);
  const source = readFileSync(join(root, "skills/lazydr/SKILL.md"), "utf8");
  assert.equal(buildLocalSkill("http://127.0.0.1:3100"), source);
  const prompt = buildLocalSetupPrompt("http://localhost:4141");
  assert.ok(prompt.includes("/api/auth/me") && prompt.indexOf("/api/auth/me") < prompt.indexOf("/skill.md"));
  const expected = buildLocalSkill("http://127.0.0.1:4111", 3100);
  assert.ok(expected.includes("http://127.0.0.1:4111/api/auth/me") && expected.includes("http://127.0.0.1:3100`，端口"));
  const install = () => spawnSync(process.execPath, [join(root, "scripts/install-skill.mjs")], {
    encoding: "utf8", cwd: home, env: { HOME: home, SEO_LOCAL_WEB_PORT: "4111", SEO_LOCAL_AGENT_PORT: "3100" },
  });
  const target = join(home, ".agents/skills/lazydr/SKILL.md");
  assert.equal(install().status, 0);
  assert.equal(readFileSync(target, "utf8"), expected);
  assert.equal(statSync(target).mode & 0o077, 0);
  assert.equal(install().status, 0);
  writeFileSync(target, "custom");
  assert.equal(install().status, 2);
  assert.equal(readFileSync(target, "utf8"), "custom");
  rmSync(target);
  const other = join(home, "other");
  writeFileSync(other, "custom");
  symlinkSync(other, target);
  assert.notEqual(install().status, 0);
  assert.equal(readFileSync(other, "utf8"), "custom");
});
