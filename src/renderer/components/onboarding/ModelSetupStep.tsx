import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AuthLoginPushEvent,
  ModelItem,
  ProviderAccountItem,
  RemoteModelCandidate,
} from "@shared/ipc";
import { formatTokens } from "@renderer/utils/format";
import { ProviderIcon } from "../ProviderIcons";
import { SelectDropdown } from "../ui/Controls";

export interface ModelSetupStepProps {
  models: ModelItem[];
  activeModel: { provider: string; id: string } | null;
  defaultContextWindow: number;
  onRefreshBootstrap: () => Promise<void>;
  onSelectDefaultModel: (provider: string, id: string) => Promise<void>;
  onBack: () => void;
  onNext: () => void;
  onSkip: () => void;
}

type LoginMethod = null | "oauth" | "api-key" | "custom";

const TEN_OFFICIAL_OAUTH_IDS = [
  "anthropic",
  "openai",
  "openai-codex",
  "google-ai-ultra",
  "github-copilot",
  "kimi-coding",
  "xai",
  "openrouter",
  "meta",
  "radius",
] as const;

const OAUTH_META: Record<string, { title: string; subtitle: string }> = {
  anthropic: { title: "Anthropic", subtitle: "Claude Pro / Max 订阅" },
  openai: { title: "OpenAI", subtitle: "OpenAI 官方账号" },
  "openai-codex": { title: "OpenAI Codex", subtitle: "ChatGPT Plus / Pro" },
  "google-ai-ultra": { title: "Google", subtitle: "Google AI Ultra 计划" },
  "github-copilot": { title: "GitHub Copilot", subtitle: "Copilot 订阅账号" },
  "kimi-coding": { title: "Kimi For Coding", subtitle: "Kimi 编程订阅" },
  xai: { title: "xAI", subtitle: "Grok / xAI 账号" },
  openrouter: { title: "OpenRouter", subtitle: "OpenRouter 聚合账号" },
  meta: { title: "Meta", subtitle: "Meta Llama 账号" },
  radius: { title: "Radius", subtitle: "Radius 托管账号" },
};

const POPULAR_API_KEY_IDS = [
  "deepseek",
  "google",
  "anthropic",
  "openai",
  "openrouter",
  "qwen-token-plan-cn",
  "qwen-token-plan",
  "minimax-cn",
  "minimax",
  "moonshotai-cn",
  "moonshotai",
  "zai-coding-cn",
  "zai",
  "xai",
  "groq",
  "mistral",
  "xiaomi-token-plan-cn",
];

