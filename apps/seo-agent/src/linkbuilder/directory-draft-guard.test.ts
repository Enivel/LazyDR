import test from "node:test";
import assert from "node:assert/strict";
import type { ElementInfo } from "./browser.js";
import { directoryAdvanceReason, directoryIdentityInputReason, inspectDirectoryDraft, isDemoField, isProjectDemo } from "./directory-draft-guard.js";

const project = { name: "DemoSite", landingPageUrl: "https://demo-site.example/music", assets: null };
const field = (name: string, value: string, fieldKey?: string): ElementInfo => ({ ref: "e1", tag: "input", type: "text", name, value, fieldKey });
const button = (name: string): ElementInfo => ({ ref: "e2", tag: "button", name });
const page = (elements: ElementInfo[], text = "", url = "https://directory.example/submit") => ({ url, pageId: 1, title: "Submit your tool", text, elements });

test("a renamed directory draft is still rejected if its website belongs to another project", () => {
  const form = page([field("Product name *", "DemoSite"), field("Website URL *", "https://draftsite.example/")], "Final review");
  assert.match(inspectDirectoryDraft(form, project).conflict!, /draftsite\.example/);
  assert.match(directoryAdvanceReason(form, project, new Set(), button("Continue"))!, /不是当前项目/);
});

test("a conflicting prefilled name or explicit review website also blocks", () => {
  const name = page([field("Product name", "Draft Site"), field("Website", "")]);
  assert.match(inspectDirectoryDraft(name, project).conflict!, /其他产品名称/);
  const visible = page([], "Review your listing\nWebsite\nhttps://draftsite.example/");
  assert.match(inspectDirectoryDraft(visible, project).conflict!, /draftsite\.example/);
});

test("an opaque review cannot advance unless the same tab and origin were checked", () => {
  const review = page([button("Continue"), button("Edit listing")], "Review your listing", "https://directory.example/submit?url=https%3A%2F%2Fdemo-site.example%2Fmusic");
  assert.match(directoryAdvanceReason(review, project, new Set(), button("Continue"))!, /无法确认/);
  assert.equal(directoryAdvanceReason(review, project, new Set(), button("Edit listing")), null);
  const verified = inspectDirectoryDraft(page([field("Product name", "DemoSite"), field("Website", "https://www.demo-site.example/")]), project);
  assert.equal(verified.verified, true);
  assert.equal(directoryAdvanceReason(review, project, new Set([verified.scope]), button("Continue")), null);
  assert.match(directoryAdvanceReason({ ...review, pageId: 2 }, project, new Set([verified.scope]), button("Continue"))!, /无法确认/);
});

test("an unrelated comment form is not a product draft", () => {
  const post = page([field("Website", "https://someone.example"), field("Name", "Visitor")], "", "https://blog.example/posts/one");
  assert.equal(inspectDirectoryDraft(post, project).wizard, false);
  assert.equal(directoryAdvanceReason(post, project, new Set()), null);
});

test("demo fields only accept configured project media and empty optional values don't block", () => {
  assert.equal(isDemoField("YouTube link (optional)"), true);
  assert.equal(isDemoField("demoVideoUrl"), true);
  assert.equal(isDemoField("Product website URL"), false);
  const video = "https://youtu.be/abcdefghijk";
  assert.equal(isProjectDemo(project, video), false);
  const withMedia = { ...project, assets: { demoVideoUrl: video } };
  assert.equal(isProjectDemo(withMedia, "https://www.youtube.com/watch?v=abcdefghijk&t=2"), true);
  assert.equal(isProjectDemo(withMedia, "https://www.youtube.com/watch?v=zyxwvutsrqp"), false);
  const filled = page([field("Demo video URL", video)]);
  assert.match(directoryAdvanceReason(filled, project, new Set())!, /不是当前项目/);
  assert.equal(directoryAdvanceReason(filled, withMedia, new Set()), null);
  assert.equal(directoryAdvanceReason(page([field("Demo video URL (optional)", "")]), project, new Set()), null);
  assert.match(directoryAdvanceReason(page([{ ...field("Demo video URL", ""), required: true }]), project, new Set())!, /要求真实演示视频/);
});

