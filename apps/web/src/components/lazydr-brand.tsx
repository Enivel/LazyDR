"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/**
 * LazyDR 晴空冰川等距立方品牌徽标（与 https://lazydr.com 官网完全一致，无重复 SVG ID）
 */
export function LazyDrLogo({ className = "size-6" }: { className?: string }) {
  return (
    <svg className={cn("shrink-0", className)} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <polygon points="16,3 27.5,9.6 16,16.2 4.5,9.6" fill="#E4F7FF" />
      <polygon points="4.5,9.6 16,16.2 16,29 4.5,22.4" fill="#4DC4FF" />
      <polygon points="27.5,9.6 16,16.2 16,29 27.5,22.4" fill="#95DCFF" />
      <path d="M16 3L27.5 9.6V22.4L16 29L4.5 22.4V9.6L16 3Z" stroke="rgba(11,37,69,0.18)" strokeWidth="1" />
    </svg>
  );
}

/** 官方四色 Google G 图标（用于登录页与设备授权页） */
export function GoogleColorIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg className={cn("shrink-0", className)} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.45c-.28 1.49-1.12 2.75-2.38 3.6v2.98h3.85c2.25-2.07 3.57-5.12 3.57-8.61z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.85-2.98c-1.07.72-2.44 1.14-4.08 1.14-3.14 0-5.8-2.12-6.75-4.97H1.28v3.08C3.25 21.28 7.31 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.25 14.28A7.18 7.18 0 0 1 4.87 12c0-.79.14-1.56.38-2.28V6.64H1.28A11.98 11.98 0 0 0 0 12c0 1.94.46 3.77 1.28 5.36l3.97-3.08z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0 7.31 0 3.25 2.72 1.28 6.64l3.97 3.08c.95-2.85 3.61-4.97 6.75-4.97z"
      />
    </svg>
  );
}

/** 轻量 10 格像素单元建筑装饰带（呼应官网 .pixel-divider 语言，不占主业务空间） */
export function PixelAccentStrip({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn("grid h-1.5 w-full grid-cols-10 overflow-hidden border-b border-[#e2e8f0] bg-white", className)}
    >
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80 bg-[#4dc4ff]" />
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80" />
      <span className="border-r border-[#e2e8f0]/80 bg-[#dff4ff]" />
      <span className="border-r border-[#e2e8f0]/80 bg-[#dff4ff]/55" />
      <span />
    </div>
  );
}

const BAYER_8 = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];

const SKY_STOPS: Array<[number, number, number]> = [
  [77, 196, 255],
  [114, 212, 255],
  [156, 227, 255],
  [199, 240, 255],
  [231, 248, 255],
  [255, 255, 255],
];

/**
 * 与官网一致的 8×8 Bayer 晴空像素点阵背景（仅用于登录页与设备授权页，不干扰主控制台数据浏览）
 */
export function GlacierAuthBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const render = () => {
      const cell = 3;
      const w = Math.max(240, Math.round(window.innerWidth / cell));
      const h = Math.max(160, Math.round(window.innerHeight / cell));
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;

      const hy = Math.round(h * 0.62);
      const sky = ctx.createLinearGradient(0, 0, 0, hy);
      sky.addColorStop(0, "#eff9ff");
      sky.addColorStop(0.55, "#d8f2ff");
      sky.addColorStop(1, "#c4ebff");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, hy);

      const centerGlow = ctx.createRadialGradient(w * 0.5, h * 0.45, 8, w * 0.5, h * 0.45, w * 0.44);
      centerGlow.addColorStop(0, "rgba(255,255,255,0.96)");
      centerGlow.addColorStop(0.65, "rgba(255,255,255,0.68)");
      centerGlow.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = centerGlow;
      ctx.fillRect(0, 0, w, h);

      const sea = ctx.createLinearGradient(0, hy, 0, h);
      sea.addColorStop(0, "#66cfff");
      sea.addColorStop(0.32, "#aae4ff");
      sea.addColorStop(0.7, "#e5f6ff");
      sea.addColorStop(1, "#ffffff");
      ctx.fillStyle = sea;
      ctx.fillRect(0, hy, w, h - hy);

      const edgePx = Math.round(w * 0.16);
      const leftMist = ctx.createLinearGradient(0, 0, edgePx, 0);
      leftMist.addColorStop(0, "rgba(255,255,255,1)");
      leftMist.addColorStop(0.55, "rgba(255,255,255,0.48)");
      leftMist.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = leftMist;
      ctx.fillRect(0, 0, edgePx, h);

      const rightMist = ctx.createLinearGradient(w, 0, w - edgePx, 0);
      rightMist.addColorStop(0, "rgba(255,255,255,1)");
      rightMist.addColorStop(0.55, "rgba(255,255,255,0.48)");
      rightMist.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = rightMist;
      ctx.fillRect(w - edgePx, 0, edgePx, h);

      const src = ctx.getImageData(0, 0, w, h).data;
      const outImg = ctx.createImageData(w, h);
      const out = outImg.data;
      for (let y = 0; y < h; y++) {
        const bRow = BAYER_8[y & 7];
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          const lum = (0.299 * src[idx] + 0.587 * src[idx + 1] + 0.114 * src[idx + 2]) / 255;
          if (lum > 0.985) {
            out[idx] = 255;
            out[idx + 1] = 255;
            out[idx + 2] = 255;
            out[idx + 3] = 255;
            continue;
          }
          const tVal = Math.max(0, Math.min(5, ((lum - 0.58) / 0.405) * 5.0));
          const bayer = (bRow[x & 7] + 0.5) / 64 - 0.5;
          const stop = SKY_STOPS[Math.round(Math.max(0, Math.min(5, tVal + bayer * 0.9)))];
          out[idx] = stop[0];
          out[idx + 1] = stop[1];
          out[idx + 2] = stop[2];
          out[idx + 3] = 255;
        }
      }
      ctx.putImageData(outImg, 0, 0);
    };

    render();
    let timer: number | null = null;
    const onResize = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(render, 180);
    };
    window.addEventListener("resize", onResize);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full object-cover"
      style={{ imageRendering: "pixelated" }}
    />
  );
}
