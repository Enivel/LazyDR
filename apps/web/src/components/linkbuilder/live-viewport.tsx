"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ExternalLink as ExternalLinkIcon, Monitor, RefreshCw, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, isCloudSaasMode, saasFetch, saasUrl, send } from "./api";
import { deliverLiveInput } from "./live-input";

export type LiveLocalInfo = {
  url: string;
  sessionId: string;
  token: string;
  expiresAt: number;
};

export type LiveSessionInfo = {
  active: boolean;
  interactive: boolean;
  handedOff: boolean;
  supportsLive: boolean;
  url: string;
  cssWidth: number;
  cssHeight: number;
  localLive?: LiveLocalInfo | null;
  cloudWsSupported?: boolean;
  inputAckSupported?: boolean;
};

export type LiveState = "connecting" | "reconnecting" | "ready" | "desktop" | "lost" | "readonly" | "error" | "switching";
export type LiveControls = { flushInput: () => Promise<void> };

type TransportMode = "local" | "cloud_ws" | "cloud_http";

function resolveWebSocketUrl(path: string): string {
  const target = saasUrl(path);
  if (/^https?:\/\//i.test(target)) {
    return target.replace(/^http/i, "ws");
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${target.startsWith("/") ? target : `/${target}`}`;
}

function decodeWsLiveFrame(buf: ArrayBuffer): { id: string; keepalive: boolean; payload: Uint8Array } | null {
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength < 5 || bytes[0] !== 0x4c || bytes[1] !== 0x46) return null;
  const keepalive = (bytes[2] & 1) !== 0;
  const idLen = (bytes[3] << 8) | bytes[4];
  if (idLen <= 0 || 5 + idLen > bytes.byteLength) return null;
  const id = new TextDecoder().decode(bytes.subarray(5, 5 + idLen));
  const payload = bytes.subarray(5 + idLen);
  return { id, keepalive, payload };
}

const SPECIAL_KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

function findHeaderEnd(buf: Uint8Array, start = 0): number {
  for (let i = start; i <= buf.length - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 任务级实时画面与远程操作画布（远程桌面体验）：
 * - 基于 fetch 二进制流 + createImageBitmap + Canvas 渲染，积压时自动丢弃旧帧，保持低延迟高帧率；
 * - 内置断流自动重连与 3.5 秒卡顿看门狗，页面跳转或网络抖动无需手动点击刷新；
 * - 等待人工处理（interactive）时支持鼠标点击/滚轮、键盘、中文输入法、剪贴板粘贴与快捷发送文字，并自动脱敏记录操作步骤。
 */
export function LiveHumanViewport({
  jobId,
  interactive,
  onStatusHint,
  onState,
  since,
  disabled,
  ref,
}: {
  jobId: string;
  interactive: boolean;
  onStatusHint?: (available: boolean) => void;
  onState?: (state: LiveState) => void;
  since?: string;
  disabled?: boolean;
  ref?: Ref<LiveControls>;
}) {
  const [info, setInfo] = useState<LiveSessionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamKey, setStreamKey] = useState(1);
  const [fps, setFps] = useState<number>(0);
  const [reconnecting, setReconnecting] = useState(false);
  const [transportMode, setTransportMode] = useState<TransportMode | null>(null);
  const [quickText, setQuickText] = useState("");
  const [focused, setFocused] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [sendingText, setSendingText] = useState(false);
  const frameGeneration = useRef(0);
  const readyRef = useRef(false);
  const infoSequence = useRef(0);
  const invalidateInfo = useCallback(() => { infoSequence.current++; }, []);
  const useInputProxy = useRef(false);

  const viewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputChain = useRef(Promise.resolve(true));
  const lastMoveAt = useRef(0);
  const moveTimer = useRef<number | null>(null);
  const moveBuf = useRef<Array<{ kind: "mouse"; type: "mouseMoved"; x: number; y: number; buttons: number; at: number }>>([]);
  const infoRef = useRef<LiveSessionInfo | null>(null);
  const transportModeRef = useRef<TransportMode | null>(null);
  const activeWsRef = useRef<WebSocket | null>(null);
  const localCooldownRef = useRef<Map<string, number>>(new Map());
  const wsFailCountRef = useRef(0);
  const wsBlockedUntilRef = useRef(0);

  const loadInfo = useCallback(async () => {
    const request = ++infoSequence.current;
    try {
      const next = await api<LiveSessionInfo>(`jobs/${jobId}/live`, { signal: AbortSignal.timeout(4500) });
      if (request !== infoSequence.current) return;
      infoRef.current = next;
      setInfo(next);
      setError(null);
      onStatusHint?.(Boolean(next.active && next.supportsLive));
    } catch (e) {
      if (request !== infoSequence.current) return;
      infoRef.current = null;
      setError(e instanceof Error ? e.message : "读取实时会话失败");
      onStatusHint?.(false);
    } finally {
      if (request === infoSequence.current) setLoading(false);
    }
  }, [jobId, onStatusHint]);

  useEffect(() => {
    const initTimer = window.setTimeout(() => {
      void loadInfo();
    }, 0);
    const timer = window.setInterval(() => {
      void loadInfo();
    }, 5000);
    return () => {
      invalidateInfo();
      window.clearTimeout(initTimer);
      window.clearInterval(timer);
    };
  }, [loadInfo, interactive, invalidateInfo]);

  const shouldStream = Boolean(info?.active && info?.supportsLive && !info?.handedOff);
  const localUrl = info?.localLive?.url ?? null;
  const localSessionId = info?.localLive?.sessionId ?? null;
  const cloudWsSupported = Boolean(info?.cloudWsSupported);
  const requested = Boolean(interactive && info?.active && info?.interactive && info?.supportsLive && !info?.handedOff);
  const canInteractRef = useRef(requested);
  const state: LiveState = busy ? "switching" : error ? "error" : !info ? "connecting"
    : !info.active || (interactive && !info.interactive) ? "lost"
    : info.handedOff ? "desktop" : !info.supportsLive ? "readonly"
    : reconnecting ? "reconnecting" : !frameReady ? "connecting" : !requested ? "readonly" : "ready";
  const canInteract = state === "ready" && !inputError && !disabled;

  useEffect(() => { onState?.(state); }, [state, onState]);
  useEffect(() => { canInteractRef.current = requested; }, [requested]);

  const resetFrame = useCallback(() => {
    frameGeneration.current++;
    useInputProxy.current = false;
    readyRef.current = false;
    moveBuf.current = [];
    setFrameReady(false);
    setFps(0);
  }, []);

  // 若云端 WS 已连接，交互模式切换时即时通知调整推流档位
  useEffect(() => {
    const ws = activeWsRef.current;
    if (transportModeRef.current === "cloud_ws" && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "live_subscribe", jobId, interactive: requested }));
      } catch {
        /* ignore */
      }
    }
  }, [requested, jobId]);

  // 三层渐进式实时流：1) 同机本机直连 -> 2) 云端 WS 二进制推流 -> 3) 云端 HTTP MJPEG 兜底
  useEffect(() => {
    if (!shouldStream) {
      transportModeRef.current = null;
      return;
    }

    let cancelled = false;
    let activeAbort: (() => void) | null = null;
    let lastFrameAt = Date.now();
    const frameTimes: number[] = [];
    let lastFpsUpdate = 0;
    let rendering = false;
    const decoder = new TextDecoder();

    const drawFrameBytes = async (frameToDraw: Uint8Array) => {
      if (cancelled || rendering || frameToDraw.byteLength === 0) return;
      rendering = true;
      const generation = frameGeneration.current;
      try {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(frameToDraw)], { type: "image/jpeg" }));
        try {
          if (cancelled || generation !== frameGeneration.current) return;
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext("2d");
          if (!canvas || !ctx) return;
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          ctx.drawImage(bitmap, 0, 0);
        } finally {
          bitmap.close();
        }
        lastFrameAt = Date.now();
        if (!readyRef.current) {
          readyRef.current = true;
          setFrameReady(true);
          setReconnecting(false);
        }
        const now = Date.now();
        frameTimes.push(now);
        while (frameTimes.length && now - frameTimes[0] > 1000) frameTimes.shift();
        if (now - lastFpsUpdate > 400) {
          lastFpsUpdate = now;
          setFps(frameTimes.length);
        }
      } catch {
        /* 忽略单帧损坏 */
      } finally {
        rendering = false;
      }
    };

    const readMjpegResponse = async (response: Response, controller: AbortController) => {
      if (!response.body) throw new Error("空响应流");
      const reader = response.body.getReader();
      let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

      while (!cancelled && !controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value?.length) continue;

        buf = concatBytes(buf, value);
        if (buf.length > 4_000_000) {
          buf = new Uint8Array(0);
          continue;
        }

        let latestFrame: Uint8Array | null = null;
        let sawKeepalive = false;
        while (true) {
          const headerEnd = findHeaderEnd(buf, 0);
          if (headerEnd === -1) break;
          const headerText = decoder.decode(buf.subarray(0, headerEnd));
          const match = /Content-Length:\s*(\d+)/i.exec(headerText);
          if (!match) {
            buf = buf.subarray(headerEnd + 4);
            continue;
          }
          const len = Number(match[1]);
          const bodyStart = headerEnd + 4;
          const bodyEnd = bodyStart + len;
          if (buf.length < bodyEnd) break;

          const isKeepalive = len === 0 || /X-Live-Keepalive:\s*1/i.test(headerText);
          if (isKeepalive) {
            sawKeepalive = true;
          } else {
            latestFrame = buf.slice(bodyStart, bodyEnd);
          }
          let nextOffset = bodyEnd;
          if (buf[nextOffset] === 13 && buf[nextOffset + 1] === 10) nextOffset += 2;
          buf = buf.subarray(nextOffset);
        }

        if (sawKeepalive && readyRef.current) {
          lastFrameAt = Date.now();
        }
        if (latestFrame) {
          await drawFrameBytes(latestFrame);
        }
      }
    };

    const tryLocalStream = async (): Promise<"retry_token" | "failed" | "ended"> => {
      const local = infoRef.current?.localLive;
      if (!local || !local.url || !local.sessionId || !local.token) return "failed";
      const cooldownUntil = localCooldownRef.current.get(local.url) ?? 0;
      if (Date.now() < cooldownUntil) return "failed";

      lastFrameAt = Date.now();
      const probeCtrl = new AbortController();
      const probeTimer = window.setTimeout(() => probeCtrl.abort(), 700);
      activeAbort = () => probeCtrl.abort();
      try {
        const pingRes = await fetch(
          `${local.url}/live/ping?sessionId=${encodeURIComponent(local.sessionId)}&token=${encodeURIComponent(local.token)}`,
          { mode: "cors", cache: "no-store", signal: probeCtrl.signal },
        );
        window.clearTimeout(probeTimer);
        if (pingRes.status === 401) return "retry_token";
        if (!pingRes.ok) {
          localCooldownRef.current.set(local.url, Date.now() + 60_000);
          return "failed";
        }
      } catch {
        window.clearTimeout(probeTimer);
        localCooldownRef.current.set(local.url, Date.now() + 60_000);
        return "failed";
      } finally {
        activeAbort = null;
      }

      if (cancelled) return "ended";
      const streamCtrl = new AbortController();
      activeAbort = () => streamCtrl.abort();
      lastFrameAt = Date.now();
      try {
        const res = await fetch(
          `${local.url}/live/${encodeURIComponent(local.sessionId)}/stream?token=${encodeURIComponent(local.token)}&interactive=${canInteractRef.current ? 1 : 0}`,
          { mode: "cors", cache: "no-store", signal: streamCtrl.signal },
        );
        if (res.status === 401) return "retry_token";
        if (!res.ok) {
          localCooldownRef.current.set(local.url, Date.now() + 60_000);
          return "failed";
        }
        transportModeRef.current = "local";
        setTransportMode("local");
        await readMjpegResponse(res, streamCtrl);
        return cancelled ? "ended" : "retry_token";
      } catch {
        return cancelled ? "ended" : "failed";
      } finally {
        activeAbort = null;
        if (!cancelled) { resetFrame(); setReconnecting(true); }
      }
    };

    const tryCloudWsStream = async (): Promise<"ok" | "failed"> => {
      if (!cloudWsSupported || Date.now() < wsBlockedUntilRef.current) return "failed";
      return new Promise((resolve) => {
        let settled = false;
        let opened = false;
        let receivedImage = false;
        lastFrameAt = Date.now();
        let pingTimer: number | null = null;
        let ws: WebSocket;
        try {
          ws = new WebSocket(resolveWebSocketUrl("/ws/web"));
          ws.binaryType = "arraybuffer";
        } catch {
          wsFailCountRef.current += 1;
          if (wsFailCountRef.current >= 2) wsBlockedUntilRef.current = Date.now() + 30_000;
          resolve("failed");
          return;
        }

        const connectTimer = window.setTimeout(() => {
          if (!opened) {
            try { ws.close(); } catch { /* ignore */ }
          }
        }, 3000);

        const cleanup = (outcome: "ok" | "failed") => {
          if (settled) return;
          settled = true;
          if (outcome === "failed" && !cancelled) {
            wsFailCountRef.current += 1;
            if (wsFailCountRef.current >= 2) wsBlockedUntilRef.current = Date.now() + 30_000;
          }
          window.clearTimeout(connectTimer);
          if (pingTimer !== null) window.clearInterval(pingTimer);
          if (activeWsRef.current === ws) activeWsRef.current = null;
          activeAbort = null;
          if (!cancelled) { resetFrame(); setReconnecting(true); }
          resolve(outcome);
        };

        activeAbort = () => {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: "live_unsubscribe", jobId })); } catch { /* ignore */ }
          }
          try { ws.close(1000, "client_abort"); } catch { /* ignore */ }
          // 看门狗中断必须进入 HTTP 兜底；只有卸载时才算主动正常结束。
          cleanup(cancelled ? "ok" : "failed");
        };

        ws.addEventListener("open", () => {
          if (cancelled || settled) {
            try { ws.close(1000, "cancelled"); } catch { /* ignore */ }
            cleanup("ok");
            return;
          }
          opened = true;
          window.clearTimeout(connectTimer);
          activeWsRef.current = ws;
          transportModeRef.current = "cloud_ws";
          setTransportMode("cloud_ws");
          lastFrameAt = Date.now();
          try {
            ws.send(JSON.stringify({ type: "live_subscribe", jobId, interactive: canInteractRef.current }));
          } catch { /* ignore */ }
          pingTimer = window.setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try { ws.send("ping"); } catch { /* ignore */ }
            }
          }, 25_000);
        });

        ws.addEventListener("message", (ev) => {
          if (cancelled || settled) return;
          if (typeof ev.data === "string") {
            if (ev.data === "pong") return;
            try {
              const msg = JSON.parse(ev.data) as { type?: string; jobId?: string };
              if ((msg.type === "live_ended" || msg.type === "live_error") && msg.jobId === jobId) {
                void loadInfo();
                try { ws.close(1000, msg.type); } catch { /* ignore */ }
                cleanup(msg.type === "live_error" ? "failed" : "ok");
              }
            } catch { /* ignore */ }
            return;
          }
          if (ev.data instanceof ArrayBuffer) {
            const frame = decodeWsLiveFrame(ev.data);
            if (!frame || frame.id !== jobId) return;
            if (!frame.keepalive && frame.payload.byteLength > 0) {
              void drawFrameBytes(frame.payload).then(() => {
                if (!cancelled && !settled && readyRef.current) {
                  receivedImage = true;
                  wsFailCountRef.current = 0;
                }
              });
            }
            // 首帧之前只有保活包不能证明截图流正常。
            if (frame.keepalive && receivedImage && readyRef.current) lastFrameAt = Date.now();
          }
        });

        ws.addEventListener("close", () => {
          cleanup(receivedImage || cancelled ? "ok" : "failed");
        });

        ws.addEventListener("error", () => {
          /* close event handles cleanup */
        });
      });
    };

    const tryCloudHttpStream = async () => {
      const controller = new AbortController();
      activeAbort = () => controller.abort();
      lastFrameAt = Date.now();
      try {
        const response = await saasFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}/stream?k=${streamKey}`, {
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`流连接失败（${response.status}）`);
        }
        transportModeRef.current = "cloud_http";
        setTransportMode("cloud_http");
        await readMjpegResponse(response, controller);
      } catch {
        /* 中断或网络异常，外层重连 */
      } finally {
        activeAbort = null;
        if (!cancelled) { resetFrame(); setReconnecting(true); }
      }
    };

    const watchdog = window.setInterval(() => {
      if (!cancelled && activeAbort && Date.now() - lastFrameAt > 3500) {
        resetFrame();
        setReconnecting(true);
        activeAbort();
      }
    }, 800);

    const runStream = async () => {
      let retriedLocalToken = false;
      while (!cancelled) {
        if (infoRef.current?.localLive) {
          const localRes = await tryLocalStream();
          if (cancelled || localRes === "ended") break;
          if (localRes === "retry_token" && !retriedLocalToken) {
            retriedLocalToken = true;
            await loadInfo();
            continue;
          }
        }
        retriedLocalToken = false;

        if (!cancelled && cloudWsSupported && Date.now() >= wsBlockedUntilRef.current) {
          const wsRes = await tryCloudWsStream();
          if (cancelled) break;
          if (wsRes === "ok") {
            setReconnecting(true);
            await new Promise((resolve) => setTimeout(resolve, 250));
            continue;
          }
        }

        if (!cancelled) {
          await tryCloudHttpStream();
        }

        if (!cancelled) {
          setReconnecting(true);
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    };

    void runStream();
    return () => {
      cancelled = true;
      resetFrame();
      window.clearInterval(watchdog);
      activeAbort?.();
    };
  }, [jobId, shouldStream, localUrl, localSessionId, cloudWsSupported, streamKey, loadInfo, resetFrame]);

  const sendInput = useCallback(
    (events: unknown[], pace = false) => {
      const generation = frameGeneration.current;
      const stillCurrent = () => {
        const live = infoRef.current;
        return generation === frameGeneration.current && readyRef.current && Boolean(
          live?.active && live.interactive && live.supportsLive && !live.handedOff,
        );
      };
      // 同一轮输入串行派发。某一步未确认，后续点击和按键必须暂停，不能错位执行。
      inputChain.current = inputChain.current.then(async (previousOk) => {
        if (!previousOk) return false;
        const live = infoRef.current;
        const local = !useInputProxy.current && transportModeRef.current === "local" ? live?.localLive : null;
        await deliverLiveInput({ jobId, events, pace, since }, {
          localUrl: local && local.expiresAt > Date.now()
            ? `${local.url}/live/${encodeURIComponent(local.sessionId)}/input?token=${encodeURIComponent(local.token)}`
            : undefined,
          onLocalFailure: () => { useInputProxy.current = true; },
          socket: transportModeRef.current === "cloud_ws" && live?.inputAckSupported ? activeWsRef.current ?? undefined : undefined,
          http: (request) => saasFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}/input`, request),
          stillCurrent,
        });
        return true;
      }).catch((e: unknown) => {
        setInputError(e instanceof Error ? e.message : "输入未确认，请核对画面。");
        return false;
      });
      return inputChain.current;
    },
    [jobId, since],
  );

  const flushMoves = useCallback(() => {
    if (moveTimer.current !== null) {
      window.clearTimeout(moveTimer.current);
      moveTimer.current = null;
    }
    if (moveBuf.current.length === 0) return;
    const batch = moveBuf.current;
    moveBuf.current = [];
    sendInput(batch, true);
  }, [sendInput]);

  const flushInput = useCallback(async () => {
    flushMoves();
    if (!await inputChain.current) throw new Error("上一次输入未确认，请在实时画面核对后再继续。");
  }, [flushMoves]);
  useImperativeHandle(ref, () => ({ flushInput }), [flushInput]);

  useEffect(() => {
    return () => {
      if (moveTimer.current !== null) window.clearTimeout(moveTimer.current);
    };
  }, []);

  const toCss = useCallback((clientX: number, clientY: number) => {
    const rect = viewRef.current?.getBoundingClientRect();
    const cur = infoRef.current;
    if (!rect || !cur || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(cur.cssWidth, Math.round(((clientX - rect.left) / rect.width) * cur.cssWidth))),
      y: Math.max(0, Math.min(cur.cssHeight, Math.round(((clientY - rect.top) / rect.height) * cur.cssHeight))),
    };
  }, []);

  // 使用原生非 passive 滚轮事件，避免滚动远程页面时带动外层弹窗滚动
  useEffect(() => {
    const node = viewRef.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      if (!canInteract) return;
      e.preventDefault();
      e.stopPropagation();
      const p = toCss(e.clientX, e.clientY);
      sendInput([{ kind: "mouse", type: "mouseWheel", x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY }]);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [canInteract, sendInput, toCss]);

  const switchToDesktop = async () => {
    setBusy(true);
    setError(null);
    try {
      await flushInput();
      await send(`jobs/${jobId}/handoff`, { since });
      resetFrame();
      await loadInfo();
    } catch (e) {
      setError(e instanceof Error ? e.message : "切换桌面浏览器失败");
    } finally {
      setBusy(false);
    }
  };

  const switchToWeb = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await send<LiveSessionInfo>(`jobs/${jobId}/takeover`, { since });
      invalidateInfo();
      infoRef.current = next;
      resetFrame();
      setInfo(next);
      setStreamKey((k) => k + 1);
      onStatusHint?.(Boolean(next.active && next.supportsLive));
    } catch (e) {
      setError(e instanceof Error ? e.message : "切回网页实时操作失败");
    } finally {
      setBusy(false);
    }
  };

  const sendQuickText = async () => {
    if (!canInteract || sendingText || !quickText) return;
    setSendingText(true);
    const delivered = await sendInput([{ kind: "text", text: quickText }]);
    if (delivered) setQuickText((value) => value === quickText ? "" : value);
    setSendingText(false);
  };

  const reconnect = () => {
    resetFrame();
    setReconnecting(true);
    localCooldownRef.current.clear();
    wsFailCountRef.current = 0;
    wsBlockedUntilRef.current = 0;
    setStreamKey((k) => k + 1);
    void loadInfo();
  };

  if (loading && !info) {
    return (
      <div className="rounded-lg border bg-muted/20 p-4 text-xs text-muted-foreground">
        正在连接任务实时画面…
      </div>
    );
  }

  if (!info?.active || (!info.supportsLive && !info.handedOff)) {
    if (!interactive) return null;
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
        <span>{error ? `实时会话连接失败：${error}` : info?.active
          ? "当前浏览器不支持网页画面，请在执行设备上操作。"
          : "当前任务没有可接管的会话，请刷新任务状态，已有提交记录的任务只能核验。"}</span>
        <Button size="sm" variant="outline" disabled={busy || disabled} onClick={reconnect}>重新连接</Button>
      </div>
    );
  }

  const statusLabel = state === "desktop" ? "桌面浏览器操作中"
    : state === "switching" ? "正在切换控制端…"
    : state === "connecting" ? "等待首帧…"
    : state === "reconnecting" ? "正在重连…"
    : state === "lost" ? "接管已结束"
    : state === "error" ? "连接异常"
    : inputError ? "输入已暂停"
    : disabled ? "操作已暂停"
    : canInteract ? "可点击 / 输入" : "实时预览（只读）";
  const effectiveTransportMode = shouldStream && frameReady ? transportMode : null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-muted/15 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-auto flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 rounded border bg-background px-2 py-0.5 font-medium">
            <Monitor className="size-3.5 text-primary" />
            {statusLabel}{effectiveTransportMode && fps > 0 ? ` · ${fps} fps` : ""}
          </span>
          {effectiveTransportMode && (
            <span className="inline-flex shrink-0 items-center rounded border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {effectiveTransportMode === "local" ? "本机直连" : effectiveTransportMode === "cloud_ws" ? "云端推流" : isCloudSaasMode() ? "云端兼容" : "本地服务"}
            </span>
          )}
          {canInteract && !isCloudSaasMode() && (
            <span className="hidden shrink-0 text-muted-foreground sm:inline">操作将自动脱敏记入站点笔记</span>
          )}
          {info.url && (
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={info.url}>
              {info.url}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!info.handedOff && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={busy || disabled}
              onClick={reconnect}
            >
              <RefreshCw className="size-3" />
              重连
            </Button>
          )}
          {interactive && info.interactive && !info.handedOff && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy || disabled || Boolean(inputError)} onClick={() => void switchToDesktop()}>
              <ExternalLinkIcon className="size-3" />
              切到桌面浏览器
            </Button>
          )}
        </div>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}
      {inputError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
          <span className="min-w-0 flex-auto">{inputError} 后续输入已暂停。</span>
          <Button size="sm" variant="outline" disabled={busy || disabled || (state !== "ready" && state !== "desktop")}
            onClick={() => {
              inputChain.current = Promise.resolve(true);
              setInputError(null);
            }}>
            已核对，解除暂停
          </Button>
        </div>
      )}

      {info.handedOff ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed bg-background p-4 text-xs">
          <p className="text-muted-foreground">当前标签页已交给桌面浏览器窗口处理。如需直接在网页里操作，可点击右侧按钮切回。</p>
          <Button size="sm" disabled={busy || disabled} onClick={() => void switchToWeb()}>
            切回网页实时操作
          </Button>
        </div>
      ) : (
        <>
          <div
            ref={viewRef}
            tabIndex={canInteract ? 0 : undefined}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onContextMenu={(e) => {
              if (canInteract) e.preventDefault();
            }}
            onPointerDown={(e) => {
              if (!canInteract) return;
              e.currentTarget.focus();
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* ignore capture errors */
              }
              flushMoves();
              const p = toCss(e.clientX, e.clientY);
              const button = e.button === 2 ? "right" : "left";
              sendInput([
                { kind: "mouse", type: "mouseMoved", x: p.x, y: p.y, buttons: e.buttons },
                { kind: "mouse", type: "mousePressed", x: p.x, y: p.y, button, buttons: e.buttons, clickCount: 1 },
              ]);
            }}
            onPointerMove={(e) => {
              if (!canInteract) return;
              const nowMs = performance.now();
              const isDragging = e.buttons !== 0;
              const minGap = isDragging ? 16 : 80;
              if (nowMs - lastMoveAt.current < minGap) return;
              lastMoveAt.current = nowMs;
              const p = toCss(e.clientX, e.clientY);
              moveBuf.current.push({ kind: "mouse", type: "mouseMoved", x: p.x, y: p.y, buttons: e.buttons, at: nowMs });
              if (moveTimer.current === null) {
                moveTimer.current = window.setTimeout(() => {
                  flushMoves();
                }, 25);
              }
            }}
            onPointerUp={(e) => {
              if (!canInteract) return;
              flushMoves();
              const p = toCss(e.clientX, e.clientY);
              const button = e.button === 2 ? "right" : "left";
              sendInput([{ kind: "mouse", type: "mouseReleased", x: p.x, y: p.y, button, buttons: 0, clickCount: 1 }]);
            }}
            onKeyDown={(e) => {
              if (!canInteract || e.nativeEvent.isComposing) return;
              const hasMod = e.metaKey || e.ctrlKey;
              if (hasMod && e.key.toLowerCase() === "v") return;
              if (hasMod && e.key.toLowerCase() === "a") {
                e.preventDefault();
                const modifiers = e.metaKey ? 4 : 2;
                sendInput([
                  { kind: "key", type: "rawKeyDown", key: "a", code: "KeyA", keyCode: 65, modifiers },
                  { kind: "key", type: "keyUp", key: "a", code: "KeyA", keyCode: 65, modifiers },
                ]);
                return;
              }
              const special = SPECIAL_KEYS[e.key];
              if (special) {
                e.preventDefault();
                sendInput([
                  { kind: "key", type: "rawKeyDown", key: e.key, code: special.code, keyCode: special.keyCode, ...(special.text ? { text: special.text } : {}) },
                  { kind: "key", type: "keyUp", key: e.key, code: special.code, keyCode: special.keyCode },
                ]);
                return;
              }
              if (e.key.length === 1 && !hasMod && !e.altKey) {
                e.preventDefault();
                sendInput([{ kind: "text", text: e.key }]);
              }
            }}
            onCompositionEnd={(e) => {
              if (!canInteract || !e.data) return;
              sendInput([{ kind: "text", text: e.data }]);
            }}
            onPaste={(e) => {
              if (!canInteract) return;
              const text = e.clipboardData?.getData("text");
              if (!text) return;
              e.preventDefault();
              sendInput([{ kind: "text", text }]);
            }}
            className={`relative w-full overflow-hidden rounded-md border bg-black/5 outline-none ${
              canInteract ? (focused ? "cursor-pointer ring-2 ring-primary/60" : "cursor-pointer") : "cursor-default"
            }`}
            style={{ aspectRatio: `${info.cssWidth} / ${info.cssHeight}`, touchAction: canInteract ? "none" : undefined }}
          >
            {(!frameReady || reconnecting || state === "error" || state === "lost") && (
              <div role="status" className="pointer-events-none absolute inset-0 grid place-items-center bg-background/80 text-xs text-muted-foreground">
                {statusLabel} · 暂停网页输入
              </div>
            )}
            <canvas
              ref={canvasRef}
              aria-label="任务实时画面"
              className="pointer-events-none block h-full w-full select-none"
            />
          </div>

          {(requested || Boolean(quickText)) && (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="h-8 min-w-52 flex-1 bg-background text-xs"
                placeholder="先点上方画面里的输入框，再直接打字/粘贴，或在这里输入后点发送"
                autoComplete="off"
                aria-label="发送到当前焦点的文字"
                disabled={!canInteract || sendingText}
                value={quickText}
                onChange={(e) => setQuickText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void sendQuickText();
                  }
                }}
              />
              <Button size="sm" variant="outline" className="h-8 px-2.5 text-xs" disabled={!canInteract || !quickText || sendingText} onClick={() => void sendQuickText()}>
                <Send className="size-3" />
                {sendingText ? "等待回执…" : "发送到当前焦点"}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
