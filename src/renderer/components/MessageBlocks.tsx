import { ReadingSession, usePanel, Fold } from "./Reading";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  Terminal,
  FileCode2,
  Search,
  Wrench,
  Square,
  ArrowUpRight,
  ShieldAlert,
  Cpu,
  Layers,
  Archive,
  FolderOpen,
  SquareCode,
  AlertCircle,
  ZoomIn,
  Bot,
  HelpCircle,
  ClipboardList,
  Globe,
  Eye,
  Brain,
  BookmarkPlus,
} from "lucide-react";
import type {
  ChatContentBlock,
  ChatMemoryCitationEntry,
  ChatMessage,
  ChatSubagentMailboxMeta,
  ChatToolCallBlock,
  ChatToolImage,
  ChatThinkingBlock,
  PermissionApprovalRequest,
  PermissionDecision,
  SkillItem,
  SubagentPreviewState,
} from "@shared/ipc";
import { formatCostUsd, formatDurationMs, formatTokens, summarizeToolArgs } from "@renderer/utils/format";
import { renderMarkdownHtml } from "@renderer/utils/markdown";
import { useMediaActions } from "./MediaViewerContext";

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
      title="复制"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
}

export function ImageThumbnailStrip({
  images,
  compact = false,
}: {
  images: ChatToolImage[];
  compact?: boolean;
}) {
  const { openImageLightbox } = useMediaActions();
  if (!images || images.length === 0) return null;

  return (
    <div className={`flex flex-wrap items-center gap-2 ${compact ? "pt-1.5" : "px-3 py-2"}`}>
      {images.map((img, idx) => (
        <button
          key={`${img.path || img.label || "img"}-${idx}`}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            openImageLightbox(img);
          }}
          title={img.label ? `${img.label} · 点击放大预览` : "点击放大预览"}
          className="group relative overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--accent)] focus:outline-none"
          style={{ transition: "border-color 150ms var(--ease-out)" }}
        >
          <img
            src={img.dataUrl}
            alt={img.label || `图片 ${idx + 1}`}
            className={`block object-cover ${compact ? "h-16 max-w-[140px]" : "h-20 max-w-[180px]"} min-w-[56px]`}
          />
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 group-hover:bg-black/30 group-hover:opacity-100 transition-opacity">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white">
              <ZoomIn className="h-3.5 w-3.5" />
            </span>
          </div>
          {img.label && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/70 to-transparent px-1.5 pb-0.5 pt-2 text-left text-[10.5px] text-white/95">
              {img.label}
            </div>
          )}
        </button>
      ))}
    </div>
  );
}

const STREAMING_CITATION_RE = /\n*<oai-mem-citation[\s\S]*?(?:<\/oai-mem-citation>|$)/gi;

export const MarkdownView = React.memo(function MarkdownView({
  content,
  baseCwd,
}: {
  content: string;
  baseCwd?: string;
}) {
  const { openFileLink } = useMediaActions();
  const visibleContent = useMemo(
    () => (content.includes("<oai-mem-citation") ? content.replace(STREAMING_CITATION_RE, "").trimEnd() : content),
    [content],
  );
  const html = useMemo(() => renderMarkdownHtml(visibleContent), [visibleContent]);
  return (
    <div
      className="pi-markdown min-w-0 max-w-full"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const target = e.target as HTMLElement | null;
        const copyBtn = target?.closest<HTMLButtonElement>("[data-copy-code]");
        if (copyBtn) {
          const raw = decodeURIComponent(copyBtn.dataset.copyCode || "");
          void navigator.clipboard.writeText(raw);
          const orig = copyBtn.textContent;
          copyBtn.textContent = "已复制";
          setTimeout(() => {
            copyBtn.textContent = orig || "复制";
          }, 1400);
          return;
        }
        const anchor = target?.closest<HTMLAnchorElement>("a");
        if (!anchor) return;
        if (anchor.dataset.fileLink) {
          e.preventDefault();
          e.stopPropagation();
          openFileLink(decodeURIComponent(anchor.dataset.fileLink), baseCwd);
          return;
        }
        if (anchor.dataset.externalLink) {
          e.preventDefault();
          e.stopPropagation();
          void window.euler.openExternalUrl(decodeURIComponent(anchor.dataset.externalLink));
          return;
        }
        const href = anchor.getAttribute("href");
        if (href === "#") {
          e.preventDefault();
        }
      }}
    />
  );
});

export function ThinkingBlockView({ block }: { block: ChatThinkingBlock }) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!block.isStreaming) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [block.isStreaming, block.startedAt]);

  const elapsedSec = Math.max(0, Math.floor((now - block.startedAt) / 1000));
  const finishedSec =
    !block.isStreaming && block.endedAt && block.startedAt
      ? Math.max(1, Math.round((block.endedAt - block.startedAt) / 1000))
      : null;

  const label = block.isStreaming
    ? elapsedSec > 5
      ? `思考中 (${elapsedSec}s)`
      : "思考中"
    : finishedSec !== null
      ? `已思考 ${finishedSec} 秒`
      : "思考过程";

  return (
    <div className="my-1.5 min-w-0">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-secondary)]"
        style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
      >
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span className="font-medium tabular-nums">{label}</span>
        {block.isStreaming && (
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)] pi-status-pulse" />
        )}
      </button>
      {expanded && (
        <div className="mt-1 ml-2 min-w-0 border-l-2 border-[var(--border-default)] pl-3 py-0.5 text-[13px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words">
          {block.text || "…"}
        </div>
      )}
    </div>
  );
}

