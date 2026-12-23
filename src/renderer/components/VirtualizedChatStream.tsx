import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Paperclip, Pin, PinOff, Undo2 } from "lucide-react";
import type {
  ChatMessage,
  SkillItem,
  SubagentPreviewState,
} from "@shared/ipc";
import { AssistantTurnView, CompactionCard, UserMessageText } from "./MessageBlocks";
import type { LightboxImage } from "./MediaViewerContext";
import type { TurnNavItem } from "./TurnNavigatorRail";

export type TimelineItem =
  | { kind: "single"; message: ChatMessage }
  | { kind: "assistant_turn"; id: string; messages: ChatMessage[] };

export interface ChatTurnGroup {
  id: string;
  turnNumber: number;
  items: TimelineItem[];
  preview: string;
  isSubstantial: boolean;
  hasCompaction: boolean;
  timestamp?: number;
}

export interface VirtualizedChatStreamHandle {
  scrollToTurn: (groupIndex: number) => void;
  scrollToBottom: () => void;
}

export interface VirtualizedChatStreamProps {
  sessionId: string;
  timelineItems: TimelineItem[];
  skills: SkillItem[];
  subagentsById: Record<string, SubagentPreviewState>;
  activeWorkspace: string;
  isStreaming: boolean;
  onOpenSubagent: (agentId: string) => void;
  onStopSubagent: (agentId: string) => void;
  onRequestRevert: (target: { entryId: string; preview: string }) => void;
  onOpenImageLightbox: (image: LightboxImage) => void;
  onRevealSessionFile: (filePath: string) => void;
  onTurnNavChange: (turns: TurnNavItem[], activeGroupIndex: number) => void;
  /** Rendered below the last turn (streaming indicator, approvals, questions, plan card) */
  footerSlot?: React.ReactNode;
  turnExtras?: Map<string, React.ReactNode[]>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  stickToBottomRef: React.MutableRefObject<boolean>;
}

const VIRTUALIZE_THRESHOLD = 20;
const OVERSCAN_PX = 900;
const MIN_OVERSCAN_ITEMS = 4;
const TURN_GAP_PX = 24;

function cleanTurnPreview(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "（空消息）";
  return cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
}

export function groupTimelineIntoTurns(timelineItems: TimelineItem[]): ChatTurnGroup[] {
  const groups: ChatTurnGroup[] = [];
  let current: ChatTurnGroup | null = null;
  let userTurnCounter = 0;

  const finalize = (group: ChatTurnGroup) => {
    let toolCount = 0;
    let totalTextLen = 0;
    let hasCompaction = false;
    for (const item of group.items) {
      if (item.kind === "assistant_turn") {
        for (const m of item.messages) {
          for (const b of m.blocks ?? []) {
            if (b.kind === "tool") toolCount += 1;
            else if (b.kind === "text") totalTextLen += b.text.length;
          }
        }
      } else {
        if (item.message.compaction) hasCompaction = true;
        if (item.message.text) totalTextLen += item.message.text.length;
      }
    }
    group.hasCompaction = hasCompaction;
    group.isSubstantial = hasCompaction || toolCount >= 2 || totalTextLen >= 900;
  };

  for (const item of timelineItems) {
    if (item.kind === "single" && item.message.role === "user") {
      if (current) finalize(current);
      userTurnCounter += 1;
      const text = item.message.text || "";
      const fallbackLabel =
        item.message.attachments && item.message.attachments.length > 0
          ? `[附件] ${item.message.attachments[0].name}`
          : "（无文本）";
      current = {
        id: item.message.id,
        turnNumber: userTurnCounter,
        items: [item],
        preview: text.trim() ? cleanTurnPreview(text) : fallbackLabel,
        isSubstantial: false,
        hasCompaction: false,
        timestamp: item.message.timestamp,
      };
      groups.push(current);
    } else {
      if (!current) {
        const firstId = item.kind === "assistant_turn" ? item.id : item.message.id;
        const isCompaction = item.kind === "single" && Boolean(item.message.compaction);
        current = {
          id: firstId,
          turnNumber: 0,
          items: [item],
          preview: isCompaction ? "上下文压缩摘要" : "会话开场内容",
          isSubstantial: isCompaction,
          hasCompaction: isCompaction,
          timestamp: item.kind === "single" ? item.message.timestamp : item.messages[0]?.timestamp,
        };
        groups.push(current);
      } else {
        current.items.push(item);
      }
    }
  }

  if (current) finalize(current);
  return groups;
}

