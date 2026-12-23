import { CodexSubscriptionPanel } from "./CodexSubscriptionPanel";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type {
  AuthLoginPushEvent,
  CustomRelayProviderDto,
  ProviderAccountItem,
} from "@shared/ipc";
import { ProviderIcon } from "./ProviderIcons";
import { NumberField, SelectDropdown } from "./ui/Controls";

export interface AccountsProvidersTabProps {
  modelsJson: string;
  onModelsJsonChange: (raw: string) => void;
  onSaveModelsJson: () => Promise<void>;
  saving: boolean;
  defaultContextWindow: number;
  onRefreshAll: () => Promise<void>;
  onFlash: (msg: string, isError?: boolean) => void;
}

const CORE_OAUTH_IDS = [
  "anthropic",
  "openai",
  "openai-codex",
  "google-ai-ultra",
  "github-copilot",
] as const;

const EXTRA_OAUTH_ORDER = [
  "kimi-coding",
  "xai",
  "openrouter",
  "meta",
  "radius",
] as const;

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

const OAUTH_META: Record<string, { title: string; subtitle: string }> = {
  anthropic: { title: "Anthropic", subtitle: "Claude Pro / Max 订阅账号" },
  openai: { title: "OpenAI", subtitle: "使用 ChatGPT 登录 · 官方订阅" },
  "openai-codex": { title: "OpenAI Codex", subtitle: "ChatGPT Plus / Pro 订阅" },
  "google-ai-ultra": { title: "Google", subtitle: "Google AI Ultra 订阅计划" },
  "github-copilot": { title: "GitHub Copilot", subtitle: "GitHub Copilot 订阅账号" },
  "kimi-coding": { title: "Kimi For Coding", subtitle: "月之暗面 Kimi 编程订阅" },
  xai: { title: "xAI", subtitle: "Grok / xAI 账号授权" },
  openrouter: { title: "OpenRouter", subtitle: "OpenRouter 聚合平台授权" },
  meta: { title: "Meta", subtitle: "Meta Llama 账号授权" },
  radius: { title: "Radius", subtitle: "Radius 托管服务授权" },
};

const RELAY_API_PROTOCOLS = [
  { id: "openai-completions", label: "OpenAI 兼容（标准对话）" },
  { id: "openai-responses", label: "OpenAI Responses（新版）" },
  { id: "anthropic-messages", label: "Anthropic (Claude)" },
  { id: "google-generative-ai", label: "Google Gemini" },
];

interface ActiveOAuthFlowState {
  flowId: string;
  providerId: string;
  providerName: string;
  status: "running" | "succeeded" | "failed";
  authUrl?: string;
  authInstructions?: string;
  deviceCode?: { userCode: string; verificationUri: string };
  messages: string[];
  links: Array<{ url: string; label?: string }>;
  prompt?: {
    promptId: string;
    promptType: "text" | "secret" | "select" | "manual_code";
    message: string;
    placeholder?: string;
    options?: Array<{ id: string; label: string; description?: string }>;
  };
  resultMessage?: string;
  error?: string;
}

function sourceLabel(item: ProviderAccountItem): string {
  if (!item.configured) return "未配置";
  if (item.authType === "oauth") return "已登录";
  if (item.authSource === "environment") return `环境变量${item.statusLabel ? ` (${item.statusLabel})` : ""}`;
  if (item.authSource === "models_json_key" || item.authSource === "models_json_command") return "models.json";
  return "API Key 已保存";
}

