import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

test("指定内页时桥接核验要求路径、查询参数和锚点一致，仍支持站内转跳和原有域名匹配", async () => {
  const src = readFileSync(resolve(here, "ego-bridge-script.mjs"), "utf8");
  const code = src.slice(src.indexOf("function normalizeHostname("), src.indexOf("function squashText("))
    + src.slice(src.indexOf("async function findLinkInPage("), src.indexOf("async function captureCompressedScreenshot("));
  const findLink = new Function("listChildFrames", code + ";return findLinkInPage;")(() => []);
  const target = "https://zeta.example/docs?lang=en#intro";
  const find = async (href: string, exact = true, visible = true) => {
    const anchor = { href, closest: () => null, getAttribute: () => null, getClientRects: () => visible ? [{}] : [] };
    const doc = { querySelectorAll: (selector: string) => selector === "a[href]" ? [anchor] : [] };
    const page = {
      evaluate: async (expr: string) => new Function("document", "location", "getComputedStyle", "return " + expr)(
        doc, { href: "https://dir.example/" }, () => ({ visibility: "visible" }),
      ),
    };
    return findLink(page, target, exact);
  };
  assert.equal(await find("https://zeta.example/"), null);
  assert.equal(await find("https://zeta.example/docs?lang=fr#intro"), null);
  assert.equal(await find("https://zeta.example/docs?lang=en#other"), null);
  assert.equal(await find(target, true, false), null);
  assert.ok(await find("https://www.zeta.example/docs/?utm=campaign&lang=en#intro"));
  assert.ok(await find("https://dir.example/go?target=" + encodeURIComponent(target)));
  assert.ok(await find("https://zeta.example/", false));
});

test("all evaluated template-literal scripts in ego-bridge-script.mjs are syntactically valid after interpolation", () => {
  const src = readFileSync(resolve(here, "ego-bridge-script.mjs"), "utf8");
  const re = /const (\w+(?:Code|Script)) = `([\s\S]*?)`;/g;
  const matched: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const [, name, raw] = m;
    matched.push(name);
    const safe = raw.replace(/\$\{[^}]+\}/g, '"dummy"');
    const evaluated = eval("`" + safe + "`") as string;
    assert.doesNotThrow(
      () => new Function(`(() => { ${evaluated} })()`),
      `${name} should evaluate to syntactically valid browser JS`,
    );
  }
  assert.ok(matched.includes("findScript"), "findScript must be checked");
});

test("本地和云端订阅都能收到首帧，最后一个订阅退出后释放采集", async () => {
  const src = readFileSync(resolve(here, "ego-bridge-script.mjs"), "utf8");
  const code = src.slice(src.indexOf("const encodeBinaryLiveFrame ="), src.indexOf("const buildLocalLiveHeaders ="));
  const sessions = new Map([["a", { lastTabSyncAt: Date.now() }]]);
  const page = { cdp: async () => ({ data: Buffer.from("jpeg").toString("base64") }) };
  const start = new Function("sessions", "activePage", "WebSocket", "stopRequested", "setTimeout",
    code + ";return { liveHubs, addLocalLiveSub, setCloudLiveSub, removeCloudLiveSub };");
  const { liveHubs, addLocalLiveSub, setCloudLiveSub, removeCloudLiveSub } =
    start(sessions, () => page, { OPEN: 1 }, false, () => {});
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  let local = 0;
  let cloud = 0;
  const res = { write: (buf: Buffer) => { if (String(buf) === "jpeg") local++; }, writableLength: 0 };
  const ws = { readyState: 1, bufferedAmount: 0, send: (buf: Buffer) => { if (buf.subarray(-4).toString() === "jpeg") cloud++; } };
  const detach = addLocalLiveSub("a", res, true);
  await wait();
  assert.equal(local, 1);
  setCloudLiveSub(ws, "a");
  assert.equal(cloud, 1);
  detach();
  assert.equal(liveHubs.size, 1);
  removeCloudLiveSub(ws, "a");
  assert.equal(liveHubs.size, 0);
  setCloudLiveSub(ws, "a");
  await wait();
  assert.equal(cloud, 2);
  detach();
  assert.equal(liveHubs.size, 1, "旧请求的重复关闭事件不得删除新订阅");
  removeCloudLiveSub(ws, "a");
  assert.equal(liveHubs.size, 0);
});
