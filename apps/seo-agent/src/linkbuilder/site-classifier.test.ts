import test from "node:test";
import assert from "node:assert/strict";
import {
  applyClassificationToSite,
  classifyAndSaveSite,
  getClassifierBudgetUsd,
  getClassifierSpendUsd,
  isClassifierBudgetExhausted,
  isPricingUrl,
  isRealSubmitUrl,
  pickSecondaryCandidateUrl,
  reconcileDecision1,
  setClassifierBudgetUsd,
  type CrawledSiteContext,
} from "./site-classifier.js";
import { setup } from "./test-helpers.js";

function makeCtx(host: string, overrides: Partial<CrawledSiteContext> = {}): CrawledSiteContext {
  return {
    host,
    entryUrl: `https://${host}/`,
    finalUrl: `https://${host}/`,
    httpStatus: 200,
    error: null,
    entryClean: {
      url: `https://${host}/`,
      title: `${host} Title`,
      metaDesc: "AI directory with free and paid submissions",
      navLinks: [{ text: "Submit", href: "/submit" }],
      forms: [{ id: "submit", action: "/submit", inputs: ["url", "email"] }],
      bodyText: "Submit your AI tool for free or $29 fast track.",
      cleanHtml: "<nav><a href=\"/submit\">Submit</a></nav><form id=\"submit\"><input name=\"url\"><input name=\"email\"></form>",
    },
    rootClean: null,
    submitUrl: `https://${host}/submit`,
    submitClean: null,
    ...overrides,
  };
}

test("site-classifier: Decision-1 high confidence skips Hydrogen and records cost", async () => {
  const { store } = setup();
  store.addSite("https://aidir.example.com/");
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response(JSON.stringify({
        answers: {
          is_dead_or_blocked: { type: "noul", noul: 0.01 },
          has_open_comment_box: { type: "noul", noul: 0.02 },
          has_directory_submit: { type: "noul", noul: 0.96 },
          has_guest_post_invite: { type: "noul", noul: 0.05 },
          has_paid_upgrade_or_featured: { type: "noul", noul: 0.88 },
          is_paid_only_submit: { type: "noul", noul: 0.05 },
          is_pricing_explicitly_stated: { type: "noul", noul: 0.92 },
          requires_login_to_submit: { type: "noul", noul: 0.1 },
          requires_reciprocal_link: { type: "noul", noul: 0.05 },
          has_captcha: { type: "noul", noul: 0.02 },
          main_site_type: { type: "choice", choice: "directory", confidence: 0.95 },
          industry: { type: "choice", choice: "ai", confidence: 0.94 },
          link_opportunity: { type: "choice", choice: "directory_submit", confidence: 0.93 },
          pricing: { type: "choice", choice: "freemium", confidence: 0.91 },
        },
        usage: { total_input_tokens: 3000 },
      }), { status: 200 });
    }) as typeof fetch;

    const { site, classification } = await classifyAndSaveSite(store, "aidir.example.com", {
      crawlFn: async () => makeCtx("aidir.example.com"),
      fetchImpl: fakeFetch,
      apiKey: "test-key",
    });

    assert.equal(calls, 1);
    assert.equal(classification?.reviewedByHydrogen, false);
    assert.equal(classification?.pricing, "freemium");
    assert.equal(site?.linkType, "目录站收录");
    assert.equal(site?.status, "unexplored");
    assert.equal(site?.attributes.paid, false);
    assert.ok(site?.tags.some((t) => t.dimension === "topic" && t.name === "AI"));
    assert.ok(site?.tags.some((t) => t.dimension === "site_type" && t.name === "AI 工具目录"));
  assert.ok(Math.abs(getClassifierSpendUsd(store) - 0.0003) < 1e-6);
});

test("site-classifier: low confidence upgrades to Hydrogen and paid_only marks unsupported", async () => {
  const { store } = setup();
  store.addSite("https://paidblog.example.com/write-for-us");
    let calls = 0;
    const fakeFetch = (async (url: string | URL | Request) => {
      calls++;
      if (String(url).includes("/decisions")) {
        return new Response(JSON.stringify({
          answers: {
            is_dead_or_blocked: { type: "noul", noul: 0.01 },
            has_open_comment_box: { type: "noul", noul: 0.02 },
            has_directory_submit: { type: "noul", noul: 0.10 },
            has_guest_post_invite: { type: "noul", noul: 0.70 },
            has_paid_upgrade_or_featured: { type: "noul", noul: 0.10 },
            is_paid_only_submit: { type: "noul", noul: 0.50 },
            is_pricing_explicitly_stated: { type: "noul", noul: 0.40 },
            main_site_type: { type: "choice", choice: "blog_or_media", confidence: 0.88 },
            industry: { type: "choice", choice: "business_marketing", confidence: 0.85 },
            link_opportunity: { type: "choice", choice: "guest_post_or_editorial", confidence: 0.65 },
            pricing: { type: "choice", choice: "unknown", confidence: 0.55 },
          },
          usage: { total_input_tokens: 2500 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                main_site_type: "blog_or_media",
                industry: "business_marketing",
                link_opportunity: "guest_post_or_editorial",
                pricing: "paid_only",
                auth_required: "none",
                reciprocal_required: false,
                language: "英语",
                reason: "赞助发文需付费 $150，无免费入口",
              }),
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 100 },
      }), { status: 200 });
    }) as typeof fetch;

    const { site, classification } = await classifyAndSaveSite(store, "paidblog.example.com", {
      crawlFn: async () => makeCtx("paidblog.example.com"),
      fetchImpl: fakeFetch,
      apiKey: "test-key",
    });

    assert.equal(calls, 2);
    assert.equal(classification?.reviewedByHydrogen, true);
    assert.equal(classification?.pricing, "paid_only");
    assert.equal(site?.status, "unsupported");
  assert.equal(site?.blockCode, "paid");
});

