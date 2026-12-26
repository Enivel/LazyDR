import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.env.SEO_DSH_BRIDGE_TOKEN || process.env.SEO_DSH_BRIDGE_TOKEN.length < 32) {
  console.error("启动失败：SEO 服务环境文件缺少有效的 SEO_DSH_BRIDGE_TOKEN。");
  process.exit(1);
}

const overlay = fileURLToPath(new URL("../cordis.patch.yml", import.meta.url));
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const child = spawn("dsh", ["--profile", "web", "--patch", overlay, "--host", "127.0.0.1", "--port", "3081", "--no-open"], {
  cwd: projectRoot,
  env: process.env,
  stdio: "inherit",
});

child.once("error", () => {
  console.error("启动失败：无法运行 dsh，请检查已安装的 dsh 命令。");
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
