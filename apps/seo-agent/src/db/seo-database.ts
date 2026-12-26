import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from "sql.js";

import "../config/env.js";
import { appRoot } from "../config/env.js";
import { LinkStore } from "../linkbuilder/store.js";
import { type NativeSqliteAdapter, openNativeSqliteAsSqlJs } from "./native-sqlite-adapter.js";

const STORED_RAW_JSON_MAX_CHARS = 4000;
const STORED_PROJECT_ASSETS_JSON_MAX_CHARS = 1_500_000;

export type TagInput = {
  level: 1 | 2;
  name: string;
  parentName?: string;
  description?: string;
};

export type BlacklistedDomainInput = {
  domain: string;
};

export type OutreachTaskInput = {
  name: string;
  projectSummary?: string | null;
  landingPageUrl: string;
  senderEmail?: string | null;
  imageUrl?: string | null;
  assets?: unknown;
};

export type OutreachTaskUpdateInput = Partial<OutreachTaskInput>;

export type PaginationInput = {
  limit?: number;
  offset?: number;
};

export type OutreachTaskTargetPatch = {
  status: "pending" | "claimed" | "running" | "sent" | "manual_required" | "failed" | "skipped" | "excluded";
  statusReason?: string | null;
  generatedContent?: string | null;
  raw?: unknown;
  submittedAt?: string | null;
};

export type PluginSiteProfileInput = {
  sourceHost: string;
  categoryName: string;
  subcategoryName: string;
  submissionType: string;
  paidRequired: boolean | null;
  loginRequired: boolean | null;
  reciprocalRequired: boolean | null;
  autoSubmitPossible: boolean | null;
  summary: string;
  confidence: number;
  analyzedUrl: string;
  raw?: unknown;
};

type FilterValue = string | string[] | undefined;

export type BacklinkLibraryFilterInput = {
  category?: string | string[];
  subcategory?: string | string[];
  linkType?: string | string[];
  paid?: string | string[];
  login?: string | string[];
  analyzed?: string | string[];
};

let sqlPromise: Promise<SqlJsStatic> | undefined;
let databasePromise: Promise<SeoDatabase> | undefined;

const PERSIST_DELAY_MS = Number(process.env.SEO_AGENT_PERSIST_DELAY_MS ?? 800);
const openDatabases = new Set<SeoDatabase>();
const beforeExitHooks = new Set<() => Promise<void> | void>();
let exitHooked = false;
let shuttingDown = false;

/** 注册进程收到退出信号前需要执行的异步清理钩子（如优雅关闭 Ego 浏览器窗口），总限时 5 秒。 */
export function registerBeforeExitHook(hook: () => Promise<void> | void) {
  beforeExitHooks.add(hook);
}

function lockPath(dbPath: string) { return `${dbPath}.lock`; }

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** One writer per database file. A lock left by a crashed process is detected by its dead pid and taken over. */
function acquireDatabaseLock(dbPath: string) {
  const path = lockPath(dbPath);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8").trim());
      if (holder === process.pid) return;
      if (holder && processAlive(holder)) throw new DatabaseLockedError(holder, dbPath);
      rmSync(path, { force: true });
    }
  }
  throw new Error(`无法获取数据库锁：${path}`);
}

function releaseDatabaseLock(dbPath: string) {
  try {
    if (Number(readFileSync(lockPath(dbPath), "utf8").trim()) === process.pid) rmSync(lockPath(dbPath), { force: true });
  } catch { /* already gone */ }
}

export class DatabaseLockedError extends Error {
  constructor(readonly holderPid: number, dbPath: string) {
    super(`另一个 SEO 服务进程（pid ${holderPid}）正在使用数据库 ${dbPath}。同一数据库只能有一个服务进程，请先停止它，或用 SEO_AGENT_DB_PATH 指向别的数据库。`);
  }
}