test("prevents writing another product into an initially clean autosaving directory form", () => {
  const website = field("Website", "");
  const name = field("Product name", "");
  const form = page([website, name]);
  assert.match(directoryIdentityInputReason(form, project, website, "https://draftsite.example")!, /当前项目/);
  assert.match(directoryIdentityInputReason(form, project, name, "Draft Site")!, /当前项目/);
  assert.equal(directoryIdentityInputReason(form, project, website, project.landingPageUrl), null);
  assert.equal(directoryIdentityInputReason(form, project, name, project.name), null);
});

test("directory review stops on a contact name even with the right website", () => {
  const wrong = page([], "Final review\nTool name *\nAlex Chen\nWebsite URL\nhttps://demo-site.example/music");
  assert.match(directoryAdvanceReason(wrong, project, new Set(), button("Submit tool"))!, /其他产品名称/);
  const right = { ...wrong, text: wrong.text.replace("Alex Chen", "DemoSite") };
  assert.equal(directoryAdvanceReason(right, project, new Set(), button("Submit tool")), null);
});

test("blank submission forms with moderation/edit copy or live listing preview are not misclassified as conflicting drafts", () => {
  const cases = [
    {
      url: "https://vibecoding.app/submit",
      text: "Share your product details and we'll review your submission.\nTool name *\nTool URL *\nDescription",
      elements: [field("Tool name *", ""), field("Tool URL *", "")],
    },
    {
      url: "https://aitoolsdirectory.com/submit-tool",
      text: "Fill out the form below, and I'll review your submission according to the guidelines.\nTool name\nWebsite URL",
      elements: [field("Tool name", ""), field("Website URL", "")],
    },
    {
      url: "https://peerbear.io/submit",
      text: "We review your listing — usually within a couple of days.\nPRODUCT NAME\nONE-LINE TAGLINE",
      elements: [field("PRODUCT NAME", ""), field("WEBSITE URL", "")],
    },
    {
      url: "https://startupsoftheworld.com/submit",
      text: "Never shown publicly. You use it to edit your listing later.\nStartup name *\nYour email *",
      elements: [field("Startup name *", ""), field("Your email *", "")],
    },
    {
      url: "https://launchboosts.com/submit",
      text: "Fill this in and submit. We review every listing before it goes live.\nListing preview\nTool name\ne.g. Tallyhawk",
      elements: [field("Tool name", ""), field("Website URL", "")],
    },
  ];
  for (const c of cases) {
    const p = page(c.elements, c.text, c.url);
    const inspected = inspectDirectoryDraft(p, project);
    assert.equal(inspected.review, false, `${c.url} should not be treated as a review page`);
    assert.equal(inspected.conflict, null, `${c.url} should not conflict`);
    assert.equal(directoryAdvanceReason(p, project, new Set(), button("Submit")), null, `${c.url} should allow normal submit`);
  }
});

test("autofilled webpage title on verified editable form warns via nameMismatch instead of aborting as draft conflict", () => {
  const website = field("Website URL", "https://demo-site.example/music");
  const name = field("Product name", "DemoSite — Compare Tools & Pricing 2026");
  const form = page([website, name], "We review every submission by hand.", "https://launchwren.com/submit");
  const inspected = inspectDirectoryDraft(form, project);
  assert.equal(inspected.conflict, null);
  assert.equal(inspected.verified, true);
  assert.match(inspected.nameMismatch ?? "", /产品名称/);
  // 允许修正为当前项目名称
  assert.equal(directoryIdentityInputReason(form, project, name, project.name), null);
  // 未改回项目名称前禁止提交
  assert.match(directoryAdvanceReason(form, project, new Set(), button("Submit")) ?? "", /产品名称/);
  // 改回后允许提交
  const fixed = page([website, field("Product name", "DemoSite")], "We review every submission by hand.", "https://launchwren.com/submit");
  assert.equal(directoryAdvanceReason(fixed, project, new Set(), button("Submit")), null);
});

test("Web address field with another project domain reports the conflicting host", () => {
  const form = page([field("Web address *", "https://example.com/agents/status"), field("Site name", "Example")], "", "https://www.odd-sites.com/submit");
  assert.match(inspectDirectoryDraft(form, project).conflict ?? "", /example\.com/);
});
