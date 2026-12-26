import test from "node:test";
import assert from "node:assert/strict";
import {
  classifySpaceName,
  closeSpaceSafely,
  formatManagedSpaceName,
  inspectTaskSpaces,
  type RawEgoTaskSpace,
} from "./ego-window-registry.mjs";

test("formatManagedSpaceName and classifySpaceName cover new, legacy, and external names", () => {
  const taskName = formatManagedSpaceName("task", "example.com", 3);
  assert.equal(taskName, "SEO · 任务 · example.com · #3");
  assert.deepEqual(classifySpaceName(taskName), {
    managed: true,
    kind: "task",
    label: "example.com",
    legacy: false,
  });

  const verifyName = formatManagedSpaceName("verify", "blog.test", 9);
  assert.equal(verifyName, "SEO · 核验 · blog.test · #9");
  assert.equal(classifySpaceName(verifyName).kind, "verify");

  const loginName = formatManagedSpaceName("login", "Google");
  assert.equal(loginName, "SEO · 登录 · Google");
  assert.equal(classifySpaceName(loginName).kind, "login");

  // 兼容所有历史旧标识
  assert.deepEqual(classifySpaceName("SEO · cbseguess.com · 7"), {
    managed: true,
    kind: "legacy",
    label: "cbseguess.com",
    legacy: true,
  });
  assert.deepEqual(classifySpaceName("SEO 核验 · example.org"), {
    managed: true,
    kind: "verify",
    label: "example.org",
    legacy: true,
  });
  assert.equal(classifySpaceName("SEO Google 登录").kind, "login");
  assert.equal(classifySpaceName("seo-cookie-check").kind, "probe");
  assert.equal(classifySpaceName("seo-google-check").kind, "probe");

  // 绝不误匹配外部窗口或用户窗口
  assert.equal(classifySpaceName("hub-sdk-perf live E2E smoke").managed, false);
  assert.equal(classifySpaceName("SEO优化研究").managed, false);
  assert.equal(classifySpaceName("").managed, false);
});

test("inspectTaskSpaces classifies active, waiting_human, zombie, pinned, and external spaces accurately", () => {
  const rawSpaces: RawEgoTaskSpace[] = [
    { id: 1, name: "", createdBy: "user", ownership: "user", pinned: false, recentTabTitles: ["Home"] },
    // 即使名字像 SEO 前缀，只要是用户自建窗口也绝不纳入托管
    { id: 2, name: "SEO · 任务 · manual.com · #1", createdBy: "user", ownership: "user", pinned: false },
    { id: 43, name: "hub-sdk-perf live E2E smoke", createdBy: "agent", ownership: "agentDelegatedToUser", pinned: false },
    { id: 55, name: "SEO · cbseguess.com · 7", createdBy: "agent", ownership: "agentDelegatedToUser", pinned: false },
    { id: 66, name: "SEO · 任务 · pinned.com · #2", createdBy: "agent", ownership: "agent", pinned: true },
    { id: 70, name: "SEO · 任务 · active.com · #3", createdBy: "agent", ownership: "agent", pinned: false },
    { id: 71, name: "SEO · 任务 · captcha.com · #4", createdBy: "agent", ownership: "agentDelegatedToUser", pinned: false },
  ];

  const active = new Map([
    [70, { spaceId: 70, sessionId: "ego-1", kind: "task" as const, label: "active.com", createdAt: 1000, handedOff: false }],
    [71, { spaceId: 71, sessionId: "ego-2", kind: "task" as const, label: "captcha.com", createdAt: 2000, handedOff: true }],
  ]);

  const snapshot = inspectTaskSpaces(rawSpaces, active, 5000);
  assert.deepEqual(snapshot.summary, {
    total: 7,
    managedTotal: 3,
    active: 1,
    waitingHuman: 1,
    zombie: 0,
    pinned: 1,
    external: 4,
  });

  const byId = new Map(snapshot.spaces.map((s) => [s.spaceId, s]));
  assert.equal(byId.get(1)?.status, "external");
  assert.equal(byId.get(2)?.status, "external");
  assert.equal(byId.get(2)?.managed, false);
  assert.equal(byId.get(43)?.status, "external");
  assert.equal(byId.get(55)?.status, "external");
  assert.equal(byId.get(55)?.canAutoClean, false);
  assert.equal(byId.get(66)?.status, "pinned");
  assert.equal(byId.get(66)?.canAutoClean, false);
  assert.equal(byId.get(70)?.status, "active");
  assert.equal(byId.get(70)?.ageMs, 4000);
  assert.equal(byId.get(71)?.status, "waiting_human");
});

test("只回收仍由程序控制的闲置窗口，归属未知或已交给用户的窗口只读", () => {
  const raw = ["agent", "user", "agentDelegatedToUser", undefined, "inactive"].map((ownership, id) => ({
    id, name: "SEO · 任务 · example.com · #1", createdBy: "agent", ownership,
  }));
  const { spaces, summary } = inspectTaskSpaces(raw, []);
  assert.equal(summary.zombie, 1);
  assert.equal(summary.external, 4);
  assert.deepEqual(spaces.filter((s) => s.canAutoClean || s.canClose).map((s) => s.spaceId), [0]);
});

