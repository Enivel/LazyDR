import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EgoBrowserManager } from "./ego-browser.js";
import { closeSpaceSafely, inspectTaskSpaces } from "./ego-window-registry.mjs";

type Worker = {
  running: boolean;
  call(method: string): Promise<{ records: { spaceId: number }[]; creating?: boolean }>;
};

function setup(results: (number | Error)[], workers: Worker[] = []) {
  const calls: { method: string; params: unknown }[] = [];
  let candidateId = 40;
  const bridge = {
    running: true,
    async call(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "spaces.list" && !("extraActive" in params)) {
        // 多进程清理先取快照，每轮变化的 ID 用于确认没有复用上次候选集。
        return inspectTaskSpaces([
          { id: ++candidateId, name: "SEO · 任务 · example.com · #1", createdBy: "agent", ownership: "agent" },
        ], []);
      }
      const snapshot = inspectTaskSpaces([], []);
      if (method === "spaces.list") return snapshot;
      assert.equal(method, "spaces.cleanup");
      const cleaned = results.shift();
      if (cleaned instanceof Error) throw cleaned;
      assert.ok(cleaned !== undefined, "意外的额外清理请求");
      return { ...snapshot, skipped: false, cleaned, failed: [] };
    },
  };
  const manager = new EgoBrowserManager();
  // 仅替换当前实例的通信端，测试期间不启动 Ego 进程。
  Object.assign(manager, { bridge, workers });
  return { manager, calls };
}

test("清理成功后各轮独立执行，累计值只计入当轮实际关闭的窗口", async () => {
  const { manager, calls } = setup([2, 0, 3]);
  for (const [cleaned, total] of [[2, 2], [0, 2], [3, 5]]) {
    const result = await manager.cleanupZombieSpaces();
    assert.equal(result.cleaned, cleaned);
    assert.equal(result.autoCleanup.lastCleanedCount, cleaned);
    assert.equal(result.autoCleanup.totalCleanedCount, total);
  }
  assert.equal(calls.length, 3);
});

test("清理请求失败后可重试，成功后清除错误", async () => {
  const { manager, calls } = setup([new Error("bridge timeout"), 2]);
  await assert.rejects(manager.cleanupZombieSpaces(), /bridge timeout/);
  assert.equal((await manager.listSpaces()).autoCleanup.lastError, "bridge timeout");
  const result = await manager.cleanupZombieSpaces();
  assert.equal(result.autoCleanup.lastError, null);
  assert.equal(result.autoCleanup.totalCleanedCount, 2);
  assert.deepEqual(calls.map((call) => call.method), ["spaces.cleanup", "spaces.list", "spaces.cleanup"]);
});

test("并发清理共享同一轮结果，结束后的请求开启新一轮", async () => {
  const { manager, calls } = setup([3, 1]);
  const results = await Promise.all(Array.from({ length: 3 }, () => manager.cleanupZombieSpaces()));
  assert.equal(calls.length, 1);
  assert.deepEqual(results.map((r) => r.cleaned), [3, 3, 3]);
  assert.equal(manager.status().spaces?.totalCleaned, 3);
  assert.equal((await manager.cleanupZombieSpaces()).autoCleanup.totalCleanedCount, 4);
  assert.equal(calls.length, 2);
});

test("控制进程汇报不全时暂停清理和列表，恢复后两者均保护在用窗口", async () => {
  let responsive = false;
  const { manager, calls } = setup([1], [
    { running: true, async call() { return { records: [{ spaceId: 7 }] }; } },
    {
      running: true,
      async call(method) {
        assert.equal(method, "spaces.active");
        if (!responsive) throw new Error("worker timeout");
        return { records: [{ spaceId: 9 }] };
      },
    },
  ]);
  await assert.rejects(manager.cleanupZombieSpaces(), /未上报/);
  await assert.rejects(manager.listSpaces(), /未上报/);
  const snapshotRequest = { method: "spaces.list", params: {} };
  assert.deepEqual(calls, [snapshotRequest]);

  responsive = true;
  const result = await manager.cleanupZombieSpaces();
  assert.equal(result.autoCleanup.lastError, null);
  assert.equal((await manager.listSpaces()).autoCleanup.totalCleanedCount, 1);
  const extraActive = [{ spaceId: 7 }, { spaceId: 9 }];
  assert.deepEqual(calls, [
    snapshotRequest,
    snapshotRequest,
    { method: "spaces.cleanup", params: { includePinned: false, waitForCreating: false, extraActive, candidateIds: [42] } },
    { method: "spaces.list", params: { extraActive } },
  ]);
});

test("控制进程正在创建窗口时跳过清理，下一轮使用新快照", async () => {
  let creating = true;
  const { manager, calls } = setup([1], [
    { running: true, async call() { return { records: [], creating }; } },
  ]);
  await assert.rejects(manager.cleanupZombieSpaces(), /创建/);
  assert.deepEqual(calls, [{ method: "spaces.list", params: {} }]);

  creating = false;
  assert.equal((await manager.cleanupZombieSpaces()).cleaned, 1);
  assert.deepEqual(calls.slice(1), [
    { method: "spaces.list", params: {} },
    { method: "spaces.cleanup", params: { includePinned: false, waitForCreating: false, extraActive: [], candidateIds: [42] } },
  ]);
});

test("桥接清理只关前后两次都闲置的候选窗口，保护新开、在用、置顶和用户接管的窗口", async () => {
  const src = readFileSync(new URL("./ego-bridge-script.mjs", import.meta.url), "utf8");
  const code = src.slice(src.indexOf('async "spaces.cleanup"'), src.indexOf('async "spaces.close"'));
  const live = new Set([1, 2, 3, 4, 5, 6, 7]);
  const list = async () => Array.from(live, (id) => ({
    id, createdBy: "agent", name: "SEO · 任务 · example.com · #" + id, pinned: id === 4,
    ownership: id === 5 ? "user" : id === 6 ? "agentDelegatedToUser" : "agent",
  }));
  const api = {
    listTaskSpaces: list,
    taskSpace: async (id: number) => ({ finish: async () => { live.delete(id); } }),
  };
  const active = (extra: { spaceId: number }[]) => new Map([{ spaceId: 7 }, ...extra].map((r) => [r.spaceId, r]));
  const cleanup = new Function("listTaskSpaces", "inspectTaskSpaces", "activeRecordsWith", "closeSpaceSafely", "egoSpaceApi",
    'const creatingSpacesCount = 0; return ({' + code + '})["spaces.cleanup"];')(
      list, inspectTaskSpaces, active, closeSpaceSafely, api,
    );
  const result = await cleanup({ candidateIds: [1, 2, 4, 5, 6, 7], extraActive: [{ spaceId: 2 }] });
  assert.equal(result.cleaned, 1);
  assert.deepEqual(result.failed, []);
  assert.deepEqual([...live], [2, 3, 4, 5, 6, 7]);
});
