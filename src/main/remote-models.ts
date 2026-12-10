import type { RemoteModelCandidate } from "@shared/ipc";

export interface FetchRemoteModelsInput {
  baseUrl: string;
  apiKey?: string;
  api: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FetchRemoteModelsResult {
  ok: boolean;
  models: RemoteModelCandidate[];
  error?: string;
}

function inferReasoning(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    /(?:^|[-_/])o[134](?:$|[-_./])/.test(lower) ||
    /(?:^|[-_/])gpt-[5-9]/.test(lower) ||
    /claude-(?:3[.-]7|4|sonnet-4|opus-4|haiku-4)/.test(lower) ||
    /gemini-(?:2\.5|3|4)/.test(lower) ||
    /deepseek-(?:r1|reasoner)/.test(lower) ||
    /(?:^|[-_/])qwq(?:$|[-_])/.test(lower) ||
    /thinking|reasoner|reasoning/.test(lower)
  );
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("请输入合法的 HTTP/HTTPS 接口地址（Base URL）。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("接口地址仅支持 HTTP 或 HTTPS 协议。");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseOpenAiLikeModels(payload: unknown): RemoteModelCandidate[] {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(obj?.data)
      ? obj.data
      : Array.isArray(obj?.models)
        ? obj.models
        : [];
  const seen = new Set<string>();
  const out: RemoteModelCandidate[] = [];
  for (const entry of rawList) {
    if (typeof entry === "string") {
      const id = entry.trim();
      if (!id || seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      out.push({ id, name: id, reasoning: inferReasoning(id) });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const rawId = typeof item.id === "string" ? item.id.trim() : typeof item.name === "string" ? item.name.trim() : "";
    if (!rawId) continue;
    const key = rawId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName =
      typeof item.display_name === "string" && item.display_name.trim()
        ? item.display_name.trim()
        : typeof item.name === "string" && item.name.trim() && item.name.trim() !== rawId
          ? item.name.trim()
          : rawId;
    const ownedBy = typeof item.owned_by === "string" && item.owned_by.trim() ? item.owned_by.trim() : undefined;
    const ctxVal =
      typeof item.context_length === "number" && item.context_length > 0
        ? item.context_length
        : typeof item.context_window === "number" && item.context_window > 0
          ? item.context_window
          : typeof item.max_model_len === "number" && item.max_model_len > 0
            ? item.max_model_len
            : undefined;
    out.push({
      id: rawId,
      name: displayName,
      ownedBy,
      contextWindow: ctxVal,
      reasoning: inferReasoning(rawId),
    });
  }
  return out;
}

function parseGeminiModels(payload: unknown): RemoteModelCandidate[] {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const rawList = Array.isArray(obj?.models) ? obj.models : Array.isArray(obj?.data) ? obj.data : [];
  if (rawList.length === 0) return parseOpenAiLikeModels(payload);

  const seen = new Set<string>();
  const out: RemoteModelCandidate[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const methods = Array.isArray(item.supportedGenerationMethods)
      ? item.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
      : [];
    if (methods.length > 0 && !methods.includes("generateContent")) continue;

    const rawName = typeof item.name === "string" ? item.name.trim() : typeof item.id === "string" ? item.id.trim() : "";
    const id = rawName.replace(/^models\//i, "").trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());

    const displayName =
      typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : id;
    const ctxVal =
      typeof item.inputTokenLimit === "number" && item.inputTokenLimit > 0 ? item.inputTokenLimit : undefined;
    out.push({
      id,
      name: displayName,
      ownedBy: "google",
      contextWindow: ctxVal,
      reasoning: inferReasoning(id),
    });
  }
  return out;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; data?: unknown; errorText?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.trim().slice(0, 220);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        const errMsg =
          typeof parsed.error === "string"
            ? parsed.error
            : parsed.error?.message || parsed.message;
        if (errMsg) detail = errMsg;
      } catch {
        // Keep raw slice
      }
      return { ok: false, status: res.status, errorText: detail || `HTTP ${res.status}` };
    }
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: res.status, errorText: "接口返回的不是有效的 JSON 格式。" };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/abort/i.test(msg)) {
      return { ok: false, status: 0, errorText: `连接超时（>${Math.round(timeoutMs / 1000)}s），请检查接口地址或网络代理。` };
    }
    return { ok: false, status: 0, errorText: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRemoteModels(input: FetchRemoteModelsInput): Promise<FetchRemoteModelsResult> {
  let base: string;
  try {
    base = normalizeBaseUrl(input.baseUrl);
  } catch (err) {
    return { ok: false, models: [], error: err instanceof Error ? err.message : String(err) };
  }

  const apiKey = input.apiKey?.trim() ?? "";
  const api = (input.api || "openai-completions").trim().toLowerCase();
  const timeoutMs = input.timeoutMs ?? 12_000;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;

  const attempts: Array<{ url: string; headers: Record<string, string>; parser: (d: unknown) => RemoteModelCandidate[] }> = [];

  if (api === "anthropic-messages") {
    const hasV1 = /\/v1$/i.test(base);
    const urls = hasV1 ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
    for (const url of urls) {
      const anthropicHeaders: Record<string, string> = { "anthropic-version": "2023-06-01" };
      if (apiKey) anthropicHeaders["x-api-key"] = apiKey;
      attempts.push({ url, headers: anthropicHeaders, parser: parseOpenAiLikeModels });
      if (apiKey) {
        attempts.push({
          url,
          headers: { Authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01" },
          parser: parseOpenAiLikeModels,
        });
      }
    }
  } else if (api === "google-generative-ai") {
    const hasVersion = /\/v1(?:beta|alpha)?$/i.test(base);
    const urls = hasVersion ? [`${base}/models`] : [`${base}/v1beta/models`, `${base}/models`];
    for (const url of urls) {
      const headers: Record<string, string> = {};
      if (apiKey) headers["x-goog-api-key"] = apiKey;
      attempts.push({ url, headers, parser: parseGeminiModels });
      if (apiKey) {
        const sep = url.includes("?") ? "&" : "?";
        attempts.push({ url: `${url}${sep}key=${encodeURIComponent(apiKey)}`, headers: {}, parser: parseGeminiModels });
      }
    }
  } else {
    // OpenAI completions / responses / compatible relays
    const hasV1 = /\/v\d+(?:beta)?$/i.test(base);
    const urls = hasV1 ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
    const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    for (const url of urls) {
      attempts.push({ url, headers, parser: parseOpenAiLikeModels });
    }
  }

  let lastError = "未能获取到模型列表，该中转站可能未开放 /models 接口，请手动填写模型 ID。";
  for (const attempt of attempts) {
    const res = await fetchJsonWithTimeout(fetchImpl, attempt.url, attempt.headers, timeoutMs);
    if (res.ok && res.data !== undefined) {
      const models = attempt.parser(res.data).sort((a, b) => a.id.localeCompare(b.id));
      if (models.length > 0) {
        return { ok: true, models };
      }
      lastError = "接口返回了空的模型列表，请手动填写模型 ID。";
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      lastError = `鉴权失败（HTTP ${res.status}）：${res.errorText || "请检查 API Key 是否正确"}`;
      // Still allow alternative auth header attempt if queued
    } else if (res.status === 0) {
      lastError = res.errorText || lastError;
      break; // Network error / timeout won't succeed on alternate URLs of same host
    } else if (res.errorText) {
      lastError = `拉取失败（HTTP ${res.status}）：${res.errorText}`;
    }
  }

  return { ok: false, models: [], error: lastError };
}
