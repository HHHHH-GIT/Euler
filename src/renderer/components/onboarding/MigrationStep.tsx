import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Blocks,
  Check,
  CheckCircle2,
  FolderOpen,
  Loader2,
  MessageSquare,
  Plug,
  RefreshCw,
  Search,
} from "lucide-react";
import type {
  DetectedMigrationSource,
  MigrationExecuteResult,
  MigrationScanResult,
  MigrationSourceId,
} from "@shared/ipc";
import { ProviderIcon } from "../ProviderIcons";
import { ToggleSwitch } from "../ui/Controls";

export interface MigrationStepProps {
  onBack: () => void;
  onComplete: () => Promise<void>;
  onSkip: () => Promise<void>;
}

type Phase = "select" | "confirm" | "running" | "done";
type ReviewTab = "sessions" | "skills" | "mcp";

const SOURCE_ICON_ID: Record<MigrationSourceId, string> = {
  claude: "anthropic",
  antigravity: "google",
  codex: "openai",
};

const SOURCE_SHORT_LABEL: Record<MigrationSourceId, string> = {
  claude: "Claude Code",
  antigravity: "Antigravity",
  codex: "Codex",
};

const RESOLVED_VIA_LABEL: Record<DetectedMigrationSource["resolvedVia"], string> = {
  env: "环境变量",
  junction: "目录联接",
  default: "默认目录",
  manual: "手动指定",
  none: "未检测到",
};

function formatDateShort(ts: number): string {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return "";
  }
}

