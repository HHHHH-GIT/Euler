import {ExpertExecution,executions} from "./ExpertExecution";
import { Fold, useReadingPosition } from "../Reading";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  GitCompareArrows,
  History,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Paperclip,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import type {
  AttachmentItem,
  ChatContentBlock,
  ChatMessage,
  ChatUserPromptBlock,
  FilePreviewResult,
  HistoricalSubagentItem,
  SubagentFileArtifact,
  SubagentPreviewState,
} from "@shared/ipc";
import {
  formatCostUsd,
  formatDurationMs,
  formatExactTokens,
  formatFileSize,
  formatRelativeTime,
  formatTokens,
} from "@renderer/utils/format";
import { highlightCodeLine } from "@renderer/utils/markdown";
import { AssistantTurnView, MarkdownView } from "../MessageBlocks";
import { useMediaActions } from "../MediaViewerContext";
import { SelectDropdown, type SelectOption } from "../ui/Controls";

export interface SubagentPreviewPaneProps {
  sessionId: string;
  activeWorkspace?: string;
  subagents: SubagentPreviewState[];
  selectedAgentId: string | null;
  locator?:import("@shared/ipc").ExpertLocator; runs?:import("@shared/ipc").ExpertRunState[];
  onSelectAgent: (agentId: string, locator?:import("@shared/ipc").ExpertLocator) => void;
  onStopAgent: (agentId: string, cleanupWorktree?: boolean) => Promise<void>;
  onSendToAgent: (
    agentId: string,
    message: string,
    delivery: "steer" | "followUp",
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  onInspectWorktreeDiff: (worktreePath: string) => void;
  defaultContextWindow?: number;
}

type ViewMode = "stream" | "artifact" | "diff";

const MODE_LABELS: Record<ViewMode, string> = {
  stream: "实时流",
  artifact: "产物",
  diff: "差异",
};

function runnerDisplayLabel(runner: string): string {
  if (runner === "in-process") return "内置";
  if (runner === "codex-cli") return "Codex";
  if (runner === "claude-cli") return "Claude";
  return runner;
}

function subagentStatusDot(status: string): string {
  if (status === "running" || status === "queued") return "bg-[var(--status-warn)] pi-status-pulse";
  if (status === "budget_paused") return "bg-[var(--status-warn)]";
  if (status === "completed") return "bg-[var(--status-ok)]";
  if (status === "failed") return "bg-[var(--status-err)]";
  return "bg-[var(--text-faint)]";
}

function subagentStatusBadge(item: SubagentPreviewState["record"]): {
  badge?: string;
  badgeTone?: SelectOption["badgeTone"];
} {
  if (item.status === "running" || item.status === "queued") return { badge: "运行中", badgeTone: "warn" };
  if (item.status === "budget_paused") return { badge: "已暂停", badgeTone: "warn" };
  if (item.status === "failed") return { badge: "失败", badgeTone: "err" };
  if (item.restoredFromHistory) return { badge: "历史", badgeTone: "neutral" };
  return {};
}

function fileTypeBadge(ext: string): { label: string; color: string } {
  const e = ext.toLowerCase();
  if (e === "ts") return { label: "TS", color: "#3178c6" };
  if (e === "tsx") return { label: "TSX", color: "#0ea5e9" };
  if (e === "js" || e === "mjs" || e === "cjs") return { label: "JS", color: "#ca8a04" };
  if (e === "jsx") return { label: "JSX", color: "#06b6d4" };
  if (e === "py") return { label: "PY", color: "#d97706" };
  if (e === "json") return { label: "JSON", color: "#16a34a" };
  if (e === "md" || e === "mdx") return { label: "MD", color: "#7c3aed" };
  if (e === "css" || e === "scss") return { label: "CSS", color: "#2563eb" };
  if (e === "html") return { label: "HTML", color: "#ea580c" };
  if (e === "rs") return { label: "RS", color: "#c2410c" };
  if (e === "go") return { label: "GO", color: "#0891b2" };
  if (e === "sh" || e === "ps1" || e === "bat" || e === "cmd") return { label: "SH", color: "#4b5563" };
  return { label: (e || "FILE").slice(0, 4).toUpperCase(), color: "var(--text-muted)" };
}

function senderBadgeLabel(block: ChatUserPromptBlock): string {
  if (block.sender === "scheduler") return block.delivery === "initial" ? "任务派发" : "调度器续跑";
  if (block.delivery === "initial") return "主代理派发";
  if (block.sender === "parent") return block.delivery === "steer" ? "主代理引导" : "主代理追加";
  return block.delivery === "steer" ? "实时引导" : "用户追加";
}

function SubagentContextRing({
  record,
  contextLimit,
}: {
  record: SubagentPreviewState["record"];
  contextLimit: number;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const u = record.usage;
  const currentCtx =
    u.lastContextTokens && u.lastContextTokens > 0
      ? u.lastContextTokens
      : 0;
  if(!currentCtx || !contextLimit) return <span title="缺少上下文快照">上下文未知</span>;
  const limit = Math.max(1, contextLimit);
  const pct = Math.max(0, Math.min(100, (currentCtx / limit) * 100));
  const displayPct = Math.round(pct);

  const totalInputAll = u.inputTokens + u.cacheReadTokens;
  const cacheHitPct = totalInputAll > 0 ? Math.round((u.cacheReadTokens / totalInputAll) * 100) : null;

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - pct / 100);
  const ringStroke =
    pct >= 92 ? "var(--status-err)" : pct >= 80 ? "var(--status-warn)" : "var(--text-primary)";

  const costText =
    u.costUsd > 0 ? `${u.isEstimatedCost ? "≈" : ""}${formatCostUsd(u.costUsd)}` : u.totalTokens > 0 ? "订阅/未配单价" : "$0.00";

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={`子代理上下文：${formatTokens(currentCtx)} / ${formatTokens(limit)} (${displayPct}%)${cacheHitPct !== null ? ` · 缓存命中 ${cacheHitPct}%` : ""}`}
        className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--bg-hover)] focus:outline-none"
        style={{ transition: "background-color 150ms var(--ease-out)" }}
      >
        <svg className="h-5 w-5 -rotate-90" viewBox="0 0 22 22" aria-hidden="true">
          <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--border-default)" strokeWidth="2.4" />
          <circle
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            stroke={ringStroke}
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            style={{ transition: "stroke-dashoffset 220ms var(--ease-out), stroke 180ms var(--ease-out)" }}
          />
        </svg>
      </button>

      {open && (
        <div
          className="absolute bottom-11 right-0 z-50 w-[296px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-3.5 text-[13px]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12.5px] font-medium text-[var(--text-muted)]">子代理上下文</span>
            <span className="font-mono-code text-[12px] text-[var(--text-muted)] truncate max-w-[160px]" title={record.modelLabel}>
              {record.modelLabel || record.runner}
            </span>
          </div>

          <div className="mb-2 flex items-baseline justify-between gap-2">
            <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
              已用 {displayPct}%
            </span>
            <span className="text-[12.5px] tabular-nums text-[var(--text-muted)]">
              {formatTokens(currentCtx)} / {formatTokens(limit)} Token
            </span>
          </div>

          <div className="mb-3 flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--ctx-free)]">
            <div
              className="h-full bg-[var(--ctx-instructions)]"
              style={{ width: `${pct}%`, transition: "width 200ms var(--ease-out)" }}
            />
          </div>

          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5 text-[12.5px]">
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>未缓存输入</span>
              <span className="tabular-nums text-[var(--text-primary)]">{formatExactTokens(u.inputTokens)}</span>
            </div>
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>缓存命中</span>
              <span className="tabular-nums text-[var(--text-primary)]">
                {formatExactTokens(u.cacheReadTokens)}
                {cacheHitPct !== null && (
                  <span
                    className={`ml-1.5 text-[12px] ${
                      cacheHitPct >= 60
                        ? "text-[var(--status-ok)]"
                        : cacheHitPct > 0
                          ? "text-[var(--status-warn)]"
                          : "text-[var(--text-faint)]"
                    }`}
                  >
                    ({cacheHitPct}%)
                  </span>
                )}
              </span>
            </div>
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>输出 Token</span>
              <span className="tabular-nums text-[var(--text-primary)]">{formatExactTokens(u.outputTokens)}</span>
            </div>
            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5">
              <span className="text-[var(--text-secondary)]">累计消耗 ({record.turns} 轮)</span>
              <span className="font-medium tabular-nums text-[var(--text-primary)]">
                {formatTokens(u.totalTokens)} · {costText}
              </span>
            </div>
            {record.runBudget && record.runBudget.limit > 0 && (
              <div className="mt-1.5 space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                <div className="flex items-center justify-between text-[12px]">
                  <span className="font-medium text-[var(--text-secondary)]">本轮加权预算</span>
                  <span
                    className={`tabular-nums font-medium ${
                      record.runBudget.paused || record.runBudget.remainingPct <= 15
                        ? "text-[var(--status-err)]"
                        : record.runBudget.remainingPct <= 35
                          ? "text-[var(--status-warn)]"
                          : "text-[var(--text-primary)]"
                    }`}
                  >
                    剩余 {record.runBudget.remainingPct}%
                  </span>
                </div>
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--ctx-free)]">
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.min(100, Math.round((record.runBudget.used / Math.max(1, record.runBudget.limit)) * 100))}%`,
                      backgroundColor:
                        record.runBudget.paused || record.runBudget.remainingPct <= 15
                          ? "var(--status-err)"
                          : record.runBudget.remainingPct <= 35
                            ? "var(--status-warn)"
                            : "var(--accent)",
                      transition: "width 200ms var(--ease-out)",
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11.5px] text-[var(--text-faint)] tabular-nums">
                  <span>
                    已用 {formatTokens(record.runBudget.used)} / {formatTokens(record.runBudget.limit)}
                  </span>
                  <span>
                    自动续期 {record.runBudget.autoRenewals}/{record.runBudget.maxAutoRenewals}
                  </span>
                </div>
              </div>
            )}
            {record.turns >= 2 && cacheHitPct === 0 && record.runner === "claude-cli" && (
              <div className="pt-1 text-[11.5px] leading-snug text-[var(--text-faint)]">
                提示：当前外部中转接口未返回 Prompt Cache 命中计数。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ColoredDiffView({ diffText }: { diffText: string }) {
  return (
    <pre className="m-0 min-w-max py-2 font-mono-code text-[12px] leading-[1.6]">
      {diffText.split("\n").map((line, index) => (
        <div
          key={index}
          className="whitespace-pre px-3"
          style={{
            backgroundColor:
              line.startsWith("+") && !line.startsWith("+++")
                ? "color-mix(in srgb, var(--status-ok) 11%, transparent)"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "color-mix(in srgb, var(--status-err) 11%, transparent)"
                  : line.startsWith("@@")
                    ? "var(--bg-subtle)"
                    : undefined,
            color:
              line.startsWith("+") && !line.startsWith("+++")
                ? "var(--status-ok)"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "var(--status-err)"
                  : line.startsWith("@@")
                    ? "var(--text-muted)"
                    : "var(--text-secondary)",
          }}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

export function SubagentPreviewPane({
  sessionId,
  activeWorkspace,
  subagents,
  selectedAgentId,
  locator, runs,
  onSelectAgent,
  onStopAgent,
  onSendToAgent,
  onInspectWorktreeDiff,
  defaultContextWindow,
}: SubagentPreviewPaneProps) {
  const { openImageLightbox } = useMediaActions();
  const chosen=subagents.find(a=>a.record.id===selectedAgentId);
  if (!locator && selectedAgentId) {
    const found=runs?.filter(r=>r.sessionId===sessionId).flatMap(executions)
      .findLast(e=>e.loc.agentId===selectedAgentId && (!chosen?.record.executionId || e.loc.executionId===chosen.record.executionId));
    locator=found?.loc;
    if (!locator) {
      const owner=runs?.find(r=>r.sessionId===sessionId && [...r.tasks,r.finalTask].some(t=>t?.reviewerId===selectedAgentId));
      const task=owner && [...owner.tasks,owner.finalTask].find(t=>t?.reviewerId===selectedAgentId);
      if (owner && task) locator={sessionId,runId:owner.runId,pathId:task.pathId,taskId:task.id,
        role:task.id==="@final"?"总验收":"验收",attemptId:task.attemptId??"",agentId:selectedAgentId,executionId:chosen?.record.executionId??""};
    }
  }
  const run=runs?.find(r=>r.sessionId===sessionId&&r.runId===locator?.runId);
  const exact=run&&locator;
  const entries=run?executions(run):[];
  const selected = chosen ?? (exact?undefined:subagents[0]);
  const record = selected?.record;
  const segment=entries.find(e=>e.loc.executionId===exact?.executionId)?.task.dispatches?.find(d=>d.executionId===exact?.executionId);
  const running = record?.status === "running" || record?.status === "queued";

  const [mode, setMode] = useState<ViewMode>("stream");
  const [delivery, setDelivery] = useState<"steer" | "followUp">("steer");
  const [message, setMessage] = useState("");
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [elapsedNow, setElapsedNow] = useState(Date.now());

  // Cross-session historical subagent picker
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<HistoricalSubagentItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [adoptingId, setAdoptingId] = useState<string | null>(null);

  const loadHistoricalSubagents = async () => {
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const list = await window.euler.listHistoricalSubagents(activeWorkspace);
      setHistoryItems(list);
    } catch (reason) {
      setHistoryError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setHistoryLoading(false);
    }
  };

  const toggleHistoryPanel = () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next) void loadHistoricalSubagents();
  };

  const handleAdoptHistorical = async (item: HistoricalSubagentItem) => {
    setAdoptingId(item.record.id);
    setHistoryError("");
    try {
      const res = await window.euler.adoptHistoricalSubagent(item.record.id, item.parentSessionTag);
      if (!res.ok) throw new Error(res.error || "无法接入该历史子代理");
      setHistoryOpen(false);
      onSelectAgent(item.record.id);
    } catch (reason) {
      setHistoryError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setAdoptingId(null);
    }
  };

  // Diff & File Artifacts state
  const [diffText, setDiffText] = useState("");
  const [fileArtifacts, setFileArtifacts] = useState<SubagentFileArtifact[]>([]);
  const [inspectionError, setInspectionError] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [copied, setCopied] = useState(false);

  // Artifact file inline/overlay preview state
  const [selectedArtifact, setSelectedArtifact] = useState<SubagentFileArtifact | null>(null);
  const [artifactViewTab, setArtifactViewTab] = useState<"diff" | "source">("diff");
  const [artifactDiff, setArtifactDiff] = useState("");
  const [artifactFilePreview, setArtifactFilePreview] = useState<FilePreviewResult | null>(null);
  const [artifactPreviewLoading, setArtifactPreviewLoading] = useState(false);
  const [artifactPreviewMaximized, setArtifactPreviewMaximized] = useState(false);

  const streamRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!running) return;
    setElapsedNow(Date.now());
    const timer = window.setInterval(() => setElapsedNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, record?.id]);

  // Sync fileArtifacts from record updates automatically
  useEffect(() => {
    setFileArtifacts(record?.fileArtifacts ?? []);
  }, [record?.id, record?.fileArtifacts]);

  useEffect(() => {
    setMode("stream");
    setDiffText("");
    setInspectionError("");
    setSelectedArtifact(null);
    setArtifactPreviewMaximized(false);
  }, [selectedAgentId,locator?.executionId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
  }, [message]);

  const follow = useRef(true);
  const panelKey = exact?[sessionId,exact.runId,exact.agentId,exact.taskId,exact.executionId].join(":"):`${sessionId}:agent:${record?.id}`;
  const reading = useReadingPosition(mode === "stream" && (record||exact) ? panelKey : "",streamRef,follow);

  const loadFiles = async () => {
    if (!record) return;
    setMode("artifact");
    setInspecting(true);
    setInspectionError("");
    try {
      const result = await window.euler.inspectSubagent(record.id, "files");
      if (!result.ok) throw new Error(result.error || "无法读取文件产出列表");
      setFileArtifacts(result.fileArtifacts ?? record.fileArtifacts ?? []);
    } catch (reason) {
      setInspectionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setInspecting(false);
    }
  };

  const loadDiff = async () => {
    if (!record) return;
    setMode("diff");
    setInspecting(true);
    setInspectionError("");
    try {
      const result = await window.euler.inspectSubagent(record.id, "diff");
      if (!result.ok) throw new Error(result.error || "无法读取差异内容");
      setDiffText(result.content || "");
    } catch (reason) {
      setInspectionError(reason instanceof Error ? reason.message : String(reason));
      setDiffText("");
    } finally {
      setInspecting(false);
    }
  };

  const openArtifactFile = async (item: SubagentFileArtifact) => {
    if (!record) return;
    if (selectedArtifact?.path === item.path) {
      setSelectedArtifact(null);
      setArtifactPreviewMaximized(false);
      return;
    }
    setSelectedArtifact(item);
    setArtifactViewTab(item.status === "deleted" ? "diff" : "diff");
    setArtifactPreviewLoading(true);
    setArtifactDiff("");
    setArtifactFilePreview(null);
    try {
      const [diffRes, previewRes] = await Promise.all([
        window.euler.getGitDiff(record.cwd, item.relativePath).catch(() => ""),
        item.status !== "deleted"
          ? window.euler.readFilePreview(item.path).catch(() => null)
          : Promise.resolve(null),
      ]);
      setArtifactDiff(diffRes);
      setArtifactFilePreview(previewRes);
      if (!diffRes.trim() && previewRes) {
        setArtifactViewTab("source");
      }
    } finally {
      setArtifactPreviewLoading(false);
    }
  };

  const elapsed = useMemo(() => {
    if (!record) return "0s";
    const endTs = running ? elapsedNow : (record.completedAt ?? record.updatedAt ?? record.createdAt);
    return formatDurationMs(Math.max(0, endTs - record.createdAt));
  }, [record, running, elapsedNow]);

  // Convert subagent blocks stream into unified alternating [user_message | assistant_turn] items
  const timelineItems = useMemo(() => {
    if (!selected || !record) return [];
    const blocks = selected.blocks;
    const hasInitialUser = blocks.some((b) => b.kind === "user_message");
    const normalized: ChatContentBlock[] = hasInitialUser
      ? blocks
      : [
          {
            kind: "user_message",
            id: `initial-${record.id}`,
            text: record.task,
            sender: "parent",
            delivery: "initial",
            timestamp: record.createdAt,
          },
          ...blocks,
        ];

    const out: Array<
      | { kind: "user"; block: ChatUserPromptBlock }
      | { kind: "assistant"; id: string; blocks: ChatContentBlock[] }
    > = [];

    for (const blk of normalized) {
      if (blk.kind === "user_message") {
        out.push({ kind: "user", block: blk });
      } else {
        const last = out[out.length - 1];
        if (last && last.kind === "assistant") {
          last.blocks.push(blk);
        } else {
          const id = blk.kind === "tool" ? blk.callId : blk.id;
          out.push({ kind: "assistant", id: `asst-${id}-${out.length}`, blocks: [blk] });
        }
      }
    }
    return out;
  }, [selected, record]);

  const artifactTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of fileArtifacts) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { count: fileArtifacts.length, additions, deletions };
  }, [fileArtifacts]);

  const highlightedSourceLines = useMemo(() => {
    if (!artifactFilePreview || artifactFilePreview.isBinary || artifactFilePreview.isImage) return [];
    return artifactFilePreview.content
      .split("\n")
      .map((line) => highlightCodeLine(line, artifactFilePreview.language));
  }, [artifactFilePreview]);

  const handleAttachPaths = async (paths: string[]) => {
    try {
      const picked = await window.euler.attachPaths(paths);
      if (picked.length > 0) setAttachments((prev) => [...prev, ...picked]);
    } catch {
      // Ignore invalid drag/paste paths
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const localPaths: string[] = [];
    const imageBlobs: File[] = [];
    for (const file of Array.from(dt.files || [])) {
      const resolvedPath =
        window.eulerDrop?.getPathForFile(file) ||
        (file as File & { path?: string }).path ||
        "";
      if (resolvedPath) localPaths.push(resolvedPath);
      else if (file.type.startsWith("image/")) imageBlobs.push(file);
    }
    if (imageBlobs.length === 0) {
      for (const item of Array.from(dt.items || [])) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            const resolvedPath =
              window.eulerDrop?.getPathForFile(blob) ||
              (blob as File & { path?: string }).path ||
              "";
            if (resolvedPath) localPaths.push(resolvedPath);
            else imageBlobs.push(blob);
          }
        }
      }
    }
    if (localPaths.length > 0 || imageBlobs.length > 0) {
      e.preventDefault();
      if (localPaths.length > 0) void handleAttachPaths([...new Set(localPaths)]);
      if (imageBlobs.length > 0) {
        void Promise.all(
          imageBlobs.map(
            (blob, index) =>
              new Promise<AttachmentItem | null>((resolveBlob) => {
                const reader = new FileReader();
                reader.onload = () => {
                  const dataUrl = typeof reader.result === "string" ? reader.result : "";
                  if (!dataUrl) return resolveBlob(null);
                  const mime = blob.type || "image/png";
                  const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1] || "png";
                  resolveBlob({
                    id: `sub-paste-${Date.now()}-${index}`,
                    name: blob.name && blob.name !== "image.png" ? blob.name : `粘贴图片.${ext}`,
                    path: "",
                    mimeType: mime,
                    size: blob.size,
                    isImage: true,
                    dataUrl,
                  });
                };
                reader.onerror = () => resolveBlob(null);
                reader.readAsDataURL(blob);
              }),
          ),
        ).then((items) => {
          const valid = items.filter((item): item is AttachmentItem => Boolean(item));
          if (valid.length > 0) setAttachments((prev) => [...prev, ...valid]);
        });
      }
      return;
    }
    if (!dt.getData("text/plain")) {
      void window.euler.readClipboardAttachments().then((items) => {
        if (items.length > 0) setAttachments((prev) => [...prev, ...items]);
      });
    }
  };

  const renderHistoryDrawer = () => (
    <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/75 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
          <History className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>其他会话的历史子代理</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void loadHistoricalSubagents()}
            title="刷新历史"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen(false)}
            title="收起"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {historyError && (
        <div className="mb-2 text-[12px] text-[var(--status-err)]">{historyError}</div>
      )}
      {historyLoading ? (
        <div className="py-3 text-center text-[12.5px] text-[var(--text-muted)]">正在检索历史子代理…</div>
      ) : historyItems.length === 0 ? (
        <div className="py-3 text-center text-[12.5px] text-[var(--text-muted)]">
          当前工作区暂无其他会话的历史子代理。
        </div>
      ) : (
        <div className="max-h-[240px] space-y-1.5 overflow-y-auto pr-0.5">
          {historyItems.map((item) => {
            const r = item.record;
            const busy = adoptingId === r.id;
            return (
              <div
                key={`${item.parentSessionTag}:${r.id}`}
                className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        r.status === "completed"
                          ? "bg-[var(--status-ok)]"
                          : r.status === "budget_paused"
                            ? "bg-[var(--status-warn)]"
                            : r.status === "failed"
                              ? "bg-[var(--status-err)]"
                              : "bg-[var(--text-faint)]"
                      }`}
                    />
                    <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                      {r.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--text-faint)]">
                      {r.role} · {runnerDisplayLabel(r.runner)}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]" title={r.task}>
                    {r.task || r.lastSummary || "（无任务描述）"}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--text-faint)] tabular-nums">
                    <span>{r.turns} 轮</span>
                    <span>{formatTokens(r.usage.totalTokens)} Token</span>
                    <span>{formatRelativeTime(r.updatedAt)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAdoptHistorical(item)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 text-[12px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
                >
                  <Play className="h-3 w-3" />
                  {busy ? "接入中…" : "唤起"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const selector=<SelectDropdown testId="subagent-selector" size="sm"
    value={exact?.executionId||record?.id||""} searchable={true} searchPlaceholder="搜索任务、验收或历史…"
    options={[
      ...entries.sort((a,b)=>Number(b.loc.pathId===exact?.pathId)-Number(a.loc.pathId===exact?.pathId)).map(({loc,label})=>({
        value:loc.executionId,label,description:loc.pathId===exact?.pathId?"本次路径":"相关执行与验收"})),
      ...subagents.map(({record:item})=>({value:item.id,label:item.name,description:item.role+" · "+runnerDisplayLabel(item.runner),dotClass:subagentStatusDot(item.status)})),
      {value:"@history",label:"其他历史记录"}
    ]}
    onChange={value=>{
      if(value==="@history") return toggleHistoryPanel();
      const loc=entries.find(e=>e.loc.executionId===value)?.loc;
      onSelectAgent(loc?.agentId??value,loc);
    }}/>;
  const execution=exact&&run?<ExpertExecution key={panelKey} run={run} loc={exact} agent={selected} panelKey={panelKey}/>:null;
  if (execution&&!selected) return <div className="flex h-full w-full flex-col p-3">{selector}
    {historyOpen&&renderHistoryDrawer()}{reading.away&&<button className="reading-jump" onClick={reading.jump}>回到最新</button>}<div ref={streamRef} className="min-h-0 overflow-auto">{execution}</div></div>;
  if (!subagents.length) {
    return (
      <div className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
        {historyOpen && renderHistoryDrawer()}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="text-[14px] font-medium text-[var(--text-secondary)]">暂无子代理</div>
          <button
            type="button"
            onClick={toggleHistoryPanel}
            className="inline-flex items-center gap-1.5 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <History className="h-3.5 w-3.5" />
            {historyOpen ? "收起历史" : "查看历史子代理"}
          </button>
        </div>
      </div>
    );
  }
  if (!selected || !record) return null;

  const isExternalRunning = Boolean(running && record.runner !== "in-process");
  const canSend = Boolean((message.trim() || attachments.length > 0) && !isExternalRunning);
  const send = async () => {
    if (!canSend) return;
    const text = message.trim();
    const toSend = attachments;
    reading.jump();
    setMessage("");
    setAttachments([]);
    await onSendToAgent(record.id, text, running ? delivery : "followUp", toSend.length ? toSend : undefined);
  };

  const totalInputAll = (record.usage.inputTokens??0) + (record.usage.cacheReadTokens??0);
  const cacheHitPct = totalInputAll > 0 ? Math.round((record.usage.cacheReadTokens / totalInputAll) * 100) : null;
  const costLabel =
    record.usage.costUsd > 0
      ? `${record.usage.isEstimatedCost ? "≈" : ""}${formatCostUsd(record.usage.costUsd)}`
      : null;

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Header: Selector + Telemetry */}
      {!(mode === "artifact" && selectedArtifact && artifactPreviewMaximized) && (
        <>
          <div className="w-full shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
            <div className="flex w-full min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1">
                {selector}
              </div>
              {!exact && !running && record.worktreePath && (
                <button
                  type="button"
                  onClick={() => void onStopAgent(record.id, true)}
                  className="h-8 shrink-0 rounded-[8px] border border-[var(--border-default)] px-2.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  style={{ transition: "background-color 150ms var(--ease-out)" }}
                >
                  清理副本
                </button>
              )}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-[var(--text-muted)]">
              <span className="max-w-[160px] truncate font-mono-code text-[var(--text-secondary)]" title={segment?.route??record.modelLabel}>
                {record.modelLabel || runnerDisplayLabel(record.runner)}
              </span>
              <span className="tabular-nums">{segment?.endedAt?formatDurationMs(segment.endedAt-segment.startedAt):elapsed}</span>

              {cacheHitPct !== null && (
                <span
                  className={`tabular-nums ${
                    cacheHitPct >= 60 ? "text-[var(--status-ok)]" : cacheHitPct > 0 ? "text-[var(--status-warn)]" : "text-[var(--text-faint)]"
                  }`}
                  title={`缓存命中 ${formatExactTokens(record.usage.cacheReadTokens)} / ${formatExactTokens(totalInputAll)}`}
                >
                  缓存 {cacheHitPct}%
                </span>
              )}
              <details><summary>用量</summary>{record.turns} 轮 · {formatTokens(record.usage.totalTokens)} Token · {costLabel??"费用未知"}</details>
            </div>
          </div>

          {historyOpen && renderHistoryDrawer()}

          {/* Sub-tabs */}
          <div className="flex min-h-10 w-full shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
            {(["stream", "artifact", "diff"] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => {
                  if (item === "stream") setMode("stream");
                  else if (item === "artifact") void loadFiles();
                  else void loadDiff();
                }}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] ${
                  mode === item
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{MODE_LABELS[item]}</span>
                {item === "artifact" && artifactTotals.count > 0 && (
                  <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 py-0 text-[11.5px] tabular-nums text-[var(--text-secondary)]">
                    {artifactTotals.count}
                  </span>
                )}
              </button>
            ))}
            {mode !== "stream" && (
              <button
                type="button"
                onClick={() => (mode === "artifact" ? void loadFiles() : void loadDiff())}
                title="刷新"
                className="ml-auto shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            )}
            {mode === "diff" && record.worktreePath && (
              <button
                type="button"
                onClick={() => onInspectWorktreeDiff(record.worktreePath!)}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[12.5px] text-[var(--accent)] hover:bg-[var(--bg-hover)]"
              >
                <GitCompareArrows className="h-3.5 w-3.5" />
                查看副本变更
              </button>
            )}
          </div>
        </>
      )}

      {/* Body */}
      {mode === "stream" ? (
        <div className="relative flex flex-col min-h-0 flex-1">
        {reading.away && <button className="reading-jump" onClick={reading.jump}>↓ 回到最新</button>}
        <div key={record.id} ref={streamRef}
          className="min-h-0 min-w-0 w-full flex-1 overflow-y-auto overflow-x-hidden px-4 py-4"
        >
          <div className="space-y-5 min-w-0">
            {execution??<>
            {timelineItems.map((item, idx) => {
              if (item.kind === "user") {
                const u = item.block;
                if (u.delivery === "initial" || u.sender==="scheduler") return <Fold key={u.id} id={`${panelKey}:${u.id}`} title="任务说明"><MarkdownView content={u.text}/></Fold>;
                return (
                  <div key={u.id} className="flex flex-col items-end gap-1">
                    <span className="px-1 text-[11.5px] text-[var(--text-faint)]">
                      {senderBadgeLabel(u)}
                    </span>
                    <div className="max-w-[90%] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-user-bubble)] px-3.5 py-2 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
                      {u.attachments && u.attachments.length > 0 && (
                        <div className="mb-1.5 flex flex-wrap gap-1.5">
                          {u.attachments.map((att, ai) => (
                            <span
                              key={`${att.name}-${ai}`}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] text-[var(--text-secondary)]"
                            >
                              <Paperclip className="h-3 w-3" />
                              <span className="max-w-[160px] truncate">{att.name}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap break-words">{u.text}</div>
                    </div>
                  </div>
                );
              }

              const isLast = idx === timelineItems.length - 1;
              const isLive = Boolean(isLast && running);
              const lastBlock = item.blocks.at(-1);
              const report = !isLive && lastBlock?.kind === "text" && record.status==="completed" ? lastBlock.text : undefined;
              const syntheticMessage: ChatMessage = {
                id: item.id,
                role: "assistant",
                timestamp: record.updatedAt,
                blocks: report ? item.blocks.slice(0,-1) : item.blocks,
                isStreaming: isLive,
                isFinalReport: !isLive,
              };
              const body = (
                <AssistantTurnView
                  key={item.id}
                  messages={[syntheticMessage]}
                  baseCwd={selected?.record.cwd || activeWorkspace}
                />
              );
              return isLive ? body : <React.Fragment key={item.id}>
                {!!syntheticMessage.blocks?.length && <Fold id={`${panelKey}:${item.id}`} title="执行过程">{body}</Fold>}
                {report && <MarkdownView content={report}/>}
              </React.Fragment>;
            })}

            {running && timelineItems[timelineItems.length - 1]?.kind === "user" && (
              <div className="inline-flex items-center gap-2 text-[13px] text-[var(--text-muted)]">
                <span className="h-2 w-2 rounded-full bg-[var(--accent)] pi-status-pulse" />
                <span>{selected.lastActivity || "正在等待子代理响应…"}</span>
              </div>
            )}

            {record.supervisorNotes.length > 0 && (
              <div className="mt-3 min-w-0 border-t border-[var(--border-subtle)] pt-3">
                <Fold id={`${panelKey}:notes`} title={`子代理汇报 · ${record.supervisorNotes.length}`}>
                  {record.supervisorNotes.map(note => {
                    const key = `${panelKey}:note:${note.timestamp}:${Array.from(note.message).reduce((n,c) => (n*31+c.charCodeAt(0))|0,0)}`;
                    return <Fold key={key} id={key} title={note.message.replace(/\s+/g," ").slice(0,80)}><MarkdownView content={note.message}/></Fold>;
                  })}
                </Fold>
              </div>
            )}

            </>}
            {!exact&&record.status === "budget_paused" && (
              <div className="flex items-start gap-2 rounded-lg border border-[var(--status-warn)] bg-[var(--status-warn-soft)] px-3 py-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)]">
                <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--status-warn)]">已达单次额度上限，已暂停</div>
                  <div className="mt-0.5 text-[var(--text-secondary)]">
                    可由主代理接管，或在下方发送消息继续执行（额度重新计算）。
                  </div>
                </div>
              </div>
            )}

            {!exact&&record.lastError && (
              <div className="rounded-lg border border-[var(--status-err)] bg-[var(--status-err-soft)] px-3 py-2 text-[13px] text-[var(--status-err)] break-words">
                {record.lastError}
              </div>
            )}
          </div>
        </div></div>
      ) : mode === "artifact" ? (
        <div className="flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
          {inspectionError && (
            <div className="border-b border-[var(--border-subtle)] px-4 py-2 text-[13px] text-[var(--status-err)] break-words">
              {inspectionError}
            </div>
          )}

          {!(selectedArtifact && artifactPreviewMaximized) && (
            <div
              className={`min-h-0 w-full overflow-y-auto px-3 py-3 ${
                selectedArtifact ? "max-h-[46%] border-b border-[var(--border-default)]" : "flex-1"
              }`}
            >
              {inspecting && fileArtifacts.length === 0 ? (
                <div className="px-2 py-4 text-[13px] text-[var(--text-muted)]">正在扫描文件变更…</div>
              ) : fileArtifacts.length === 0 ? (
                <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 px-6 text-center">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    <FileCode2 className="h-5 w-5" />
                  </div>
                  <div className="text-[13.5px] font-medium text-[var(--text-secondary)]">暂无文件变更</div>
                </div>
              ) : (
                <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                  {/* List Header (matching reference screenshot 3) */}
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                    <div className="flex items-center gap-2 min-w-0 text-[13px]">
                      <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                        {artifactTotals.count} 个文件变更
                      </span>
                      <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-ok)]">
                        +{artifactTotals.additions}
                      </span>
                      <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-err)]">
                        -{artifactTotals.deletions}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadDiff()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      style={{ transition: "background-color 140ms var(--ease-out)" }}
                    >
                      <GitCompareArrows className="h-3.5 w-3.5" />
                      审查差异
                    </button>
                  </div>

                  {/* File Rows */}
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {fileArtifacts.map((item) => {
                      const badge = fileTypeBadge(item.extension);
                      const isSelected = selectedArtifact?.path === item.path;
                      const relDir = item.relativePath.includes("/")
                        ? item.relativePath.slice(0, item.relativePath.lastIndexOf("/"))
                        : ".";
                      return (
                        <div
                          key={item.path}
                          role="button"
                          tabIndex={0}
                          onClick={() => void openArtifactFile(item)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void openArtifactFile(item);
                            }
                          }}
                          className={`group flex items-center gap-2.5 px-3.5 py-2.5 text-left cursor-pointer ${
                            isSelected ? "bg-[var(--bg-active)]/70" : "hover:bg-[var(--bg-subtle)]"
                          }`}
                          style={{ transition: "background-color 140ms var(--ease-out)" }}
                        >
                          <span
                            className="inline-flex w-8 shrink-0 items-center justify-center rounded px-1 py-0.5 font-mono-code text-[10.5px] font-bold tracking-tight"
                            style={{
                              color: badge.color,
                              backgroundColor: `color-mix(in srgb, ${badge.color} 12%, transparent)`,
                            }}
                          >
                            {badge.label}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                                {item.fileName}
                              </span>
                              {item.status === "added" && (
                                <span className="shrink-0 rounded bg-[var(--status-ok-soft)] px-1.5 py-0 text-[10.5px] font-medium text-[var(--status-ok)]">
                                  新增
                                </span>
                              )}
                              {item.status === "deleted" && (
                                <span className="shrink-0 rounded bg-[var(--status-err-soft)] px-1.5 py-0 text-[10.5px] font-medium text-[var(--status-err)]">
                                  删除
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono-code text-[11.5px] text-[var(--text-faint)]" title={item.path}>
                              {relDir}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-ok)]">
                              +{item.additions}
                            </span>
                            <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-err)]">
                              -{item.deletions}
                            </span>
                            <button
                              type="button"
                              title="在资源管理器中显示"
                              onClick={(e) => {
                                e.stopPropagation();
                                void window.euler.revealInExplorer(item.path);
                              }}
                              className="hidden rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:inline-flex"
                            >
                              <FolderOpen className="h-3.5 w-3.5" />
                            </button>
                            <ChevronRight
                              className={`h-3.5 w-3.5 text-[var(--text-faint)] transition-transform ${
                                isSelected ? "rotate-90 text-[var(--text-primary)]" : ""
                              }`}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Selected Artifact File Inline/Right-Pane-Fullscreen Preview */}
          {selectedArtifact && (
            <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
              <header className="flex min-h-10 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3">
                <span className="min-w-0 flex-1 truncate font-mono-code text-[12.5px] font-medium text-[var(--text-primary)]" title={selectedArtifact.path}>
                  {selectedArtifact.relativePath}
                </span>
                <div className="flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
                  <button
                    type="button"
                    onClick={() => setArtifactViewTab("diff")}
                    className={`rounded px-2 py-0.5 ${
                      artifactViewTab === "diff"
                        ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    变更
                  </button>
                  {selectedArtifact.status !== "deleted" && (
                    <button
                      type="button"
                      onClick={() => setArtifactViewTab("source")}
                      className={`rounded px-2 py-0.5 ${
                        artifactViewTab === "source"
                          ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      全文
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void window.euler.revealInExplorer(selectedArtifact.path)}
                  title="在资源管理器中打开"
                  aria-label="在资源管理器中打开"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void window.euler.openPathWithDefaultApp(selectedArtifact.path)}
                  title="使用默认应用打开"
                  aria-label="使用默认应用打开"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setArtifactPreviewMaximized((v) => !v)}
                  title={artifactPreviewMaximized ? "退出全屏预览" : "展开覆盖右侧面板"}
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {artifactPreviewMaximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedArtifact(null);
                    setArtifactPreviewMaximized(false);
                  }}
                  title="关闭预览"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </header>

              <div className="min-h-0 flex-1 overflow-auto">
                {artifactPreviewLoading ? (
                  <div className="p-4 text-[13px] text-[var(--text-muted)]">正在加载文件变更…</div>
                ) : artifactViewTab === "diff" ? (
                  artifactDiff.trim() ? (
                    <ColoredDiffView diffText={artifactDiff} />
                  ) : (
                    <div className="p-4 text-[13px] text-[var(--text-muted)]">
                      该文件暂无 Git Diff（可切换至「全文」查看文件内容）。
                    </div>
                  )
                ) : artifactFilePreview ? (
                  artifactFilePreview.isImage && artifactFilePreview.dataUrl ? (
                    <div className="flex h-full items-center justify-center bg-[var(--bg-subtle)] p-4">
                      <img
                        src={artifactFilePreview.dataUrl}
                        alt={artifactFilePreview.name}
                        onClick={() =>
                          openImageLightbox({
                            dataUrl: artifactFilePreview.dataUrl!,
                            label: artifactFilePreview.name,
                            path: artifactFilePreview.path,
                          })
                        }
                        title="点击放大预览"
                        className="max-h-full max-w-full cursor-zoom-in rounded object-contain"
                      />
                    </div>
                  ) : artifactFilePreview.language.toLowerCase() === "markdown" ? (
                    <div className="p-4">
                      <MarkdownView content={artifactFilePreview.content} />
                    </div>
                  ) : artifactFilePreview.isBinary ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
                      <div className="text-[13.5px] font-medium text-[var(--text-primary)]">不支持预览该文件</div>
                      <div className="text-[12px] text-[var(--text-muted)]">
                        可通过右上角图标在资源管理器中打开，或使用默认应用打开
                      </div>
                    </div>
                  ) : (
                    <pre className="m-0 min-w-full w-max py-3 pr-4 pl-0 font-mono-code text-[12px] leading-relaxed text-[var(--text-primary)]">
                      {highlightedSourceLines.map((htmlLine, index) => (
                        <div key={index} className="flex min-w-full">
                          <span className="sticky left-0 z-10 w-10 shrink-0 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-1.5 pr-2.5 text-right tabular-nums text-[var(--text-faint)]">
                            {index + 1}
                          </span>
                          <code className="pl-2.5 pr-2" dangerouslySetInnerHTML={{ __html: htmlLine || "&nbsp;" }} />
                        </div>
                      ))}
                    </pre>
                  )
                ) : (
                  <div className="p-4 text-[13px] text-[var(--text-muted)]">无法读取该文件内容。</div>
                )}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="min-h-0 min-w-0 w-full flex-1 overflow-auto bg-[var(--bg-surface)]">
          {inspectionError && (
            <div className="px-4 py-3 text-[13px] text-[var(--status-err)] break-words">{inspectionError}</div>
          )}
          {inspecting ? (
            <div className="px-4 py-3 text-[13px] text-[var(--text-muted)]">正在加载差异…</div>
          ) : (
            <>
              <div className="flex h-9 items-center justify-between border-b border-[var(--border-subtle)] px-3">
                <span className="truncate font-mono-code text-[12.5px] text-[var(--text-muted)]">
                  {record.worktreeBranch || record.worktreePath || "工作区变更差异"}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(diffText);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }}
                  title="复制差异"
                  disabled={!diffText}
                  className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  {copied ? <Check className="h-4 w-4 text-[var(--status-ok)]" /> : <Copy className="h-4 w-4" />}
                </button>
              </div>
              {diffText ? (
                <ColoredDiffView diffText={diffText} />
              ) : (
                <div className="p-4 text-[13px] text-[var(--text-muted)]">该子代理工作区暂无文件变更。</div>
              )}
            </>
          )}
        </div>
      )}

      {/* Unified Floating Composer Card (matching Center Composer: + Upload, Context Ring, Send/Stop ONLY) */}
      {!exact&&<div className="shrink-0 px-3 pb-3 pt-1.5 bg-[var(--bg-canvas)]">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDragOver) setIsDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setIsDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragOver(false);
            const files = Array.from(e.dataTransfer.files || []);
            const paths = files
              .map((f) => window.eulerDrop?.getPathForFile(f) || (f as File & { path?: string }).path || "")
              .filter(Boolean);
            if (paths.length > 0) void handleAttachPaths(paths);
          }}
          className={`relative rounded-[14px] border bg-[var(--bg-surface)] ${
            isDragOver
              ? "border-[var(--accent)] bg-[var(--accent-soft)]"
              : "border-[var(--border-default)] focus-within:border-[var(--border-strong)]"
          }`}
          style={{
            boxShadow: "var(--shadow-composer)",
            transition: "border-color 160ms var(--ease-out), background-color 160ms var(--ease-out)",
          }}
        >
          {isDragOver && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[14px] bg-[var(--accent-soft)] text-[13px] font-medium text-[var(--accent)]">
              松开即可添加附件
            </div>
          )}

          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[12px] text-[var(--text-primary)]"
                >
                  {att.isImage && att.dataUrl ? (
                    <img src={att.dataUrl} alt={att.name} className="h-4 w-4 rounded object-cover" />
                  ) : att.isImage ? (
                    <ImageIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  ) : (
                    <Paperclip className="h-3 w-3 text-[var(--text-muted)]" />
                  )}
                  <span className="max-w-[130px] truncate">{att.name}</span>
                  <span className="tabular-nums text-[var(--text-faint)]">{formatFileSize(att.size)}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    aria-label="移除附件"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={message}
            onPaste={handlePaste}
            onChange={(e) => setMessage(e.target.value)}
            disabled={isExternalRunning}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (canSend) void send();
              }
            }}
            rows={1}
            placeholder={
              isExternalRunning
                ? "运行中，可点右侧停止…"
                : running
                  ? delivery === "steer"
                    ? "输入内容直接引导…"
                    : "输入内容排队追加…"
                  : "发送消息…"
            }
            className="w-full resize-none border-0 bg-transparent px-3.5 pt-3 pb-1.5 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none disabled:opacity-65"
          />

          <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5">
            {/* Left: + Upload + optional in-process steer/followUp */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isExternalRunning}
                onClick={async () => {
                  const picked = await window.euler.pickAttachments();
                  if (picked.length > 0) setAttachments((prev) => [...prev, ...picked]);
                }}
                title="上传文件或图片"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
              >
                <Plus className="h-4 w-4" />
              </button>

              {running && record.runner === "in-process" && (
                <div className="flex shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5 text-[12px]">
                  <button
                    type="button"
                    onClick={() => setDelivery("steer")}
                    className={`rounded-md px-2 py-0.5 ${
                      delivery === "steer"
                        ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    引导
                  </button>
                  <button
                    type="button"
                    onClick={() => setDelivery("followUp")}
                    className={`rounded-md px-2 py-0.5 ${
                      delivery === "followUp"
                        ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    追加
                  </button>
                </div>
              )}
            </div>

            {/* Right: Context Window Ring + Send / Stop button */}
            <div className="flex items-center gap-1.5 shrink-0">
              <SubagentContextRing record={record} contextLimit={record.contextLimit??0} />
              {running ? (
                <button
                  type="button"
                  onClick={() => void onStopAgent(record.id, false)}
                  title="停止该子代理"
                  aria-label="停止该子代理"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--bg-canvas)] hover:opacity-85"
                  style={{ transition: "opacity 150ms var(--ease-out)" }}
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void send()}
                  title="发送消息 (Enter)"
                  aria-label="发送消息"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--bg-canvas)] hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-25"
                  style={{ transition: "opacity 150ms var(--ease-out)" }}
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>}
    </div>
  );
}
