import type { IBrowserSession } from "./ego-browser.js";

export type ClickPointResult = {
  clicked: boolean;
  /** 点击后 URL 或页面文本是否变化；无法判定时也是 false */
  changed: boolean;
  beforeUrl: string;
  afterUrl: string;
  elapsedMs: number;
  detail: string;
};

/**
 * 点击库的统一入口：**只接收一个坐标**，由它负责派发真鼠标点击 + 判断页面有没有变化。
 * 轨迹模拟、按下抬起都在 session.pointerClick 里，这里只管「点哪」和「点完有没有反应」。
 */
function snapshotCaptchaSignature(snap: Awaited<ReturnType<IBrowserSession["snapshot"]>> | null): string {
  if (!snap) return "";
  const caps = (snap.captchas ?? []).slice().sort().join(",");
  const checks = snap.elements
    .filter((e) => e.type === "checkbox" || e.type === "radio")
    .map((e) => `${e.ref}:${Boolean(e.checked)}`)
    .join(",");
  return `${caps}|${checks}|${snap.text}`;
}

/** 把一次坐标点击的轨迹回执写成一句日志（用来确认确实带轨迹移动，而不是瞬移点击） */
export function describePointerTrace(res: { points?: number; hz?: number; elapsedMs?: number; wander?: { legs: number; points: number; elapsedMs: number } | null } | null | undefined): string {
  if (!res) return "轨迹：未返回";
  const parts = [`轨迹 ${res.points ?? 0} 点`];
  if (res.hz) parts.push(`${Math.round(res.hz)}Hz`);
  if (res.wander) parts.push(`先闲逛 ${res.wander.legs} 段/${res.wander.points} 点/${res.wander.elapsedMs}ms`);
  if (res.elapsedMs) parts.push(`总耗时 ${Math.round(res.elapsedMs)}ms`);
  return parts.join("，");
}

export async function clickAtPoint(
  session: IBrowserSession,
  point: { x: number; y: number },
  options: { settleMs?: number; button?: "left" | "right" | "middle"; checkSubframes?: boolean; wander?: boolean; onTrace?: (detail: string) => void } = {},
): Promise<ClickPointResult> {
  const startedAt = Date.now();
  if (!session.pointerClick) throw new Error("当前浏览器驱动不支持坐标点击");
  const beforeUrl = await session.currentUrl().catch(() => "");
  const beforeText = await session.pageText().catch(() => "");
  const beforeSubSig = options.checkSubframes
    ? snapshotCaptchaSignature(await session.snapshot().catch(() => null))
    : "";
  // 挂一个观察器：URL/文本都没变、但确实发生了 DOM 变更或焦点转移时，也算"点到了"
  await session
    .evalString(`(() => {
      const describeActive = (el) => {
        if (!el) return "";
        if (el === document.body) return "BODY";
        if (el === document.documentElement) return "HTML";
        const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { top: 0, left: 0 };
        const cls = typeof el.className === "string" ? el.className.trim().slice(0, 24) : "";
        return el.tagName + "#" + (el.id || "") + "." + cls + "@" + Math.round(r.top) + "," + Math.round(r.left);
      };
      window.__lbDescribeActive = describeActive;
      window.__lbMut = 0;
      window.__lbActiveBefore = describeActive(document.activeElement);
      if (window.__lbObserver) { try { window.__lbObserver.disconnect(); } catch {} }
      window.__lbObserver = new MutationObserver((list) => { window.__lbMut += list.length; });
      window.__lbObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    })()`)
    .catch(() => undefined);
  const traced = await session.pointerClick(point.x, point.y, { button: options.button ?? "left", wander: options.wander });
  options.onTrace?.(describePointerTrace(traced));
  await session.wait(options.settleMs ?? 1400);
  const afterUrl = await session.currentUrl().catch(() => "");
  const afterText = await session.pageText().catch(() => "");
  const probe = await session
    .evalString<{ mut: number; active: string; before: string }>(`(() => ({
      mut: window.__lbMut || 0,
      active: typeof window.__lbDescribeActive === "function"
        ? window.__lbDescribeActive(document.activeElement)
        : ((document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || ""),
      before: window.__lbActiveBefore || "",
    }))()`)
    .catch(() => ({ mut: 0, active: "", before: "" }));
  const focusMoved = probe.active !== "" && !/^(BODY|HTML|MAIN|SECTION|ARTICLE)(?:#|$)/i.test(probe.active) && probe.active !== probe.before;
  let changed = afterUrl !== beforeUrl || afterText !== beforeText || probe.mut > 0 || focusMoved;
  let subframeChanged = false;
  if (!changed && options.checkSubframes) {
    const afterSubSig = snapshotCaptchaSignature(await session.snapshot().catch(() => null));
    if (afterSubSig && afterSubSig !== beforeSubSig) {
      changed = true;
      subframeChanged = true;
    }
  }
  return {
    clicked: true,
    changed,
    beforeUrl,
    afterUrl,
    elapsedMs: Date.now() - startedAt,
    detail:
      `点击 (${point.x.toFixed(0)},${point.y.toFixed(0)}) → ` +
      (changed
        ? `页面已变化（${afterUrl !== beforeUrl ? "URL" : afterText !== beforeText ? "文本" : subframeChanged ? "子框/验证状态" : focusMoved ? `焦点→${probe.active}` : `DOM 变更 ${probe.mut}`}）`
        : "页面无变化"),
  };
}
