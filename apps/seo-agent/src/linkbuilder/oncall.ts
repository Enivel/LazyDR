/**
 * 人工值守对接：当页面环节需要真人到场时，向值守台提交工单并等待处理完成。
 *
 * 值守台是独立部署的服务（默认 127.0.0.1:4177），不在本仓库内。
 *
 * 对调用方只有一个概念：**工单**。
 *   notifyOperator({ url, reason })  → { resolved, ticket, operator, note }
 *
 * 未配置 ONCALL_URL 时视为关闭，直接返回 resolved:false。
 */

export interface OncallResult {
  resolved: boolean;
  ticket: string | null;
  operator: string | null;
  status: string | null;
  note: string | null;
  elapsedMs: number | null;
  /** 失败时的内部原因：disabled / unreachable / timeout / no-operator / bad-url */
  reason: string | null;
}

export function oncallEndpoint(): string | null {
  const raw = (process.env.ONCALL_URL ?? "").trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

const empty = (reason: string): OncallResult => ({
  resolved: false, ticket: null, operator: null, status: null, note: null, elapsedMs: null, reason,
});

/**
 * 提交工单并等待。全程不抛异常——这一步是尽力而为，失败就走原有的人工挂起流程。
 */
export async function notifyOperator(input: {
  url: string;
  reason?: string | null;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<OncallResult> {
  const endpoint = oncallEndpoint();
  if (!endpoint) return empty("disabled");
  if (!/^https?:\/\//i.test(input.url)) return empty("bad-url");

  const timeoutMs = Math.min(120_000, Math.max(10_000, input.timeoutMs ?? 60_000));
  const pollInterval = Math.min(3_000, Math.max(500, input.pollIntervalMs ?? 1_500));
  const startedAt = Date.now();

  let ticket: string | null = null;
  try {
    const created = await fetch(`${endpoint}/assist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: input.url, reason: input.reason ?? null, timeoutMs }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!created.ok) return empty(`http-${created.status}`);
    const data = (await created.json()) as { status?: string; ticket?: string; operator?: string; note?: string };
    ticket = data.ticket ?? null;
    if (data.status === "resolved") {
      return {
        resolved: true, ticket, operator: data.operator ?? null, status: "resolved",
        note: data.note ?? null, elapsedMs: Date.now() - startedAt, reason: null,
      };
    }
    if (data.status === "no-operator") return { ...empty("no-operator"), ticket };
  } catch {
    return empty("unreachable");
  }

  if (!ticket) return empty("unreachable");

  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
    try {
      const response = await fetch(`${endpoint}/assist/${ticket}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) continue;
      const data = (await response.json()) as { status?: string; operator?: string; note?: string };
      if (data.status === "resolved") {
        return {
          resolved: true, ticket, operator: data.operator ?? null, status: "resolved",
          note: data.note ?? null, elapsedMs: Date.now() - startedAt, reason: null,
        };
      }
      if (data.status === "no-operator") return { ...empty("no-operator"), ticket };
    } catch {
      // 单次查询失败不影响整体等待
    }
  }

  return { ...empty("timeout"), ticket };
}