import dotenv from "dotenv";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const testing = Boolean(process.env.NODE_TEST_CONTEXT);
export const appRoot = testing
  ? mkdtempSync(join(tmpdir(), "lazydr-test-"))
  : resolve(currentDir, "../..");

if (testing) {
  // Each test worker gets its own database, vault, evidence and browser profile.
  // Do not load the operator's .env files or contact the live community catalog.
  process.env.SEO_CLOUD_ENABLED = "false";
  for (const key of ["SEO_CLOUD_TOKEN", "SEO_CLOUD_URL", "SEO_AGENT_DB_PATH", "PUBLISH_BROWSER_PROFILE",
    "PUBLISH_ACCOUNT_EMAIL", "PUBLISH_GOOGLE_EMAIL", "PUBLISH_ACCOUNT_NAME"]) delete process.env[key];
  process.once("exit", () => rmSync(appRoot, { recursive: true, force: true }));
} else if (!process.env.LAZYDR_LOCAL_INSTANCE) {
  // services.mjs 已按相同次序加载配置，并合并了代理例外及实际端口。
  dotenv.config({ path: resolve(appRoot, ".env") });
  dotenv.config({ path: resolve(appRoot, ".env.local"), override: true });
}
