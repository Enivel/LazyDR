import { z } from "zod";

export const campaignInputSchema = z.object({
  campaignName: z.string().min(2),
  targetKeyword: z.string().min(2),
  landingPageUrl: z.string().url(),
  seedUrls: z.array(z.string().url()).min(1).max(25),
  senderEmail: z.string().email().optional(),
  dailyLimit: z.number().int().min(1).max(100).default(10),
  dryRun: z.boolean().default(true),
});

export const opportunitySchema = z.object({
  url: z.string().url(),
  domain: z.string(),
  type: z.enum(["directory", "community", "resource-page", "partner", "unknown"]),
  fitScore: z.number().int().min(0).max(100),
  reason: z.string(),
});

export const outreachDraftSchema = z.object({
  opportunityUrl: z.string().url(),
  subject: z.string(),
  body: z.string(),
});

export const backlinkWorkflowOutputSchema = z.object({
  campaignName: z.string(),
  collectedCount: z.number().int(),
  qualifiedCount: z.number().int(),
  sentCount: z.number().int(),
  dryRun: z.boolean(),
  opportunities: z.array(opportunitySchema),
  drafts: z.array(outreachDraftSchema),
  deliveryLog: z.array(
    z.object({
      opportunityUrl: z.string().url(),
      status: z.enum(["dry-run", "queued", "skipped"]),
      message: z.string(),
    }),
  ),
});

export type CampaignInput = z.infer<typeof campaignInputSchema>;
export type BacklinkWorkflowOutput = z.infer<typeof backlinkWorkflowOutputSchema>;
