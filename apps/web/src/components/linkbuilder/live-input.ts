type InputPacket = { jobId: string; events: unknown[]; pace: boolean; since?: string };
type InputReceipt = { ok?: boolean; sent?: number };

const missingReceipt = "没有收到完整的输入回执，请先核对页面，再决定是否重发。";

function checkReceipt(result: InputReceipt | null, count: number, legacy = false) {
  // 旧云端 HTTP 代理等待设备处理后只返回 ok，本地服务只返回 sent。
  if (!result || result.ok === false || (result.sent !== count && !(legacy && result.ok === true && result.sent === undefined))) {
    throw new Error(missingReceipt);
  }
}

async function checkHttp(response: Response, count: number, legacy = false) {
  if (response.status === 409) throw new Error("当前会话已变化，请检查接管状态或重新连接。");
  if (!response.ok) throw new Error(`输入未确认（HTTP ${response.status}），请先核对页面。`);
  checkReceipt(await response.json().catch(() => null), count, legacy);
}

let nextInputId = 0;

// 只有 ws.send 同步失败时才允许改发 HTTP。写入后断线或超时，原请求可能已经执行。
function sendSocketInput(ws: WebSocket, packet: InputPacket): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const id = `input-${++nextInputId}`;
    const finish = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onFailure);
      ws.removeEventListener("error", onFailure);
    };
    const onFailure = () => {
      finish();
      reject(new Error(missingReceipt));
    };
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      let receipt: InputReceipt & { type?: string; id?: string; jobId?: string };
      try { receipt = JSON.parse(event.data); } catch { return; }
      if (receipt?.type !== "input_ack" || receipt.jobId !== packet.jobId || receipt.id !== id) return;
      finish();
      try {
        checkReceipt(receipt, packet.events.length);
        resolve(true);
      } catch (error) { reject(error); }
    };
    const timer = setTimeout(onFailure, 18_000);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onFailure);
    ws.addEventListener("error", onFailure);
    try {
      ws.send(JSON.stringify({ type: "input", id, ...packet }));
    } catch {
      finish();
      resolve(false);
    }
  });
}

export async function deliverLiveInput(
  packet: InputPacket,
  options: {
    localUrl?: string;
    socket?: WebSocket;
    onLocalFailure?: () => void;
    http: (body: RequestInit) => Promise<Response>;
    stillCurrent: () => boolean;
  },
) {
  const { jobId, ...body } = packet;
  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  if (!jobId || !options.stillCurrent()) throw new Error("画面已断开，未发送排队中的输入。");
  if (options.localUrl) {
    const signal = AbortSignal.timeout(18_000);
    const local = await fetch(options.localUrl, { ...request, mode: "cors", cache: "no-store", signal }).catch(() => null);
    // 本机请求响应丢失时也可能已经执行。只让后续输入走代理，本次交由用户核对。
    if (!local || signal.aborted) {
      options.onLocalFailure?.();
      throw new Error(missingReceipt);
    }
    // 令牌过期等明确未执行的情况，可以安全改走 HTTP 代理。
    if (![401, 403, 404, 413].includes(local.status)) return checkHttp(local, packet.events.length);
    options.onLocalFailure?.();
  }
  if (options.socket?.readyState === 1 && await sendSocketInput(options.socket, packet)) return;
  if (!options.stillCurrent()) throw new Error("画面已断开，未发送排队中的输入。");
  const response = await options.http({ ...request, signal: AbortSignal.timeout(32_000) }).catch(() => null);
  if (!response) throw new Error(missingReceipt);
  await checkHttp(response, packet.events.length, true);
}
