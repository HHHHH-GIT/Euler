import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  RefreshCw,
  Plus,
  Trash2,
  Check,
  Sliders,
  KeyRound,
  Blocks,
  Plug,
  Shield,
  Palette,
  Activity,
  Brain,
  Download,
  Workflow,
} from "lucide-react";
import type {
  ExpertModeConfig,
  ExpertVerificationMode,
  McpServerConfigDto,
  MemoryPipelineStatus,
  ModelItem,
  PermissionMode,
  SessionSummary,
  SettingsSnapshot,
  SkillItem,
  StreamingBehavior,
  SubagentRoleInfo,
  ThemeMode,
  ThinkingLevel,
} from "@shared/ipc";
import type { SettingsTabId } from "./Sidebar";
import { formatTokens } from "@renderer/utils/format";
import { AccountsProvidersTab } from "./AccountsProvidersTab";
import { MemorySettingsTab } from "./MemorySettingsTab";
import { EulerIdentityFormula, EulerLogo } from "./EulerLogo";
import { NumberField, SelectDropdown, ToggleSwitch } from "./ui/Controls";

export interface SettingsPageProps {
  initialTab: SettingsTabId;
  models: ModelItem[];
  skills: SkillItem[];
  sessions: SessionSummary[];
  activeSessionId: string;
  memoryStatus: MemoryPipelineStatus | null;
  onBack: () => void;
  onThemeChange: (theme: ThemeMode) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onStreamingBehaviorChange: (behavior: StreamingBehavior) => void;
  onExpertModeChange?: (config: ExpertModeConfig) => void;
  onRefreshBootstrap: () => Promise<void>;
  onReloadComplete: () => Promise<void>;
  onRunDoctor: () => Promise<string>;
  onOpenOnboarding?: (step?: 1 | 2 | 3) => void;
  windowControls?: React.ReactNode;
}

const TABS: Array<{ id: SettingsTabId; label: string; icon: React.ReactNode }> = [
  { id: "models", label: "模型与上下文", icon: <Sliders className="h-4 w-4" /> },
  { id: "providers", label: "账号与服务商", icon: <KeyRound className="h-4 w-4" /> },
  { id: "expert", label: "专家模式", icon: <Workflow className="h-4 w-4" /> },
  { id: "memory", label: "记忆管理", icon: <Brain className="h-4 w-4" /> },
  { id: "skills", label: "技能与扩展包", icon: <Blocks className="h-4 w-4" /> },
  { id: "mcp", label: "MCP 服务", icon: <Plug className="h-4 w-4" /> },
  { id: "permissions", label: "权限与子代理", icon: <Shield className="h-4 w-4" /> },
  { id: "appearance", label: "外观与存储", icon: <Palette className="h-4 w-4" /> },
];

const CONTEXT_PRESETS = [
  { label: "128K", value: 131072 },
  { label: "256K", value: 262144 },
  { label: "512K（默认）", value: 524288 },
  { label: "1M", value: 1048576 },
];