const RELAY_PROTOCOLS = [
  { id: "openai-completions", label: "OpenAI 兼容" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic" },
  { id: "google-generative-ai", label: "Google Gemini" },
];

interface ActiveOAuthFlow {
  flowId: string;
  providerId: string;
  providerName: string;
  status: "running" | "succeeded" | "failed";
  authUrl?: string;
  authInstructions?: string;
  deviceCode?: { userCode: string; verificationUri: string };
  messages: string[];
  prompt?: {
    promptId: string;
    promptType: "text" | "secret" | "select" | "manual_code";
    message: string;
    placeholder?: string;
    options?: Array<{ id: string; label: string; description?: string }>;
  };
  error?: string;
}

export function ModelSetupStep({
  models,
  activeModel,
  defaultContextWindow,
  onRefreshBootstrap,
  onSelectDefaultModel,
  onBack,
  onNext,
  onSkip,
}: ModelSetupStepProps) {
  const [method, setMethod] = useState<LoginMethod>(null);
  const [accounts, setAccounts] = useState<ProviderAccountItem[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  // OAuth flow state
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [oauthFlow, setOauthFlow] = useState<ActiveOAuthFlow | null>(null);
  const [promptInput, setPromptInput] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);

  // API Key sub-menu state
  const [apiKeyProviderId, setApiKeyProviderId] = useState("deepseek");
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [savingApiKey, setSavingApiKey] = useState(false);
  const [unlockedProviderId, setUnlockedProviderId] = useState<string | null>(null);

  // Custom Relay sub-menu state
  const [relayProtocol, setRelayProtocol] = useState("openai-completions");
  const [relayId, setRelayId] = useState("");
  const [relayBaseUrl, setRelayBaseUrl] = useState("");
  const [relayApiKey, setRelayApiKey] = useState("");
  const [showRelayKey, setShowRelayKey] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<RemoteModelCandidate[]>([]);
  const [selectedFetchedIds, setSelectedFetchedIds] = useState<Set<string>>(new Set());
  const [modelSearch, setModelSearch] = useState("");
  const [manualModelsText, setManualModelsText] = useState("");
  const [savingRelay, setSavingRelay] = useState(false);

  const flash = (text: string, isError = false) => {
    setNotice({ text, isError });
  };

  const loadAccounts = async () => {
    setLoadingAccounts(true);
    try {
      const list = await window.piDesktop.listProviderAccounts();
      setAccounts(list);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoadingAccounts(false);
    }
  };

  useEffect(() => {
    void loadAccounts();
  }, []);

  useEffect(() => {
    const off = window.piDesktop.onHostEvent((hostEv) => {
      if (hostEv.type !== "auth_login_event") return;
      const ev: AuthLoginPushEvent = hostEv.event;
      setOauthFlow((prev) => {
        if (ev.kind === "started") {
          setPromptInput("");
          return {
            flowId: ev.flowId,
            providerId: ev.providerId,
            providerName: OAUTH_META[ev.providerId]?.title || ev.providerName,
            status: "running",
            messages: ["正在启动官方登录授权…"],
          };
        }
        if (!prev || prev.flowId !== ev.flowId) return prev;
        if (ev.kind === "auth_url") {
          return {
            ...prev,
            authUrl: ev.url,
            authInstructions: ev.instructions,
            messages: [...prev.messages, "已在浏览器打开授权页，请完成登录。"],
          };
        }
        if (ev.kind === "device_code") {
          return {
            ...prev,
            deviceCode: { userCode: ev.userCode, verificationUri: ev.verificationUri },
            messages: [...prev.messages, "请在浏览器中输入设备验证码。"],
          };
        }
        if (ev.kind === "info" || ev.kind === "progress") {
          return { ...prev, messages: [...prev.messages, ev.message] };
        }
        if (ev.kind === "prompt") {
          setPromptInput("");
          return {
            ...prev,
            prompt: {
              promptId: ev.promptId,
              promptType: ev.promptType,
              message: ev.message,
              placeholder: ev.placeholder,
              options: ev.options,
            },
          };
        }
        if (ev.kind === "prompt_dismissed") {
          if (prev.prompt?.promptId !== ev.promptId) return prev;
          return { ...prev, prompt: undefined };
        }
        if (ev.kind === "succeeded") {
          void loadAccounts();
          void onRefreshBootstrap();
          flash(`已完成 ${prev.providerName} 官方登录`);
          return { ...prev, status: "succeeded", prompt: undefined };
        }
        if (ev.kind === "failed") {
          return { ...prev, status: "failed", prompt: undefined, error: ev.error };
        }
        return prev;
      });
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const officialTenProviders = useMemo(() => {
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const ordered = TEN_OFFICIAL_OAUTH_IDS.map((id) => byId.get(id)).filter(
      (x): x is ProviderAccountItem => Boolean(x),
    );
    const seen = new Set(ordered.map((x) => x.id));
    const extras = accounts.filter((a) => a.supportsOAuth && !seen.has(a.id));
    return [...ordered, ...extras].slice(0, 10);
  }, [accounts]);

  const apiKeyProviders = useMemo(() => {
    const rank = new Map(POPULAR_API_KEY_IDS.map((id, i) => [id, i]));
    return accounts
      .filter((a) => a.supportsApiKey)
      .sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || a.name.localeCompare(b.name));
  }, [accounts]);

  useEffect(() => {
    if (apiKeyProviders.length > 0 && !apiKeyProviders.some((p) => p.id === apiKeyProviderId)) {
      setApiKeyProviderId(apiKeyProviders[0].id);
    }
  }, [apiKeyProviders, apiKeyProviderId]);

  const availableModels = useMemo(() => models.filter((m) => m.available), [models]);

  const selectedApiKeyProvider = useMemo(
    () => apiKeyProviders.find((p) => p.id === apiKeyProviderId),
    [apiKeyProviders, apiKeyProviderId],
  );

  const apiKeyProviderModels = useMemo(() => {
    const targetId = unlockedProviderId || (selectedApiKeyProvider?.configured ? apiKeyProviderId : null);
    if (!targetId) return [];
    return models.filter((m) => m.provider.toLowerCase() === targetId.toLowerCase());
  }, [models, unlockedProviderId, selectedApiKeyProvider, apiKeyProviderId]);

  const filteredFetchedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name?.toLowerCase().includes(q) ?? false),
    );
  }, [fetchedModels, modelSearch]);

  const handleStartOAuth = async (providerId: string) => {
    setNotice(null);
    setBusyProviderId(providerId);
    try {
      const res = await window.piDesktop.startProviderLogin(providerId, "oauth");
      if (!res.ok) flash(res.error || "无法启动官方登录。", true);
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleLogoutProvider = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      const res = await window.piDesktop.logoutProvider(providerId);
      if (res.ok) {
        if (res.providers) setAccounts(res.providers);
        await onRefreshBootstrap();
        flash("已退出该厂商登录。");
      } else {
        flash(res.error || "退出失败。", true);
      }
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleSaveApiKey = async () => {
    if (!apiKeyProviderId || !apiKeyValue.trim()) {
      flash("请先选择厂商并输入 API Key。", true);
      return;
    }
    setSavingApiKey(true);
    setNotice(null);
    try {
      const res = await window.piDesktop.saveProviderApiKey(apiKeyProviderId, apiKeyValue.trim());
      if (!res.ok) {
        flash(res.error || "保存 API Key 失败。", true);
        return;
      }
      if (res.providers) setAccounts(res.providers);
      setApiKeyValue("");
      setUnlockedProviderId(apiKeyProviderId);
      await onRefreshBootstrap();
      flash("API Key 已保存，下方已自动列出该厂商支持的模型。");
    } finally {
      setSavingApiKey(false);
    }
  };

  const handleFetchRelayModels = async () => {
    if (!relayBaseUrl.trim()) {
      flash("请先填写中转站接口地址（Base URL）。", true);
      return;
    }
    setFetchingModels(true);
    setNotice(null);
    try {
      const res = await window.piDesktop.fetchRemoteModels({
        baseUrl: relayBaseUrl.trim(),
        apiKey: relayApiKey.trim() || undefined,
        api: relayProtocol,
      });
      if (!res.ok) {
        flash(res.error || "未能自动拉取模型，可在下方手动填写模型 ID。", true);
        return;
      }
      setFetchedModels(res.models);
      setModelSearch("");
      // Auto-select top 5 models when list is large, or all when <= 8
      const initialPick = res.models.length <= 8 ? res.models.map((m) => m.id) : res.models.slice(0, 5).map((m) => m.id);
      setSelectedFetchedIds(new Set(initialPick));
      flash(`成功拉取 ${res.models.length} 个模型，请勾选需要启用的模型。`);
    } finally {
      setFetchingModels(false);
    }
  };

  const handleSaveCustomRelay = async () => {
    const manualIds = manualModelsText
      .split(/[\r\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedIds = [...new Set([...selectedFetchedIds, ...manualIds])];

    let id = relayId.trim();
    if (!id && relayBaseUrl.trim()) {
      try {
        const host = new URL(relayBaseUrl.trim()).hostname.replace(/^api\./i, "").split(".")[0] || "relay";
        id = host.replace(/[^a-z0-9_-]/gi, "-").slice(0, 24) || "custom-relay";
      } catch {
        id = "custom-relay";
      }
    }

    if (!relayBaseUrl.trim()) {
      flash("请填写接口地址（Base URL）。", true);
      return;
    }
    if (mergedIds.length === 0) {
      flash("请先拉取并勾选模型，或在下方手动填写至少一个模型 ID。", true);
      return;
    }

    setSavingRelay(true);
    setNotice(null);
    try {
      const metaById = new Map(fetchedModels.map((m) => [m.id, m]));
      const res = await window.piDesktop.upsertCustomProvider({
        id,
        name: id,
        api: relayProtocol,
        baseUrl: relayBaseUrl.trim(),
        apiKey: relayApiKey.trim(),
        models: mergedIds.map((mid) => {
          const meta = metaById.get(mid);
          return {
            id: mid,
            name: meta?.name || mid,
            contextWindow: meta?.contextWindow || defaultContextWindow || 524288,
            reasoning: meta?.reasoning ?? true,
          };
        }),
      });
      if (!res.ok) {
        flash(res.error || "保存自定义中转站失败。", true);
        return;
      }
      await onRefreshBootstrap();
      // Select the first added model as active default if none active yet
      if (!activeModel && mergedIds[0]) {
        try {
          await onSelectDefaultModel(id, mergedIds[0]);
        } catch {
          // Non-fatal
        }
      }
      flash(`已保存中转站「${id}」（共 ${mergedIds.length} 个模型）。`);
    } finally {
      setSavingRelay(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-[780px] flex-col justify-between px-6 pb-8 pt-2">
      {/* Main scrollable content */}
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {/* Notice banner */}
        {notice && (
          <div
            className={`mb-4 flex items-center justify-between gap-3 rounded-[11px] border px-3.5 py-2.5 text-[12.5px] ${
              notice.isError
                ? "border-[var(--status-err)]/25 bg-[var(--status-err-soft)] text-[var(--status-err)]"
                : "border-[var(--status-ok)]/25 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* LEVEL 1: THREE CLEAN LOGIN MODE CARDS */}
        {method === null && (
          <div className="flex flex-col items-center pt-5">
            <h1 className="m-0 text-[26px] font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
              连接你的 AI 模型
            </h1>
            <p className="m-0 mt-2 text-[13.5px] text-[var(--text-secondary)]">
              选择一种登录方式，随时可在「设置」中添加或切换更多服务商。
            </p>

            {availableModels.length > 0 && (
              <div className="mt-4 inline-flex items-center gap-2 rounded-full border border-[var(--status-ok)]/25 bg-[var(--status-ok-soft)] px-3.5 py-1 text-[12px] font-medium text-[var(--status-ok)]">
                <CheckCircle2 className="h-3.5 w-3.5" />
                当前已就绪 {availableModels.length} 个可用模型
                {activeModel ? `（默认：${activeModel.id}）` : ""}
              </div>
            )}

            <div className="mt-8 grid w-full grid-cols-1 gap-4 sm:grid-cols-3">
              {/* Button 1: Official OAuth */}
              <button
                type="button"
                data-testid="onboarding-login-official"
                onClick={() => {
                  setNotice(null);
                  setMethod("oauth");
                }}
                className="group flex flex-col items-start rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 p-5 text-left shadow-[0_6px_24px_rgba(15,23,42,0.04)] backdrop-blur-md transition-all hover:-translate-y-0.5 hover:border-[var(--accent)]/50 hover:shadow-[0_12px_28px_rgba(37,99,235,0.1)]"
              >
                <div className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-[var(--accent-soft)] text-[var(--accent)] transition-transform group-hover:scale-105">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div className="mt-4 text-[15.5px] font-semibold text-[var(--text-primary)]">
                  官方登录
                </div>
                <p className="m-0 mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  支持 Anthropic、OpenAI、Google、Copilot 等 10 个官方订阅授权
                </p>
                <span className="mt-4 inline-flex items-center text-[12px] font-medium text-[var(--accent)]">
                  选择厂商 →
                </span>
              </button>

              {/* Button 2: API Key */}
              <button
                type="button"
                data-testid="onboarding-login-apikey"
                onClick={() => {
                  setNotice(null);
                  setMethod("api-key");
                }}
                className="group flex flex-col items-start rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 p-5 text-left shadow-[0_6px_24px_rgba(15,23,42,0.04)] backdrop-blur-md transition-all hover:-translate-y-0.5 hover:border-[var(--accent)]/50 hover:shadow-[0_12px_28px_rgba(37,99,235,0.1)]"
              >
                <div className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 transition-transform group-hover:scale-105">
                  <KeyRound className="h-5 w-5" />
                </div>
                <div className="mt-4 text-[15.5px] font-semibold text-[var(--text-primary)]">
                  API Key
                </div>
                <p className="m-0 mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  选择内置厂商并填入密钥，自动解锁并列出全部支持模型
                </p>
                <span className="mt-4 inline-flex items-center text-[12px] font-medium text-[var(--accent)]">
                  填入密钥 →
                </span>
              </button>

              {/* Button 3: Custom Relay */}
              <button
                type="button"
                data-testid="onboarding-login-custom"
                onClick={() => {
                  setNotice(null);
                  setMethod("custom");
                }}
                className="group flex flex-col items-start rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 p-5 text-left shadow-[0_6px_24px_rgba(15,23,42,0.04)] backdrop-blur-md transition-all hover:-translate-y-0.5 hover:border-[var(--accent)]/50 hover:shadow-[0_12px_28px_rgba(37,99,235,0.1)]"
              >
                <div className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-violet-500/10 text-violet-600 dark:text-violet-400 transition-transform group-hover:scale-105">
                  <Server className="h-5 w-5" />
                </div>
                <div className="mt-4 text-[15.5px] font-semibold text-[var(--text-primary)]">
                  自定义中转站
                </div>
                <p className="m-0 mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  接入 OpenAI / Claude / Gemini 兼容代理，支持一键拉取或手填模型
                </p>
                <span className="mt-4 inline-flex items-center text-[12px] font-medium text-[var(--accent)]">
                  配置代理 →
                </span>
              </button>
            </div>
          </div>
        )}

        {/* LEVEL 2A: 10 OFFICIAL OAUTH PROVIDERS */}
        {method === "oauth" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => {
                  setMethod(null);
                  setNotice(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                返回登录方式
              </button>
              <span className="text-[12px] text-[var(--text-muted)]">
                支持 {officialTenProviders.length} 个官方厂商授权
              </span>
            </div>

            <div>
              <h2 className="m-0 text-[19px] font-semibold text-[var(--text-primary)]">官方账号登录</h2>
              <p className="m-0 mt-1 text-[12.5px] text-[var(--text-secondary)]">
                点击对应厂商将在浏览器打开官方授权页，登录完成后自动生效。
              </p>
            </div>

            {loadingAccounts ? (
              <div className="flex items-center justify-center py-12 text-[13px] text-[var(--text-muted)]">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                正在加载厂商列表…
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {officialTenProviders.map((acc) => {
                  const meta = OAUTH_META[acc.id];
                  const loggedIn = acc.configured && acc.authType === "oauth";
                  const busy = busyProviderId === acc.id;
                  return (
                    <div
                      key={acc.id}
                      className="flex items-center justify-between gap-3 rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3.5 py-3 shadow-[0_2px_10px_rgba(15,23,42,0.03)]"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--bg-subtle)]">
                          <ProviderIcon providerId={acc.id} size={20} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                              {meta?.title || acc.name}
                            </span>
                            {loggedIn && (
                              <span className="shrink-0 rounded-full bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]">
                                已登录
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                            {meta?.subtitle || `${acc.modelCount} 个模型`}
                          </div>
                        </div>
                      </div>
                      {loggedIn ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleLogoutProvider(acc.id)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-[var(--border-default)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          <LogOut className="h-3 w-3" />
                          退出
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleStartOAuth(acc.id)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[8px] bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                          登录
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* LEVEL 2B: OFFICIAL API KEY + AUTO-LIST SUPPORTED MODELS */}
        {method === "api-key" && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => {
                setMethod(null);
                setNotice(null);
              }}
              className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回登录方式
            </button>

            <div>
              <h2 className="m-0 text-[19px] font-semibold text-[var(--text-primary)]">API Key 登录</h2>
              <p className="m-0 mt-1 text-[12.5px] text-[var(--text-secondary)]">
                选择支持的官方服务商并填入 API Key，保存后自动展示该厂商支持的模型列表。
              </p>
            </div>

            <div className="rounded-[15px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-4 space-y-4 shadow-[0_2px_12px_rgba(15,23,42,0.03)]">
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <span className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
                    选择服务商
                  </span>
                  <SelectDropdown
                    value={apiKeyProviderId}
                    options={apiKeyProviders.map((p) => ({
                      value: p.id,
                      label: `${p.name}${p.configured ? " · 已配置" : ""}（${p.modelCount} 模型）`,
                    }))}
                    onChange={(val) => {
                      setApiKeyProviderId(val);
                      setUnlockedProviderId(null);
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
                    API Key
                  </span>
                  <div className="relative">
                    <input
                      type={showApiKey ? "text" : "password"}
                      value={apiKeyValue}
                      onChange={(e) => setApiKeyValue(e.target.value)}
                      placeholder="sk-..."
                      className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-3 pr-9 font-mono-code text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[12px] text-[var(--text-muted)]">
                  密钥仅加密保存在本地数据目录中
                </span>
                <button
                  type="button"
                  disabled={savingApiKey || !apiKeyValue.trim()}
                  onClick={() => void handleSaveApiKey()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {savingApiKey ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  保存并查看支持模型
                </button>
              </div>
            </div>

            {/* Auto-displayed supported models list */}
            {apiKeyProviderModels.length > 0 && (
              <div className="rounded-[15px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                    <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      该厂商支持的模型（{apiKeyProviderModels.length}）
                    </span>
                  </div>
                  <span className="text-[11.5px] text-[var(--text-muted)]">点击可设为默认模型</span>
                </div>
                <div className="max-h-[190px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[10px] border border-[var(--border-subtle)]">
                  {apiKeyProviderModels.map((m) => {
                    const isActive = activeModel?.provider === m.provider && activeModel?.id === m.id;
                    return (
                      <div
                        key={`${m.provider}/${m.id}`}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px] hover:bg-[var(--bg-hover)]/60"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="truncate font-mono-code text-[var(--text-primary)]">{m.id}</span>
                          {m.reasoning && (
                            <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)]">
                              推理
                            </span>
                          )}
                          <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-faint)]">
                            {formatTokens(m.contextWindow)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void onSelectDefaultModel(m.provider, m.id)}
                          className={`shrink-0 rounded-[7px] px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                            isActive
                              ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                              : "border border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {isActive ? "当前默认" : "设为默认"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* LEVEL 2C: CUSTOM RELAY + FETCH MODELS / MANUAL ENTRY */}
        {method === "custom" && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => {
                setMethod(null);
                setNotice(null);
              }}
              className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回登录方式
            </button>

            <div>
              <h2 className="m-0 text-[19px] font-semibold text-[var(--text-primary)]">自定义中转站</h2>
              <p className="m-0 mt-1 text-[12.5px] text-[var(--text-secondary)]">
                填写中转站地址与密钥，点击「拉取模型列表」自动发现模型，也可直接手动填写模型 ID。
              </p>
            </div>

            <div className="rounded-[15px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-4 space-y-3.5 shadow-[0_2px_12px_rgba(15,23,42,0.03)]">
              {/* Protocol selector */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">接口协议</span>
                <div className="inline-flex flex-wrap rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                  {RELAY_PROTOCOLS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setRelayProtocol(p.id)}
                      className={`rounded-[7px] px-2.5 py-1 text-[12px] transition-all ${
                        relayProtocol === p.id
                          ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-2">
                  <span className="block text-[12px] text-[var(--text-secondary)]">接口地址（Base URL）</span>
                  <input
                    type="text"
                    value={relayBaseUrl}
                    onChange={(e) => setRelayBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono-code text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <span className="block text-[12px] text-[var(--text-secondary)]">服务商标识（可选）</span>
                  <input
                    type="text"
                    value={relayId}
                    onChange={(e) => setRelayId(e.target.value)}
                    placeholder="如 my-relay"
                    className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono-code text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
                <div className="flex-1 space-y-1">
                  <span className="block text-[12px] text-[var(--text-secondary)]">API Key</span>
                  <div className="relative">
                    <input
                      type={showRelayKey ? "text" : "password"}
                      value={relayApiKey}
                      onChange={(e) => setRelayApiKey(e.target.value)}
                      placeholder="sk-..."
                      className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-3 pr-9 font-mono-code text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRelayKey((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {showRelayKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="onboarding-fetch-models"
                  disabled={fetchingModels || !relayBaseUrl.trim()}
                  onClick={() => void handleFetchRelayModels()}
                  className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[9px] border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-3.5 text-[12.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {fetchingModels ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  拉取模型列表
                </button>
              </div>

              {/* Fetched remote models picker */}
              {fetchedModels.length > 0 && (
                <div className="space-y-2 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="relative flex-1 min-w-[160px]">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]" />
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder={`搜索已拉取的 ${fetchedModels.length} 个模型…`}
                        className="h-8 w-full rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-2.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>
                    <div className="flex items-center gap-2 text-[11.5px]">
                      <span className="tabular-nums text-[var(--text-muted)]">已选 {selectedFetchedIds.size}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const next = new Set(selectedFetchedIds);
                          for (const m of filteredFetchedModels) next.add(m.id);
                          setSelectedFetchedIds(next);
                        }}
                        className="text-[var(--accent)] hover:underline"
                      >
                        全选当前
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedFetchedIds(new Set())}
                        className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="max-h-[140px] grid grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
                    {filteredFetchedModels.map((m) => {
                      const checked = selectedFetchedIds.has(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            const next = new Set(selectedFetchedIds);
                            if (checked) next.delete(m.id);
                            else next.add(m.id);
                            setSelectedFetchedIds(next);
                          }}
                          className={`flex items-center gap-2 rounded-[8px] border px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                            checked
                              ? "border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--text-primary)]"
                              : "border-transparent bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)]"
                          }`}
                        >
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              checked
                                ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                                : "border-[var(--border-strong)]"
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </span>
                          <span className="truncate font-mono-code">{m.id}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Manual model IDs fallback / supplement */}
              <div className="space-y-1">
                <span className="block text-[12px] text-[var(--text-secondary)]">
                  手动填写模型 ID（每行或逗号分隔，可与拉取结果合并）
                </span>
                <textarea
                  rows={2}
                  value={manualModelsText}
                  onChange={(e) => setManualModelsText(e.target.value)}
                  placeholder="gpt-5.2, claude-sonnet-4-5"
                  className="w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingRelay}
                  onClick={() => void handleSaveCustomRelay()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {savingRelay ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
                  保存中转站配置
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Step Navigation */}
      <div className="mt-4 flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/70 pt-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)]/80 px-3.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          上一步
        </button>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onSkip}
            className="h-9 rounded-[9px] px-3 text-[13px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            稍后配置
          </button>
          <button
            type="button"
            data-testid="onboarding-step2-next"
            onClick={onNext}
            className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            下一步
          </button>
        </div>
      </div>

      {/* Interactive OAuth Login Modal */}
      {oauthFlow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]">
          <div className="w-full max-w-[440px] rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <ProviderIcon providerId={oauthFlow.providerId} size={22} />
                <span className="text-[15px] font-semibold text-[var(--text-primary)]">
                  登录 {oauthFlow.providerName}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (oauthFlow.status === "running") void window.piDesktop.cancelProviderLogin(oauthFlow.flowId);
                  setOauthFlow(null);
                }}
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {oauthFlow.deviceCode && (
              <div className="rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-center space-y-2">
                <div className="text-[12px] text-[var(--text-muted)]">浏览器设备验证码</div>
                <div className="flex items-center justify-center gap-2">
                  <span className="font-mono-code text-[20px] font-bold tracking-[0.14em] text-[var(--text-primary)]">
                    {oauthFlow.deviceCode.userCode}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(oauthFlow.deviceCode!.userCode);
                      setCopiedCode(true);
                      setTimeout(() => setCopiedCode(false), 1800);
                    }}
                    className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-secondary)]"
                  >
                    {copiedCode ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            )}

            {oauthFlow.authUrl && (
              <button
                type="button"
                onClick={() => void window.piDesktop.openExternalUrl(oauthFlow.authUrl!)}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-[9px] border border-[var(--accent)]/40 bg-[var(--accent-soft)] py-2 text-[12.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                重新在浏览器打开授权页面
              </button>
            )}

            <div className="max-h-[120px] space-y-1 overflow-y-auto rounded-[10px] bg-[var(--bg-subtle)]/70 p-3 text-[12px] text-[var(--text-secondary)]">
              {oauthFlow.messages.map((m, i) => (
                <div key={i}>{m}</div>
              ))}
              {oauthFlow.error && <div className="text-[var(--status-err)]">{oauthFlow.error}</div>}
            </div>

            {oauthFlow.prompt && (
              <div className="space-y-2">
                <div className="text-[12.5px] font-medium text-[var(--text-primary)]">{oauthFlow.prompt.message}</div>
                <div className="flex gap-2">
                  <input
                    type={oauthFlow.prompt.promptType === "secret" ? "password" : "text"}
                    value={promptInput}
                    onChange={(e) => setPromptInput(e.target.value)}
                    placeholder={oauthFlow.prompt.placeholder || "请输入授权码或回调地址"}
                    className="h-9 flex-1 rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!oauthFlow.prompt) return;
                      void window.piDesktop.submitProviderLoginPrompt(
                        oauthFlow.flowId,
                        oauthFlow.prompt.promptId,
                        promptInput,
                      );
                    }}
                    className="rounded-[9px] bg-[var(--accent)] px-3.5 text-[12.5px] font-medium text-[var(--accent-ink)]"
                  >
                    提交
                  </button>
                </div>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  if (oauthFlow.status === "running") void window.piDesktop.cancelProviderLogin(oauthFlow.flowId);
                  setOauthFlow(null);
                }}
                className="rounded-[9px] bg-[var(--accent)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)]"
              >
                {oauthFlow.status === "succeeded" ? "完成" : "关闭"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
