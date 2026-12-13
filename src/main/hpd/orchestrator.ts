import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ExecutionPermissionMode,
  ExpertModeConfig,
  ExpertModelRoute,
  ExpertPlanPath,
  ExpertPlanTask,
  ExpertRunState,
  ExpertTier,
  SubagentRecord,
  ThinkingLevel,
} from "@shared/ipc";
import { doOwnedPathsConflict, validateExpertDag, type RawExpertPlanInput } from "./dag-validator";
import {
  applyVerifiedResultToWorkspace,
  captureBaselineRef,
  cleanupHpdWorktree,
  commitWorktreeCheckpoint,
  createHpdWorktree,
  detectGitRepoRoot,
  getDiffBetweenRefs,
  hasGitUncommittedChanges,
  mergeCheckpointIntoWorktree,
} from "./git-checkpoints";
import {
  verifyExpertTask,
  type CommandExecutionResult,
  type VerificationResult,
} from "./verifier";

export interface ResolvedTierModel {
  modelSpec?: string;
  thinking?: ThinkingLevel;
  label: string;
}

export interface ExpertExecutionHooks {
  getWorkspaceCwd: () => string;
  getWorktreesBaseDir: () => string;
  getConfig: () => ExpertModeConfig;
  getActiveSessionModel: () => { provider: string; id: string; thinkingLevel?: ThinkingLevel } | null;
  spawnWorker: (options: {
    role: "worker" | "reviewer";
    name: string;
    task: string;
    cwd: string;
    sandbox: "read-only" | "workspace-write";
    model?: string;
    thinking?: ThinkingLevel;
    signal?: AbortSignal;
  }) => Promise<SubagentRecord>;
  continueWorker: (options: {
    agentId: string;
    message: string;
    signal?: AbortSignal;
  }) => Promise<SubagentRecord>;
  stopWorker: (agentId: string) => Promise<void>;
  runCommand?: (cmd: string, cwd: string, signal?: AbortSignal) => Promise<CommandExecutionResult>;
  onRunUpdated: (run: ExpertRunState) => void;
  onRunFinished?: (run: ExpertRunState) => void;
}

