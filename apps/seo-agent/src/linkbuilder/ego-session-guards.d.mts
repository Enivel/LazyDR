export declare const SUPPRESS_PERMISSION_PROMPTS_JS: string;

export declare function isPermissionPromptError(err: unknown): boolean;
export declare function isControlInterruptedError(err: unknown): boolean;
export declare function formatEgoControlError(err: unknown): string;

export interface SessionTabState {
  pages: Map<number, string>;
  labelToNum: Map<string, number>;
  nextNum: number;
  activeNum: number;
  controlInterrupted?: boolean;
}

export interface RawTaskTab {
  label?: string;
  page?: unknown;
}

export declare function reconcileSessionTabs(
  s: SessionTabState,
  fetchTabs: () => Promise<RawTaskTab[]>,
  options?: {
    adopt?: (page: unknown) => Promise<{ label: string }>;
    onNewPage?: (label: string) => Promise<void> | void;
    emptyRetryMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<RawTaskTab[] | null>;

export interface SubmissionContext {
  kind: "submit" | "normal" | "unknown";
  validationBlocked: boolean;
  validationErrors: string[];
  url: string;
}
export declare function submissionContextScript(action?: { ref?: string; key?: string }): string;

export type GoogleSessionState = "ok" | "signed_out" | "unknown";
export declare function probeGoogleSession(page: {
  goto(url: string, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(script: string): Promise<unknown>;
}): Promise<GoogleSessionState>;
