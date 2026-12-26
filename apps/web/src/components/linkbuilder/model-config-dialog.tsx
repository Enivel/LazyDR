"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Bot, Check, LoaderCircle, PlugZap, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, isCloudSaasMode, send } from "./api";
import { ErrorNotice } from "./common";

export type ModelConfigPublic = {
  source?: "tenant_byok" | "platform";
  provider: "openai" | "dsh";
  baseUrl: string;
  model: string;
  unrestricted: boolean;
  apiKeySet: boolean;
  apiKeyMasked: string;
  endpoint: string;
  promptPreview: string;
};

export type ModelTestResult = {
  ok: boolean;
  ms: number;
  model?: string;
  endpoint?: string;
  unrestricted?: boolean;
  error?: string;
  sample?: unknown;
};

const PRESET_MODELS = [
  "deepseek-chat",
  "deepseek-reasoner",
  "gpt-4o-mini",
  "gpt-4.1-mini",
  "qwen-plus",
  "qwen-max",
  "qwen3-max",
  "claude-sonnet-4-5",
  "gemini-2.5-flash",
];

export function ModelConfigDialog({ onClose, onSaved }: { onClose: () => void; onSaved?: () => void }) {
  const cloud = isCloudSaasMode();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsHint, setModelsHint] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [test, setTest] = useState<ModelTestResult | null>(null);
  const [config, setConfig] = useState<ModelConfigPublic | null>(null);

  const [provider, setProvider] = useState<"openai" | "dsh">("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const data = await api<ModelConfigPublic>("model-config");
        if (!alive) return;
        setConfig(data);
        setProvider(data.provider);
        setBaseUrl(data.baseUrl);
        setModel(data.model);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "读取配置失败");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  const dirty = useMemo(
    () => Boolean(config) && (provider !== config!.provider || baseUrl.trim() !== config!.baseUrl || model.trim() !== config!.model || apiKey.trim() !== ""),
    [config, provider, baseUrl, model, apiKey],
  );

  async function persist(patch: Record<string, unknown>) {
    setSaving(true); setError(null); setSaved(null);
    try {
      const next = await send<ModelConfigPublic>("model-config", patch, "PUT");
      setConfig(next);
      if (patch.unrestricted === undefined) {
        setProvider(next.provider);
        setBaseUrl(next.baseUrl);
        setModel(next.model);
        setApiKey("");
      }
      if (patch.unrestricted !== undefined) {
        if (next.unrestricted !== patch.unrestricted) setError("服务端未应用此变更，请核对当前模式。");
        else setSaved(next.unrestricted ? "无限制模式已开启" : "无限制模式已关闭");
      } else if (cloud && patch.apiKey && next.source !== "tenant_byok") {
        setError("自定义密钥未生效，请检查配置。");
      } else {
        setSaved(`已保存 · 当前模型 ${next.model}`);
      }
      onSaved?.();
      return next;
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function toggleUnrestricted(next: boolean) {
    // 行为开关点击即生效，不跟表单草稿混在一起：这是「点了就注入」的那一下
    await persist({ unrestricted: next });
  }

  async function fetchModels() {
    setLoadingModels(true);
    setModelsHint(null);
    try {
      const res = await send<{ ok: boolean; models?: string[]; error?: string }>("model-config/models", {
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      if (res.ok && res.models?.length) {
        setAvailableModels(res.models);
        setModelsHint({ ok: true, text: `已拉取 ${res.models.length} 个可用模型` });
      } else {
        setAvailableModels([]);
        setModelsHint({ ok: false, text: res.error || "该接口未返回模型列表，可从常用预设选择或手动填写。" });
      }
    } catch (e) {
      setModelsHint({ ok: false, text: e instanceof Error ? e.message : "拉取模型列表失败，可从常用预设选择或手动填写。" });
    } finally {
      setLoadingModels(false);
    }
  }

  async function runTest() {
    setTesting(true); setTest(null); setError(null);
    try {
      setTest(
        await send<ModelTestResult>("model-config/test", {
          ...(!cloud ? { provider } : {}),
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "测试失败");
    } finally {
      setTesting(false);
    }
  }

  const selectableModels = useMemo(() => {
    const base = availableModels.length ? availableModels : PRESET_MODELS;
    const trimmed = model.trim();
    return trimmed && !base.includes(trimmed) ? [trimmed, ...base] : base;
  }, [availableModels, model]);

  const unrestricted = config?.unrestricted ?? false;
  const platform = config?.source === "platform";
  const endpointChanged = baseUrl.trim().replace(/\/+$/, "") !== config?.baseUrl.replace(/\/+$/, "");
  const needsKey = provider === "openai" && !apiKey.trim() && endpointChanged;
  const needsPersonalKey = cloud && platform && dirty && !apiKey.trim();
  const pending = loading || saving || testing || loadingModels;
  const clearFeedback = () => {
    setTest(null);
    setError(null);
    setSaved(null);
  };
  const clearEndpointFeedback = () => {
    clearFeedback();
    setAvailableModels([]);
    setModelsHint(null);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bot className="size-4" />
            模型 API 配置
            {unrestricted && (
              <Badge variant="destructive" className="gap-1">
                <ShieldAlert className="size-3" />
                无限制
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription>
            {cloud ? "此处配置影响账号下的所有项目。测试连通性不会保存设置。" : "保存后对所有项目生效，无需重启服务。"}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" /> 正在读取配置…
          </div>
        ) : (
          <div className="space-y-5">
            <ErrorNotice message={error} />

            {cloud ? (
              <div className="rounded-lg border bg-muted/30 p-3 text-xs leading-relaxed">
                <p className="font-medium">{!config ? "配置状态未知" : platform ? "平台托管模型" : "自定义模型服务"}</p>
                <p className="mt-1 text-muted-foreground">
                  云端使用 OpenAI 兼容接口。自定义服务会收到任务所需的项目资料和页面信息，请选择可信的服务商。
                  {platform && " 修改默认模型或接口时，需要提供自己的 API Key。"}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <Label>接入方式</Label>
                <Select value={provider} disabled={pending} onValueChange={(value) => { clearEndpointFeedback(); setProvider(value as "openai" | "dsh"); }}>
                  <SelectTrigger>
                    <SelectValue>{provider === "dsh" ? "dsh 模型桥 /seo/plan" : "OpenAI 兼容接口（直连，推荐）"}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="openai">OpenAI 兼容接口（直连，推荐）</SelectItem>
                    <SelectItem value="dsh">dsh 模型桥 /seo/plan</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {provider === "dsh"
                    ? "走本机 dsh 插件桥，用 dsh 当前 profile 配置的模型；需要 SEO_DSH_BRIDGE_TOKEN。"
                    : "任何兼容 /chat/completions 的端点：官方、代理、本机无限制桥（http://127.0.0.1:4120/v1）。"}
                </p>
              </div>
            )}

            {provider === "openai" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="model-base-url">接口地址</Label>
                  <Input
                    id="model-base-url"
                    value={baseUrl}
                    disabled={pending}
                    onChange={(e) => { clearEndpointFeedback(); setBaseUrl(e.target.value); }}
                    placeholder={cloud ? "https://api.example.com/v1" : "http://127.0.0.1:3425/v1"}
                    spellCheck={false}
                  />
                  <p className="text-xs text-muted-foreground">不带末尾斜杠，程序会自己拼 /chat/completions。更换服务地址时，请同时填写新服务的 API Key。</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="model-api-key">API Key</Label>
                  <Input
                    id="model-api-key"
                    type="password"
                    value={apiKey}
                    disabled={pending}
                    onChange={(e) => { clearEndpointFeedback(); setApiKey(e.target.value); }}
                    placeholder={
                      platform || !config?.apiKeySet || endpointChanged
                        ? "填入该服务的 API Key"
                        : config.apiKeyMasked && config.apiKeyMasked !== "已设置"
                          ? `已设置（${config.apiKeyMasked}），留空表示不修改`
                          : "已设置，留空表示不修改"
                    }
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
              </>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="model-name">模型名称</Label>
                {provider === "openai" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs"
                    disabled={pending || !config || needsKey}
                    onClick={() => void fetchModels()}
                  >
                    {loadingModels ? <LoaderCircle data-icon="inline-start" className="size-3.5 animate-spin" /> : <RefreshCw data-icon="inline-start" className="size-3.5" />}
                    拉取模型列表
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Select value={model.trim() || undefined} disabled={pending} onValueChange={(v) => { if (v) { clearFeedback(); setModel(v); } }}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={availableModels.length ? "从拉取列表选择模型" : "从常用模型快速选择"} />
                  </SelectTrigger>
                  <SelectContent className="max-h-64">
                    {selectableModels.map((m) => (
                      <SelectItem key={m} value={m}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  id="model-name"
                  value={model}
                  disabled={pending}
                  onChange={(e) => { clearFeedback(); setModel(e.target.value); }}
                  placeholder="或手动输入自定义模型 ID"
                  spellCheck={false}
                />
              </div>
              {needsKey && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-200"
                >
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>请先填写新服务的 API Key，再测试或保存。</span>
                </div>
              )}
              {modelsHint && (
                <div
                  role={modelsHint.ok ? "status" : "alert"}
                  className={
                    modelsHint.ok
                      ? "flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-400"
                      : "flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive"
                  }
                >
                  {modelsHint.ok ? (
                    <Check className="mt-0.5 size-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  )}
                  <span className="break-all">{modelsHint.text}</span>
                </div>
              )}
              <p className="text-xs text-muted-foreground">当前生效的接口 · {config?.endpoint || "—"}</p>
            </div>

            {!cloud && (
              <div className="rounded-lg border p-3">
                <label className="flex cursor-pointer items-start gap-3">
                  <Checkbox
                    checked={unrestricted}
                    disabled={pending || !config}
                    onCheckedChange={(checked) => void toggleUnrestricted(Boolean(checked))}
                    className="mt-0.5"
                  />
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      {unrestricted ? <ShieldAlert className="size-4 text-destructive" /> : <ShieldCheck className="size-4 text-muted-foreground" />}
                      无限制模式（验证码优先自解）
                    </div>
                    <p className="text-xs text-muted-foreground">
                      勾选后立即生效：每次模型调用都会在系统提示词最前面注入一段「先自己过验证码，全部手法失败才 request_human」的指令。
                      遇到验证码页时还会把当前视口截图一起送给模型（需要模型支持图片输入），所以「读图填码」是真读图，不是猜。
                      关闭后恢复默认的「遇到验证码就交给人」。
                    </p>
                  </div>
                </label>

                {unrestricted && config?.promptPreview && (
                  <details className="mt-3">
                    <summary className="cursor-pointer text-xs text-muted-foreground">查看注入的提示词（{config.promptPreview.length} 字）</summary>
                    <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-[11px] leading-relaxed text-muted-foreground">
                      {config.promptPreview}
                    </pre>
                  </details>
                )}
              </div>
            )}

            {test && (
              <div className={`rounded-lg border p-3 text-xs ${test.ok ? "border-emerald-500/40 bg-emerald-500/5" : "border-destructive/40 bg-destructive/5"}`}>
                {test.ok ? (
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-400">
                      <Check className="size-3.5" /> 连通正常 · {test.ms} ms · {test.model}
                    </div>
                    <div className="break-all text-muted-foreground">
                      端点 {test.endpoint}{test.unrestricted ? " · 已注入无限制提示词" : ""}
                    </div>
                    <div className="break-all text-muted-foreground">返回 {JSON.stringify(test.sample ?? null).slice(0, 200)}</div>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="font-medium text-destructive">连通失败 · {test.ms} ms</div>
                    <div className="break-all text-muted-foreground">{test.error}</div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
            {saved ? (
              <>
                <Check className="size-3.5 shrink-0" />
                <span>{saved}</span>
              </>
            ) : (
              " "
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={pending || !config || needsKey || (provider === "openai" && !model.trim())}
              onClick={() => void runTest()}
            >
              {testing ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <PlugZap data-icon="inline-start" />}
              {testing ? "测试中…" : "测试连通"}
            </Button>
            <Button
              size="sm"
              disabled={pending || !dirty || needsKey || needsPersonalKey}
              onClick={() => void persist({ provider, baseUrl: baseUrl.trim(), model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) })}
            >
              {saving && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
              保存
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
