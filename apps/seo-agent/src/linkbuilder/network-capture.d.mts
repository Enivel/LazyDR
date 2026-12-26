export type CapturedSubmitRequest = {
  requestId?: string;
  method: string;
  url: string;
  resourceType: string;
  payloadFormat: "json" | "form" | "multipart" | "unknown";
  fieldKeys: string[];
  hasCsrfOrNonce: boolean;
  hasCaptchaField: boolean;
  status: number | null;
  mimeType: string;
  state: "ok" | "error" | "pending";
  errorText: string;
  responsePreview: string;
  fetchBodyEligible?: boolean;
};

export function isNoiseNetworkUrl(rawUrl: string): boolean;
export function sanitizeEndpointUrl(rawUrl: string): string;
export function detectPayloadFormat(contentType?: string | null, postData?: string | null): CapturedSubmitRequest["payloadFormat"];
export function extractRequestFieldKeys(postData?: string | null, contentType?: string | null): {
  fieldKeys: string[];
  hasCsrfOrNonce: boolean;
  hasCaptchaField: boolean;
};
export function sanitizeResponsePreview(rawBody?: string | null, mimeType?: string | null): string;
export function parseCdpSubmitRequests(events: Array<{ method?: string; params?: Record<string, unknown> }>): CapturedSubmitRequest[];
export function sortAndCapCapturedRequests(list: CapturedSubmitRequest[]): CapturedSubmitRequest[];
export function summarizeSubmitNetworkForModel(requests: CapturedSubmitRequest[]): string;
export function formatApiEndpointNote(
  req: CapturedSubmitRequest,
  opts?: { auth?: string | null; captcha?: string | null },
): string;
