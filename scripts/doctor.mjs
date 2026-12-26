import { agentEnvironment, describePlan, installation, localPorts, preflight, requireNode24 } from "./local-runtime.mjs";

try {
  requireNode24();
  const { webPort, agentPort } = localPorts(process.env);
  const check = installation();
  console.log("本地只读检查。不会启动服务、浏览器或发起网络请求。");
  for (const line of check.lines) console.log(line);
  console.log(`本机工作台 http://127.0.0.1:${webPort} · API http://127.0.0.1:${agentPort}`);
  if (check.ready) {
    const plan = await preflight(agentEnvironment());
    for (const line of describePlan(plan)) console.log(line);
    if (plan.database === "unreadable" || plan.database === "busy") process.exitCode = 2;
  } else process.exitCode = 1;
} catch (error) {
  console.error(error.code ? "无法读取本机配置，请确认文件权限。" : error.message);
  process.exitCode = 1;
}
