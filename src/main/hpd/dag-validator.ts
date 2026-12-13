import type { ExpertPlanPath, ExpertPlanTask, ExpertTier } from "@shared/ipc";

export interface RawExpertPlanPath {
  id: string;
  name: string;
  tier?: string;
  forkFromTaskId?: string;
  isJoin?: boolean;
}

export interface RawExpertPlanTask {
  id: string;
  title: string;
  description?: string;
  pathId?: string;
  deps?: string[];
  ownedPaths?: string[];
  acceptanceCommand?: string;
  acceptanceCriteria?: string;
}

export interface RawExpertPlanInput {
  paths?: RawExpertPlanPath[];
  tasks: RawExpertPlanTask[];
}

export interface ValidatedExpertDag {
  ok: true;
  paths: ExpertPlanPath[];
  tasks: ExpertPlanTask[];
  /** True when at least two distinct paths can run concurrently without strict total ordering. */
  hasParallelism: boolean;
  /** Non-fatal warnings (e.g., overlapping ownedPaths across parallel paths). */
  warnings: string[];
}

export interface InvalidExpertDag {
  ok: false;
  errors: string[];
}

export type ExpertDagValidationResult = ValidatedExpertDag | InvalidExpertDag;

function normalizeTier(raw: unknown): ExpertTier {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "light" || s === "fast" || s === "cheap" || s === "轻量") return "light";
  return "expert";
}

