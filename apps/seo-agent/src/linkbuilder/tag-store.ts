import { notBlacklisted } from "./blacklist-sql.js";
import { createHash } from "node:crypto";
import type { Database, SqlValue } from "sql.js";
import {
  cleanTagName, DIMENSION_KEYS, isDimension, MIN_CREATE_CONFIDENCE, MIN_REUSE_CONFIDENCE, SEED_TAGS, SIMILARITY_THRESHOLD, TAG_DIMENSIONS,
  TAG_PROMPT_VERSION, tagKey, tagSimilarity,
} from "./tags.js";
import type { SiteTag, Tag, TagDimension, TagSource } from "./types.js";

export type { SiteTag, Tag };

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const placeholders = (values: unknown[]) => values.map(() => "?").join(",");
const NOT_BLACKLISTED = notBlacklisted("site.source_host");

export type TagMatch = "exact" | "alias" | "similar";
export type TagProposal = { dimension: string; name: string; confidence?: number };
export type TagOutcome = { tag: SiteTag; created: boolean; matchedBy: TagMatch | null };
export type TaggingInput = { host: string; title: string | null; linkType: string | null; language: string | null; placement: string | null; note: string };

/**
 * Tag dictionary and the site ↔ tag relation. Rules enforced here (not trusted to the model):
 * a proposed name is normalised and matched against existing names, aliases and near-duplicates of the
 * same dimension first; a new tag is created only when nothing fits.
 */
