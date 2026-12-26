import test from "node:test";
import assert from "node:assert/strict";
import { deliverLiveInput } from "../src/components/linkbuilder/live-input.ts";

const packet = { jobId: "a", since: "2026-01-01T00:00:00Z", events: [{ kind: "mouse" }], pace: false };
const options = { stillCurrent: () => true, http: async () => assert.fail("不应重复发送") };

class MockSocket extends EventTarget {
  readyState = 1;
  send(text) { this.packet = JSON.parse(text); }
  ack(overrides = {}) {
    const receipt = { type: "input_ack", jobId: "a", id: this.packet.id, ok: true, sent: 1, ...overrides };
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(receipt) }));
  }
}

test("旧服务保留 HTTP 回退，本地 sent 和云端 ok 均可确认，携带原始请求轮次", async () => {
  for (const result of [{ sent: 1 }, { ok: true }, { ok: true, sent: 1 }]) {
    await deliverLiveInput(packet, { ...options, http: async (request) => {
      assert.equal(JSON.parse(request.body).since, packet.since);
      return Response.json(result);
    } });
  }
});

test("错误 HTTP、空响应、部分发送、失败回执均不可继续", async () => {
  for (const result of [new Response(null, { status: 409 }), new Response(), Response.json({ ok: true, sent: 0 }), Response.json({ ok: false, sent: 1 })]) {
    await assert.rejects(deliverLiveInput(packet, { ...options, http: async () => result }), /会话|回执/);
  }
  await assert.rejects(deliverLiveInput(packet, { ...options, stillCurrent: () => false }), /画面已断开/);
});

test("本机令牌失效走代理，本机部分成功时不可重复派发", async (t) => {
  const localUrl = "http://localhost.invalid/input";
  const requests = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  let forwarded = 0;
  await deliverLiveInput(packet, { ...options, localUrl, http: async () => {
    forwarded++;
    return Response.json({ sent: 1 });
  } });
  assert.equal(forwarded, 1);
  requests.mock.mockImplementation(async () => Response.json({ ok: true, sent: 1 }));
  await assert.rejects(deliverLiveInput({ ...packet, events: [...packet.events, ...packet.events] }, { ...options, localUrl }), /回执/);
});

test("本机响应丢失时不重发这次操作，只让后续输入改走代理", async (t) => {
  const localUrl = "http://localhost.invalid/input";
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network error"); });
  let useProxy = false;
  let calls = 0;
  await assert.rejects(deliverLiveInput(packet, {
    ...options, localUrl,
    onLocalFailure: () => { useProxy = true; },
    http: async () => { calls++; return Response.json({ sent: 1 }); },
  }), /回执/);
  assert.equal(calls, 0);
  assert.equal(useProxy, true);
});

test("WS 仅接受同任务同请求的回执，发送成功仍需等设备确认", async () => {
  const socket = new MockSocket();
  let delivered = false;
  const sent = deliverLiveInput(packet, { ...options, socket }).then(() => { delivered = true; });
  assert.equal(socket.packet.since, packet.since);
  socket.ack({ id: "different" });
  socket.ack({ jobId: "b" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delivered, false);
  socket.ack();
  await sent;
  assert.equal(delivered, true);
});

test("WS 断线或部分回执后不重发，写入前的异常保留 HTTP 回退", async () => {
  for (const failed of [socket => socket.ack({ sent: 0 }), socket => socket.dispatchEvent(new Event("close"))]) {
    const socket = new MockSocket();
    const sent = deliverLiveInput(packet, { ...options, socket });
    failed(socket);
    await assert.rejects(sent, /回执/);
  }
  const socket = new MockSocket();
  socket.send = () => { throw new Error("socket closed"); };
  let forwarded = 0;
  await deliverLiveInput(packet, { ...options, socket, http: async () => {
    forwarded++;
    return Response.json({ ok: true, sent: 1 });
  } });
  assert.equal(forwarded, 1);
});