export function AccountsProvidersTab({
  modelsJson,
  onModelsJsonChange,
  onSaveModelsJson,
  saving,
  defaultContextWindow,
  onRefreshAll,
  onFlash,
}: AccountsProvidersTabProps) {
  const [subView, setSubView] = useState<"oauth" | "api-key">("oauth");
  const [showMoreOAuth, setShowMoreOAuth] = useState(false);
  const [accounts, setAccounts] = useState<ProviderAccountItem[]>([]);
  const [customRelays, setCustomRelays] = useState<CustomRelayProviderDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);

  // Interactive OAuth login modal state
  const [oauthFlow, setOauthFlow] = useState<ActiveOAuthFlowState | null>(null);
  const [promptInput, setPromptInput] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);

  // Official API Key form state
  const [apiKeyProviderId, setApiKeyProviderId] = useState("deepseek");
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [showApiKeyValue, setShowApiKeyValue] = useState(false);
  const [savingApiKey, setSavingApiKey] = useState(false);

  // Custom Relay form state
  const [editingRelayId, setEditingRelayId] = useState<string | null>(null);
  const [relayId, setRelayId] = useState("");
  const [relayName, setRelayName] = useState("");
  const [relayApi, setRelayApi] = useState("openai-completions");
  const [relayBaseUrl, setRelayBaseUrl] = useState("");
  const [relayApiKey, setRelayApiKey] = useState("");
  const [showRelayKey, setShowRelayKey] = useState(false);
  const [relayModelsText, setRelayModelsText] = useState("");
  const [relayCtxWindow, setRelayCtxWindow] = useState(defaultContextWindow || 524288);
  const [savingRelay, setSavingRelay] = useState(false);

  // Collapsible raw JSON section
  const [jsonExpanded, setJsonExpanded] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [accList, relayList] = await Promise.all([
        window.euler.listProviderAccounts(),
        window.euler.listCustomProviders(),
      ]);
      setAccounts(accList);
      setCustomRelays(relayList);
    } catch (err) {
      onFlash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen to live OAuth flow events from main process
  useEffect(() => {
    const off = window.euler.onHostEvent((hostEv) => {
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
            messages: ["正在初始化授权流程…"],
            links: [],
          };
        }
        if (!prev || prev.flowId !== ev.flowId) return prev;
        if (ev.kind === "auth_url") {
          return {
            ...prev,
            authUrl: ev.url,
            authInstructions: ev.instructions,
            messages: [...prev.messages, "已调用系统浏览器打开授权页面，请完成登录授权。"],
          };
        }
        if (ev.kind === "device_code") {
          return {
            ...prev,
            deviceCode: { userCode: ev.userCode, verificationUri: ev.verificationUri },
            messages: [...prev.messages, "请在浏览器中输入下方设备验证码完成登录。"],
          };
        }
        if (ev.kind === "info") {
          return {
            ...prev,
            messages: [...prev.messages, ev.message],
            links: ev.links?.length ? [...prev.links, ...ev.links] : prev.links,
          };
        }
        if (ev.kind === "progress") {
          return {
            ...prev,
            messages: [...prev.messages, ev.message],
          };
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
          void loadData();
          void onRefreshAll();
          onFlash(ev.message || `已成功登录 ${prev.providerName}`);
          return {
            ...prev,
            status: "succeeded",
            prompt: undefined,
            resultMessage: ev.message,
          };
        }
        if (ev.kind === "failed") {
          return {
            ...prev,
            status: "failed",
            prompt: undefined,
            error: ev.error,
          };
        }
        return prev;
      });
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const oauthProviders = useMemo(() => {
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const core = CORE_OAUTH_IDS.map((id) => byId.get(id)).filter((x): x is ProviderAccountItem => Boolean(x));
    const coreSet = new Set<string>(CORE_OAUTH_IDS);
    const extrasOrdered = EXTRA_OAUTH_ORDER.map((id) => byId.get(id)).filter(
      (x): x is ProviderAccountItem => Boolean(x && x.supportsOAuth),
    );
    const extraSet = new Set(extrasOrdered.map((x) => x.id));
    const others = accounts.filter((a) => a.supportsOAuth && !coreSet.has(a.id) && !extraSet.has(a.id));
    return { core, more: [...extrasOrdered, ...others] };
  }, [accounts]);

  const apiKeyProviders = useMemo(() => {
    const eligible = accounts.filter((a) => a.supportsApiKey);
    const rank = new Map(POPULAR_API_KEY_IDS.map((id, i) => [id, i]));
    return [...eligible].sort((a, b) => {
      const ra = rank.get(a.id) ?? 999;
      const rb = rank.get(b.id) ?? 999;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });
  }, [accounts]);

  const configuredApiKeyCount = useMemo(
    () => accounts.filter((a) => a.configured && a.authType !== "oauth").length + customRelays.length,
    [accounts, customRelays],
  );

  const configuredApiKeyProviders = useMemo(
    () => accounts.filter((a) => a.configured && a.authType !== "oauth"),
    [accounts],
  );

  const handleStartOAuth = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      const res = await window.euler.startProviderLogin(providerId, "oauth");
      if (!res.ok) {
        onFlash(res.error || "无法启动第三方登录。", true);
      }
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleLogout = async (providerId: string, label: string) => {
    setBusyProviderId(providerId);
    try {
      const res = await window.euler.logoutProvider(providerId);
      if (!res.ok) {
        onFlash(res.error || "退出登录失败。", true);
      } else {
        if (res.providers) setAccounts(res.providers);
        await onRefreshAll();
        onFlash(`已退出 ${label}。`);
      }
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleSaveApiKey = async () => {
    if (!apiKeyProviderId || !apiKeyValue.trim()) {
      onFlash("请选择服务商并输入 API Key。", true);
      return;
    }
    setSavingApiKey(true);
    try {
      const res = await window.euler.saveProviderApiKey(apiKeyProviderId, apiKeyValue.trim());
      if (!res.ok) {
        onFlash(res.error || "保存 API Key 失败。", true);
      } else {
        setApiKeyValue("");
        if (res.providers) setAccounts(res.providers);
        await onRefreshAll();
        const name = accounts.find((a) => a.id === apiKeyProviderId)?.name || apiKeyProviderId;
        onFlash(`已保存 ${name} 的 API Key 并刷新可用模型。`);
      }
    } finally {
      setSavingApiKey(false);
    }
  };

  const resetRelayForm = () => {
    setEditingRelayId(null);
    setRelayId("");
    setRelayName("");
    setRelayApi("openai-completions");
    setRelayBaseUrl("");
    setRelayApiKey("");
    setRelayModelsText("");
    setRelayCtxWindow(defaultContextWindow || 524288);
  };

  const startEditRelay = (relay: CustomRelayProviderDto) => {
    setEditingRelayId(relay.id);
    setRelayId(relay.id);
    setRelayName(relay.name || "");
    setRelayApi(relay.api || "openai-completions");
    setRelayBaseUrl(relay.baseUrl);
    setRelayApiKey(relay.apiKey);
    setRelayModelsText(relay.models.map((m) => m.id).join("\n"));
    setRelayCtxWindow(relay.models[0]?.contextWindow || defaultContextWindow || 524288);
  };

  const handleSaveRelay = async () => {
    const modelIds = relayModelsText
      .split(/[\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSavingRelay(true);
    try {
      const res = await window.euler.upsertCustomProvider({
        id: relayId.trim(),
        name: relayName.trim() || undefined,
        api: relayApi,
        baseUrl: relayBaseUrl.trim(),
        apiKey: relayApiKey.trim(),
        models: modelIds.map((id) => ({
          id,
          contextWindow: relayCtxWindow,
          reasoning: true,
        })),
      });
      if (!res.ok) {
        onFlash(res.error || "保存自定义中转站失败。", true);
      } else {
        if (res.providers) setCustomRelays(res.providers);
        resetRelayForm();
        await onRefreshAll();
        onFlash("已保存自定义中转站并刷新模型目录。");
      }
    } finally {
      setSavingRelay(false);
    }
  };

  const handleDeleteRelay = async (id: string) => {
    setSavingRelay(true);
    try {
      const res = await window.euler.deleteCustomProvider(id);
      if (!res.ok) {
        onFlash(res.error || "删除自定义中转站失败。", true);
      } else {
        if (res.providers) setCustomRelays(res.providers);
        if (editingRelayId === id) resetRelayForm();
        await onRefreshAll();
        onFlash(`已移除自定义中转站「${id}」。`);
      }
    } finally {
      setSavingRelay(false);
    }
  };

  const renderOAuthCard = (item: ProviderAccountItem) => {
    const meta = OAUTH_META[item.id];
    const title = meta?.title || item.name;
    const subtitle = meta?.subtitle || `${item.modelCount} 个可用模型`;
    const isSignedIn = item.configured;
    const isOAuthSignedIn = item.configured && item.authType === "oauth";
    const isBusy = busyProviderId === item.id;

    return (
      <div
        key={item.id}
        role="button"
        tabIndex={0}
        onClick={() => {
          if (!isBusy) void handleStartOAuth(item.id);
        }}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !isBusy) {
            e.preventDefault();
            void handleStartOAuth(item.id);
          }
        }}
        className={`group flex w-full items-center gap-3.5 rounded-[14px] border px-4 py-3.5 text-left cursor-pointer select-none ${
          isSignedIn
            ? "border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"
            : "border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--accent)] hover:bg-[var(--bg-subtle)]/70"
        }`}
        style={{ transition: "border-color 150ms var(--ease-out), background-color 150ms var(--ease-out)" }}
      >
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/75">
          <ProviderIcon providerId={item.id} size={20} />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[14.5px] font-medium text-[var(--text-primary)] truncate">
              {title}
            </span>
            {item.modelCount > 0 && (
              <span className="text-[11.5px] tabular-nums text-[var(--text-faint)]">
                {item.modelCount} 模型
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[12px] text-[var(--text-muted)] truncate">
            {subtitle}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isBusy ? (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--text-muted)]" />
          ) : isSignedIn ? (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--status-ok-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--status-ok)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                {isOAuthSignedIn ? "已登录" : "已接入"}
              </span>
              {item.authSource === "stored" && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleLogout(item.id, title);
                  }}
                  title={`退出 ${title}`}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-[var(--text-muted)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)]"
                  style={{ transition: "background-color 140ms var(--ease-out), color 140ms var(--ease-out)" }}
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span>退出</span>
                </button>
              )}
            </>
          ) : (
            <span className="inline-flex items-center gap-1 text-[12.5px] text-[var(--text-muted)] group-hover:text-[var(--accent)]">
              <span>登录</span>
              <ChevronRight className="h-4 w-4" />
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="w-full">
      {subView === "oauth" ? (
        /* VIEW 1: Centered Minimal OAuth Provider Stack (faithful to user sketch!) */
        <section className="mx-auto max-w-[480px] py-3">
          <div className="mb-6 text-center">
            <h2 className="m-0 text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
              连接你的模型账号
            </h2>
          </div>

          {loading && accounts.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在加载服务商列表…</span>
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                {oauthProviders.core.map((item) => (
                  <div key={item.id}>
                    {renderOAuthCard(item)}
                    {(item.id === "openai-codex" || item.id === "openai") && item.configured && item.authType === "oauth" && <CodexSubscriptionPanel provider={item.id} />}
                  </div>
                ))}
              </div>

              {oauthProviders.more.length > 0 && (
                <div className="mt-3">
                  <button
                    type="button"
                    onClick={() => setShowMoreOAuth((v) => !v)}
                    className="mx-auto flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    style={{ transition: "background-color 140ms var(--ease-out), color 140ms var(--ease-out)" }}
                  >
                    <span>
                      {showMoreOAuth
                        ? "收起更多厂商"
                        : `展开更多厂商 (${oauthProviders.more.length})`}
                    </span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform ${showMoreOAuth ? "rotate-180" : ""}`}
                    />
                  </button>

                  {showMoreOAuth && (
                    <div className="mt-2.5 space-y-2.5">
                      {oauthProviders.more.map(renderOAuthCard)}
                    </div>
                  )}
                </div>
              )}

              {/* Bottom centered underlined API Key / Relay link */}
              <div className="mt-7 border-t border-[var(--border-subtle)] pt-6 text-center">
                <button
                  type="button"
                  onClick={() => setSubView("api-key")}
                  className="inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-[13.5px] font-medium text-[var(--text-secondary)] underline underline-offset-4 decoration-[var(--border-strong)] hover:text-[var(--text-primary)] hover:decoration-[var(--text-primary)]"
                  style={{ transition: "color 140ms var(--ease-out)" }}
                >
                  <KeyRound className="h-3.5 w-3.5 no-underline" />
                  <span>使用 API Key / 自定义中转站</span>
                  {configuredApiKeyCount > 0 && (
                    <span className="no-underline rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11.5px] tabular-nums text-[var(--text-muted)]">
                      {configuredApiKeyCount}
                    </span>
                  )}
                </button>
              </div>
            </>
          )}
        </section>
      ) : (
        /* VIEW 2: Complete API Key + Custom Relay + Collapsible models.json Page */
        <section className="space-y-6">
          <div>
            <button
              type="button"
              onClick={() => setSubView("oauth")}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回第三方登录
            </button>
          </div>

          {/* Section 1: Official Provider API Key */}
          <div className="space-y-3.5 border-t border-[var(--border-subtle)] pt-5">
            <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
              官方服务商 API Key
            </h2>

            <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <span className="block text-[12.5px] text-[var(--text-secondary)]">服务商</span>
                  <SelectDropdown
                    value={apiKeyProviderId}
                    searchable
                    searchPlaceholder="搜索服务商…"
                    placeholder="选择服务商"
                    options={apiKeyProviders.map((p) => ({
                      value: p.id,
                      label: p.name,
                      description: p.id,
                      badge: p.configured ? "已配置" : undefined,
                      badgeTone: "ok",
                      icon: <ProviderIcon providerId={p.id} size={16} />,
                      keywords: `${p.name} ${p.id}`,
                    }))}
                    onChange={setApiKeyProviderId}
                  />
                </div>

                <div className="space-y-1">
                  <span className="block text-[12.5px] text-[var(--text-secondary)]">API Key</span>
                  <div className="relative flex items-center">
                    <input
                      type={showApiKeyValue ? "text" : "password"}
                      value={apiKeyValue}
                      onChange={(e) => setApiKeyValue(e.target.value)}
                      placeholder="sk-..."
                      autoComplete="off"
                      className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-3 pr-9 font-mono-code text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKeyValue((v) => !v)}
                      title={showApiKeyValue ? "隐藏" : "显示"}
                      className="absolute right-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {showApiKeyValue ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={savingApiKey || !apiKeyValue.trim()}
                  onClick={() => void handleSaveApiKey()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                >
                  {savingApiKey ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  保存 API Key
                </button>
              </div>
            </div>

            {configuredApiKeyProviders.length > 0 && (
              <div className="divide-y divide-[var(--border-subtle)] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {configuredApiKeyProviders.map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderIcon providerId={p.id} size={18} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-[var(--text-primary)] truncate">{p.name}</span>
                          <span className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0 text-[11px] font-medium text-[var(--status-ok)]">
                            {sourceLabel(p)}
                          </span>
                        </div>
                        <div className="font-mono-code text-[11.5px] text-[var(--text-faint)]">
                          {p.id} · {p.modelCount} 个模型
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setApiKeyProviderId(p.id);
                          setApiKeyValue("");
                        }}
                        className="rounded-md px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        更新 Key
                      </button>
                      {p.authSource === "stored" && (
                        <button
                          type="button"
                          onClick={() => void handleLogout(p.id, p.name)}
                          title="移除已保存的 API Key"
                          className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Section 2: Custom Relay / Proxy Providers */}
          <div className="space-y-3.5 border-t border-[var(--border-subtle)] pt-5">
            <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
              自定义中转站
            </h2>

            {customRelays.length > 0 && (
              <div className="divide-y divide-[var(--border-subtle)] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {customRelays.map((relay) => (
                  <div key={relay.id} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
                        <Server className="h-4 w-4 text-[var(--text-secondary)]" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--text-primary)]">
                            {relay.name || relay.id}
                          </span>
                          <span className="font-mono-code text-[11.5px] text-[var(--text-faint)]">
                            {relay.id} · {relay.api}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono-code text-[12px] text-[var(--text-muted)]">
                          {relay.baseUrl}
                        </div>
                        {relay.models.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {relay.models.slice(0, 6).map((m) => (
                              <span
                                key={m.id}
                                className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-code text-[11px] text-[var(--text-secondary)]"
                              >
                                {m.id}
                              </span>
                            ))}
                            {relay.models.length > 6 && (
                              <span className="text-[11px] text-[var(--text-faint)]">
                                +{relay.models.length - 6}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => startEditRelay(relay)}
                        title="编辑中转站"
                        className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={savingRelay}
                        onClick={() => void handleDeleteRelay(relay.id)}
                        title="移除中转站"
                        className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  {editingRelayId ? `编辑中转站「${editingRelayId}」` : "添加自定义中转站"}
                </span>
                {editingRelayId && (
                  <button
                    type="button"
                    onClick={resetRelayForm}
                    className="text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    取消编辑
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="block text-[12.5px] text-[var(--text-secondary)] mb-1">标识名（必填）</span>
                  <input
                    type="text"
                    value={relayId}
                    disabled={Boolean(editingRelayId)}
                    onChange={(e) => setRelayId(e.target.value)}
                    placeholder="例如 my-openai-relay"
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono-code text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
                  />
                </label>
                <label className="block">
                  <span className="block text-[12.5px] text-[var(--text-secondary)] mb-1">显示名称（可选）</span>
                  <input
                    type="text"
                    value={relayName}
                    onChange={(e) => setRelayName(e.target.value)}
                    placeholder="例如 常用中转站"
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <span className="block text-[12.5px] text-[var(--text-secondary)]">接口协议</span>
                  <SelectDropdown
                    value={relayApi}
                    options={RELAY_API_PROTOCOLS.map((proto) => ({
                      value: proto.id,
                      label: proto.label,
                    }))}
                    onChange={setRelayApi}
                  />
                </div>
                <div className="space-y-1">
                  <span className="block text-[12.5px] text-[var(--text-secondary)]">默认上下文窗口</span>
                  <NumberField
                    value={relayCtxWindow}
                    min={16384}
                    step={16384}
                    unit="Token"
                    ariaLabel="默认上下文窗口"
                    onChange={(v) => setRelayCtxWindow(v || 524288)}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="block text-[12.5px] text-[var(--text-secondary)] mb-1">接口地址</span>
                  <input
                    type="text"
                    value={relayBaseUrl}
                    onChange={(e) => setRelayBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono-code text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="block text-[12.5px] text-[var(--text-secondary)] mb-1">API Key</span>
                  <div className="relative flex items-center">
                    <input
                      type={showRelayKey ? "text" : "password"}
                      value={relayApiKey}
                      onChange={(e) => setRelayApiKey(e.target.value)}
                      placeholder="sk-..."
                      autoComplete="off"
                      className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] pl-3 pr-9 font-mono-code text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRelayKey((v) => !v)}
                      title={showRelayKey ? "隐藏" : "显示"}
                      className="absolute right-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {showRelayKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </label>
              </div>

              <label className="block">
                <span className="block text-[12.5px] text-[var(--text-secondary)] mb-1">
                  模型 ID 列表（每行或逗号分隔）
                </span>
                <textarea
                  rows={3}
                  value={relayModelsText}
                  onChange={(e) => setRelayModelsText(e.target.value)}
                  placeholder={"gpt-5.2\nclaude-sonnet-4-5"}
                  spellCheck={false}
                  className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2.5 font-mono-code text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                />
              </label>

              <button
                type="button"
                disabled={savingRelay || !relayId.trim() || !relayBaseUrl.trim() || !relayModelsText.trim()}
                onClick={() => void handleSaveRelay()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {savingRelay ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                {editingRelayId ? "保存修改并刷新模型" : "添加中转站并刷新模型"}
              </button>
            </div>
          </div>

          {/* Section 3: Collapsible Advanced models.json Editor */}
          <div className="border-t border-[var(--border-subtle)] pt-4">
            <button
              type="button"
              onClick={() => setJsonExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-left hover:bg-[var(--bg-hover)]"
            >
              <span className="inline-flex items-center gap-2 text-[13.5px] font-medium text-[var(--text-secondary)]">
                <Code2 className="h-4 w-4 text-[var(--text-muted)]" />
                手动编辑配置文件
              </span>
              {jsonExpanded ? (
                <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="h-4 w-4 text-[var(--text-muted)]" />
              )}
            </button>

            {jsonExpanded && (
              <div className="mt-3 space-y-3">
                <textarea
                  value={modelsJson}
                  onChange={(e) => onModelsJsonChange(e.target.value)}
                  rows={16}
                  spellCheck={false}
                  className="w-full rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-code)] p-3.5 font-mono-code text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void onSaveModelsJson()}
                  className="rounded-lg bg-[var(--accent)] px-4 py-2 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  保存 JSON 并刷新模型
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Interactive OAuth Login Modal */}
      {oauthFlow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && oauthFlow.status !== "running") {
              setOauthFlow(null);
            }
          }}
        >
          <div
            className="w-full max-w-[440px] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
                  <ProviderIcon providerId={oauthFlow.providerId} size={18} />
                </div>
                <h3 className="m-0 text-[15px] font-semibold text-[var(--text-primary)] truncate">
                  {oauthFlow.status === "succeeded"
                    ? `已登录 ${oauthFlow.providerName}`
                    : `登录 ${oauthFlow.providerName}`}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (oauthFlow.status === "running") {
                    void window.euler.cancelProviderLogin(oauthFlow.flowId);
                  }
                  setOauthFlow(null);
                }}
                title="关闭"
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-[13px]">
              {/* Device Code Card (e.g. GitHub Copilot) */}
              {oauthFlow.deviceCode && (
                <div className="rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3.5 text-center space-y-2.5">
                  <div className="text-[12px] text-[var(--text-muted)]">一次性设备验证码</div>
                  <div className="font-mono-code text-[22px] font-bold tracking-[0.16em] text-[var(--text-primary)] select-all">
                    {oauthFlow.deviceCode.userCode}
                  </div>
                  <div className="flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(oauthFlow.deviceCode!.userCode);
                        setCopiedCode(true);
                        setTimeout(() => setCopiedCode(false), 1500);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      {copiedCode ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedCode ? "已复制" : "复制验证码"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void window.euler.openExternalUrl(oauthFlow.deviceCode!.verificationUri)}
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      打开验证页
                    </button>
                  </div>
                </div>
              )}

              {/* Browser Auth URL */}
              {oauthFlow.authUrl && !oauthFlow.deviceCode && (
                <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-2">
                  <div className="text-[12.5px] text-[var(--text-secondary)]">
                    {oauthFlow.authInstructions || "已在浏览器打开授权链接，完成后页面将自动回调。"}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void window.euler.openExternalUrl(oauthFlow.authUrl!)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      重新打开授权页
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(oauthFlow.authUrl!);
                        onFlash("已复制授权链接。");
                      }}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制链接
                    </button>
                  </div>
                </div>
              )}

              {/* Interactive Prompt (Select method OR Manual Code / Text / Secret) */}
              {oauthFlow.prompt && oauthFlow.status === "running" && (
                <div className="rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    {oauthFlow.prompt.message}
                  </div>
                  {oauthFlow.prompt.promptType === "select" && oauthFlow.prompt.options ? (
                    <div className="space-y-1.5">
                      {oauthFlow.prompt.options.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            void window.euler.submitProviderLoginPrompt(
                              oauthFlow.flowId,
                              oauthFlow.prompt!.promptId,
                              opt.id,
                            )
                          }
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-left hover:border-[var(--accent)] hover:bg-[var(--bg-subtle)]"
                        >
                          <div className="text-[13px] font-medium text-[var(--text-primary)]">{opt.label}</div>
                          {opt.description && (
                            <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">{opt.description}</div>
                          )}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!promptInput.trim()) return;
                        void window.euler.submitProviderLoginPrompt(
                          oauthFlow.flowId,
                          oauthFlow.prompt!.promptId,
                          promptInput.trim(),
                        );
                      }}
                    >
                      <input
                        type={oauthFlow.prompt.promptType === "secret" ? "password" : "text"}
                        value={promptInput}
                        onChange={(e) => setPromptInput(e.target.value)}
                        placeholder={oauthFlow.prompt.placeholder || "粘贴授权码或回调链接…"}
                        autoFocus
                        className="flex-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono-code text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={!promptInput.trim()}
                        className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                      >
                        提交
                      </button>
                    </form>
                  )}
                </div>
              )}

              {/* Live progress / result / error */}
              {oauthFlow.status === "running" && (
                <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  <span className="truncate">
                    {oauthFlow.messages[oauthFlow.messages.length - 1] || "等待浏览器授权回调…"}
                  </span>
                </div>
              )}

              {oauthFlow.status === "succeeded" && (
                <div className="flex items-center gap-2 rounded-lg bg-[var(--status-ok-soft)] px-3 py-2.5 text-[13px] font-medium text-[var(--status-ok)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{oauthFlow.resultMessage || "授权登录成功，可用模型已刷新。"}</span>
                </div>
              )}

              {oauthFlow.status === "failed" && (
                <div className="rounded-lg border border-[var(--status-err)] bg-[var(--status-err-soft)] px-3 py-2.5 text-[12.5px] text-[var(--status-err)] break-words">
                  {oauthFlow.error || "授权失败，请重试。"}
                </div>
              )}
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              {oauthFlow.status === "running" ? (
                <button
                  type="button"
                  onClick={() => {
                    void window.euler.cancelProviderLogin(oauthFlow.flowId);
                    setOauthFlow(null);
                  }}
                  className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  取消登录
                </button>
              ) : (
                <>
                  {oauthFlow.status === "failed" && (
                    <button
                      type="button"
                      onClick={() => void handleStartOAuth(oauthFlow.providerId)}
                      className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[13px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setOauthFlow(null)}
                    className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                  >
                    完成
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