export function MigrationStep({ onBack, onComplete, onSkip }: MigrationStepProps) {
  const [phase, setPhase] = useState<Phase>("select");
  const [detecting, setDetecting] = useState(true);
  const [sources, setSources] = useState<DetectedMigrationSource[]>([]);
  const [overrides, setOverrides] = useState<Partial<Record<MigrationSourceId, string>>>({});
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<MigrationSourceId>>(new Set());

  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<MigrationScanResult | null>(null);
  const [reviewTab, setReviewTab] = useState<ReviewTab>("sessions");
  const [searchQuery, setSearchQuery] = useState("");
  const [checkedSessions, setCheckedSessions] = useState<Set<string>>(new Set());
  const [checkedSkills, setCheckedSkills] = useState<Set<string>>(new Set());
  const [checkedMcp, setCheckedMcp] = useState<Set<string>>(new Set());
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [execResult, setExecResult] = useState<MigrationExecuteResult | null>(null);
  const [finishing, setFinishing] = useState(false);

  const runDetection = async (nextOverrides: Partial<Record<MigrationSourceId, string>>) => {
    setDetecting(true);
    setErrorMsg(null);
    try {
      const list = await window.piDesktop.detectMigrationSources(nextOverrides);
      setSources(list);
      setSelectedSourceIds((prev) => {
        if (prev.size > 0) {
          // Keep existing selection for still-detected sources
          const next = new Set<MigrationSourceId>();
          for (const item of list) {
            if (item.detected && (prev.has(item.id) || nextOverrides[item.id])) {
              next.add(item.id);
            }
          }
          return next;
        }
        return new Set(
          list
            .filter((s) => s.detected && s.sessionCount + s.skillCount + s.mcpCount > 0)
            .map((s) => s.id),
        );
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    void runDetection({});
  }, []);

  const handleChangeDir = async (id: MigrationSourceId) => {
    const picked = await window.piDesktop.pickDirectory(`选择 ${SOURCE_SHORT_LABEL[id]} 数据目录`);
    if (!picked) return;
    const nextOverrides = { ...overrides, [id]: picked };
    setOverrides(nextOverrides);
    await runDetection(nextOverrides);
  };

  const toggleSource = (id: MigrationSourceId) => {
    const src = sources.find((s) => s.id === id);
    if (!src?.detected) return;
    setSelectedSourceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const activeSelectedSources = useMemo(
    () =>
      sources
        .filter((s) => selectedSourceIds.has(s.id) && s.detected && s.rootPath)
        .map((s) => ({ id: s.id, rootPath: s.rootPath! })),
    [sources, selectedSourceIds],
  );

  const handleScanSelected = async () => {
    if (activeSelectedSources.length === 0) return;
    setScanning(true);
    setErrorMsg(null);
    try {
      const res = await window.piDesktop.scanMigrationItems(activeSelectedSources);
      setScanResult(res);
      setSearchQuery("");
      // Default checked: non-duplicate sessions, non-conflict skills & MCP
      setCheckedSessions(new Set(res.sessions.filter((s) => !s.alreadyImported).map((s) => s.uid)));
      setCheckedSkills(new Set(res.skills.filter((s) => !s.conflict).map((s) => s.uid)));
      setCheckedMcp(new Set(res.mcpServers.filter((m) => !m.conflict).map((m) => m.uid)));
      if (res.sessions.length > 0) setReviewTab("sessions");
      else if (res.skills.length > 0) setReviewTab("skills");
      else setReviewTab("mcp");
      setPhase("confirm");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const totalChecked = checkedSessions.size + checkedSkills.size + checkedMcp.size;

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = scanResult?.sessions ?? [];
    if (!q) return list;
    return list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.cwd?.toLowerCase().includes(q) ?? false) ||
        s.source.toLowerCase().includes(q),
    );
  }, [scanResult, searchQuery]);

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = scanResult?.skills ?? [];
    if (!q) return list;
    return list.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [scanResult, searchQuery]);

  const filteredMcp = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = scanResult?.mcpServers ?? [];
    if (!q) return list;
    return list.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.command?.toLowerCase().includes(q) ?? false) ||
        (m.url?.toLowerCase().includes(q) ?? false),
    );
  }, [scanResult, searchQuery]);

  const toggleAllCurrentTab = (selectAll: boolean) => {
    if (reviewTab === "sessions") {
      setCheckedSessions((prev) => {
        const next = new Set(prev);
        for (const item of filteredSessions) {
          if (selectAll) next.add(item.uid);
          else next.delete(item.uid);
        }
        return next;
      });
    } else if (reviewTab === "skills") {
      setCheckedSkills((prev) => {
        const next = new Set(prev);
        for (const item of filteredSkills) {
          if (selectAll) next.add(item.uid);
          else next.delete(item.uid);
        }
        return next;
      });
    } else {
      setCheckedMcp((prev) => {
        const next = new Set(prev);
        for (const item of filteredMcp) {
          if (selectAll) next.add(item.uid);
          else next.delete(item.uid);
        }
        return next;
      });
    }
  };

  const handleExecuteMigration = async () => {
    if (totalChecked === 0) return;
    setPhase("running");
    setErrorMsg(null);
    try {
      const res = await window.piDesktop.executeMigration({
        sources: activeSelectedSources,
        sessionUids: [...checkedSessions],
        skillUids: [...checkedSkills],
        mcpUids: [...checkedMcp],
        overwriteConflicts,
      });
      setExecResult(res);
      setPhase("done");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setPhase("confirm");
    }
  };

  const handleFinish = async () => {
    setFinishing(true);
    try {
      await onComplete();
    } finally {
      setFinishing(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-[820px] flex-col justify-between px-6 pb-8 pt-2">
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {errorMsg && (
          <div className="mb-4 flex items-center gap-2 rounded-[11px] border border-[var(--status-err)]/25 bg-[var(--status-err-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--status-err)]">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* PHASE 3A: DETECT & MULTI-SELECT SOURCES */}
        {phase === "select" && (
          <div className="space-y-5 pt-2">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h1 className="m-0 text-[24px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  导入已有会话与技能
                </h1>
                <p className="m-0 mt-1.5 text-[13px] text-[var(--text-secondary)]">
                  自动读取本机环境变量与工具目录，纯本地程序化转换（不消耗模型额度），迁移前可逐项确认。
                </p>
              </div>
              <button
                type="button"
                disabled={detecting}
                onClick={() => void runDetection(overrides)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)]/80 px-3 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`} />
                重新检测
              </button>
            </div>

            {detecting ? (
              <div className="flex items-center justify-center py-16 text-[13px] text-[var(--text-muted)]">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                正在检测 Claude Code、Antigravity 与 Codex 数据目录…
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                {sources.map((src) => {
                  const selected = selectedSourceIds.has(src.id);
                  const totalItems = src.sessionCount + src.skillCount + src.mcpCount;
                  return (
                    <div
                      key={src.id}
                      data-testid={`migration-source-${src.id}`}
                      onClick={() => toggleSource(src.id)}
                      className={`flex flex-col justify-between rounded-[16px] border p-4 transition-all ${
                        !src.detected
                          ? "cursor-default border-[var(--border-subtle)] bg-[var(--bg-surface)]/65 opacity-75"
                          : selected
                            ? "cursor-pointer border-[var(--accent)] bg-[var(--bg-surface)] shadow-[0_8px_24px_rgba(37,99,235,0.1)]"
                            : "cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-[var(--bg-subtle)]">
                            <ProviderIcon providerId={SOURCE_ICON_ID[src.id]} size={21} />
                          </div>
                          {src.detected ? (
                            <span
                              className={`flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                                selected
                                  ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                                  : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                              }`}
                            >
                              {selected && <Check className="h-3 w-3" />}
                            </span>
                          ) : (
                            <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-faint)]">
                              未发现
                            </span>
                          )}
                        </div>

                        <div className="mt-3.5 flex items-center gap-2">
                          <span className="text-[15px] font-semibold text-[var(--text-primary)]">{src.label}</span>
                          {src.detected && (
                            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                              {RESOLVED_VIA_LABEL[src.resolvedVia]}
                            </span>
                          )}
                        </div>

                        <div
                          className="mt-1.5 truncate font-mono-code text-[11px] text-[var(--text-muted)]"
                          title={src.rootPath || undefined}
                        >
                          {src.rootPath || "未检测到默认安装路径"}
                        </div>

                        {src.detected && (
                          <div className="mt-3 flex flex-wrap gap-1.5 text-[11.5px]">
                            <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 tabular-nums text-[var(--text-secondary)]">
                              {src.sessionCount} 会话
                            </span>
                            <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 tabular-nums text-[var(--text-secondary)]">
                              {src.skillCount} 技能
                            </span>
                            <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 tabular-nums text-[var(--text-secondary)]">
                              {src.mcpCount} MCP
                            </span>
                          </div>
                        )}

                        {src.detected && totalItems === 0 && (
                          <div className="mt-2 text-[11.5px] text-[var(--text-faint)]">目录中暂无可导入内容</div>
                        )}
                      </div>

                      <div className="mt-4 border-t border-[var(--border-subtle)] pt-2.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleChangeDir(src.id);
                          }}
                          className="inline-flex items-center gap-1 text-[12px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          {src.detected ? "更改目录" : "手动指定目录"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* PHASE 3B: FINE-GRAINED CHECKBOX CONFIRMATION */}
        {phase === "confirm" && scanResult && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="m-0 text-[20px] font-semibold text-[var(--text-primary)]">确认要迁移的内容</h2>
                <p className="m-0 mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  勾选需要导入的会话、技能与 MCP 服务，源工具原有数据不会被修改。
                </p>
              </div>
              <div className="flex items-center gap-2.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-3 py-1.5">
                <span className="text-[12px] text-[var(--text-secondary)]">覆盖同名项</span>
                <ToggleSwitch
                  checked={overwriteConflicts}
                  ariaLabel="覆盖同名项"
                  onChange={setOverwriteConflicts}
                />
              </div>
            </div>

            {/* Category Tabs + Search */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="inline-flex rounded-[10px] bg-[var(--bg-subtle)] p-0.5">
                {(
                  [
                    {
                      id: "sessions",
                      label: "会话历史",
                      icon: <MessageSquare className="h-3.5 w-3.5" />,
                      selected: checkedSessions.size,
                      total: scanResult.sessions.length,
                    },
                    {
                      id: "skills",
                      label: "技能 Skill",
                      icon: <Blocks className="h-3.5 w-3.5" />,
                      selected: checkedSkills.size,
                      total: scanResult.skills.length,
                    },
                    {
                      id: "mcp",
                      label: "MCP 服务",
                      icon: <Plug className="h-3.5 w-3.5" />,
                      selected: checkedMcp.size,
                      total: scanResult.mcpServers.length,
                    },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    data-testid={`migration-tab-${t.id}`}
                    onClick={() => setReviewTab(t.id)}
                    className={`inline-flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[12.5px] transition-all ${
                      reviewTab === t.id
                        ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {t.icon}
                    <span>{t.label}</span>
                    <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.2 text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {t.selected}/{t.total}
                    </span>
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative w-48">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="筛选关键词…"
                    className="h-8 w-full rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-2.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => toggleAllCurrentTab(true)}
                  className="text-[12px] text-[var(--accent)] hover:underline"
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => toggleAllCurrentTab(false)}
                  className="text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
              </div>
            </div>

            {/* Review List Container */}
            <div className="max-h-[calc(100vh-340px)] min-h-[260px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95">
              {reviewTab === "sessions" && (
                filteredSessions.length === 0 ? (
                  <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">没有匹配的会话记录</div>
                ) : (
                  filteredSessions.map((item) => {
                    const checked = checkedSessions.has(item.uid);
                    return (
                      <label
                        key={item.uid}
                        className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-[var(--bg-hover)]/60"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            setCheckedSessions((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.uid)) next.delete(item.uid);
                              else next.add(item.uid);
                              return next;
                            });
                          }}
                          className="sr-only"
                        />
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                            checked
                              ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                              : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                              {item.title}
                            </span>
                            <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {SOURCE_SHORT_LABEL[item.source]}
                            </span>
                            {item.alreadyImported && (
                              <span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10.5px] text-amber-600 dark:text-amber-400">
                                已导入
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                            <span className="truncate font-mono-code max-w-[360px]" title={item.targetWorkspace}>
                              {item.cwdExists ? item.cwd : `默认工作区（原目录不可用）`}
                            </span>
                            <span className="tabular-nums">{item.messageCount} 条对话</span>
                            <span className="tabular-nums">{formatDateShort(item.updatedAt)}</span>
                          </div>
                        </div>
                      </label>
                    );
                  })
                )
              )}

              {reviewTab === "skills" && (
                filteredSkills.length === 0 ? (
                  <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">没有匹配的技能目录</div>
                ) : (
                  filteredSkills.map((item) => {
                    const checked = checkedSkills.has(item.uid);
                    return (
                      <label
                        key={item.uid}
                        className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-[var(--bg-hover)]/60"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            setCheckedSkills((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.uid)) next.delete(item.uid);
                              else next.add(item.uid);
                              return next;
                            });
                          }}
                          className="sr-only"
                        />
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                            checked
                              ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                              : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono-code text-[13px] font-medium text-[var(--text-primary)]">
                              ${item.name}
                            </span>
                            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {SOURCE_SHORT_LABEL[item.source]}
                            </span>
                            <span className="text-[11px] tabular-nums text-[var(--text-faint)]">
                              {item.fileCount} 个文件
                            </span>
                            {item.conflict && (
                              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10.5px] text-amber-600 dark:text-amber-400">
                                {overwriteConflicts ? "将覆盖" : "已存在·跳过"}
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <div className="mt-0.5 line-clamp-1 text-[12px] text-[var(--text-secondary)]">
                              {item.description}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })
                )
              )}

              {reviewTab === "mcp" && (
                filteredMcp.length === 0 ? (
                  <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">没有可迁移的通用 MCP 服务</div>
                ) : (
                  filteredMcp.map((item) => {
                    const checked = checkedMcp.has(item.uid);
                    return (
                      <label
                        key={item.uid}
                        className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-[var(--bg-hover)]/60"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            setCheckedMcp((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.uid)) next.delete(item.uid);
                              else next.add(item.uid);
                              return next;
                            });
                          }}
                          className="sr-only"
                        />
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                            checked
                              ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                              : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[13px] font-medium text-[var(--text-primary)]">{item.name}</span>
                            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {SOURCE_SHORT_LABEL[item.source]} · {item.transport === "http" ? "远程 HTTP" : "本地命令"}
                            </span>
                            {item.conflict && (
                              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10.5px] text-amber-600 dark:text-amber-400">
                                {overwriteConflicts ? "将覆盖" : "已存在·跳过"}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono-code text-[11.5px] text-[var(--text-muted)]">
                            {item.url || [item.command, ...(item.args || [])].filter(Boolean).join(" ")}
                          </div>
                        </div>
                      </label>
                    );
                  })
                )
              )}
            </div>

            {reviewTab === "mcp" && scanResult.filteredInternalMcpCount > 0 && (
              <div className="text-[11.5px] text-[var(--text-muted)]">
                已自动过滤 {scanResult.filteredInternalMcpCount} 个 Codex 内部专用服务，仅保留通用 MCP 服务。
              </div>
            )}
          </div>
        )}

        {/* PHASE 3C: RUNNING */}
        {phase === "running" && (
          <div className="flex flex-col items-center justify-center py-20 text-center">
            <Loader2 className="h-9 w-9 animate-spin text-[var(--accent)]" />
            <h2 className="m-0 mt-4 text-[18px] font-semibold text-[var(--text-primary)]">
              正在进行本地无感迁移…
            </h2>
            <p className="m-0 mt-1.5 text-[13px] text-[var(--text-secondary)]">
              正在转换会话格式并拷贝所选技能与 MCP 配置，全程无需 AI 介入。
            </p>
          </div>
        )}

        {/* PHASE 3D: DONE */}
        {phase === "done" && execResult && (
          <div className="mx-auto max-w-[540px] space-y-5 pt-6">
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--status-ok-soft)] text-[var(--status-ok)]">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <div>
                <h2 className="m-0 text-[21px] font-semibold text-[var(--text-primary)]">迁移完成</h2>
                <p className="m-0 mt-0.5 text-[13px] text-[var(--text-secondary)]">
                  所有选中内容已转换并接入 Pi Desktop，可立即在工作台中查看和续聊。
                </p>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-3.5 text-center">
                <div className="text-[22px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {execResult.importedSessions}
                </div>
                <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                  已导入会话{execResult.skippedSessions > 0 ? `（跳过 ${execResult.skippedSessions}）` : ""}
                </div>
              </div>
              <div className="rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-3.5 text-center">
                <div className="text-[22px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {execResult.importedSkills}
                </div>
                <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                  已导入技能{execResult.skippedSkills > 0 ? `（跳过 ${execResult.skippedSkills}）` : ""}
                </div>
              </div>
              <div className="rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-3.5 text-center">
                <div className="text-[22px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {execResult.importedMcp}
                </div>
                <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                  已导入 MCP{execResult.skippedMcp > 0 ? `（跳过 ${execResult.skippedMcp}）` : ""}
                </div>
              </div>
            </div>

            {execResult.registeredWorkspaces.length > 0 && (
              <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-3.5 py-2.5 text-[12px] text-[var(--text-secondary)]">
                已自动关联 {execResult.registeredWorkspaces.length} 个原有项目目录到左侧工作区列表。
              </div>
            )}

            {execResult.errors.length > 0 && (
              <div className="rounded-[12px] border border-[var(--status-err)]/25 bg-[var(--status-err-soft)] p-3 text-[12px] text-[var(--status-err)] space-y-1">
                {execResult.errors.slice(0, 5).map((e, i) => (
                  <div key={i}>{e}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Bar */}
      <div className="mt-4 flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/70 pt-4">
        {phase === "select" && (
          <>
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
                data-testid="migration-skip"
                onClick={() => void onSkip()}
                className="h-9 rounded-[9px] px-3 text-[13px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                跳过，直接开始使用
              </button>
              <button
                type="button"
                data-testid="migration-scan-btn"
                disabled={scanning || activeSelectedSources.length === 0}
                onClick={() => void handleScanSelected()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                扫描并确认清单
              </button>
            </div>
          </>
        )}

        {phase === "confirm" && (
          <>
            <button
              type="button"
              onClick={() => setPhase("select")}
              className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)]/80 px-3.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              重选工具
            </button>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => void onSkip()}
                className="h-9 rounded-[9px] px-3 text-[13px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                跳过
              </button>
              <button
                type="button"
                data-testid="migration-execute-btn"
                disabled={totalChecked === 0}
                onClick={() => void handleExecuteMigration()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                开始无感迁移（{totalChecked} 项）
              </button>
            </div>
          </>
        )}

        {phase === "running" && <div />}

        {phase === "done" && (
          <>
            <div />
            <button
              type="button"
              data-testid="migration-finish-btn"
              disabled={finishing}
              onClick={() => void handleFinish()}
              className="inline-flex h-9 items-center gap-1.5 rounded-[9px] bg-[var(--accent)] px-6 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {finishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              完成并进入工作台
            </button>
          </>
        )}
      </div>
    </div>
  );
}
