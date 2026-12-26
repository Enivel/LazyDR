export class SeoApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "SeoApiError";
    this.status = status;
    this.body = body;
  }
}

export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export function getBaseUrl(): string {
  return (process.env.SEO_AGENT_BASE_URL || "http://127.0.0.1:4111").replace(/\/+$/, "");
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const base = getBaseUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${base}${normalizedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null && String(item) !== "") {
            url.searchParams.append(key, String(item));
          }
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

export async function apiRequest<T = unknown>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  options?: {
    query?: Record<string, QueryValue>;
    body?: unknown;
    timeoutMs?: number;
  },
): Promise<T> {
  const url = buildUrl(path, options?.query);
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let payload: string | undefined;
  if (method !== "GET" && method !== "DELETE") {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(options?.body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(options?.timeoutMs ?? 120_000),
    });
  } catch (error) {
    const base = getBaseUrl();
    const detail = error instanceof Error ? error.message : String(error);
    throw new SeoApiError(
      `无法连接到本地 SEO 外链服务 (${base})。请确认已在工作区运行 \`pnpm services\` 启动后端服务。原始错误：${detail}`,
      0,
    );
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const serverMessage =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : typeof parsed === "string" && parsed.trim()
          ? parsed.trim().slice(0, 300)
          : `HTTP ${response.status}`;
    throw new SeoApiError(`SEO 服务返回错误 (${response.status})：${serverMessage}`, response.status, parsed);
  }

  return parsed as T;
}

export function okResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
  };
}
