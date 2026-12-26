"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { GlacierAuthBackdrop, GoogleColorIcon, LazyDrLogo } from "@/components/lazydr-brand";
import { Button } from "@/components/ui/button";

function LoginCard() {
  const params = useSearchParams();
  const returnTo = params.get("returnTo") || "/publish";
  const err = params.get("error");
  const googleStartUrl = `/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`;

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-white px-4 py-12">
      <GlacierAuthBackdrop />

      <div className="relative z-10 w-full max-w-[440px]">
        <div className="mb-5 flex items-center justify-between px-1">
          <a
            href="https://lazydr.com"
            className="inline-flex items-center gap-2 text-sm font-bold tracking-tight text-[#0b0f17] transition hover:opacity-80"
          >
            <LazyDrLogo className="size-7" />
            <span>LazyDR</span>
          </a>
          <a
            href="https://lazydr.com"
            className="inline-flex items-center gap-1 rounded-full border border-[#dbe6f0] bg-white/90 px-3 py-1 text-xs font-medium text-[#475569] backdrop-blur transition hover:border-[#b7d9f0] hover:text-[#0b0f17]"
          >
            <ArrowLeft className="size-3" />
            返回官网
          </a>
        </div>

        <div className="rounded-2xl border border-[#dbe6f0] bg-white/95 p-7 shadow-[0_2px_6px_rgba(11,37,69,0.04),0_24px_56px_-22px_rgba(11,37,69,0.18)] backdrop-blur-md">
          <div className="mb-6 space-y-2.5">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[#c9eeff] bg-[#f2faff] px-3 py-1 text-xs font-semibold text-[#0b2545]">
              <ShieldCheck className="size-3.5 text-[#0284c7]" />
              LazyDR 云端工作台
            </div>
            <h1 className="text-[22px] font-semibold leading-snug tracking-tight text-[#0b0f17]">
              登录以连接你的本地浏览器
            </h1>
            <p className="text-sm leading-relaxed text-[#475569]">
              使用 Google 账号完成一次鉴权，即可隔离保存你的推广项目、发链历史与上线截图，并一键授权本地执行环境与远程 MCP。
            </p>
          </div>

          {err && (
            <div className="mb-4 rounded-xl border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-xs text-[#b91c1c]">
              登录未完成：{err}
            </div>
          )}

          <a href={googleStartUrl} className="block">
            <Button
              type="button"
              className="h-11 w-full justify-center gap-2.5 rounded-full bg-[#181818] text-sm font-semibold text-white hover:bg-[#272727]"
              size="lg"
            >
              <span className="flex size-5 items-center justify-center rounded-full bg-white">
                <GoogleColorIcon className="size-3.5" />
              </span>
              使用 Google 账号继续
            </Button>
          </a>

          <p className="mt-5 text-center text-xs leading-relaxed text-[#64748b]">
            仅请求基础身份权限（邮箱与头像），绝不索取 Gmail 或云盘权限。
          </p>
        </div>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-[#f7fbff] text-sm text-muted-foreground">正在加载登录页…</div>}>
      <LoginCard />
    </Suspense>
  );
}