export class TagStore {
  constructor(private readonly db: Database, private readonly persist: () => void) {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS lb_tag_dimensions (key TEXT PRIMARY KEY, label TEXT NOT NULL, hint TEXT NOT NULL, sort INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lb_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dimension TEXT NOT NULL REFERENCES lb_tag_dimensions(key),
        name TEXT NOT NULL, name_key TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('ai','manual')),
        confidence REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(dimension, name_key)
      );
      CREATE TABLE IF NOT EXISTS lb_tag_aliases (
        dimension TEXT NOT NULL, alias_key TEXT NOT NULL, alias TEXT NOT NULL,
        tag_id INTEGER NOT NULL REFERENCES lb_tags(id) ON DELETE CASCADE,
        PRIMARY KEY (dimension, alias_key)
      );
      CREATE INDEX IF NOT EXISTS lb_tag_aliases_tag ON lb_tag_aliases(tag_id);
      CREATE TABLE IF NOT EXISTS lb_site_tags (
        source_host TEXT NOT NULL, tag_id INTEGER NOT NULL REFERENCES lb_tags(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('ai','manual')),
        state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','removed')),
        confidence REAL, created_at TEXT NOT NULL,
        PRIMARY KEY (source_host, tag_id)
      );
      CREATE INDEX IF NOT EXISTS lb_site_tags_tag ON lb_site_tags(tag_id, state);
      CREATE TABLE IF NOT EXISTS lb_site_tagging (
        source_host TEXT PRIMARY KEY, input_hash TEXT NOT NULL, prompt_version INTEGER NOT NULL, tagged_at TEXT NOT NULL
      );
    `);
  }

  /** Idempotent migration: dimensions are upserted, the seed vocabulary is written once. Runs after the sites table exists. */
  init() {
    this.db.run("PRAGMA foreign_keys = ON");
    TAG_DIMENSIONS.forEach((dimension, index) =>
      this.db.run("INSERT INTO lb_tag_dimensions (key,label,hint,sort) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET label=excluded.label, hint=excluded.hint, sort=excluded.sort", [dimension.key, dimension.label, dimension.hint, index]));
    if (!this.one("SELECT 1 FROM lb_meta WHERE key='site_tags_seeded'")) {
      this.tx(() => {
        for (const seed of SEED_TAGS) {
          const tag = this.insertTag(seed.dimension, cleanTagName(seed.name), "manual", null);
          for (const alias of seed.aliases) this.addAlias(tag.id, seed.dimension, alias);
        }
        this.db.run("INSERT INTO lb_meta (key,value) VALUES ('site_tags_seeded', ?)", [now()]);
      });
    }
    this.persist();
  }

  // ---------- sql helpers ----------
  private all(sql: string, params: SqlValue[] = []): Row[] {
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params);
      const rows: Row[] = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally { statement.free(); }
  }
  private one(sql: string, params: SqlValue[] = []) { return this.all(sql, params)[0]; }
  /** Writes are grouped; nested calls join the outer transaction. */
  private depth = 0;
  /** Groups several writes into one transaction and one database save (the whole file is rewritten on every save). */
  transaction<T>(run: () => T): T { return this.tx(run); }
  private tx<T>(run: () => T): T {
    if (this.depth > 0) return run();
    this.db.run("BEGIN IMMEDIATE");
    this.depth++;
    let result: T;
    try { result = run(); this.db.run("COMMIT"); } catch (error) { this.db.run("ROLLBACK"); throw error; } finally { this.depth--; }
    this.persist();
    return result;
  }

  // ---------- dictionary ----------
  private insertTag(dimension: TagDimension, name: string, source: TagSource, confidence: number | null) {
    const key = tagKey(name);
    if (!key) throw new Error("标签名不能为空");
    const ts = now();
    this.db.run("INSERT INTO lb_tags (dimension,name,name_key,source,confidence,created_at,updated_at) VALUES (?,?,?,?,?,?,?)", [dimension, name, key, source, confidence, ts, ts]);
    return { id: Number(this.one("SELECT last_insert_rowid() id")!.id), dimension, name, key };
  }
  private addAlias(tagId: number, dimension: TagDimension, alias: string) {
    const key = tagKey(alias);
    if (!key) return;
    this.db.run("INSERT OR IGNORE INTO lb_tag_aliases (dimension,alias_key,alias,tag_id) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lb_tags WHERE dimension = ? AND name_key = ?)", [dimension, key, alias.normalize("NFKC").trim(), tagId, dimension, key]);
  }

  private tagRow(row: Row): Tag {
    return {
      id: Number(row.id), dimension: row.dimension as TagDimension, name: String(row.name), source: row.source as TagSource,
      confidence: row.confidence == null ? null : Number(row.confidence), createdAt: String(row.created_at),
      aliases: row.aliases_json ? (JSON.parse(String(row.aliases_json)) as string[]).filter(Boolean).sort() : [], siteCount: Number(row.site_count ?? 0),
    };
  }
  private readonly tagSelect = `SELECT t.*,
      (SELECT json_group_array(a.alias) FROM lb_tag_aliases a WHERE a.tag_id = t.id) aliases_json,
      (SELECT COUNT(*) FROM lb_site_tags st JOIN lb_sites site ON site.source_host = st.source_host
        WHERE st.tag_id = t.id AND st.state = 'active' AND ${NOT_BLACKLISTED}) site_count
    FROM lb_tags t`;

  listDimensions() {
    return this.all("SELECT key, label, hint FROM lb_tag_dimensions ORDER BY sort").map((row) => ({ key: String(row.key) as TagDimension, label: String(row.label), hint: String(row.hint) }));
  }
  listTags(filter: { dimension?: string } = {}): Tag[] {
    const where = filter.dimension ? "WHERE t.dimension = ?" : "";
    return this.all(`${this.tagSelect} ${where} ORDER BY t.dimension, site_count DESC, t.name`, filter.dimension ? [filter.dimension] : []).map((row) => this.tagRow(row));
  }
  getTag(id: number): Tag | null {
    const row = this.one(`${this.tagSelect} WHERE t.id = ?`, [id]);
    return row ? this.tagRow(row) : null;
  }

  /**
   * Finds the existing tag a name stands for in one dimension: the name itself, a registered synonym,
   * or (above the similarity threshold) a near-duplicate such as a plural, other casing or spacing.
   */
  findTag(dimension: TagDimension, name: string): { tag: Tag; matchedBy: TagMatch } | null {
    const key = tagKey(name);
    if (!key) return null;
    const exact = this.one(`${this.tagSelect} WHERE t.dimension = ? AND t.name_key = ?`, [dimension, key]);
    if (exact) return { tag: this.tagRow(exact), matchedBy: "exact" };
    const alias = this.one("SELECT tag_id FROM lb_tag_aliases WHERE dimension = ? AND alias_key = ?", [dimension, key]);
    if (alias) { const tag = this.getTag(Number(alias.tag_id)); if (tag) return { tag, matchedBy: "alias" }; }
    let best: { id: number; score: number } | null = null;
    for (const row of this.all("SELECT id, name, name_key FROM lb_tags WHERE dimension = ?", [dimension])) {
      const score = tagSimilarity(name, String(row.name));
      if (score >= SIMILARITY_THRESHOLD && (!best || score > best.score)) best = { id: Number(row.id), score };
    }
    if (best) { const tag = this.getTag(best.id); if (tag) return { tag, matchedBy: "similar" }; }
    return null;
  }

  /** Human creation. A name that already exists (or is a synonym of an existing tag) is an error, never a duplicate. */
  createTag(dimension: string, rawName: string): Tag {
    if (!isDimension(dimension)) throw new Error("未知的标签维度");
    const name = cleanTagName(rawName);
    const found = this.findTag(dimension, name);
    if (found) throw new Error(`已存在相同或近似的标签「${found.tag.name}」`);
    return this.tx(() => this.getTag(this.insertTag(dimension, name, "manual", null).id)!);
  }

  /** Renames in place. The old name stays as a synonym so the AI keeps reusing this tag instead of re-creating it. */
  renameTag(id: number, rawName: string, dimension?: string): Tag {
    const tag = this.getTag(id);
    if (!tag) throw new Error("标签不存在");
    const name = cleanTagName(rawName);
    const target = (dimension ?? tag.dimension) as string;
    if (!isDimension(target)) throw new Error("未知的标签维度");
    if (target !== tag.dimension) throw new Error("不能跨维度移动标签；请在新维度新建后再合并站点");
    const key = tagKey(name);
    const clash = this.one("SELECT id, name FROM lb_tags WHERE dimension = ? AND name_key = ? AND id != ?", [tag.dimension, key, id])
      ?? this.one("SELECT t.id, t.name FROM lb_tag_aliases a JOIN lb_tags t ON t.id = a.tag_id WHERE a.dimension = ? AND a.alias_key = ? AND t.id != ?", [tag.dimension, key, id]);
    if (clash) throw new Error(`已有标签「${String(clash.name)}」与「${name}」重复，请使用合并`);
    this.tx(() => {
      this.db.run("DELETE FROM lb_tag_aliases WHERE dimension = ? AND alias_key = ? AND tag_id = ?", [tag.dimension, key, id]);
      this.db.run("UPDATE lb_tags SET name = ?, name_key = ?, updated_at = ? WHERE id = ?", [name, key, now(), id]);
      if (tagKey(tag.name) !== key) this.addAlias(id, tag.dimension, tag.name);
    });
    return this.getTag(id)!;
  }

  /** Moves every site of `fromId` onto `intoId` (a site never ends up with the tag twice) and keeps the old name as a synonym. */
  mergeTags(fromId: number, intoId: number): Tag {
    if (fromId === intoId) throw new Error("不能把标签合并到自己");
    const from = this.getTag(fromId), into = this.getTag(intoId);
    if (!from || !into) throw new Error("标签不存在");
    if (from.dimension !== into.dimension) throw new Error("只能合并同一维度的标签");
    this.tx(() => {
      for (const row of this.all("SELECT * FROM lb_site_tags WHERE tag_id = ?", [fromId])) {
        const existing = this.one("SELECT source, state FROM lb_site_tags WHERE source_host = ? AND tag_id = ?", [row.source_host as string, intoId]);
        if (!existing) {
          this.db.run("UPDATE lb_site_tags SET tag_id = ? WHERE source_host = ? AND tag_id = ?", [intoId, row.source_host as string, fromId]);
        } else {
          // Keep the stronger fact: an active/manual row beats an AI or removed one.
          const rank = (source: unknown, state: unknown) => (state === "active" ? 2 : 0) + (source === "manual" ? 1 : 0);
          if (rank(row.source, row.state) > rank(existing.source, existing.state)) {
            this.db.run("UPDATE lb_site_tags SET source = ?, state = ?, confidence = ? WHERE source_host = ? AND tag_id = ?", [row.source as string, row.state as string, (row.confidence as number | null) ?? null, row.source_host as string, intoId]);
          }
          this.db.run("DELETE FROM lb_site_tags WHERE source_host = ? AND tag_id = ?", [row.source_host as string, fromId]);
        }
      }
      this.db.run("UPDATE lb_tag_aliases SET tag_id = ? WHERE tag_id = ?", [intoId, fromId]);
      this.db.run("DELETE FROM lb_tags WHERE id = ?", [fromId]);
      this.addAlias(intoId, into.dimension, from.name);
      this.db.run("UPDATE lb_tags SET updated_at = ? WHERE id = ?", [now(), intoId]);
    });
    return this.getTag(intoId)!;
  }

  deleteTag(id: number) {
    if (!this.getTag(id)) throw new Error("标签不存在");
    this.tx(() => {
      this.db.run("DELETE FROM lb_site_tags WHERE tag_id = ?", [id]);
      this.db.run("DELETE FROM lb_tag_aliases WHERE tag_id = ?", [id]);
      this.db.run("DELETE FROM lb_tags WHERE id = ?", [id]);
    });
  }

  // ---------- site tags ----------
  siteTags(host: string): SiteTag[] {
    return this.all(`SELECT t.id, t.dimension, t.name, st.source, st.confidence FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
      WHERE st.source_host = ? AND st.state = 'active' ORDER BY t.dimension, t.name`, [host])
      .map((row) => ({ id: Number(row.id), dimension: row.dimension as TagDimension, name: String(row.name), source: row.source as TagSource, confidence: row.confidence == null ? null : Number(row.confidence) }));
  }

  /** Human attaches a tag, creating it (as a manual tag) only when no equivalent exists. */
  addSiteTag(host: string, input: { tagId?: number; dimension?: string; name?: string }): SiteTag {
    this.requireSite(host);
    return this.tx(() => {
      let tag: Tag | null;
      if (input.tagId != null) tag = this.getTag(input.tagId);
      else {
        if (!input.dimension || !isDimension(input.dimension) || !input.name) throw new Error("请选择标签或填写维度和名称");
        const name = cleanTagName(input.name);
        tag = this.findTag(input.dimension, name)?.tag ?? this.getTag(this.insertTag(input.dimension, name, "manual", null).id);
      }
      if (!tag) throw new Error("标签不存在");
      this.db.run(`INSERT INTO lb_site_tags (source_host,tag_id,source,state,confidence,created_at) VALUES (?,?,'manual','active',NULL,?)
        ON CONFLICT(source_host, tag_id) DO UPDATE SET source='manual', state='active', confidence=NULL`, [host, tag.id, now()]);
      return { id: tag.id, dimension: tag.dimension, name: tag.name, source: "manual" as const, confidence: null };
    });
  }
  /** Human removal is remembered, so re-tagging by the AI never brings the tag back. */
  removeSiteTag(host: string, tagId: number) {
    this.requireSite(host);
    this.tx(() => {
      this.db.run("UPDATE lb_site_tags SET state = 'removed', source = 'manual' WHERE source_host = ? AND tag_id = ?", [host, tagId]);
    });
  }
  private requireSite(host: string) {
    if (!this.one("SELECT 1 FROM lb_sites WHERE source_host = ?", [host])) throw new Error("站点不存在");
  }

  /**
   * Applies the AI's proposals to one site. Proposals are normalised and matched against the dictionary;
   * low-confidence ones are dropped, and each dimension keeps at most its cap. Manual tags and tags a human
   * removed are never touched; older AI tags that were not proposed again are retired.
   */
  applyAiTags(host: string, proposals: TagProposal[], inputHash: string): { tags: TagOutcome[]; created: number; dropped: number } {
    this.requireSite(host);
    return this.tx(() => {
      const outcomes: TagOutcome[] = [];
      const perDimension = new Map<string, number>();
      let dropped = 0;
      const ranked = [...proposals].sort((a, b) => (b.confidence ?? 0.7) - (a.confidence ?? 0.7));
      for (const proposal of ranked) {
        const dimension = proposal.dimension;
        const confidence = Math.max(0, Math.min(1, Number(proposal.confidence ?? 0.7)));
        const cap = TAG_DIMENSIONS.find((entry) => entry.key === dimension)?.max ?? 0;
        let name: string;
        try { name = cleanTagName(String(proposal.name)); } catch { dropped++; continue; }
        if (!isDimension(dimension) || confidence < MIN_REUSE_CONFIDENCE || (perDimension.get(dimension) ?? 0) >= cap) { dropped++; continue; }
        let found = this.findTag(dimension, name);
        let created = false;
        if (!found) {
          if (confidence < MIN_CREATE_CONFIDENCE) { dropped++; continue; }
          const inserted = this.insertTag(dimension, name, "ai", confidence);
          found = { tag: this.getTag(inserted.id)!, matchedBy: "exact" };
          created = true;
        }
        if (outcomes.some((outcome) => outcome.tag.id === found!.tag.id)) continue;
        perDimension.set(dimension, (perDimension.get(dimension) ?? 0) + 1);
        outcomes.push({ tag: { id: found.tag.id, dimension, name: found.tag.name, source: found.tag.source, confidence }, created, matchedBy: created ? null : found.matchedBy });
      }
      const keep = new Set(outcomes.map((outcome) => outcome.tag.id));
      for (const row of this.all("SELECT tag_id FROM lb_site_tags WHERE source_host = ? AND source = 'ai' AND state = 'active'", [host])) {
        if (!keep.has(Number(row.tag_id))) this.db.run("DELETE FROM lb_site_tags WHERE source_host = ? AND tag_id = ?", [host, Number(row.tag_id)]);
      }
      for (const outcome of outcomes) {
        // A row that already exists is manual or human-removed: keep it as it is.
        this.db.run("INSERT OR IGNORE INTO lb_site_tags (source_host,tag_id,source,state,confidence,created_at) VALUES (?,?,'ai','active',?,?)", [host, outcome.tag.id, outcome.tag.confidence, now()]);
        this.db.run("UPDATE lb_site_tags SET confidence = ? WHERE source_host = ? AND tag_id = ? AND source = 'ai' AND state = 'active'", [outcome.tag.confidence, host, outcome.tag.id]);
      }
      this.db.run(`INSERT INTO lb_site_tagging (source_host,input_hash,prompt_version,tagged_at) VALUES (?,?,?,?)
        ON CONFLICT(source_host) DO UPDATE SET input_hash=excluded.input_hash, prompt_version=excluded.prompt_version, tagged_at=excluded.tagged_at`, [host, inputHash, TAG_PROMPT_VERSION, now()]);
      return { tags: outcomes, created: outcomes.filter((outcome) => outcome.created).length, dropped };
    });
  }

  // ---------- change detection for AI tagging ----------
  /** What the model gets to see for a site; also the basis of the "unchanged" check. */
  taggingInput(host: string): TaggingInput | null {
    const row = this.one(`SELECT site.source_host, site.title, site.link_type, site.attributes_json,
      (SELECT ai_notes FROM lb_playbooks p WHERE p.source_host = site.source_host ORDER BY version DESC LIMIT 1) note FROM lb_sites site WHERE site.source_host = ?`, [host]);
    if (!row) return null;
    let attributes: { language?: string; linkPlacement?: string } = {};
    try { attributes = JSON.parse(String(row.attributes_json ?? "{}")); } catch { /* keep empty */ }
    return {
      host, title: row.title == null ? null : String(row.title).slice(0, 100), linkType: row.link_type == null ? null : String(row.link_type),
      language: attributes.language ? String(attributes.language).slice(0, 20) : null, placement: attributes.linkPlacement ? String(attributes.linkPlacement).slice(0, 80) : null,
      note: String(row.note ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
    };
  }
  inputHash(input: TaggingInput) {
    return createHash("sha1").update(JSON.stringify([TAG_PROMPT_VERSION, input.host, input.title, input.linkType, input.language, input.placement, input.note])).digest("hex").slice(0, 16);
  }
  /** Sites that need (re-)tagging: never tagged, or whose input changed since. Blacklisted sites are skipped. */
  pendingHosts(filter: { hosts?: string[]; force?: boolean } = {}): string[] {
    const hosts = filter.hosts?.length
      ? filter.hosts.filter((host) => this.one(`SELECT 1 FROM lb_sites site WHERE site.source_host = ? AND ${NOT_BLACKLISTED}`, [host]))
      : this.all(`SELECT site.source_host FROM lb_sites site WHERE ${NOT_BLACKLISTED} ORDER BY site.source_host`).map((row) => String(row.source_host));
    if (filter.force) return hosts;
    const done = new Map(this.all(`SELECT source_host, input_hash FROM lb_site_tagging${filter.hosts?.length ? ` WHERE source_host IN (${placeholders(hosts)})` : ""}`, filter.hosts?.length ? hosts : []).map((row) => [String(row.source_host), String(row.input_hash)]));
    return hosts.filter((host) => {
      const input = this.taggingInput(host);
      return input && done.get(host) !== this.inputHash(input);
    });
  }

  /** Vocabulary shown to the model: most used first, bounded so the prompt stays small. */
  vocabulary(perDimension = 60): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const dimension of DIMENSION_KEYS) {
      result[dimension] = this.listTags({ dimension }).slice(0, perDimension).map((tag) => tag.name);
    }
    return result;
  }

  stats() {
    const row = this.one(`SELECT
      (SELECT COUNT(*) FROM lb_sites site WHERE ${NOT_BLACKLISTED}) total,
      (SELECT COUNT(*) FROM lb_sites site WHERE ${NOT_BLACKLISTED} AND EXISTS (SELECT 1 FROM lb_site_tags st WHERE st.source_host = site.source_host AND st.state = 'active')) tagged`)!;
    return { siteTotal: Number(row.total), tagged: Number(row.tagged), untagged: Number(row.total) - Number(row.tagged), tagCount: Number(this.one("SELECT COUNT(*) c FROM lb_tags")!.c) };
  }
}
