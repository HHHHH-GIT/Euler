import React, { useState } from "react";
import { Files, GitCompareArrows, Bot, PanelRightClose } from "lucide-react";
import type { AttachmentItem, SubagentPreviewState } from "@shared/ipc";
import { FileExplorerPane, type ExternalFilePreviewRequest } from "./FileExplorerPane";
import { DiffWorktreesPane } from "./DiffWorktreesPane";
import { SubagentPreviewPane } from "./SubagentPreviewPane";

export type WorkbenchTab = "files" | "changes" | "subagents";

export interface RightWorkbenchProps {
  activeTab: WorkbenchTab;
  onTabChange: (tab: WorkbenchTab) => void;
  activeWorkspace: string;
  activeSessionId: string;
  refreshTick: number;
  subagents: SubagentPreviewState[];
  selectedSubagentId: string | null;
  locator?:import("@shared/ipc").ExpertLocator; runs?:import("@shared/ipc").ExpertRunState[];
  onSelectSubagent: (agentId: string, locator?:import("@shared/ipc").ExpertLocator) => void;
  onStopSubagent: (agentId: string, cleanupWorktree?: boolean) => Promise<void>;
  onSendToSubagent: (
    agentId: string,
    message: string,
    delivery: "steer" | "followUp",
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  defaultContextWindow?: number;
  filePreviewRequest?: ExternalFilePreviewRequest | null;
  onInsertPathReference?: (relativePath: string) => void;
  onClose?: () => void;
  windowControls?: React.ReactNode;
}

const tabs: Array<{ id: WorkbenchTab; label: string; icon: typeof Files }> = [
  { id: "files", label: "文件", icon: Files },
  { id: "changes", label: "变更", icon: GitCompareArrows },
  { id: "subagents", label: "子代理", icon: Bot },
];

export function RightWorkbench({
  activeTab,
  onTabChange,
  activeWorkspace,
  activeSessionId,
  refreshTick,
  subagents,
  selectedSubagentId,
  locator, runs,
  onSelectSubagent,
  onStopSubagent,
  onSendToSubagent,
  defaultContextWindow,
  filePreviewRequest,
  onInsertPathReference,
  onClose,
  windowControls,
}: RightWorkbenchProps) {
  const [focusedWorktreePath, setFocusedWorktreePath] = useState<string | null>(null);
  const runningCount = subagents.filter(
    ({ record }) => record.status === "running" || record.status === "queued",
  ).length;
  const inspectWorktree = (path: string) => {
    setFocusedWorktreePath(path);
    onTabChange("changes");
  };

  return (
    <aside className="flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden border-l border-[var(--border-default)] bg-[var(--bg-sidebar)]">
      <header className="pi-drag-region flex h-[44px] w-full shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] pl-2 pr-0">
        <nav className="pi-no-drag flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto" aria-label="右侧工作台标签">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => onTabChange(id)}
              aria-current={activeTab === id ? "page" : undefined}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded px-2.5 text-[13px] ${
                activeTab === id
                  ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{label}</span>
              {id === "subagents" && runningCount > 0 && (
                <span className="ml-0.5 inline-flex min-w-4 items-center justify-center gap-1 text-[12.5px] tabular-nums text-[var(--status-warn)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-warn)] pi-status-pulse" />
                  {runningCount}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="pi-no-drag flex h-full shrink-0 items-center">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="收起右侧工作台"
              className="mx-1 shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelRightClose className="h-4 w-4" />
            </button>
          )}
          {windowControls && (
            <div className="flex h-full items-stretch border-l border-[var(--border-subtle)]">
              {windowControls}
            </div>
          )}
        </div>
      </header>
      <div className="flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
        {activeTab === "files" && (
          <FileExplorerPane
            activeWorkspace={activeWorkspace}
            refreshTick={refreshTick}
            externalPreviewRequest={filePreviewRequest}
            onInsertPathReference={onInsertPathReference}
          />
        )}
        {activeTab === "changes" && (
          <DiffWorktreesPane
            activeWorkspace={activeWorkspace}
            activeSessionId={activeSessionId}
            refreshTick={refreshTick}
            focusedWorktreePath={focusedWorktreePath}
            onClearFocusedWorktree={() => setFocusedWorktreePath(null)}
          />
        )}
        {activeTab === "subagents" && (
          <SubagentPreviewPane sessionId={activeSessionId}
            activeWorkspace={activeWorkspace}
            subagents={subagents}
            selectedAgentId={selectedSubagentId}
            locator={locator} runs={runs} onSelectAgent={onSelectSubagent}
            onStopAgent={onStopSubagent}
            onSendToAgent={onSendToSubagent}
            onInspectWorktreeDiff={inspectWorktree}
            defaultContextWindow={defaultContextWindow}
          />
        )}
      </div>
    </aside>
  );
}
