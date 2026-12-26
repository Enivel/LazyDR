import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

// GUI 启动不一定会执行 nvm 的 shell 初始化。子进程始终优先使用当前 Node 所在目录。
export function toolPath(env = process.env, home = homedir()) {
  return [...new Set([dirname(process.execPath), join(home, ".local/bin"), ...(env.PATH ?? "").split(delimiter),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(isAbsolute))].join(delimiter);
}
function accessible(file, flag) {
  try {
    accessSync(file, flag);
    return statSync(file).isFile();
  } catch { return false; }
}
export function hasExecutable(name, path) {
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  return candidates.some((file) => accessible(file, constants.X_OK));
}

/** 只检查存在性和访问权限，不读凭据文件、不运行工具，也不测试账户余额。 */
export function dataForSeoReadiness(config, env = process.env, home = homedir(), path = toolPath(env, home)) {
  const result = (state, message) => ({ enabled: config.enabled, source: config.source, state, message });
  if (!config.enabled) return result("disabled", "DataForSEO 未启用。");
  if (!hasExecutable("dataforseo", path)) return result("cli_missing", "找不到 dataforseo 命令，请检查本机安装和服务的 PATH。");
  if (config.source === "manual") {
    return config.hasCredentials
      ? result("saved", "已保存手动凭据，尚未验证是否有效。")
      : result("manual_missing", "已启用 DataForSEO，请在设置中补充手动凭据。");
  }
  const available = (Boolean(env.DATAFORSEO_LOGIN?.trim() || env.DATAFORSEO_USERNAME?.trim()) && Boolean(env.DATAFORSEO_PASSWORD?.trim())) ||
    accessible(join(home, ".config/dataforseo/env"), constants.R_OK);
  return available
    ? result("cli_detected", "已发现本机 CLI 凭据来源，尚未验证是否有效。")
    : result("cli_unverified", "未发现常用的 CLI 凭据来源。请先在设置中确认 DataForSEO 连接，再运行外链监控或站点发现。");
}
