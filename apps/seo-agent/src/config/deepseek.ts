import "./env.js";
import { gatewayFetch } from "./gateway-fetch.js";
import { createOpenAI } from "@ai-sdk/openai";

/** 读取兼容 OpenAI 协议的 DeepSeek / 百炼配置（去掉末尾斜杠以防拼接双斜杠） */
function getDeepSeekBaseUrl() {
  return (process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
}

export const deepseekConfig = {
  get apiKey() {
    return process.env.DEEPSEEK_API_KEY;
  },
  get baseURL() {
    return getDeepSeekBaseUrl();
  },
};

export function createDeepSeekModel(model: string) {
  if (!deepseekConfig.apiKey) {
    throw new Error("DEEPSEEK_API_KEY is required to use DeepSeek models.");
  }

  const deepseek = createOpenAI({
    apiKey: deepseekConfig.apiKey,
    baseURL: deepseekConfig.baseURL,
    fetch: gatewayFetch,
  });

  return deepseek(model);
}

export async function createDeepSeekJsonCompletion({
  model,
  system,
  user,
}: {
  model: string;
  system: string;
  user: string;
}) {
  if (!deepseekConfig.apiKey) {
    throw new Error("DEEPSEEK_API_KEY is required to use DeepSeek models.");
  }

  const thinkingPatch =
    /baidubce\.com|api\.deepseek\.com|volces\.com|ark\./i.test(deepseekConfig.baseURL) ||
    /(?:volcengine|deepseek|doubao|ark)/i.test(model)
      ? { thinking: { type: "disabled" } }
      : { enable_thinking: false };

  const response = await gatewayFetch(`${deepseekConfig.baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${deepseekConfig.apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      temperature: 0.1,
      ...thinkingPatch,
    }),
  });

  if (!response.ok) {
    throw new Error(`DeepSeek API failed: ${response.status} ${await response.text()}`);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("DeepSeek API returned an empty response.");
  }

  return JSON.parse(content) as unknown;
}
