import type { ElementInfo } from "./browser.js";

export function detectCaptchaKindFromFrameUrl(url: string): "Cloudflare Turnstile" | "hCaptcha" | "reCAPTCHA" | null;
export function isCaptchaIframeUrl(url: string): boolean;
export function isNoiseIframeUrl(url: string, options?: { allowCaptcha?: boolean }): boolean;

export type EgoIframeMeta = {
  frameId: null;
  frameIndex: number;
  egoRef: string;
  egoRole: string;
  egoName: string;
  egoFrameUrl: string;
  egoOccurrence: number;
};

export function parseEgoIframeSnapshot(
  rawSnapshot: string,
  options?: {
    startFrameIndex?: number;
    skipUrls?: Set<string> | string[];
    maxElements?: number;
    maxTextChars?: number;
    allowCaptcha?: boolean;
  },
): {
  elements: ElementInfo[];
  metas: Map<string, EgoIframeMeta>;
  iframeText: string;
  links: Array<{ href: string; text: string; frameUrl: string }>;
};

export function findMatchingEgoRef(
  rawSnapshot: string,
  targetMeta: Partial<Pick<EgoIframeMeta, "egoFrameUrl" | "egoRole" | "egoName" | "egoOccurrence">> | null | undefined,
): string | null;