test("site-classifier: hard $10 budget cap blocks further API calls", async () => {
  const { store } = setup();
  store.addSite("https://overbudget.example.com/");
    store.setMeta("site_classifier_spend_usd", "10.0001");
    assert.equal(isClassifierBudgetExhausted(store), true);

    let called = false;
    const { classification, skippedReason } = await classifyAndSaveSite(store, "overbudget.example.com", {
      crawlFn: async () => { called = true; return makeCtx("overbudget.example.com"); },
      apiKey: "test-key",
    });

    assert.equal(called, false);
    assert.equal(classification, null);
  assert.match(skippedReason ?? "", /上限/);
});

test("site-classifier: applyClassificationToSite handles blog_comment cleanly", async () => {
  const { store } = setup();
  store.addSite("https://commentblog.example.com/post-1");
    const updated = applyClassificationToSite(store, "commentblog.example.com", {
      mainSiteType: "blog_or_media",
      industry: "lifestyle_consumer",
      linkOpportunity: "blog_comment",
      pricing: "free",
      authRequired: "none",
      reciprocalRequired: false,
      hasCaptcha: false,
      language: "英语",
      reviewedByHydrogen: false,
      costUsd: 0.0003,
      confidences: { siteType: 0.9, industry: 0.9, linkOpportunity: 0.95, pricing: 0.95 },
      reason: "test",
    });
    assert.equal(updated?.linkType, "博客评论外链");
    assert.equal(updated?.status, "unexplored");
  assert.equal(updated?.attributes.paid, false);
});

test("site-classifier: pickSecondaryCandidateUrl prioritizes /submit over /pricing and never treats /pricing as submitUrl", () => {
  const picked = pickSecondaryCandidateUrl(
    [
      { text: "Pricing", href: "https://dir.example.com/pricing" },
      { text: "About", href: "https://dir.example.com/about" },
      { text: "Submit Tool", href: "https://dir.example.com/submit-tool" },
    ],
    "dir.example.com",
    "https://dir.example.com/",
  );
  assert.equal(picked.submitUrl, "https://dir.example.com/submit-tool");
  assert.equal(picked.pricingUrl, "https://dir.example.com/pricing");
  assert.equal(isRealSubmitUrl("https://dir.example.com/submit-tool"), true);
  assert.equal(isRealSubmitUrl("https://dir.example.com/pricing"), false);
  assert.equal(isPricingUrl("https://dir.example.com/pricing"), true);
});

test("site-classifier: WAF page never overwrites linkType to 无提交入口 and /pricing never overwrites entryUrl", () => {
  const { store } = setup();
  store.addSite("https://wafdir.example.com/");
  store.addSite("https://pricingbug.example.com/");

  const wafCtx = makeCtx("wafdir.example.com", {
    httpStatus: 403,
    submitUrl: null,
    entryClean: {
      url: "https://wafdir.example.com/",
      title: "Just a moment...",
      metaDesc: "",
      navLinks: [],
      forms: [],
      bodyText: "Verify you are human | Cloudflare",
      cleanHtml: "<div>Just a moment... Verify you are human</div>",
    },
  });
  const wafUpdated = applyClassificationToSite(
    store,
    "wafdir.example.com",
    {
      mainSiteType: "broken_or_blocked",
      industry: "ai",
      linkOpportunity: "no_entry_or_broken",
      pricing: "not_applicable",
      authRequired: "unknown",
      reciprocalRequired: false,
      hasCaptcha: true,
      language: "英语",
      reviewedByHydrogen: false,
      costUsd: 0.0002,
      confidences: { siteType: 0.9, industry: 0.8, linkOpportunity: 0.9, pricing: 0.9 },
      reason: "cloudflare",
    },
    wafCtx,
  );
  assert.equal(wafUpdated?.status, "unexplored");
  assert.notEqual(wafUpdated?.linkType, "无提交入口");
  assert.equal(wafUpdated?.attributes.linkPlacement, undefined);
  assert.ok(wafUpdated?.tags.some((t) => t.name === "WAF拦截"));

  const pricingUpdated = applyClassificationToSite(store, "pricingbug.example.com", {
    mainSiteType: "directory",
    industry: "ai",
    linkOpportunity: "directory_submit",
    pricing: "freemium",
    authRequired: "none",
    reciprocalRequired: false,
    hasCaptcha: false,
    language: "英语",
    submitUrl: "https://pricingbug.example.com/pricing",
    reviewedByHydrogen: false,
    costUsd: 0.0002,
    confidences: { siteType: 0.9, industry: 0.9, linkOpportunity: 0.9, pricing: 0.9 },
    reason: "test",
  });
  assert.equal(pricingUpdated?.entryUrl, "https://pricingbug.example.com/", "entryUrl must never be overwritten to /pricing");
  assert.equal(pricingUpdated?.attributes.submitUrl, undefined);
});

