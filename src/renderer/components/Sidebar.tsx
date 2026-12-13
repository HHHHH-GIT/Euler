import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  FolderPlus,
  Search,
  ChevronDown,
  ChevronRight,
  Settings,
  Sun,
  Moon,
  Blocks,
  Plug,
  Trash2,
  Pencil,
  Check,
  X,
  Folder,
  FolderOpen,
  Loader2,
  MessageSquare,
  Pin,
  PinOff,
  GitFork,
  FolderInput,
  Brain,
  Workflow,
} from "lucide-react";
import type { SessionSummary, ThemeMode, WorkspaceEntry } from "@shared/ipc";
import { formatRelativeTime } from "@renderer/utils/format";
import { EulerLogo } from "./EulerLogo";

export type SettingsTabId =
  | "models"
  | "providers"
  | "expert"
  | "memory"
  | "skills"
  | "mcp"
  | "permissions"
  | "appearance";

export interface SidebarProps {
  workspaces: WorkspaceEntry[];
  activeWorkspace: string;
  sessions: SessionSummary[];
  activeSessionFile: string | null;
  switchingSessionFile?: string | null;
  activeView: "chat" | "settings";
  theme: ThemeMode;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  expertModeEnabled: boolean;
  onToggleExpertMode: (enabled: boolean) => void | Promise<void>;
  onAddWorkspace: () => Promise<void>;
  onSelectWorkspace: (workspacePath: string) => Promise<void>;
  onRemoveWorkspace: (workspacePath: string) => Promise<void>;
  onNewSession: (workspacePath?: string) => Promise<void>;
  onSelectSession: (sessionFilePath: string) => Promise<void>;
  onRenameSession: (sessionFilePath: string, name: string) => Promise<void>;
  onRequestDeleteSession: (session: SessionSummary) => void;
  onTogglePinSession: (sessionId: string) => Promise<void>;
  onReorderSessions: (workspacePath: string, orderedSessionIds: string[]) => Promise<void>;
  onForkSession: (sessionFilePath: string) => Promise<void>;
  onMoveSessionToWorkspace: (
    sessionFilePath: string,
    targetWorkspacePath: string,
    insertBeforeSessionId?: string,
  ) => Promise<void>;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onToggleTheme: () => void;
}

type ContextMenuState = {
  session: SessionSummary;
  x: number;
  y: number;
};

type DropTargetState =
  | { kind: "workspace"; workspacePath: string }
  | { kind: "session"; sessionId: string; workspacePath: string; position: "before" | "after" }
  | null;

function normalizePathKey(p: string): string {
  return p.replace(/[\\/]+$/, "").toLowerCase();
}

function sortWorkspaceSessions(list: SessionSummary[]): SessionSummary[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    if (a.orderIndex !== undefined && b.orderIndex !== undefined && a.orderIndex !== b.orderIndex) {
      return a.orderIndex - b.orderIndex;
    }
    if (a.orderIndex === undefined && b.orderIndex !== undefined) return -1;
    if (a.orderIndex !== undefined && b.orderIndex === undefined) return 1;
    return b.modifiedAt - a.modifiedAt;
  });
}

