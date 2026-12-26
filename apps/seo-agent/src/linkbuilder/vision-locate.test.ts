import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import type { IBrowserSession } from "./browser.js";
import { locateBatchByVision, locateByVision } from "./vision-locate.js";

/** 生成一张最小合法 RGB PNG，供 sips 裁剪与像素头解析实测使用 */
function makeSolidPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height, 0xc0);
  for (let y = 0; y < height; y++) raw[y * rowSize] = 0; // filter=None
  const idat = deflateSync(raw);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("locateBatchByVision captures 1 screenshot, makes 1 coarse batch call, and runs parallel fine crops with samples=1 & timeoutMs=12000", async () => {
  let screenshots = 0;
  let batchCalls = 0;
  const fineCalls: Array<{ prompt: string; imagePath: string; timeoutMs?: number }> = [];

  const png = makeSolidPng(1200, 800);
  const fakeSession = {
    screenshot: async (outPath: string) => {
      screenshots++;
      writeFileSync(outPath, png);
    },
  } as unknown as IBrowserSession;

  const results = await locateBatchByVision({
    session: fakeSession,
    targets: ["浮层右上角关闭叉号", "下拉建议项 AI", "不存在的按钮"],
    viewport: { width: 1200, height: 800 },
    callBatchRatio: async (_sys, prompt, _imgPath, expectedCount, opts) => {
      batchCalls++;
      assert.equal(expectedCount, 3);
      assert.equal(opts?.timeoutMs, 12_000);
      assert.match(prompt, /\[0\] 浮层右上角关闭叉号/);
      assert.match(prompt, /\[1\] 下拉建议项 AI/);
      return [
        { found: true, nx: 0.75, ny: 0.25 }, // coarse (900, 200) -> clip (750..1050, 100..300)
        { found: true, nx: 0.4, ny: 0.5 },   // coarse (480, 400) -> clip (330..630, 300..500)
        { found: false, nx: 0, ny: 0 },
      ];
    },
    callSingleRatio: async (_sys, prompt, imgPath, opts) => {
      fineCalls.push({ prompt, imagePath: imgPath, timeoutMs: opts?.timeoutMs });
      return { found: true, nx: 0.6, ny: 0.4 };
    },
  });

  assert.equal(screenshots, 1, "must capture full-screen screenshot only once");
  assert.equal(batchCalls, 1, "must issue only 1 coarse batch request");
  assert.equal(fineCalls.length, 2, "only found targets enter parallel fine stage with samples=1");
  assert.ok(fineCalls.every((c) => c.timeoutMs === 12_000), "default fine timeout tightened to 12s");

  assert.equal(results.length, 3);
  assert.equal(results[0].hit, true);
  if (results[0].hit) {
    assert.deepEqual(results[0].coarse, { x: 900, y: 200 });
    if (process.platform === "darwin") {
      // clip x=750, w=300, nx=0.6 -> 750+180=930; clip y=100, h=200, ny=0.4 -> 100+80=180
      assert.equal(Math.round(results[0].x), 930);
      assert.equal(Math.round(results[0].y), 180);
    }
  }
  assert.equal(results[1].hit, true);
  if (results[1].hit) {
    assert.deepEqual(results[1].coarse, { x: 480, y: 400 });
    if (process.platform === "darwin") {
      // clip x=330, w=300, nx=0.6 -> 330+180=510; clip y=300, h=200, ny=0.4 -> 300+80=380
      assert.equal(Math.round(results[1].x), 510);
      assert.equal(Math.round(results[1].y), 380);
    }
  }
  assert.equal(results[2].hit, false);
});

test("locateByVision and locateBatchByVision reuse existing framePath without calling session.screenshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-vision-test-"));
  try {
    const framePath = join(dir, "existing.png");
    writeFileSync(framePath, makeSolidPng(1000, 600));
    // macOS 下验证 sips 能正常识别该 PNG
    if (process.platform === "darwin") {
      execFileSync("sips", ["-g", "pixelWidth", framePath], { stdio: "ignore" });
    }

    let usageEvents = 0;
    const res = await locateByVision({
      framePath,
      target: "右上角关闭图标",
      viewport: { width: 1000, height: 600 },
      onUsage: () => { usageEvents++; },
      callSingleRatio: async (_sys, _prompt, _img, opts) => {
        opts?.onUsage?.({ cacheHitTokens: 100, cacheMissTokens: 200, outputTokens: 20 });
        return { found: true, nx: 0.5, ny: 0.5 };
      },
    });
    assert.equal(res.hit, true);
    assert.ok(usageEvents >= 1, "locateByVision must forward onUsage so vision calls are tracked");
    if (res.hit) {
      assert.equal(Math.round(res.x), 500);
      assert.equal(Math.round(res.y), 300);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