function normalizePathKey(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePathKey(a);
  const nb = normalizePathKey(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Determine whether two tasks' write scopes conflict when running concurrently
 * in a shared workspace (non-Git, empty Git, or dirty Git directory).
 * Tasks with empty `ownedPaths` are treated as wildcard writers and serialized
 * against other active tasks for safety.
 */
export function doOwnedPathsConflict(pathsA: string[], pathsB: string[]): boolean {
  if (pathsA.length === 0 || pathsB.length === 0) return true;
  for (const fa of pathsA) {
    for (const fb of pathsB) {
      if (pathsOverlap(fa, fb)) return true;
    }
  }
  return false;
}

/**
 * Deterministic HPD static validator:
 * - Verifies unique task IDs, unique path IDs, exact unique ownership (every task belongs to 1 path)
 * - Verifies all dependency references exist and contain no self-loops
 * - Verifies acyclicity of the augmented causal graph G+ = (V, E_deps U E_seq)
 * - Computes stable topological orderIndex (1..N), fork/join metadata, parallelism, and write-conflict warnings.
 */
export function validateExpertDag(
  input: RawExpertPlanInput,
  maxRejections: number,
): ExpertDagValidationResult {
  const errors: string[] = [];
  const rawTasks = Array.isArray(input?.tasks) ? input.tasks : [];
  if (rawTasks.length === 0) {
    return { ok: false, errors: ["任务列表 tasks 不能为空，至少需要 1 个可执行任务节点。"] };
  }

  // If planner omitted paths, create a single default serial path so simple plans work seamlessly.
  const rawPaths: RawExpertPlanPath[] =
    Array.isArray(input.paths) && input.paths.length > 0
      ? input.paths
      : [{ id: "path-main", name: "主执行路径", tier: "expert" }];

  const pathMap = new Map<string, ExpertPlanPath>();
  for (let i = 0; i < rawPaths.length; i++) {
    const rp = rawPaths[i];
    const id = typeof rp?.id === "string" ? rp.id.trim() : "";
    if (!id) {
      errors.push(`第 ${i + 1} 条路径缺少有效的 id。`);
      continue;
    }
    if (pathMap.has(id)) {
      errors.push(`路径 id 重复："${id}"。`);
      continue;
    }
    const tier = normalizeTier(rp.tier);
    pathMap.set(id, {
      id,
      name: (typeof rp.name === "string" && rp.name.trim()) ? rp.name.trim() : id,
      tier,
      effectiveTier: tier,
      colorIndex: pathMap.size % 6,
      forkFromTaskId: typeof rp.forkFromTaskId === "string" && rp.forkFromTaskId.trim() ? rp.forkFromTaskId.trim() : undefined,
      isJoin: typeof rp.isJoin === "boolean" ? rp.isJoin : undefined,
      status: "pending",
    });
  }

  const defaultPathId = [...pathMap.keys()][0];
  const taskMap = new Map<string, ExpertPlanTask>();
  const tasksByPath = new Map<string, ExpertPlanTask[]>();

  for (let i = 0; i < rawTasks.length; i++) {
    const rt = rawTasks[i];
    const id = typeof rt?.id === "string" ? rt.id.trim() : "";
    const title = typeof rt?.title === "string" ? rt.title.trim() : "";
    if (!id) {
      errors.push(`第 ${i + 1} 个任务缺少有效的 id。`);
      continue;
    }
    if (!title) {
      errors.push(`任务 "${id}" 缺少标题 title。`);
    }
    if (taskMap.has(id)) {
      errors.push(`任务 id 重复："${id}"（违反唯一归属契约）。`);
      continue;
    }
    const pathId = (typeof rt.pathId === "string" && rt.pathId.trim()) ? rt.pathId.trim() : defaultPathId;
    if (!pathId || !pathMap.has(pathId)) {
      errors.push(`任务 "${id}" 指向了不存在的路径 pathId="${pathId}"。`);
      continue;
    }
    const deps = Array.isArray(rt.deps)
      ? [...new Set(rt.deps.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => d.trim()))]
      : [];
    const ownedPaths = Array.isArray(rt.ownedPaths)
      ? [...new Set(rt.ownedPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim()))]
      : [];

    const task: ExpertPlanTask = {
      id,
      orderIndex: i + 1,
      title: title || id,
      description: typeof rt.description === "string" && rt.description.trim() ? rt.description.trim() : (title || id),
      pathId,
      deps,
      ownedPaths,
      acceptanceCommand: typeof rt.acceptanceCommand === "string" && rt.acceptanceCommand.trim() ? rt.acceptanceCommand.trim() : undefined,
      acceptanceCriteria: typeof rt.acceptanceCriteria === "string" && rt.acceptanceCriteria.trim() ? rt.acceptanceCriteria.trim() : undefined,
      status: "pending",
      rejections: 0,
      maxRejections: Math.max(0, Math.round(maxRejections)),
      escalated: false,
    };
    taskMap.set(id, task);
    const list = tasksByPath.get(pathId) ?? [];
    list.push(task);
    tasksByPath.set(pathId, list);
  }

  // Validate dependency & forkFromTaskId references
  for (const task of taskMap.values()) {
    for (const dep of task.deps) {
      if (dep === task.id) {
        errors.push(`任务 "${task.id}" 不能依赖自身。`);
      } else if (!taskMap.has(dep)) {
        errors.push(`任务 "${task.id}" 依赖了不存在的任务 "${dep}"。`);
      }
    }
  }
  for (const p of pathMap.values()) {
    if (p.forkFromTaskId && !taskMap.has(p.forkFromTaskId)) {
      errors.push(`路径 "${p.id}" 的 forkFromTaskId="${p.forkFromTaskId}" 不存在。`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Filter out empty paths (if planner declared an unused path)
  const activePaths = [...pathMap.values()].filter((p) => (tasksByPath.get(p.id)?.length ?? 0) > 0);
  activePaths.forEach((p, idx) => {
    p.colorIndex = idx % 6;
  });

  // Build augmented causal graph G+ = (V, E_deps U E_seq)
  // E_seq connects consecutive tasks within the same path to guarantee strictly serial own-path execution.
  const adj = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const id of taskMap.keys()) {
    adj.set(id, new Set());
    inDegree.set(id, 0);
  }
  const addEdge = (from: string, to: string) => {
    if (from === to) return;
    const set = adj.get(from);
    if (set && !set.has(to)) {
      set.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  };

  for (const task of taskMap.values()) {
    for (const dep of task.deps) {
      addEdge(dep, task.id);
    }
  }
  for (const p of activePaths) {
    const seq = tasksByPath.get(p.id) ?? [];
    for (let i = 0; i < seq.length - 1; i++) {
      addEdge(seq[i].id, seq[i + 1].id);
    }
  }

  // Kahn's topological sort on G+ (layer-by-layer for clean left-to-right numbering)
  const orderedIds: string[] = [];
  const depth = new Map<string, number>();
  let frontier = [...taskMap.keys()].filter((id) => (inDegree.get(id) ?? 0) === 0);
  for (const id of frontier) depth.set(id, 0);

  while (frontier.length > 0) {
    // Deterministic ordering within each layer: group by path index then original order
    const pathOrder = new Map(activePaths.map((p, idx) => [p.id, idx]));
    frontier.sort((a, b) => {
      const ta = taskMap.get(a)!;
      const tb = taskMap.get(b)!;
      const pa = pathOrder.get(ta.pathId) ?? 0;
      const pb = pathOrder.get(tb.pathId) ?? 0;
      if (pa !== pb) return pa - pb;
      return ta.orderIndex - tb.orderIndex;
    });
    const nextFrontier: string[] = [];
    for (const u of frontier) {
      orderedIds.push(u);
      const uDepth = depth.get(u) ?? 0;
      for (const v of adj.get(u) ?? []) {
        depth.set(v, Math.max(depth.get(v) ?? 0, uDepth + 1));
        const nextDeg = (inDegree.get(v) ?? 1) - 1;
        inDegree.set(v, nextDeg);
        if (nextDeg === 0) nextFrontier.push(v);
      }
    }
    frontier = nextFrontier;
  }

  if (orderedIds.length !== taskMap.size) {
    const cycleNodes = [...taskMap.keys()].filter((id) => !orderedIds.includes(id));
    return {
      ok: false,
      errors: [
        `增广因果图存在环路（含显式依赖边与同路径串行顺序边），涉及节点：${cycleNodes.join(", ")}。请调整依赖或路径归属以消除死锁。`,
      ],
    };
  }

  // Assign final topological 1-based numbering
  const orderedTasks: ExpertPlanTask[] = orderedIds.map((id, idx) => {
    const t = taskMap.get(id)!;
    t.orderIndex = idx + 1;
    return t;
  });

  // Compute reachability on G+ to infer parallelism and fork/join metadata
  const ancestors = new Map<string, Set<string>>();
  for (const id of orderedIds) ancestors.set(id, new Set());
  for (const u of orderedIds) {
    const uAnc = ancestors.get(u)!;
    for (const v of adj.get(u) ?? []) {
      const vAnc = ancestors.get(v)!;
      vAnc.add(u);
      for (const a of uAnc) vAnc.add(a);
    }
  }

  // Infer forkFromTaskId & isJoin for paths when not explicitly set
  for (const p of activePaths) {
    const seq = tasksByPath.get(p.id) ?? [];
    const first = seq[0];
    if (first && !p.forkFromTaskId) {
      const externalDeps = first.deps.filter((d) => taskMap.get(d)?.pathId !== p.id);
      if (externalDeps.length === 1) {
        p.forkFromTaskId = externalDeps[0];
      }
    }
    if (p.isJoin === undefined) {
      const upstreamPaths = new Set<string>();
      for (const t of seq) {
        for (const d of t.deps) {
          const dp = taskMap.get(d)?.pathId;
          if (dp && dp !== p.id) upstreamPaths.add(dp);
        }
      }
      if (upstreamPaths.size >= 2) {
        p.isJoin = true;
      }
    }
  }

  // Check if any pair of distinct paths can run concurrently (neither path strictly precedes the other)
  let hasParallelism = false;
  const warnings: string[] = [];
  for (let i = 0; i < activePaths.length; i++) {
    for (let j = i + 1; j < activePaths.length; j++) {
      const seqA = tasksByPath.get(activePaths[i].id) ?? [];
      const seqB = tasksByPath.get(activePaths[j].id) ?? [];
      if (seqA.length === 0 || seqB.length === 0) continue;
      const aBeforeB = ancestors.get(seqB[0].id)?.has(seqA[seqA.length - 1].id) ?? false;
      const bBeforeA = ancestors.get(seqA[0].id)?.has(seqB[seqB.length - 1].id) ?? false;
      if (!aBeforeB && !bBeforeA) {
        hasParallelism = true;
        // Check potential ownedPaths overlap between concurrent paths
        const filesA = seqA.flatMap((t) => t.ownedPaths);
        const filesB = seqB.flatMap((t) => t.ownedPaths);
        for (const fa of filesA) {
          for (const fb of filesB) {
            if (pathsOverlap(fa, fb)) {
              warnings.push(
                `并行路径「${activePaths[i].name}」与「${activePaths[j].name}」的写入范围可能重叠（${fa} ↔ ${fb}）；若处于共享工作区并行模式，系统会自动错峰调度冲突节点。`,
              );
              break;
            }
          }
        }
      }
    }
  }

  return {
    ok: true,
    paths: activePaths,
    tasks: orderedTasks,
    hasParallelism,
    warnings: [...new Set(warnings)],
  };
}
