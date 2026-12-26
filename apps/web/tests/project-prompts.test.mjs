import assert from "node:assert/strict";
import test from "node:test";
import { copyProjectPrompt, makeProjectPrompt, resolveProjectPromptEnvironment } from "../runtime/project-prompts.mjs";
import { buildLocalSkill } from "../runtime/local-skill.mjs";
import { readWorkspaceRoute } from "../src/lib/workspace-route.ts";

const local = { mode: "local", serverOrigin: "http://127.0.0.1:31297" };
const cloud = { mode: "cloud", serverOrigin: "https://lazydr.com", workspaceOrigin: "https://app.lazydr.com", mcpUrl: "https://lazydr.com/mcp" };
const localOptions = { local: true, currentOrigin: local.serverOrigin, expectedApiOrigin: "" };
const cloudOptions = { local: false, currentOrigin: cloud.workspaceOrigin, expectedApiOrigin: cloud.serverOrigin };
const env = resolveProjectPromptEnvironment(local, localOptions);
assert.ok(env);

test("copying a local create prompt keeps port, uses the guarded HTTP API, and does not create a task", async () => {
  const prompt = makeProjectPrompt(env, { kind: "create" });
  const writes = [];
  assert.equal(await copyProjectPrompt({ writeText: async (text) => writes.push(text) }, prompt), "copied");
  assert.deepEqual(writes, [prompt]);
  assert.match(prompt, /http:\/\/127\.0\.0\.1:31297\/skill\.md/);
  assert.match(prompt, /GET http:\/\/127\.0\.0\.1:31297\/api\/auth\/me/);
  assert.match(prompt, /POST http:\/\/127\.0\.0\.1:31297\/api\/publish\/projects/);
  assert.match(prompt, /mode=local、role=admin/);
  assert.match(prompt, /已核实来自本仓库、端口匹配的本机 seo-tools stdio MCP/);
  assert.match(prompt, /不调用远程或未核实的 MCP/);
  assert.match(prompt, /不跟随重定向/);
  assert.ok(prompt.indexOf("/api/auth/me") < prompt.indexOf("/skill.md"));
  assert.match(prompt, /name 和 landingPageUrl/);
  assert.match(prompt, /写入结果不明时先重新查询/);
  assert.match(prompt, /只保存项目资料/);
  assert.doesNotMatch(prompt, /:4111|Bearer|https:\/\/lazydr\.com|create_batch|\/api\/auth\/device\//);
  assert.match(buildLocalSkill(local.serverOrigin), /## 新建一个项目[\s\S]+HTTP\(S\)/);
});

test("clipboard fallback does not announce success and preserves the original text", async () => {
  const prompt = makeProjectPrompt(env, { kind: "create" });
  assert.equal(await copyProjectPrompt(undefined, prompt), "manual");
  assert.equal(await copyProjectPrompt({ writeText: async (text) => {
    assert.equal(text, prompt);
    throw Error("permission denied");
  } }, prompt), "manual");
  await assert.rejects(copyProjectPrompt({ writeText: assert.fail }, ""));
});

test("cloud create prompt uses only the configured workspace and authenticated MCP with concrete tools", () => {
  const cloudEnv = resolveProjectPromptEnvironment(cloud, cloudOptions);
  const prompt = makeProjectPrompt(cloudEnv, { kind: "create" });
  assert.match(prompt, /https:\/\/app\.lazydr\.com/);
  assert.match(prompt, /https:\/\/lazydr\.com\/mcp/);
  assert.match(prompt, /官方 OAuth/);
  assert.match(prompt, /list_projects/);
  assert.match(prompt, /create_project/);
  assert.doesNotMatch(prompt, /127\.0\.0\.1|Bearer |ebk_|mcp_[a-z0-9]+|\/api\/publish\/projects|create_batch/u);
});

test("contextual report stays read-only and links to the project's actual route", () => {
  const projectId = "project_a1";
  const options = { kind: "report", projectId };
  const localPrompt = makeProjectPrompt(env, options);
  assert.match(localPrompt, /GET http:\/\/127\.0\.0\.1:31297\/api\/publish\/projects\/project_a1\/overview/);
  assert.doesNotMatch(localPrompt, /create_project|\bPOST\b|\bPATCH\b/);
  const link = localPrompt.match(/工作台：(http[^\n]+)/)?.[1];
  assert.ok(link);
  assert.deepEqual(readWorkspaceRoute(new URL(link).searchParams), { section: "publish", projectId, tab: "projects", batchId: undefined });
  const onlinePrompt = makeProjectPrompt(resolveProjectPromptEnvironment(cloud, cloudOptions), options);
  assert.match(onlinePrompt, /list_jobs/);
  assert.match(onlinePrompt, /pageSize=1，读取每次返回的 total/);
  assert.match(onlinePrompt, /project_a1/);
  assert.match(onlinePrompt, /不要创建、提交、重试或修改/);
  assert.throws(() => makeProjectPrompt(env, { kind: "report", projectId: "../another" }));
});

test("mismatching origins, missing modes and credentials do not produce a prompt target", () => {
  assert.equal(resolveProjectPromptEnvironment(cloud, localOptions), null);
  assert.equal(resolveProjectPromptEnvironment(local, cloudOptions), null);
  assert.equal(resolveProjectPromptEnvironment({ ...local, serverOrigin: "http://127.0.0.1:4111" }, localOptions), null);
  assert.equal(resolveProjectPromptEnvironment({ ...local, serverOrigin: "http://u:p@127.0.0.1:31297" }, localOptions), null);
  assert.equal(resolveProjectPromptEnvironment({ ...cloud, mcpUrl: "https://other.invalid/mcp" }, cloudOptions), null);
  assert.equal(resolveProjectPromptEnvironment({ ...cloud, workspaceOrigin: "http://localhost:3100" }, cloudOptions), null);
  assert.equal(resolveProjectPromptEnvironment({ ...cloud, serverOrigin: "https://staging.example", mcpUrl: "https://staging.example/mcp" }, cloudOptions), null);
  assert.ok(resolveProjectPromptEnvironment({ serverOrigin: cloud.serverOrigin, mcpUrl: cloud.mcpUrl }, cloudOptions));
  assert.equal(resolveProjectPromptEnvironment({ serverOrigin: cloud.serverOrigin, mcpUrl: cloud.mcpUrl },
    { ...cloudOptions, currentOrigin: "https://some-other-host.example" }), null);
});

test("本机提示词拒绝省略端口和受保护端口", () => {
  for (const serverOrigin of ["http://localhost", "http://127.0.0.1:443"]) {
    assert.equal(resolveProjectPromptEnvironment({ mode: "local", serverOrigin }, { ...localOptions, currentOrigin: serverOrigin }), null);
  }
});
