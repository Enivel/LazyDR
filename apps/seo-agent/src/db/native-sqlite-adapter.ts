import { createRequire } from "node:module";
import type { Database, SqlValue, Statement } from "sql.js";

type SQLInputValue = null | number | bigint | string | Uint8Array;

interface NativeStatementSync {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface NativeDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): NativeStatementSync;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (path: string) => NativeDatabaseSync;
};

function toNativeValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint" || value instanceof Uint8Array) {
    return value;
  }
  return String(value);
}

function normalizeParams(params?: unknown): { positional: SQLInputValue[]; named: Record<string, SQLInputValue> | null } {
  if (!params) return { positional: [], named: null };
  if (Array.isArray(params)) {
    return { positional: params.map(toNativeValue), named: null };
  }
  if (typeof params === "object") {
    const out: Record<string, SQLInputValue> = {};
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      out[k] = toNativeValue(v);
    }
    return { positional: [], named: out };
  }
  return { positional: [toNativeValue(params)], named: null };
}

function normalizeRow(raw: Record<string, unknown>): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) out[k] = null;
    else if (typeof v === "bigint") out[k] = Number(v);
    else out[k] = v as SqlValue;
  }
  return out;
}

class NativeStatementAdapter {
  private boundPositional: SQLInputValue[] = [];
  private boundNamed: Record<string, SQLInputValue> | null = null;
  private rows: Array<Record<string, SqlValue>> | null = null;
  private cursor = -1;

  constructor(private readonly stmt: NativeStatementSync) {}

  bind(params?: unknown): boolean {
    const norm = normalizeParams(params);
    this.boundPositional = norm.positional;
    this.boundNamed = norm.named;
    this.rows = null;
    this.cursor = -1;
    return true;
  }

  private ensureRows() {
    if (this.rows !== null) return;
    const raw = this.boundNamed
      ? (this.stmt.all(this.boundNamed) as Array<Record<string, unknown>>)
      : (this.stmt.all(...this.boundPositional) as Array<Record<string, unknown>>);
    this.rows = raw.map(normalizeRow);
  }

  step(): boolean {
    this.ensureRows();
    this.cursor += 1;
    return this.cursor < this.rows!.length;
  }

  getAsObject(params?: unknown): Record<string, SqlValue> {
    if (params !== undefined) {
      this.bind(params);
      if (!this.step()) return {};
    } else if (this.cursor < 0) {
      if (!this.step()) return {};
    }
    return this.rows?.[this.cursor] ?? {};
  }

  get(params?: unknown): SqlValue[] {
    const obj = this.getAsObject(params);
    return Object.values(obj);
  }

  reset(): void {
    this.rows = null;
    this.cursor = -1;
  }

  free(): boolean {
    this.rows = null;
    this.cursor = -1;
    return true;
  }
}

export type NativeSqliteStats = {
  driver: "native";
  journalMode: string;
  writes: number;
  lastWriteMs: number;
};

/**
 * 基于 Node 24 内置 `node:sqlite` (DatabaseSync) 的 WAL 适配器，
 * 完整兼容既有 `sql.js` 的 `Database` 调用面（run / prepare / getRowsModified / close），
 * 消除 100MB+ 全库内存序列化落盘阻塞，将高并发写入降到微秒级增量追加。
 */
export class NativeSqliteAdapter {
  readonly native: NativeDatabaseSync;
  readonly isNativeWal = true;
  private lastChanges = 0;
  private journalMode = "wal";
  private writes = 0;
  private lastWriteMs = 0;
  private closed = false;

  constructor(dbPath: string) {
    this.native = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      const modeRow = this.native.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: string } | undefined;
      this.journalMode = String(modeRow?.journal_mode ?? "wal").toLowerCase();
    } else {
      this.journalMode = "memory";
    }
    this.native.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;
      PRAGMA busy_timeout = 5000;
    `);
  }

  /** 大型有序结果集按需读取，调用方提前退出时同时释放 SQLite 游标。 */
  *iterate(sql: string, params: SqlValue[]) {
    for (const row of this.native.prepare(sql).iterate(...params)) yield normalizeRow(row);
  }

  run(sql: string, params?: unknown): this {
    const t0 = performance.now();
    const norm = normalizeParams(params);
    if (norm.named) {
      const res = this.native.prepare(sql).run(norm.named);
      this.lastChanges = Number(res.changes ?? 0);
    } else if (norm.positional.length > 0) {
      const res = this.native.prepare(sql).run(...norm.positional);
      this.lastChanges = Number(res.changes ?? 0);
    } else {
      const trimmed = sql.trim();
      const hasMultiple = /;\s*\S/.test(trimmed);
      if (hasMultiple || /^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(trimmed)) {
        this.native.exec(sql);
        const row = this.native.prepare("SELECT changes() AS c").get() as { c?: number } | undefined;
        this.lastChanges = Number(row?.c ?? 0);
      } else {
        const res = this.native.prepare(sql).run();
        this.lastChanges = Number(res.changes ?? 0);
      }
    }
    this.writes += 1;
    this.lastWriteMs = Math.round((performance.now() - t0) * 100) / 100;
    return this;
  }

  prepare(sql: string): Statement {
    return new NativeStatementAdapter(this.native.prepare(sql)) as unknown as Statement;
  }

  getRowsModified(): number {
    return this.lastChanges;
  }

  export(): Uint8Array {
    return new Uint8Array(0);
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE") {
    if (this.closed || this.journalMode !== "wal") return;
    try {
      this.native.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      /* ignore checkpoint busy during shutdown */
    }
  }

  stats(): NativeSqliteStats {
    return {
      driver: "native",
      journalMode: this.journalMode,
      writes: this.writes,
      lastWriteMs: this.lastWriteMs,
    };
  }

  close(): void {
    if (this.closed) return;
    this.checkpoint("TRUNCATE");
    this.closed = true;
    this.native.close();
  }
}

export function openNativeSqliteAsSqlJs(dbPath: string): { db: Database; adapter: NativeSqliteAdapter } {
  const adapter = new NativeSqliteAdapter(dbPath);
  return { db: adapter as unknown as Database, adapter };
}
