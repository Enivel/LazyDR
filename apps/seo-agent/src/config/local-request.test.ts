import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { verifyLocalAgentRequest } from "./local-request.js";

test("agent's listener rejects cross-origin/proxied callers before reaching routes", async (t) => {
  let permitted = 0;
  const server = createServer((req, res) => {
    const rejected = verifyLocalAgentRequest(req);
    if (!rejected) permitted++;
    res.writeHead(rejected?.status ?? 200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  const http = (headers: Record<string, string> = {}, method = "GET") => new Promise<number>((ok, fail) => {
    const req = request({ port, host: "127.0.0.1", path: "/api/publish/projects", method, headers }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end();
  });
  assert.equal(await http(), 200);
  assert.equal(await http({ host: `localhost:${port}` }), 200);
  assert.equal(await http({ origin: `http://127.0.0.1:${process.env.SEO_LOCAL_WEB_PORT ?? "3100"}` }), 200);
  assert.equal(await http({ origin: "http://127.0.0.1:3081" }), 403);
  assert.equal(await http({ host: `not-loopback.test:${port}` }), 403);
  assert.equal(await http({ "x-forwarded-for": "192.0.2.10" }), 403);
  assert.equal(await http({ origin: "https://not-loopback.test" }), 403);
  assert.equal(await http({ origin: "http://127.0.0.1:31234", "sec-fetch-site": "same-site" }), 403);
  assert.equal(await http({ "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await http({ "content-type": "text/plain" }, "POST"), 415);
  assert.equal(await http({ "content-type": "application/json; charset=utf-8" }, "POST"), 200);
  assert.equal(permitted, 4);
});
