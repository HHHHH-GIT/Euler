import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  MemoryConfigDto,
  MemoryDashboardState,
  MemoryPipelineStatus,
  ModelItem,
  SessionSummary,
} from "@shared/ipc";
import { formatRelativeTime } from "@renderer/utils/format";
import { NumberField, SelectDropdown, ToggleSwitch } from "./ui/Controls";

export interface MemorySettingsTabProps {
  models: ModelItem[];
  sessions: SessionSummary[];
  activeSessionId: string;
  liveStatus: MemoryPipelineStatus | null;
  onFlash: (msg: string, isError?: boolean) => void;
}

type ContentPaneTab = "overview" | "notes" | "history";
type HistoryFilterTab = "summaries" | "privacy";

const SUMMARY_SOFT_LIMIT_BYTES = 10_000;

const SECTION_TITLE_MAP: Record<string, string> = {
  "user profile": "个人画像",
  "user preferences": "长期偏好",
  "general tips": "协作经验",
  "what's in memory": "已关联的项目与话题",
  "older memory topics": "更早的历史话题",
};

function formatZhRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return formatRelativeTime(ts);
}

function UnitNumberField({
  label,
  unit,
  value,
  min,
  max,
  onCommit,
}: {
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  onCommit: (next: number) => void;
}) {
  return (
    <div className="space-y-1">
      <span className="block text-[12.5px] font-medium text-[var(--text-secondary)]">{label}</span>
      <NumberField
        value={value}
        min={min}
        max={max}
        unit={unit}
        ariaLabel={label}
        onCommit={onCommit}
      />
    </div>
  );
}

// =========================================================================
// Friendly Read-Mode Renderer for memory_summary.md (Hides raw `v1` header)
// =========================================================================

