import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildLocalSkill } from "../apps/web/runtime/local-skill.mjs";
import { localPorts, requireNode24 } from "./local-runtime.mjs";

requireNode24();
const { webPort, agentPort } = localPorts(process.env);
const text = buildLocalSkill(`http://127.0.0.1:${webPort}`, agentPort);
let dir = homedir();
for (const name of [".agents", "skills", "lazydr"]) {
  dir = join(dir, name);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(dir).isDirectory()) throw new Error("Skill 目录是链接或非常规目录，已停止。请手动核对安装位置。");
}
const target = join(dir, "SKILL.md");
try {
  writeFileSync(target, text, { mode: 0o600, flag: "wx" });
  console.log("已安装 ~/.agents/skills/lazydr/SKILL.md。请让本机助手重新加载 Skill。");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  const info = lstatSync(target);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("检测到链接或非常规文件，已停止。");
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size !== Buffer.byteLength(text) || readFileSync(fd, "utf8") !== text) {
      console.error("现有 Skill 内容不同，已保留原文件。请先比较、备份并移走旧版，再重新安装。");
      process.exitCode = 2;
    } else console.log("本机 Skill 已是当前版本，未更改文件。");
  } finally { closeSync(fd); }
}
