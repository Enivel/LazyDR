import test from "node:test";
import assert from "node:assert/strict";
import { getSeoDatabase } from "../db/seo-database.js";
import { publicModelConfig, readModelConfig, resetModelConfigCache, saveModelConfig } from "./model-config.js";

test("a retired model provider never reuses stored or environment credentials on a direct endpoint", async (t) => {
  const db = await getSeoDatabase();
  const previous = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
    resetModelConfigCache();
    db.close();
  });
  process.env.DEEPSEEK_API_KEY = "environment-fixture";
  const original = JSON.stringify({ provider: "retired", apiKey: "retired-fixture", baseUrl: "https://unused.example" });
  db.links.setMeta("model.config", original);
  resetModelConfigCache();
  const initial = await readModelConfig();
  assert.equal(initial.apiKey, "");
  assert.equal(publicModelConfig(initial).apiKeySet, false);
  assert.equal(db.links.getMeta("model.config"), original, "reading the old record must not rewrite it");

  await saveModelConfig({ baseUrl: "https://models.example/v1/", model: "test-model", apiKey: "new-fixture" });
  resetModelConfigCache();
  const updated = await readModelConfig();
  assert.equal(updated.provider, "openai");
  assert.equal(updated.baseUrl, "https://models.example/v1");
  assert.equal(updated.apiKey, "new-fixture");
  assert.equal(publicModelConfig(updated).endpoint, updated.baseUrl);
});
