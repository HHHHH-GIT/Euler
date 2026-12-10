import React, { useEffect, useRef, useState } from "react";
import { RefreshCw, Minimize2 } from "lucide-react";
import type { ContextWindowSnapshot } from "@shared/ipc";
import { formatCostUsd, formatExactTokens, formatTokens } from "@renderer/utils/format";

export interface ContextPopoverProps {
  snapshot: ContextWindowSnapshot;
  activeModelLabel: string;
  onRefresh: () => Promise<void>;
  onCompactNow: () => Promise<void>;
  disabled?: boolean;
}

function formatBillingValue(costUsd: number, totalTokens: number, isEstimated?: boolean): string {
  if (costUsd > 0) {
    return `${isEstimated ? "≈" : ""}${formatCostUsd(costUsd)}`;
  }
  if (totalTokens > 0) {
    return "订阅账号";
  }
  return "$0.00";
}

export function ContextPopover({
  snapshot,
  activeModelLabel,
  onRefresh,
  onCompactNow,
  disabled,
}: ContextPopoverProps) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [compacting, setCompacting] = useState(false);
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

  const effectiveLimit = snapshot.effectiveLimit || 524288;
  const usedTokens = snapshot.usedTokens;
  const pct =
    snapshot.percent !== null && Number.isFinite(snapshot.percent)
      ? Math.max(0, Math.min(100, snapshot.percent))
      : usedTokens !== null
        ? Math.max(0, Math.min(100, (usedTokens / effectiveLimit) * 100))
        : 0;
  const displayPct = Math.round(pct);

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - pct / 100);
  const ringStroke =
    pct >= 92
      ? "var(--status-err)"
      : pct >= 80
        ? "var(--status-warn)"
        : "var(--text-primary)";

  const instrPct = Math.min(100, (snapshot.instructionsAndToolsTokens / effectiveLimit) * 100);
  const convPct = Math.min(Math.max(0, 100 - instrPct), (snapshot.conversationTokens / effectiveLimit) * 100);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setTimeout(() => setRefreshing(false), 300);
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    try {
      await onCompactNow();
      setOpen(false);
    } finally {
      setCompacting(false);
    }
  };

  const sessionCostStr = formatBillingValue(
    snapshot.sessionUsage.costUsd,
    snapshot.sessionUsage.totalTokens,
    snapshot.sessionUsage.isEstimatedCost,
  );
  const subagentCostStr = formatBillingValue(
    snapshot.subagentUsage.costUsd,
    snapshot.subagentUsage.totalTokens,
    snapshot.subagentUsage.isEstimatedCost,
  );

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void handleRefresh();
        }}
        title={`上下文窗口：${usedTokens !== null ? `已用 ${displayPct}% (${formatTokens(usedTokens)} / ${formatTokens(effectiveLimit)})` : `就绪 (${formatTokens(effectiveLimit)})`}`}
        className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--bg-hover)] focus:outline-none"
        style={{ transition: "background-color 150ms var(--ease-out)" }}
      >
        <svg className="h-5 w-5 -rotate-90" viewBox="0 0 22 22" aria-hidden="true">
          <circle
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            stroke="var(--border-default)"
            strokeWidth="2.4"
          />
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
          className="absolute bottom-12 right-0 z-50 w-[320px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-4 text-[13px]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          {/* Header */}
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-[13px] font-medium text-[var(--text-muted)]">上下文窗口</span>
            {usedTokens !== null && usedTokens > 0 && (
              <button
                type="button"
                disabled={disabled || compacting}
                onClick={() => void handleCompact()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-40"
                style={{ transition: "background-color 150ms var(--ease-out)" }}
              >
                <Minimize2 className="h-3 w-3" />
                {compacting ? "压缩中…" : "立即压缩"}
              </button>
            )}
          </div>

          {/* Primary percentage + ratio */}
          <div className="flex items-baseline justify-between gap-2 mb-2">
            <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
              已用 {usedTokens !== null ? `${displayPct}%` : "0%"}
            </span>
            <span className="text-[13px] tabular-nums text-[var(--text-muted)]">
              {usedTokens !== null ? formatTokens(usedTokens) : "0"} / {formatTokens(effectiveLimit)} Token
            </span>
          </div>

          {/* Segmented progress bar */}
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--ctx-free)] mb-3.5">
            {instrPct > 0 && (
              <div
                className="h-full bg-[var(--ctx-instructions)]"
                style={{ width: `${instrPct}%`, transition: "width 200ms var(--ease-out)" }}
              />
            )}
            {convPct > 0 && (
              <div
                className="h-full bg-[var(--ctx-conversation)]"
                style={{ width: `${convPct}%`, transition: "width 200ms var(--ease-out)" }}
              />
            )}
          </div>

          {/* Breakdown rows */}
          <div className="space-y-2 mb-3.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                <span className="h-2 w-2 rounded-full bg-[var(--ctx-instructions)]" />
                系统与工具
              </span>
              <span className="tabular-nums text-[var(--text-primary)]">
                {formatTokens(snapshot.instructionsAndToolsTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                <span className="h-2 w-2 rounded-full bg-[var(--ctx-conversation)]" />
                对话历史
              </span>
              <span className="tabular-nums text-[var(--text-primary)]">
                {formatTokens(snapshot.conversationTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                <span className="h-2 w-2 rounded-full bg-[var(--ctx-free)] border border-[var(--border-default)]" />
                剩余可用
              </span>
              <span className="tabular-nums text-[var(--text-primary)]">
                {formatTokens(snapshot.freeTokens)}
              </span>
            </div>
          </div>

          {/* Divider */}
          <div className="border-t border-[var(--border-subtle)] my-3" />

          {/* Usage Section */}
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-[13px] font-medium text-[var(--text-muted)]">用量与费用</span>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              style={{ transition: "background-color 150ms var(--ease-out)" }}
              title="刷新用量"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          </div>

          {snapshot.quotaLimits && snapshot.quotaLimits.length > 0 ? (
            <div className="space-y-2.5">
              {snapshot.quotaLimits.map((q, idx) => {
                const qr = 7;
                const qc = 2 * Math.PI * qr;
                const qoff = qc * (1 - Math.max(0, Math.min(100, q.percentLeft)) / 100);
                return (
                  <div key={`${q.group}-${q.label}-${idx}`}>
                    {(idx === 0 || snapshot.quotaLimits![idx - 1].group !== q.group) && (
                      <div className="font-semibold text-[var(--text-primary)] mb-1">{q.group}</div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[var(--text-secondary)]">{q.label}</div>
                        {q.resetHint && <div className="text-[12px] text-[var(--text-muted)]">{q.resetHint}</div>}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="tabular-nums text-[var(--text-secondary)]">剩余 {q.percentLeft}%</span>
                        <svg className="h-4 w-4 -rotate-90" viewBox="0 0 18 18">
                          <circle cx="9" cy="9" r={qr} fill="none" stroke="var(--border-default)" strokeWidth="2" />
                          <circle
                            cx="9"
                            cy="9"
                            r={qr}
                            fill="none"
                            stroke="var(--status-ok)"
                            strokeWidth="2"
                            strokeDasharray={qc}
                            strokeDashoffset={qoff}
                          />
                        </svg>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="font-medium text-[var(--text-primary)] truncate" title={activeModelLabel}>
                {activeModelLabel || "当前会话"}
              </div>
              <div className="flex items-center justify-between text-[var(--text-secondary)]">
                <span>输入 Token</span>
                <span className="tabular-nums text-[var(--text-primary)]">
                  {formatExactTokens(snapshot.sessionUsage.inputTokens)}
                </span>
              </div>
              {snapshot.sessionUsage.cacheReadTokens > 0 && (
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>缓存命中</span>
                  <span className="tabular-nums text-[var(--text-primary)]">
                    {formatExactTokens(snapshot.sessionUsage.cacheReadTokens)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between text-[var(--text-secondary)]">
                <span>输出 Token</span>
                <span className="tabular-nums text-[var(--text-primary)]">
                  {formatExactTokens(snapshot.sessionUsage.outputTokens)}
                </span>
              </div>
              <div className="flex items-center justify-between pt-1.5 border-t border-[var(--border-subtle)]">
                <span className="text-[var(--text-secondary)]">本次对话</span>
                <span
                  className="font-medium tabular-nums text-[var(--text-primary)]"
                  title={snapshot.sessionUsage.isEstimatedCost ? "按官方 API 单价估算" : undefined}
                >
                  {formatTokens(snapshot.sessionUsage.totalTokens)} · {sessionCostStr}
                </span>
              </div>
              {snapshot.subagentUsage.totalTokens > 0 && (
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>子代理合计</span>
                  <span
                    className="tabular-nums text-[var(--text-primary)]"
                    title={snapshot.subagentUsage.isEstimatedCost ? "按官方 API 单价估算" : undefined}
                  >
                    {formatTokens(snapshot.subagentUsage.totalTokens)} · {subagentCostStr}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
