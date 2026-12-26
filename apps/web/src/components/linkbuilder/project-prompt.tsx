"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { copyProjectPrompt, makeProjectPrompt, resolveProjectPromptEnvironment } from "../../../runtime/project-prompts.mjs";
import { getSaasApiOrigin, isLocalWorkbench, saasFetch } from "./api";

type Environment = NonNullable<ReturnType<typeof resolveProjectPromptEnvironment>>;
let loadingEnvironment: Promise<Environment> | undefined;
function loadEnvironment() {
  if (loadingEnvironment) return loadingEnvironment;
  loadingEnvironment = saasFetch("/api/bridge/setup-prompt", { redirect: "error", signal: AbortSignal.timeout(5000) })
    .then(async (response) => {
      if (!response.ok) throw new Error("接入地址不可用");
      const env = resolveProjectPromptEnvironment(await response.json(), {
        local: isLocalWorkbench(),
        currentOrigin: window.location.origin,
        expectedApiOrigin: getSaasApiOrigin(),
      });
      if (!env) throw new Error("无法确认当前工作台");
      return env;
    })
    .catch((error: unknown) => {
      loadingEnvironment = undefined;
      throw error;
    });
  return loadingEnvironment;
}

export function ProjectPromptButton({
  kind, projectId, className, size = "sm", variant = "default",
}: Pick<ComponentProps<typeof Button>, "className" | "size" | "variant"> & (
  { kind: "create"; projectId?: never } | { kind: "report"; projectId: string }
)) {
  const [env, setEnv] = useState<Environment>();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const label = kind === "create" ? "复制新建提示词" : "复制报告提示词";
  const title = kind === "create" ? "用 AI 新建项目" : "让 AI 汇报项目进度";
  const next = env?.mode === "local" ? "粘贴给这台 Mac 上的 AI 助手" : "粘贴给已接入 LazyDR 的 AI 助手";
  const prompt = env ? makeProjectPrompt(env, { kind, projectId }) : "";

  useEffect(() => {
    let active = true;
    void loadEnvironment().then((config) => {
      if (active) setEnv(config);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 4500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    if (!prompt) {
      // Waiting on HTTP can lose clipboard permission from the original click.
      // Load the preview and let the next click copy synchronously.
      setError("");
      setOpen(true);
      try {
        setEnv(await loadEnvironment());
      } catch {
        setError("无法确认当前工作台地址，未生成提示词。");
      }
      return;
    }
    if (await copyProjectPrompt(navigator.clipboard, prompt) === "copied") {
      setError("");
      setCopied(true);
    } else {
      setCopied(false);
      setError("无法直接访问剪贴板，请手动选中复制。");
      setOpen(true);
    }
  }

  return (
    <>
      <Button type="button" size={size} variant={variant} className={className}
        onClick={() => void copy()} title={copied ? next : title} data-project-skill={kind}>
        {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
        {copied ? "已复制，贴给 AI" : label}
      </Button>
      <span role="status" className="sr-only">{copied ? `已复制。${next}。` : ""}</span>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{prompt ? `${next}。` : "先确认工作台环境后再复制。"}{kind === "create" ? "只建项目，不会发外链。" : "只查看当前状态。"}</DialogDescription>
            </DialogHeader>
            {error && <p role="alert" className="text-sm text-muted-foreground">{error}</p>}
            {prompt ? (
              <textarea value={prompt} readOnly aria-label="LazyDR 提示词" onFocus={(event) => event.currentTarget.select()}
                className="min-h-52 w-full resize-y rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed" />
            ) : !error ? <p className="text-sm text-muted-foreground">正在确认工作台地址…</p> : null}
            <DialogFooter>
              <Button type="button" onClick={() => void copy()} disabled={!prompt && !error}>
                {copied ? "已复制" : prompt ? label : "重试"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

export function CreateProjectActions({
  onManual, className, size = "sm",
}: { onManual: () => void; className?: string; size?: ComponentProps<typeof Button>["size"] }) {
  return (
    <div className={className ?? "flex flex-wrap items-center gap-1.5"}>
      <ProjectPromptButton kind="create" size={size} />
      <Button type="button" variant="ghost" size={size} onClick={onManual}>手动新建</Button>
    </div>
  );
}
