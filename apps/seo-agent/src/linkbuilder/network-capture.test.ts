import test from "node:test";
import assert from "node:assert/strict";
import { isNoiseNetworkUrl, parseCdpSubmitRequests } from "./network-capture.mjs";

test("isNoiseNetworkUrl filters Wix, analytics, and same-origin telemetry/antibot paths", () => {
  assert.equal(isNoiseNetworkUrl("https://frog.wix.com/comments-uou"), true);
  assert.equal(isNoiseNetworkUrl("https://frog.wix.com/rich-editor?container=wixComments"), true);
  assert.equal(isNoiseNetworkUrl("https://panorama.wixapps.net/api/v1/bulklog"), true);
  assert.equal(isNoiseNetworkUrl("https://directory.llmstxt.cloud/cdn-cgi/rum"), true);
  assert.equal(isNoiseNetworkUrl("https://fountn.design/services/collector/raw"), true);
  assert.equal(isNoiseNetworkUrl("https://fountn.design/api/v3/etClient"), true);
  assert.equal(isNoiseNetworkUrl("https://casualgamerevolution.com/antibot"), true);
  assert.equal(isNoiseNetworkUrl("https://www.lisatharp.com/_api/comments/v1/comments"), false);
  assert.equal(isNoiseNetworkUrl("https://example.com/wp-comments-post.php"), false);
  assert.equal(isNoiseNetworkUrl("https://www.aicpb.com/api/submit-product"), false);
  assert.equal(isNoiseNetworkUrl("https://www.appropedia.org/w/api.php"), false);
});

test("parseCdpSubmitRequests skips Ping telemetry beacons and keeps real submit XHR/Fetch", () => {
  const requests = parseCdpSubmitRequests([
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "ping-1",
        type: "Ping",
        request: {
          method: "POST",
          url: "https://frog.wix.com/comments-uou",
          headers: { "content-type": "application/json" },
          postData: JSON.stringify({ dt: 1, e: 2 }),
        },
      },
    },
    {
      method: "Network.responseReceived",
      params: { requestId: "ping-1", response: { status: 204, mimeType: "text/plain" } },
    },
    {
      method: "Network.loadingFinished",
      params: { requestId: "ping-1" },
    },
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "ping-2",
        type: "Ping",
        request: {
          method: "POST",
          url: "https://www.lisatharp.com/_api/custom-beacon",
          headers: { "content-type": "text/plain" },
          postData: "ping=1",
        },
      },
    },
    {
      method: "Network.responseReceived",
      params: { requestId: "ping-2", response: { status: 204, mimeType: "text/plain" } },
    },
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "submit-1",
        type: "Fetch",
        request: {
          method: "POST",
          url: "https://www.lisatharp.com/_api/comments/v1/comments",
          headers: { "content-type": "application/json" },
          postData: JSON.stringify({ content: "hello" }),
        },
      },
    },
    {
      method: "Network.responseReceived",
      params: { requestId: "submit-1", response: { status: 201, mimeType: "application/json" } },
    },
    {
      method: "Network.loadingFinished",
      params: { requestId: "submit-1" },
    },
  ]);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://www.lisatharp.com/_api/comments/v1/comments");
  assert.equal(requests[0].status, 201);
});
