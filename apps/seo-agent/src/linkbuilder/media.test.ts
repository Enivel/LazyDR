import assert from "node:assert/strict";
import { existsSync, unlinkSync } from "node:fs";
import test from "node:test";
import {
  inferMediaKind,
  inspectImageDimensions,
  isValidMediaFileName,
  mediaFilePath,
  readProjectMedia,
  saveUploadedMedia,
} from "./media.js";
import type { Project } from "./types.js";

// 20x10 像素红色 PNG（非方形，用于测试 Logo 自动补成 1:1 方形 PNG 及尺寸解析）
const RECT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAYAAAC0VX7mAAAAIUlEQVR4nGO8o6Hxn4GKgImahoHAqIGUAyYqmMEwwg0EAPmWAj8uC4PxAAAAAElFTkSuQmCC";

test("media filename validation blocks path traversal", () => {
  assert.equal(isValidMediaFileName("m_abcdef123456.png"), true);
  assert.equal(isValidMediaFileName("m_abc-123.webp"), true);
  assert.equal(isValidMediaFileName("../secret.png"), false);
  assert.equal(isValidMediaFileName("a/b.png"), false);
  assert.equal(isValidMediaFileName("shell.sh"), false);
});

test("inferMediaKind distinguishes logo and screenshot fields", () => {
  assert.equal(inferMediaKind("Upload App Logo (Square PNG)"), "logo");
  assert.equal(inferMediaKind("Product Icon [image/png]"), "logo");
  assert.equal(inferMediaKind("Product Screenshots (at least 1)"), "screenshot");
  assert.equal(inferMediaKind("Cover Banner Image"), "screenshot");
  assert.equal(inferMediaKind("Upload file", false), "logo");
  assert.equal(inferMediaKind("Upload file", true), "screenshot");
});

test("saveUploadedMedia normalizes non-square logo to 1:1 PNG and saves screenshot", async () => {
  const dataUrl = `data:image/png;base64,${RECT_PNG_BASE64}`;
  const logo = await saveUploadedMedia({ dataUrl, kind: "logo", label: "test-logo.png" });
  const shot = await saveUploadedMedia({ dataUrl, kind: "screenshot", label: "test-shot.png" });
  try {
    const logoFile = mediaFilePath(logo.fileName);
    const shotFile = mediaFilePath(shot.fileName);
    assert.equal(existsSync(logoFile), true);
    assert.equal(existsSync(shotFile), true);
    assert.equal(logo.kind, "logo");
    assert.equal(logo.source, "upload");
    assert.equal(logo.mimeType, "image/png");
    if (logo.width && logo.height) {
      assert.equal(logo.width, logo.height, "Logo 规范化后应为 1:1 方形");
    }

    const fakeProject: Project = {
      id: "p1",
      name: "Demo",
      landingPageUrl: "https://example.com",
      projectSummary: null,
      senderEmail: null,
      imageUrl: null,
      assets: {
        media: {
          logo,
          screenshots: [shot, { ...shot, fileName: "m_nonexistent_file_999.png" }],
        },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const loaded = readProjectMedia(fakeProject);
    assert.equal(loaded.logo?.fileName, logo.fileName);
    assert.equal(loaded.screenshots?.length, 1);
    assert.equal(loaded.screenshots?.[0].fileName, shot.fileName);
  } finally {
    try { unlinkSync(mediaFilePath(logo.fileName)); } catch { /* ignore */ }
    try { unlinkSync(mediaFilePath(shot.fileName)); } catch { /* ignore */ }
  }
});

test("inspectImageDimensions parses PNG header accurately", () => {
  const buf = Buffer.from(RECT_PNG_BASE64, "base64");
  const dims = inspectImageDimensions(buf);
  assert.equal(dims.format, "png");
  assert.equal(dims.width, 20);
  assert.equal(dims.height, 10);
});