function estimateGroupHeight(group: ChatTurnGroup): number {
  let height = 24;
  for (const item of group.items) {
    if (item.kind === "single") {
      const msg = item.message;
      if (msg.role === "user") {
        const lines = Math.max(1, Math.ceil((msg.text?.length ?? 20) / 48));
        height += Math.min(260, 44 + lines * 22);
        if (msg.attachments && msg.attachments.length > 0) height += 54;
      } else if (msg.compaction) {
        height += 48;
      } else {
        height += 52;
      }
    } else {
      let textChars = 0;
      let hasWorkflow = false;
      for (const m of item.messages) {
        for (const b of m.blocks ?? []) {
          if (b.kind === "text") textChars += b.text.length;
          else if (b.kind === "tool" || b.kind === "thinking") hasWorkflow = true;
        }
      }
      if (hasWorkflow) height += 44;
      const estLines = Math.max(1, Math.ceil(textChars / 68));
      height += Math.min(520, 40 + estLines * 22);
    }
    height += 16;
  }
  return Math.max(88, Math.min(720, height));
}

function findIndexAtOffset(offsets: number[], targetY: number): number {
  const n = offsets.length;
  if (n === 0) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= targetY) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface TurnRowProps {
  group: ChatTurnGroup;
  groupIndex: number;
  highlighted: boolean;
  skills: SkillItem[];
  subagentsById: Record<string, SubagentPreviewState>;
  activeWorkspace: string;
  onOpenSubagent: (agentId: string) => void;
  onStopSubagent: (agentId: string) => void;
  onRequestRevert: (target: { entryId: string; preview: string }) => void;
  onOpenImageLightbox: (image: LightboxImage) => void;
  onRevealSessionFile: (filePath: string) => void;
  extra?: React.ReactNode;
  onMeasure: (id: string, groupIndex: number, height: number) => void;
}

