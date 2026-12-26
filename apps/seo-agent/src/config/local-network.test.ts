import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gatewayFetch } from "./gateway-fetch.js";
import { bypassProxy, proxyEnvironment } from "./local-network.mjs";

const system = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.internal.example
    1 : 192.168.0.0/16
    2 : 100.64.0.0/10
    3 : 2001:db8::/32
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
}`;

test("macOS 静态代理合并大小写例外，保留自定义代理和环回地址", () => {
  const env = proxyEnvironment({ NO_PROXY: "corp.example:8443", no_proxy: "extra.test" }, system);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.no_proxy, env.NO_PROXY);
  for (const name of ["127.0.0.1", "localhost", "::1", "*.internal.example", "192.168.0.0/16", "extra.test"]) {
    assert.ok(env.NO_PROXY?.split(",").includes(name));
  }
  assert.equal(proxyEnvironment({ PUBLISH_SYSTEM_PROXY: "false" }, system).HTTPS_PROXY, undefined);
  assert.equal(proxyEnvironment({ http_proxy: "http://localhost:1234" }, system).HTTPS_PROXY, undefined);
  for (const origin of ["192.168.42.11", "gw.internal.example", "corp.example:8443", "100.65.2.3", "[2001:db8::a]", "extra.test", "172.30.1.1"]) {
    assert.ok(bypassProxy(new URL("http://" + origin), env), origin);
  }
  for (const origin of ["100.128.0.1", "notinternal.example", "10.public.example", "corp.example:8444", "[2001:db9::1]"]) {
    assert.equal(bypassProxy(new URL("http://" + origin), env), false, origin);
  }
  assert.equal(bypassProxy(new URL("http://192.0.2.1"), { NO_PROXY: "192.0.2.0/99,foo:1,192.0.2.0/24/wrong" }), false);
});

test("内网网关仅使用独立直连 dispatcher，公网保留原有 fetch 配置", async (t) => {
  const native = globalThis.fetch;
  const server = http.createServer((req, res) => res.end(req.method));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const selected: boolean[] = [];
  t.mock.method(globalThis, "fetch", (input: string, options?: RequestInit & { dispatcher?: unknown }) => {
    selected.push(Boolean(options?.dispatcher));
    return input.startsWith("http://127.") ? native(input, options) : Promise.resolve(new Response("mock"));
  });
  const res = await gatewayFetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(await res.text(), "POST");
  await gatewayFetch("http://192.168.0.7:8080/v1/chat/completions");
  await gatewayFetch("https://model.example/v1/chat/completions");
  assert.deepEqual(selected, [true, true, false]);
});
