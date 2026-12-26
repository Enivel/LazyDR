export const SEO_SPACE_PREFIX: string;

export type EgoSpaceKind = "task" | "pool" | "profile" | "verify" | "login" | "probe" | "legacy" | "external";
export type EgoSpaceStatus = "active" | "waiting_human" | "zombie" | "pinned" | "external";

export type RawEgoTaskSpace = {
  id: number;
  name?: string;
  createdBy?: string;
  ownership?: string;
  pinned?: boolean;
  profileId?: string;
  profileName?: string;
  recentTabTitles?: string[];
  taskId?: string;
};

export type ActiveEgoSpaceRecord = {
  spaceId: number;
  sessionId?: string | null;
  sessionIds?: string[];
  kind: Exclude<EgoSpaceKind, "legacy" | "external">;
  label?: string;
  purpose?: string | null;
  createdAt: number;
  handedOff?: boolean;
};

export type EgoSpaceInfo = {
  spaceId: number;
  name: string;
  kind: EgoSpaceKind;
  label: string;
  legacy: boolean;
  managed: boolean;
  status: EgoSpaceStatus;
  canAutoClean: boolean;
  canClose: boolean;
  ownership: string;
  createdBy: string;
  pinned: boolean;
  profileId: string;
  profileName: string;
  recentTabTitles: string[];
  sessionId: string | null;
  sessionIds?: string[];
  purpose: string | null;
  createdAt: number | null;
  ageMs: number | null;
};

export type EgoSpacesSummary = {
  total: number;
  managedTotal: number;
  active: number;
  waitingHuman: number;
  zombie: number;
  pinned: number;
  external: number;
};

export type EgoSpacesSnapshot = {
  summary: EgoSpacesSummary;
  spaces: EgoSpaceInfo[];
};

export function formatManagedSpaceName(kind: string, label: string, seq?: number | string): string;
export function classifySpaceName(rawName: string): {
  managed: boolean;
  kind: EgoSpaceKind;
  label: string;
  legacy?: boolean;
};
export function inspectTaskSpaces(
  rawSpaces: RawEgoTaskSpace[],
  activeRecords: Map<number, ActiveEgoSpaceRecord> | ActiveEgoSpaceRecord[],
  now?: number,
): EgoSpacesSnapshot;
export function closeSpaceSafely(
  spaceId: number,
  api: {
    listTaskSpaces: () => Promise<RawEgoTaskSpace[]>;
    taskSpace: (id: number) => Promise<any>;
    takeOverTaskSpace: (id: number) => Promise<any>;
    claimTaskSpace: (id: number) => Promise<any>;
  },
  options?: {
    taskHandle?: any;
    allowExternal?: boolean;
    settleWaitMs?: number;
    cleanup?: { includePinned?: boolean; isActive?: (id: number) => boolean };
  },
): Promise<{ closed: boolean; alreadyGone?: boolean; retried?: boolean; reason?: string }>;
