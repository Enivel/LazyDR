import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { DataForSeoError } from "./dataforseo-budget.js";

export const credentialsSchema = z.object({
  login: z.string().trim().min(1).max(320).regex(/^[^:\s\x00]+$/),
  apiKey: z.string().trim().min(1).max(1024).regex(/^[^\r\n\x00]+$/),
});
export type Credentials = z.infer<typeof credentialsSchema>;
export type CliCall = (path: string, credentials: Credentials | null, task?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

const exec = promisify(execFile);
export class CliNotStarted extends Error {}

/** 只能调用本机 dataforseo CLI。登录信息只在子进程环境中传递，不拼入路径、参数或错误消息。 */
export const runDataForSeo: CliCall = async (path, credentials, task, signal) => {
  if (signal?.aborted) throw new CliNotStarted();
  const args = ["request", "-X", task ? "POST" : "GET", "-p", path, "--no-ai-mode"];
  if (task) args.push("-d", JSON.stringify([task]));
  // 本机 wrapper 会 source ~/.config/dataforseo/env。手动 Key 使用隔离 HOME，避免覆盖所选账户。
  const home = homedir();
  const isolated = credentials ? mkdtempSync(join(tmpdir(), "seo-dfs-")) : null;
  const env: NodeJS.ProcessEnv = {
    PATH: [join(home, ".local/bin"), dirname(process.execPath), process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(delimiter),
    HOME: isolated ?? home,
    DATAFORSEO_LOGIN: credentials?.login ?? process.env.DATAFORSEO_LOGIN ?? process.env.DATAFORSEO_USERNAME,
    DATAFORSEO_PASSWORD: credentials?.apiKey ?? process.env.DATAFORSEO_PASSWORD,
    LANG: process.env.LANG,
    HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY, NO_PROXY: process.env.NO_PROXY,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
  };
  try {
    const { stdout } = await exec("dataforseo", args, {
      env, cwd: isolated ?? home, timeout: task ? 120_000 : 20_000, maxBuffer: 32 * 1024 * 1024, signal,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (["ENOENT", "EACCES", "E2BIG"].includes(err.code ?? "")) throw new CliNotStarted();
    // CLI 在非 2xx 时也可能返回带 cost 的 JSON；只传递结构化回执，不打印 stdout/stderr。
    for (const data of [err.stdout, err.stderr]) {
      if (!data) continue;
      try { return JSON.parse(data); } catch { /* 非 JSON 不能据此推断免费 */ }
    }
    throw new DataForSeoError("DataForSEO CLI 没有返回有效回执。");
  } finally {
    if (isolated) rmSync(isolated, { recursive: true, force: true });
  }
};