function renderInlineSpans(text: string): React.ReactNode[] {
  const tokens = text.split(/(\[ad-hoc note\]|`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, idx) => {
    if (!tok) return null;
    if (tok === "[ad-hoc note]") {
      return (
        <span
          key={idx}
          className="mx-1 inline-flex items-center rounded-[5px] bg-[var(--accent-soft)] px-1.5 py-[1px] text-[11px] font-medium text-[var(--accent)] align-baseline"
        >
          手动规则
        </span>
      );
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code
          key={idx}
          className="mx-0.5 rounded-[5px] bg-[var(--bg-subtle)] px-1.5 py-[1px] font-mono-code text-[12px] text-[var(--text-primary)]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--text-primary)]">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{tok}</React.Fragment>;
  });
}

function FriendlySummaryReader({ markdown }: { markdown: string }) {
  const blocks = useMemo(() => {
    const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
    // Drop internal `v1` protocol marker line for human reading
    const startIdx = rawLines.length > 0 && rawLines[0].trim() === "v1" ? 1 : 0;
    const lines = rawLines.slice(startIdx);

    type Section = { title: string; rawTitle: string; lines: string[] };
    const sections: Section[] = [];
    let current: Section | null = null;

    for (const line of lines) {
      const h2 = /^##\s+(.+)$/.exec(line.trim());
      if (h2) {
        const rawTitle = h2[1].trim();
        const mapped = SECTION_TITLE_MAP[rawTitle.toLowerCase()] ?? rawTitle;
        current = { title: mapped, rawTitle, lines: [] };
        sections.push(current);
      } else {
        if (!current) {
          if (!line.trim()) continue;
          current = { title: "摘要内容", rawTitle: "", lines: [] };
          sections.push(current);
        }
        current.lines.push(line);
      }
    }
    return sections.filter((s) => s.lines.some((l) => l.trim().length > 0));
  }, [markdown]);

  if (blocks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-14 px-6 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)]">
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="mt-3 text-[13.5px] font-medium text-[var(--text-secondary)]">
          暂无记忆总览
        </div>
      </div>
    );
  }

  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      {blocks.map((sec, sIdx) => (
        <div key={`${sec.title}-${sIdx}`} className="px-5 py-4 space-y-2.5">
          <div className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            {sec.title}
          </div>
          <div className="space-y-1.5 text-[13px] leading-[1.65] text-[var(--text-secondary)]">
            {sec.lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) return null;

              const h3 = /^###\s+(.+)$/.exec(trimmed);
              if (h3) {
                const label = SECTION_TITLE_MAP[h3[1].trim().toLowerCase()] ?? h3[1].trim();
                return (
                  <div
                    key={lIdx}
                    className="pt-2 first:pt-0 text-[12.5px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]/70 shrink-0" />
                    <span className="truncate">{label}</span>
                  </div>
                );
              }

              const h4 = /^####\s+(.+)$/.exec(trimmed);
              if (h4) {
                return (
                  <div
                    key={lIdx}
                    className="pt-1 text-[11.5px] font-medium text-[var(--text-faint)] tabular-nums"
                  >
                    {h4[1].trim()}
                  </div>
                );
              }

              const nestedBullet = /^(\s{2,})[-*]\s+(.+)$/.exec(line);
              if (nestedBullet) {
                return (
                  <div key={lIdx} className="pl-6 flex items-start gap-2 text-[12.5px] text-[var(--text-muted)]">
                    <span className="mt-[9px] h-1 w-1 rounded-full bg-[var(--border-strong)] shrink-0" />
                    <span className="min-w-0 break-words">{renderInlineSpans(nestedBullet[2])}</span>
                  </div>
                );
              }

              const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
              if (bullet) {
                // Make `rollout_summaries/xxx.md — desc; thread_id=...` cleaner for humans
                const cleaned = bullet[1]
                  .replace(/[;；]\s*thread_id=[A-Za-z0-9_-]+/g, "")
                  .replace(/^rollout_summaries\/([^\s—]+)\s*[—-]\s*/, "");
                return (
                  <div key={lIdx} className="pl-1 flex items-start gap-2.5">
                    <span className="mt-[9px] h-1.5 w-1.5 rounded-full bg-[var(--text-faint)] shrink-0" />
                    <span className="min-w-0 break-words">{renderInlineSpans(cleaned)}</span>
                  </div>
                );
              }

              return (
                <p key={lIdx} className="m-0 break-words">
                  {renderInlineSpans(trimmed)}
                </p>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// =========================================================================
// Main Component
// =========================================================================

export function MemorySettingsTab({
  models,
  sessions,
  activeSessionId,
  liveStatus,
  onFlash,
}: MemorySettingsTabProps) {
  const [data, setData] = useState<MemoryDashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningNow, setRunningNow] = useState(false);
  const [savingSummary, setSavingSummary] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  // Navigation & progressive disclosure states
  const [contentTab, setContentTab] = useState<ContentPaneTab>("overview");
  const [historyFilter, setHistoryFilter] = useState<HistoryFilterTab>("summaries");
  const [editingSummary, setEditingSummary] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Local editable states
  const [summaryDraft, setSummaryDraft] = useState("");
  const [summaryDirty, setSummaryDirty] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [expandedSummaryId, setExpandedSummaryId] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    try {
      const next = await window.piDesktop.getMemoryState();
      setData(next);
      setSummaryDraft((prev) => (summaryDirty ? prev : next.summaryMarkdown));
    } catch (err) {
      onFlash(err instanceof Error ? err.message : "加载记忆状态失败。", true);
    } finally {
      setLoading(false);
    }
  }, [onFlash, summaryDirty]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useEffect(() => {
    if (!liveStatus) return;
    setData((prev) => (prev ? { ...prev, status: liveStatus } : prev));
    if (!liveStatus.running) {
      void window.piDesktop
        .getMemoryState()
        .then((next) => {
          setData(next);
          if (!summaryDirty) setSummaryDraft(next.summaryMarkdown);
        })
        .catch(() => undefined);
    }
  }, [liveStatus, summaryDirty]);

  const updateCfg = async (patch: Partial<MemoryConfigDto>, toastText?: string) => {
    try {
      const next = await window.piDesktop.updateMemoryConfig(patch);
      setData(next);
      if (toastText) onFlash(toastText);
    } catch (err) {
      onFlash(err instanceof Error ? err.message : "更新记忆设置失败。", true);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const res = await window.piDesktop.runMemoryPipelineNow();
      if (res.state) {
        setData(res.state);
        if (!summaryDirty) setSummaryDraft(res.state.summaryMarkdown);
      }
      if (!res.ok) onFlash(res.error || res.message || "记忆整理失败。", true);
      else onFlash(res.message || "记忆整理已完成。");
    } catch (err) {
      onFlash(err instanceof Error ? err.message : "记忆整理失败。", true);
    } finally {
      setRunningNow(false);
    }
  };

  const handleSaveSummary = async () => {
    setSavingSummary(true);
    try {
      const res = await window.piDesktop.saveMemorySummary(summaryDraft);
      if (!res.ok) {
        onFlash(res.error || "保存记忆总览失败。", true);
      } else if (res.state) {
        setData(res.state);
        setSummaryDraft(res.state.summaryMarkdown);
        setSummaryDirty(false);
        setEditingSummary(false);
        onFlash("已保存记忆总览。");
      }
    } finally {
      setSavingSummary(false);
    }
  };

  const handleCancelEditSummary = () => {
    setSummaryDraft(data?.summaryMarkdown ?? "");
    setSummaryDirty(false);
    setEditingSummary(false);
  };

  const handleAddNote = async () => {
    const title = noteTitle.trim();
    const content = noteContent.trim();
    if (!content) {
      onFlash("请输入要记住或忘掉的规则内容。", true);
      return;
    }
    setAddingNote(true);
    try {
      const res = await window.piDesktop.addMemoryNote(title || content.slice(0, 24), content);
      if (!res.ok) {
        onFlash(res.error || "添加规则失败。", true);
      } else if (res.state) {
        setData(res.state);
        setNoteTitle("");
        setNoteContent("");
        onFlash("已添加手动规则，整理后将并入记忆总览。");
      }
    } finally {
      setAddingNote(false);
    }
  };

  const handleDeleteNote = async (fileName: string) => {
    const res = await window.piDesktop.deleteMemoryNote(fileName);
    if (!res.ok) onFlash(res.error || "删除规则失败。", true);
    else if (res.state) {
      setData(res.state);
      onFlash("已删除该条规则。");
    }
  };

  const handleDeleteSummary = async (threadId: string) => {
    const res = await window.piDesktop.deleteMemorySummaryEntry(threadId);
    if (!res.ok) onFlash(res.error || "删除记录失败。", true);
    else if (res.state) {
      setData(res.state);
      onFlash("已移除该对话记录，下次整理将同步更新总览。");
    }
  };

  const handleToggleExclude = async (sessionId: string, currentlyExcluded: boolean) => {
    const next = await window.piDesktop.toggleSessionMemoryExcluded(sessionId, !currentlyExcluded);
    setData(next);
    onFlash(!currentlyExcluded ? "已将该对话排除在记忆之外。" : "已恢复该对话参与记忆。");
  };

  const handleDismissError = async () => {
    setData((prev) =>
      prev ? { ...prev, status: { ...prev.status, lastError: undefined } } : prev,
    );
    try {
      const next = await window.piDesktop.dismissMemoryError();
      setData(next);
    } catch {
      // Already dismissed locally
    }
  };

  const handleResetAll = async () => {
    const res = await window.piDesktop.resetAllMemories();
    setConfirmReset(false);
    if (!res.ok) onFlash(res.error || "清空记忆失败。", true);
    else if (res.state) {
      setData(res.state);
      setSummaryDraft("");
      setSummaryDirty(false);
      setEditingSummary(false);
      onFlash("已清空全部记忆内容。");
    }
  };

  if (loading || !data) {
    return <div className="py-16 text-center text-[13px] text-[var(--text-muted)]">正在加载记忆…</div>;
  }

  const cfg = data.config;
  const st = data.status;
  const isBusy = runningNow || st.running;
  const currentBytes = editingSummary
    ? new TextEncoder().encode(summaryDraft).length
    : data.summaryBytes;
  const summaryRatio = Math.min(100, Math.round((currentBytes / SUMMARY_SOFT_LIMIT_BYTES) * 100));
  const configuredModels = models.filter((m) => m.available);
  const excludedSet = new Set(cfg.excludedSessionIds);
  const recentSessions = sessions.slice(0, 16);

  const stageLabel =
    st.stage === "phase1"
      ? "正在提炼对话…"
      : st.stage === "phase2"
        ? "正在归并总览…"
        : "正在整理…";

  return (
    <section data-testid="memory-settings-tab" className="space-y-5">
      {/* Top Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="m-0 text-[18px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
          记忆
        </h2>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void window.piDesktop.revealInExplorer(data.memoryRoot)}
            title={data.memoryRoot}
            className="inline-flex items-center gap-1.5 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>打开目录</span>
          </button>
          <button
            type="button"
            data-testid="run-memory-pipeline-btn"
            disabled={isBusy}
            onClick={() => void handleRunNow()}
            className={`inline-flex items-center gap-1.5 rounded-[8px] px-3.5 py-1.5 text-[12.5px] font-medium transition-colors ${
              isBusy
                ? "bg-[var(--bg-hover)] text-[var(--text-faint)] cursor-not-allowed"
                : "bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            }`}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? "animate-spin" : ""}`} />
            <span>{isBusy ? stageLabel : "立即整理"}</span>
          </button>
        </div>
      </div>

      {st.lastError && (
        <div
          data-testid="memory-error-banner"
          className="flex items-start justify-between gap-3 rounded-[10px] border border-[var(--status-err)]/25 bg-[var(--status-err-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--status-err)]"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span className="break-words">最近一次整理出现提示：{st.lastError}</span>
          </div>
          <button
            type="button"
            data-testid="dismiss-memory-error-btn"
            onClick={() => void handleDismissError()}
            title="关闭提示"
            aria-label="关闭提示"
            className="shrink-0 rounded-md p-0.5 text-[var(--status-err)]/75 hover:bg-[var(--status-err)]/15 hover:text-[var(--status-err)] transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Balanced 2-Column Desktop Grid (Fills full canvas cleanly without right-side void) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* ================================================================
            LEFT COLUMN (7/12): What Pi Remembers (Overview / Notes / History)
           ================================================================ */}
        <div className="xl:col-span-7 min-w-0 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
          {/* Segmented Tab Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
            <div className="inline-flex items-center rounded-[9px] bg-[var(--bg-subtle)] p-0.5">
              {(
                [
                  { id: "overview", label: "记忆总览", count: null },
                  { id: "notes", label: "手动规则", count: data.adHocNotes.length },
                  { id: "history", label: "历史记录", count: data.rolloutSummaries.length },
                ] as const
              ).map((t) => {
                const active = contentTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    data-testid={`memory-pane-tab-${t.id}`}
                    onClick={() => setContentTab(t.id)}
                    className={`inline-flex items-center gap-1.5 rounded-[7px] px-3 py-1.5 text-[12.5px] font-medium transition-all ${
                      active
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>{t.label}</span>
                    {t.count !== null && (
                      <span
                        className={`rounded-full px-1.5 py-[0.5px] text-[11px] tabular-nums ${
                          active
                            ? "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                            : "text-[var(--text-faint)]"
                        }`}
                      >
                        {t.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Contextual Right Header Action */}
            {contentTab === "overview" && (
              <div className="flex items-center gap-2">
                {!editingSummary ? (
                  <button
                    type="button"
                    data-testid="edit-memory-summary-btn"
                    onClick={() => {
                      setSummaryDraft(data.summaryMarkdown);
                      setSummaryDirty(false);
                      setEditingSummary(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    <span>编辑</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={handleCancelEditSummary}
                      className="inline-flex items-center gap-1 rounded-[7px] px-2.5 py-1 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>取消</span>
                    </button>
                    <button
                      type="button"
                      data-testid="save-memory-summary-btn"
                      disabled={savingSummary || !summaryDirty}
                      onClick={() => void handleSaveSummary()}
                      className={`inline-flex items-center gap-1 rounded-[7px] px-3 py-1 text-[12.5px] font-medium transition-colors ${
                        summaryDirty && !savingSummary
                          ? "bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                          : "bg-[var(--bg-hover)] text-[var(--text-faint)] cursor-not-allowed"
                      }`}
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>{savingSummary ? "保存中…" : "保存摘要"}</span>
                    </button>
                  </>
                )}
              </div>
            )}

            {contentTab === "history" && recentSessions.length > 0 && (
              <div className="inline-flex items-center gap-1 text-[12px]">
                <button
                  type="button"
                  onClick={() => setHistoryFilter("summaries")}
                  className={`rounded-md px-2 py-1 font-medium transition-colors ${
                    historyFilter === "summaries"
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  已整理对话
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryFilter("privacy")}
                  className={`rounded-md px-2 py-1 font-medium transition-colors ${
                    historyFilter === "privacy"
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  隐私排除
                  {cfg.excludedSessionIds.length > 0 && (
                    <span className="ml-1 tabular-nums">({cfg.excludedSessionIds.length})</span>
                  )}
                </button>
              </div>
            )}
          </div>

          {/* Pane 1: Memory Summary Overview (Clean Reader by Default, Raw Editor on Click) */}
          {contentTab === "overview" && (
            <div>
              {!editingSummary ? (
                <div className="max-h-[620px] overflow-y-auto">
                  <FriendlySummaryReader markdown={data.summaryMarkdown} />
                </div>
              ) : (
                <div className="p-4 space-y-2.5">
                  <textarea
                    data-testid="memory-summary-editor"
                    rows={20}
                    value={summaryDraft}
                    onChange={(e) => {
                      setSummaryDraft(e.target.value);
                      setSummaryDirty(true);
                    }}
                    placeholder="在这里编写助手需要长期记住的偏好与背景（Markdown 格式，建议 10 KB 以内）…"
                    className="w-full resize-y rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-code)] p-3.5 font-mono-code text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15 focus:outline-none"
                  />
                  <div className="flex justify-end text-[11.5px] tabular-nums text-[var(--text-muted)]">
                    {(currentBytes / 1024).toFixed(1)} / 10.0 KB
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Pane 2: Authoritative Manual Rules */}
          {contentTab === "notes" && (
            <div className="p-5 space-y-4">
              {/* Unified Composer Input Box */}
              <div className="rounded-[11px] border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2 space-y-2 focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent)]/15 transition-colors">
                <input
                  type="text"
                  value={noteTitle}
                  onChange={(e) => setNoteTitle(e.target.value)}
                  placeholder="主题（可选）"
                  className="w-full bg-transparent px-2 pt-1 text-[12.5px] font-medium text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
                />
                <div className="flex items-center gap-2 border-t border-[var(--border-subtle)] pt-2">
                  <input
                    type="text"
                    data-testid="memory-note-content-input"
                    value={noteContent}
                    onChange={(e) => setNoteContent(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleAddNote();
                    }}
                    placeholder="输入需要记住或忘掉的规则…"
                    className="min-w-0 flex-1 bg-transparent px-2 py-1 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="add-memory-note-btn"
                    disabled={addingNote || !noteContent.trim()}
                    onClick={() => void handleAddNote()}
                    className="inline-flex items-center gap-1 rounded-[7px] bg-[var(--accent)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-40 disabled:cursor-not-allowed shrink-0 transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>添加</span>
                  </button>
                </div>
              </div>

              {data.adHocNotes.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--border-subtle)] py-10 px-4 text-center">
                  <BookmarkPlus className="h-5 w-5 text-[var(--text-faint)]" />
                  <div className="mt-2 text-[13px] font-medium text-[var(--text-secondary)]">
                    暂无手动规则
                  </div>
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] max-h-[420px] overflow-y-auto">
                  {data.adHocNotes.map((note) => {
                    const cleanedBody = note.content
                      .replace(/^#.*\r?\n+/m, "")
                      .replace(/^-\s*recorded_at:.*\r?\n+/m, "")
                      .trim();
                    const titleMatch = /^#\s+(.+)$/m.exec(note.content);
                    const rawTitle = titleMatch ? titleMatch[1].trim() : "";
                    const bodyText = cleanedBody || note.content.trim();
                    const showSeparateTitle = Boolean(rawTitle) && rawTitle !== bodyText && !bodyText.startsWith(rawTitle);
                    return (
                      <div
                        key={note.fileName}
                        className="group flex items-start justify-between gap-3 px-4 py-3 hover:bg-[var(--bg-subtle)]/45 transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          {showSeparateTitle ? (
                            <>
                              <div className="flex items-center gap-2">
                                <span className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                                  {rawTitle}
                                </span>
                                {note.createdAt > 0 && (
                                  <span className="text-[11.5px] text-[var(--text-faint)] shrink-0">
                                    {formatZhRelativeTime(note.createdAt)}
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 mb-0 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                                {bodyText}
                              </p>
                            </>
                          ) : (
                            <div>
                              <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--text-primary)]">
                                {bodyText}
                              </p>
                              {note.createdAt > 0 && (
                                <div className="mt-1 text-[11.5px] text-[var(--text-faint)]">
                                  {formatZhRelativeTime(note.createdAt)}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteNote(note.fileName)}
                          title="删除规则"
                          className="rounded-md p-1.5 text-[var(--text-faint)] opacity-70 hover:opacity-100 hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)] shrink-0 transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Pane 3: Extracted History & Per-Session Privacy Exclusions */}
          {contentTab === "history" && (
            <div>
              {historyFilter === "summaries" ? (
                data.rolloutSummaries.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-14 px-6 text-center">
                    <History className="h-5 w-5 text-[var(--text-faint)]" />
                    <div className="mt-2.5 text-[13px] font-medium text-[var(--text-secondary)]">
                      暂无历史记录
                    </div>
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] max-h-[580px] overflow-y-auto">
                    {data.rolloutSummaries.map((item) => {
                      const isOpen = expandedSummaryId === item.threadId;
                      const folderLabel = item.cwd
                        ? item.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || item.cwd
                        : "默认工作区";
                      return (
                        <div key={item.threadId} className="px-4 py-3 hover:bg-[var(--bg-subtle)]/35 transition-colors">
                          <div className="flex items-center justify-between gap-3">
                            <button
                              type="button"
                              onClick={() => setExpandedSummaryId(isOpen ? null : item.threadId)}
                              className="min-w-0 flex-1 flex items-start gap-2.5 text-left"
                            >
                              <ChevronRight
                                className={`mt-0.5 h-4 w-4 shrink-0 text-[var(--text-faint)] transition-transform ${
                                  isOpen ? "rotate-90 text-[var(--text-secondary)]" : ""
                                }`}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[13px] font-medium text-[var(--text-primary)] truncate max-w-[360px]">
                                    {(item.slug || item.fileName).replace(/_/g, " ")}
                                  </span>
                                  {item.usageCount > 0 && (
                                    <span className="rounded-full bg-[var(--accent-soft)] px-2 py-[1px] text-[11px] font-medium tabular-nums text-[var(--accent)]">
                                      引用 {item.usageCount} 次
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
                                  <span className="truncate max-w-[200px]" title={item.cwd}>
                                    {folderLabel}
                                  </span>
                                  <span className="text-[var(--border-strong)]">·</span>
                                  <span>{formatZhRelativeTime(item.sourceUpdatedAt)}</span>
                                </div>
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteSummary(item.threadId)}
                              title="移除该对话记忆"
                              className="rounded-md p-1.5 text-[var(--text-faint)] hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)] shrink-0 transition-colors"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          {isOpen && (
                            <div className="mt-2.5 ml-6 rounded-[9px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap">
                              {item.preview}
                              {item.preview.length >= 260 ? "…" : ""}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )
              ) : (
                <div className="p-4">
                  <div className="divide-y divide-[var(--border-subtle)] rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] max-h-[500px] overflow-y-auto">
                    {recentSessions.map((s) => {
                      const excluded = excludedSet.has(s.id);
                      return (
                        <div
                          key={s.id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                              {s.name || "未命名对话"}
                            </span>
                            {s.id === activeSessionId && (
                              <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] shrink-0">
                                当前
                              </span>
                            )}
                          </div>
                          <ToggleSwitch
                            checked={!excluded}
                            ariaLabel={`切换 ${s.name || "会话"} 参与记忆`}
                            onChange={() => void handleToggleExclude(s.id, excluded)}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ================================================================
            RIGHT COLUMN (5/12): Status, Clean Switches, Model & Advanced
           ================================================================ */}
        <div className="xl:col-span-5 min-w-0 space-y-4">
          {/* Compact Unified Status Card */}
          <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 rounded-full ${
                    isBusy
                      ? "bg-[var(--status-warn)] pi-status-pulse"
                      : cfg.enabled
                        ? "bg-[var(--status-ok)]"
                        : "bg-[var(--text-faint)]"
                  }`}
                />
                <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {isBusy ? stageLabel : cfg.enabled ? "记忆已开启" : "记忆已关闭"}
                </span>
              </div>
              <div className="flex items-center gap-1 text-[12px] text-[var(--text-muted)]">
                <Clock className="h-3.5 w-3.5 text-[var(--text-faint)]" />
                <span>{st.lastRunAt ? `上次整理 ${formatZhRelativeTime(st.lastRunAt)}` : "尚未整理"}</span>
              </div>
            </div>

            {/* Clean 3-Stat Inline Strip */}
            <div className="grid grid-cols-3 divide-x divide-[var(--border-subtle)] rounded-[10px] bg-[var(--bg-subtle)]/65 py-2.5">
              <div className="px-3">
                <div className="text-[16px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {data.rolloutSummaries.length}
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">已整理对话</div>
              </div>
              <div className="px-3">
                <div className="text-[16px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {data.adHocNotes.length}
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">手动规则</div>
              </div>
              <div className="px-3">
                <div className="text-[16px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {(currentBytes / 1024).toFixed(1)}
                  <span className="ml-0.5 text-[11.5px] font-normal text-[var(--text-muted)]">KB</span>
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">记忆大小</div>
              </div>
            </div>

            {/* Sleek Capacity Meter */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="text-[var(--text-muted)]">容量</span>
                <span className="tabular-nums text-[var(--text-secondary)]">
                  {(currentBytes / 1024).toFixed(1)} / 10 KB ({summaryRatio}%)
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                <div
                  className={`h-full rounded-full transition-all ${
                    summaryRatio >= 90
                      ? "bg-[var(--status-warn)]"
                      : "bg-[var(--accent)]"
                  }`}
                  style={{ width: `${Math.max(summaryRatio, currentBytes > 0 ? 3 : 0)}%` }}
                />
              </div>
            </div>
          </div>

          {/* Primary Settings List */}
          <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <span className="text-[13.5px] font-medium text-[var(--text-primary)]">开启记忆</span>
              <ToggleSwitch
                checked={cfg.enabled}
                ariaLabel="开启记忆"
                onChange={(v) => void updateCfg({ enabled: v }, v ? "已开启记忆功能。" : "已关闭记忆功能。")}
              />
            </div>

            <div
              className={`flex items-center justify-between gap-4 px-4 py-3.5 transition-opacity ${
                cfg.enabled ? "" : "opacity-50"
              }`}
            >
              <span className="text-[13.5px] font-medium text-[var(--text-primary)]">后台自动整理</span>
              <ToggleSwitch
                checked={cfg.generateMemories}
                disabled={!cfg.enabled}
                ariaLabel="后台自动整理"
                onChange={(v) => void updateCfg({ generateMemories: v }, "已更新自动整理开关。")}
              />
            </div>

            <div
              className={`flex items-center justify-between gap-4 px-4 py-3.5 transition-opacity ${
                cfg.enabled ? "" : "opacity-50"
              }`}
            >
              <span className="text-[13.5px] font-medium text-[var(--text-primary)]">允许子代理查阅</span>
              <ToggleSwitch
                checked={cfg.subagentReadEnabled}
                disabled={!cfg.enabled}
                ariaLabel="允许子代理查阅"
                onChange={(v) => void updateCfg({ subagentReadEnabled: v }, "已更新子代理记忆权限。")}
              />
            </div>

            {/* Custom Styled Model Selector */}
            <div className={`px-4 py-3.5 space-y-2 transition-opacity ${cfg.enabled ? "" : "opacity-50"}`}>
              <span className="block text-[13.5px] font-medium text-[var(--text-primary)]">
                整理模型
              </span>
              <SelectDropdown
                testId="memory-model-select"
                value={cfg.modelSpec}
                disabled={!cfg.enabled}
                searchable
                searchPlaceholder="搜索模型…"
                showDescriptionInTrigger
                options={[
                  {
                    value: "",
                    label: "跟随当前会话模型",
                    description: "默认",
                  },
                  ...configuredModels.map((m) => ({
                    value: `${m.provider}/${m.id}`,
                    label: m.name,
                    description: `${m.provider}/${m.id}`,
                    keywords: `${m.name} ${m.provider} ${m.id}`,
                  })),
                ]}
                onChange={(spec) => void updateCfg({ modelSpec: spec }, "已更新记忆整理模型。")}
              />
            </div>
          </div>

          {/* Collapsible Advanced Settings */}
          <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <button
              type="button"
              data-testid="memory-advanced-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
              className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--bg-subtle)]/55 transition-colors"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <SlidersHorizontal className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                <span className="text-[13px] font-medium text-[var(--text-primary)]">高级设置</span>
              </div>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform ${
                  showAdvanced ? "rotate-180" : ""
                }`}
              />
            </button>

            {showAdvanced && (
              <div className="border-t border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)]">
                <div className="flex items-center justify-between gap-4 px-4 py-3">
                  <span className="text-[13px] font-medium text-[var(--text-primary)]">
                    新对话自动带上记忆
                  </span>
                  <ToggleSwitch
                    checked={cfg.useMemories}
                    disabled={!cfg.enabled}
                    ariaLabel="新对话自动带上记忆"
                    onChange={(v) => void updateCfg({ useMemories: v }, "已更新记忆载入设置。")}
                  />
                </div>

                {/* Clean 2x2 Unit Number Grid */}
                <div className="px-4 py-3.5 grid grid-cols-2 gap-3">
                  <UnitNumberField
                    label="每次最多整理"
                    unit="条"
                    value={cfg.maxRolloutsPerStartup}
                    min={1}
                    max={32}
                    onCommit={(v) => void updateCfg({ maxRolloutsPerStartup: v }, "已更新单次整理上限。")}
                  />
                  <UnitNumberField
                    label="空闲多久后整理"
                    unit="小时"
                    value={cfg.minRolloutIdleHours}
                    min={0}
                    max={72}
                    onCommit={(v) => void updateCfg({ minRolloutIdleHours: v }, "已更新空闲门槛。")}
                  />
                  <UnitNumberField
                    label="回顾最近对话"
                    unit="天"
                    value={cfg.maxRolloutAgeDays}
                    min={1}
                    max={90}
                    onCommit={(v) => void updateCfg({ maxRolloutAgeDays: v }, "已更新回顾范围。")}
                  />
                  <UnitNumberField
                    label="闲置自动清理"
                    unit="天"
                    value={cfg.maxUnusedDays}
                    min={1}
                    max={365}
                    onCommit={(v) => void updateCfg({ maxUnusedDays: v }, "已更新清理周期。")}
                  />
                </div>

                {/* Danger Zone: Reset All */}
                <div className="flex items-center justify-between gap-3 px-4 py-3 bg-[var(--bg-subtle)]/35">
                  <div className="text-[12.5px] font-medium text-[var(--text-primary)] flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5 text-[var(--status-err)]" />
                    <span>清空全部记忆</span>
                  </div>
                  {!confirmReset ? (
                    <button
                      type="button"
                      onClick={() => setConfirmReset(true)}
                      className="rounded-[7px] border border-[var(--status-err)]/35 bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--status-err)] hover:bg-[var(--status-err-soft)] shrink-0 transition-colors"
                    >
                      清空
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setConfirmReset(false)}
                        className="rounded-[7px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleResetAll()}
                        className="rounded-[7px] bg-[var(--status-err)] px-2.5 py-1 text-[12px] font-medium text-white hover:opacity-95"
                      >
                        确认清空
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
