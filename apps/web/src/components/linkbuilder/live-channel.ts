"use client";

import { useEffect, useEffectEvent } from "react";
import { getSaasApiOrigin } from "./api";

export interface LiveBridgePayload {
  connected?: boolean;
  clients?: Array<{ clientId?: string; online?: boolean; activeJobs?: number; waitingHuman?: number }>;
  activeJobs?: number;
  waitingHuman?: number;
  pausedKind?: string | null;
  pausedReason?: string | null;
}

export type TenantWsEvent =
  | { type: "status"; bridge?: LiveBridgePayload }
  | { type: "needs_human"; jobId: string; bridge?: LiveBridgePayload }
  | { type: "job_done"; jobId: string; status: string; bridge?: LiveBridgePayload }
  | { type: "job_event"; jobId: string; level?: string; message?: string; at?: string };

const PING_INTERVAL_MS = 45_000;
const EVENT_THROTTLE_MS = 2_000;

// 只订阅当前展开的任务，日志推送不触发项目列表、外链库或汇总的刷新。
const jobListeners = new Map<string, Set<() => void>>();

export function useJobUpdates(id: string, refresh: () => void) {
  useEffect(() => {
    const listeners = jobListeners.get(id) ?? new Set();
    listeners.add(refresh);
    jobListeners.set(id, listeners);
    return () => {
      listeners.delete(refresh);
      if (!listeners.size) jobListeners.delete(id);
    };
  }, [id, refresh]);
}

/**
 * 复用云端 TenantHubAgent 的 Hibernating WebSocket（/ws/web）：
 * - 空闲保活仅发送纯文本 "ping"，Cloudflare 边缘自动回复 "pong"，真正 $0 唤醒 DO；
 * - 当本地 Ego 上下线、任务状态变更或产生新日志时，服务端主动推送，前端实时刷新，彻底替代高频短轮询。
 */
export function useTenantLiveChannel(
  enabled: boolean,
  handlers: {
    onRefresh: () => void;
    onBackgroundHuman?: () => void;
    onBridgeStatus?: (bridge: LiveBridgePayload) => void;
  },
) {
  const refresh = useEffectEvent(() => handlers.onRefresh());
  const notifyHuman = useEffectEvent(() => handlers.onBackgroundHuman?.());
  const updateBridge = useEffectEvent((bridge: LiveBridgePayload) => handlers.onBridgeStatus?.(bridge));

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const apiOrigin = getSaasApiOrigin();
    if (!apiOrigin) return;

    const wsUrl = `${apiOrigin.replace(/^http/i, "ws")}/ws/web`;
    let disposed = false;
    let ws: WebSocket | null = null;
    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let throttleTimer: number | null = null;
    let attempt = 0;
    let pendingRefresh = false;
    let pendingBridge: LiveBridgePayload | undefined;
    const changedJobs = new Set<string>();

    const scheduleRefresh = () => {
      if (disposed || document.visibilityState !== "visible" || throttleTimer !== null) return;
      if (!pendingRefresh && !changedJobs.size && !pendingBridge) return;
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        if (disposed || document.visibilityState !== "visible") return;
        if (pendingBridge) updateBridge(pendingBridge);
        pendingBridge = undefined;
        if (pendingRefresh) refresh();
        pendingRefresh = false;
        for (const jobId of changedJobs) jobListeners.get(jobId)?.forEach((listener) => listener());
        changedJobs.clear();
      }, EVENT_THROTTLE_MS);
    };

    const clearPing = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      const delays = [3000, 8000, 20000, 45000];
      const delay = delays[Math.min(attempt, delays.length - 1)];
      attempt++;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && document.visibilityState === "visible") {
          connect();
        }
      }, delay);
    };

    const connect = () => {
      if (disposed) return;
      clearPing();
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        attempt = 0;
        clearPing();
        // 边缘自动应答 "ping" -> "pong"，不唤醒 DO、零时长计费
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send("ping");
            } catch {
              /* ignore */
            }
          }
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string" || ev.data === "pong") return;
        let msg: TenantWsEvent | null = null;
        try {
          msg = JSON.parse(ev.data) as TenantWsEvent;
        } catch {
          return;
        }
        if (!msg || disposed) return;
        if (msg.type === "needs_human" && document.visibilityState !== "visible") notifyHuman();
        if (msg.type === "job_event" || msg.type === "job_done" || msg.type === "needs_human") {
          if (jobListeners.has(msg.jobId)) changedJobs.add(msg.jobId);
        }
        if (msg.type === "status" || msg.type === "job_done" || msg.type === "needs_human") {
          if (msg.bridge) pendingBridge = msg.bridge;
          pendingRefresh = true;
        }
        scheduleRefresh();
      };

      ws.onclose = () => {
        clearPing();
        ws = null;
        scheduleReconnect();
      };

      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
      };
    };

    const onVisibility = () => {
      scheduleRefresh();
      if (document.visibilityState === "visible" && (!ws || ws.readyState === WebSocket.CLOSED)) {
        attempt = 0;
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        connect();
      }
    };

    connect();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      clearPing();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (throttleTimer !== null) window.clearTimeout(throttleTimer);
      try {
        ws?.close(1000, "unmount");
      } catch {
        /* ignore */
      }
    };
  }, [enabled]);
}
