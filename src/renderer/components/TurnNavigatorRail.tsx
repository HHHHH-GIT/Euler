import React, { useEffect, useMemo, useRef, useState } from "react";

export interface TurnNavItem {
  groupIndex: number;
  turnNumber: number;
  id: string;
  preview: string;
  isSubstantial: boolean;
  hasCompaction: boolean;
  timestamp?: number;
}

export interface TurnNavigatorRailProps {
  turns: TurnNavItem[];
  activeGroupIndex: number;
  onJumpToTurn: (groupIndex: number) => void;
}

export const TurnNavigatorRail = React.memo(function TurnNavigatorRail({
  turns,
  activeGroupIndex,
  onJumpToTurn,
}: TurnNavigatorRailProps) {
  const [hovered, setHovered] = useState<{ item: TurnNavItem; top: number } | null>(null);
  const railContainerRef = useRef<HTMLDivElement>(null);
  const scrollListRef = useRef<HTMLDivElement>(null);
  const activeButtonRef = useRef<HTMLButtonElement>(null);

  // Only show the navigation rail once the conversation has at least 2 turns
  const visible = turns.length >= 2;

  // Keep the active turn dot centered inside the rail when conversations have 50–300+ turns
  useEffect(() => {
    if (!visible) return;
    const btn = activeButtonRef.current;
    const list = scrollListRef.current;
    if (!btn || !list) return;
    const btnTop = btn.offsetTop;
    const btnBottom = btnTop + btn.offsetHeight;
    const viewTop = list.scrollTop;
    const viewBottom = viewTop + list.clientHeight;
    if (btnTop < viewTop + 20 || btnBottom > viewBottom - 20) {
      list.scrollTo({
        top: Math.max(0, btnTop - list.clientHeight / 2 + btn.offsetHeight / 2),
        behavior: "smooth",
      });
    }
  }, [activeGroupIndex, visible]);

  const totalUserTurns = useMemo(
    () => turns.filter((t) => t.turnNumber > 0).length,
    [turns],
  );

  if (!visible) return null;

  const updateHover = (item: TurnNavItem, buttonEl: HTMLButtonElement) => {
    const container = railContainerRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    const btnRect = buttonEl.getBoundingClientRect();
    const rawCenterY = btnRect.top - containerRect.top + btnRect.height / 2;
    const clampedY = Math.max(
      28,
      Math.min(Math.max(28, containerRect.height - 28), rawCenterY),
    );
    setHovered({ item, top: clampedY });
  };

  return (
    <div
      ref={railContainerRef}
      data-testid="turn-navigator-rail"
      onMouseLeave={() => setHovered(null)}
      className="pointer-events-auto absolute left-2 top-1/2 z-20 -translate-y-1/2 select-none"
      aria-label="对话轮次快速定位"
    >
      <div
        ref={scrollListRef}
        className="pi-rail-scroll flex max-h-[60vh] flex-col items-center overflow-y-auto rounded-full px-1 py-2"
      >
        {turns.map((turn) => {
          const isActive = turn.groupIndex === activeGroupIndex;
          const isHovered = hovered?.item.groupIndex === turn.groupIndex;
          const label =
            turn.turnNumber > 0 ? `第 ${turn.turnNumber} 轮` : "上下文摘要";

          return (
            <button
              key={turn.id}
              ref={isActive ? activeButtonRef : undefined}
              type="button"
              data-testid={`turn-nav-dot-${turn.groupIndex}`}
              data-active={isActive ? "true" : "false"}
              aria-label={`${label}：${turn.preview}`}
              onMouseEnter={(e) => updateHover(turn, e.currentTarget)}
              onFocus={(e) => updateHover(turn, e.currentTarget)}
              onBlur={() => setHovered((curr) => (curr?.item.groupIndex === turn.groupIndex ? null : curr))}
              onClick={() => onJumpToTurn(turn.groupIndex)}
              className="group flex w-4 shrink-0 items-center justify-center py-[3px] focus:outline-none"
            >
              <span
                className={`block rounded-full ${
                  turn.isSubstantial
                    ? isActive
                      ? "h-[13px] w-[4.5px] bg-[var(--text-primary)]"
                      : isHovered
                        ? "h-[13px] w-[4px] bg-[var(--text-secondary)]"
                        : "h-[11px] w-[3px] bg-[var(--text-faint)]/65"
                    : isActive
                      ? "h-[5.5px] w-[5.5px] bg-[var(--text-primary)]"
                      : isHovered
                        ? "h-[5px] w-[5px] bg-[var(--text-secondary)]"
                        : "h-[4px] w-[4px] bg-[var(--text-faint)]/65"
                }`}
                style={{
                  transition:
                    "background-color 140ms var(--ease-out), width 140ms var(--ease-out), height 140ms var(--ease-out)",
                }}
              />
            </button>
          );
        })}
      </div>

      {/* Hover Tooltip Preview */}
      {hovered && (
        <div
          data-testid="turn-navigator-tooltip"
          style={{
            top: `${Math.max(18, hovered.top)}px`,
            transform: "translateY(-50%)",
          }}
          className="pointer-events-none absolute left-7 z-30 w-[232px] rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 shadow-[var(--pi-shadow-lg)]"
        >
          <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-muted)]">
            <span className="tabular-nums text-[var(--text-secondary)]">
              {hovered.item.turnNumber > 0
                ? `第 ${hovered.item.turnNumber} / ${totalUserTurns} 轮`
                : "上下文摘要"}
            </span>
            {hovered.item.hasCompaction && (
              <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                含压缩
              </span>
            )}
          </div>
          <div className="mt-1 line-clamp-2 break-words text-[12px] leading-snug text-[var(--text-primary)]">
            {hovered.item.preview}
          </div>
        </div>
      )}
    </div>
  );
});
