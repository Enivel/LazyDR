import type { Database, SqlValue } from "sql.js";

export type Preparation = "prescreen" | "classify" | "mine" | "incomplete";
type Upload = "ready" | "patch" | "details";
type Phase = Preparation | Upload;
export type PendingSite = {
  id: number;
  host: string;
  phase: Phase;
  share: number;
  revision: number;
  attempts: number;
  notes: number;
  recipe: number;
  reason: string | null;
};

/** 仅保存本机待处理的域名和进度。每次重试都重新从站点库取最新资料并脱敏。 */
export class SiteContributions {
  constructor(private db: Database, private persist: () => void) {
    db.run(`
      CREATE TABLE IF NOT EXISTS lb_site_contributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host TEXT NOT NULL UNIQUE REFERENCES lb_sites(source_host) ON DELETE CASCADE,
        phase TEXT NOT NULL CHECK(phase IN ('prescreen','classify','mine','incomplete','ready','patch','details')),
        share INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, reason TEXT, notes INTEGER NOT NULL DEFAULT 0, recipe INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS lb_site_contributions_due ON lb_site_contributions(phase,retry_at,id);
    `);
  }

  private rows<T>(sql: string, values: SqlValue[] = []): T[] {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(values);
      const rows: T[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as T);
      return rows;
    } finally { stmt.free(); }
  }

  /** 和新增 lb_sites 同一事务写入，绝不扫描并补传已有本机库。 */
  begin(host: string, phase: Preparation, share: boolean) {
    if (!share && phase === "incomplete") return;
    this.db.run(`INSERT INTO lb_site_contributions(host,phase,share,reason) VALUES (?,?,?,?)
      ON CONFLICT(host) DO UPDATE SET phase=excluded.phase, revision=revision+1,
        attempts=0, retry_at=0, reason=excluded.reason`,
    [host, phase, Number(share), phase === "incomplete" ? "等待本地补全资料" : null]);
  }

  /** 关闭共享、换凭据或迁移设备时，只保留未完成的本机工作。 */
  stopSharing() {
    this.db.run("DELETE FROM lb_site_contributions WHERE phase IN ('ready','patch','details','incomplete')");
    const removed = this.db.getRowsModified();
    this.db.run("UPDATE lb_site_contributions SET share=0, notes=0, recipe=0, revision=revision+1 WHERE share=1");
    if (removed || this.db.getRowsModified()) this.persist();
  }

  get(host: string) {
    return this.rows<PendingSite>("SELECT * FROM lb_site_contributions WHERE host=?", [host])[0];
  }

  pending(phase: Preparation) {
    return this.rows<{host: string}>("SELECT host FROM lb_site_contributions WHERE phase=? ORDER BY id", [phase]).map(r => r.host);
  }

  /** 中间的标题、入口和标签写入不抢跑。处理完毕或后续补充资料后才可尝试贡献。 */
  finish(host: string, issue?: string) {
    const item = this.get(host);
    if (!item || item.phase === "patch" || item.phase === "details") return;
    this.db.run("DELETE FROM lb_site_contributions WHERE host=? AND share=0", [host]);
    this.db.run(`UPDATE lb_site_contributions SET phase=?, reason=?, revision=revision+1, attempts=0, retry_at=0
      WHERE host=? AND share=1`, [issue ? "incomplete" : "ready", issue ?? null, host]);
    this.persist();
  }

  changed(host: string, related?: "notes" | "recipe"): boolean {
    const item = this.get(host);
    if (!item || (!related && (item.phase === "patch" || item.phase === "details"))) return false;
    this.db.run(`UPDATE lb_site_contributions SET revision=revision+1,
      phase=CASE WHEN phase='incomplete' THEN 'ready' ELSE phase END,
      reason=CASE WHEN phase='incomplete' THEN NULL ELSE reason END,
      notes=MAX(notes,?), recipe=MAX(recipe,?) WHERE host=?`, [Number(related === "notes"), Number(related === "recipe"), host]);
    this.persist();
    return true;
  }

  patch(host: string) {
    this.db.run(`INSERT INTO lb_site_contributions(host,phase,share) VALUES (?,'patch',1)
      ON CONFLICT(host) DO UPDATE SET phase='patch', revision=revision+1`, [host]);
    this.persist();
  }

  due(phase: Upload, limit: number) {
    return this.rows<PendingSite>(`SELECT * FROM lb_site_contributions
      WHERE phase=? AND share=1 AND retry_at<=? ORDER BY id LIMIT ?`, [phase, Date.now(), limit]);
  }

  /** 站点已确认，尚有笔记或回放时只重试相应内容，不反复提交站点。 */
  accepted(item: PendingSite) {
    if (!item.notes && !item.recipe) return this.confirm(item);
    this.db.run(`UPDATE lb_site_contributions SET phase='details', attempts=0, retry_at=0, reason=NULL
      WHERE id=? AND revision=?`, [item.id, item.revision]);
    if (this.db.getRowsModified()) this.persist();
  }

  sent(item: PendingSite, field: "notes" | "recipe") {
    const statement = field === "notes"
      ? "UPDATE lb_site_contributions SET notes=0 WHERE id=? AND revision=?"
      : "UPDATE lb_site_contributions SET recipe=0 WHERE id=? AND revision=?";
    this.db.run(statement, [item.id, item.revision]);
    if (!this.db.getRowsModified()) return false;
    this.persist();
    return true;
  }

  /** 用版本号确认回执，旧请求完成时不能清掉新修改。 */
  confirm(item: PendingSite) {
    this.db.run("DELETE FROM lb_site_contributions WHERE id=? AND revision=?", [item.id, item.revision]);
    const removed = this.db.getRowsModified() === 1;
    if (removed) this.persist();
    return removed;
  }

  retry(item: PendingSite, state: "incomplete" | "ready" | "retry", reason: string) {
    const wait = state === "retry" ? Math.min(3600, 60 * 2 ** Math.min(item.attempts, 6)) * 1000 : 0;
    this.db.run(`UPDATE lb_site_contributions SET phase=?, reason=?, attempts=attempts+1, retry_at=?
      WHERE id=? AND revision=?`, [state === "retry" ? item.phase : state, reason, wait ? Date.now()+wait : 0, item.id, item.revision]);
    if (this.db.getRowsModified()) this.persist();
  }

  summary() {
    const counts = { processing: 0, incomplete: 0, pending: 0, retrying: 0 };
    for (const r of this.rows<{phase: Phase; retrying: number; n: number}>(
      "SELECT phase, retry_at>0 AS retrying, COUNT(*) AS n FROM lb_site_contributions GROUP BY phase, retry_at>0",
    )) {
      if (r.phase === "incomplete") counts.incomplete += r.n;
      else if (r.phase === "ready" || r.phase === "patch" || r.phase === "details") counts[r.retrying ? "retrying" : "pending"] += r.n;
      else counts.processing += r.n;
    }
    return counts;
  }
}