const THINKING_OPTIONS: Array<{ value: ThinkingLevel; label: string }> = [
  { value: "off", label: "关闭" },
  { value: "minimal", label: "极低" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
  { value: "max", label: "最大" },
];

const STORAGE_LABELS: Record<string, string> = {
  agentDir: "配置目录",
  sessionsDir: "对话记录目录",
  subagentSessionsDir: "子代理记录目录",
  subagentArtifactsDir: "子代理输出目录",
  worktreesDir: "代码隔离目录",
  userDataDir: "应用数据目录",
  cacheDir: "缓存目录",
};

export function SettingsPage(props: SettingsPageProps) {
  const {
    initialTab,
    models,
    skills,
    sessions,
    activeSessionId,
    memoryStatus,
    onBack,
    onThemeChange,
    onPermissionModeChange,
    onStreamingBehaviorChange,
    onExpertModeChange,
    onRefreshBootstrap,
    onReloadComplete,
    onRunDoctor,
    onOpenOnboarding,
    windowControls,
  } = props;
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [roles, setRoles] = useState<SubagentRoleInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Models & context form
  const [defaultProvider, setDefaultProvider] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [defaultThinking, setDefaultThinking] = useState<ThinkingLevel>("medium");
  const [defaultCtx, setDefaultCtx] = useState(524288);
  const [compactEnabled, setCompactEnabled] = useState(true);
  const [reserveTokens, setReserveTokens] = useState(32768);
  const [keepRecentTokens, setKeepRecentTokens] = useState(20000);

  // models.json editor
  const [modelsJson, setModelsJson] = useState("");

  // Package install
  const [pkgSource, setPkgSource] = useState("");
  const [pkgBusy, setPkgBusy] = useState(false);

  // MCP form
  const [mcpName, setMcpName] = useState("");
  const [mcpScope, setMcpScope] = useState<"global" | "project">("global");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpExposure, setMcpExposure] = useState<"direct" | "search">("search");

  // Subagent weighted token budget (loaded from live manager & persisted on F: drive; pure Token control)
  const [perRunWeightedTokens, setPerRunWeightedTokens] = useState(1_000_000);
  const [maxTokens, setMaxTokens] = useState(5_000_000);
  const [maxConcurrent, setMaxConcurrent] = useState(4);
  const [maxAutoRenewals, setMaxAutoRenewals] = useState(2);
  const [doctorOutput, setDoctorOutput] = useState<string | null>(null);

  // Expert Mode (HPD) form state
  const [expertConfig, setExpertConfig] = useState<ExpertModeConfig>({
    defaultEnabled: false, reviewerRoute: null, reviewThreshold: 80, reuseReviewer: true, finalRepairLimit: 2,
    lightRoute: null,
    expertRoute: null,
    maxRejections: 2,
    autoEscalateSuffix: true,
    maxConcurrentPaths: 3,
    gitWorktreeIsolation: true,
    autoCleanupWorktrees: true,
    verificationMode: "command_and_review",
    reducedMotion: false,
  });

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const loadAll = async () => {
    try {
      const [s, r, b] = await Promise.all([
        window.euler.getSettings(),
        window.euler.listSubagentRoles().catch(() => [] as SubagentRoleInfo[]),
        window.euler.getSubagentBudget().catch(() => null),
      ]);
      setSnapshot(s);
      setRoles(r);
      setDefaultProvider(s.defaultProvider);
      setDefaultModel(s.defaultModel);
      setDefaultThinking(s.defaultThinkingLevel);
      setDefaultCtx(s.defaultContextWindow || 524288);
      setCompactEnabled(s.compaction.enabled);
      setReserveTokens(s.compaction.reserveTokens);
      setKeepRecentTokens(s.compaction.keepRecentTokens);
      setModelsJson(s.modelsJsonRaw);
      if (s.expertMode) {
        setExpertConfig(s.expertMode);
      }
      if (b) {
        if (typeof b.perRunWeightedTokens === "number") setPerRunWeightedTokens(b.perRunWeightedTokens);
        if (typeof b.maxTotalTokens === "number") setMaxTokens(b.maxTotalTokens);
        if (typeof b.maxConcurrent === "number") setMaxConcurrent(b.maxConcurrent);
        if (typeof b.maxAutoRenewals === "number") setMaxAutoRenewals(b.maxAutoRenewals);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const flash = (msg: string, isError = false) => {
    if (isError) {
      setErrorMsg(msg);
      setStatusMsg(null);
    } else {
      setStatusMsg(msg);
      setErrorMsg(null);
    }
    setTimeout(() => {
      setStatusMsg(null);
      setErrorMsg(null);
    }, 3500);
  };

  const handleSaveModelsSettings = async () => {
    setSaving(true);
    try {
      const next = await window.euler.updateSettings({
        defaultProvider,
        defaultModel,
        defaultThinkingLevel: defaultThinking,
        defaultContextWindow: defaultCtx,
        compaction: {
          enabled: compactEnabled,
          reserveTokens,
          keepRecentTokens,
        },
      });
      setSnapshot(next);
      setModelsJson(next.modelsJsonRaw);
      // Backend already reloaded when modelsChanged; refresh bootstrap state once without double reload
      await onRefreshBootstrap();
      flash("已保存模型与上下文配置。");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveModelsJson = async () => {
    setSaving(true);
    try {
      const res = await window.euler.saveModelsJson(modelsJson);
      if (!res.ok) {
        flash(res.error || "保存 models.json 失败。", true);
      } else {
        await onRefreshBootstrap();
        await loadAll();
        flash("已保存 models.json 并刷新模型目录。");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleInstallPkg = async () => {
    if (!pkgSource.trim()) return;
    setPkgBusy(true);
    try {
      const res = await window.euler.installPackage(pkgSource.trim());
      if (!res.ok) {
        flash(res.error || "安装扩展包失败。", true);
      } else {
        setPkgSource("");
        await onRefreshBootstrap();
        await loadAll();
        flash("扩展包安装并加载成功。");
      }
    } finally {
      setPkgBusy(false);
    }
  };

  const handleRemovePkg = async (src: string) => {
    setPkgBusy(true);
    try {
      const res = await window.euler.removePackage(src);
      if (!res.ok) {
        flash(res.error || "移除扩展包失败。", true);
      } else {
        await onRefreshBootstrap();
        await loadAll();
        flash("已移除扩展包。");
      }
    } finally {
      setPkgBusy(false);
    }
  };

  const handleAddMcp = async () => {
    if (!mcpName.trim()) {
      flash("请输入 MCP 服务名称。", true);
      return;
    }
    const dto: McpServerConfigDto = {
      name: mcpName.trim(),
      scope: mcpScope,
      exposure: mcpExposure,
      enabled: true,
      ...(mcpTransport === "stdio"
        ? {
            command: mcpCommand.trim(),
            args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/) : [],
          }
        : {
            url: mcpUrl.trim(),
          }),
    };
    const res = await window.euler.upsertMcpServer(dto);
    if (!res.ok) {
      flash(res.error || "保存 MCP 服务失败。", true);
    } else {
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
      await onRefreshBootstrap();
      await loadAll();
      flash(`已保存 MCP 服务「${dto.name}」。`);
    }
  };

  const handleRemoveMcp = async (name: string, scope: "global" | "project") => {
    const res = await window.euler.removeMcpServer(name, scope);
    if (!res.ok) {
      flash(res.error || "移除 MCP 服务失败。", true);
    } else {
      await onRefreshBootstrap();
      await loadAll();
      flash(`已移除 MCP 服务「${name}」。`);
    }
  };

  const handleSaveBudget = async () => {
    const res = await window.euler.updateSubagentBudget({
      perRunWeightedTokens: Math.max(0, Math.round(perRunWeightedTokens)),
      maxTotalTokens: Math.max(0, Math.round(maxTokens)),
      maxConcurrent: Math.max(1, Math.round(maxConcurrent)),
      maxAutoRenewals: Math.max(0, Math.min(20, Math.round(maxAutoRenewals))),
    });
    if (!res.ok) flash(res.error || "更新预算失败。", true);
    else flash("已更新子代理加权 Token 预算并持久化保存。");
  };

  const handlePatchExpert = async (patch: Partial<ExpertModeConfig>, okMessage?: string) => {
    const optimistic = { ...expertConfig, ...patch };
    setExpertConfig(optimistic);
    try {
      const next = await window.euler.updateExpertModeConfig(patch);
      setExpertConfig(next);
      onExpertModeChange?.(next);
      if (okMessage) flash(okMessage);
    } catch (err) {
      flash(err instanceof Error ? err.message : "保存专家模式设置失败。", true);
    }
  };

  const configuredModels = models.filter((m) => m.available);
  const expertModelOptions = [
    {
      value: "",
      label: "跟随当前会话模型",
      description: "自动使用当前对话所选模型",
    },
    ...configuredModels.map((m) => ({
      value: `${m.provider}/${m.id}`,
      label: m.name,
      description: `${m.provider} · ${formatTokens(m.contextWindow)}`,
      keywords: `${m.provider} ${m.id} ${m.name}`,
    })),
  ];

  return (
    <div className="flex h-full w-full flex-col bg-[var(--bg-canvas)]">
      {/* Header (Frameless Drag Bar) */}
      <div className="pi-drag-region flex h-[44px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] pl-4 pr-0">
        <div className="pi-no-drag flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <ArrowLeft className="h-4 w-4" />
            返回对话
          </button>
          <span className="h-4 w-px bg-[var(--border-subtle)]" />
          <h1 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">设置</h1>
        </div>
        <div className="pi-no-drag flex h-full items-center gap-2">
          {statusMsg && (
            <span className="inline-flex items-center gap-1 text-[13px] text-[var(--status-ok)]">
              <Check className="h-3.5 w-3.5" />
              {statusMsg}
            </span>
          )}
          {errorMsg && <span className="text-[13px] text-[var(--status-err)]">{errorMsg}</span>}
          <button
            type="button"
            onClick={() =>
              void onReloadComplete()
                .then(() => loadAll())
                .then(() => flash("已重载 Pi 运行时与扩展。"))
            }
            className="mr-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[13px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新配置
          </button>
          {windowControls && (
            <div className="flex h-full items-stretch border-l border-[var(--border-subtle)]">
              {windowControls}
            </div>
          )}
        </div>
      </div>

      {/* Body: Left tab rail + Right settings content */}
      <div className="flex min-h-0 flex-1">
        <nav className="w-[220px] max-[760px]:w-[168px] max-[560px]:w-[60px] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5 space-y-0.5">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              title={t.label}
              onClick={() => setTab(t.id)}
              className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] ${
                tab === t.id
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              style={{ transition: "background-color 140ms var(--ease-out)" }}
            >
              <span className="text-[var(--text-muted)]">{t.icon}</span>
              <span className="max-[560px]:sr-only">{t.label}</span>
            </button>
          ))}
        </nav>

        <div className="flex-1 overflow-y-auto px-6 py-6 lg:px-10">
          <div className={`${tab === "memory" ? "max-w-[1240px]" : "max-w-[880px]"} mx-auto space-y-6`}>
            {/* TAB 1: Models & Context */}
            {tab === "models" && (
              <section className="space-y-5">
                <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  模型与上下文
                </h2>

                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                        默认模型
                      </span>
                      <SelectDropdown
                        value={`${defaultProvider}/${defaultModel}`}
                        searchable
                        searchPlaceholder="搜索模型…"
                        placeholder="选择默认模型"
                        options={configuredModels.map((m) => ({
                          value: `${m.provider}/${m.id}`,
                          label: m.name,
                          description: `${m.provider} · ${formatTokens(m.contextWindow)}`,
                          keywords: `${m.provider} ${m.id} ${m.name}`,
                        }))}
                        onChange={(val) => {
                          const [prov, ...rest] = val.split("/");
                          setDefaultProvider(prov || "");
                          setDefaultModel(rest.join("/"));
                        }}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                        默认推理深度
                      </span>
                      <SelectDropdown
                        value={defaultThinking}
                        options={THINKING_OPTIONS.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        }))}
                        onChange={(val) => setDefaultThinking(val as ThinkingLevel)}
                      />
                    </div>
                  </div>

                  {/* Context Window Size */}
                  <div className="p-4 space-y-2.5">
                    <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                      默认上下文窗口
                    </span>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                        {CONTEXT_PRESETS.map((p) => (
                          <button
                            key={p.value}
                            type="button"
                            onClick={() => setDefaultCtx(p.value)}
                            className={`rounded-[7px] px-3 py-1.5 text-[12.5px] tabular-nums transition-all ${
                              defaultCtx === p.value
                                ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                      <NumberField
                        value={defaultCtx}
                        min={32768}
                        step={16384}
                        unit="Token"
                        ariaLabel="默认上下文窗口"
                        className="w-44"
                        onChange={(v) => setDefaultCtx(v || 524288)}
                      />
                    </div>
                  </div>

                  {/* Compaction */}
                  <div className="p-4 space-y-3.5">
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                        自动压缩上下文
                      </span>
                      <ToggleSwitch
                        checked={compactEnabled}
                        ariaLabel="自动压缩上下文"
                        onChange={setCompactEnabled}
                      />
                    </div>
                    {compactEnabled && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                        <div className="space-y-1.5">
                          <span className="block text-[12.5px] text-[var(--text-secondary)]">
                            预留空间
                          </span>
                          <NumberField
                            value={reserveTokens}
                            min={1024}
                            unit="Token"
                            ariaLabel="预留空间"
                            onChange={(v) => setReserveTokens(v || 32768)}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <span className="block text-[12.5px] text-[var(--text-secondary)]">
                            保留最近对话
                          </span>
                          <NumberField
                            value={keepRecentTokens}
                            min={1024}
                            unit="Token"
                            ariaLabel="保留最近对话"
                            onChange={(v) => setKeepRecentTokens(v || 20000)}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveModelsSettings()}
                    className="rounded-[9px] bg-[var(--accent)] px-4 py-2 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    style={{ transition: "background-color 150ms var(--ease-out)" }}
                  >
                    {saving ? "保存中…" : "保存更改"}
                  </button>
                </div>
              </section>
            )}

            {/* TAB 2: Accounts & Providers (OAuth Login + API Key + Custom Relays + Collapsible JSON) */}
            {tab === "providers" && (
              <AccountsProvidersTab
                modelsJson={modelsJson}
                onModelsJsonChange={setModelsJson}
                onSaveModelsJson={handleSaveModelsJson}
                saving={saving}
                defaultContextWindow={defaultCtx}
                onRefreshAll={async () => {
                  await onRefreshBootstrap();
                  await loadAll();
                }}
                onFlash={flash}
              />
            )}

            {/* TAB: Expert Mode (HPD Multi-Agent Orchestration) */}
            {tab === "expert" && (
              <section data-testid="settings-expert-tab" className="space-y-5">
                <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  专家模式
                </h2>

                {/* Enable switch */}
                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] min-h-16 px-4 py-3 flex items-center justify-between gap-4">
                  <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                    新会话默认开启专家模式
                  </span>
                  <ToggleSwitch
                    checked={expertConfig.defaultEnabled}
                    ariaLabel="新会话默认开启专家模式"
                    onChange={(checked) =>
                      void handlePatchExpert(
                        { defaultEnabled: checked }, "已更新新会话默认模式。",
                      )
                    }
                  />
                </div>

                {/* Model Routing */}
                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <div className="px-4 py-3">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      模型路由
                    </h3>
                  </div>

                  <div className="p-4 grid grid-cols-1 sm:grid-cols-[1fr_160px] gap-3.5 items-end">
                    <div className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                        轻量路径模型
                      </span>
                      <SelectDropdown
                        testId="expert-light-model-select"
                        value={
                          expertConfig.lightRoute
                            ? `${expertConfig.lightRoute.provider}/${expertConfig.lightRoute.modelId}`
                            : ""
                        }
                        searchable
                        searchPlaceholder="搜索轻量模型…"
                        options={expertModelOptions}
                        onChange={(val) => {
                          if (!val) {
                            void handlePatchExpert({ lightRoute: null }, "轻量路径已改为跟随当前会话模型。");
                            return;
                          }
                          const [provider, ...rest] = val.split("/");
                          const modelId = rest.join("/");
                          void handlePatchExpert(
                            {
                              lightRoute: {
                                provider,
                                modelId,
                                thinkingLevel: expertConfig.lightRoute?.thinkingLevel ?? "medium",
                              },
                            },
                            "已更新轻量路径模型。",
                          );
                        }}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        推理深度
                      </span>
                      <SelectDropdown
                        value={expertConfig.lightRoute?.thinkingLevel ?? "medium"}
                        disabled={!expertConfig.lightRoute}
                        options={THINKING_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                        onChange={(val) => {
                          if (!expertConfig.lightRoute) return;
                          void handlePatchExpert(
                            {
                              lightRoute: {
                                ...expertConfig.lightRoute,
                                thinkingLevel: val as ThinkingLevel,
                              },
                            },
                            "已更新轻量推理深度。",
                          );
                        }}
                      />
                    </div>
                  </div>

                  <div className="p-4 grid grid-cols-1 sm:grid-cols-[1fr_160px] gap-3.5 items-end">
                    <div className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                        专家路径模型
                      </span>
                      <SelectDropdown
                        testId="expert-heavy-model-select"
                        value={
                          expertConfig.expertRoute
                            ? `${expertConfig.expertRoute.provider}/${expertConfig.expertRoute.modelId}`
                            : ""
                        }
                        searchable
                        searchPlaceholder="搜索专家模型…"
                        options={expertModelOptions}
                        onChange={(val) => {
                          if (!val) {
                            void handlePatchExpert({ expertRoute: null }, "专家路径已改为跟随当前会话模型。");
                            return;
                          }
                          const [provider, ...rest] = val.split("/");
                          const modelId = rest.join("/");
                          void handlePatchExpert(
                            {
                              expertRoute: {
                                provider,
                                modelId,
                                thinkingLevel: expertConfig.expertRoute?.thinkingLevel ?? "high",
                              },
                            },
                            "已更新专家路径模型。",
                          );
                        }}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        推理深度
                      </span>
                      <SelectDropdown
                        value={expertConfig.expertRoute?.thinkingLevel ?? "high"}
                        disabled={!expertConfig.expertRoute}
                        options={THINKING_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                        onChange={(val) => {
                          if (!expertConfig.expertRoute) return;
                          void handlePatchExpert(
                            {
                              expertRoute: {
                                ...expertConfig.expertRoute,
                                thinkingLevel: val as ThinkingLevel,
                              },
                            },
                            "已更新专家推理深度。",
                          );
                        }}
                      />
                    </div>
                  </div>
                </div>

                <section aria-labelledby="review-settings-title" className="expert-review-settings rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <h3 id="review-settings-title" className="m-0 px-4 py-3 text-[14px] font-semibold text-[var(--text-primary)]">验收设置</h3>
                  <div>
                    <span>节点验收模型</span>
                    <div className="w-56 max-w-full">
                      <SelectDropdown
                        searchable align="right" searchPlaceholder="搜索验收模型…"
                        value={expertConfig.reviewerRoute ? `${expertConfig.reviewerRoute.provider}/${expertConfig.reviewerRoute.modelId}` : ""}
                        options={[{ value: "", label: "跟随轻量模型" }, ...expertModelOptions.slice(1)]}
                        onChange={(value) => {
                          const m = configuredModels.find(m => `${m.provider}/${m.id}` === value);
                          void handlePatchExpert({ reviewerRoute: m ? { provider: m.provider, modelId: m.id } : null });
                        }}
                      />
                    </div>
                  </div>
                  <div>
                    <span>验收推理深度</span>
                    <div className="w-56 max-w-full">
                      <SelectDropdown
                        disabled={!expertConfig.reviewerRoute} align="right"
                        value={expertConfig.reviewerRoute?.thinkingLevel ?? ""}
                        options={[{ value: "", label: expertConfig.reviewerRoute ? "跟随模型" : "跟随轻量模型" }, ...THINKING_OPTIONS.map(o => ({ value: o.value, label: o.label }))]}
                        onChange={v => expertConfig.reviewerRoute && void handlePatchExpert({ reviewerRoute: {
                          ...expertConfig.reviewerRoute, thinkingLevel: v ? v as ThinkingLevel : undefined,
                        } })}
                      />
                    </div>
                  </div>
                  <div>
                    <span>节点放行阈值</span>
                    <NumberField value={expertConfig.reviewThreshold} min={0} max={100} step={1} unit="分"
                      ariaLabel="节点放行阈值" className="w-32" onCommit={v => void handlePatchExpert({ reviewThreshold: v })} />
                  </div>
                  <div>
                    <span>复用验收代理</span>
                    <ToggleSwitch checked={expertConfig.reuseReviewer} ariaLabel="复用验收代理"
                      onChange={v => void handlePatchExpert({ reuseReviewer: v })} />
                  </div>
                  {expertConfig.reuseReviewer && <div><span>允许跨步骤复用同一路径的审查</span>
                    <ToggleSwitch checked={expertConfig.reviewerScope!=="task"} ariaLabel="同路径复用"
                      onChange={v=>void handlePatchExpert({reviewerScope:v?"path":"task"})}/></div>}
                  <div>
                    <span>验收故障时切换专家模型</span>
                    <ToggleSwitch checked={expertConfig.reviewerFallback !== false} ariaLabel="验收故障时切换专家模型"
                      onChange={v => void handlePatchExpert({ reviewerFallback: v })} />
                  </div>
                  <details className="expert-limits"><summary>高级保护设置</summary>
                  <div>
                    <span>单计划时长上限</span>
                    <NumberField value={expertConfig.runMinutes ?? 120} min={5} max={1440} step={5} unit="分钟"
                      ariaLabel="单计划时长上限" className="w-32" onCommit={v => void handlePatchExpert({ runMinutes: v })} />
                  </div>
                  <div>
                    <span>单计划加权 Token 上限</span>
                    <NumberField value={(expertConfig.runTokenLimit ?? 5000000) / 10000} min={1} max={10000} step={1} unit="万"
                      ariaLabel="单计划加权 Token 上限" className="w-32" onCommit={v => void handlePatchExpert({ runTokenLimit: v * 10000 })} />
                  </div>
                  </details>
                  <div>
                    <span>最终修复上限</span>
                    <NumberField value={expertConfig.finalRepairLimit} min={0} max={2} step={1} unit="轮"
                      ariaLabel="最终修复上限" className="w-32" onCommit={v => void handlePatchExpert({ finalRepairLimit: v })} />
                  </div>
                  <p className="m-0 px-4 py-3 text-[13px] leading-relaxed text-[var(--text-muted)]">
                    从批准起累计用时和用量，先到上限就停止新增派发。自动恢复不重置预算，契约对齐单独计数。设置仅对新启动的任务生效。
                  </p>
                </section>
                {/* Dynamic Retry & Verification */}
                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <div className="px-4 py-3">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      节点重试与验收方式
                    </h3>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      节点最大自动修复次数
                    </span>
                    <NumberField
                      value={expertConfig.maxRejections}
                      min={0}
                      max={5}
                      step={1}
                      unit="次"
                      ariaLabel="节点最大自动修复次数"
                      className="w-32"
                      onCommit={(v) =>
                        void handlePatchExpert({ maxRejections: v }, "已更新节点最大自动修复次数。")
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      达到上限后由专家模型接管轻量路径
                    </span>
                    <ToggleSwitch
                      checked={expertConfig.autoEscalateSuffix}
                      ariaLabel="自动升配专家接管"
                      onChange={(checked) =>
                        void handlePatchExpert(
                          { autoEscalateSuffix: checked },
                          "已更新自动升配策略。",
                        )
                      }
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      独立验收方式
                    </span>
                    <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                      {(
                        [
                          { id: "command_and_review", label: "命令 + 审查" },
                          { id: "command_only", label: "仅自动命令" },
                          { id: "review_only", label: "仅审查" },
                        ] as Array<{ id: ExpertVerificationMode; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            void handlePatchExpert(
                              { verificationMode: opt.id },
                              `验收方式已设为「${opt.label}」。`,
                            )
                          }
                          className={`rounded-[7px] px-3 py-1.5 text-[12.5px] transition-all ${
                            expertConfig.verificationMode === opt.id
                              ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Concurrency, Isolation & Motion */}
                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <div className="px-4 py-3">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      并发与隔离
                    </h3>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      最大并发路径数
                    </span>
                    <NumberField
                      value={expertConfig.maxConcurrentPaths}
                      min={1}
                      max={6}
                      step={1}
                      unit="条"
                      ariaLabel="最大并发路径数"
                      className="w-32"
                      onCommit={(v) =>
                        void handlePatchExpert({ maxConcurrentPaths: v }, "已更新最大并发路径数。")
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      Git 仓库并行 Worktree 隔离
                    </span>
                    <ToggleSwitch
                      checked={expertConfig.gitWorktreeIsolation}
                      ariaLabel="Git 仓库并行 Worktree 隔离"
                      onChange={(checked) =>
                        void handlePatchExpert(
                          { gitWorktreeIsolation: checked },
                          "已更新并行隔离选项。",
                        )
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      完成后自动清理临时 Worktree
                    </span>
                    <ToggleSwitch
                      checked={expertConfig.autoCleanupWorktrees}
                      disabled={!expertConfig.gitWorktreeIsolation}
                      ariaLabel="完成后自动清理临时 Worktree"
                      onChange={(checked) =>
                        void handlePatchExpert(
                          { autoCleanupWorktrees: checked },
                          "已更新自动清理选项。",
                        )
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 min-h-16 px-4 py-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      减弱专家模式动效
                    </span>
                    <ToggleSwitch
                      checked={expertConfig.reducedMotion}
                      ariaLabel="减弱专家模式动效"
                      onChange={(checked) =>
                        void handlePatchExpert(
                          { reducedMotion: checked },
                          checked ? "已减弱专家模式动效。" : "已恢复专家模式动效。",
                        )
                      }
                    />
                  </div>
                </div>
              </section>
            )}

            {/* TAB: Memory Management */}
            {tab === "memory" && (
              <MemorySettingsTab
                models={models}
                sessions={sessions}
                activeSessionId={activeSessionId}
                liveStatus={memoryStatus}
                onFlash={flash}
              />
            )}

            {/* TAB 3: Skills & Packages */}
            {tab === "skills" && (
              <section className="space-y-6">
                <div className="space-y-3.5">
                  <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                    扩展包
                  </h2>

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={pkgSource}
                      onChange={(e) => setPkgSource(e.target.value)}
                      placeholder="npm:包名、git:仓库地址 或本地路径"
                      className="h-9 flex-1 rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={pkgBusy || !pkgSource.trim()}
                      onClick={() => void handleInstallPkg()}
                      className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" />
                      {pkgBusy ? "安装中…" : "安装"}
                    </button>
                  </div>

                  <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                    {(snapshot?.packages ?? []).length === 0 ? (
                      <div className="px-4 py-7 text-center text-[13px] text-[var(--text-muted)]">
                        暂无扩展包
                      </div>
                    ) : (
                      (snapshot?.packages ?? []).map((pkg) => (
                        <div key={pkg} className="flex items-center justify-between px-4 py-2.5 text-[13px]">
                          <span className="font-mono-code text-[var(--text-primary)] truncate">{pkg}</span>
                          <button
                            type="button"
                            disabled={pkgBusy}
                            onClick={() => void handleRemovePkg(pkg)}
                            className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)]"
                            title="移除扩展包"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                      技能
                    </h2>
                    <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11.5px] tabular-nums text-[var(--text-muted)]">
                      {skills.length}
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                    {skills.length === 0 ? (
                      <div className="px-4 py-7 text-center text-[13px] text-[var(--text-muted)]">
                        暂无技能
                      </div>
                    ) : (
                      skills.map((s) => (
                        <div key={s.filePath} className="px-4 py-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-code text-[13px] font-medium text-[var(--text-primary)]">
                              ${s.name}
                            </span>
                            <span className="text-[11.5px] text-[var(--text-faint)]">{s.source}</span>
                          </div>
                          {s.description && (
                            <p className="m-0 mt-1 text-[12.5px] text-[var(--text-secondary)]">
                              {s.description}
                            </p>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* TAB 4: MCP Servers */}
            {tab === "mcp" && (
              <section className="space-y-5">
                <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  MCP 服务
                </h2>

                <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                  {(snapshot?.mcpServers ?? []).length === 0 ? (
                    <div className="px-4 py-7 text-center text-[13px] text-[var(--text-muted)]">
                      暂无 MCP 服务
                    </div>
                  ) : (
                    (snapshot?.mcpServers ?? []).map((srv) => (
                      <div key={`${srv.scope}:${srv.name}`} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)]">{srv.name}</span>
                            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)]">
                              {srv.scope === "global" ? "全局" : "项目"} · {srv.exposure === "direct" ? "直接加载" : "按需检索"}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono-code text-[12px] text-[var(--text-muted)] truncate">
                            {srv.url || [srv.command, ...(srv.args || [])].filter(Boolean).join(" ")}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRemoveMcp(srv.name, srv.scope)}
                          className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)]"
                          title="移除 MCP 服务"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-4">
                  <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                    添加服务
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">名称</span>
                      <input
                        type="text"
                        value={mcpName}
                        onChange={(e) => setMcpName(e.target.value)}
                        placeholder="context7"
                        className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">生效范围</span>
                      <SelectDropdown
                        value={mcpScope}
                        options={[
                          { value: "global", label: "全局" },
                          { value: "project", label: "当前项目" },
                        ]}
                        onChange={(v) => setMcpScope(v as "global" | "project")}
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">加载方式</span>
                      <SelectDropdown
                        value={mcpExposure}
                        options={[
                          { value: "search", label: "按需检索" },
                          { value: "direct", label: "直接加载" },
                        ]}
                        onChange={(v) => setMcpExposure(v as "direct" | "search")}
                      />
                    </div>
                  </div>

                  <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                    {(["stdio", "http"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setMcpTransport(t)}
                        className={`rounded-[7px] px-3 py-1.5 text-[12.5px] transition-all ${
                          mcpTransport === t
                            ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {t === "stdio" ? "本地命令" : "远程网址"}
                      </button>
                    ))}
                  </div>

                  {mcpTransport === "stdio" ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <span className="block text-[12.5px] text-[var(--text-secondary)]">启动命令</span>
                        <input
                          type="text"
                          value={mcpCommand}
                          onChange={(e) => setMcpCommand(e.target.value)}
                          placeholder="npx"
                          className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono-code text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                        />
                      </div>
                      <div className="space-y-1">
                        <span className="block text-[12.5px] text-[var(--text-secondary)]">参数</span>
                        <input
                          type="text"
                          value={mcpArgs}
                          onChange={(e) => setMcpArgs(e.target.value)}
                          placeholder="-y @upstash/context7-mcp"
                          className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono-code text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">服务地址</span>
                      <input
                        type="text"
                        value={mcpUrl}
                        onChange={(e) => setMcpUrl(e.target.value)}
                        placeholder="https://example.com/mcp"
                        className="h-9 w-full rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono-code text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                      />
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleAddMcp()}
                    className="rounded-[9px] bg-[var(--accent)] px-4 py-2 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                  >
                    保存服务
                  </button>
                </div>
              </section>
            )}

            {/* TAB 5: Permissions & Subagents */}
            {tab === "permissions" && (
              <section className="space-y-5">
                <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  权限与子代理
                </h2>

                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      默认权限模式
                    </span>
                    <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                      {(
                        [
                          { id: "plan", label: "规划" },
                          { id: "regular", label: "常规" },
                          { id: "full", label: "完全权限" },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={async () => {
                            await window.euler.updateSettings({ defaultPermissionMode: m.id });
                            onPermissionModeChange(m.id);
                            await loadAll();
                            flash(`默认权限已切换为「${m.label}」。`);
                          }}
                          className={`rounded-[7px] px-3.5 py-1.5 text-[12.5px] transition-all ${
                            snapshot?.defaultPermissionMode === m.id
                              ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      运行中发送方式
                    </span>
                    <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                      {(
                        [
                          { id: "steer", label: "直接引导" },
                          { id: "followUp", label: "排队等待" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={async () => {
                            await window.euler.updateSettings({ defaultStreamingBehavior: opt.id });
                            onStreamingBehaviorChange(opt.id);
                            await loadAll();
                            flash(`运行中默认发送已切换为「${opt.label}」。`);
                          }}
                          className={`rounded-[7px] px-3.5 py-1.5 text-[12.5px] transition-all ${
                            (snapshot?.defaultStreamingBehavior ?? "steer") === opt.id
                              ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Subagent Fleet Budget */}
                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      子代理额度
                    </h3>
                    <div className="inline-flex flex-wrap rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                      {[
                        { label: "500K", value: 500_000 },
                        { label: "1M", value: 1_000_000 },
                        { label: "2M", value: 2_000_000 },
                        { label: "5M", value: 5_000_000 },
                        { label: "不限", value: 0 },
                      ].map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => setPerRunWeightedTokens(preset.value)}
                          className={`rounded-[7px] px-2.5 py-1 text-[12px] tabular-nums transition-all ${
                            perRunWeightedTokens === preset.value
                              ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        单个子代理额度（0 为不限）
                      </span>
                      <NumberField
                        value={perRunWeightedTokens}
                        min={0}
                        step={100000}
                        unit="Token"
                        ariaLabel="单个子代理额度"
                        onChange={(v) => setPerRunWeightedTokens(Math.max(0, v))}
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        单次对话总额度（0 为不限）
                      </span>
                      <NumberField
                        value={maxTokens}
                        min={0}
                        step={500000}
                        unit="Token"
                        ariaLabel="单次对话总额度"
                        onChange={(v) => setMaxTokens(Math.max(0, v))}
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        同时运行上限
                      </span>
                      <NumberField
                        value={maxConcurrent}
                        min={1}
                        max={12}
                        unit="个"
                        ariaLabel="同时运行上限"
                        onChange={(v) => setMaxConcurrent(Math.max(1, v || 4))}
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-[12.5px] text-[var(--text-secondary)]">
                        自动续跑上限
                      </span>
                      <NumberField
                        value={maxAutoRenewals}
                        min={0}
                        max={20}
                        unit="次"
                        ariaLabel="自动续跑上限"
                        onChange={(v) => setMaxAutoRenewals(Math.max(0, Math.min(20, v)))}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleSaveBudget()}
                      className="rounded-[9px] bg-[var(--accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                    >
                      保存额度
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const out = await onRunDoctor();
                        setDoctorOutput(out);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Activity className="h-3.5 w-3.5" />
                      环境自检
                    </button>
                  </div>
                  {doctorOutput && (
                    <pre className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono-code text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap">
                      {doctorOutput}
                    </pre>
                  )}
                </div>

                {/* Roles table */}
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      子代理角色
                    </h3>
                    <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11.5px] tabular-nums text-[var(--text-muted)]">
                      {roles.length}
                    </span>
                  </div>
                  <div className="overflow-hidden rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                    <table className="w-full border-collapse text-[13px]">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 text-left text-[12px] text-[var(--text-muted)]">
                          <th className="px-4 py-2.5 font-medium">角色</th>
                          <th className="px-4 py-2.5 font-medium">引擎</th>
                          <th className="px-4 py-2.5 font-medium">权限</th>
                          <th className="px-4 py-2.5 font-medium">控制方式</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]">
                        {roles.map((r) => (
                          <tr key={r.name}>
                            <td className="px-4 py-2.5 font-mono-code font-medium text-[var(--text-primary)]">{r.name}</td>
                            <td className="px-4 py-2.5 text-[var(--text-secondary)]" title={r.runner}>
                              {r.runner === "in-process" ? "内置" : r.runner === "codex-cli" ? "Codex" : r.runner === "claude-cli" ? "Claude" : r.runner}
                            </td>
                            <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                              {r.sandbox === "read-only" ? "只读" : "可写"}
                            </td>
                            <td className="px-4 py-2.5 tabular-nums text-[var(--text-secondary)]">
                              {r.maxTurns > 0 ? `${r.maxTurns} 轮` : "按额度"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>
            )}

            {/* TAB 6: Appearance & Storage */}
            {tab === "appearance" && (
              <section className="space-y-5">
                <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  外观与存储
                </h2>

                <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 flex items-center justify-between gap-4">
                  <span className="text-[13.5px] font-medium text-[var(--text-primary)]">主题</span>
                  <div className="inline-flex rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
                    {(
                      [
                        { id: "light", label: "浅色" },
                        { id: "dark", label: "深色" },
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={async () => {
                          await window.euler.updateSettings({ theme: t.id });
                          onThemeChange(t.id);
                          await loadAll();
                        }}
                        className={`rounded-[7px] px-4 py-1.5 text-[12.5px] transition-all ${
                          snapshot?.theme === t.id
                            ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                {onOpenOnboarding && (
                  <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
                    <span className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      首次引导与数据导入
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="settings-open-onboarding"
                        onClick={() => onOpenOnboarding(1)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        打开引导向导
                      </button>
                      <button
                        type="button"
                        data-testid="settings-open-migration"
                        onClick={() => onOpenOnboarding(3)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--accent-soft)] px-3 text-[12.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-[var(--accent-ink)]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        导入三方会话与技能
                      </button>
                    </div>
                  </div>
                )}

                {snapshot && (
                  <div className="space-y-2.5">
                    <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
                      存储路径
                    </h3>
                    <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] overflow-hidden">
                      {Object.entries(snapshot.storagePaths).map(([k, v]) => (
                        <div key={k} className="flex items-center justify-between gap-4 px-4 py-2.5">
                          <span className="text-[var(--text-secondary)] shrink-0">
                            {STORAGE_LABELS[k] || k}
                          </span>
                          <span className="font-mono-code text-[12.5px] text-[var(--text-primary)] truncate" title={v}>
                            {v}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-4 text-[12px] text-[var(--text-muted)]">
                  <div className="flex items-center gap-2">
                    <EulerLogo size={18} />
                    <span className="font-medium text-[var(--text-secondary)]">Euler</span>
                  </div>
                  <EulerIdentityFormula align="left" compact />
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
