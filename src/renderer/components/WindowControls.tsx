import React from "react";
import { Minus, Square, Copy, X } from "lucide-react";

export interface WindowControlsProps {
  isMaximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function WindowControls({
  isMaximized,
  onMinimize,
  onToggleMaximize,
  onClose,
}: WindowControlsProps) {
  return (
    <div className="pi-no-drag flex h-full shrink-0 items-stretch select-none">
      <button
        type="button"
        onClick={onMinimize}
        title="最小化"
        aria-label="最小化"
        className="flex w-[42px] items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        style={{ transition: "background-color 120ms var(--ease-out), color 120ms var(--ease-out)" }}
      >
        <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
      </button>
      <button
        type="button"
        onClick={onToggleMaximize}
        title={isMaximized ? "还原窗口" : "最大化"}
        aria-label={isMaximized ? "还原窗口" : "最大化"}
        className="flex w-[42px] items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        style={{ transition: "background-color 120ms var(--ease-out), color 120ms var(--ease-out)" }}
      >
        {isMaximized ? (
          <Copy className="h-3 w-3 -scale-x-100" strokeWidth={1.75} />
        ) : (
          <Square className="h-3 w-3" strokeWidth={1.75} />
        )}
      </button>
      <button
        type="button"
        onClick={onClose}
        title="关闭"
        aria-label="关闭"
        className="flex w-[44px] items-center justify-center text-[var(--text-secondary)] hover:bg-[#e81123] hover:text-white"
        style={{ transition: "background-color 120ms var(--ease-out), color 120ms var(--ease-out)" }}
      >
        <X className="h-4 w-4" strokeWidth={1.75} />
      </button>
    </div>
  );
}
