import test from "node:test";
import assert from "node:assert/strict";
import { PUBLISH_TABS, readWorkspaceRoute, writeWorkspaceRoute } from "../src/lib/workspace-route.ts";

const parse = search => readWorkspaceRoute(new URLSearchParams(search));

test("概览只显示看板，旧子页链接保留项目并迁入发布模块", () => {
  for (const prefix of ["", "tab=dashboard&", "tab=stats&"]) {
    assert.equal(parse(prefix + "view=overview").section, "dashboard");
    for (const view of ["pending", "feed", "attention"]) {
      const route = parse(prefix + "project=p&view=" + view);
      assert.equal(route.section, "publish");
      assert.equal(route.tab, view);
      assert.equal(route.projectId, "p");
    }
  }
});

test("五个发布页面都能在全部和单项目之间往返，切出任务页清除批次", () => {
  for (const projectId of [null, "p"]) {
    for (const { id: tab } of PUBLISH_TABS) {
      const params = new URLSearchParams("embedded=1&batch=old&project=other");
      const route = { section: "publish", projectId, tab, batchId: tab === "progress" ? "b1" : undefined };
      writeWorkspaceRoute(params, route);
      assert.deepEqual(readWorkspaceRoute(params), route);
      assert.equal(params.get("embedded"), "1");
      assert.equal(params.get("batch"), route.batchId ?? null);
    }
  }
});

test("原单项目链接保留外链成果，全部项目使用发布明细", () => {
  assert.equal(parse("tab=publish&project=p").tab, "results");
  assert.equal(parse("tab=publish&view=results").tab, "feed");
  assert.equal(parse("tab=publish").tab, "projects");
  assert.equal(parse("tab=library&view=feed").section, "library");
  assert.equal(parse("tab=discover").section, "dashboard");
  const params = new URLSearchParams("tab=publish&project=p&view=progress&batch=b");
  writeWorkspaceRoute(params, { section: "dashboard", tab: "projects", projectId: "p" });
  assert.equal(params.toString(), "project=p");
});
