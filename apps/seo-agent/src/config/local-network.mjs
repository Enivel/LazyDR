import { BlockList, isIP } from "node:net";

const local = ["127.0.0.1", "localhost", "::1"];
const split = (list) => (list || "").split(/[\s,]+/).filter(Boolean);

export function proxyEnvironment(env, settings = "") {
  const result = { ...env };
  const system = env.PUBLISH_SYSTEM_PROXY === "false" ? "" : settings;
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)) {
    for (const name of ["HTTPS", "HTTP"]) {
      const get = (suffix) => new RegExp(`^\\s*${name}${suffix}\\s*:\\s*(\\S+)`, "m").exec(system)?.[1];
      const host = get("Proxy");
      const port = Number(get("Port"));
      if (get("Enable") === "1" && host && /^[\w.-]+$/.test(host) && Number.isInteger(port) && port > 0 && port <= 65535) {
        result.HTTP_PROXY = result.HTTPS_PROXY = `http://${host}:${port}`;
        break;
      }
    }
  }
  if (result.HTTPS_PROXY || result.https_proxy || result.HTTP_PROXY || result.http_proxy) {
    result.NODE_USE_ENV_PROXY ||= "1";
  }
  const exceptions = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/i.exec(system)?.[1] || "";
  const names = [...exceptions.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)].map((match) => match[1]);
  const rules = [...local, ...split(env.NO_PROXY), ...split(env.no_proxy), ...names];
  result.NO_PROXY = result.no_proxy = [...new Set(rules)].join(",");
  return result;
}

// Node 版本与代理对 NO_PROXY 中的 CIDR 支持不一，在发起连接时再次按地址判断，不解析 DNS。
export function bypassProxy(url, env = process.env) {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const ip = isIP(host);
  if (local.includes(host) || host.endsWith(".local") ||
      (ip === 4 && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) ||
      (ip === 6 && /^(?:f[cd]|fe[89ab])/i.test(host))) return true;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return [...split(env.NO_PROXY), ...split(env.no_proxy)].some((value) => {
    const rule = value.toLowerCase();
    if (rule === "*" || rule === host || rule === url.host || rule === `${url.hostname}:${port}`) return true;
    if (rule.includes("/")) {
      const [address, bits, extra] = rule.split("/");
      if (!ip || isIP(address) !== ip || extra != null || !/^\d{1,3}$/.test(bits) || Number(bits) > (ip === 6 ? 128 : 32)) return false;
      const family = ip === 6 ? "ipv6" : "ipv4";
      const filter = new BlockList();
      filter.addSubnet(address, Number(bits), family);
      return filter.check(host, family);
    }
    if (ip) return false;
    const [, pattern, wanted] = /^([^:]+)(?::(\d+))?$/.exec(rule) ?? [];
    if (!pattern || (wanted && wanted !== port)) return false;
    const suffix = pattern.replace(/^\*?\./, "");
    return !!suffix && (host === suffix || host.endsWith("." + suffix));
  });
}