function toolIconFor(name: string) {
  const lower = name.toLowerCase();
  if (lower === "read_skill") {
    return <SquareCode className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />;
  }
  if (lower === "ask_user_question") {
    return <HelpCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />;
  }
  if (lower === "present_plan") {
    return <ClipboardList className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />;
  }
  if (lower === "memory_note") {
    return <BookmarkPlus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />;
  }
  if (lower === "memory_list" || lower === "memory_search" || lower === "memory_read") {
    return <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />;
  }
  if (lower === "web_search" || lower === "web_fetch") {
    return <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (lower.includes("bash") || lower.includes("powershell") || lower.includes("command")) {
    return <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (lower.includes("read") || lower.includes("write") || lower.includes("edit") || lower.includes("file")) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (lower.includes("grep") || lower.includes("find") || lower.includes("search") || lower === "ls" || lower.includes("history")) {
    return <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (lower.includes("agent")) {
    return <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  return <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
}

export function ToolCallBlockView({ block }: { block: ChatToolCallBlock }) {
  const { openFileLink } = useMediaActions();
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarizeToolArgs(block.toolName, block.args), [block.toolName, block.args]);
  const duration = block.endedAt ? formatDurationMs(block.endedAt - block.startedAt) : null;
  const planFilePath = useMemo(() => {
    if (block.toolName !== "present_plan" || !block.output) return null;
    const match = /文档路径[：:]\s*(.+\.md)/i.exec(block.output);
    return match ? match[1].trim() : null;
  }, [block.toolName, block.output]);
  const argsJson = useMemo(() => {
    try {
      return JSON.stringify(block.args ?? {}, null, 2);
    } catch {
      return String(block.args ?? "");
    }
  }, [block.args]);

  const statusColor =
    block.status === "running"
      ? "bg-[var(--status-warn)] pi-status-pulse"
      : block.status === "error" || block.isError
        ? "bg-[var(--status-err)]"
        : "bg-[var(--status-ok)]";

  const hasImages = Boolean(block.images && block.images.length > 0);

  return (
    <div className="my-1.5 min-w-0 max-w-full rounded-[var(--pi-radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-w-0 flex items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-[var(--bg-subtle)]"
        style={{ transition: "background-color 150ms var(--ease-out)" }}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}
        {toolIconFor(block.toolName)}
        <span className="font-mono-code font-medium text-[var(--text-primary)] shrink-0">
          {block.toolName}
        </span>
        {summary && (
          <span className="truncate font-mono-code text-[12.5px] text-[var(--text-muted)] flex-1 min-w-0">
            {summary}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 shrink-0">
          {planFilePath && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                openFileLink(planFilePath);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  openFileLink(planFilePath);
                }
              }}
              title={`在右侧工作台预览计划文档：${planFilePath}`}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--accent)] hover:border-[var(--accent)]"
            >
              <Eye className="h-3 w-3" />
              <span>预览计划</span>
            </span>
          )}
          {duration && <span className="tabular-nums text-[12px] text-[var(--text-faint)]">{duration}</span>}
          <span className={`h-2 w-2 rounded-full ${statusColor}`} />
        </span>
      </button>

      {/* Codex-style image thumbnail preview strip directly visible whenever a tool reads image(s) */}
      {hasImages && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40">
          <ImageThumbnailStrip images={block.images!} />
        </div>
      )}

      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-code)]">
          <div className="px-3 py-2 border-b border-[var(--border-subtle)]">
            <div className="flex items-center justify-between mb-1">
              <span className="text-[12px] font-medium text-[var(--text-muted)]">调用参数</span>
              <CopyButton text={argsJson} />
            </div>
            <pre className="m-0 max-h-48 overflow-auto font-mono-code text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-all">
              {argsJson}
            </pre>
          </div>
          {(block.output || block.status === "running") && (
            <div className="px-3 py-2">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[12px] font-medium text-[var(--text-muted)]">
                  {block.isError ? "错误输出" : "执行结果"}
                </span>
                {block.output && <CopyButton text={block.output} />}
              </div>
              <pre
                className={`m-0 max-h-72 overflow-auto font-mono-code text-[12px] leading-relaxed whitespace-pre-wrap break-all ${
                  block.isError ? "text-[var(--status-err)]" : "text-[var(--text-primary)]"
                }`}
              >
                {block.output || (block.status === "running" ? "执行中…" : "（无输出）")}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ToolCallGroupView({ tools }: { tools: ChatToolCallBlock[] }) {
  const [expanded, setExpanded] = useState(false);

  const stats = useMemo(() => {
    const counts = new Map<string, number>();
    let runningCount = 0;
    let errorCount = 0;
    let firstStart = Infinity;
    let lastEnd = 0;
    let activeToolName = "";
    const images: ChatToolImage[] = [];

    for (const tool of tools) {
      counts.set(tool.toolName, (counts.get(tool.toolName) ?? 0) + 1);
      if (tool.status === "running") {
        runningCount++;
        activeToolName = tool.toolName;
      } else if (tool.status === "error" || tool.isError) {
        errorCount++;
      }
      if (tool.startedAt && tool.startedAt < firstStart) firstStart = tool.startedAt;
      if (tool.endedAt && tool.endedAt > lastEnd) lastEnd = tool.endedAt;
      if (tool.images?.length) images.push(...tool.images);
    }

    const breakdown = [...counts.entries()]
      .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
      .join(" · ");
    const spanMs = firstStart < Infinity && lastEnd > firstStart ? lastEnd - firstStart : null;
    return { counts, breakdown, runningCount, errorCount, spanMs, activeToolName, images };
  }, [tools]);

  const statusColor =
    stats.runningCount > 0
      ? "bg-[var(--status-warn)] pi-status-pulse"
      : stats.errorCount > 0
        ? "bg-[var(--status-err)]"
        : "bg-[var(--status-ok)]";

  const doneCount = tools.length - stats.runningCount;
  const heading =
    stats.runningCount > 0
      ? `正在执行工具 (${doneCount}/${tools.length})${stats.activeToolName ? ` · ${stats.activeToolName}` : ""}`
      : `已执行 ${tools.length} 次工具调用`;

  return (
    <div className="my-1.5 min-w-0 max-w-full rounded-[var(--pi-radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-w-0 flex items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-[var(--bg-subtle)]"
        style={{ transition: "background-color 150ms var(--ease-out)" }}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}
        <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        <span className="font-medium text-[var(--text-primary)] shrink-0 tabular-nums">
          {heading}
        </span>
        {stats.breakdown && (
          <span className="truncate font-mono-code text-[12px] text-[var(--text-muted)] flex-1 min-w-0">
            {stats.breakdown}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 shrink-0">
          {stats.errorCount > 0 && (
            <span className="text-[12px] text-[var(--status-err)] tabular-nums">
              {stats.errorCount} 失败
            </span>
          )}
          {stats.spanMs !== null && (
            <span className="tabular-nums text-[12px] text-[var(--text-faint)]">
              {formatDurationMs(stats.spanMs)}
            </span>
          )}
          <span className={`h-2 w-2 rounded-full ${statusColor}`} />
        </span>
      </button>

      {!expanded && stats.images.length > 0 && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40">
          <ImageThumbnailStrip images={stats.images} />
        </div>
      )}

      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-2.5 py-2 space-y-1">
          {tools.map((tool) => (
            <ToolCallBlockView key={tool.callId} block={tool} />
          ))}
        </div>
      )}
    </div>
  );
}

