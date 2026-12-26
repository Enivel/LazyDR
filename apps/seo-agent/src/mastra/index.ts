import "../config/env.js";
import { Mastra } from "@mastra/core";
import { seoStrategistAgent } from "./agents/seo-strategist-agent.js";
import { backlinkOutreachWorkflow } from "./workflows/backlink-outreach-workflow.js";

export const mastra = new Mastra({
  agents: {
    seoStrategistAgent,
  },
  workflows: {
    backlinkOutreachWorkflow,
  },
});