const TurnRow = React.memo(function TurnRow({
  group,
  groupIndex,
  highlighted,
  skills,
  subagentsById,
  activeWorkspace,
  onOpenSubagent,
  onStopSubagent,
  onRequestRevert,
  onOpenImageLightbox,
  onRevealSessionFile,
  onMeasure, extra,
}: TurnRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const report = () => {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        onMeasure(group.id, groupIndex, Math.round(rect.height));
      }
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [group.id, groupIndex, onMeasure]);

  return (
    <div
      ref={rowRef}
      data-turn-group-id={group.id}
      data-turn-index={groupIndex}
      className={`space-y-5 pb-6 rounded-xl ${
        highlighted ? "ring-2 ring-[var(--accent)]/40 bg-[var(--accent-soft)]/25 px-2 -mx-2 pt-1.5" : ""
      }`}
      style={{ transition: "box-shadow 300ms var(--ease-out), background-color 300ms var(--ease-out)" }}
    >
      {group.items.map((item) => {
        if (item.kind === "assistant_turn") {
          return (
            <AssistantTurnView
              key={item.id}
              messages={item.messages}
              subagentsById={subagentsById}
              onOpenSubagent={onOpenSubagent}
              onStopSubagent={onStopSubagent}
              baseCwd={activeWorkspace}
            />
          );
        }

        const msg = item.message;
        if (msg.role === "user") {
          const canRevert = Boolean(msg.entryId);
          return (
            <div key={msg.id} className="group flex items-center justify-end gap-2">
              {canRevert && (
                <button
                  type="button"
                  onClick={() =>
                    onRequestRevert({
                      entryId: msg.entryId!,
                      preview: (msg.text || "").slice(0, 60),
                    })
                  }
                  title="撤回到发送此消息之前（同步回退文件更改）"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus:opacity-100 shrink-0"
                  style={{ transition: "opacity 150ms var(--ease-out), background-color 150ms var(--ease-out)" }}
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span>撤回</span>
                </button>
              )}
              <div className="max-w-[82%] rounded-[14px] bg-[var(--bg-user-bubble)] border border-[var(--border-subtle)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--text-primary)]">
                {msg.attachments && msg.attachments.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mb-2">
                    {msg.attachments.map((att) =>
                      att.isImage && att.dataUrl ? (
                        <div key={att.id} className="group/pin relative inline-flex">
                        <button
                          type="button"
                          onClick={() =>
                            onOpenImageLightbox({
                              dataUrl: att.dataUrl!,
                              label: att.name,
                              path: att.path || undefined,
                              mimeType: att.mimeType,
                            })
                          }
                          title={`${att.name} · 点击放大预览`}
                          className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)]"
                        >
                          <img
                            src={att.dataUrl}
                            alt={att.name}
                            className="block h-16 max-w-[140px] object-cover cursor-zoom-in"
                          />
                        </button>
                        {att.reference && (
                          <button type="button"
                            title={att.reference.pinned ? "取消固定参考图" : "固定参考图，后续请求会继续携带原图"}
                            aria-label={att.reference.pinned ? "取消固定参考图" : "固定参考图"}
                            aria-pressed={att.reference.pinned}
                            className={`absolute right-1 top-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1
                              ${att.reference.pinned ? "text-[var(--accent)]" : "text-[var(--text-secondary)] opacity-0 group-hover/pin:opacity-100 focus-visible:opacity-100"}`}
                            onClick={() => {
                              const {sessionId,ref,pinned} = att.reference!;
                              void window.euler.setImagePin(sessionId,ref,!pinned).catch(err=>window.alert(String(err.message ?? err)));
                            }}>
                            {att.reference.pinned ? <PinOff size={14}/> : <Pin size={14}/>}
                          </button>
                        )}
                        </div>
                      ) : (
                        <span
                          key={att.id}
                          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] text-[var(--text-secondary)]"
                        >
                          <Paperclip className="h-3 w-3" />
                          {att.name}
                        </span>
                      ),
                    )}
                  </div>
                )}
                <UserMessageText text={msg.text || ""} skills={skills} />
              </div>
            </div>
          );
        }

        if (msg.compaction) {
          return (
            <CompactionCard
              key={msg.id}
              message={msg}
              onRevealSessionFile={onRevealSessionFile}
            />
          );
        }

        return (
          <div
            key={msg.id}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2 text-[13px] text-[var(--text-secondary)] whitespace-pre-wrap"
          >
            {msg.text}
          </div>
        );
      })}
      {extra}
    </div>
  );
});

export const VirtualizedChatStream = React.forwardRef<
  VirtualizedChatStreamHandle,
  VirtualizedChatStreamProps
