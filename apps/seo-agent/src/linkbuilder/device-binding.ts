import { createHash, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { appRoot } from "../config/env.js";

/** 设备标记留在数据备份之外，不使用硬件序列号、用户名或网络地址，库中仅保存随机标记的摘要。 */
export function localBinding(
  directory = process.env.NODE_TEST_CONTEXT ? join(appRoot, "test-state") : join(homedir(), ".local", "state", "lazydr"),
  database = resolve(appRoot, process.env.SEO_AGENT_DB_PATH ?? "data/seo-tools.sqlite"),
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(database).digest("hex").slice(0, 32);
  const file = join(directory, name + ".device");
  try {
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== 32) throw new Error("本机设备标记无效");
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally { closeSync(fd); }
}
