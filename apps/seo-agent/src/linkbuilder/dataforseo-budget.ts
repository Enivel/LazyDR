import { z } from "zod";
import { shanghaiDateKey } from "./shanghai-date.js";
import type { LinkStore } from "./store.js";

export type Purpose = "screening" | "backlinks" | "metrics" | "monitor";
export type Limits = { dailyLimitUsd: number | null; monthlyLimitUsd: number };
export class DataForSeoError extends Error {
  constructor(message: string, readonly resumeOn?: string) {
    super(message);
  }
}

// 金额用整数微美元计算。按发起请求的北京时间归属原账期，计费结果跨日返回也不会串账。
export const MICROS = 1_000_000;
const integer = z.number().int().nonnegative();
const ledgerSchema = z.record(z.string(), z.object({
  screening: integer,
  backlinks: integer,
  metrics: integer,
  monitor: integer.default(0),
  reserved: integer,
  requests: integer,
  pending: integer,
}));
type Ledger = z.infer<typeof ledgerSchema>;
const emptyDay = () => ({ screening: 0, backlinks: 0, metrics: 0, monitor: 0, reserved: 0, requests: 0, pending: 0 });
const key = (date: string) => "dataforseo_usage_" + date.slice(0, 7);
const confirmed = (row: Ledger[string]) => row.screening + row.backlinks + row.metrics + row.monitor;
const total = (row: Ledger[string]) => confirmed(row) + row.reserved;

function read(store: LinkStore, date: string): Ledger {
  const raw = store.getMeta(key(date));
  if (raw === null) return {};
  try { return ledgerSchema.parse(JSON.parse(raw)); }
  catch { throw new DataForSeoError("DataForSEO 账本异常，已暂停付费请求，请检查本地数据库。"); }
}

function summary(rows: Ledger[string][], limit: number | null) {
  const paid = rows.reduce((sum, row) => sum + confirmed(row), 0);
  const reserved = rows.reduce((sum, row) => sum + row.reserved, 0);
  return {
    spentUsd: paid / MICROS,
    reservedUsd: reserved / MICROS,
    remainingUsd: limit === null ? null : Math.max(0, Math.round(limit * MICROS) - paid - reserved) / MICROS,
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    pending: rows.reduce((sum, row) => sum + row.pending, 0),
  };
}

export function usage(store: LinkStore, limits: Limits, now: number, month?: string) {
  const date = shanghaiDateKey(now);
  const current = read(store, date);
  const selected = month ?? date.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) throw new DataForSeoError("无效的账单月份。");
  const history = selected === date.slice(0, 7) ? current : read(store, selected);
  return {
    date, month: selected,
    today: summary([current[date] ?? emptyDay()], limits.dailyLimitUsd),
    thisMonth: summary(Object.values(current), limits.monthlyLimitUsd),
    history: Object.keys(history).sort().reverse().map((day) => {
      const row = history[day];
      return {
        date: day, ...summary([row], null),
        screeningUsd: row.screening / MICROS,
        backlinksUsd: row.backlinks / MICROS,
        metricsUsd: row.metrics / MICROS,
        monitorUsd: row.monitor / MICROS,
      };
    }),
  };
}

/** 先判断整批能否做完，再同步预留即将发出的单次请求。检查、写入、落盘之间没有 await。 */
export function reserve(store: LinkStore, limits: Limits, now: number, purpose: Purpose, estimate: number, batch: number) {
  const date = shanghaiDateKey(now);
  const ledger = read(store, date);
  const row = ledger[date] ??= emptyDay();
  const monthSpent = Object.values(ledger).reduce((sum, item) => sum + total(item), 0);
  if (!Number.isSafeInteger(batch) || !Number.isSafeInteger(estimate) || estimate <= 0 || batch < estimate) {
    throw new DataForSeoError("无法确认 DataForSEO 计费金额，未发起请求。");
  }
  const nextDay = shanghaiDateKey(now + 86_400_000);
  const nextMonth = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 1)).toISOString().slice(0, 10);
  const reason = (period: string, reset: string) => new DataForSeoError(
    `DataForSEO ${period}预算不足，本批最多需要 $${batch / MICROS}。已保留待处理任务，${reset} 起可按原计划继续，或调整限额。`, reset,
  );
  if (monthSpent + batch > Math.round(limits.monthlyLimitUsd * MICROS)) throw reason("本月", nextMonth);
  if (limits.dailyLimitUsd !== null && total(row) + batch > Math.round(limits.dailyLimitUsd * MICROS)) throw reason("今日", nextDay);
  row.reserved += estimate;
  row.pending++;
  row.requests++;
  store.setMeta(key(date), JSON.stringify(ledger), true);

  // 未收到可信 cost 时保留预留额。数据库重启、重置挖链进度及更换凭据均不释放该额度。
  let closed = false;
  return (actual: number | "not_sent") => {
    if (closed) throw new DataForSeoError("DataForSEO 请求已结算。");
    if (actual !== "not_sent" && (!Number.isSafeInteger(actual) || actual < 0)) throw new DataForSeoError("费用待核实。");
    const latest = read(store, date);
    const billed = latest[date];
    if (!billed || billed.reserved < estimate || !billed.pending) throw new DataForSeoError("DataForSEO 预留记录异常。");
    billed.reserved -= estimate;
    billed.pending--;
    if (actual === "not_sent") billed.requests--;
    else billed[purpose] += actual;
    closed = true;
    store.setMeta(key(date), JSON.stringify(latest), true);
    if (actual !== "not_sent" && actual > estimate) {
      throw new DataForSeoError("DataForSEO 实扣高于本次报价，已按回执记账并暂停，请检查账户费率。");
    }
  };
}
