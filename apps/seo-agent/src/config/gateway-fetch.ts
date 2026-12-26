import { Agent } from "undici";
import { bypassProxy } from "./local-network.mjs";

const direct = new Agent();

/** 对本机、内网网关和明确排除的地址强制直连，保留公网请求原有代理、超时和取消逻辑。 */
export const gatewayFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!bypassProxy(url)) return fetch(input, init);
  const options: RequestInit & { dispatcher: Agent } = { ...init, dispatcher: direct };
  return fetch(input, options);
};