export function Sidebar(props: SidebarProps) {
  const {
    workspaces,
    activeWorkspace,
    sessions,
    activeSessionFile,
    switchingSessionFile,
    activeView,
    theme,
    collapsed = false,
    onToggleCollapse,
    expertModeEnabled,
    onToggleExpertMode,
    onAddWorkspace,
    onSelectWorkspace,
    onRemoveWorkspace,
    onNewSession,
    onSelectSession,
    onRenameSession,
    onRequestDeleteSession,
    onTogglePinSession,
    onReorderSessions,
    onForkSession,
    onMoveSessionToWorkspace,
    onOpenSettings,
    onToggleTheme,
  } = props;

  const [query, setQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");

  // Context menu state
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [showMoveSubmenu, setShowMoveSubmenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Drag-and-drop state
  const [draggedSession, setDraggedSession] = useState<SessionSummary | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTargetState>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => {
      setContextMenu(null);
      setShowMoveSubmenu(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        close();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  const workspaceNameByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces) {
      map.set(normalizePathKey(ws.path), ws.name);
    }
    return map;
  }, [workspaces]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? sessions.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            s.firstMessage.toLowerCase().includes(q) ||
            s.cwd.toLowerCase().includes(q),
        )
      : sessions;
  }, [sessions, query]);

  const pinnedShortcuts = useMemo(
    () =>
      filteredSessions
        .filter((s) => Boolean(s.pinned))
        .sort((a, b) => b.modifiedAt - a.modifiedAt),
    [filteredSessions],
  );

  const grouped = useMemo(() => {
    const byKey = new Map<string, { workspace: WorkspaceEntry; items: SessionSummary[] }>();
    for (const ws of workspaces) {
      byKey.set(normalizePathKey(ws.path), { workspace: ws, items: [] });
    }
    for (const s of filteredSessions) {
      const k = normalizePathKey(s.cwd);
      let entry = byKey.get(k);
      if (!entry) {
        const parts = s.cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
        entry = {
          workspace: {
            path: s.cwd,
            name: parts[parts.length - 1] || s.cwd,
            lastOpenedAt: s.modifiedAt,
          },
          items: [],
        };
        byKey.set(k, entry);
      }
      entry.items.push(s);
    }

    const activeKey = normalizePathKey(activeWorkspace);
    return [...byKey.entries()]
      .sort((a, b) => {
        if (a[0] === activeKey) return -1;
        if (b[0] === activeKey) return 1;
        return b[1].workspace.lastOpenedAt - a[1].workspace.lastOpenedAt;
      })
      .map(([, group]) => ({
        ...group,
        items: sortWorkspaceSessions(group.items),
      }));
  }, [workspaces, filteredSessions, activeWorkspace]);

  const commitRename = async (filePath: string) => {
    const next = renameText.trim();
    setRenamingFile(null);
    if (next) {
      await onRenameSession(filePath, next);
    }
  };

  const openContextMenu = (e: React.MouseEvent, session: SessionSummary) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 192;
    const menuHeight = 228;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 12));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 12));
    setShowMoveSubmenu(false);
    setContextMenu({ session, x, y });
  };

  const getAllSessionsInWorkspace = (workspacePath: string): SessionSummary[] => {
    const key = normalizePathKey(workspacePath);
    return sortWorkspaceSessions(sessions.filter((s) => normalizePathKey(s.cwd) === key));
  };

  const handleDropOnWorkspace = async (workspacePath: string) => {
    const dragged = draggedSession;
    setDraggedSession(null);
    setDropTarget(null);
    if (!dragged) return;

    const targetKey = normalizePathKey(workspacePath);
    if (normalizePathKey(dragged.cwd) === targetKey) {
      // Reorder to top of current workspace
      const list = getAllSessionsInWorkspace(workspacePath);
      const ids = [dragged.id, ...list.filter((s) => s.id !== dragged.id).map((s) => s.id)];
      await onReorderSessions(workspacePath, ids);
      return;
    }

    setCollapsedDirs((prev) => ({ ...prev, [targetKey]: false }));
    await onMoveSessionToWorkspace(dragged.filePath, workspacePath);
  };

  const handleDropOnSession = async (
    targetSession: SessionSummary,
    position: "before" | "after",
  ) => {
    const dragged = draggedSession;
    setDraggedSession(null);
    setDropTarget(null);
    if (!dragged || dragged.id === targetSession.id) return;

    const sameWorkspace = normalizePathKey(dragged.cwd) === normalizePathKey(targetSession.cwd);
    const list = getAllSessionsInWorkspace(targetSession.cwd);

    if (sameWorkspace) {
      const remaining = list.filter((s) => s.id !== dragged.id);
      const targetIdx = remaining.findIndex((s) => s.id === targetSession.id);
      if (targetIdx < 0) return;
      const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
      remaining.splice(insertIdx, 0, dragged);
      await onReorderSessions(
        targetSession.cwd,
        remaining.map((s) => s.id),
      );
      return;
    }

    const targetIdx = list.findIndex((s) => s.id === targetSession.id);
    const insertBeforeId =
      position === "before"
        ? targetSession.id
        : targetIdx >= 0 && targetIdx + 1 < list.length
          ? list[targetIdx + 1].id
          : undefined;
    await onMoveSessionToWorkspace(dragged.filePath, targetSession.cwd, insertBeforeId);
  };

  const contextMenuOtherWorkspaces = useMemo(() => {
    if (!contextMenu) return [];
    const currentKey = normalizePathKey(contextMenu.session.cwd);
    return workspaces.filter((ws) => normalizePathKey(ws.path) !== currentKey);
  }, [contextMenu, workspaces]);

  const contextMenuSessionBusy = Boolean(
    contextMenu &&
      (contextMenu.session.isRunning || (contextMenu.session.runningSubagents ?? 0) > 0),
  );

  const runningSessionsCount = useMemo(
    () => sessions.filter((s) => s.isRunning || (s.runningSubagents ?? 0) > 0).length,
    [sessions],
  );

  if (collapsed) {
    return (
      <aside
        data-testid="sidebar-mini-rail"
        className="flex h-full w-full flex-col items-center bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)] select-none"
      >
        {/* Top Brand Icon (click to expand sidebar) */}
        <div className="pi-drag-region flex h-[44px] w-full shrink-0 items-center justify-center border-b border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={() => onToggleCollapse?.()}
            title="展开侧边栏"
            className="pi-no-drag flex h-8 w-8 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <EulerLogo size={24} />
          </button>
        </div>

        {/* Primary Compact Rail Actions */}
        <div className="flex w-full flex-col items-center gap-1.5 py-2.5">
          <button
            type="button"
            role="switch"
            aria-checked={expertModeEnabled}
            data-testid="mini-rail-expert-toggle"
            onClick={() => void onToggleExpertMode(!expertModeEnabled)}
            title={
              expertModeEnabled
                ? "Expert Mode 已开启（点击关闭）"
                : "开启 Expert Mode（多路径规划与并行验收）"
            }
            className={`relative flex h-9 w-9 items-center justify-center rounded-[10px] border transition-all ${
              expertModeEnabled
                ? "border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)] shadow-[0_0_12px_-3px_rgba(37,99,235,0.35)]"
                : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
            style={{ transitionDuration: "160ms", transitionTimingFunction: "var(--ease-out)" }}
          >
            <Workflow className="h-[17px] w-[17px]" />
            <span
              className={`absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full transition-colors ${
                expertModeEnabled ? "bg-[var(--accent)]" : "bg-transparent"
              }`}
            />
          </button>

          <div className="my-0.5 h-px w-6 bg-[var(--border-subtle)]" />

          <button
            type="button"
            onClick={() => void onAddWorkspace()}
            title="打开/添加工作目录"
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <FolderPlus className="h-[17px] w-[17px]" />
          </button>

          <button
            type="button"
            onClick={() => void onNewSession()}
            title="新建会话"
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <Plus className="h-[17px] w-[17px]" />
          </button>

          {runningSessionsCount > 0 && (
            <button
              type="button"
              onClick={() => onToggleCollapse?.()}
              title={`${runningSessionsCount} 个会话正在后台运行（点击展开）`}
              className="mt-1 flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
            >
              <span className="h-2 w-2 rounded-full bg-[var(--status-warn)] pi-status-pulse" />
            </button>
          )}
        </div>

        <div className="flex-1" />

        {/* Bottom Pinned Rail Controls */}
        <div className="flex w-full shrink-0 flex-col items-center gap-1 border-t border-[var(--border-subtle)] py-2">
          <button
            type="button"
            onClick={() => onOpenSettings("memory")}
            title="记忆管理"
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            <Brain className="h-[17px] w-[17px]" />
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings("skills")}
            title="技能与插件"
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            <Blocks className="h-[17px] w-[17px]" />
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings("mcp")}
            title="MCP 服务"
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            <Plug className="h-[17px] w-[17px]" />
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings("models")}
            title="设置"
            className={`flex h-9 w-9 items-center justify-center rounded-[10px] ${
              activeView === "settings"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            <Settings className="h-[17px] w-[17px]" />
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            title={theme === "light" ? "切换深色模式" : "切换浅色模式"}
            className="flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            {theme === "light" ? <Moon className="h-[17px] w-[17px]" /> : <Sun className="h-[17px] w-[17px]" />}
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-full flex-col bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)] select-none">
      {/* Top Brand + Expert Mode Toggle + Primary Actions (Frameless Drag Bar) */}
      <div className="pi-drag-region flex h-[44px] shrink-0 items-center justify-between gap-2 px-3 border-b border-[var(--border-subtle)]">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <EulerLogo size={22} />
          <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
            Euler
          </span>
        </div>

        {/* Expert Mode Label + Sleek Blue Pill Switch */}
        <div className="pi-no-drag flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            role="switch"
            aria-checked={expertModeEnabled}
            aria-label="Expert Mode"
            data-testid="sidebar-expert-toggle"
            onClick={() => void onToggleExpertMode(!expertModeEnabled)}
            title={
              expertModeEnabled
                ? "Expert Mode 已开启：多路径规划、并行执行与独立验收"
                : "开启 Expert Mode：先只读规划 DAG，确认后多路径并行执行并独立验收"
            }
            className="group inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 hover:bg-[var(--bg-hover)]/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <span
              className={`whitespace-nowrap text-[11.5px] font-medium tracking-[-0.01em] transition-colors ${
                expertModeEnabled
                  ? "text-[var(--accent)]"
                  : "text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
              }`}
            >
              Expert Mode
            </span>
            <span
              className={`relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full border transition-colors ${
                expertModeEnabled
                  ? "border-[var(--accent)] bg-[var(--accent)]"
                  : "border-[var(--border-default)] bg-[var(--bg-hover)]"
              }`}
              style={{ transitionDuration: "180ms", transitionTimingFunction: "var(--ease-out)" }}
            >
              <span
                className={`pointer-events-none inline-block h-[13px] w-[13px] rounded-full bg-white shadow-sm transition-transform ${
                  expertModeEnabled ? "translate-x-[15px]" : "translate-x-[2px]"
                }`}
                style={{ transitionDuration: "180ms", transitionTimingFunction: "var(--ease-out)" }}
              />
            </span>
          </button>
        </div>

        <div className="pi-no-drag flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => void onAddWorkspace()}
            title="打开/添加工作目录"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <FolderPlus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => void onNewSession()}
            title="新建会话"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 150ms var(--ease-out)" }}
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Search */}
      <div className="px-2.5 pt-2.5 pb-2">
        <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话..."
            className="w-full bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-[var(--text-faint)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Pinned Shortcuts + Workspace Groups & Conversation List */}
      <div
        className="flex-1 overflow-y-auto px-2 pb-3"
        onScroll={() => {
          if (contextMenu) {
            setContextMenu(null);
            setShowMoveSubmenu(false);
          }
        }}
      >
        {/* Pinned Quick-Jump Shortcuts (links to sessions in their actual workspaces below) */}
        {pinnedShortcuts.length > 0 && (
          <div
            data-testid="sidebar-pinned-section"
            className="mb-3 border-b border-[var(--border-subtle)] pb-2.5"
          >
            <div className="mb-1 flex items-center justify-between px-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--text-muted)]">
                <Pin className="h-3 w-3 text-[var(--accent)]" />
                <span>置顶</span>
              </span>
              <span className="tabular-nums text-[10.5px] text-[var(--text-faint)]">
                {pinnedShortcuts.length}
              </span>
            </div>
            <div className="space-y-0.5">
              {pinnedShortcuts.map((session) => {
                const isActive =
                  activeView === "chat" && activeSessionFile === session.filePath;
                const isSwitching = switchingSessionFile === session.filePath;
                const title = session.name || session.firstMessage || "未命名会话";
                const wsKey = normalizePathKey(session.cwd);
                const wsParts = session.cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
                const wsLabel =
                  workspaceNameByKey.get(wsKey) || wsParts[wsParts.length - 1] || session.cwd;
                const isRunning =
                  Boolean(session.isRunning) || (session.runningSubagents ?? 0) > 0;
                const hasPendingApproval = (session.pendingApprovals ?? 0) > 0;

                return (
                  <div
                    key={`pin-${session.filePath}`}
                    data-testid={`pinned-shortcut-${session.id}`}
                    onContextMenu={(e) => openContextMenu(e, session)}
                    className={`group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] ${
                      isActive
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-[var(--border-subtle)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                    style={{ transition: "background-color 140ms var(--ease-out)" }}
                  >
                    <button
                      type="button"
                      onClick={() => void onSelectSession(session.filePath)}
                      title={`${title}\n所属工作区：${session.cwd}`}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {isSwitching ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent)]" />
                      ) : hasPendingApproval ? (
                        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                          <span className="h-2 w-2 rounded-full bg-[var(--status-err)] pi-status-pulse" />
                        </span>
                      ) : isRunning ? (
                        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                          <span className="h-2 w-2 rounded-full bg-[var(--status-warn)] pi-status-pulse" />
                        </span>
                      ) : (
                        <Pin className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                      )}
                      <span className="truncate flex-1">{title}</span>
                    </button>
                    <span
                      title={`所属项目：${wsLabel}`}
                      className="max-w-[74px] shrink-0 truncate rounded bg-[var(--bg-subtle)] px-1.5 py-[1px] text-[10.5px] text-[var(--text-muted)] group-hover:hidden"
                    >
                      {wsLabel}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onTogglePinSession(session.id);
                      }}
                      title="取消置顶"
                      className="hidden group-hover:flex shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      <PinOff className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {pinnedShortcuts.length > 0 && (
          <div className="mb-1.5 px-1.5 text-[11px] font-semibold tracking-wide text-[var(--text-muted)]">
            项目
          </div>
        )}

        <div className="space-y-3">
          {grouped.map(({ workspace, items }, groupIdx) => {
            const key = normalizePathKey(workspace.path);
            const isCurrentWs = key === normalizePathKey(activeWorkspace);
            const isCollapsed = Boolean(collapsedDirs[key]);
            const isWorkspaceDropHighlight =
              dropTarget?.kind === "workspace" &&
              normalizePathKey(dropTarget.workspacePath) === key;
            const runningInWs = items.filter(
              (s) => s.isRunning || (s.runningSubagents ?? 0) > 0,
            ).length;

            return (
              <div
                key={workspace.path}
                data-testid={`workspace-group-${workspace.name}`}
                className={groupIdx > 0 ? "border-t border-[var(--border-subtle)]/70 pt-2.5" : ""}
              >
                {/* Workspace Directory Header (bold container row with distinct folder pill & session count) */}
                <div
                  onDragOver={(e) => {
                    if (!draggedSession) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (
                      dropTarget?.kind !== "workspace" ||
                      normalizePathKey(dropTarget.workspacePath) !== key
                    ) {
                      setDropTarget({ kind: "workspace", workspacePath: workspace.path });
                    }
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    if (
                      dropTarget?.kind === "workspace" &&
                      normalizePathKey(dropTarget.workspacePath) === key
                    ) {
                      setDropTarget(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    void handleDropOnWorkspace(workspace.path);
                  }}
                  className={`group flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-[13px] ${
                    isWorkspaceDropHighlight
                      ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent)]"
                      : isCurrentWs
                        ? "bg-[var(--bg-subtle)]/65 text-[var(--text-primary)]"
                        : "text-[var(--text-primary)]/85 hover:bg-[var(--bg-hover)]"
                  }`}
                  style={{ transition: "background-color 140ms var(--ease-out)" }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedDirs((prev) => ({ ...prev, [key]: !prev[key] }))
                    }
                    className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void onSelectWorkspace(workspace.path)}
                    title={workspace.path}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] ${
                        isCurrentWs
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {isCollapsed ? (
                        <Folder className="h-3.5 w-3.5" />
                      ) : (
                        <FolderOpen className="h-3.5 w-3.5" />
                      )}
                    </span>
                    <span className="truncate font-semibold tracking-[-0.01em]">
                      {workspace.name}
                    </span>
                    {isCollapsed && runningInWs > 0 && (
                      <span
                        title={`${runningInWs} 个会话正在后台运行`}
                        className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-warn)] pi-status-pulse"
                      />
                    )}
                  </button>
                  {items.length > 0 && (
                    <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-1.5 py-[1px] text-[10.5px] font-medium tabular-nums text-[var(--text-faint)] group-hover:hidden">
                      {items.length}
                    </span>
                  )}
                  <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void onNewSession(workspace.path)}
                      title="在此目录新建会话"
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                    {workspaces.length > 1 && (
                      <button
                        type="button"
                        onClick={() => void onRemoveWorkspace(workspace.path)}
                        title="从工作区列表移除"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--status-err)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Sessions in Workspace (indented with subtle vertical tree guide line) */}
                {!isCollapsed && (
                  <div className="ml-[13px] mt-1 space-y-0.5 border-l border-[var(--border-subtle)] pl-2.5">
                    {items.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => void onNewSession(workspace.path)}
                        onDragOver={(e) => {
                          if (!draggedSession) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          setDropTarget({ kind: "workspace", workspacePath: workspace.path });
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          void handleDropOnWorkspace(workspace.path);
                        }}
                        className={`w-full rounded-md px-2 py-1.5 text-left text-[12px] ${
                          isWorkspaceDropHighlight
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "text-[var(--text-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                        }`}
                      >
                        {isWorkspaceDropHighlight ? "松开以移动到此项目" : "+ 新建对话"}
                      </button>
                    ) : (
                      items.map((session) => {
                        const isActive =
                          activeView === "chat" && activeSessionFile === session.filePath;
                        const isSwitching = switchingSessionFile === session.filePath;
                        const isRenaming = renamingFile === session.filePath;
                        const title = session.name || session.firstMessage || "未命名会话";
                        const isRunning =
                          Boolean(session.isRunning) || (session.runningSubagents ?? 0) > 0;
                        const hasPendingApproval = (session.pendingApprovals ?? 0) > 0;
                        const hasPendingQuestion = (session.pendingQuestions ?? 0) > 0;
                        const hasPendingPlan = Boolean(session.hasPendingPlan);
                        const isDraggingThis = draggedSession?.id === session.id;
                        const isDropBefore =
                          dropTarget?.kind === "session" &&
                          dropTarget.sessionId === session.id &&
                          dropTarget.position === "before";
                        const isDropAfter =
                          dropTarget?.kind === "session" &&
                          dropTarget.sessionId === session.id &&
                          dropTarget.position === "after";

                        const statusTooltip = hasPendingApproval
                          ? "等待权限审批"
                          : hasPendingQuestion
                            ? "等待你的回答"
                            : hasPendingPlan
                              ? "实施计划待确认执行"
                              : isRunning
                                ? (session.runningSubagents ?? 0) > 0
                                  ? `后台运行中（${session.runningSubagents} 个子代理运行中）`
                                  : "后台运行中"
                                : session.hasUnreadDone
                                  ? "后台任务已完成"
                                  : session.pinned
                                    ? "已置顶（已固定至顶部置顶直达区）"
                                    : undefined;

                        return (
                          <div
                            key={session.filePath}
                            data-session-id={session.id}
                            draggable={!isRenaming}
                            onContextMenu={(e) => openContextMenu(e, session)}
                            onDragStart={(e) => {
                              setDraggedSession(session);
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", session.filePath);
                            }}
                            onDragEnd={() => {
                              setDraggedSession(null);
                              setDropTarget(null);
                            }}
                            onDragOver={(e) => {
                              if (!draggedSession || draggedSession.id === session.id) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos: "before" | "after" =
                                e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (
                                dropTarget?.kind !== "session" ||
                                dropTarget.sessionId !== session.id ||
                                dropTarget.position !== pos
                              ) {
                                setDropTarget({
                                  kind: "session",
                                  sessionId: session.id,
                                  workspacePath: session.cwd,
                                  position: pos,
                                });
                              }
                            }}
                            onDragLeave={(e) => {
                              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                              if (
                                dropTarget?.kind === "session" &&
                                dropTarget.sessionId === session.id
                              ) {
                                setDropTarget(null);
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos: "before" | "after" =
                                e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              void handleDropOnSession(session, pos);
                            }}
                            className={`relative group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] ${
                              isDraggingThis ? "opacity-45" : ""
                            } ${
                              isActive
                                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-[var(--border-subtle)]"
                                : "text-[var(--text-secondary)] font-normal hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            }`}
                            style={{ transition: "background-color 140ms var(--ease-out)" }}
                          >
                            {isDropBefore && (
                              <div className="pointer-events-none absolute -top-0.5 left-2 right-2 h-0.5 rounded-full bg-[var(--accent)]" />
                            )}
                            {isDropAfter && (
                              <div className="pointer-events-none absolute -bottom-0.5 left-2 right-2 h-0.5 rounded-full bg-[var(--accent)]" />
                            )}

                            {isRenaming ? (
                              <div className="flex flex-1 items-center gap-1 min-w-0">
                                <input
                                  type="text"
                                  autoFocus
                                  value={renameText}
                                  onChange={(e) => setRenameText(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") void commitRename(session.filePath);
                                    if (e.key === "Escape") setRenamingFile(null);
                                  }}
                                  className="w-full rounded border border-[var(--accent)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => void commitRename(session.filePath)}
                                  className="p-0.5 text-[var(--status-ok)]"
                                >
                                  <Check className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRenamingFile(null)}
                                  className="p-0.5 text-[var(--text-muted)]"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void onSelectSession(session.filePath)}
                                  title={statusTooltip ? `${title} · ${statusTooltip}` : title}
                                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                >
                                  {isSwitching ? (
                                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent)]" />
                                  ) : hasPendingApproval ? (
                                    <span
                                      title="等待权限审批"
                                      className="flex h-3 w-3 shrink-0 items-center justify-center"
                                    >
                                      <span className="h-2 w-2 rounded-full bg-[var(--status-err)] pi-status-pulse" />
                                    </span>
                                  ) : hasPendingQuestion ? (
                                    <span
                                      title="等待你的回答"
                                      className="flex h-3 w-3 shrink-0 items-center justify-center"
                                    >
                                      <span className="h-2 w-2 rounded-full bg-[var(--accent)] pi-status-pulse" />
                                    </span>
                                  ) : hasPendingPlan ? (
                                    <span
                                      title="实施计划待确认执行"
                                      className="flex h-3 w-3 shrink-0 items-center justify-center"
                                    >
                                      <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                                    </span>
                                  ) : isRunning ? (
                                    <span
                                      title={statusTooltip}
                                      className="flex h-3 w-3 shrink-0 items-center justify-center"
                                    >
                                      <span className="h-2 w-2 rounded-full bg-[var(--status-warn)] pi-status-pulse" />
                                    </span>
                                  ) : session.hasUnreadDone ? (
                                    <span
                                      title="后台任务已完成"
                                      className="flex h-3 w-3 shrink-0 items-center justify-center"
                                    >
                                      <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                                    </span>
                                  ) : (
                                    <MessageSquare
                                      className={`h-3 w-3 shrink-0 ${
                                        isActive ? "text-[var(--text-secondary)]" : "text-[var(--text-faint)]"
                                      }`}
                                    />
                                  )}
                                  <span className="truncate flex-1">{title}</span>
                                </button>
                                <div className="flex items-center gap-1 group-hover:hidden shrink-0">
                                  {session.pinned && (
                                    <Pin className="h-2.5 w-2.5 text-[var(--accent)]/80" />
                                  )}
                                  <span className="tabular-nums text-[11px] text-[var(--text-faint)]">
                                    {isRunning ? "运行中" : formatRelativeTime(session.modifiedAt)}
                                  </span>
                                </div>
                                <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setRenamingFile(session.filePath);
                                      setRenameText(title);
                                    }}
                                    title="重命名"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRequestDeleteSession(session);
                                    }}
                                    title="删除会话"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-err)]"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Bottom Pinned Controls */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] p-2 space-y-0.5">
        <button
          type="button"
          onClick={() => onOpenSettings("memory")}
          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{ transition: "background-color 140ms var(--ease-out)" }}
        >
          <Brain className="h-4 w-4 text-[var(--text-muted)]" />
          <span>记忆管理</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenSettings("skills")}
          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{ transition: "background-color 140ms var(--ease-out)" }}
        >
          <Blocks className="h-4 w-4 text-[var(--text-muted)]" />
          <span>技能与插件</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenSettings("mcp")}
          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{ transition: "background-color 140ms var(--ease-out)" }}
        >
          <Plug className="h-4 w-4 text-[var(--text-muted)]" />
          <span>MCP 服务</span>
        </button>
        <div className="flex items-center gap-1 pt-0.5">
          <button
            type="button"
            onClick={() => onOpenSettings("models")}
            className={`flex-1 flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] ${
              activeView === "settings"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            <Settings className="h-4 w-4 text-[var(--text-muted)]" />
            <span>设置</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            title={theme === "light" ? "切换深色模式" : "切换浅色模式"}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ transition: "background-color 140ms var(--ease-out)" }}
          >
            {theme === "light" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Right-click Session Context Menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          role="menu"
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            boxShadow: "var(--shadow-popover)",
          }}
          className="fixed z-50 w-[192px] rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-1 text-[13px] text-[var(--text-primary)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextMenu.session;
              const currentTitle = target.name || target.firstMessage || "未命名会话";
              setContextMenu(null);
              setShowMoveSubmenu(false);
              setRenamingFile(target.filePath);
              setRenameText(currentTitle);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>重命名</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = contextMenu.session.id;
              setContextMenu(null);
              setShowMoveSubmenu(false);
              void onTogglePinSession(id);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            {contextMenu.session.pinned ? (
              <>
                <PinOff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>取消置顶</span>
              </>
            ) : (
              <>
                <Pin className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>置顶会话</span>
              </>
            )}
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const filePath = contextMenu.session.filePath;
              setContextMenu(null);
              setShowMoveSubmenu(false);
              void onForkSession(filePath);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <GitFork className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>复制为新对话</span>
          </button>

          {contextMenuOtherWorkspaces.length > 0 && (
            <div
              className="relative"
              onMouseEnter={() => {
                if (!contextMenuSessionBusy) setShowMoveSubmenu(true);
              }}
              onMouseLeave={() => setShowMoveSubmenu(false)}
            >
              <button
                type="button"
                role="menuitem"
                disabled={contextMenuSessionBusy}
                onClick={() => setShowMoveSubmenu((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span className="flex items-center gap-2.5">
                  <FolderInput className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>移动到项目</span>
                </span>
                <ChevronRight className="h-3.5 w-3.5 text-[var(--text-faint)]" />
              </button>
              {showMoveSubmenu && !contextMenuSessionBusy && (
                <div
                  style={{ boxShadow: "var(--shadow-popover)" }}
                  className="absolute left-full top-0 ml-1 w-[200px] max-h-60 overflow-y-auto rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-1"
                >
                  {contextMenuOtherWorkspaces.map((ws) => (
                    <button
                      key={ws.path}
                      type="button"
                      title={ws.path}
                      onClick={() => {
                        const filePath = contextMenu.session.filePath;
                        setContextMenu(null);
                        setShowMoveSubmenu(false);
                        void onMoveSessionToWorkspace(filePath, ws.path);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{ws.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="my-1 border-t border-[var(--border-subtle)]" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextMenu.session;
              setContextMenu(null);
              setShowMoveSubmenu(false);
              onRequestDeleteSession(target);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[var(--status-err)] hover:bg-[var(--status-err-soft)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>删除会话</span>
          </button>
        </div>
      )}
    </aside>
  );
}
