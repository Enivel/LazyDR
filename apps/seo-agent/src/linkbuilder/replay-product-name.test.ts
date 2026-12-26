import test from "node:test";
import assert from "node:assert/strict";
import { classifyText, recipeSlotText, resolveTarget, type SlotValues } from "./replay.js";
import type { Snapshot } from "./browser.js";

const values: SlotValues = { displayName: "Alex Chen", projectName: "DemoSite", email: "alex@example.test", contactEmail: null, username: "alex", landingUrl: "https://demo-site.example/music" };

test("directory name bindings take priority even when recorded text is exactly the contact name", () => {
  for (const name of ["Tool name *", "Name of your product", "工具名称", "productTitle"]) {
    const target = { tag: "input", name, nth: 0 };
    assert.equal(classifyText(values.displayName, values, target), "projectName");
    assert.equal(recipeSlotText({ op: "type", target, slot: "displayName" }, values), values.projectName);
  }
  assert.equal(recipeSlotText({ op: "type", slot: "dynamic" }, values, { tag: "input", fieldKey: "tool_name", ref: "e1", name: "Name" }), values.projectName);
});

test("ordinary author and contact name fields still use the person's name", () => {
  for (const name of ["Name", "Contact name", "Author name", "用户名"]) {
    const target = { tag: "input", name, nth: 0 };
    assert.equal(classifyText(values.displayName, values, target), "displayName");
    assert.equal(recipeSlotText({ op: "type", target, slot: "displayName" }, values), values.displayName);
  }
});

test("resolveTarget prioritizes exact name over generic Google Form placeholders like 你的答案", () => {
  const snapshot: Snapshot = {
    pageId: 1,
    url: "https://fountn.design/",
    title: "Submit",
    pages: [{ id: 1, url: "https://fountn.design/", title: "Submit" }],
    text: "Name: Email: URL to share:",
    dialogs: [],
    elements: [
      { ref: "e1", tag: "input", type: "text", name: "Name:", placeholder: "你的答案" },
      { ref: "e2", tag: "input", type: "text", name: "Email:", placeholder: "你的答案" },
      { ref: "e3", tag: "input", type: "text", name: "URL to share:", placeholder: "你的答案" },
    ],
  };

  assert.equal(resolveTarget({ tag: "input", type: "text", name: "Name:", placeholder: "你的答案", nth: 0 }, snapshot)?.ref, "e1");
  assert.equal(resolveTarget({ tag: "input", type: "text", name: "Email:", placeholder: "你的答案", nth: 0 }, snapshot)?.ref, "e2");
  assert.equal(resolveTarget({ tag: "input", type: "text", name: "URL to share:", placeholder: "你的答案", nth: 0 }, snapshot)?.ref, "e3");
  assert.equal(
    resolveTarget({ tag: "input", type: "text", name: "Missing Field:", placeholder: "你的答案", nth: 0 }, snapshot),
    null,
    "missing field must NOT fall back to e1 via shared generic placeholder",
  );
});
