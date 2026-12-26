// 只在 Node 测试进程内使用。页面 fixture 之外的后台验活与核验必须走显式 mock。
if (process.env.NODE_TEST_CONTEXT) {
  process.env.PUBLISH_SYSTEM_PROXY = "false";
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete process.env[key];
  const direct = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol === "data:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return direct(input, init);
    throw new TypeError("离线测试拒绝外部 fetch，请提供本地 fixture 或 mock");
  };
}
