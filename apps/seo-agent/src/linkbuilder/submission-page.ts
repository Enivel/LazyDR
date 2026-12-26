/** 已提交的回执可用于确认一次提交和学习流程，不可单凭回执上的链接确认公开发布。 */
export const SUBMISSION_RECEIPT = "提交回执或待审核状态页";

/** 提交后的预览可能包含真正的 <a>。结合页面用途判断，不能凭 URL 片段或普通升级广告拦截公开页。 */
export function submissionPageReason(page: { url: string; title?: string | null; text?: string | null }): string | null {
  const path = page.url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const title = (page.title ?? "").replace(/\s+/g, " ").trim();
  const text = (page.text ?? "").slice(0, 6000).replace(/\s+/g, " ");
  const planRoute = /\/(?:plans?|pricing|choose[-_]plan|select[-_]plan|packages?|checkout|payment)$/i.test(path);
  const planHeading = /^(?:(?:select|choose|pick) (?:a |your )?(?:plan|package)\b|选择(?:提交|发布)?套餐)/i;
  const planPrompt = /(?:choose|select|pick) (?:a |your )?(?:plan|package)\b.{0,55}\b(?:complete|finish|finalize) (?:your |the )?(?:submission|listing|post)\b|选择.{0,6}套餐.{0,16}(?:完成提交|完成发布)/i;
  const planDetails = /\b(?:listing preview|join the waiting list|complete your submission)\b|条目预览|加入等待名单/i.test(text);
  if (planPrompt.test(text) || (planHeading.test(title) && (planRoute || planDetails)) || (planRoute && planDetails)) {
    return "套餐选择或付费升级页";
  }

  const previewRoute = /\/(?:preview|draft|review|confirm|submit|edit)(?:\/|$)/i.test(path) ||
    /[?&](?:preview|draft)=(?:true|1)(?:[&#]|$)/i.test(page.url);
  const previewHeading = /^(?:preview (?:your )?(?:listing|submission|post|article)|(?:listing|submission|post|article) preview|review (?:your )?(?:listing|submission)|review (?:&|and) submit|(?:提交|发布|条目|文章)预览|确认并提交)/i;
  const previewDetails = /\b(?:review (?:&|and) submit|preview (?:your )?(?:submission|listing)|final review|(?:listing|submission|draft) preview)\b|确认并提交|待发布预览/i;
  const draftNotice = /\b(?:this is (?:only )?a preview of your (?:listing|submission|post|article)|review your (?:submission|listing) before (?:publishing|submitting)|(?:listing|post|article) (?:is (?:still )?a draft|has not (?:yet )?been published))\b|当前为(?:提交|发布|条目|文章)预览|这是一篇尚未发布的草稿/i;
  if ((previewRoute && (previewHeading.test(title) || previewDetails.test(text))) || draftNotice.test(text)) {
    return "提交预览、复核或未发布草稿页";
  }

  const receiptRoute = /\/(?:thank[-_]?you|thanks|submitted|confirmation|success|submission[-_]status|pending|my[-_](?:listings?|submissions?)|submit)(?:\.(?:html?|php)|\/|$)/i;
  const receiptText = /\b(?:thank(?:s| you) for (?:your )?(?:submission|submitting)|submission (?:has been )?(?:received|submitted|queued)|your (?:listing|submission|site|tool) (?:is (?:now )?)?(?:awaiting (?:review|approval|moderation)|pending (?:review|approval|moderation)|under review|in (?:the )?review queue))\b|感谢(?:您的?)?提交|(?:网站|条目|投稿|提交).{0,8}(?:已收到|正在审核|等待审核|待审核|审核中)/i;
  if (receiptRoute.test(path) && receiptText.test(`${title} ${text}`)) return SUBMISSION_RECEIPT;
  return null;
}