test("site-classifier: reconcileDecision1 promotes clear Discourse forum and verified /submit page out of no_entry_or_broken", () => {
  const forumCtx = makeCtx("discuss.dgraph.example.io", {
    submitUrl: null,
    entryClean: {
      url: "https://discuss.dgraph.example.io/",
      title: "Discuss Dgraph",
      metaDesc: "Community forum",
      navLinks: [],
      forms: [],
      bodyText: "Latest topics",
      cleanHtml: "<meta name=\"generator\" content=\"Discourse\"><div>Latest topics</div>",
    },
  });
  const forumCls = reconcileDecision1(
    {
      is_dead_or_blocked: { noul: 0.02 },
      main_site_type: { choice: "corporate_or_org", confidence: 0.6 },
      link_opportunity: { choice: "no_entry_or_broken", confidence: 0.6 },
      pricing: { choice: "not_applicable", confidence: 0.7 },
    },
    forumCtx,
  );
  assert.equal(forumCls.linkOpportunity, "forum_or_qa");

  const dirCtx = makeCtx("aiai.example.tools", {
    entryUrl: "https://aiai.example.tools/submit-ai-tool",
    finalUrl: "https://aiai.example.tools/submit-ai-tool",
    submitUrl: "https://aiai.example.tools/submit-ai-tool",
  });
  const dirCls = reconcileDecision1(
    {
      is_dead_or_blocked: { noul: 0.05 },
      has_directory_submit: { noul: 0.55 },
      main_site_type: { choice: "directory", confidence: 0.85 },
      link_opportunity: { choice: "no_entry_or_broken", confidence: 0.6 },
      pricing: { choice: "not_applicable", confidence: 0.6 },
    },
    dirCtx,
  );
  assert.equal(dirCls.linkOpportunity, "directory_submit");
});

test("store.releaseMislabeledNoEntrySites upgrades real /submit & forums, releases WAF, fixes /pricing entries, and preserves genuine no-entry sites", () => {
  const { store } = setup();
  store.addSite("https://realdir.example.ai/submit-tool");
  store.applySiteReport("realdir.example.ai", { linkType: "无提交入口", attributes: { linkPlacement: "no_entry_or_broken", submitUrl: "https://realdir.example.ai/submit-tool" } });

  store.addSite("https://discuss.realforum.example.io/");
  store.applySiteReport("discuss.realforum.example.io", { linkType: "无提交入口", attributes: { linkPlacement: "no_entry_or_broken" } });

  store.addSite("https://wafsite.example.com/");
  store.applySiteReport("wafsite.example.com", { linkType: "无提交入口", attributes: { linkPlacement: "no_entry_or_broken" } });
  store.tags.addSiteTag("wafsite.example.com", { dimension: "site_type", name: "WAF拦截" });

  store.addSite("https://corrupted.example.ai/pricing");
  store.applySiteReport("corrupted.example.ai", { linkType: "目录站收录", attributes: { submitUrl: "https://corrupted.example.ai/pricing" } });

  store.addSite("https://genuine-corp.example.com/blog/post");
  store.applySiteReport("genuine-corp.example.com", { linkType: "无提交入口", attributes: { linkPlacement: "no_entry_or_broken" } });

  const res = store.releaseMislabeledNoEntrySites();
  assert.equal(res.upgradedDirectories, 1);
  assert.equal(res.upgradedForums, 1);
  assert.equal(res.releasedWaf, 1);
  assert.equal(res.fixedPricingEntries, 1);

  assert.equal(store.getSite("realdir.example.ai")?.linkType, "目录站收录");
  assert.equal(store.getSite("discuss.realforum.example.io")?.linkType, "论坛帖子外链");
  assert.equal(store.getSite("wafsite.example.com")?.linkType, null);
  assert.equal(store.getSite("wafsite.example.com")?.attributes.linkPlacement, undefined);
  assert.equal(store.getSite("corrupted.example.ai")?.entryUrl, "https://corrupted.example.ai/");
  assert.equal(store.getSite("corrupted.example.ai")?.attributes.submitUrl, undefined);
  assert.equal(store.getSite("genuine-corp.example.com")?.linkType, "无提交入口");
});