/** Pending changes must reach the disk when the service is stopped normally. */
function hookProcessExit() {
  if (exitHooked) return;
  exitHooked = true;
  const finish = () => { for (const database of [...openDatabases]) database.close(); };
  process.on("exit", finish);
  const gracefulExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (beforeExitHooks.size > 0) {
        await Promise.race([
          Promise.allSettled([...beforeExitHooks].map((fn) => Promise.resolve().then(() => fn()))),
          new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
    } finally {
      finish();
      process.exit(0);
    }
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { void gracefulExit(); });
}

function getDatabasePath() {
  const configuredPath = process.env.SEO_AGENT_DB_PATH ?? "data/seo-tools.sqlite";
  return resolve(appRoot, configuredPath);
}

function normalizeDomainInput(input: string) {
  const raw = input.trim().toLowerCase();
  if (!raw) {
    throw new Error("domain is required");
  }

  let hostname = raw;
  try {
    hostname = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    hostname = raw.split(/[/?#]/)[0];
  }

  const normalized = hostname
    .replace(/^www\./, "")
    .replace(/\.$/, "")
    .trim();

  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(normalized)) {
    throw new Error("请输入有效域名，例如 example.com");
  }

  return normalized;
}

function normalizeHostname(input: unknown) {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}

function randomId() {
  return randomUUID();
}

function toFilterValues(value: FilterValue) {
  return (Array.isArray(value) ? value : value ? [value] : [])
    .map((item) => item.trim())
    .filter(Boolean);
}

function addTextFilterCondition(
  conditions: string[],
  params: SqlValue[],
  columnName: string,
  value: FilterValue,
) {
  const values = toFilterValues(value);
  if (!values.length) return;

  conditions.push(`${columnName} IN (${values.map(() => "?").join(", ")})`);
  params.push(...values);
}

function addBooleanFilterCondition(
  conditions: string[],
  params: SqlValue[],
  columnName: string,
  value: FilterValue,
) {
  const values = toFilterValues(value)
    .filter((item) => item === "yes" || item === "no");
  if (!values.length || (values.includes("yes") && values.includes("no"))) return;

  conditions.push(`${columnName} IN (${values.map(() => "?").join(", ")})`);
  params.push(...values.map((item) => item === "yes" ? 1 : 0));
}

function addAnalyzedFilterCondition(conditions: string[], value: FilterValue) {
  const values = toFilterValues(value)
    .filter((item) => item === "yes" || item === "no");
  if (!values.length || (values.includes("yes") && values.includes("no"))) return;

  if (values.includes("yes")) {
    conditions.push("analysis.status = 'completed' AND analysis.paid_required IS NOT NULL AND analysis.login_required IS NOT NULL AND analysis.link_type_tag_id IS NOT NULL");
    return;
  }

  conditions.push("(analysis.status IS NULL OR analysis.status != 'completed' OR analysis.paid_required IS NULL OR analysis.login_required IS NULL OR analysis.link_type_tag_id IS NULL)");
}

async function loadSql() {
  if (!sqlPromise) {
    const require = createRequire(import.meta.url);
    const wasmPath = dirname(require.resolve("sql.js/dist/sql-wasm.wasm"));
    sqlPromise = initSqlJs({
      locateFile: (file) => resolve(wasmPath, file),
    });
  }

  return sqlPromise;
}

export async function getSeoDatabase() {
  if (!databasePromise) {
    databasePromise = SeoDatabase.open();
  }

  return databasePromise;
}

export class SeoDatabase {
  readonly links: LinkStore;
  readonly driver: "native" | "sqljs";

  private constructor(
    private readonly db: Database,
    private readonly dbPath: string,
    private readonly nativeAdapter: NativeSqliteAdapter | null = null,
  ) {
    this.driver = nativeAdapter ? "native" : "sqljs";
    this.links = new LinkStore(db, () => this.persist(), () => this.flush());
  }

  static async open() {
    const dbPath = getDatabasePath();
    mkdirSync(dirname(dbPath), { recursive: true });

    // 保留单进程独占文件锁，避免多实例并发写冲突；默认使用 Node 24 原生 node:sqlite WAL 避免百兆全库导出卡顿。
    acquireDatabaseLock(dbPath);
    const preferSqlJs = (process.env.SEO_AGENT_SQLITE_DRIVER ?? "native").trim().toLowerCase() === "sqljs";
    let db: Database;
    let nativeAdapter: NativeSqliteAdapter | null = null;
    if (!preferSqlJs) {
      const opened = openNativeSqliteAsSqlJs(dbPath);
      db = opened.db;
      nativeAdapter = opened.adapter;
    } else {
      const SQL = await loadSql();
      db = existsSync(dbPath) ? new SQL.Database(readFileSync(dbPath)) : new SQL.Database();
    }
    const seoDb = new SeoDatabase(db, dbPath, nativeAdapter);
    openDatabases.add(seoDb);
    hookProcessExit();
    seoDb.migrate();
    seoDb.links.init();
    seoDb.flush();
    return seoDb;
  }

  storageStats() {
    if (this.nativeAdapter) return this.nativeAdapter.stats();
    return { driver: "sqljs" as const, journalMode: "memory", writes: 0, lastWriteMs: 0 };
  }

  listPluginBacklinkSyncRecords(pagination: PaginationInput = {}) {
    const limit = pagination.limit ?? 200;
    const offset = pagination.offset ?? 0;
    return this.selectAll(
      `
        SELECT
          records.*,
          profile.category_name,
          profile.subcategory_name,
          profile.submission_type,
          profile.auto_submit_possible,
          profile.summary AS profile_summary,
          domain_category.name AS domain_category_name,
          domain_subcategory.name AS domain_subcategory_name,
          link_type.name AS link_type_name,
          analysis.summary AS domain_summary,
          analysis.paid_required,
          analysis.login_required,
          analysis.reusable_placement
        FROM backlink_records records
        LEFT JOIN backlink_site_profiles profile
          ON profile.source_host = records.source_host
        LEFT JOIN backlink_domain_analysis analysis
          ON analysis.source_host = records.source_host
        LEFT JOIN backlink_tags domain_category
          ON domain_category.id = analysis.category_tag_id
        LEFT JOIN backlink_tags domain_subcategory
          ON domain_subcategory.id = analysis.subcategory_tag_id
        LEFT JOIN backlink_link_type_tags link_type
          ON link_type.id = analysis.link_type_tag_id
        ORDER BY records.last_seen DESC
        LIMIT ?
        OFFSET ?
      `,
      [limit, offset],
    );
  }

  countPluginBacklinkSyncRecords() {
    const row = this.selectOne("SELECT COUNT(*) AS count FROM backlink_records");
    return Number(row?.count ?? 0);
  }

  listOutreachTasks() {
    return this.selectAll(
      `
        SELECT
          tasks.*,
          COUNT(targets.id) AS target_count,
          SUM(CASE WHEN targets.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN targets.status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
          SUM(CASE WHEN targets.status = 'manual_required' THEN 1 ELSE 0 END) AS manual_count,
          SUM(CASE WHEN targets.status = 'failed' THEN 1 ELSE 0 END) AS failed_count
        FROM outreach_tasks tasks
        LEFT JOIN outreach_task_targets targets
          ON targets.task_id = tasks.id
        GROUP BY tasks.id
        ORDER BY tasks.created_at DESC
      `,
    );
  }

  createOutreachTask(input: OutreachTaskInput) {
    const id = randomId();
    const name = input.name.trim();
    const landingPageUrl = input.landingPageUrl.trim();
    if (!name) {
      throw new Error("任务名称不能为空");
    }
    if (!landingPageUrl) {
      throw new Error("落地页 URL 不能为空");
    }

    this.db.run(
      `
        INSERT INTO outreach_tasks (
          id, name, project_summary, landing_page_url, sender_email,
          image_url, project_assets_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'))
      `,
      [
        id,
        name,
        input.projectSummary?.trim() || null,
        landingPageUrl,
        input.senderEmail?.trim() || null,
        input.imageUrl?.trim() || null,
        serializeJsonForStorage(input.assets, STORED_PROJECT_ASSETS_JSON_MAX_CHARS),
      ],
    );
    this.persist();
    return this.getOutreachTask(id);
  }

  listPluginProjects() {
    return this.listOutreachTasks();
  }

  createPluginProject(input: OutreachTaskInput) {
    return this.createOutreachTask(input);
  }

  updatePluginProject(projectId: string, input: OutreachTaskUpdateInput) {
    const current = this.getOutreachTask(projectId);
    if (!current) {
      throw new Error("项目不存在");
    }

    const name = input.name === undefined ? String(current.name ?? "") : input.name.trim();
    const landingPageUrl = input.landingPageUrl === undefined
      ? String(current.landing_page_url ?? "")
      : input.landingPageUrl.trim();
    if (!name) {
      throw new Error("项目名称不能为空");
    }
    if (!landingPageUrl) {
      throw new Error("落地页 URL 不能为空");
    }

    const projectSummary = input.projectSummary === undefined
      ? (typeof current.project_summary === "string" ? current.project_summary : null)
      : input.projectSummary?.trim() || null;
    const senderEmail = input.senderEmail === undefined
      ? (typeof current.sender_email === "string" ? current.sender_email : null)
      : input.senderEmail?.trim() || null;
    const imageUrl = input.imageUrl === undefined
      ? (typeof current.image_url === "string" ? current.image_url : null)
      : input.imageUrl?.trim() || null;
    const assetsJson = input.assets === undefined
      ? (typeof current.project_assets_json === "string" ? current.project_assets_json : null)
      : serializeJsonForStorage(input.assets, STORED_PROJECT_ASSETS_JSON_MAX_CHARS);

    this.db.run(
      `
        UPDATE outreach_tasks
        SET name = ?,
            project_summary = ?,
            landing_page_url = ?,
            sender_email = ?,
            image_url = ?,
            project_assets_json = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `,
      [
        name,
        projectSummary,
        landingPageUrl,
        senderEmail,
        imageUrl,
        assetsJson,
        projectId,
      ],
    );
    this.persist();
    return this.getOutreachTask(projectId);
  }

  deletePluginProject(projectId: string) {
    const current = this.getOutreachTask(projectId);
    if (!current) {
      throw new Error("项目不存在");
    }
    this.db.run("DELETE FROM outreach_task_targets WHERE task_id = ?", [projectId]);
    this.db.run("DELETE FROM outreach_tasks WHERE id = ?", [projectId]);
    this.persist();
    return { deleted: true, projectId };
  }

  claimPluginBacklink(projectId: string) {
    const task = this.getOutreachTask(projectId);
    if (!task) {
      throw new Error("项目不存在");
    }

    const candidate = this.selectPluginClaimCandidate(projectId, true) ??
      this.selectPluginClaimCandidate(projectId, false);
    if (!candidate?.source_host || !candidate.source_url) {
      return null;
    }

    const sourceHost = String(candidate.source_host);
    this.db.run(
      `
        INSERT INTO outreach_task_targets (
          task_id, source_host, source_url, status, status_reason, created_at, updated_at
        ) VALUES (?, ?, ?, 'claimed', '插件领取', datetime('now'), datetime('now'))
        ON CONFLICT(task_id, source_host) DO NOTHING
      `,
      [projectId, sourceHost, String(candidate.source_url)],
    );
    this.db.run("UPDATE outreach_tasks SET updated_at = datetime('now') WHERE id = ?", [projectId]);
    this.persist();
    return this.getPluginTarget(projectId, sourceHost);
  }

  listPluginAvailableBacklinks(projectId: string, limit = 80) {
    const task = this.getOutreachTask(projectId);
    if (!task) {
      throw new Error("项目不存在");
    }
    return this.selectAll(
      `
        SELECT
          records.source_host,
          COALESCE(MAX(project_target.source_url), MIN(records.source_url)) AS source_url,
          MIN(records.target_host) AS target_host,
          MIN(records.target_url) AS target_url,
          MAX(records.source_title) AS source_title,
          MAX(records.authority_score) AS authority_score,
          MAX(records.last_seen) AS last_seen,
          COALESCE(MAX(project_target.status), 'available') AS status,
          MAX(project_target.status_reason) AS status_reason,
          MAX(project_target.submitted_at) AS submitted_at,
          MAX(project_target.updated_at) AS project_updated_at,
          profile.category_name,
          profile.subcategory_name,
          profile.submission_type,
          profile.auto_submit_possible,
          profile.summary AS profile_summary,
          analysis.status AS analysis_status,
          analysis.reusable_placement,
          analysis.paid_required,
          analysis.login_required,
          domain_category.name AS domain_category_name,
          domain_subcategory.name AS domain_subcategory_name,
          link_type.name AS link_type_name,
          analysis.summary AS domain_summary
        FROM backlink_records records
        LEFT JOIN backlink_site_profiles profile
          ON profile.source_host = records.source_host
        LEFT JOIN backlink_domain_analysis analysis
          ON analysis.source_host = records.source_host
        LEFT JOIN backlink_tags domain_category
          ON domain_category.id = analysis.category_tag_id
        LEFT JOIN backlink_tags domain_subcategory
          ON domain_subcategory.id = analysis.subcategory_tag_id
        LEFT JOIN backlink_link_type_tags link_type
          ON link_type.id = analysis.link_type_tag_id
        LEFT JOIN outreach_task_targets project_target
          ON project_target.task_id = ?
          AND project_target.source_host = records.source_host
        WHERE NOT EXISTS (
            SELECT 1
            FROM backlink_domain_blacklist blacklist
            WHERE records.source_host = blacklist.domain
              OR records.source_host LIKE '%.' || blacklist.domain
          )
          AND NOT EXISTS (
            SELECT 1
            FROM backlink_global_status global_status
            WHERE global_status.source_host = records.source_host
              AND global_status.status = 'excluded'
          )
        GROUP BY records.source_host
        ORDER BY
          CASE WHEN profile.source_host IS NULL THEN 0 ELSE 1 END ASC,
          COALESCE(MAX(records.authority_score), 0) DESC,
          MAX(records.last_seen) DESC
        LIMIT ?
      `,
      [projectId, Math.max(1, Math.min(5000, limit))],
    );
  }

  selectPluginBacklink(projectId: string, sourceHost: string) {
    const task = this.getOutreachTask(projectId);
    if (!task) {
      throw new Error("项目不存在");
    }
    const normalizedHost = normalizeHostname(sourceHost);
    const candidate = this.selectOne(
      `
        SELECT
          records.source_host,
          MIN(records.source_url) AS source_url
        FROM backlink_records records
        WHERE records.source_host = ?
          AND NOT EXISTS (
            SELECT 1
            FROM backlink_domain_blacklist blacklist
            WHERE records.source_host = blacklist.domain
              OR records.source_host LIKE '%.' || blacklist.domain
          )
          AND NOT EXISTS (
            SELECT 1
            FROM backlink_global_status global_status
            WHERE global_status.source_host = records.source_host
              AND global_status.status = 'excluded'
          )
        GROUP BY records.source_host
        LIMIT 1
      `,
      [normalizedHost],
    );
    if (!candidate?.source_host || !candidate.source_url) {
      throw new Error("这个来源不在可发送列表中");
    }
    this.db.run(
      `
        INSERT INTO outreach_task_targets (
          task_id, source_host, source_url, status, status_reason, created_at, updated_at
        ) VALUES (?, ?, ?, 'claimed', '插件选择', datetime('now'), datetime('now'))
        ON CONFLICT(task_id, source_host) DO UPDATE SET
          updated_at = datetime('now')
      `,
      [projectId, String(candidate.source_host), String(candidate.source_url)],
    );
    this.db.run("UPDATE outreach_tasks SET updated_at = datetime('now') WHERE id = ?", [projectId]);
    this.persist();
    return this.getPluginTarget(projectId, normalizedHost);
  }

  listPluginTargets(projectId: string) {
    return this.listOutreachTaskTargets(projectId);
  }

  getPluginTarget(projectId: string, sourceHost: string) {
    return this.selectOne(
      `
        SELECT
          targets.*,
          records.target_host,
          records.target_url,
          records.anchor_text,
          records.authority_score,
          records.source_title,
          profile.category_name,
          profile.subcategory_name,
          profile.submission_type,
          profile.auto_submit_possible,
          profile.summary AS profile_summary
        FROM outreach_task_targets targets
        LEFT JOIN (
          SELECT
            source_host,
            MIN(target_host) AS target_host,
            MIN(target_url) AS target_url,
            MAX(anchor_text) AS anchor_text,
            MAX(authority_score) AS authority_score,
            MAX(source_title) AS source_title
          FROM backlink_records
          GROUP BY source_host
        ) records
          ON records.source_host = targets.source_host
        LEFT JOIN backlink_site_profiles profile
          ON profile.source_host = targets.source_host
        WHERE targets.task_id = ?
          AND targets.source_host = ?
        LIMIT 1
      `,
      [projectId, sourceHost],
    );
  }

  updatePluginTargetStatus(projectId: string, sourceHost: string, patch: OutreachTaskTargetPatch) {
    this.db.run(
      `
        UPDATE outreach_task_targets
        SET status = ?,
            status_reason = ?,
            generated_content = COALESCE(?, generated_content),
            raw_json = COALESCE(?, raw_json),
            submitted_at = COALESCE(?, submitted_at),
            updated_at = datetime('now')
        WHERE task_id = ?
          AND source_host = ?
      `,
      [
        patch.status,
        patch.statusReason ?? null,
        patch.generatedContent ?? null,
        serializeJsonForStorage(patch.raw),
        patch.submittedAt ?? null,
        projectId,
        normalizeHostname(sourceHost),
      ],
    );
    this.db.run("UPDATE outreach_tasks SET updated_at = datetime('now') WHERE id = ?", [projectId]);
    this.persist();
    return this.getPluginTarget(projectId, normalizeHostname(sourceHost));
  }

  markPluginTargetSubmittedAndUsable(projectId: string, sourceHost: string, reason?: string | null) {
    const normalizedHost = normalizeHostname(sourceHost);
    const target = this.updatePluginTargetStatus(projectId, normalizedHost, {
      status: "sent",
      statusReason: reason || "用户确认已完成提交，标记为可用来源",
      submittedAt: new Date().toISOString(),
    });

    const categoryId = this.ensureTag({
      level: 1,
      name: "其他",
      description: "Manually confirmed backlink source category.",
    });
    const subcategoryId = this.ensureTag({
      level: 2,
      name: "人工确认可用",
      parentName: "其他",
      description: "Backlink source manually marked as reusable.",
    });
    const linkTypeId = this.ensureLinkTypeTag({
      name: "人工提交外链",
      description: "Backlink placement manually completed by plugin user.",
    });

    this.db.run(
      `
        INSERT INTO backlink_domain_analysis (
          source_host, status, category_tag_id, subcategory_tag_id, paid_required,
          login_required, link_type_tag_id, embedded_editorial_link, reusable_placement,
          confidence, summary, reasoning, analyzed_url, analyzed_at
        ) VALUES (?, 'completed', ?, ?, NULL, NULL, ?, 0, 1, 1, ?, ?, ?, datetime('now'))
        ON CONFLICT(source_host) DO UPDATE SET
          status = 'completed',
          category_tag_id = COALESCE(backlink_domain_analysis.category_tag_id, excluded.category_tag_id),
          subcategory_tag_id = COALESCE(backlink_domain_analysis.subcategory_tag_id, excluded.subcategory_tag_id),
          link_type_tag_id = COALESCE(backlink_domain_analysis.link_type_tag_id, excluded.link_type_tag_id),
          embedded_editorial_link = COALESCE(backlink_domain_analysis.embedded_editorial_link, excluded.embedded_editorial_link),
          reusable_placement = 1,
          confidence = MAX(COALESCE(backlink_domain_analysis.confidence, 0), excluded.confidence),
          summary = COALESCE(backlink_domain_analysis.summary, excluded.summary),
          reasoning = excluded.reasoning,
          analyzed_url = COALESCE(NULLIF(backlink_domain_analysis.analyzed_url, ''), excluded.analyzed_url),
          analyzed_at = datetime('now')
      `,
      [
        normalizedHost,
        categoryId,
        subcategoryId,
        linkTypeId,
        "插件人工完成提交，已确认该来源可复用。",
        reason || "用户在 Chrome 插件中点击完成提交，并标记此条可用。",
        String(target?.source_url ?? ""),
      ],
    );
    this.persist();
    return {
      target: this.getPluginTarget(projectId, normalizedHost),
      analysis: this.selectOne("SELECT * FROM backlink_domain_analysis WHERE source_host = ?", [normalizedHost]),
    };
  }

  excludePluginBacklink(projectId: string, sourceHost: string, reason?: string | null) {
    const normalizedHost = normalizeHostname(sourceHost);
    this.db.run(
      `
        INSERT INTO backlink_global_status (
          source_host, status, reason, created_at, updated_at
        ) VALUES (?, 'excluded', ?, datetime('now'), datetime('now'))
        ON CONFLICT(source_host) DO UPDATE SET
          status = 'excluded',
          reason = excluded.reason,
          updated_at = datetime('now')
      `,
      [normalizedHost, reason?.trim() || null],
    );
    const target = this.updatePluginTargetStatus(projectId, normalizedHost, {
      status: "excluded",
      statusReason: reason || "用户全局排除",
    });
    this.persist();
    return target;
  }

  upsertPluginSiteProfile(input: PluginSiteProfileInput) {
    const sourceHost = normalizeHostname(input.sourceHost);
    this.ensureTag({
      level: 1,
      name: input.categoryName,
      description: "Plugin-generated backlink source category.",
    });
    this.ensureTag({
      level: 2,
      name: input.subcategoryName,
      parentName: input.categoryName,
      description: "Plugin-generated backlink source subcategory.",
    });
    this.ensureLinkTypeTag({
      name: input.submissionType,
      description: "Plugin-generated submission or backlink placement type.",
    });

    this.db.run(
      `
        INSERT INTO backlink_site_profiles (
          source_host, category_name, subcategory_name, submission_type,
          paid_required, login_required, reciprocal_required, auto_submit_possible,
          summary, confidence, analyzed_url, analyzed_at, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
        ON CONFLICT(source_host) DO UPDATE SET
          category_name = excluded.category_name,
          subcategory_name = excluded.subcategory_name,
          submission_type = excluded.submission_type,
          paid_required = excluded.paid_required,
          login_required = excluded.login_required,
          reciprocal_required = excluded.reciprocal_required,
          auto_submit_possible = excluded.auto_submit_possible,
          summary = excluded.summary,
          confidence = excluded.confidence,
          analyzed_url = excluded.analyzed_url,
          analyzed_at = datetime('now'),
          raw_json = excluded.raw_json
      `,
      [
        sourceHost,
        input.categoryName.trim() || "其他",
        input.subcategoryName.trim() || "无法判断",
        input.submissionType.trim() || "无法判断",
        input.paidRequired === null ? null : Number(input.paidRequired),
        input.loginRequired === null ? null : Number(input.loginRequired),
        input.reciprocalRequired === null ? null : Number(input.reciprocalRequired),
        input.autoSubmitPossible === null ? null : Number(input.autoSubmitPossible),
        input.summary,
        input.confidence,
        input.analyzedUrl,
        serializeJsonForStorage(input.raw, 8000),
      ],
    );
    this.persist();
    return this.getPluginSiteProfile(sourceHost);
  }

  getPluginSiteProfile(sourceHost: string) {
    return this.selectOne(
      "SELECT * FROM backlink_site_profiles WHERE source_host = ?",
      [normalizeHostname(sourceHost)],
    );
  }

  getOutreachTask(taskId: string) {
    return this.selectOne(
      `
        SELECT
          tasks.*,
          COUNT(targets.id) AS target_count,
          SUM(CASE WHEN targets.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN targets.status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
          SUM(CASE WHEN targets.status = 'manual_required' THEN 1 ELSE 0 END) AS manual_count,
          SUM(CASE WHEN targets.status = 'failed' THEN 1 ELSE 0 END) AS failed_count
        FROM outreach_tasks tasks
        LEFT JOIN outreach_task_targets targets
          ON targets.task_id = tasks.id
        WHERE tasks.id = ?
        GROUP BY tasks.id
      `,
      [taskId],
    );
  }

  listOutreachTaskTargets(taskId: string) {
    return this.selectAll(
      `
        SELECT
          targets.*,
          analysis.status AS analysis_status,
          analysis.paid_required,
          analysis.login_required,
          analysis.reusable_placement,
          analysis.summary AS analysis_summary,
          analysis.reasoning AS analysis_reasoning,
          category.name AS category_name,
          subcategory.name AS subcategory_name,
          link_type.name AS link_type_name,
          (
            SELECT comment_links.outlink_url
            FROM backlink_comment_outlinks comment_links
            WHERE comment_links.source_host = targets.source_host
            ORDER BY comment_links.discovered_at DESC, comment_links.id DESC
            LIMIT 1
          ) AS latest_comment_outlink_url,
          (
            SELECT comment_links.anchor_text
            FROM backlink_comment_outlinks comment_links
            WHERE comment_links.source_host = targets.source_host
            ORDER BY comment_links.discovered_at DESC, comment_links.id DESC
            LIMIT 1
          ) AS latest_comment_anchor_text,
          (
            SELECT comment_links.context_text
            FROM backlink_comment_outlinks comment_links
            WHERE comment_links.source_host = targets.source_host
            ORDER BY comment_links.discovered_at DESC, comment_links.id DESC
            LIMIT 1
          ) AS latest_comment_context_text,
          (
            SELECT comment_links.author_name
            FROM backlink_comment_outlinks comment_links
            WHERE comment_links.source_host = targets.source_host
            ORDER BY comment_links.discovered_at DESC, comment_links.id DESC
            LIMIT 1
          ) AS latest_comment_author_name,
          (
            SELECT comment_links.published_at
            FROM backlink_comment_outlinks comment_links
            WHERE comment_links.source_host = targets.source_host
            ORDER BY comment_links.discovered_at DESC, comment_links.id DESC
            LIMIT 1
          ) AS latest_comment_published_at
        FROM outreach_task_targets targets
        LEFT JOIN backlink_domain_analysis analysis
          ON analysis.source_host = targets.source_host
        LEFT JOIN backlink_tags category
          ON category.id = analysis.category_tag_id
        LEFT JOIN backlink_tags subcategory
          ON subcategory.id = analysis.subcategory_tag_id
        LEFT JOIN backlink_link_type_tags link_type
          ON link_type.id = analysis.link_type_tag_id
        WHERE targets.task_id = ?
        ORDER BY targets.created_at DESC, targets.id DESC
      `,
      [taskId],
    );
  }

  addOutreachTaskTargets(taskId: string, sourceHosts: string[]) {
    const task = this.getOutreachTask(taskId);
    if (!task) {
      throw new Error("外联任务不存在");
    }

    let inserted = 0;
    let skipped = 0;
    for (const sourceHost of [...new Set(sourceHosts.map(normalizeHostname).filter(Boolean))]) {
      const backlink = this.getReusableBacklinkForOutreach(sourceHost);
      if (!backlink?.source_host || !backlink.source_url) {
        skipped += 1;
        continue;
      }

      const sourceHostValue = String(backlink.source_host);
      const sourceUrlValue = String(backlink.source_url);
      this.db.run(
        `
          INSERT INTO outreach_task_targets (
            task_id, source_host, source_url, status, created_at, updated_at
          ) VALUES (?, ?, ?, 'pending', datetime('now'), datetime('now'))
          ON CONFLICT(task_id, source_host) DO NOTHING
        `,
        [taskId, sourceHostValue, sourceUrlValue],
      );
      const changed = this.db.getRowsModified();
      inserted += changed;
      skipped += changed ? 0 : 1;
    }

    if (inserted > 0) {
      this.db.run("UPDATE outreach_tasks SET updated_at = datetime('now') WHERE id = ?", [taskId]);
    }
    this.persist();
    return { inserted, skipped };
  }

  updateOutreachTaskTarget(targetId: number, patch: OutreachTaskTargetPatch) {
    this.db.run(
      `
        UPDATE outreach_task_targets
        SET status = ?,
            status_reason = ?,
            generated_content = ?,
            raw_json = ?,
            submitted_at = COALESCE(?, submitted_at),
            updated_at = datetime('now')
        WHERE id = ?
      `,
      [
        patch.status,
        patch.statusReason ?? null,
        patch.generatedContent ?? null,
        serializeJsonForStorage(patch.raw),
        patch.submittedAt ?? null,
        targetId,
      ],
    );
    this.db.run(
      `
        UPDATE outreach_tasks
        SET updated_at = datetime('now')
        WHERE id = (
          SELECT task_id FROM outreach_task_targets WHERE id = ?
        )
      `,
      [targetId],
    );
    this.persist();
  }

  resetOutreachTaskTarget(taskId: string, targetId: number) {
    this.db.run(
      `
        UPDATE outreach_task_targets
        SET status = 'pending',
            status_reason = NULL,
            generated_content = NULL,
            raw_json = NULL,
            submitted_at = NULL,
            updated_at = datetime('now')
        WHERE task_id = ?
          AND id = ?
      `,
      [taskId, targetId],
    );
    const changed = this.db.getRowsModified();
    if (changed > 0) {
      this.db.run("UPDATE outreach_tasks SET updated_at = datetime('now') WHERE id = ?", [taskId]);
    }
    this.persist();
    return { reset: changed };
  }

  listAvailableOutreachBacklinks(taskId: string, filters: BacklinkLibraryFilterInput = {}) {
    const conditions: string[] = [
      "analysis.reusable_placement = 1",
      `
        NOT EXISTS (
          SELECT 1
          FROM backlink_domain_blacklist blacklist
          WHERE records.source_host = blacklist.domain
            OR records.source_host LIKE '%.' || blacklist.domain
        )
      `,
      `
        NOT EXISTS (
          SELECT 1
          FROM outreach_task_targets targets
          WHERE targets.task_id = ?
            AND targets.source_host = records.source_host
        )
      `,
    ];
    const params: SqlValue[] = [taskId];

    addTextFilterCondition(conditions, params, "category.name", filters.category);
    addTextFilterCondition(conditions, params, "subcategory.name", filters.subcategory);
    addTextFilterCondition(conditions, params, "link_type.name", filters.linkType);
    addBooleanFilterCondition(conditions, params, "analysis.paid_required", filters.paid);
    addBooleanFilterCondition(conditions, params, "analysis.login_required", filters.login);
    addAnalyzedFilterCondition(conditions, filters.analyzed);

    return this.selectAll(
      `
        SELECT
          records.source_host,
          MIN(records.source_url) AS source_url,
          MAX(records.source_title) AS source_title,
          MAX(records.authority_score) AS authority_score,
          analysis.status AS analysis_status,
          analysis.paid_required,
          analysis.login_required,
          analysis.reusable_placement,
          analysis.summary,
          category.name AS category_name,
          subcategory.name AS subcategory_name,
          link_type.name AS link_type_name
        FROM backlink_records records
        LEFT JOIN backlink_domain_analysis analysis
          ON analysis.source_host = records.source_host
        LEFT JOIN backlink_tags category
          ON category.id = analysis.category_tag_id
        LEFT JOIN backlink_tags subcategory
          ON subcategory.id = analysis.subcategory_tag_id
        LEFT JOIN backlink_link_type_tags link_type
          ON link_type.id = analysis.link_type_tag_id
        WHERE ${conditions.join(" AND ")}
        GROUP BY records.source_host
        ORDER BY MAX(records.last_seen) DESC
      `,
      params,
    );
  }

  private selectPluginClaimCandidate(projectId: string, requireUnprofiled: boolean) {
    const conditions = [
      `
        NOT EXISTS (
          SELECT 1
          FROM backlink_domain_blacklist blacklist
          WHERE records.source_host = blacklist.domain
            OR records.source_host LIKE '%.' || blacklist.domain
        )
      `,
      `
        NOT EXISTS (
          SELECT 1
          FROM backlink_global_status global_status
          WHERE global_status.source_host = records.source_host
            AND global_status.status = 'excluded'
        )
      `,
      `
        NOT EXISTS (
          SELECT 1
          FROM outreach_task_targets targets
          WHERE targets.task_id = ?
            AND targets.source_host = records.source_host
        )
      `,
    ];
    if (requireUnprofiled) {
      conditions.push("profile.source_host IS NULL");
    }

    return this.selectOne(
      `
        SELECT
          records.source_host,
          MIN(records.source_url) AS source_url,
          MIN(records.target_host) AS target_host,
          MIN(records.target_url) AS target_url,
          MAX(records.source_title) AS source_title,
          MAX(records.authority_score) AS authority_score,
          MAX(records.last_seen) AS last_seen
        FROM backlink_records records
        LEFT JOIN backlink_site_profiles profile
          ON profile.source_host = records.source_host
        WHERE ${conditions.join(" AND ")}
        GROUP BY records.source_host
        ORDER BY
          CASE WHEN profile.source_host IS NULL THEN 0 ELSE 1 END ASC,
          COALESCE(MAX(records.authority_score), 0) DESC,
          MAX(records.last_seen) DESC
        LIMIT 1
      `,
      [projectId],
    );
  }

  private getReusableBacklinkForOutreach(sourceHost: string) {
    return this.selectOne(
      `
        SELECT records.source_host, MIN(records.source_url) AS source_url
        FROM backlink_records records
        LEFT JOIN backlink_domain_analysis analysis
          ON analysis.source_host = records.source_host
        WHERE records.source_host = ?
          AND analysis.reusable_placement = 1
          AND NOT EXISTS (
            SELECT 1
            FROM backlink_domain_blacklist blacklist
            WHERE records.source_host = blacklist.domain
              OR records.source_host LIKE '%.' || blacklist.domain
          )
        GROUP BY records.source_host
        LIMIT 1
      `,
      [sourceHost],
    );
  }

  listTags() {
    return this.selectAll(
      `
        SELECT child.id, child.name, child.level, parent.name AS parent_name, child.description
        FROM backlink_tags child
        LEFT JOIN backlink_tags parent ON parent.id = child.parent_id
        ORDER BY child.level ASC, parent.name ASC, child.name ASC
      `,
    );
  }

  listLinkTypeTags() {
    return this.selectAll(
      `
        SELECT id, name, description, created_at
        FROM backlink_link_type_tags
        ORDER BY name ASC
      `,
    );
  }

  listBlacklistedDomains() {
    return this.selectAll(
      `
        SELECT id, domain, created_at
        FROM backlink_domain_blacklist
        ORDER BY created_at DESC
      `,
    );
  }

  addBlacklistedDomain(input: BlacklistedDomainInput) {
    const domain = normalizeDomainInput(input.domain);
    this.db.run(
      `
        INSERT INTO backlink_domain_blacklist (domain, created_at)
        VALUES (?, datetime('now'))
        ON CONFLICT(domain) DO NOTHING
      `,
      [domain],
    );
    this.persist();
    return { domain };
  }

  removeBlacklistedDomain(input: BlacklistedDomainInput) {
    const domain = normalizeDomainInput(input.domain);
    this.db.run("DELETE FROM backlink_domain_blacklist WHERE domain = ?", [domain]);
    this.persist();
    return { domain };
  }

  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;

  /**
   * Marks the database as changed. The file is rewritten at most once per PERSIST_DELAY_MS because exporting the whole
   * database costs tens of megabytes of I/O; every call site used to pay that on each single event.
   */
  persist() {
    // 原生 WAL 模式下每条语句/事务已直接增量落盘，无需再导出全库文件
    if (this.nativeAdapter) return;
    this.dirty = true;
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), PERSIST_DELAY_MS);
  }

  /** Writes pending changes immediately. Used for facts that must survive a crash (submit intent) and on exit. */
  flush() {
    if (this.nativeAdapter) return;
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.dirty && existsSync(this.dbPath)) return;
    this.dirty = false;
    const temporaryPath = `${this.dbPath}.tmp`;
    writeFileSync(temporaryPath, Buffer.from(this.db.export()));
    renameSync(temporaryPath, this.dbPath);
  }

  /** Flushes and releases the single-process lock. */
  close() {
    if (this.nativeAdapter) {
      this.nativeAdapter.close();
    } else {
      this.flush();
    }
    openDatabases.delete(this);
    if (!openDatabases.size) releaseDatabaseLock(this.dbPath);
  }

  private migrate() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS backlink_monitor_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        input_json TEXT NOT NULL,
        total_targets INTEGER NOT NULL,
        processed_targets INTEGER NOT NULL DEFAULT 0,
        inserted_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS backlink_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        target_url TEXT NOT NULL,
        target_host TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_host TEXT NOT NULL,
        anchor_text TEXT,
        authority_score INTEGER,
        page_score INTEGER,
        source_title TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        raw_json TEXT,
        UNIQUE(target_host, source_host)
      );

      CREATE TABLE IF NOT EXISTS backlink_monitor_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT
      );

      CREATE TABLE IF NOT EXISTS backlink_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER,
        level INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(parent_id, name)
      );

      CREATE TABLE IF NOT EXISTS backlink_domain_analysis (
        source_host TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        category_tag_id INTEGER,
        subcategory_tag_id INTEGER,
        link_type_tag_id INTEGER,
        paid_required INTEGER,
        login_required INTEGER,
        embedded_editorial_link INTEGER,
        reusable_placement INTEGER,
        confidence REAL,
        summary TEXT,
        reasoning TEXT,
        analyzed_url TEXT,
        analyzed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS backlink_domain_blacklist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backlink_link_type_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS backlink_comment_outlinks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_host TEXT NOT NULL,
        source_url TEXT NOT NULL,
        outlink_url TEXT NOT NULL,
        outlink_host TEXT NOT NULL,
        anchor_text TEXT,
        author_name TEXT,
        published_at TEXT,
        context_text TEXT,
        discovered_at TEXT NOT NULL,
        raw_json TEXT,
        UNIQUE(source_host, outlink_url)
      );

      CREATE TABLE IF NOT EXISTS backlink_global_status (
        source_host TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backlink_site_profiles (
        source_host TEXT PRIMARY KEY,
        category_name TEXT NOT NULL,
        subcategory_name TEXT NOT NULL,
        submission_type TEXT NOT NULL,
        paid_required INTEGER,
        login_required INTEGER,
        reciprocal_required INTEGER,
        auto_submit_possible INTEGER,
        summary TEXT,
        confidence REAL,
        analyzed_url TEXT,
        analyzed_at TEXT NOT NULL,
        raw_json TEXT
      );

      CREATE TABLE IF NOT EXISTS domain_registration_cache (
        domain TEXT PRIMARY KEY,
        registered_at TEXT,
        status TEXT NOT NULL,
        provider TEXT,
        checked_at TEXT NOT NULL,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS backlink_analysis_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        input_json TEXT NOT NULL,
        total_count INTEGER NOT NULL DEFAULT 0,
        processed_count INTEGER NOT NULL DEFAULT 0,
        analyzed_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        current_source_host TEXT,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS outreach_tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_summary TEXT,
        landing_page_url TEXT NOT NULL,
        sender_email TEXT,
        image_url TEXT,
        project_assets_json TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outreach_task_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        source_host TEXT NOT NULL,
        source_url TEXT NOT NULL,
        status TEXT NOT NULL,
        status_reason TEXT,
        generated_content TEXT,
        raw_json TEXT,
        submitted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, source_host)
      );
    `);
    this.addMissingColumn("backlink_domain_analysis", "link_type_tag_id", "INTEGER");
    this.addMissingColumn("backlink_domain_analysis", "embedded_editorial_link", "INTEGER");
    this.addMissingColumn("backlink_domain_analysis", "reusable_placement", "INTEGER");
    this.addMissingColumn("outreach_tasks", "image_url", "TEXT");
    this.addMissingColumn("outreach_tasks", "project_assets_json", "TEXT");
    this.seedTags();
    this.seedLinkTypeTags();
    this.cleanupMisplacedPlacementTags();
  }

  private seedTags() {
	    const seeds: Array<{ category: string; subcategories: string[] }> = [
	      { category: "目录/导航站", subcategories: ["行业导航站", "工具导航站", "AI工具目录", "SaaS目录", "黄页企业目录", "本地商家目录", "资源列表"] },
	      { category: "工具站", subcategories: ["AI工具站", "Mac应用站", "开发者工具", "生产力工具", "营销SEO工具", "设计工具", "文件转换工具"] },
	      { category: "资讯站", subcategories: ["科技资讯", "商业资讯", "医学健康资讯", "房产资讯", "生活方式资讯"] },
	      { category: "社区论坛", subcategories: ["开发者社区", "产品社区", "问答论坛"] },
	      { category: "博客内容", subcategories: ["科技博客", "商业博客", "医学健康博客", "个人博客", "行业博客", "教程文章"] },
	      { category: "目录站", subcategories: ["软件目录", "Mac软件目录", "AI工具目录", "公司目录", "资源列表"] },
	      { category: "产品展示/提交站", subcategories: ["Startup目录", "产品榜单", "Alternative页面", "Review榜单站", "Newsletter资源提交页"] },
	      { category: "商业服务", subcategories: ["SaaS服务", "代理服务", "电商服务", "营销服务"] },
	      { category: "其他", subcategories: ["无法判断", "低相关"] },
	    ];

    for (const seed of seeds) {
      this.ensureTag({ level: 1, name: seed.category, description: "Default top-level category." });
      for (const subcategory of seed.subcategories) {
        this.ensureTag({
          level: 2,
          name: subcategory,
          parentName: seed.category,
          description: "Default subcategory.",
        });
      }
    }
  }

  private seedLinkTypeTags() {
	    const seeds = [
	      "公开提交表单",
	      "联系表单",
	      "博客正文外链",
	      "博客评论外链",
	      "留言板外链",
	      "论坛帖子外链",
	      "工具站产品介绍",
	      "目录站收录",
	      "资源页推荐",
	      "用户资料页",
	      "广告赞助位",
	      "付费收录",
	      "需要反链交换",
	      "无提交入口",
	      "无法判断",
	    ];

    for (const name of seeds) {
      this.ensureLinkTypeTag({
        name,
        description: "Default backlink placement type.",
      });
    }
  }

  private cleanupMisplacedPlacementTags() {
    const misplacedNames = ["留言互动", "博客评论", "留言板", "访客簿", "评论区"];
    for (const name of misplacedNames) {
      const tag = this.selectOne("SELECT id FROM backlink_tags WHERE name = ?", [name]);
      if (!tag?.id) continue;
      this.db.run("DELETE FROM backlink_tags WHERE parent_id = ?", [Number(tag.id)]);
      this.db.run("DELETE FROM backlink_tags WHERE id = ?", [Number(tag.id)]);
    }
  }

  private ensureTag(input: TagInput) {
    const name = input.name.trim();
    const parentId = input.level === 2 ? this.ensureParentTag(input.parentName ?? "其他") : null;
    const existing = this.findTagId(name, input.level, parentId);
    if (existing) {
      return existing;
    }

    this.db.run(
      `
        INSERT INTO backlink_tags (parent_id, level, name, description)
        VALUES (?, ?, ?, ?)
      `,
      [parentId, input.level, name, input.description ?? null],
    );
    return this.findTagId(name, input.level, parentId);
  }

  private ensureLinkTypeTag(input: { name: string; description?: string }) {
    const name = input.name.trim() || "无法判断";
    const existing = this.selectOne("SELECT id FROM backlink_link_type_tags WHERE name = ?", [name]);
    if (existing?.id) {
      return Number(existing.id);
    }

    this.db.run(
      "INSERT INTO backlink_link_type_tags (name, description) VALUES (?, ?)",
      [name, input.description ?? null],
    );
    const created = this.selectOne("SELECT id FROM backlink_link_type_tags WHERE name = ?", [name]);
    return Number(created?.id ?? 0);
  }

  private addMissingColumn(tableName: string, columnName: string, definition: string) {
    const columns = this.selectAll(`PRAGMA table_info(${tableName})`);
    if (columns.some((column) => column.name === columnName)) {
      return;
    }
    this.db.run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }

  private ensureParentTag(name: string) {
    const normalizedName = name.trim() || "其他";
    const existing = this.findTagId(normalizedName, 1, null);
    if (existing) {
      return existing;
    }

    this.db.run(
      "INSERT INTO backlink_tags (parent_id, level, name, description) VALUES (NULL, 1, ?, ?)",
      [normalizedName, "Model-generated top-level category."],
    );
    return this.findTagId(normalizedName, 1, null);
  }

  private findTagId(name: string, level: 1 | 2, parentId: number | null) {
    const row = parentId === null
      ? this.selectOne(
        "SELECT id FROM backlink_tags WHERE name = ? AND level = ? AND parent_id IS NULL",
        [name, level],
      )
      : this.selectOne(
        "SELECT id FROM backlink_tags WHERE name = ? AND level = ? AND parent_id = ?",
        [name, level, parentId],
      );
    return row?.id ? Number(row.id) : 0;
  }

  private selectOne(sql: string, params: SqlValue[] = []) {
    return this.selectAll(sql, params)[0];
  }

  private selectAll(sql: string, params: SqlValue[] = []) {
    const statement = this.db.prepare(sql);
    statement.bind(params);
    const rows: Record<string, unknown>[] = [];

    while (statement.step()) {
      rows.push(statement.getAsObject());
    }

    statement.free();
    return rows;
  }
}

function serializeJsonForStorage(value: unknown, maxChars = STORED_RAW_JSON_MAX_CHARS) {
  if (value === undefined || value === null) {
    return null;
  }

  try {
    const json = JSON.stringify(value);
    if (json.length <= maxChars) {
      return json;
    }
    return JSON.stringify({
      truncated: true,
      originalLength: json.length,
      preview: json.slice(0, maxChars),
    });
  } catch (error) {
    return JSON.stringify({
      serializationError: error instanceof Error ? error.message : "Unable to serialize JSON",
    });
  }
}

function parseJsonObject(value: unknown) {
  if (typeof value !== "string" || !value.trim()) {
    return {} as Record<string, unknown>;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