function sanitizeSegment(raw: string, fallback: string, maxLen = 56): string {
  const cleaned = raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function resolveTierModel(
  tier: ExpertTier,
  config: ExpertModeConfig,
  fallbackSessionModel: { provider: string; id: string; thinkingLevel?: ThinkingLevel } | null,
): ResolvedTierModel {
  const route: ExpertModelRoute | null = tier === "light" ? config.lightRoute : config.expertRoute;
  if (route && route.provider && route.modelId) {
    const spec = `${route.provider}/${route.modelId}`;
    return {
      modelSpec: spec,
      thinking: route.thinkingLevel ?? (tier === "light" ? "low" : "high"),
      label: spec,
    };
  }
  if (fallbackSessionModel) {
    const spec = `${fallbackSessionModel.provider}/${fallbackSessionModel.id}`;
    return {
      modelSpec: spec,
      thinking: tier === "light" ? "low" : (fallbackSessionModel.thinkingLevel ?? "high"),
      label: tier === "light" ? `${spec} (轻量降档)` : spec,
    };
  }
  return {
    thinking: tier === "light" ? "low" : "high",
    label: tier === "light" ? "默认轻量" : "默认专家",
  };
}

function buildTaskPrompt(options: {
  run: ExpertRunState;
  path: ExpertPlanPath;
  task: ExpertPlanTask;
  upstreamSummaries: Array<{ task: ExpertPlanTask; summary: string }>;
  mergeConflictFiles?: string[];
  escalationContext?: { previousError: string; previousSummary?: string };
}): string {
  const { run, path: planPath, task, upstreamSummaries, mergeConflictFiles, escalationContext } = options;
  const lines = [
    `你是 Euler Expert Mode 路径「${planPath.name}」（当前档位：${planPath.effectiveTier === "expert" ? "专家模型" : "轻量模型"}）的执行子代理。`,
    `总任务目标：${run.title} — ${run.summary}`,
    "",
    `## 当前步骤 #${task.orderIndex}：${task.title}`,
    task.description,
    task.ownedPaths.length > 0 ? `\n**负责文件/目录范围**：${task.ownedPaths.join(", ")}` : "",
    run.isolationMode === "shared_parallel"
      ? [
          "",
          "## 🔒 共享工作区路径分区并行约束",
          "当前多条子代理路径正在**同一工作区内并发执行**（按目录/文件分区防冲突）。",
          task.ownedPaths.length > 0
            ? `- **仅允许创建或修改**以下负责范围内的文件：\`${task.ownedPaths.join("`, `")}\``
            : "- 严禁改动不属于本步骤职责的共享配置文件或其他路径文件。",
          "- 可以只读查阅其他路径的契约或代码，但**绝对禁止修改范围之外的文件**；若发现共享文件需微调，请在汇报中记录，交由后续合流步骤统一处理。",
        ].join("\n")
      : "",
    task.acceptanceCommand ? `\n**独立验收命令（完成后系统将自动校验）**：\`${task.acceptanceCommand}\`` : "",
    task.acceptanceCriteria ? `\n**独立验收标准**：${task.acceptanceCriteria}` : "",
  ];

  if (upstreamSummaries.length > 0) {
    lines.push("", "## 已验收前置步骤摘要（已冻结，切勿破坏其成果）");
    for (const item of upstreamSummaries) {
      lines.push(`- #${item.task.orderIndex} ${item.task.title}：${item.summary.slice(0, 500)}`);
    }
  }

  if (mergeConflictFiles && mergeConflictFiles.length > 0) {
    lines.push(
      "",
      "## ⚠ 汇聚阶段检测到 Git 合并冲突",
      `请先解决以下文件的合并冲突标记，确保各方已验收改动完整保留后再继续本步骤：${mergeConflictFiles.join(", ")}`,
    );
  }

  if (escalationContext) {
    lines.push(
      "",
      "## 🔺 HPD 后缀升配恢复说明",
      "该路径此前由轻量模型执行本步骤时多次验收未通过，系统已锁死前面所有已验收步骤的成果，现由你（专家模型）从最近检查点接管本步骤及后续未完成步骤。",
      `- 此前失败诊断（仅供定位问题，不是已验收产出）：${escalationContext.previousError}`,
      escalationContext.previousSummary ? `- 此前执行摘要：${escalationContext.previousSummary.slice(0, 800)}` : "",
    );
  }

  lines.push(
    "",
    "完成后请简明汇报：修改了哪些文件、关键实现要点以及你自检的结果。",
  );
  return lines.filter(Boolean).join("\n");
}

function buildRetryPrompt(task: ExpertPlanTask, verdict: VerificationResult, attempt: number): string {
  const cmdExcerpt = verdict.commandOutput?.trim()
    ? verdict.commandOutput.trim().slice(-2000)
    : "";
  return [
    `## ⚠ 步骤 #${task.orderIndex}「${task.title}」独立验收未通过（第 ${attempt}/${task.maxRejections} 次打回）`,
    `注意：以下内容为**失败诊断**，不构成已验收产出。请针对具体问题定向修复：`,
    "",
    `- **打回原因**：${verdict.summary}`,
    verdict.fixHints && verdict.fixHints.length > 0
      ? `- **修复建议**：\n${verdict.fixHints.map((h) => `  - ${h}`).join("\n")}`
      : "",
    cmdExcerpt
      ? `- **验收命令真实输出**：\n\`\`\`\n${cmdExcerpt}\n\`\`\``
      : "",
    "",
    "修复完成后请再次自检并简明汇报修改内容。",
  ]
    .filter(Boolean)
    .join("\n");
}

interface ActiveRunContext {
  controller: AbortController;
  repoRoot: string | null;
  baselineRef: string | null;
  /** All created temporary worktrees & branches for cleanup. */
  worktrees: Array<{ path: string; branch: string }>;
  /** Last accepted summary per taskId (immutable provenance). */
  acceptedSummaries: Map<string, string>;
  /** Last raw worker summary per taskId (for diagnostic handoff on escalation). */
  lastWorkerSummary: Map<string, string>;
  /** Active subagent IDs for fast abort. */
  activeAgents: Set<string>;
}

export class ExpertOrchestrator {
  private readonly runsRootDir: string;
  private readonly plansRootDir: string;
  private sessionId = "";
  private runs: ExpertRunState[] = [];
  private readonly activeContexts = new Map<string, ActiveRunContext>();

  constructor(
    userDataDir: string,
    private readonly hooks: ExpertExecutionHooks,
  ) {
    this.runsRootDir = join(userDataDir, "expert-runs");
    this.plansRootDir = join(userDataDir, "plans");
  }

  private storageFileFor(sessionId: string): string {
    return join(this.runsRootDir, `${sanitizeSegment(sessionId, "session", 64)}.json`);
  }

  loadSession(sessionId: string): ExpertRunState[] {
    this.sessionId = sessionId;
    const file = this.storageFileFor(sessionId);
    if (!existsSync(file)) {
      this.runs = [];
      return [];
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        // Recover any stale "running" run from a prior crashed/restarted app as "paused"
        this.runs = (parsed as ExpertRunState[]).map((r) => {
          if (r.status === "running" && !this.activeContexts.has(r.runId)) {
            return {
              ...r,
              status: "paused",
              tasks: r.tasks.map((t) =>
                t.status === "running" || t.status === "verifying" || t.status === "retrying"
                  ? { ...t, status: "failed", lastError: t.lastError || "上次运行因应用重启中断，可点击重试继续。" }
                  : t,
              ),
            };
          }
          return r;
        });
        return this.getRuns();
      }
    } catch {
      // Ignore corrupt persisted runs file
    }
    this.runs = [];
    return [];
  }

  getRuns(): ExpertRunState[] {
    return structuredClone(this.runs);
  }

  getRun(runId: string): ExpertRunState | undefined {
    const found = this.runs.find((r) => r.runId === runId);
    return found ? structuredClone(found) : undefined;
  }

  hasActiveRunningRun(): boolean {
    return this.activeContexts.size > 0;
  }

  hasPendingApprovalRun(): boolean {
    return this.runs.some((r) => r.status === "pending_approval");
  }

  private persist(): void {
    if (!this.sessionId) return;
    try {
      writeJsonAtomic(this.storageFileFor(this.sessionId), this.runs);
    } catch {
      // Best-effort persistence
    }
  }

  private emitUpdate(run: ExpertRunState): void {
    this.persist();
    this.hooks.onRunUpdated(structuredClone(run));
  }

  createPendingPlan(params: {
    sessionId: string;
    title: string;
    summary: string;
    markdown: string;
    fileName?: string;
    executionMode: ExecutionPermissionMode;
    dag: RawExpertPlanInput;
  }): { ok: true; run: ExpertRunState; warnings: string[] } | { ok: false; errors: string[] } {
    this.sessionId = params.sessionId;
    const config = this.hooks.getConfig();
    const validation = validateExpertDag(params.dag, config.maxRejections);
    if (!validation.ok) {
      return { ok: false, errors: validation.errors };
    }

    // Save human-readable Markdown plan document on disk
    const safeSession = sanitizeSegment(params.sessionId, "session", 64);
    const planDir = join(this.plansRootDir, safeSession);
    mkdirSync(planDir, { recursive: true });
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    const baseName = params.fileName?.trim()
      ? sanitizeSegment(params.fileName, "expert-plan", 56)
      : `${stamp}-${sanitizeSegment(params.title, "expert-plan", 36)}`;
    const fileName = `${baseName}.md`;
    const filePath = join(planDir, fileName);
    const trimmedMd = params.markdown.trim();
    const finalMd = /^#\s/.test(trimmedMd) ? `${trimmedMd}\n` : `# ${params.title.trim()}\n\n${trimmedMd}\n`;
    writeFileSync(filePath, finalMd, "utf8");

    // Determine execution isolation mode:
    // 1. Clean committed Git repo + Worktree isolation enabled + parallel plan -> full git_worktree isolation
    // 2. Any other parallel plan (non-Git, 0-commit Git, dirty Git, or Worktree off) -> shared_parallel
    //    (true multi-path concurrency directly in workspace, guarded by runtime ownedPaths conflict check!)
    // 3. Single sequential path -> serial_fallback
    const cwd = this.hooks.getWorkspaceCwd();
    const repoRoot = detectGitRepoRoot(cwd);
    let isolationMode: "git_worktree" | "shared_parallel" | "serial_fallback" = "serial_fallback";
    let fallbackReason: string | undefined;

    if (!validation.hasParallelism) {
      isolationMode = "serial_fallback";
      fallbackReason = "单路串行计划，按序执行。";
    } else if (
      config.gitWorktreeIsolation &&
      repoRoot &&
      getGitHeadShaSafe(repoRoot) &&
      !hasGitUncommittedChanges(repoRoot)
    ) {
      isolationMode = "git_worktree";
    } else {
      isolationMode = "shared_parallel";
      if (!config.gitWorktreeIsolation) {
        fallbackReason = "按路径分区并发执行（已在设置中关闭 Git Worktree 隔离，按 ownedPaths 自动防冲突）。";
      } else if (!repoRoot) {
        fallbackReason = "非 Git 目录：按路径分区并发执行（无需初始化 Git，按 ownedPaths 自动防冲突）。";
      } else if (!getGitHeadShaSafe(repoRoot)) {
        fallbackReason = "空 Git 仓库（尚无初始提交）：按路径分区并发执行（按 ownedPaths 自动防冲突）。";
      } else {
        fallbackReason = "工作区含未提交修改：按路径分区并发执行（保护本地改动，按 ownedPaths 自动防冲突）。";
      }
    }

    // Annotate resolved model labels for UI preview
    const sessionModel = this.hooks.getActiveSessionModel();
    const paths = validation.paths.map((p) => ({
      ...p,
      resolvedModelLabel: resolveTierModel(p.tier, config, sessionModel).label,
    }));

    // Dismiss any prior pending_approval plan in the same session so only the latest proposal awaits approval
    for (const existing of this.runs) {
      if (existing.status === "pending_approval") {
        existing.status = "cancelled";
        for (const t of existing.tasks) {
          if (t.status === "pending" || t.status === "ready") t.status = "cancelled";
        }
      }
    }

    const runId = `hpd-${randomUUID().slice(0, 10)}`;
    const run: ExpertRunState = {
      runId,
      sessionId: params.sessionId,
      planId: runId,
      title: params.title.trim(),
      summary: params.summary.trim() || params.title.trim(),
      markdown: finalMd,
      filePath,
      fileName,
      executionMode: params.executionMode,
      status: "pending_approval",
      isolationMode,
      fallbackReason,
      paths,
      tasks: validation.tasks,
      createdAt: now.getTime(),
      totalWeightedTokens: 0,
      totalCostUsd: 0,
    };

    this.runs.push(run);
    this.emitUpdate(run);
    return { ok: true, run: structuredClone(run), warnings: validation.warnings };
  }

  updatePathTier(
    runId: string,
    pathId: string,
    tier: ExpertTier,
  ): { ok: boolean; run?: ExpertRunState; error?: string } {
    const run = this.runs.find((r) => r.runId === runId);
    if (!run) return { ok: false, error: "找不到指定的专家计划。" };
    if (run.status !== "pending_approval") {
      return { ok: false, error: "计划已开始执行，运行中路径档位已锁定（HPD 契约保护前缀缓存）。" };
    }
    const targetPath = run.paths.find((p) => p.id === pathId);
    if (!targetPath) return { ok: false, error: `找不到路径 ${pathId}。` };
    targetPath.tier = tier;
    targetPath.effectiveTier = tier;
    targetPath.resolvedModelLabel = resolveTierModel(tier, this.hooks.getConfig(), this.hooks.getActiveSessionModel()).label;
    this.emitUpdate(run);
    return { ok: true, run: structuredClone(run) };
  }

  dismissRun(runId: string): { ok: boolean } {
    const run = this.runs.find((r) => r.runId === runId);
    if (!run || run.status !== "pending_approval") return { ok: false };
    run.status = "cancelled";
    for (const t of run.tasks) {
      if (t.status === "pending" || t.status === "ready") t.status = "cancelled";
    }
    this.emitUpdate(run);
    return { ok: true };
  }

  async cancelRun(runId: string): Promise<{ ok: boolean; error?: string }> {
    const run = this.runs.find((r) => r.runId === runId);
    if (!run) return { ok: false, error: "找不到指定执行记录。" };
    const ctx = this.activeContexts.get(runId);
    if (ctx) {
      ctx.controller.abort(new Error("用户已手动中止专家编排执行。"));
      await Promise.allSettled([...ctx.activeAgents].map((id) => this.hooks.stopWorker(id)));
    }
    run.status = "cancelled";
    run.completedAt = Date.now();
    for (const t of run.tasks) {
      if (t.status !== "completed" && t.status !== "failed") {
        t.status = "cancelled";
      }
    }
    for (const p of run.paths) {
      if (p.status === "running" || p.status === "pending") p.status = "cancelled";
    }
    this.emitUpdate(run);
    return { ok: true };
  }

  async executeRun(runId: string): Promise<{ ok: boolean; error?: string }> {
    const run = this.runs.find((r) => r.runId === runId);
    if (!run) return { ok: false, error: "找不到指定的专家计划。" };
    if (run.status !== "pending_approval" && run.status !== "paused" && run.status !== "failed") {
      return { ok: false, error: `当前计划状态（${run.status}）不可启动。` };
    }
    if (this.activeContexts.has(runId)) {
      return { ok: false, error: "该专家计划正在执行中。" };
    }

    const config = this.hooks.getConfig();
    const cwd = this.hooks.getWorkspaceCwd();
    const repoRoot = run.isolationMode === "git_worktree" ? detectGitRepoRoot(cwd) : null;
    let baselineRef: string | null = null;
    if (run.isolationMode === "git_worktree" && repoRoot) {
      try {
        baselineRef = captureBaselineRef(repoRoot);
      } catch (err) {
        run.isolationMode = "shared_parallel";
        run.fallbackReason = err instanceof Error
          ? `${err.message}，已切换为路径分区并发执行。`
          : "无法建立 Git 基线，已切换为路径分区并发执行。";
      }
    }

    // Reset maxRejections to latest config on fresh start
    if (run.status === "pending_approval") {
      for (const t of run.tasks) {
        t.maxRejections = config.maxRejections;
      }
    }

    run.status = "running";
    run.startedAt ??= Date.now();
    run.completedAt = undefined;
    run.lastError = undefined;
    this.emitUpdate(run);

    const ctx: ActiveRunContext = {
      controller: new AbortController(),
      repoRoot,
      baselineRef,
      worktrees: [],
      acceptedSummaries: new Map(),
      lastWorkerSummary: new Map(),
      activeAgents: new Set(),
    };
    this.activeContexts.set(runId, ctx);

    // Run scheduler asynchronously so IPC returns immediately while UI streams live DAG updates
    void this.runSchedulerLoop(run, ctx).finally(() => {
      this.activeContexts.delete(runId);
    });

    return { ok: true };
  }

  async retryTask(
    runId: string,
    taskId: string,
    escalateToExpert = false,
  ): Promise<{ ok: boolean; error?: string }> {
    const run = this.runs.find((r) => r.runId === runId);
    if (!run) return { ok: false, error: "找不到指定的专家计划。" };
    if (this.activeContexts.has(runId)) {
      return { ok: false, error: "该计划正在运行中，请等待当前批次结束后再单点重试。" };
    }
    const task = run.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: `找不到任务 ${taskId}。` };

    const pathObj = run.paths.find((p) => p.id === task.pathId);
    if (escalateToExpert && pathObj && pathObj.effectiveTier !== "expert") {
      pathObj.effectiveTier = "expert";
      pathObj.escalated = true;
      pathObj.escalatedAtTaskId = task.id;
      pathObj.activeAgentId = undefined; // Force clean Expert suffix worker
      pathObj.resolvedModelLabel = resolveTierModel("expert", this.hooks.getConfig(), this.hooks.getActiveSessionModel()).label;
      task.escalated = true;
    }

    // Reset target task & unblock any downstream blocked tasks
    task.status = "pending";
    task.rejections = 0;
    task.lastError = undefined;
    task.endedAt = undefined;
    for (const t of run.tasks) {
      if (t.status === "blocked" || t.status === "cancelled") {
        t.status = "pending";
        t.lastError = undefined;
      }
    }
    for (const p of run.paths) {
      if (p.status === "failed" || p.status === "cancelled") p.status = "pending";
    }
    run.status = "paused";
    this.emitUpdate(run);
    return this.executeRun(runId);
  }

  private async runSchedulerLoop(run: ExpertRunState, ctx: ActiveRunContext): Promise<void> {
    const config = this.hooks.getConfig();
    const maxConcurrent =
      run.isolationMode === "serial_fallback" ? 1 : Math.max(1, config.maxConcurrentPaths);

    const pathTasksMap = new Map<string, ExpertPlanTask[]>();
    for (const p of run.paths) {
      pathTasksMap.set(
        p.id,
        run.tasks.filter((t) => t.pathId === p.id).sort((a, b) => a.orderIndex - b.orderIndex),
      );
    }
    const taskById = new Map(run.tasks.map((t) => [t.id, t]));
    const runningPaths = new Set<string>();
    const runningTasks = new Map<string, ExpertPlanTask>();
    const inflightPromises = new Map<string, Promise<void>>();

    const markBlockedDownstream = () => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const t of run.tasks) {
          if (t.status !== "pending" && t.status !== "ready") continue;
          const ownSeq = pathTasksMap.get(t.pathId) ?? [];
          const idxInPath = ownSeq.findIndex((x) => x.id === t.id);
          const prevInPath = idxInPath > 0 ? ownSeq[idxInPath - 1] : undefined;
          const depFailed = t.deps.some((d) => {
            const dt = taskById.get(d);
            return dt && (dt.status === "failed" || dt.status === "blocked" || dt.status === "cancelled");
          });
          const prevFailed = prevInPath && (prevInPath.status === "failed" || prevInPath.status === "blocked" || prevInPath.status === "cancelled");
          if (depFailed || prevFailed) {
            t.status = "blocked";
            t.lastError = "上游依赖节点未通过，已暂停本步骤。";
            changed = true;
          }
        }
      }
    };

    const nextReadyTaskForPath = (p: ExpertPlanPath): ExpertPlanTask | undefined => {
      if (runningPaths.has(p.id)) return undefined;
      const seq = pathTasksMap.get(p.id) ?? [];
      const next = seq.find((t) => t.status !== "completed");
      if (!next) return undefined;
      if (next.status !== "pending" && next.status !== "ready") return undefined;
      const depsMet = next.deps.every((d) => taskById.get(d)?.status === "completed");
      return depsMet ? next : undefined;
    };

    try {
      while (!ctx.controller.signal.aborted) {
        markBlockedDownstream();

        // Find all paths ready to launch their next task
        const candidates: Array<{ path: ExpertPlanPath; task: ExpertPlanTask }> = [];
        for (const p of run.paths) {
          const readyTask = nextReadyTaskForPath(p);
          if (readyTask) {
            readyTask.status = "ready";
            candidates.push({ path: p, task: readyTask });
          }
        }

        // Launch up to maxConcurrent paths (in shared_parallel mode, skip only tasks whose ownedPaths
        // conflict with an already running sibling task; non-overlapping paths always run concurrently!)
        for (const candidate of candidates) {
          if (runningPaths.size >= maxConcurrent) break;
          if (ctx.controller.signal.aborted) break;
          const { path: planPath, task } = candidate;
          if (run.isolationMode === "shared_parallel" && runningTasks.size > 0) {
            const hasConflict = [...runningTasks.values()].some((active) =>
              doOwnedPathsConflict(task.ownedPaths, active.ownedPaths),
            );
            if (hasConflict) continue;
          }
          runningPaths.add(planPath.id);
          runningTasks.set(planPath.id, task);
          const job = this.executeSingleTaskWithVerification(run, planPath, task, ctx, taskById, pathTasksMap)
            .finally(() => {
              runningPaths.delete(planPath.id);
              runningTasks.delete(planPath.id);
              inflightPromises.delete(planPath.id);
            });
          inflightPromises.set(planPath.id, job);
        }

        if (inflightPromises.size === 0) {
          break;
        }
        await Promise.race(inflightPromises.values());
      }

      // Wait for any straggling promises on abort/exit
      if (inflightPromises.size > 0) {
        await Promise.allSettled(inflightPromises.values());
      }

      markBlockedDownstream();

      // Update path final statuses
      for (const p of run.paths) {
        const seq = pathTasksMap.get(p.id) ?? [];
        if (seq.every((t) => t.status === "completed")) p.status = "completed";
        else if (seq.some((t) => t.status === "failed")) p.status = "failed";
        else if (ctx.controller.signal.aborted) p.status = "cancelled";
      }

      if (ctx.controller.signal.aborted) {
        run.status = "cancelled";
        run.completedAt = Date.now();
        this.emitUpdate(run);
        return;
      }

      const allCompleted = run.tasks.every((t) => t.status === "completed");
      if (allCompleted) {
        // Apply verified Git worktree outputs cleanly onto the user's primary working tree
        if (run.isolationMode === "git_worktree" && ctx.repoRoot && ctx.baselineRef) {
          const applyRes = await this.finalizeGitWorktreesToWorkspace(run, ctx);
          if (!applyRes.ok) {
            run.status = "failed";
            run.lastError = applyRes.error;
            run.completedAt = Date.now();
            this.emitUpdate(run);
            this.hooks.onRunFinished?.(structuredClone(run));
            return;
          }
        }
        run.status = "completed";
        run.completedAt = Date.now();
        run.finalSummary = this.buildFinalDeliverySummary(run, ctx);
      } else {
        run.status = "failed";
        run.completedAt = Date.now();
        const failedTasks = run.tasks.filter((t) => t.status === "failed");
        run.lastError = failedTasks
          .map((t) => `#${t.orderIndex} ${t.title}：${t.lastError || "验收未通过"}`)
          .join("；");
        run.finalSummary = this.buildFinalDeliverySummary(run, ctx);
      }

      this.emitUpdate(run);
      this.hooks.onRunFinished?.(structuredClone(run));
    } finally {
      if (config.autoCleanupWorktrees && ctx.repoRoot && ctx.worktrees.length > 0 && run.status !== "paused") {
        for (const wt of ctx.worktrees) {
          cleanupHpdWorktree(ctx.repoRoot, wt.path, wt.branch);
        }
      }
    }
  }

  private async ensurePathWorktree(
    run: ExpertRunState,
    planPath: ExpertPlanPath,
    task: ExpertPlanTask,
    ctx: ActiveRunContext,
    taskById: Map<string, ExpertPlanTask>,
    overrideBaseRef?: string,
    suffixTag?: string,
  ): Promise<{ cwd: string; mergeConflictFiles: string[] }> {
    const workspaceCwd = this.hooks.getWorkspaceCwd();
    if (run.isolationMode !== "git_worktree" || !ctx.repoRoot || !ctx.baselineRef) {
      return { cwd: workspaceCwd, mergeConflictFiles: [] };
    }

    const mergeConflictFiles: string[] = [];

    // Reuse existing path worktree unless an explicit recovery overrideBaseRef was supplied
    if (planPath.worktreePath && !overrideBaseRef && existsSync(planPath.worktreePath)) {
      // Merge any newly completed external dependencies into this path's worktree
      const externalRefs = task.deps
        .map((d) => taskById.get(d))
        .filter((dt): dt is ExpertPlanTask => Boolean(dt && dt.pathId !== planPath.id && dt.checkpointRef))
        .map((dt) => dt.checkpointRef!);
      for (const ref of externalRefs) {
        const merged = mergeCheckpointIntoWorktree(planPath.worktreePath, ref);
        if (!merged.ok) mergeConflictFiles.push(...merged.conflictFiles);
      }
      return { cwd: planPath.worktreePath, mergeConflictFiles: [...new Set(mergeConflictFiles)] };
    }

    // Choose immutable baseRef: explicit recovery checkpoint -> single upstream dep checkpoint -> baselineRef
    let baseRef = overrideBaseRef || ctx.baselineRef;
    const externalDepTasks = task.deps
      .map((d) => taskById.get(d))
      .filter((dt): dt is ExpertPlanTask => Boolean(dt && dt.pathId !== planPath.id && dt.checkpointRef));

    if (!overrideBaseRef) {
      const forkTask = planPath.forkFromTaskId ? taskById.get(planPath.forkFromTaskId) : undefined;
      if (forkTask?.checkpointRef) {
        baseRef = forkTask.checkpointRef;
      } else if (externalDepTasks.length >= 1 && externalDepTasks[0].checkpointRef) {
        baseRef = externalDepTasks[0].checkpointRef;
      }
    }

    const slug = `${run.runId}-${planPath.id}${suffixTag ? `-${suffixTag}` : ""}`;
    const created = createHpdWorktree({
      repoRoot: ctx.repoRoot,
      worktreesBaseDir: this.hooks.getWorktreesBaseDir(),
      slug,
      baseRef,
    });
    planPath.worktreePath = created.worktreePath;
    planPath.worktreeBranch = created.branch;
    ctx.worktrees.push({ path: created.worktreePath, branch: created.branch });

    // Merge remaining upstream checkpoints (for Join paths combining >= 2 upstream branches!)
    for (const depTask of externalDepTasks) {
      if (!depTask.checkpointRef || depTask.checkpointRef === baseRef) continue;
      const merged = mergeCheckpointIntoWorktree(created.worktreePath, depTask.checkpointRef);
      if (!merged.ok) mergeConflictFiles.push(...merged.conflictFiles);
    }

    return { cwd: created.worktreePath, mergeConflictFiles: [...new Set(mergeConflictFiles)] };
  }

  private async executeSingleTaskWithVerification(
    run: ExpertRunState,
    planPath: ExpertPlanPath,
    task: ExpertPlanTask,
    ctx: ActiveRunContext,
    taskById: Map<string, ExpertPlanTask>,
    pathTasksMap: Map<string, ExpertPlanTask[]>,
  ): Promise<void> {
    const config = this.hooks.getConfig();
    task.startedAt ??= Date.now();
    task.status = "running";
    planPath.status = planPath.escalated ? "escalated" : "running";
    this.emitUpdate(run);

    let { cwd, mergeConflictFiles } = await this.ensurePathWorktree(run, planPath, task, ctx, taskById);
    const preTaskRef =
      run.isolationMode === "git_worktree" && ctx.repoRoot
        ? (getGitHeadShaSafe(cwd) ?? ctx.baselineRef ?? "HEAD")
        : null;

    const upstreamSummaries = task.deps
      .map((id) => taskById.get(id))
      .filter((t): t is ExpertPlanTask => Boolean(t))
      .map((t) => ({
        task: t,
        summary: ctx.acceptedSummaries.get(t.id) || t.verificationSummary || "已完成",
      }));

    let escalationContext: { previousError: string; previousSummary?: string } | undefined;
    let lastVerdict: VerificationResult | undefined;

    while (!ctx.controller.signal.aborted) {
      const resolvedModel = resolveTierModel(planPath.effectiveTier, config, this.hooks.getActiveSessionModel());
      planPath.resolvedModelLabel = resolvedModel.label;

      const prompt =
        task.rejections === 0 || Boolean(escalationContext)
          ? buildTaskPrompt({
              run,
              path: planPath,
              task,
              upstreamSummaries,
              mergeConflictFiles,
              escalationContext,
            })
          : buildRetryPrompt(
              task,
              lastVerdict ?? { verdict: "REJECT", summary: task.lastError || "请根据上次打回意见修复。" },
              task.rejections,
            );
      mergeConflictFiles = [];
      escalationContext = undefined;

      // Dispatch to path's active subagent (same path reuses context for KV cache continuity!)
      let record: SubagentRecord;
      try {
        const currentAgentId = planPath.escalated ? planPath.recoveryAgentId : planPath.activeAgentId;
        if (!currentAgentId) {
          const workerName = `${planPath.id}${planPath.escalated ? "-expert-recovery" : ""}`;
          record = await this.hooks.spawnWorker({
            role: "worker",
            name: workerName,
            task: prompt,
            cwd,
            sandbox: "workspace-write",
            model: resolvedModel.modelSpec,
            thinking: resolvedModel.thinking,
            signal: ctx.controller.signal,
          });
          if (planPath.escalated) planPath.recoveryAgentId = record.id;
          else planPath.activeAgentId = record.id;
        } else {
          record = await this.hooks.continueWorker({
            agentId: currentAgentId,
            message: prompt,
            signal: ctx.controller.signal,
          });
        }
        task.agentId = record.id;
        ctx.activeAgents.add(record.id);
        this.accumulateUsage(run, record);
      } catch (error) {
        if (ctx.controller.signal.aborted) return;
        const msg = error instanceof Error ? error.message : String(error);
        const escalated = await this.tryHpdSuffixEscalation(run, planPath, task, ctx, taskById, pathTasksMap, msg);
        if (escalated) {
          cwd = escalated.cwd;
          escalationContext = escalated.escalationContext;
          continue;
        }
        task.status = "failed";
        task.lastError = msg;
        task.endedAt = Date.now();
        this.emitUpdate(run);
        return;
      } finally {
        if (task.agentId) ctx.activeAgents.delete(task.agentId);
      }

      if (ctx.controller.signal.aborted) return;

      ctx.lastWorkerSummary.set(task.id, record.lastSummary || "");

      // Check execution failure before verification
      let verdict: VerificationResult;
      if (record.status === "failed" || record.status === "aborted") {
        verdict = {
          verdict: "REJECT",
          summary: record.lastError || `子代理执行异常结束（${record.status}）。`,
        };
      } else {
        // Independent Verification Phase
        task.status = "verifying";
        this.emitUpdate(run);

        const diffText =
          run.isolationMode === "git_worktree" && preTaskRef
            ? getDiffBetweenRefs(cwd, preTaskRef)
            : "";

        const expertModel = resolveTierModel("expert", config, this.hooks.getActiveSessionModel());
        verdict = await verifyExpertTask({
          task,
          cwd,
          verificationMode: config.verificationMode,
          workerSummary: record.lastSummary || "",
          diffText,
          runCommand: this.hooks.runCommand,
          runReviewer: async (reviewPrompt, sig) => {
            const reviewerRecord = await this.hooks.spawnWorker({
              role: "reviewer",
              name: `verify-${task.id}-r${task.rejections + 1}`,
              task: reviewPrompt,
              cwd,
              sandbox: "read-only",
              model: expertModel.modelSpec,
              thinking: expertModel.thinking,
              signal: sig,
            });
            this.accumulateUsage(run, reviewerRecord);
            return reviewerRecord.lastSummary || "";
          },
          signal: ctx.controller.signal,
        });
      }

      if (ctx.controller.signal.aborted) return;

      if (verdict.verdict === "ACCEPT") {
        // Commit immutable Git checkpoint on accepted task when running in worktree mode
        if (run.isolationMode === "git_worktree" && ctx.repoRoot) {
          try {
            task.checkpointRef = commitWorktreeCheckpoint(cwd, `euler-hpd(${run.runId}): accept #${task.orderIndex} ${task.title}`);
          } catch (err) {
            task.status = "failed";
            task.lastError = err instanceof Error ? err.message : String(err);
            task.endedAt = Date.now();
            this.emitUpdate(run);
            return;
          }
        }
        task.status = "completed";
        task.verificationSummary = verdict.summary;
        task.lastError = undefined;
        task.endedAt = Date.now();
        ctx.acceptedSummaries.set(task.id, `${verdict.summary}${record.lastSummary ? ` — ${record.lastSummary.slice(0, 300)}` : ""}`);
        this.emitUpdate(run);
        return;
      }

      // Verdict === REJECT: increment rejection count & decide retry vs HPD suffix escalation vs fail
      lastVerdict = verdict;
      task.rejections += 1;
      const cmdPreview = verdict.commandOutput?.trim()
        ? `\n${verdict.commandOutput.trim().slice(-450)}`
        : "";
      task.lastError = `${verdict.summary}${cmdPreview}`;

      if (task.rejections <= task.maxRejections) {
        task.status = "retrying";
        this.emitUpdate(run);
        continue;
      }

      // Rejection threshold reached! Attempt bounded HPD suffix escalation (Light -> Expert, once per original path)
      const escalated = await this.tryHpdSuffixEscalation(
        run,
        planPath,
        task,
        ctx,
        taskById,
        pathTasksMap,
        task.lastError,
      );
      if (escalated) {
        cwd = escalated.cwd;
        escalationContext = escalated.escalationContext;
        continue;
      }

      // Terminal failure for this task (can still be manually retried by user in DAG card)
      task.status = "failed";
      task.endedAt = Date.now();
      this.emitUpdate(run);
      return;
    }
  }

  /**
   * HPD Bounded Suffix Recovery:
   * Locks all previously accepted prefix tasks & their immutable checkpoints on `planPath`,
   * creates a fresh Expert recovery segment (once per original path) from the last accepted
   * checkpoint commit, resets per-segment rejection count for the failed task, and hands off
   * ONLY the failed task and its unexecuted own-path suffix to the Expert model.
   */
  private async tryHpdSuffixEscalation(
    run: ExpertRunState,
    planPath: ExpertPlanPath,
    failedTask: ExpertPlanTask,
    ctx: ActiveRunContext,
    taskById: Map<string, ExpertPlanTask>,
    pathTasksMap: Map<string, ExpertPlanTask[]>,
    errorSummary: string,
  ): Promise<{ cwd: string; escalationContext: { previousError: string; previousSummary?: string } } | null> {
    const config = this.hooks.getConfig();
    if (!config.autoEscalateSuffix) return null;
    if (planPath.effectiveTier !== "light" || planPath.escalated) return null;

    // Locate last accepted prefix task on this same path to preserve its immutable checkpoint
    const ownSeq = pathTasksMap.get(planPath.id) ?? [];
    const failedIdx = ownSeq.findIndex((t) => t.id === failedTask.id);
    const lastAcceptedPrefix = failedIdx > 0 ? ownSeq[failedIdx - 1] : undefined;
    const recoveryBaseRef = lastAcceptedPrefix?.checkpointRef ?? ctx.baselineRef ?? undefined;

    planPath.effectiveTier = "expert";
    planPath.escalated = true;
    planPath.escalatedAtTaskId = failedTask.id;
    planPath.status = "escalated";
    planPath.recoveryAgentId = undefined;
    planPath.resolvedModelLabel = resolveTierModel("expert", config, this.hooks.getActiveSessionModel()).label;

    // Mark failed task and all remaining unexecuted suffix tasks as escalated
    for (let i = Math.max(0, failedIdx); i < ownSeq.length; i++) {
      ownSeq[i].escalated = true;
    }

    // Reset per-segment rejection count for the newly authorized Expert recovery segment
    failedTask.rejections = 0;
    failedTask.status = "retrying";
    failedTask.lastError = `轻量路径达最大打回上限，已锁死已完成前置步骤并自动升配至专家模型接管：${errorSummary}`;
    this.emitUpdate(run);

    const wt = await this.ensurePathWorktree(
      run,
      planPath,
      failedTask,
      ctx,
      taskById,
      recoveryBaseRef,
      "expert-recovery",
    );
    return {
      cwd: wt.cwd,
      escalationContext: {
        previousError: errorSummary,
        previousSummary: ctx.lastWorkerSummary.get(failedTask.id),
      },
    };
  }

  private async finalizeGitWorktreesToWorkspace(
    run: ExpertRunState,
    ctx: ActiveRunContext,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!ctx.repoRoot || !ctx.baselineRef) return { ok: true };

    // Find terminal (sink) tasks that no other task depends on
    const dependedOn = new Set<string>();
    for (const t of run.tasks) {
      for (const d of t.deps) dependedOn.add(d);
    }
    const sinkTasks = run.tasks.filter((t) => !dependedOn.has(t.id) && t.checkpointRef);
    const refs = [...new Set(sinkTasks.map((t) => t.checkpointRef!))];
    if (refs.length === 0) return { ok: true };

    let finalRef = refs[0];
    if (refs.length > 1) {
      // Combine multiple independent terminal branches cleanly in an integration worktree
      const joinWt = createHpdWorktree({
        repoRoot: ctx.repoRoot,
        worktreesBaseDir: this.hooks.getWorktreesBaseDir(),
        slug: `${run.runId}-final-join`,
        baseRef: refs[0],
      });
      ctx.worktrees.push({ path: joinWt.worktreePath, branch: joinWt.branch });
      for (let i = 1; i < refs.length; i++) {
        const merged = mergeCheckpointIntoWorktree(joinWt.worktreePath, refs[i]);
        if (!merged.ok) {
          // Hand off conflict resolution to Expert model inside final join worktree
          const config = this.hooks.getConfig();
          const expertModel = resolveTierModel("expert", config, this.hooks.getActiveSessionModel());
          const resolver = await this.hooks.spawnWorker({
            role: "worker",
            name: `${run.runId}-join-resolver`,
            task: [
              "以下并行路径在最终汇聚时出现 Git 合并冲突，请解决冲突并确保两侧已验收改动均完整保留：",
              `冲突文件：${merged.conflictFiles.join(", ")}`,
            ].join("\n"),
            cwd: joinWt.worktreePath,
            sandbox: "workspace-write",
            model: expertModel.modelSpec,
            thinking: expertModel.thinking,
            signal: ctx.controller.signal,
          });
          this.accumulateUsage(run, resolver);
          if (resolver.status !== "completed") {
            return { ok: false, error: `最终汇聚冲突自动解决失败：${resolver.lastError || resolver.status}` };
          }
          commitWorktreeCheckpoint(joinWt.worktreePath, `euler-hpd(${run.runId}): resolve final join merge`);
        }
      }
      finalRef = commitWorktreeCheckpoint(joinWt.worktreePath, `euler-hpd(${run.runId}): final integrated checkpoint`);
    }

    const applied = applyVerifiedResultToWorkspace(ctx.repoRoot, ctx.baselineRef, finalRef);
    if (!applied.ok) {
      return { ok: false, error: applied.error };
    }
    return { ok: true };
  }

  private accumulateUsage(run: ExpertRunState, record: SubagentRecord): void {
    const weighted = record.usage.weightedTokens ?? record.usage.totalTokens ?? 0;
    run.totalWeightedTokens += Math.max(0, Math.round(weighted));
    run.totalCostUsd += Math.max(0, record.usage.costUsd ?? 0);
  }

  private buildFinalDeliverySummary(run: ExpertRunState, ctx: ActiveRunContext): string {
    const completed = run.tasks.filter((t) => t.status === "completed").length;
    const escalatedPaths = run.paths.filter((p) => p.escalated);
    const lines = [
      `## Expert Mode 编排汇总：${run.title}`,
      `- 完成进度：${completed}/${run.tasks.length} 个步骤通过独立验收`,
      `- 执行模式：${
        run.isolationMode === "git_worktree"
          ? "Git Worktree 并行隔离"
          : run.isolationMode === "shared_parallel"
            ? "路径分区并行执行"
            : "单路串行执行"
      }`,
      escalatedPaths.length > 0
        ? `- HPD 自动升配恢复：${escalatedPaths.map((p) => `「${p.name}」（Light → Expert）`).join("、")}`
        : "",
      "",
      "### 各步骤结果",
      ...run.tasks.map((t) => {
        const icon = t.status === "completed" ? "✅" : t.status === "failed" ? "❌" : "⏸";
        const note = ctx.acceptedSummaries.get(t.id) || t.lastError || t.status;
        return `- ${icon} #${t.orderIndex} ${t.title}：${note}`;
      }),
    ];
    return lines.filter(Boolean).join("\n");
  }
}

function getGitHeadShaSafe(cwd: string): string | null {
  try {
    return captureBaselineRef(cwd);
  } catch {
    return null;
  }
}
