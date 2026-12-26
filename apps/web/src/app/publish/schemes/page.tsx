"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

type Box = { x: number; y: number; width: number; height: number };
type Rect = { fromLeft: number; fromTop: number; width: number; height: number };
type Slot = { dataUrl: string | null; width: number; height: number; scale: number };
type Inspector = { id: string; url: string; cssWidth: number; cssHeight: number };
type VisualResult = {
  ok: boolean;
  mode: string;
  hit: boolean;
  engineMs: number;
  detail: string;
  anchorBbox: Box | null;
  roiRect: Box | null;
  targetBbox: Box | null;
  targetPoint: { x: number; y: number } | null;
  successBbox?: Box | null;
  bestScore?: number | null;
  verifyResult?: { clicked: boolean; verified: boolean | null; notes: string[]; attempts?: number } | null;
};

const emptySlot = (): Slot => ({ dataUrl: null, width: 0, height: 0, scale: 1 });

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/publish/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || "请求失败");
  return data as T;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片加载失败"));
    img.src = src;
  });
}

export default function SchemesPage() {
  const [pageUrl, setPageUrl] = useState("");
  const [inspector, setInspector] = useState<Inspector | null>(null);
  const [liveKey, setLiveKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [tpl1, setTpl1] = useState<Slot>(emptySlot);
  const [tpl2, setTpl2] = useState<Slot>(emptySlot);
  const [tpl3, setTpl3] = useState<Slot>(emptySlot);

  const [anchorScore, setAnchorScore] = useState("0.72");
  const [targetScore, setTargetScore] = useState("0.72");
  const [successScore, setSuccessScore] = useState("0.75");
  const [successAppear, setSuccessAppear] = useState(true);
  const [anchorGone, setAnchorGone] = useState(false);
  const [targetGone, setTargetGone] = useState(false);
  const [roi, setRoi] = useState<Rect>({ fromLeft: 48, fromTop: -30, width: 220, height: 90 });
  const [roiLocked, setRoiLocked] = useState(false);

  const [anchorBbox, setAnchorBbox] = useState<Box | null>(null);
  const [roiRect, setRoiRect] = useState<Box | null>(null);
  const [targetBox, setTargetBox] = useState<Box | null>(null);
  const [targetPoint, setTargetPoint] = useState<{ x: number; y: number } | null>(null);
  const [successBox, setSuccessBox] = useState<Box | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [capture, setCapture] = useState<"tpl1" | "tpl2" | "tpl3" | "roi" | null>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const [name, setName] = useState("");
  const [siteHost, setSiteHost] = useState("");
  const [matchKind, setMatchKind] = useState("");
  type SavedScheme = {
    id: number; name: string; siteHost: string | null; matchKind: string | null;
    anchorPng: string; anchorScale: number; secondaryPng: string | null; successPng: string | null;
    roi: Rect | null; anchorDisappear: boolean; targetDisappear: boolean; minScore: number;
    successCount: number; failCount: number; enabled: boolean;
  };
  const [saved, setSaved] = useState<SavedScheme[]>([]);
  const [editingId, setEditingId] = useState<number | null>(null);

  const viewRef = useRef<HTMLDivElement>(null);
  const lastMoveAt = useRef(0);
  // 输入事件必须按顺序到达：每个事件一个 fetch 会乱序（抬起先于按下 → 不触发 click）
  const inputChain = useRef<Promise<unknown>>(Promise.resolve());
  const moveTimer = useRef<number | null>(null);
  // 攒批：40ms 内的移动合成一次 POST，带 at 偏移交给服务端按时间线派发，
  // 避免每个点一次 HTTP 往返（实测抖动可达 100ms）
  const moveBuf = useRef<Array<{ kind: string; type: string; x: number; y: number; buttons: number; at: number }>>([]);
  const inspectorId = inspector?.id;
  const sendInput = useCallback((events: unknown[], pace = false) => {
    if (!inspectorId) return;
    inputChain.current = inputChain.current
      .then(() => fetch(`/api/publish/inspector/${inspectorId}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events, pace }),
      }))
      .catch(() => undefined);
  }, [inspectorId]);

  const flushMoves = useCallback(() => {
    if (!inspectorId || moveBuf.current.length === 0) return;
    const batch = moveBuf.current;
    moveBuf.current = [];
    sendInput(batch, true);
  }, [inspectorId, sendInput]);

  const loadSaved = useCallback((signal?: AbortSignal) =>
    api<{ schemes: SavedScheme[] }>("click-schemes", { signal })
      .then(data => { if (!signal?.aborted) setSaved(data.schemes ?? []); })
      .catch(() => undefined), []);
  useEffect(() => {
    const controller = new AbortController();
    void loadSaved(controller.signal);
    return () => controller.abort();
  }, [loadSaved]);

  const toCss = (clientX: number, clientY: number) => {
    const r = viewRef.current?.getBoundingClientRect();
    if (!r || !inspector) return { x: 0, y: 0 };
    return {
      x: Math.round(((clientX - r.left) / r.width) * inspector.cssWidth),
      y: Math.round(((clientY - r.top) / r.height) * inspector.cssHeight),
    };
  };

  const openPage = async () => {
    if (!pageUrl.trim()) return;
    setBusy(true); setError(null);
    try {
      const info = await api<Inspector>("inspector/open", { method: "POST", body: JSON.stringify({ url: pageUrl.trim() }) });
      setInspector(info);
      setLiveKey((k) => k + 1);
      const host = new URL(info.url).hostname;
      setSiteHost(host); setName(`${host} 方案`);
      setAnchorBbox(null); setRoiRect(null); setTargetBox(null); setTargetPoint(null); setSuccessBox(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  /** 从当前帧裁一块作为某个槽位的模板 */
  const grabSlot = async (x: number, y: number, w: number, h: number, slot: "tpl1" | "tpl2" | "tpl3" | "roi") => {
    if (!inspector || w < 4 || h < 4) return;
    const img = await loadImage(`/api/publish/inspector/${inspector.id}/frame?t=${Date.now()}`);
    const k = img.naturalWidth / (inspector.cssWidth || img.naturalWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(h * k);
    canvas.getContext("2d")?.drawImage(img, Math.round(x * k), Math.round(y * k), canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/png");
    if (slot === "tpl1") { setTpl1({ dataUrl, width: canvas.width, height: canvas.height, scale: k }); setAnchorBbox(null); }
    if (slot === "tpl2") {
      setTpl2({ dataUrl, width: canvas.width, height: canvas.height, scale: k });
      if (anchorBbox) {
        setRoi({
          fromLeft: Math.round(x - anchorBbox.x - 40),
          fromTop: Math.round(y - anchorBbox.y - 30),
          width: Math.round(w + 80),
          height: Math.round(h + 60),
        });
        setRoiLocked(true);
      } else {
        setError("先点「单独测试图 1」拿到锚点框，ROI 才有参考系");
      }
    }
    if (slot === "tpl3") setTpl3({ dataUrl, width: canvas.width, height: canvas.height, scale: k });
    if (slot === "roi") setRoi({ fromLeft: Math.round(x), fromTop: Math.round(y), width: Math.round(w), height: Math.round(h) });
  };

  const runVisual = async (mode: VisualResult["mode"]) => {
    if (!inspector) { setError("先打开网页"); return; }
    setBusy(true); setError(null); setFeedback(null);
    try {
      const body = {
        mode,
        anchorTemplateDataUrl: tpl1.dataUrl ?? undefined,
        anchorTemplateScale: tpl1.scale,
        anchorMinScore: Number(anchorScore) || 0.72,
        secondaryTemplateDataUrl: tpl2.dataUrl ?? undefined,
        secondaryTemplateScale: tpl2.scale,
        targetMinScore: Number(targetScore) || 0.72,
        successTemplateDataUrl: tpl3.dataUrl ?? undefined,
        successTemplateScale: tpl3.scale,
        successMinScore: Number(successScore) || 0.75,
        roi: mode === "step2_full" || mode === "act" ? roi : undefined,
        ...(mode === "act" ? { anchorDisappear: anchorGone, targetDisappear: targetGone, successAppear } : {}),
      };
      const data = await api<VisualResult>(`inspector/${inspector.id}/visual`, { method: "POST", body: JSON.stringify(body) });
      if (data.anchorBbox) setAnchorBbox(data.anchorBbox);
      setRoiRect(data.roiRect ?? null);
      setTargetBox(data.targetBbox ?? null);
      if (!data.hit && (data as unknown as { candidateBbox?: Box | null }).candidateBbox) setTargetBox((data as unknown as { candidateBbox?: Box | null }).candidateBbox ?? null);
      setTargetPoint(data.targetPoint ?? null);
      if (data.successBbox) setSuccessBox(data.successBbox);
      const verify = data.verifyResult;
      const ok = verify ? verify.verified !== false : data.hit;
      setFeedback({
        ok,
        text: [
          data.detail,
          !data.hit && data.bestScore != null ? `最接近相似度 ${data.bestScore.toFixed(2)}` : "",
          verify ? `${verify.clicked ? "已点击" : "未点击"}${verify.verified === true ? " · 验收通过" : verify.verified === false ? " · 验收未过" : ""}${verify.attempts ? ` · 尝试 ${verify.attempts} 次` : ""}` : "",
          verify?.notes?.length ? verify.notes.join("；") : "",
          data.engineMs ? `引擎 ${data.engineMs}ms` : "",
        ].filter(Boolean).join(" · "),
      });
      setLiveKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  const saveScheme = async () => {
    // 编辑历史方案时不需要先打开页面，只要有图 1 就能存
    if (!tpl1.dataUrl) { setError("至少要有图 1"); return; }
    setBusy(true); setError(null);
    try {
      await api("click-schemes", {
        method: "POST",
        body: JSON.stringify({
          ...(editingId ? { id: editingId } : {}),
          name: name.trim() || `${siteHost} 方案`,
          siteHost: siteHost.trim() || null,
          matchKind: matchKind || null,
          anchorPng: tpl1.dataUrl,
          anchorScale: tpl1.scale,
          secondaryPng: tpl2.dataUrl,
          successPng: tpl3.dataUrl,
          roi: tpl2.dataUrl ? roi : null,
          anchorDisappear: anchorGone,
          targetDisappear: targetGone,
          minScore: Number(anchorScore) || 0.72,
          action: "click",
          enabled: true,
        }),
      });
      await loadSaved();
      setFeedback({ ok: true, text: editingId ? `方案 #${editingId} 已更新` : "方案已保存" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  const loadScheme = (s: SavedScheme) => {
    setEditingId(s.id);
    setName(s.name);
    setSiteHost(s.siteHost ?? "");
    setMatchKind(s.matchKind ?? "");
    setTpl1(s.anchorPng ? { dataUrl: s.anchorPng, width: 0, height: 0, scale: s.anchorScale || 1 } : emptySlot());
    setTpl2(s.secondaryPng ? { dataUrl: s.secondaryPng, width: 0, height: 0, scale: 1 } : emptySlot());
    setTpl3(s.successPng ? { dataUrl: s.successPng, width: 0, height: 0, scale: 1 } : emptySlot());
    setAnchorScore(String(s.minScore ?? 0.72));
    if (s.roi) setRoi(s.roi);
    setAnchorGone(Boolean(s.anchorDisappear));
    setTargetGone(Boolean(s.targetDisappear));
    setSuccessAppear(true);
    setAnchorBbox(null); setRoiRect(null); setTargetBox(null); setTargetPoint(null); setSuccessBox(null);
    setFeedback({ ok: true, text: `已载入方案 #${s.id}「${s.name}」，改完点「更新方案」` });
  };

  const resetEditor = () => {
    setEditingId(null);
    setName(siteHost ? `${siteHost} 方案` : "");
    setTpl1(emptySlot()); setTpl2(emptySlot()); setTpl3(emptySlot());
    setRoi({ fromLeft: 48, fromTop: -30, width: 220, height: 90 });
    setAnchorGone(false); setTargetGone(false); setSuccessAppear(true);
    setAnchorBbox(null); setRoiRect(null); setTargetBox(null); setTargetPoint(null); setSuccessBox(null);
    setFeedback(null);
  };

  const removeSaved = async (id: number) => {
    setBusy(true);
    try { await api(`click-schemes/${id}`, { method: "DELETE" }); await loadSaved(); } finally { setBusy(false); }
  };

  const overlay = (b: Box | null, cls: string) => b && inspector ? (
    <div key={cls + b.x + b.y} className={`pointer-events-none absolute ${cls}`} style={{
      left: `${(b.x / inspector.cssWidth) * 100}%`, top: `${(b.y / inspector.cssHeight) * 100}%`,
      width: `${(b.width / inspector.cssWidth) * 100}%`, height: `${(b.height / inspector.cssHeight) * 100}%`,
    }} />
  ) : null;

  // 锚点框 + 当前 ROI 数值 → 实时蓝框（不用等跑一次才知道框在哪）
  const liveRoiRect = anchorBbox
    ? { x: anchorBbox.x + roi.fromLeft, y: anchorBbox.y + roi.fromTop, width: roi.width, height: roi.height }
    : roiRect;

  const streamUrl = inspector ? `/api/publish/inspector/${inspector.id}/stream?k=${liveKey}` : null;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">站点方案</h1>
        <Link href="/publish" className="text-sm text-muted-foreground underline-offset-4 hover:underline">返回外链工作台</Link>
        <span className="ml-auto text-xs text-muted-foreground">第 1 步标定锚点 → 第 2 步设 ROI 与目标 → 第 3 步成功验收 → 执行</span>
      </header>

      {error && <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <section className="flex flex-col gap-3 rounded-lg border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <input value={pageUrl} onChange={(e) => setPageUrl(e.target.value)} placeholder="https://example.com/login"
            className="w-80 rounded-md border bg-background px-2 py-1.5 text-sm" />
          <button type="button" disabled={busy} onClick={() => void openPage()}
            className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50">打开网页</button>
          {inspector && <span className="text-xs text-muted-foreground">{inspector.url} · {inspector.cssWidth}×{inspector.cssHeight}</span>}
          {capture && <span className="rounded bg-emerald-50 px-2 py-1 text-xs text-emerald-700">框选中：{capture === "roi" ? "ROI" : capture.replace("tpl", "图 ")}，在画面上拖框</span>}
        </div>

        {streamUrl && (
          <div
            ref={viewRef}
            className="relative w-full select-none overflow-hidden rounded-md border bg-black/5"
            style={{ aspectRatio: inspector ? `${inspector.cssWidth} / ${inspector.cssHeight}` : undefined }}
            tabIndex={0}
            onPointerDown={(e) => {
              const p = toCss(e.clientX, e.clientY);
              if (capture) {
                setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
                return;
              }
              viewRef.current?.focus();
              flushMoves();
              sendInput([
                { kind: "mouse", type: "mouseMoved", x: p.x, y: p.y, buttons: 0 },
                { kind: "mouse", type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 },
              ]);
            }}
            onPointerMove={(e) => {
              const p = toCss(e.clientX, e.clientY);
              if (capture) {
                if (drag) setDrag({ ...drag, x1: p.x, y1: p.y });
                return;
              }
              const now = performance.now();
              if (now - lastMoveAt.current < 16) return;
              lastMoveAt.current = now;
              if (!moveTimer.current) {
                moveTimer.current = window.setInterval(() => {
                  if (moveBuf.current.length === 0) { window.clearInterval(moveTimer.current!); moveTimer.current = null; return; }
                  flushMoves();
                }, 40);
              }
              moveBuf.current.push({ kind: "mouse", type: "mouseMoved", x: p.x, y: p.y, buttons: e.buttons, at: now });
            }}
            onWheel={(e) => {
              if (capture) return;
              const p = toCss(e.clientX, e.clientY);
              sendInput([{ kind: "mouse", type: "mouseWheel", x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY }]);
            }}
            onKeyDown={(e) => {
              if (capture) return;
              if (e.key.length === 1) { e.preventDefault(); sendInput([{ kind: "text", text: e.key }]); }
              else if (e.key === "Enter" || e.key === "Tab" || e.key === "Backspace") { e.preventDefault(); sendInput([{ kind: "key", type: "rawKeyDown", key: e.key, code: e.code || e.key, keyCode: e.keyCode }]); }
            }}
            onPointerUp={(e) => {
              if (capture) {
                if (!drag) { setDrag(null); return; }
                const x = Math.min(drag.x0, drag.x1);
                const y = Math.min(drag.y0, drag.y1);
                const w = Math.abs(drag.x1 - drag.x0);
                const h = Math.abs(drag.y1 - drag.y0);
                void grabSlot(x, y, w, h, capture);
                setCapture(null);
                setDrag(null);
                return;
              }
              const p = toCss(e.clientX, e.clientY);
              flushMoves();
              sendInput([{ kind: "mouse", type: "mouseReleased", x: p.x, y: p.y, button: "left", buttons: 0, clickCount: 1 }]);
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={streamUrl} alt="实时画面" className="pointer-events-none block h-full w-full object-fill" />
            {overlay(anchorBbox, "border-2 border-green-500")}
            {overlay(liveRoiRect, "border-2 border-dashed border-sky-400 bg-sky-300/10")}
            {overlay(targetBox, "border-2 border-amber-400")}
            {overlay(successBox, "border-2 border-fuchsia-500")}
            {targetPoint && inspector && (
              <div className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-red-500"
                style={{ left: `${(targetPoint.x / inspector.cssWidth) * 100}%`, top: `${(targetPoint.y / inspector.cssHeight) * 100}%` }} />
            )}
            {drag && (
              <div className="pointer-events-none absolute border-2 border-emerald-500 bg-emerald-400/15" style={{
                left: `${(Math.min(drag.x0, drag.x1) / (inspector?.cssWidth || 1)) * 100}%`,
                top: `${(Math.min(drag.y0, drag.y1) / (inspector?.cssHeight || 1)) * 100}%`,
                width: `${(Math.abs(drag.x1 - drag.x0) / (inspector?.cssWidth || 1)) * 100}%`,
                height: `${(Math.abs(drag.y1 - drag.y0) / (inspector?.cssHeight || 1)) * 100}%`,
              }} />
            )}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <section className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">第 1 步 · 标定锚点（图 1）</h2>
            <button type="button" disabled={busy || !tpl1.dataUrl} onClick={() => void runVisual("step1")}
              className="rounded-md bg-sky-600 px-2 py-1 text-xs text-white disabled:opacity-50">单独测试图 1</button>
          </div>
          <div className="flex items-center gap-2">
            <div className="grid size-16 place-items-center rounded border bg-muted/40 text-[10px] text-muted-foreground">
              {tpl1.dataUrl ? <img src={tpl1.dataUrl} alt="图1" className="max-h-16 max-w-16 object-contain" /> : "图 1"}
            </div>
            <div className="flex flex-wrap gap-1 text-xs">
              <button type="button" onClick={() => setCapture("tpl1")} className="rounded border px-2 py-1">画面框选</button>
              <button type="button" onClick={() => setTpl1(emptySlot())} className="rounded border px-2 py-1">清空</button>
              <select value={tpl1.scale} onChange={(e) => setTpl1({ ...tpl1, scale: Number(e.target.value) })}
                className="rounded border bg-background px-1 py-1">
                <option value={1}>1×</option><option value={2}>2×</option>
              </select>
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            最低相似度
            <input value={anchorScore} onChange={(e) => setAnchorScore(e.target.value)} className="w-20 rounded border bg-background px-2 py-1" />
          </label>
        </section>

        <section className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">第 2 步 · 二次范围（ROI）+ 目标（图 2）</h2>
            <div className="flex gap-1">
              <button type="button" disabled={busy || !tpl2.dataUrl} onClick={() => void runVisual("step2_only")}
                className="rounded border px-2 py-1 text-xs">单测图 2</button>
              <button type="button" disabled={busy || !tpl1.dataUrl} onClick={() => void runVisual("step2_full")}
                className="rounded bg-sky-600 px-2 py-1 text-xs text-white disabled:opacity-50">测 1+2</button>
            </div>
          </div>
          <div className="flex flex-wrap gap-1 text-xs">
            {(["右侧", "左侧", "下方", "周围"] as const).map((label) => (
              <button key={label} type="button" className="rounded border px-2 py-1"
                onClick={() => {
                  const presets: Record<string, Rect> = {
                    右侧: { fromLeft: 60, fromTop: -20, width: 220, height: 80 },
                    左侧: { fromLeft: -240, fromTop: -20, width: 220, height: 80 },
                    下方: { fromLeft: -80, fromTop: 60, width: 220, height: 80 },
                    周围: { fromLeft: -60, fromTop: -60, width: 240, height: 160 },
                  };
                  setRoi(presets[label]); setRoiLocked(true);
                }}>{label}</button>
            ))}
            <button type="button" onClick={() => setCapture("roi")} className="rounded border border-emerald-500 px-2 py-1 text-emerald-700">框选画 ROI</button>
          </div>
          <div className="grid grid-cols-4 gap-1 text-xs">
            {(["fromLeft", "fromTop", "width", "height"] as const).map((k) => (
              <label key={k} className="flex flex-col gap-0.5 text-muted-foreground">
                {k === "fromLeft" ? "左偏" : k === "fromTop" ? "上偏" : k === "width" ? "宽" : "高"}
                <input value={roi[k]} onChange={(e) => { setRoi({ ...roi, [k]: Number(e.target.value) || 0 }); setRoiLocked(true); }}
                  className="rounded border bg-background px-1 py-1" />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <div className="grid size-12 place-items-center rounded border bg-muted/40 text-[10px] text-muted-foreground">
              {tpl2.dataUrl ? <img src={tpl2.dataUrl} alt="图2" className="max-h-12 max-w-12 object-contain" /> : "图 2"}
            </div>
            <button type="button" onClick={() => setCapture("tpl2")} className="rounded border px-2 py-1 text-xs">画面框选</button>
            <button type="button" onClick={() => { setTpl2(emptySlot()); setRoiLocked(false); }} className="rounded border px-2 py-1 text-xs">清空</button>
            <label className="text-xs text-muted-foreground">阈值
              <input value={targetScore} onChange={(e) => setTargetScore(e.target.value)} className="ml-1 w-16 rounded border bg-background px-1 py-1" />
            </label>
          </div>
          {roiLocked && <p className="text-[11px] text-sky-600">ROI 已按图 2 自动带入（相对锚点左上角），可直接改数字</p>}
        </section>

        <section className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">第 3 步 · 成功验收（图 3）</h2>
            <button type="button" disabled={busy || !tpl3.dataUrl} onClick={() => void runVisual("step3_only")}
              className="rounded border px-2 py-1 text-xs">单测图 3</button>
          </div>
          <div className="flex items-center gap-2">
            <div className="grid size-12 place-items-center rounded border bg-muted/40 text-[10px] text-muted-foreground">
              {tpl3.dataUrl ? <img src={tpl3.dataUrl} alt="图3" className="max-h-12 max-w-12 object-contain" /> : "图 3"}
            </div>
            <button type="button" onClick={() => setCapture("tpl3")} className="rounded border px-2 py-1 text-xs">画面框选</button>
            <button type="button" onClick={() => setTpl3(emptySlot())} className="rounded border px-2 py-1 text-xs">清空</button>
            <label className="text-xs text-muted-foreground">阈值
              <input value={successScore} onChange={(e) => setSuccessScore(e.target.value)} className="ml-1 w-16 rounded border bg-background px-1 py-1" />
            </label>
          </div>
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span className="text-[11px] text-muted-foreground">通过条件（任一成立即可）</span>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={successAppear} disabled={!tpl3.dataUrl}
                onChange={(e) => setSuccessAppear(e.target.checked)} />
              图 3 出现{tpl3.dataUrl ? "" : "（未选图 3）"}
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={anchorGone} onChange={(e) => setAnchorGone(e.target.checked)} />
              图 1 消失
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={targetGone} onChange={(e) => setTargetGone(e.target.checked)} />
              图 2 消失
            </label>
            {!successAppear && !anchorGone && !targetGone && (
              <span className="text-[11px] text-amber-600">没有勾选任何条件，执行后只点击、不做验收</span>
            )}
          </div>
          <button type="button" disabled={busy || !tpl1.dataUrl} onClick={() => void runVisual("act")}
            className="mt-1 rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
            执行：定位 + 点击 + 验收
          </button>
        </section>
      </div>

      {feedback && (
        <div className={`rounded-md px-3 py-2 text-sm ${feedback.ok ? "border border-emerald-300 bg-emerald-50 text-emerald-800" : "border border-amber-300 bg-amber-50 text-amber-800"}`}>
          {feedback.text}
        </div>
      )}

      <section className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">方案名
          <input value={name} onChange={(e) => setName(e.target.value)} className="w-56 rounded border bg-background px-2 py-1 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">站点 host
          <input value={siteHost} onChange={(e) => setSiteHost(e.target.value)} className="w-48 rounded border bg-background px-2 py-1 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">提示类型
          <select value={matchKind} onChange={(e) => setMatchKind(e.target.value)} className="w-32 rounded border bg-background px-2 py-1 text-sm">
            <option value="">不限</option><option value="captcha">captcha</option><option value="cloudflare">cloudflare</option>
            <option value="phone">phone</option><option value="email_code">email_code</option><option value="login">login</option><option value="other">other</option>
          </select>
        </label>
        <button type="button" disabled={busy || !tpl1.dataUrl} onClick={() => void saveScheme()}
          className="rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground disabled:opacity-50">
          {editingId ? `更新方案 #${editingId}` : "保存为方案"}
        </button>
        {editingId && (
          <button type="button" onClick={resetEditor} className="rounded-md border px-3 py-1.5 text-sm">
            取消编辑 / 新建
          </button>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">已保存（{saved.length}）</h2>
        {saved.length === 0 && <p className="text-sm text-muted-foreground">还没有方案。</p>}
        <ul className="flex flex-col gap-2">
          {saved.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-3 rounded-lg border p-2 text-sm">
              <img src={s.anchorPng} alt={s.name} className="size-10 rounded border object-contain" />
              <span className="font-medium">{s.name}</span>
              <span className="text-xs text-muted-foreground">{s.siteHost || "全部站点"}</span>
              <span className="text-xs text-muted-foreground">成功 {s.successCount} / 失败 {s.failCount}</span>
              <button type="button" onClick={() => loadScheme(s)}
                className={`ml-auto rounded border px-2 py-1 text-xs ${editingId === s.id ? "border-sky-500 text-sky-600" : ""}`}>
                {editingId === s.id ? "编辑中" : "编辑"}
              </button>
              <button type="button" disabled={busy} onClick={() => void removeSaved(s.id)}
                className="rounded border px-2 py-1 text-xs text-red-600">删除</button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}