export function SubagentMailboxNoticeView({
  noticeId,
  text,
  meta,
  subagentsById,
  onOpenSubagent,
}: {
  text: string;
  noticeId?: string;
  meta?: ChatSubagentMailboxMeta;
  subagentsById?: Record<string, SubagentPreviewState>;
  onOpenSubagent?: (agentId: string) => void;
}) {
  const [expanded, setExpanded] = usePanel(`${React.useContext(ReadingSession)}:notice:${noticeId}`,false);
  const firstLine = useMemo(() => text.split(/\r?\n/, 1)[0]?.trim() || "子代理结果回报", [text]);
  const isError = meta?.status === "failed" || /\bfailed\b/i.test(firstLine);
  const isPaused = meta?.status === "budget_paused";
  const statusDot = isError
    ? "bg-[var(--status-err)]"
    : isPaused
      ? "bg-[var(--status-warn)]"
      : "bg-[var(--status-ok)]";
  const statusLabel =
    meta?.status === "completed"
      ? "已完成"
      : meta?.status === "failed"
        ? "异常结束"
        : meta?.status === "budget_paused"
          ? "预算暂停"
          : meta?.status === "aborted"
            ? "已中止"
            : meta?.status || "";

  const canJump = Boolean(meta?.agentId && onOpenSubagent && subagentsById?.[meta.agentId]);

  return (
    <div className="my-1.5 min-w-0 max-w-full rounded-[var(--pi-radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 overflow-hidden">
      <div className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-[12.5px]">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-[var(--text-primary)]"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="font-medium text-[var(--text-primary)] shrink-0">
            子代理回报{meta?.agentName ? ` · ${meta.agentName}` : ""}
          </span>
          {statusLabel && (
            <span className={`shrink-0 text-[12px] ${isError ? "text-[var(--status-err)]" : "text-[var(--text-muted)]"}`}>
              {statusLabel}
            </span>
          )}
          {meta?.turns !== undefined && (
            <span className="shrink-0 tabular-nums text-[12px] text-[var(--text-faint)]">
              {meta.turns} 轮
            </span>
          )}
          {!meta?.agentName && (
            <span className="min-w-0 flex-1 truncate text-[var(--text-muted)]">{firstLine}</span>
          )}
        </button>
        {canJump && (
          <button
            type="button"
            onClick={() => onOpenSubagent!(meta!.agentId!)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)]"
          >
            预览
            <ArrowUpRight className="h-3 w-3" />
          </button>
        )}
        <span className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`} />
      </div>
      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-72 overflow-y-auto">
          <MarkdownView content={text}/>
        </div>
      )}
    </div>
  );
}

export function InlineErrorBanner({ text }: { text: string }) {
  return (
    <div className="my-1.5 flex items-start gap-2 rounded-lg border border-[var(--status-err)]/45 bg-[var(--status-err-soft)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--status-err)] break-words">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1 whitespace-pre-wrap">{text}</div>
    </div>
  );
}

export function SubagentInlineCard({
  agent,
  onOpenPreview,
  onStop,
}: {
  agent: SubagentPreviewState;
  onOpenPreview: (agentId: string) => void;
  onStop: (agentId: string) => void;
}) {
  const { record, lastActivity } = agent;
  const isRunning = record.status === "running" || record.status === "queued";
  const isBudgetPaused = record.status === "budget_paused";
  const statusDot =
    isRunning
      ? "bg-[var(--status-warn)] pi-status-pulse"
      : isBudgetPaused
        ? "bg-[var(--status-warn)]"
        : record.status === "completed"
          ? "bg-[var(--status-ok)]"
          : record.status === "aborted"
            ? "bg-[var(--text-muted)]"
            : "bg-[var(--status-err)]";

  const costText =
    record.usage.costUsd > 0
      ? ` · ${record.usage.isEstimatedCost ? "~" : ""}${formatCostUsd(record.usage.costUsd)}`
      : "";

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpenPreview(record.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenPreview(record.id);
        }
      }}
      className="my-2 w-full min-w-0 rounded-[var(--pi-radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-left cursor-pointer hover:border-[var(--accent)] hover:bg-[var(--bg-subtle)]"
      style={{ transition: "border-color 160ms var(--ease-out), background-color 160ms var(--ease-out)" }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className={`h-2 w-2 rounded-full shrink-0 ${statusDot}`} />
        <span className="font-medium text-[13.5px] text-[var(--text-primary)] truncate">
          {record.name}
        </span>
        <span className="font-mono-code text-[12px] text-[var(--text-muted)] shrink-0">
          {record.role} · {record.runner}
        </span>
        {isBudgetPaused && (
          <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--status-warn)] shrink-0">
            预算暂停
          </span>
        )}
        {record.restoredFromHistory && !isRunning && (
          <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] shrink-0">
            历史
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 shrink-0">
          <span className="tabular-nums text-[12px] text-[var(--text-muted)]">
            {record.turns} 轮 · {formatTokens(record.usage.totalTokens)} Token{costText}
          </span>
          {isRunning && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onStop(record.id);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] font-medium text-[var(--status-err)] hover:bg-[var(--status-err-soft)]"
              style={{ transition: "background-color 150ms var(--ease-out)" }}
            >
              <Square className="h-3 w-3 fill-current" />
              停止
            </button>
          )}
          <span className="inline-flex items-center gap-0.5 text-[12.5px] font-medium text-[var(--accent)]">
            预览
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </span>
      </div>
      <div className="mt-1.5 text-[13px] text-[var(--text-secondary)] truncate">
        {lastActivity || record.lastError || record.lastSummary || record.task}
      </div>
    </div>
  );
}

export const UserMessageText = React.memo(function UserMessageText({
  text,
  skills,
}: {
  text: string;
  skills: SkillItem[];
}) {
  const { hasPlanPrefix, bodyText } = useMemo(() => {
    const match = /^\/plan(?:\s+([\s\S]*))?$/i.exec(text.trim());
    if (!match) return { hasPlanPrefix: false, bodyText: text };
    return { hasPlanPrefix: true, bodyText: (match[1] ?? "").trim() };
  }, [text]);

  const segments = useMemo(() => {
    if (!bodyText || skills.length === 0) return [{ kind: "text" as const, text: bodyText }];
    const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
    const re = /(?<![\w\\$])\$([\w-]+)/g;
    const out: Array<{ kind: "text"; text: string } | { kind: "skill"; skill: SkillItem }> = [];
    let last = 0;
    for (const m of bodyText.matchAll(re)) {
      const idx = m.index ?? 0;
      const skill = byLower.get(m[1].toLowerCase());
      if (!skill) continue;
      if (idx > last) out.push({ kind: "text", text: bodyText.slice(last, idx) });
      out.push({ kind: "skill", skill });
      last = idx + m[0].length;
    }
    if (last < bodyText.length) out.push({ kind: "text", text: bodyText.slice(last) });
    return out.length > 0 ? out : [{ kind: "text" as const, text: bodyText }];
  }, [bodyText, skills]);

  return (
    <div className="whitespace-pre-wrap break-words">
      {hasPlanPrefix && (
        <span
          title="Plan 规划模式任务"
          className="inline-flex items-center gap-1 align-baseline mr-1.5 rounded-[5px] bg-[var(--accent-soft)] px-1.5 py-[1px] text-[12.5px] font-medium text-[var(--accent)]"
        >
          <ClipboardList className="h-3.5 w-3.5 shrink-0 self-center" strokeWidth={1.9} />
          <span>Plan</span>
        </span>
      )}
      {segments.map((seg, idx) =>
        seg.kind === "skill" ? (
          <span
            key={`${seg.skill.name}-${idx}`}
            title={`技能 ${seg.skill.name}\n${seg.skill.filePath}`}
            className="inline-flex items-center gap-1 align-baseline mx-0.5 rounded-[5px] bg-[var(--accent-soft)] px-1.5 py-[1px] text-[13px] font-medium text-[var(--accent)]"
          >
            <SquareCode className="h-3.5 w-3.5 shrink-0 self-center" strokeWidth={1.9} />
            <span>{seg.skill.name}</span>
          </span>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      )}
    </div>
  );
});

export const CompactionCard = React.memo(function CompactionCard({
  message,
  onRevealSessionFile,
}: {
  message: ChatMessage;
  onRevealSessionFile?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const meta = message.compaction;
  const label = meta?.isBranchSummary ? "历史摘要" : "上下文已压缩";
  const tokensText =
    meta?.tokensBefore && meta.tokensBefore > 0
      ? `压缩前 ${formatTokens(meta.tokensBefore)} Token`
      : null;
  const archivedText =
    meta?.archivedTurns !== undefined && meta.archivedTurns > 0
      ? `含 ${meta.archivedTurns} 轮历史`
      : null;

  return (
    <div className="my-2 min-w-0 max-w-full">
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-[var(--border-subtle)]" />
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-[12.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          style={{ transition: "background-color 150ms var(--ease-out), border-color 150ms var(--ease-out)" }}
        >
          <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="font-medium text-[var(--text-primary)]">{label}</span>
          {tokensText && (
            <span className="hidden sm:inline tabular-nums text-[var(--text-muted)]">
              · {tokensText}
            </span>
          )}
          {archivedText && (
            <span className="hidden md:inline text-[var(--text-faint)]">
              · {archivedText}
            </span>
          )}
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
        </button>
        <div className="h-px flex-1 bg-[var(--border-subtle)]" />
      </div>

      {expanded && (
        <div className="mt-2.5 rounded-[var(--pi-radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2 text-[12px] text-[var(--text-muted)]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--text-secondary)]">历史摘要</span>
              {tokensText && <span className="tabular-nums">{tokensText}</span>}
              {archivedText && <span>· {archivedText}</span>}
            </div>
            <div className="flex items-center gap-2">
              {meta?.sessionFile && onRevealSessionFile && (
                <button
                  type="button"
                  onClick={() => onRevealSessionFile(meta.sessionFile!)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title="在资源管理器中查看完整原始会话日志"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>原始日志</span>
                </button>
              )}
              {message.text && <CopyButton text={message.text} />}
            </div>
          </div>

          {((meta?.readFiles && meta.readFiles.length > 0) ||
            (meta?.modifiedFiles && meta.modifiedFiles.length > 0)) && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2 text-[12px] text-[var(--text-muted)]">
              {meta.readFiles && meta.readFiles.length > 0 && (
                <span className="rounded bg-[var(--bg-subtle)] px-2 py-0.5 tabular-nums">
                  已读 {meta.readFiles.length} 个文件
                </span>
              )}
              {meta.modifiedFiles && meta.modifiedFiles.length > 0 && (
                <span className="rounded bg-[var(--bg-subtle)] px-2 py-0.5 tabular-nums text-[var(--text-secondary)]">
                  修改 {meta.modifiedFiles.length} 个文件
                </span>
              )}
            </div>
          )}

          <div className="max-h-[420px] overflow-y-auto px-4 py-3 text-[13px]">
            <MarkdownView content={message.text || "（无摘要内容）"} />
          </div>
        </div>
      )}
    </div>
  );
});

export function PermissionApprovalCard({
  request,
  onResolve,
}: {
  request: PermissionApprovalRequest;
  onResolve: (requestId: string, decision: PermissionDecision) => void;
}) {
  return (
    <div className="my-2.5 rounded-[var(--pi-radius-md)] border border-[var(--status-warn)] bg-[var(--status-warn-soft)] px-4 py-3">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0 text-[var(--status-warn)]" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              需要确认权限：<span className="font-mono-code">{request.toolName}</span>
            </span>
            <span className="text-[12px] text-[var(--text-muted)]">{request.reason}</span>
          </div>
          <pre className="mt-2 mb-3 max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono-code text-[12px] text-[var(--text-primary)] whitespace-pre-wrap break-all">
            {request.detail || request.summary}
          </pre>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onResolve(request.requestId, "allow-once")}
              className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              style={{ transition: "background-color 150ms var(--ease-out)" }}
            >
              本次允许
            </button>
            <button
              type="button"
              onClick={() => onResolve(request.requestId, "allow-session")}
              className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              style={{ transition: "background-color 150ms var(--ease-out)" }}
            >
              本会话允许
            </button>
            <button
              type="button"
              onClick={() => onResolve(request.requestId, "deny")}
              className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--status-err)] hover:bg-[var(--status-err-soft)]"
              style={{ transition: "background-color 150ms var(--ease-out)" }}
            >
              拒绝
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

type TurnBlock =
  | ChatContentBlock
  | { kind: "error"; id: string; text: string }
  | { kind: "subagent_mailbox"; id: string; text: string; meta?: ChatSubagentMailboxMeta };

export interface MessageBlocksProps {
  blocks: TurnBlock[];
  subagentsById?: Record<string, SubagentPreviewState>;
  onOpenSubagent?: (agentId: string) => void;
  onStopSubagent?: (agentId: string) => void;
  hideSubagentCards?: boolean;
  baseCwd?: string;
}

type RenderSegment =
  | { kind: "thinking"; block: ChatThinkingBlock }
  | { kind: "text"; block: Extract<ChatContentBlock, { kind: "text" }> }
  | { kind: "error"; block: { kind: "error"; id: string; text: string } }
  | { kind: "subagent_mailbox"; block: { kind: "subagent_mailbox"; id: string; text: string; meta?: ChatSubagentMailboxMeta } }
  | { kind: "tool_single"; block: ChatToolCallBlock }
  | { kind: "tool_group"; blocks: ChatToolCallBlock[] };

function segmentBlocks(blocks: TurnBlock[]): RenderSegment[] {
  const segments: RenderSegment[] = [];
  let toolRun: ChatToolCallBlock[] = [];

  const flushTools = () => {
    if (toolRun.length === 1) {
      segments.push({ kind: "tool_single", block: toolRun[0] });
    } else if (toolRun.length > 1) {
      segments.push({ kind: "tool_group", blocks: toolRun });
    }
    toolRun = [];
  };

  for (const block of blocks) {
    if (block.kind === "user_message") continue;
    if (block.kind === "tool") {
      toolRun.push(block);
    } else {
      flushTools();
      if (block.kind === "thinking") segments.push({ kind: "thinking", block });
      else if (block.kind === "error") segments.push({ kind: "error", block });
      else if (block.kind === "subagent_mailbox") segments.push({ kind: "subagent_mailbox", block });
      else segments.push({ kind: "text", block });
    }
  }
  flushTools();
  return segments;
}

function collectLinkedAgents(
  tools: ChatToolCallBlock[],
  subagentsById?: Record<string, SubagentPreviewState>,
): SubagentPreviewState[] {
  if (!subagentsById) return [];
  const seen = new Set<string>();
  const result: SubagentPreviewState[] = [];
  for (const tool of tools) {
    for (const id of tool.subagentIds ?? []) {
      if (seen.has(id)) continue;
      const agent = subagentsById[id];
      if (agent) {
        seen.add(id);
        result.push(agent);
      }
    }
  }
  return result;
}

export function MessageBlocks({
  blocks,
  subagentsById,
  onOpenSubagent,
  onStopSubagent,
  hideSubagentCards = false,
  baseCwd,
}: MessageBlocksProps) {
  const segments = useMemo(() => segmentBlocks(blocks), [blocks]);
  const session = React.useContext(ReadingSession);
  const notices = segments.filter(seg => seg.kind === "subagent_mailbox");

  return (
    <div className="min-w-0 max-w-full space-y-1.5">
      {segments.map((seg) => {
        if (seg.kind === "thinking") {
          return <ThinkingBlockView key={seg.block.id} block={seg.block} />;
        }
        if (seg.kind === "error") {
          return <InlineErrorBanner key={seg.block.id} text={seg.block.text} />;
        }
        if (seg.kind === "subagent_mailbox") {
          if (seg !== notices[0]) return null;
          const key = `${session}:reports:${seg.block.id}`;
          return <Fold key={key} id={key} title={`子代理汇报 · ${notices.length}`}>
            {notices.map(({block}) => <SubagentMailboxNoticeView key={block.id} noticeId={block.id}
              text={block.text} meta={block.meta} subagentsById={subagentsById} onOpenSubagent={onOpenSubagent}/>)}
          </Fold>;
        }
        if (seg.kind === "tool_single") {
          const linkedAgents = hideSubagentCards ? [] : collectLinkedAgents([seg.block], subagentsById);
          return (
            <div key={seg.block.callId} className="min-w-0 max-w-full">
              <ToolCallBlockView block={seg.block} />
              {linkedAgents.length > 0 && onOpenSubagent && onStopSubagent && (
                <div className="min-w-0 space-y-1.5">
                  {linkedAgents.map((agent) => (
                    <SubagentInlineCard
                      key={agent.record.id}
                      agent={agent}
                      onOpenPreview={onOpenSubagent}
                      onStop={onStopSubagent}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        }
        if (seg.kind === "tool_group") {
          const linkedAgents = hideSubagentCards ? [] : collectLinkedAgents(seg.blocks, subagentsById);
          return (
            <div key={seg.blocks[0].callId} className="min-w-0 max-w-full">
              <ToolCallGroupView tools={seg.blocks} />
              {linkedAgents.length > 0 && onOpenSubagent && onStopSubagent && (
                <div className="min-w-0 space-y-1.5">
                  {linkedAgents.map((agent) => (
                    <SubagentInlineCard
                      key={agent.record.id}
                      agent={agent}
                      onOpenPreview={onOpenSubagent}
                      onStop={onStopSubagent}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        }
        return (
          <div key={seg.block.id} className="min-w-0 max-w-full py-0.5">
            <MarkdownView content={seg.block.text} baseCwd={baseCwd} />
          </div>
        );
      })}
    </div>
  );
}

function MemoryCitationBar({ entries }: { entries: ChatMemoryCitationEntry[] }) {
  const { openFileLink } = useMediaActions();
  const [expanded, setExpanded] = useState(false);
  if (entries.length === 0) return null;

  return (
    <div
      data-testid="memory-citation-bar"
      className="mt-1.5 min-w-0 max-w-full rounded-[var(--pi-radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 overflow-hidden"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-w-0 flex items-center gap-2 px-3 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}
        <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
        <span className="font-medium text-[var(--text-primary)] shrink-0">
          已参考 {entries.length} 条记忆
        </span>
        <span className="truncate text-[var(--text-muted)] flex-1 min-w-0">
          {entries.map((e) => e.note).filter(Boolean).join(" · ")}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
          {entries.map((entry, idx) => {
            const loc =
              entry.lineStart !== undefined
                ? `${entry.path}:${entry.lineStart}${entry.lineEnd && entry.lineEnd !== entry.lineStart ? `-${entry.lineEnd}` : ""}`
                : entry.path;
            const targetHref = entry.absPath
              ? entry.lineStart !== undefined
                ? `${entry.absPath}#L${entry.lineStart}${entry.lineEnd ? `-L${entry.lineEnd}` : ""}`
                : entry.absPath
              : undefined;
            return (
              <div
                key={`${loc}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[12px]"
              >
                <span className="text-[var(--text-secondary)] min-w-0 flex-1">{entry.note}</span>
                {targetHref ? (
                  <button
                    type="button"
                    onClick={() => openFileLink(targetHref)}
                    title={`在右侧工作台查看记忆来源：${loc}`}
                    className="font-mono-code text-[11.5px] text-[var(--accent)] hover:underline truncate max-w-[300px]"
                  >
                    {loc}
                  </button>
                ) : (
                  <span className="font-mono-code text-[11.5px] text-[var(--text-muted)] truncate max-w-[300px]">
                    {loc}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface AssistantTurnViewProps {
  messages: ChatMessage[];
  subagentsById?: Record<string, SubagentPreviewState>;
  onOpenSubagent?: (agentId: string) => void;
  onStopSubagent?: (agentId: string) => void;
  baseCwd?: string;
}

export const AssistantTurnView = React.memo(function AssistantTurnView({
  messages,
  subagentsById,
  onOpenSubagent,
  onStopSubagent,
  baseCwd,
}: AssistantTurnViewProps) {
  // Preserve exact chronological order for text, thinking, tools, subagent mailbox notices, AND inline errors!
  const allBlocks = useMemo<TurnBlock[]>(() => {
    const out: TurnBlock[] = [];
    for (const m of messages) {
      if (m.role === "system" && m.subagentMailbox) {
        out.push({
          kind: "subagent_mailbox",
          id: m.id,
          text: m.text || "",
          meta: m.subagentMailbox,
        });
        continue;
      }
      if (m.blocks?.length) {
        out.push(...m.blocks);
      }
      if (m.errorMessage) {
        out.push({
          kind: "error",
          id: `${m.id}-error`,
          text: m.errorMessage,
        });
      }
    }
    return out;
  }, [messages]);

  const isTurnStreaming = messages.some((m) => m.isStreaming);

  // Split trailing final summary text blocks from preceding workflow steps
  // (thinking / tool calls / subagent cards & mailbox notices / intermediate errors / intermediate notes).
  const { workflowBlocks, finalTextBlocks, hasCollapsibleWorkflow, workflowSummary } = useMemo(() => {
    const lastMsg = messages[messages.length - 1];
    const endsWithReportOrLiveText =
      lastMsg?.role === "assistant" &&
      (Boolean(lastMsg.isFinalReport) ||
        (Boolean(lastMsg.isStreaming) && !(lastMsg.blocks ?? []).some((b) => b.kind === "tool")));

    let splitIdx = allBlocks.length;
    if (endsWithReportOrLiveText) {
      while (splitIdx > 0) {
        const candidate = allBlocks[splitIdx - 1];
        if (candidate.kind === "text" && candidate.text.trim().length > 0) {
          splitIdx--;
        } else {
          break;
        }
      }
    }
    const wf = allBlocks.slice(0, splitIdx);
    const finalTexts = allBlocks.slice(splitIdx);

    let toolCount = 0;
    let thinkingCount = 0;
    let errorCount = 0;
    let mailboxCount = 0;
    let runningTools = 0;
    let hasStreamingThinking = false;
    const wfTools: ChatToolCallBlock[] = [];
    const readImages: ChatToolImage[] = [];

    for (const b of wf) {
      if (b.kind === "tool") {
        toolCount++;
        wfTools.push(b);
        if (b.status === "running") runningTools++;
        else if (b.status === "error" || b.isError) errorCount++;
        if (b.images?.length) readImages.push(...b.images);
      } else if (b.kind === "thinking") {
        thinkingCount++;
        if (b.isStreaming) hasStreamingThinking = true;
      } else if (b.kind === "error") {
        errorCount++;
      } else if (b.kind === "subagent_mailbox") {
        mailboxCount++;
        if (b.meta?.status === "failed") errorCount++;
      }
    }

    const linkedAgents = collectLinkedAgents(wfTools, subagentsById);
    const activeLinkedAgents = linkedAgents.filter(
      (a) => a.record.status === "running" || a.record.status === "queued",
    );
    const canCollapse =
      finalTexts.length > 0 &&
      (toolCount >= 1 || mailboxCount >= 1 || errorCount >= 1 || wf.length >= 2);

    const parts: string[] = [];
    if (thinkingCount > 0) parts.push(`${thinkingCount} 次思考`);
    if (toolCount > 0) parts.push(`${toolCount} 次工具调用`);
    if (linkedAgents.length > 0) parts.push(`${linkedAgents.length} 个子代理`);
    else if (mailboxCount > 0) parts.push(`${mailboxCount} 条子代理回报`);

    return {
      workflowBlocks: wf,
      finalTextBlocks: finalTexts,
      hasCollapsibleWorkflow: canCollapse,
      workflowSummary: {
        parts: parts.join(" · "),
        errorCount,
        runningTools,
        hasStreamingThinking,
        linkedAgents,
        activeLinkedAgents,
        readImages,
      },
    };
  }, [allBlocks, subagentsById]);

  const [workflowChoice, setWorkflowExpanded] = usePanel<boolean | null>(
    `${React.useContext(ReadingSession)}:workflow:${messages[0]?.id}`,null);
  const workflowExpanded = workflowChoice ?? (!hasCollapsibleWorkflow || workflowSummary.runningTools > 0 || workflowSummary.hasStreamingThinking);

  const footerUsage = useMemo(() => {
    let lastTokens = 0;
    let totalCost = 0;
    let isEstimated = false;
    let modelLabel: string | undefined;
    for (const m of messages) {
      if (m.modelLabel) modelLabel = m.modelLabel;
      if (m.usage) {
        if (m.usage.totalTokens > 0) lastTokens = m.usage.totalTokens;
        totalCost += m.usage.costUsd;
        if (m.usage.isEstimatedCost) isEstimated = true;
      }
    }
    return lastTokens > 0
      ? { modelLabel, totalTokens: lastTokens, costUsd: totalCost, isEstimatedCost: isEstimated }
      : null;
  }, [messages]);

  const timing = useMemo(() => {
    const requests = messages.flatMap(m => m.requestStats ? [m.requestStats] : []);
    const last = requests.at(-1);
    if (!last) return undefined;
    const hit = messages.reduce((n,m)=>n+(m.usage?.cacheRead ?? 0),0);
    const input = messages.reduce((n,m)=>n+(m.usage?.input ?? 0)+(m.usage?.cacheWrite ?? 0),hit);
    const bytes = requests.reduce((n,r)=>n+r.bytes,0);
    const compact = requests.reduce((n,r)=>n+(r.compactionMs ?? 0),0);
    const retry = requests.reduce((n,r)=>n+r.retries,0);
    const first = requests.find(r=>r.ttftMs !== undefined)?.ttftMs;
    return [
      `本轮 ${requests.length} 次请求，序列化总量 ${(bytes/1024).toFixed(1)} KiB（压缩前）`,
      first !== undefined && `首个内容增量 ${(first/1000).toFixed(2)} 秒（从请求构造完成起）`,
      compact > 0 && `上下文压缩 ${(compact/1000).toFixed(2)} 秒`,
      `会话自动重试 ${retry} 次`,
      input > 0 && `输入缓存命中 ${(100*hit/input).toFixed(1)}%`,
    ].filter(Boolean).join("\n");
  }, [messages]);

  const costDisplay =
    footerUsage && footerUsage.costUsd > 0
      ? `${footerUsage.isEstimatedCost ? "≈" : ""}${formatCostUsd(footerUsage.costUsd)}`
      : null;

  const wfDotColor =
    workflowSummary.runningTools > 0 ||
    workflowSummary.hasStreamingThinking ||
    workflowSummary.activeLinkedAgents.length > 0
      ? "bg-[var(--status-warn)] pi-status-pulse"
      : workflowSummary.errorCount > 0
        ? "bg-[var(--status-err)]"
        : "bg-[var(--status-ok)]";

  return (
    <div className="space-y-1.5 min-w-0 max-w-full">
      {allBlocks.length === 0 ? (
        isTurnStreaming ? (
          <div className="inline-flex items-center gap-2 text-[13px] text-[var(--text-muted)]">
            <span className="h-2 w-2 rounded-full bg-[var(--accent)] pi-status-pulse" />
            <span>思考中…</span>
          </div>
        ) : null
      ) : hasCollapsibleWorkflow ? (
        <div className="min-w-0 max-w-full space-y-2">
          {/* Collapsible Preceding Workflow Bar above Final Summary (folds thinking, tools, subagents & intermediate errors) */}
          <div className="min-w-0 max-w-full rounded-[var(--pi-radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 overflow-hidden">
            <button
              type="button"
              onClick={() => {
                setWorkflowExpanded(!workflowExpanded);
              }}
              className="w-full min-w-0 flex items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
            >
              {workflowExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="font-medium text-[var(--text-primary)] shrink-0">
                {workflowExpanded ? "收起执行过程" : "查看执行过程"}
              </span>
              {workflowSummary.parts && (
                <span className="truncate text-[var(--text-muted)] flex-1 min-w-0">
                  {workflowSummary.parts}
                </span>
              )}
              <span className="ml-auto flex items-center gap-2 shrink-0">
                {workflowSummary.errorCount > 0 && (
                  <span className="text-[var(--status-err)] tabular-nums">
                    {workflowSummary.errorCount} 项异常
                  </span>
                )}
                <span className={`h-2 w-2 rounded-full ${wfDotColor}`} />
              </span>
            </button>

            {workflowExpanded && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
                <MessageBlocks
                  blocks={workflowBlocks}
                  subagentsById={subagentsById}
                  onOpenSubagent={onOpenSubagent}
                  onStopSubagent={onStopSubagent}
                  baseCwd={baseCwd}
                />
              </div>
            )}
          </div>

          {/* Keep ONLY actively-running subagent cards surfaced while live; completed/failed subagents stay folded cleanly inside workflow */}
          {!workflowExpanded &&
            workflowSummary.activeLinkedAgents.length > 0 &&
            onOpenSubagent &&
            onStopSubagent && (
              <div className="min-w-0 space-y-1.5">
                {workflowSummary.activeLinkedAgents.map((agent) => (
                  <SubagentInlineCard
                    key={agent.record.id}
                    agent={agent}
                    onOpenPreview={onOpenSubagent}
                    onStop={onStopSubagent}
                  />
                ))}
              </div>
            )}

          {/* Keep Codex-style thumbnails of images read during workflow accessible even when workflow is collapsed */}
          {!workflowExpanded && workflowSummary.readImages.length > 0 && (
            <ImageThumbnailStrip images={workflowSummary.readImages} compact />
          )}

          {/* Final Summary Answer */}
          <div className="min-w-0 max-w-full space-y-1.5">
            {finalTextBlocks.map((blk) =>
              blk.kind === "text" ? (
                <div key={blk.id} className="min-w-0 max-w-full py-0.5">
                  <MarkdownView content={blk.text} baseCwd={baseCwd} />
                </div>
              ) : null,
            )}
          </div>
        </div>
      ) : (
        <MessageBlocks
          blocks={allBlocks}
          subagentsById={subagentsById}
          onOpenSubagent={onOpenSubagent}
          onStopSubagent={onStopSubagent}
          baseCwd={baseCwd}
        />
      )}

      {!isTurnStreaming && (() => {
        const cited: ChatMemoryCitationEntry[] = [];
        const seen = new Set<string>();
        for (const m of messages) {
          for (const e of m.memoryCitation?.entries ?? []) {
            const k = `${e.path}:${e.lineStart ?? ""}-${e.lineEnd ?? ""}:${e.note}`;
            if (!seen.has(k)) {
              seen.add(k);
              cited.push(e);
            }
          }
        }
        return cited.length > 0 ? <MemoryCitationBar entries={cited} /> : null;
      })()}

      {!isTurnStreaming && footerUsage && (
        <div className="pt-1 flex items-center gap-3 text-[12px] tabular-nums text-[var(--text-faint)]">
          {footerUsage.modelLabel && <span>{footerUsage.modelLabel}</span>}
          <span tabIndex={timing ? 0 : undefined} title={timing} aria-label={timing} className={timing ? "cursor-help" : ""}>
            {formatTokens(footerUsage.totalTokens)} Token
          </span>
          {costDisplay && <span>{costDisplay}</span>}
        </div>
      )}
    </div>
  );
});
