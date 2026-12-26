import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import {
  backlinkWorkflowOutputSchema,
  campaignInputSchema,
  opportunitySchema,
  outreachDraftSchema,
} from "../../schemas.js";

type OpportunityType = z.infer<typeof opportunitySchema>["type"];

const normalizedCampaignSchema = campaignInputSchema.extend({
  seedUrls: z.array(z.string().url()).min(1).max(25),
});

const normalizeCampaign = createStep({
  id: "normalize-campaign",
  description: "Normalize campaign input before collection.",
  inputSchema: campaignInputSchema,
  outputSchema: normalizedCampaignSchema,
  execute: async ({ inputData }) => ({
    ...inputData,
    campaignName: inputData.campaignName.trim(),
    targetKeyword: inputData.targetKeyword.trim(),
    landingPageUrl: inputData.landingPageUrl.trim(),
    seedUrls: [...new Set(inputData.seedUrls.map((url) => url.trim()))],
    dryRun: inputData.dryRun ?? true,
    dailyLimit: inputData.dailyLimit ?? 10,
  }),
});

const collectionOutputSchema = normalizedCampaignSchema.extend({
  opportunities: z.array(opportunitySchema),
});

const collectOpportunities = createStep({
  id: "collect-opportunities",
  description: "Collect backlink opportunities from seed URLs.",
  inputSchema: normalizedCampaignSchema,
  outputSchema: collectionOutputSchema,
  execute: async ({ inputData }) => {
    const opportunities = inputData.seedUrls.map((url) => {
      const parsed = new URL(url);
      const pathname = parsed.pathname.toLowerCase();
      const hostname = parsed.hostname.replace(/^www\./, "");
      const type: OpportunityType = pathname.includes("directory")
        ? "directory"
        : pathname.includes("community") || hostname.includes("reddit")
          ? "community"
          : pathname.includes("resources") || pathname.includes("links")
            ? "resource-page"
            : "unknown";

      const fitScore =
        52 +
        (type === "resource-page" ? 22 : 0) +
        (type === "directory" ? 18 : 0) +
        (type === "community" ? 10 : 0) +
        Math.min(inputData.targetKeyword.length, 10);

      return {
        url,
        domain: hostname,
        type,
        fitScore: Math.min(fitScore, 95),
        reason: `${hostname} matched as ${type} for ${inputData.targetKeyword}.`,
      };
    });

    return {
      ...inputData,
      opportunities,
    };
  },
});

const qualificationOutputSchema = collectionOutputSchema.extend({
  qualifiedOpportunities: z.array(opportunitySchema),
});

const qualifyOpportunities = createStep({
  id: "qualify-opportunities",
  description: "Filter collected opportunities by fit score and campaign limit.",
  inputSchema: collectionOutputSchema,
  outputSchema: qualificationOutputSchema,
  execute: async ({ inputData }) => ({
    ...inputData,
    qualifiedOpportunities: inputData.opportunities
      .filter((item) => item.fitScore >= 60)
      .sort((a, b) => b.fitScore - a.fitScore)
      .slice(0, inputData.dailyLimit),
  }),
});

const draftOutputSchema = qualificationOutputSchema.extend({
  drafts: z.array(outreachDraftSchema),
});

const draftOutreach = createStep({
  id: "draft-outreach",
  description: "Create backlink outreach drafts for qualified opportunities.",
  inputSchema: qualificationOutputSchema,
  outputSchema: draftOutputSchema,
  execute: async ({ inputData }) => {
    const drafts = inputData.qualifiedOpportunities.map((opportunity) => ({
      opportunityUrl: opportunity.url,
      subject: `Resource suggestion for ${opportunity.domain}`,
      body: [
        `Hi ${opportunity.domain} team,`,
        "",
        `I found your ${opportunity.type} page while researching ${inputData.targetKeyword}.`,
        `Our page may be a useful addition for readers: ${inputData.landingPageUrl}`,
        "",
        "If it fits your editorial standards, would you consider including it?",
        "",
        "Thanks,",
        inputData.senderEmail ?? "SEO team",
      ].join("\n"),
    }));

    return {
      ...inputData,
      drafts,
    };
  },
});

const sendOutreach = createStep({
  id: "send-outreach",
  description: "Queue or dry-run outreach delivery.",
  inputSchema: draftOutputSchema,
  outputSchema: backlinkWorkflowOutputSchema,
  execute: async ({ inputData }) => {
    const deliveryLog = inputData.drafts.map((draft) => ({
      opportunityUrl: draft.opportunityUrl,
      status: inputData.dryRun ? ("dry-run" as const) : ("queued" as const),
      message: inputData.dryRun
        ? "Dry run enabled; outreach was drafted but not sent."
        : "Queued for delivery. Configure a mail provider before production sending.",
    }));

    return {
      campaignName: inputData.campaignName,
      collectedCount: inputData.opportunities.length,
      qualifiedCount: inputData.qualifiedOpportunities.length,
      sentCount: inputData.dryRun ? 0 : deliveryLog.length,
      dryRun: inputData.dryRun,
      opportunities: inputData.qualifiedOpportunities,
      drafts: inputData.drafts,
      deliveryLog,
    };
  },
});

export const backlinkOutreachWorkflow = createWorkflow({
  id: "backlink-outreach",
  description: "Collect, qualify, draft, and queue backlink outreach.",
  inputSchema: campaignInputSchema,
  outputSchema: backlinkWorkflowOutputSchema,
})
  .then(normalizeCampaign)
  .then(collectOpportunities)
  .then(qualifyOpportunities)
  .then(draftOutreach)
  .then(sendOutreach)
  .commit();
