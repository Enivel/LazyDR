import { localWorkbench } from "../../runtime/mode.mjs";

/** The deployed Next worker never sets the local runtime marker. */
export function localAgentOrigin(): string | null {
  if (Reflect.get(globalThis, localWorkbench) !== true) return null;
  const origin = process.env.SEO_AGENT_API_URL ?? "";
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) ? origin : null;
}
