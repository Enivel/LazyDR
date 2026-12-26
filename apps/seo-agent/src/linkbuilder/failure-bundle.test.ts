import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compactSnapshot, isAuthOrRegisterContext, shouldAttachVerificationImage } from "./agent.js";
import type { IBrowserSession, Snapshot } from "./browser.js";
import { captureDiagnosticBundle, inferFailureStage, readDiagnosticBundle } from "./failure-bundle.js";
import { generatePassword } from "./vault.js";

test("isAuthOrRegisterContext treats Continue/Next on /submit with project URL as submission, not login", () => {
  assert.equal(
    isAuthOrRegisterContext("https://builtbyme.io/submit", { name: "Continue to plan" }, { typed: { "Website URL": "https://example.com/agents" } }),
    false,
  );
  assert.equal(
    isAuthOrRegisterContext("https://huludirectory.com/submit?c=51", { name: "Continue" }, { typed: { URL: "https://demo-site.com" } }),
    false,
  );
  // Without project payload (e.g. email modal step), Continue remains auth/step-only
  assert.equal(isAuthOrRegisterContext("https://example.com/", { name: "Continue" }, { typed: { email: "tester04f8@example.org" } }), true);
  assert.equal(isAuthOrRegisterContext("https://example.com/register", { name: "Continue" }), true);
  assert.equal(isAuthOrRegisterContext("https://blog.example.com/post", { name: "Register" }), true);
});

test("compactSnapshot preserves bottom Submit/Next buttons and open combobox options even with 80 checkboxes", () => {
  const checkboxes = Array.from({ length: 80 }, (_, idx) => ({
    ref: `e${idx + 1}`,
    tag: "input",
    type: "checkbox",
    name: `Category ${idx + 1}`,
    checked: idx === 2,
    inViewport: idx < 20,
  }));
  const snapshot: Snapshot = {
    pageId: 1,
    url: "https://discovernewtools.com/projects/submit",
    title: "Submit Tool",
    pages: [],
    dialogs: [],
    text: "Submit your AI tool",
    validationHints: ["Category: Please select at least one option"],
    elements: [
      { ref: "e0", tag: "input", type: "url", name: "Website URL", inViewport: false },
      ...checkboxes,
      { ref: "e90", tag: "div", role: "option", name: "Developer Tools", inViewport: true },
      { ref: "e91", tag: "button", type: "submit", name: "Continue", inViewport: false },
    ],
  };

  const compact = compactSnapshot(snapshot, null, null);
  const refs = new Set(compact.elements.map((e) => e.ref));
  assert.ok(refs.has("e0"), "must retain URL input");
  assert.ok(refs.has("e90"), "must retain open combobox option");
  assert.ok(refs.has("e91"), "must retain bottom Continue/Submit button despite 80 checkboxes");
  assert.deepEqual(compact.validationHints, ["Category: Please select at least one option"]);
});

test("shouldAttachVerificationImage catches English visual verification fields while ignoring Cloudflare mentions in articles", () => {
  const normalArticle: Snapshot = {
    pageId: 1,
    url: "https://blog.example.com/cloudflare-workers-guide",
    title: "How we migrated to Cloudflare Workers and Turnstile",
    pages: [],
    dialogs: [],
    text: "Cloudflare makes edge deployment fast. Protected by Cloudflare.",
    elements: [{ ref: "e1", tag: "textarea", name: "Leave a comment" }],
  };
  assert.equal(shouldAttachVerificationImage(normalArticle), false);

  const smfForumSignup: Snapshot = {
    pageId: 1,
    url: "https://animaltoyforum.com/index.php?action=signup",
    title: "Registration Form",
    pages: [],
    dialogs: [],
    text: "Visual verification: Listen to the letters | Request another image",
    elements: [{ ref: "e8", tag: "input", type: "text", name: "Verification", placeholder: "Type the letters shown in the picture" }],
  };
  assert.equal(shouldAttachVerificationImage(smfForumSignup), true);
});

test("generatePassword defaults to 14 chars and adapts to stricter maxLength constraints", () => {
  const def = generatePassword();
  assert.equal(def.length, 14);
  assert.match(def, /[A-Z]/);
  assert.match(def, /[a-z]/);
  assert.match(def, /[0-9]/);

  const short12 = generatePassword(12);
  assert.equal(short12.length, 12);
});

test("captureDiagnosticBundle and inferFailureStage persist structured snapshot & omitted elements", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-diag-test-"));
  try {
    const fakeSession = {
      screenshot: async (p: string) => {
        writeFileSync(p, Buffer.from("fake-png"));
      },
      evalString: async () => ({ width: 1280, height: 800 }),
    } as unknown as IBrowserSession;

    const snap: Snapshot = {
      pageId: 1,
      url: "https://dirstop.com/",
      title: "Just a moment...",
      pages: [],
      dialogs: [],
      text: "Verify you are human",
      captchas: ["Cloudflare Turnstile"],
      validationHints: ["Please complete check"],
      elements: [
        { ref: "e1", tag: "input", name: "URL" },
        { ref: "e2", tag: "button", name: "Hidden Extra" },
      ],
    };

    const jobId = "11111111-2222-3333-4444-555555555555";
    const meta = await captureDiagnosticBundle({
      evidenceDir: dir,
      jobId,
      slot: 1,
      trigger: "vision_miss",
      step: 3,
      note: "视觉定位未命中",
      session: fakeSession,
      snapshot: snap,
      modelElements: [{ ref: "e1", tag: "input", name: "URL" }],
      point: { x: 199, y: 309 },
      coarsePoint: { x: 205, y: 312 },
    });

    assert.ok(meta);
    assert.equal(meta.diagSlot, 1);
    assert.equal(meta.omittedCount, 1);
    assert.equal(meta.hasScreenshot, true);

    const loaded = readDiagnosticBundle(dir, jobId, 1);
    assert.ok(loaded);
    assert.equal(loaded.omittedElements.length, 1);
    assert.equal(loaded.omittedElements[0].ref, "e2");
    assert.deepEqual(loaded.point, { x: 199, y: 309 });

    const stage = inferFailureStage({
      status: "blocked",
      blockCode: "captcha_unsolvable",
      reason: "无人值守自动跳过",
      url: snap.url,
      submits: 0,
      typedContent: false,
    });
    assert.equal(stage.stage, "captcha");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