>(function VirtualizedChatStream(
  {
    sessionId,
    timelineItems,
    skills,
    subagentsById,
    activeWorkspace,
    isStreaming,
    onOpenSubagent,
    onStopSubagent,
    onRequestRevert,
    onOpenImageLightbox,
    onRevealSessionFile,
    onTurnNavChange,
    footerSlot, turnExtras,
    scrollContainerRef,
    stickToBottomRef,
  },
  ref,
) {
  const groups = useMemo(() => groupTimelineIntoTurns(timelineItems), [timelineItems]);
  const turnNavItems = useMemo<TurnNavItem[]>(
    () =>
      groups.map((g, idx) => ({
        groupIndex: idx,
        turnNumber: g.turnNumber,
        id: g.id,
        preview: g.preview,
        isSubstantial: g.isSubstantial,
        hasCompaction: g.hasCompaction,
        timestamp: g.timestamp,
      })),
    [groups],
  );

  // Per-session measured row height cache (keyed by `${sessionId}:${group.id}`)
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const [measureVersion, setMeasureVersion] = useState(0);
  const measureBatchRafRef = useRef<number | null>(null);

  const [scrollState, setScrollState] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: 720,
  });
  const [highlightedGroupId, setHighlightedGroupId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const pinnedJumpIdxRef = useRef<number | null>(null);
  const lastReportedActiveRef = useRef<number>(-1);
  const lastReportedTurnsRef = useRef<TurnNavItem[]>([]);

  const isVirtualized = groups.length > VIRTUALIZE_THRESHOLD;

  // Compute cumulative layout metrics for every group
  const layout = useMemo(() => {
    const offsets = new Array<number>(groups.length);
    const heights = new Array<number>(groups.length);
    let y = 0;
    for (let i = 0; i < groups.length; i++) {
      offsets[i] = y;
      const key = `${sessionId}:${groups[i].id}`;
      const h = measuredHeightsRef.current.get(key) ?? estimateGroupHeight(groups[i]) + TURN_GAP_PX;
      heights[i] = h;
      y += h;
    }
    return { offsets, heights, totalHeight: y };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, sessionId, measureVersion]);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Determine mounted slice [startIdx, endIdx]
  const { startIdx, endIdx, topSpacer, bottomSpacer } = useMemo(() => {
    const n = groups.length;
    if (n === 0) return { startIdx: 0, endIdx: -1, topSpacer: 0, bottomSpacer: 0 };
    if (!isVirtualized) {
      return { startIdx: 0, endIdx: n - 1, topSpacer: 0, bottomSpacer: 0 };
    }

    const { offsets, heights, totalHeight } = layout;
    const viewTop = scrollState.scrollTop;
    const viewBottom = viewTop + Math.max(300, scrollState.viewportHeight);

    let start: number;
    let end: number;

    if (stickToBottomRef.current && pinnedJumpIdxRef.current === null) {
      // Anchor smoothly to the tail of the conversation (e.g. on initial load of 281-turn session)
      end = n - 1;
      const minTop = Math.max(0, totalHeight - Math.max(400, scrollState.viewportHeight) - OVERSCAN_PX);
      start = Math.max(0, Math.min(findIndexAtOffset(offsets, minTop), n - 1 - MIN_OVERSCAN_ITEMS * 2));
    } else {
      const rawStart = findIndexAtOffset(offsets, Math.max(0, viewTop - OVERSCAN_PX));
      const rawEnd = findIndexAtOffset(offsets, Math.min(totalHeight, viewBottom + OVERSCAN_PX));
      start = Math.max(0, rawStart - MIN_OVERSCAN_ITEMS);
      end = Math.min(n - 1, rawEnd + MIN_OVERSCAN_ITEMS);
    }

    // Ensure click-jump target is always mounted immediately
    if (pinnedJumpIdxRef.current !== null) {
      const target = Math.max(0, Math.min(n - 1, pinnedJumpIdxRef.current));
      if (target < start) start = Math.max(0, target - 2);
      if (target > end) end = Math.min(n - 1, target + 2);
    }

    // Always keep the active tail mounted while streaming
    if (isStreaming && end < n - 1 && viewBottom >= totalHeight - OVERSCAN_PX * 1.5) {
      end = n - 1;
    }

    const top = offsets[start] ?? 0;
    const endBottom = (offsets[end] ?? 0) + (heights[end] ?? 0);
    const bottom = Math.max(0, totalHeight - endBottom);

    return { startIdx: start, endIdx: end, topSpacer: top, bottomSpacer: bottom };
  }, [groups.length, isVirtualized, layout, scrollState.scrollTop, scrollState.viewportHeight, isStreaming, stickToBottomRef]);

  const visibleRangeRef = useRef({ startIdx, endIdx });
  visibleRangeRef.current = { startIdx, endIdx };

  // Compute current active turn for the left navigation rail
  const activeGroupIndex = useMemo(() => {
    const n = groups.length;
    if (n === 0) return 0;
    const el = scrollContainerRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 36) {
      return n - 1;
    }
    if (stickToBottomRef.current && pinnedJumpIdxRef.current === null) {
      return n - 1;
    }
    const focalY = scrollState.scrollTop + Math.min(180, scrollState.viewportHeight * 0.28);
    return findIndexAtOffset(layout.offsets, Math.max(0, focalY));
  }, [groups.length, layout.offsets, scrollState.scrollTop, scrollState.viewportHeight, scrollContainerRef, stickToBottomRef]);

  // Notify parent when turn landmarks or active index change
  useEffect(() => {
    if (
      lastReportedTurnsRef.current !== turnNavItems ||
      lastReportedActiveRef.current !== activeGroupIndex
    ) {
      lastReportedTurnsRef.current = turnNavItems;
      lastReportedActiveRef.current = activeGroupIndex;
      onTurnNavChange(turnNavItems, activeGroupIndex);
    }
  }, [turnNavItems, activeGroupIndex, onTurnNavChange]);

  // Measure callback with scroll-anchoring compensation when rows above viewport resize
  const handleMeasure = useCallback(
    (id: string, groupIndex: number, height: number) => {
      const key = `${sessionId}:${id}`;
      const prev = measuredHeightsRef.current.get(key);
      if (prev !== undefined && Math.abs(prev - height) < 2) return;

      const prevEst = prev ?? layoutRef.current.heights[groupIndex] ?? height;
      const delta = height - prevEst;
      measuredHeightsRef.current.set(key, height);

      // Keep viewport rock-solid when scrolling up and an above-viewport row resolves to its true height
      const scrollEl = scrollContainerRef.current;
      if (
        scrollEl &&
        delta !== 0 &&
        !stickToBottomRef.current &&
        pinnedJumpIdxRef.current === null &&
        layoutRef.current.offsets[groupIndex] + prevEst <= scrollEl.scrollTop
      ) {
        scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
      }

      if (measureBatchRafRef.current === null) {
        measureBatchRafRef.current = requestAnimationFrame(() => {
          measureBatchRafRef.current = null;
          setMeasureVersion((v) => v + 1);
        });
      }
    },
    [sessionId, scrollContainerRef, stickToBottomRef],
  );

  // Attach throttled scroll & resize observers on the scroll container
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const syncScroll = () => {
      rafId = null;
      setScrollState((prev) =>
        Math.abs(prev.scrollTop - el.scrollTop) < 2 &&
        Math.abs(prev.viewportHeight - el.clientHeight) < 2
          ? prev
          : { scrollTop: el.scrollTop, viewportHeight: el.clientHeight },
      );
    };

    const onScroll = () => {
      if (rafId === null) {
        rafId = requestAnimationFrame(syncScroll);
      }
    };

    syncScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onScroll) : null;
    ro?.observe(el);

    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [scrollContainerRef, stickToBottomRef, sessionId]);

  // On session switch: pin to bottom immediately and settle after initial tail measurement
  useLayoutEffect(() => {
    pinnedJumpIdxRef.current = null;
    setHighlightedGroupId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    setScrollState({ scrollTop: el.scrollTop, viewportHeight: el.clientHeight });

    const raf1 = requestAnimationFrame(() => {
      if (stickToBottomRef.current && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        setScrollState({
          scrollTop: scrollContainerRef.current.scrollTop,
          viewportHeight: scrollContainerRef.current.clientHeight,
        });
      }
    });
    return () => cancelAnimationFrame(raf1);
  }, [sessionId, scrollContainerRef, stickToBottomRef]);

  // Keep pinned to bottom when new messages stream in or tail heights grow
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !stickToBottomRef.current || pinnedJumpIdxRef.current !== null) return;
    el.scrollTop = el.scrollHeight;
  }, [groups.length, measureVersion, isStreaming, scrollContainerRef, stickToBottomRef]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (measureBatchRafRef.current !== null) cancelAnimationFrame(measureBatchRafRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const scrollToTurn = useCallback(
    (groupIndex: number) => {
      const el = scrollContainerRef.current;
      if (!el || groups.length === 0) return;
      const clamped = Math.max(0, Math.min(groups.length - 1, groupIndex));
      const targetGroup = groups[clamped];
      if (!targetGroup) return;

      stickToBottomRef.current = clamped === groups.length - 1;
      pinnedJumpIdxRef.current = clamped;

      const approxTop = Math.max(0, (layoutRef.current.offsets[clamped] ?? 0) - 16);
      el.scrollTop = approxTop;
      setScrollState({ scrollTop: el.scrollTop, viewportHeight: el.clientHeight });

      // Refine position once the target turn is mounted in DOM
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const container = scrollContainerRef.current;
          if (!container) return;
          const domNode = container.querySelector<HTMLElement>(
            `[data-turn-index="${clamped}"]`,
          );
          if (domNode) {
            const cRect = container.getBoundingClientRect();
            const nRect = domNode.getBoundingClientRect();
            const nextTop = Math.max(0, container.scrollTop + (nRect.top - cRect.top) - 16);
            container.scrollTop = nextTop;
            setScrollState({ scrollTop: nextTop, viewportHeight: container.clientHeight });
          }
          pinnedJumpIdxRef.current = null;
        });
      });

      // Brief focus highlight so user immediately sees the landed turn
      setHighlightedGroupId(targetGroup.id);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedGroupId(null);
        highlightTimerRef.current = null;
      }, 900);
    },
    [groups, scrollContainerRef, stickToBottomRef],
  );

  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    pinnedJumpIdxRef.current = null;
    stickToBottomRef.current = true;
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    setScrollState({ scrollTop: el.scrollTop, viewportHeight: el.clientHeight });
  }, [scrollContainerRef, stickToBottomRef]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToTurn,
      scrollToBottom,
    }),
    [scrollToTurn, scrollToBottom],
  );

  const visibleGroups =
    endIdx >= startIdx ? groups.slice(startIdx, endIdx + 1) : [];

  return (
    <div
      data-testid="virtualized-chat-stream"
      data-virtualized={isVirtualized ? "true" : "false"}
      data-total-turns={groups.length}
      data-mounted-turns={visibleGroups.length}
      className="mx-auto w-full max-w-[820px]"
    >
      {topSpacer > 0 && (
        <div
          aria-hidden="true"
          style={{ height: `${topSpacer}px` }}
          className="w-full shrink-0"
        />
      )}

      {visibleGroups.map((group, offset) => {
        const groupIndex = startIdx + offset;
        return (
          <TurnRow
            key={group.id}
            group={group}
            groupIndex={groupIndex}
            highlighted={highlightedGroupId === group.id}
            skills={skills}
            subagentsById={subagentsById}
            activeWorkspace={activeWorkspace}
            onOpenSubagent={onOpenSubagent}
            onStopSubagent={onStopSubagent}
            onRequestRevert={onRequestRevert}
            onOpenImageLightbox={onOpenImageLightbox}
            onRevealSessionFile={onRevealSessionFile}
            extra={turnExtras?.get(group.id)} onMeasure={handleMeasure}
          />
        );
      })}

      {bottomSpacer > 0 && (
        <div
          aria-hidden="true"
          style={{ height: `${bottomSpacer}px` }}
          className="w-full shrink-0"
        />
      )}

      {footerSlot && <div className="space-y-4">{footerSlot}</div>}
    </div>
  );
});
