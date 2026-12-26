import { Agent } from "@mastra/core/agent";
import { createDeepSeekModel } from "../../config/deepseek.js";

const strategistModel =
  process.env.DEEPSEEK_DOMAIN_ANALYSIS_MODEL ??
  process.env.PUBLISH_MODEL ??
  "deepseek-v4-flash";

export const seoStrategistAgent = new Agent({
  id: "seo-strategist-agent",
  name: "SEO Strategist",
  instructions:
    "You are an SEO workflow assistant. Keep recommendations concrete, source-aware, and suitable for operational SEO tooling.",
  model: createDeepSeekModel(strategistModel),
});
