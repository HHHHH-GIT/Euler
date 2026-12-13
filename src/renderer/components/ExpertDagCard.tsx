import React, { useId, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ListChecks,
  Network,
  Play,
  Square,
  RotateCcw,
  ArrowUpRight,
  FileText,
  Check,
  AlertCircle,
  Loader2,
  Cpu,
  GitBranch,
  X,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type {
  ExpertPlanPath,
  ExpertPlanTask,
  ExpertRunState,
  ExpertTaskStatus,
  ExpertTier,
  ThemeMode,
} from "@shared/ipc";
import { formatTokens } from "@renderer/utils/format";

export interface ExpertDagCardProps {
  run: ExpertRunState;
  theme: ThemeMode;
  isBusy?: boolean;
  onExecute: (runId: string) => Promise<void>;
  onCancel: (runId: string) => Promise<void>;
  onDismiss: (runId: string) => Promise<void>;
  onTogglePathTier: (runId: string, pathId: string, nextTier: ExpertTier) => Promise<void>;
  onRetryTask: (runId: string, taskId: string, escalateToExpert?: boolean) => Promise<void>;
  onOpenSubagent: (agentId: string) => void;
  onPreviewFile: (filePath: string) => void;
  onRequestRevision: () => void;
}

interface PathPalette {
  light: string;
  dark: string;
  lightSoft: string;
  darkSoft: string;
  lightDim: string;
  darkDim: string;
}

const PATH_PALETTES: PathPalette[] = [
  {
    light: "#2563EB",
    dark: "#3B82F6",
    lightSoft: "rgba(37, 99, 235, 0.11)",
    darkSoft: "rgba(59, 130, 246, 0.16)",
    lightDim: "#DCE7FA",
    darkDim: "#1D2A42",
  },
  {
    light: "#059669",
    dark: "#10B981",
    lightSoft: "rgba(5, 150, 105, 0.11)",
    darkSoft: "rgba(16, 185, 129, 0.16)",
    lightDim: "#D6F2E7",
    darkDim: "#14302A",
  },
  {
    light: "#6366F1",
    dark: "#818CF8",
    lightSoft: "rgba(99, 102, 241, 0.11)",
    darkSoft: "rgba(129, 140, 248, 0.16)",
    lightDim: "#E2E4FA",
    darkDim: "#232544",
  },
  {
    light: "#0891B2",
    dark: "#06B6D4",
    lightSoft: "rgba(8, 145, 178, 0.11)",
    darkSoft: "rgba(6, 182, 212, 0.16)",
    lightDim: "#D6F0F5",
    darkDim: "#142E38",
  },
  {
    light: "#D97706",
    dark: "#F59E0B",
    lightSoft: "rgba(217, 119, 6, 0.12)",
    darkSoft: "rgba(245, 158, 11, 0.16)",
    lightDim: "#F6E8CC",
    darkDim: "#362B16",
  },
  {
    light: "#E11D48",
    dark: "#F43F5E",
    lightSoft: "rgba(225, 29, 72, 0.11)",
    darkSoft: "rgba(244, 63, 94, 0.16)",
    lightDim: "#F8DAE2",
    darkDim: "#3A1C27",
  },
];

function getPathPalette(colorIndex: number): PathPalette {
  const idx = Math.abs(colorIndex) % PATH_PALETTES.length;
  return PATH_PALETTES[idx];
}

function getRunStatusMeta(status: ExpertRunState["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "pending_approval":
      return {
        label: "待确认执行",
        className: "bg-[var(--accent-soft)] text-[var(--accent)]",
      };
    case "running":
      return {
        label: "并行执行中",
        className: "bg-[var(--status-warn-soft)] text-[var(--status-warn)]",
      };
    case "completed":
      return {
        label: "已完成",
        className: "bg-[var(--status-ok-soft)] text-[var(--status-ok)]",
      };
    case "failed":
      return {
        label: "存在失败节点",
        className: "bg-[var(--status-err-soft)] text-[var(--status-err)]",
      };
    case "cancelled":
      return {
        label: "已中止",
        className: "bg-[var(--bg-subtle)] text-[var(--text-muted)]",
      };
    case "paused":
      return {
        label: "已暂停",
        className: "bg-[var(--status-warn-soft)] text-[var(--status-warn)]",
      };
  }
}

function getTaskStatusLabel(status: ExpertTaskStatus): string {
  switch (status) {
    case "pending":
      return "等待依赖";
    case "ready":
      return "就绪";
    case "running":
      return "执行中";
    case "verifying":
      return "独立验收中";
    case "retrying":
      return "打回重试中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "blocked":
      return "上游阻塞";
    case "cancelled":
      return "已中止";
  }
}

interface DagLayoutNode {
  task: ExpertPlanTask;
  path: ExpertPlanPath;
  layer: number;
  x: number;
  y: number;
}

interface DagLayoutEdge {
  from: DagLayoutNode;
  to: DagLayoutNode;
  kind: "dep" | "seq";
}

function computeDagLayout(
  paths: ExpertPlanPath[],
  tasks: ExpertPlanTask[],
): {
  nodes: DagLayoutNode[];
  edges: DagLayoutEdge[];
  width: number;
  height: number;
} {
  if (tasks.length === 0) {
    return { nodes: [], edges: [], width: 420, height: 160 };
  }

  const pathById = new Map<string, ExpertPlanPath>();
  const pathOrder = new Map<string, number>();
  paths.forEach((p, idx) => {
    pathById.set(p.id, p);
    pathOrder.set(p.id, idx);
  });

  const sortedTasks = [...tasks].sort((a, b) => a.orderIndex - b.orderIndex);
  const taskById = new Map<string, ExpertPlanTask>();
  for (const t of sortedTasks) taskById.set(t.id, t);

  // Build intra-path sequential predecessor map so same-path tasks flow left-to-right cleanly
  const seqPred = new Map<string, string>();
  const lastInPath = new Map<string, string>();
  for (const t of sortedTasks) {
    const prev = lastInPath.get(t.pathId);
    if (prev) seqPred.set(t.id, prev);
    lastInPath.set(t.pathId, t.id);
  }

  // Compute longest path layer on augmented graph (deps + intra-path sequential edges)
  const layerMap = new Map<string, number>();
  const visiting = new Set<string>();
  const computeLayer = (id: string): number => {
    if (layerMap.has(id)) return layerMap.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const task = taskById.get(id);
    if (!task) {
      visiting.delete(id);
      return 0;
    }
    let maxPred = -1;
    for (const dep of task.deps) {
      if (taskById.has(dep)) {
        maxPred = Math.max(maxPred, computeLayer(dep));
      }
    }
    const sp = seqPred.get(id);
    if (sp && taskById.has(sp)) {
      maxPred = Math.max(maxPred, computeLayer(sp));
    }
    visiting.delete(id);
    const layer = maxPred + 1;
    layerMap.set(id, layer);
    return layer;
  };

  for (const t of sortedTasks) {
    computeLayer(t.id);
  }

  const maxLayer = Math.max(0, ...layerMap.values());
  const byLayer = new Map<number, ExpertPlanTask[]>();
  for (const t of sortedTasks) {
    const l = layerMap.get(t.id) ?? 0;
    const arr = byLayer.get(l) ?? [];
    arr.push(t);
    byLayer.set(l, arr);
  }

  // Sort nodes within each layer by path order then orderIndex
  for (const [, arr] of byLayer) {
    arr.sort((a, b) => {
      const pa = pathOrder.get(a.pathId) ?? 0;
      const pb = pathOrder.get(b.pathId) ?? 0;
      if (pa !== pb) return pa - pb;
      return a.orderIndex - b.orderIndex;
    });
  }

  const maxRows = Math.max(1, ...Array.from(byLayer.values(), (a) => a.length));
  const padX = 64;
  const padY = 48;
  const colGap = maxLayer <= 3 ? 136 : maxLayer <= 5 ? 118 : 104;
  const rowGap = 92;

  const width = Math.max(460, padX * 2 + maxLayer * colGap + 40);
  const height = Math.max(194, padY * 2 + (maxRows - 1) * rowGap + 32);

  const fallbackPath: ExpertPlanPath = paths[0] ?? {
    id: "main",
    name: "主路径",
    tier: "expert",
    effectiveTier: "expert",
    colorIndex: 0,
    status: "pending",
  };

  const nodeById = new Map<string, DagLayoutNode>();
  const nodes: DagLayoutNode[] = [];

  for (let l = 0; l <= maxLayer; l++) {
    const arr = byLayer.get(l) ?? [];
    const span = (arr.length - 1) * rowGap;
    const startY = (height - 16) / 2 - span / 2;
    const x = padX + l * colGap;
    arr.forEach((task, rowIdx) => {
      const path = pathById.get(task.pathId) ?? fallbackPath;
      const node: DagLayoutNode = {
        task,
        path,
        layer: l,
        x,
        y: startY + rowIdx * rowGap,
      };
      nodes.push(node);
      nodeById.set(task.id, node);
    });
  }

  // Edges: explicit deps + implicit intra-path seq edges (deduplicated)
  const edges: DagLayoutEdge[] = [];
  const edgeKeys = new Set<string>();
  for (const t of sortedTasks) {
    const toNode = nodeById.get(t.id);
    if (!toNode) continue;
    for (const depId of t.deps) {
      const fromNode = nodeById.get(depId);
      if (!fromNode) continue;
      const key = `${depId}->${t.id}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: fromNode, to: toNode, kind: "dep" });
      }
    }
    const sp = seqPred.get(t.id);
    if (sp) {
      const fromNode = nodeById.get(sp);
      const key = `${sp}->${t.id}`;
      if (fromNode && !edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: fromNode, to: toNode, kind: "seq" });
      }
    }
  }

  return { nodes, edges, width, height };
}

function truncateNodeLabel(title: string, maxLen = 11): string {
  const clean = title.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export const ExpertDagCard: React.FC<ExpertDagCardProps> = ({
  run,
  theme,
  isBusy = false,
  onExecute,
  onCancel,
  onDismiss,
  onTogglePathTier,
  onRetryTask,
  onOpenSubagent,
  onPreviewFile,
  onRequestRevision,
}) => {
  const uid = useId().replace(/:/g, "");
  const isDark = theme === "dark";

  const [collapsed, setCollapsed] = useState(false);
  const [viewMode, setViewMode] = useState<"dag" | "list">("dag");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const completedCount = useMemo(
    () => run.tasks.filter((t) => t.status === "completed").length,
    [run.tasks],
  );
  const totalCount = run.tasks.length;
  const runStatusMeta = getRunStatusMeta(run.status);

  const layout = useMemo(
    () => computeDagLayout(run.paths, run.tasks),
    [run.paths, run.tasks],
  );

  const pathById = useMemo(() => {
    const map = new Map<string, ExpertPlanPath>();
    for (const p of run.paths) map.set(p.id, p);
    return map;
  }, [run.paths]);

  const selectedTask = useMemo(
    () => (selectedTaskId ? run.tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [run.tasks, selectedTaskId],
  );
  const selectedPath = selectedTask ? pathById.get(selectedTask.pathId) ?? null : null;

  const isPendingApproval = run.status === "pending_approval";
  const isRunning = run.status === "running";
  const hasMultiplePaths = run.paths.length > 1;

  const handleNodeClick = (task: ExpertPlanTask) => {
    setSelectedTaskId((curr) => (curr === task.id ? null : task.id));
    if (task.agentId) {
      onOpenSubagent(task.agentId);
    }
  };

  const handleExecuteClick = async () => {
    if (actionBusy || isBusy) return;
    setActionBusy(true);
    try {
      await onExecute(run.runId);
    } finally {
      setActionBusy(false);
    }
  };

  const handleCancelClick = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      await onCancel(run.runId);
    } finally {
      setActionBusy(false);
    }
  };

  const handleRetryClick = async (taskId: string, escalateToExpert: boolean) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      await onRetryTask(run.runId, taskId, escalateToExpert);
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div
      data-testid={`expert-dag-card-${run.runId}`}
      data-run-status={run.status}
      className="my-3 overflow-hidden rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
      style={{
        boxShadow: isDark
          ? "0 4px 18px -6px rgba(0, 0, 0, 0.45)"
          : "0 2px 12px -4px rgba(15, 23, 42, 0.06)",
      }}
    >
      {/* Collapsible Card Header */}
      <div
        onClick={() => setCollapsed((v) => !v)}
        className="flex cursor-pointer items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2.5 select-none hover:bg-[var(--bg-subtle)]"
        style={{ transition: "background-color 140ms var(--ease-out)" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
            {run.title}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-[1.5px] text-[11px] font-medium ${runStatusMeta.className}`}
          >
            {isRunning && <Loader2 className="h-3 w-3 animate-spin" />}
            {run.status === "completed" && <Check className="h-3 w-3" />}
            {run.status === "failed" && <AlertCircle className="h-3 w-3" />}
            {runStatusMeta.label}
          </span>
          {hasMultiplePaths && (
            <span
              title={
                run.isolationMode === "git_worktree"
                  ? "多路径将在独立 Git Worktree 沙箱中并行执行，验收通过后再汇总合入"
                  : run.fallbackReason || "按路径文件分区（ownedPaths）自动防冲突并行执行"
              }
              className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--bg-surface)] px-1.5 py-[1px] text-[11px] text-[var(--text-muted)] border border-[var(--border-subtle)]"
            >
              <GitBranch className="h-3 w-3" />
              {run.isolationMode === "git_worktree"
                ? "Worktree 并行"
                : run.isolationMode === "shared_parallel"
                  ? "路径分区并行"
                  : "串行执行"}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <span className="tabular-nums text-[12px] text-[var(--text-muted)]">
            {completedCount}/{totalCount} 已完成
          </span>
          <button
            type="button"
            aria-label={collapsed ? "展开任务图" : "收起任务图"}
            onClick={(e) => {
              e.stopPropagation();
              setCollapsed((v) => !v);
            }}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {collapsed ? (
              <ChevronRight className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div>
          {/* Path Legend + View Switcher Sub-toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)]/80 px-3.5 py-2">
            {/* Path legend with tier badges (clickable in pending_approval to switch light/expert) */}
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              {run.paths.map((path) => {
                const pal = getPathPalette(path.colorIndex);
                const accentHex = isDark ? pal.dark : pal.light;
                const softBg = isDark ? pal.darkSoft : pal.lightSoft;
                const tierLabel = path.effectiveTier === "expert" ? "专家" : "轻量";
                return (
                  <div
                    key={path.id}
                    data-testid={`expert-path-pill-${path.id}`}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11.5px]"
                    style={{
                      background: softBg,
                      borderColor: `${accentHex}38`,
                    }}
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ background: accentHex }}
                    />
                    <span className="max-w-[130px] truncate font-medium text-[var(--text-primary)]">
                      {path.name}
                    </span>
                    {isPendingApproval ? (
                      <button
                        type="button"
                        data-testid={`expert-tier-toggle-${path.id}`}
                        onClick={() =>
                          void onTogglePathTier(
                            run.runId,
                            path.id,
                            path.effectiveTier === "expert" ? "light" : "expert",
                          )
                        }
                        title="点击切换该路径路由模型（轻量 / 专家）"
                        className="rounded-full bg-[var(--bg-surface)] px-1.5 py-[0.5px] text-[10.5px] font-medium text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                      >
                        {tierLabel}
                      </button>
                    ) : (
                      <span className="rounded-full bg-[var(--bg-surface)]/80 px-1.5 py-[0.5px] text-[10.5px] text-[var(--text-muted)]">
                        {tierLabel}
                      </span>
                    )}
                    {path.escalated && (
                      <span
                        title="轻量路径打回达上限，剩余节点已由专家模型接管续跑"
                        className="inline-flex items-center gap-0.5 rounded-full bg-[var(--status-warn-soft)] px-1.5 py-[0.5px] text-[10px] font-medium text-[var(--status-warn)]"
                      >
                        ↑ 专家接管
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Right-aligned View Mode Toggle: List vs DAG Graph */}
            <div
              className="inline-flex shrink-0 items-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5"
              role="group"
              aria-label="视图切换"
            >
              <button
                type="button"
                data-testid="expert-view-list"
                onClick={() => setViewMode("list")}
                title="列表视图"
                className={`flex h-6 w-7 items-center justify-center rounded-[6px] transition-colors ${
                  viewMode === "list"
                    ? "bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <ListChecks className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="expert-view-dag"
                onClick={() => setViewMode("dag")}
                title="DAG 拓扑图视图"
                className={`flex h-6 w-7 items-center justify-center rounded-[6px] transition-colors ${
                  viewMode === "dag"
                    ? "bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Network className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Subtle scope hint when running in shared_parallel mode */}
          {hasMultiplePaths && run.isolationMode === "serial_fallback" && run.fallbackReason && (
            <div className="border-b border-[var(--border-subtle)] bg-[var(--status-warn-soft)]/55 px-3.5 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
              {run.fallbackReason}
            </div>
          )}

          {/* MAIN CONTENT: DAG SVG Graph OR Structured List */}
          {viewMode === "dag" ? (
            <div
              data-testid="expert-dag-canvas"
              className="relative overflow-x-auto px-2 py-2"
              style={{
                background: isDark ? "#14161B" : "#F8FAFC",
              }}
            >
              <svg
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                className="mx-auto block select-none"
                role="img"
                aria-label={`${run.title} 执行拓扑图`}
              >
                <defs>
                  <marker
                    id={`${uid}-arrow-muted`}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 1 1.5 L 9 5 L 1 8.5 z"
                      fill={isDark ? "#4B5563" : "#94A3B8"}
                    />
                  </marker>
                  <marker
                    id={`${uid}-arrow-active`}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="6.5"
                    markerHeight="6.5"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 1 1.5 L 9 5 L 1 8.5 z"
                      fill={isDark ? "#60A5FA" : "#2563EB"}
                    />
                  </marker>
                  <marker
                    id={`${uid}-arrow-done`}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 1 1.5 L 9 5 L 1 8.5 z"
                      fill={isDark ? "#6B7280" : "#64748B"}
                    />
                  </marker>
                </defs>

                {/* Directed Bezier Edges */}
                {layout.edges.map((edge) => {
                  const r = 22;
                  const dx = edge.to.x - edge.from.x;
                  const dy = edge.to.y - edge.from.y;
                  const dist = Math.hypot(dx, dy) || 1;
                  const startX = edge.from.x + (dx / dist) * (r + 2);
                  const startY = edge.from.y + (dy / dist) * (r + 2);
                  const endX = edge.to.x - (dx / dist) * (r + 6);
                  const endY = edge.to.y - (dy / dist) * (r + 6);
                  const ctrlOffset = Math.max(24, Math.abs(endX - startX) * 0.42);
                  const d = `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${(startX + ctrlOffset).toFixed(1)} ${startY.toFixed(1)}, ${(endX - ctrlOffset).toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;

                  const isEdgeActive =
                    edge.to.task.status === "running" ||
                    edge.to.task.status === "verifying" ||
                    edge.to.task.status === "retrying";
                  const isEdgeDone =
                    edge.from.task.status === "completed" &&
                    edge.to.task.status === "completed";

                  return (
                    <path
                      key={`${edge.from.task.id}->${edge.to.task.id}`}
                      d={d}
                      fill="none"
                      stroke={
                        isEdgeActive
                          ? isDark
                            ? "#60A5FA"
                            : "#2563EB"
                          : isEdgeDone
                            ? isDark
                              ? "#6B7280"
                              : "#64748B"
                            : isDark
                              ? "#374151"
                              : "#CBD5E1"
                      }
                      strokeWidth={isEdgeActive ? 2 : 1.5}
                      strokeDasharray={edge.kind === "seq" && !isEdgeActive ? "4 3" : undefined}
                      className={isEdgeActive ? "euler-dag-edge-active" : undefined}
                      markerEnd={`url(#${uid}-${isEdgeActive ? "arrow-active" : isEdgeDone ? "arrow-done" : "arrow-muted"})`}
                    />
                  );
                })}

                {/* Task Nodes */}
                {layout.nodes.map((node) => {
                  const { task, path, x, y } = node;
                  const pal = getPathPalette(path.colorIndex);
                  const pathColor = isDark ? pal.dark : pal.light;
                  const dimFill = isDark ? pal.darkDim : pal.lightDim;
                  const isSelected = selectedTaskId === task.id;
                  const st = task.status;

                  const isCompleted = st === "completed";
                  const isActive = st === "running";
                  const isVerifying = st === "verifying";
                  const isRetrying = st === "retrying";
                  const isFailed = st === "failed";
                  const isInactive = st === "blocked" || st === "cancelled";

                  let circleFill = dimFill;
                  let circleStroke = pathColor;
                  let strokeW = isSelected ? 2.8 : 2;
                  let numberColor = isDark ? "#CBD5E1" : "#334155";
                  let glowShadow: string | undefined;

                  if (isCompleted) {
                    circleFill = pathColor;
                    circleStroke = isDark ? "rgba(255,255,255,0.22)" : "#FFFFFF";
                    numberColor = "#FFFFFF";
                    glowShadow = `drop-shadow(0 0 8px ${pathColor}66)`;
                  } else if (isActive) {
                    circleFill = pathColor;
                    circleStroke = isDark ? "#FFFFFF" : "#FFFFFF";
                    numberColor = "#FFFFFF";
                    glowShadow = `drop-shadow(0 0 10px ${pathColor}88)`;
                  } else if (isVerifying) {
                    circleFill = pathColor;
                    circleStroke = "#FFFFFF";
                    numberColor = "#FFFFFF";
                  } else if (isRetrying) {
                    circleFill = "#F59E0B";
                    circleStroke = "#FEF3C7";
                    numberColor = "#FFFFFF";
                  } else if (isFailed) {
                    circleFill = "#EF4444";
                    circleStroke = isDark ? "#FCA5A5" : "#FEE2E2";
                    numberColor = "#FFFFFF";
                    glowShadow = "drop-shadow(0 0 8px rgba(239, 68, 68, 0.55))";
                  } else if (isInactive) {
                    circleFill = isDark ? "#23262E" : "#E5E7EB";
                    circleStroke = isDark ? "#4B5563" : "#9CA3AF";
                    numberColor = isDark ? "#6B7280" : "#6B7280";
                  }

                  return (
                    <g
                      key={task.id}
                      data-testid={`expert-dag-node-${task.id}`}
                      data-status={task.status}
                      transform={`translate(${x}, ${y})`}
                      onClick={() => handleNodeClick(task)}
                      className="cursor-pointer"
                    >
                      <title>
                        {`#${task.orderIndex} ${task.title}\n路径：${path.name}（${path.effectiveTier === "expert" ? "专家" : "轻量"}）\n状态：${getTaskStatusLabel(task.status)}${task.rejections > 0 ? `\n打回次数：${task.rejections}` : ""}`}
                      </title>

                      {/* Selection ring */}
                      {isSelected && (
                        <circle
                          r={27}
                          fill="none"
                          stroke={isDark ? "#93C5FD" : "#2563EB"}
                          strokeWidth={1.6}
                          strokeDasharray="3 3"
                        />
                      )}

                      {/* Running / Retrying animated outer pulse ring */}
                      {(isActive || isRetrying) && (
                        <circle
                          r={22}
                          fill="none"
                          stroke={isRetrying ? "#F59E0B" : pathColor}
                          strokeWidth={2.5}
                          className="euler-dag-pulse"
                        />
                      )}

                      {/* Verifying spinning dashed ring */}
                      {isVerifying && (
                        <circle
                          r={26}
                          fill="none"
                          stroke={pathColor}
                          strokeWidth={2}
                          strokeDasharray="6 4"
                          className="euler-dag-spin"
                        />
                      )}

                      {/* Main Node Circle */}
                      <circle
                        r={21}
                        fill={circleFill}
                        stroke={circleStroke}
                        strokeWidth={strokeW}
                        strokeDasharray={isInactive ? "3 3" : undefined}
                        style={glowShadow ? { filter: glowShadow } : undefined}
                      />

                      {/* Order Number */}
                      <text
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill={numberColor}
                        fontSize="13.5"
                        fontWeight="650"
                        className="tabular-nums"
                      >
                        {task.orderIndex}
                      </text>

                      {/* Small corner status badge: check for completed, ×N for retries, ! for failed */}
                      {isCompleted && (
                        <g transform="translate(14, -14)">
                          <circle
                            r={7.5}
                            fill={isDark ? "#14161B" : "#FFFFFF"}
                            stroke={pathColor}
                            strokeWidth={1.5}
                          />
                          <path
                            d="M -3 0.2 L -0.8 2.4 L 3.3 -2.2"
                            fill="none"
                            stroke={pathColor}
                            strokeWidth={1.8}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </g>
                      )}
                      {task.rejections > 0 && !isCompleted && (
                        <g transform="translate(15, -14)">
                          <circle r={8} fill="#D97706" stroke={isDark ? "#14161B" : "#FFFFFF"} strokeWidth={1.5} />
                          <text
                            textAnchor="middle"
                            dominantBaseline="central"
                            fill="#FFFFFF"
                            fontSize="9"
                            fontWeight="700"
                          >
                            {task.rejections}
                          </text>
                        </g>
                      )}
                      {isFailed && task.rejections === 0 && (
                        <g transform="translate(15, -14)">
                          <circle r={7.5} fill="#DC2626" stroke={isDark ? "#14161B" : "#FFFFFF"} strokeWidth={1.5} />
                          <text
                            textAnchor="middle"
                            dominantBaseline="central"
                            fill="#FFFFFF"
                            fontSize="10"
                            fontWeight="700"
                          >
                            !
                          </text>
                        </g>
                      )}

                      {/* Concise Node Label below circle */}
                      <text
                        y={38}
                        textAnchor="middle"
                        fill={
                          isCompleted || isActive || isVerifying
                            ? isDark
                              ? "#E5E7EB"
                              : "#111827"
                            : isFailed
                              ? "#EF4444"
                              : isDark
                                ? "#9CA3AF"
                                : "#64748B"
                        }
                        fontSize="11"
                        fontWeight={isSelected || isActive ? "600" : "500"}
                      >
                        {truncateNodeLabel(task.title)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          ) : (
            /* STRUCTURED LIST VIEW */
            <div data-testid="expert-list-view" className="divide-y divide-[var(--border-subtle)]">
              {run.paths.map((path) => {
                const pal = getPathPalette(path.colorIndex);
                const pathColor = isDark ? pal.dark : pal.light;
                const pathTasks = run.tasks
                  .filter((t) => t.pathId === path.id)
                  .sort((a, b) => a.orderIndex - b.orderIndex);
                return (
                  <div key={path.id} className="px-3.5 py-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ background: pathColor }}
                        />
                        <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                          {path.name}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {path.effectiveTier === "expert" ? "专家模型" : "轻量模型"}
                          {path.resolvedModelLabel ? ` · ${path.resolvedModelLabel}` : ""}
                        </span>
                        {path.escalated && (
                          <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-[1px] text-[10.5px] font-medium text-[var(--status-warn)]">
                            ↑ 专家接管
                          </span>
                        )}
                      </div>
                      {isPendingApproval && (
                        <button
                          type="button"
                          onClick={() =>
                            void onTogglePathTier(
                              run.runId,
                              path.id,
                              path.effectiveTier === "expert" ? "light" : "expert",
                            )
                          }
                          className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                        >
                          切为{path.effectiveTier === "expert" ? "轻量" : "专家"}
                        </button>
                      )}
                    </div>

                    <div className="space-y-1 pl-4">
                      {pathTasks.map((task) => {
                        const isSelected = selectedTaskId === task.id;
                        return (
                          <div
                            key={task.id}
                            onClick={() => handleNodeClick(task)}
                            className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
                              isSelected
                                ? "bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]/35"
                                : "hover:bg-[var(--bg-hover)]/70"
                            }`}
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <span
                                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums"
                                style={{
                                  background:
                                    task.status === "completed" || task.status === "running" || task.status === "verifying"
                                      ? pathColor
                                      : task.status === "failed"
                                        ? "#EF4444"
                                        : isDark
                                          ? pal.darkDim
                                          : pal.lightDim,
                                  color:
                                    task.status === "completed" ||
                                    task.status === "running" ||
                                    task.status === "verifying" ||
                                    task.status === "failed"
                                      ? "#FFFFFF"
                                      : isDark
                                        ? "#CBD5E1"
                                        : "#334155",
                                }}
                              >
                                {task.orderIndex}
                              </span>
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {task.title}
                              </span>
                              {task.deps.length > 0 && (
                                <span className="hidden md:inline-block shrink-0 font-mono-code text-[10.5px] text-[var(--text-faint)]">
                                  ← {task.deps.join(", ")}
                                </span>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {task.rejections > 0 && (
                                <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-[1px] text-[10.5px] tabular-nums text-[var(--status-warn)]">
                                  打回 {task.rejections} 次
                                </span>
                              )}
                              <span
                                className={`text-[11.5px] ${
                                  task.status === "completed"
                                    ? "text-[var(--status-ok)]"
                                    : task.status === "failed"
                                      ? "text-[var(--status-err)]"
                                      : task.status === "running" || task.status === "verifying"
                                        ? "text-[var(--accent)]"
                                        : "text-[var(--text-muted)]"
                                }`}
                              >
                                {getTaskStatusLabel(task.status)}
                              </span>
                              {task.agentId && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenSubagent(task.agentId!);
                                  }}
                                  title="在右侧子代理面板查看实时流"
                                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                                >
                                  <Cpu className="h-3 w-3" />
                                  查看
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Selected Node Detail Inspector Strip */}
          {selectedTask && (
            <div
              data-testid="expert-node-inspector"
              className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/45 px-3.5 py-2.5 text-[12.5px]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">
                      #{selectedTask.orderIndex} {selectedTask.title}
                    </span>
                    <span className="rounded bg-[var(--bg-surface)] px-1.5 py-[1px] text-[11px] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                      {getTaskStatusLabel(selectedTask.status)}
                    </span>
                    {selectedPath && (
                      <span className="text-[11.5px] text-[var(--text-muted)]">
                        路径：{selectedPath.name}（
                        {selectedPath.effectiveTier === "expert" ? "专家" : "轻量"}）
                      </span>
                    )}
                    {selectedTask.rejections > 0 && (
                      <span className="text-[11.5px] text-[var(--status-warn)] tabular-nums">
                        打回 {selectedTask.rejections}/{selectedTask.maxRejections}
                      </span>
                    )}
                  </div>
                  {selectedTask.description && (
                    <p className="m-0 mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      {selectedTask.description}
                    </p>
                  )}
                  {selectedTask.ownedPaths.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      <span className="text-[11px] text-[var(--text-faint)]">涉及路径：</span>
                      {selectedTask.ownedPaths.slice(0, 5).map((p) => (
                        <span
                          key={p}
                          className="rounded bg-[var(--bg-surface)] px-1.5 py-[0.5px] font-mono-code text-[11px] text-[var(--text-secondary)] border border-[var(--border-subtle)]"
                        >
                          {p}
                        </span>
                      ))}
                    </div>
                  )}
                  {selectedTask.verificationSummary && (
                    <div className="mt-1.5 flex items-start gap-1.5 text-[11.5px] text-[var(--status-ok)]">
                      <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span className="break-words">{selectedTask.verificationSummary}</span>
                    </div>
                  )}
                  {selectedTask.lastError && (
                    <div className="mt-1.5 rounded-lg bg-[var(--status-err-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-err)] break-words">
                      {selectedTask.lastError}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedTask.agentId && (
                    <button
                      type="button"
                      onClick={() => onOpenSubagent(selectedTask.agentId!)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                      实时流
                    </button>
                  )}
                  {(selectedTask.status === "failed" || selectedTask.status === "blocked") &&
                    !isRunning && (
                      <>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void handleRetryClick(selectedTask.id, false)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          <RotateCcw className="h-3 w-3" />
                          重试
                        </button>
                        {selectedPath?.effectiveTier === "light" && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => void handleRetryClick(selectedTask.id, true)}
                            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                          >
                            <ArrowUpRight className="h-3 w-3" />
                            专家重试
                          </button>
                        )}
                      </>
                    )}
                  <button
                    type="button"
                    onClick={() => setSelectedTaskId(null)}
                    aria-label="关闭节点详情"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Card Footer Actions & Live Stats */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            <div className="flex items-center gap-2.5 text-[12px] text-[var(--text-muted)] min-w-0">
              {run.filePath && (
                <button
                  type="button"
                  onClick={() => onPreviewFile(run.filePath)}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <FileText className="h-3.5 w-3.5" />
                  查看方案详情
                </button>
              )}
              {run.totalWeightedTokens > 0 && (
                <span className="tabular-nums text-[11.5px] text-[var(--text-faint)]">
                  消耗 {formatTokens(run.totalWeightedTokens)} 加权 Token
                </span>
              )}
              {run.lastError && run.status === "failed" && !selectedTask && (
                <span className="truncate text-[11.5px] text-[var(--status-err)]">
                  {run.lastError}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {isPendingApproval && (
                <>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void onDismiss(run.runId)}
                    className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={onRequestRevision}
                    className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    修改计划
                  </button>
                  <button
                    type="button"
                    data-testid="expert-execute-btn"
                    disabled={actionBusy || isBusy}
                    onClick={() => void handleExecuteClick()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                  >
                    {actionBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5 fill-current" />
                    )}
                    确认并开始执行
                  </button>
                </>
              )}

              {isRunning && (
                <button
                  type="button"
                  data-testid="expert-cancel-btn"
                  disabled={actionBusy}
                  onClick={() => void handleCancelClick()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--status-err)]/40 bg-[var(--status-err-soft)] px-3 py-1 text-[12.5px] font-medium text-[var(--status-err)] hover:opacity-90 disabled:opacity-50"
                >
                  <Square className="h-3 w-3 fill-current" />
                  中止执行
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