test("自动清理遇到接管、置顶、改名或恢复活跃时安全跳过，列表出错不能当成已关闭", async () => {
  const space = { id: 17, name: "SEO · 任务 · example.com · #1", createdBy: "agent", ownership: "agent" };
  let entry: RawEgoTaskSpace = space;
  let closed = 0;
  let active = false;
  const api = {
    listTaskSpaces: async () => [entry],
    taskSpace: async () => ({ finish: async () => { closed++; entry = { ...space, ownership: "user" }; } }),
    takeOverTaskSpace: async () => assert.fail("不能接管"),
    claimTaskSpace: async () => assert.fail("不能认领"),
  };
  const options = { cleanup: { isActive: () => active }, settleWaitMs: 0 };
  for (const patch of [{ ownership: "user" }, { ownership: "agentDelegatedToUser" }, { pinned: true }, { name: "Other" }]) {
    entry = { ...space, ...patch };
    await assert.rejects(closeSpaceSafely(17, api, options), /受保护/);
  }
  entry = space;
  active = true;
  await assert.rejects(closeSpaceSafely(17, api, options), /受保护/);
  assert.equal(closed, 0);
  active = false;
  await assert.rejects(closeSpaceSafely(17, api, options), /受保护/);
  assert.equal(closed, 1, "第一次关闭后用户接管，不能再兜底关闭");
  await assert.rejects(closeSpaceSafely(17, {
    ...api, listTaskSpaces: async () => { throw new Error("timeout"); },
  }, options), /timeout/);
});

test("closeSpaceSafely takes over delegated spaces, claims user-owned agent spaces, and refuses user-created spaces", async () => {
  const live = new Map<number, RawEgoTaskSpace>([
    [55, { id: 55, name: "SEO · cbseguess.com · 7", createdBy: "agent", ownership: "agentDelegatedToUser" }],
    [56, { id: 56, name: "SEO · old.com · 8", createdBy: "agent", ownership: "user" }],
    [1, { id: 1, name: "", createdBy: "user", ownership: "user" }],
  ]);
  const calls: string[] = [];

  const makeTask = (id: number) => ({
    finish: async () => {
      calls.push(`finish:${id}`);
      live.delete(id);
    },
    tabs: async () => [],
    page: () => ({ close: async () => undefined }),
  });

  const api = {
    listTaskSpaces: async () => [...live.values()],
    taskSpace: async (id: number) => { calls.push(`taskSpace:${id}`); return makeTask(id); },
    takeOverTaskSpace: async (id: number) => { calls.push(`takeOver:${id}`); return makeTask(id); },
    claimTaskSpace: async (id: number) => { calls.push(`claim:${id}`); return makeTask(id); },
  };

  // 移交用户的僵尸窗口：必须先 takeOver 再 finish
  const res55 = await closeSpaceSafely(55, api);
  assert.equal(res55.closed, true);
  assert.deepEqual(calls.slice(0, 2), ["takeOver:55", "finish:55"]);

  // 被用户接管的 agent 窗口：必须先 claim 再 finish
  const res56 = await closeSpaceSafely(56, api);
  assert.equal(res56.closed, true);
  assert.deepEqual(calls.slice(2, 4), ["claim:56", "finish:56"]);

  // 用户自建窗口：直接拒绝，绝不调用任何接管或关闭
  const res1 = await closeSpaceSafely(1, api);
  assert.equal(res1.closed, false);
  assert.match(res1.reason ?? "", /拒绝关闭/);
  assert.equal(live.has(1), true);
});

test("closeSpaceSafely retries closing stray agent tabs and reports protected user tabs", async () => {
  let exists = true;
  let tabClosed = false;
  const api = {
    listTaskSpaces: async () => (exists ? [{ id: 88, name: "SEO · retry.com · 1", createdBy: "agent", ownership: "agent" }] : []),
    taskSpace: async () => ({
      finish: async () => {
        if (tabClosed) exists = false;
      },
      tabs: async () => [{ label: "p2", openedBy: "agent" }],
      page: () => ({
        close: async () => {
          tabClosed = true;
        },
      }),
    }),
    takeOverTaskSpace: async () => { throw new Error("unexpected"); },
    claimTaskSpace: async () => { throw new Error("unexpected"); },
  };

  const retried = await closeSpaceSafely(88, api, { settleWaitMs: 0 });
  assert.equal(retried.closed, true);
  assert.equal(retried.retried, true);

  // 含受保护用户标签页时，不假装关闭成功
  const stuckApi = {
    listTaskSpaces: async () => [{ id: 89, name: "SEO · stuck.com · 2", createdBy: "agent", ownership: "agent" }],
    taskSpace: async () => ({
      finish: async () => undefined,
      tabs: async () => [{ label: "p1", openedBy: "user" }],
      page: () => ({ close: async () => undefined }),
    }),
    takeOverTaskSpace: async () => { throw new Error("unexpected"); },
    claimTaskSpace: async () => { throw new Error("unexpected"); },
  };

  const stuck = await closeSpaceSafely(89, stuckApi, { settleWaitMs: 0 });
  assert.equal(stuck.closed, false);
  assert.match(stuck.reason ?? "", /受保护/);
});
