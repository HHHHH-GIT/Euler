import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, importTs, makeTempDir } from "./helpers.mjs";

const dagValidatorMod = await importTs(join(REPO_ROOT, "src", "main", "hpd", "dag-validator.ts"));
const verifierMod = await importTs(join(REPO_ROOT, "src", "main", "hpd", "verifier.ts"));
const orchestratorMod = await importTs(join(REPO_ROOT, "src", "main", "hpd", "orchestrator.ts"));
const settingsStoreMod = await importTs(join(REPO_ROOT, "src", "main", "settings-store.ts"));

const { validateExpertDag, doOwnedPathsConflict } = dagValidatorMod;
const { parseReviewerVerdict, verifyExpertTask, runVerificationCommand } = verifierMod;
const { ExpertOrchestrator } = orchestratorMod;
const { SettingsStore, DEFAULT_EXPERT_MODE_CONFIG } = settingsStoreMod;

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(dir) {
  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.name", "Euler Test"]);
  runGit(dir, ["config", "user.email", "euler-test@example.com"]);
  writeFileSync(join(dir, "base.txt"), "initial\n", "utf8");
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-m", "initial commit"]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function makeFakeSubagentRecord(overrides = {}) {
  const now = Date.now();
  return {
    id: overrides.id || `agent-${Math.random().toString(36).slice(2, 8)}`,
    name: overrides.name || "worker",
    role: overrides.role || "worker",
    runner: "in-process",
    sandbox: overrides.sandbox || "workspace-write",
    contextMode: "fresh",
    status: overrides.status || "completed",
    residency: "hot",
    cwd: overrides.cwd || process.cwd(),
    originCwd: overrides.cwd || process.cwd(),
    artifactPath: "",
    artifactAvailable: false,
    modelLabel: overrides.modelLabel || "mock/model",
    task: overrides.task || "",
    turns: 1,
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
      weightedTokens: overrides.weightedTokens ?? 300,
      costUsd: 0.001,
    },
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    lastSummary: overrides.lastSummary ?? "done",
    lastError: overrides.lastError,
    supervisorNotes: [],
  };
}

function makeExpertConfig(overrides = {}) {
  return {
    ...DEFAULT_EXPERT_MODE_CONFIG,
    enabled: true,
    lightRoute: { provider: "mock", modelId: "light-mini", thinkingLevel: "low" },
    expertRoute: { provider: "mock", modelId: "expert-pro", thinkingLevel: "high" },
    ...overrides,
  };
}

test("DAG validator accepts valid Fork-Join diamond DAG and detects parallelism", () => {
  const res = validateExpertDag(
    {
      paths: [
        { id: "p-prep", name: "准备", tier: "light" },
        { id: "p-fe", name: "前端", tier: "light" },
        { id: "p-be", name: "后端", tier: "expert" },
        { id: "p-join", name: "联调验收", tier: "expert" },
      ],
      tasks: [
        { id: "t1", title: "抽取公共契约", description: "定义接口", pathId: "p-prep", deps: [], ownedPaths: ["src/shared/"] },
        { id: "t2", title: "实现前端界面", description: "UI 组件", pathId: "p-fe", deps: ["t1"], ownedPaths: ["src/renderer/"] },
        { id: "t3", title: "实现后端接口", description: "IPC 路由", pathId: "p-be", deps: ["t1"], ownedPaths: ["src/main/"] },
        { id: "t4", title: "端到端联调", description: "验证闭环", pathId: "p-join", deps: ["t2", "t3"], ownedPaths: ["tests/"] },
      ],
    },
    2,
  );

  assert.equal(res.ok, true);
  assert.equal(res.hasParallelism, true);
  assert.equal(res.warnings.length, 0);
  assert.equal(res.tasks.length, 4);
  assert.deepEqual(
    res.tasks.map((t) => t.orderIndex),
    [1, 2, 3, 4],
  );
  const fePath = res.paths.find((p) => p.id === "p-fe");
  const joinPath = res.paths.find((p) => p.id === "p-join");
  assert.equal(fePath?.forkFromTaskId, "t1");
  assert.equal(joinPath?.isJoin, true);
});

test("DAG validator rejects both direct dependency cycles and intra-path E_seq causal cycles", () => {
  // 1) Direct cycle
  const direct = validateExpertDag({
    paths: [{ id: "p1", name: "路径", tier: "light" }],
    tasks: [
      { id: "a", title: "A", description: "A", pathId: "p1", deps: ["b"] },
      { id: "b", title: "B", description: "B", pathId: "p1", deps: ["a"] },
    ],
  });
  assert.equal(direct.ok, false);
  assert.match(direct.errors.join("\n"), /环路|循环|死锁/);

  // 2) Cross-path deadlock cycle induced by intra-path sequential ordering E_seq:
  // Path A: [a1 -> a2], Path B: [b1 -> b2], with a1 depending on b2 and b1 depending on a2.
  // E_deps alone is acyclic (b2->a1, a2->b1), but G+ = E_deps U E_seq has cycle a1->a2->b1->b2->a1.
  const crossDeadlock = validateExpertDag({
    paths: [
      { id: "pa", name: "路径 A", tier: "light" },
      { id: "pb", name: "路径 B", tier: "light" },
    ],
    tasks: [
      { id: "a1", title: "A1", description: "A1", pathId: "pa", deps: ["b2"] },
      { id: "a2", title: "A2", description: "A2", pathId: "pa", deps: [] },
      { id: "b1", title: "B1", description: "B1", pathId: "pb", deps: ["a2"] },
      { id: "b2", title: "B2", description: "B2", pathId: "pb", deps: [] },
    ],
  });
  assert.equal(crossDeadlock.ok, false);
  assert.match(crossDeadlock.errors.join("\n"), /环路|死锁|循环/);
});

test("DAG validator warns on overlapping ownedPaths across concurrent paths", () => {
  const res = validateExpertDag({
    paths: [
      { id: "p1", name: "路径1", tier: "light" },
      { id: "p2", name: "路径2", tier: "light" },
    ],
    tasks: [
      { id: "t1", title: "改共享模块1", description: "1", pathId: "p1", deps: [], ownedPaths: ["src/shared/ipc.ts"] },
      { id: "t2", title: "改共享模块2", description: "2", pathId: "p2", deps: [], ownedPaths: ["src/shared"] },
    ],
  });
  assert.equal(res.ok, true);
  assert.ok(res.warnings.length >= 1, "expected overlap warning");
});

test("Verifier parses JSON/fenced verdicts and gates review on command pass", async () => {
  const passParsed = parseReviewerVerdict('```json\n{"verdict":"PASS","summary":"所有检查通过"}\n```');
  assert.equal(passParsed.verdict, "ACCEPT");
  assert.equal(passParsed.summary, "所有检查通过");

  const rejectParsed = parseReviewerVerdict('{"verdict":"REJECT","summary":"类型错误","fixHints":["补全返回值类型"]}');
  assert.equal(rejectParsed.verdict, "REJECT");
  assert.deepEqual(rejectParsed.fixHints, ["补全返回值类型"]);

  // command_and_review should NOT spawn reviewer if command fails
  let reviewerCalled = false;
  const failRes = await verifyExpertTask({
    verificationMode: "command_and_review",
    cwd: process.cwd(),
    task: {
      id: "t1",
      orderIndex: 1,
      title: "类型检查",
      description: "检查",
      pathId: "p1",
      deps: [],
      ownedPaths: [],
      acceptanceCommand: "fake-cmd",
      status: "verifying",
      rejections: 0,
      maxRejections: 2,
      escalated: false,
    },
    workerSummary: "done",
    diffText: "",
    runCommand: async () => ({ exitCode: 1, output: "TS2322 error", timedOut: false }),
    runReviewer: async () => {
      reviewerCalled = true;
      return '{"verdict":"ACCEPT","summary":"ok"}';
    },
  });
  assert.equal(failRes.verdict, "REJECT");
  assert.equal(reviewerCalled, false);
});

test("SettingsStore persists and clamps expertMode configuration cleanly", () => {
  const tmp = makeTempDir("expert-settings");
  try {
    const agentDir = join(tmp.dir, "agent");
    const userDataDir = join(tmp.dir, "userData");
    const cacheDir = join(tmp.dir, "cache");
    const wsDir = join(tmp.dir, "workspace");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const store1 = new SettingsStore(agentDir, userDataDir, cacheDir, wsDir);
    assert.equal(store1.expertMode.defaultEnabled, false);
    assert.equal(store1.expertMode.maxRejections, 2);
    assert.equal(store1.expertMode.maxConcurrentPaths, 3);

    store1.updateExpertModeConfig({defaultEnabled:true});
    const updated = store1.updateExpertModeConfig({
      lightRoute: { provider: "openai", modelId: "gpt-4.1-mini", thinkingLevel: "low" },
      expertRoute: { provider: "anthropic", modelId: "claude-opus-4", thinkingLevel: "high" },
      maxRejections: 99, // clamped to 5
      maxConcurrentPaths: 0, // clamped to 1
      verificationMode: "command_only",
      reducedMotion: true,
    });
    assert.equal(updated.maxRejections, 5);
    assert.equal(updated.maxConcurrentPaths, 1);

    // Reload fresh store from disk
    const store2 = new SettingsStore(agentDir, userDataDir, cacheDir, wsDir);
    assert.equal(store2.expertMode.defaultEnabled, true);
    assert.equal(store2.expertMode.lightRoute?.modelId, "gpt-4.1-mini");
    assert.equal(store2.expertMode.expertRoute?.modelId, "claude-opus-4");
    assert.equal(store2.expertMode.maxRejections, 5);
    assert.equal(store2.expertMode.maxConcurrentPaths, 1);
    assert.equal(store2.expertMode.verificationMode, "command_only");
    assert.equal(store2.expertMode.reducedMotion, true);
    assert.equal(store2.snapshot(wsDir).expertMode.defaultEnabled, true);
  } finally {
    tmp.cleanup();
  }
});

test("ExpertOrchestrator enforces per-path context reuse, HPD bounded suffix escalation, and manual retry", async () => {
  const tmp = makeTempDir("expert-hpd-escalation");
  try {
    const userDataDir = join(tmp.dir, "userData");
    const wsDir = join(tmp.dir, "non-git-workspace");
    const worktreesDir = join(tmp.dir, "worktrees");
    mkdirSync(wsDir, { recursive: true });

    const spawnedCalls = [];
    const continuedCalls = [];
    const taskRunsById = new Map();
    let finishedRun = null;

    const config = makeExpertConfig({
      maxRejections: 1,
      autoEscalateSuffix: true,
      verificationMode: "command_only",
      gitWorktreeIsolation: false,
    });

    const orchestrator = new ExpertOrchestrator(userDataDir, {
      getWorkspaceCwd: () => wsDir,
      getWorktreesBaseDir: () => worktreesDir,
      getConfig: () => config,
      readReview: (record) => record.lastSummary, // Untruncated mock output only.
      getActiveSessionModel: () => ({ provider: "mock", id: "session-default" }),
      spawnWorker: async (opts) => {
        spawnedCalls.push(opts);
        const id = `agent-${spawnedCalls.length}`;
        const m = opts.task.match(/步骤 #(\d+)/);
        const ord = m ? Number(m[1]) : 0;
        taskRunsById.set(ord, (taskRunsById.get(ord) || 0) + 1);
        return makeFakeSubagentRecord({ id, name: opts.name, modelLabel: opts.model || "default", cwd: opts.cwd });
      },
      continueWorker: async (opts) => {
        continuedCalls.push(opts);
        const m = opts.message.match(/步骤 #(\d+)/);
        const ord = m ? Number(m[1]) : 0;
        if (ord) taskRunsById.set(ord, (taskRunsById.get(ord) || 0) + 1);
        return makeFakeSubagentRecord({ id: opts.agentId, lastSummary: "continued ok" });
      },
      stopWorker: async () => {},
      runCommand: async (cmd) => {
        // t1 passes immediately. t2 fails while running on Light (first 2 checks: initial + 1 retry),
        // then passes once escalated to Expert!
        if (cmd === "check-t1") {
          return { ok: true, exitCode: 0, output: "t1 ok" };
        }
        if (cmd === "check-t2") {
          const expertSpawned = spawnedCalls.some((c) => c.model === "mock/expert-pro");
          return expertSpawned
            ? { ok: true, exitCode: 0, output: "t2 passed under expert" }
            : { ok: false, exitCode: 1, output: "light model failed edge case" };
        }
        return { ok: true, exitCode: 0, output: "ok" };
      },
      onRunUpdated: () => {},
      onRunFinished: (run) => {
        finishedRun = run;
      },
    });

    const created = orchestrator.createPendingPlan({
      sessionId: "sess-esc",
      title: "后缀升配测试",
      summary: "验证 t1 冻结、t2 轻量打回达上限后由专家接管",
      markdown: "# 方案\n- t1 -> t2",
      executionMode: "full",
      dag: {
        paths: [{ id: "p-main", name: "主路径", tier: "light" }],
        tasks: [
          { id: "t1", title: "步骤一", description: "基础", pathId: "p-main", deps: [], acceptanceCommand: "check-t1" },
          { id: "t2", title: "步骤二", description: "核心", pathId: "p-main", deps: ["t1"], acceptanceCommand: "check-t2" },
        ],
      },
    });
    assert.equal(created.ok, true);
    assert.equal(created.run.isolationMode, "serial_fallback");

    const execRes = await orchestrator.executeRun(created.run.runId);
    assert.equal(execRes.ok, true);

    // Wait briefly for async loop to finish
    for (let i = 0; i < 60 && !finishedRun; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(finishedRun, "run should finish");
    assert.equal(finishedRun.status, "completed");

    // Verify per-path context reuse: t1 spawned Light worker, t2 initially reused same Light worker via continueWorker!
    assert.equal(spawnedCalls[0].model, "mock/light-mini");
    assert.ok(continuedCalls.length >= 2, "expected t2 + retry to reuse same path worker context");

    // Verify HPD bounded suffix escalation:
    // t1 was NEVER re-run after passing (ran exactly once), while t2 escalated to mock/expert-pro!
    assert.equal(taskRunsById.get(1), 1, "accepted prefix task t1 must remain frozen and never re-run");
    const expertSpawns = spawnedCalls.filter((c) => c.model === "mock/expert-pro");
    assert.equal(expertSpawns.length, 1, "exactly one bounded escalation spawn to expert model");
    assert.equal(finishedRun.paths[0].escalated, true);
    assert.equal(finishedRun.paths[0].effectiveTier, "expert");
    assert.equal(finishedRun.paths[0].escalatedAtTaskId, "t2");
  } finally {
    tmp.cleanup();
  }
});

test("ExpertOrchestrator runs real Git Worktree Fork-Join parallel DAG and applies clean patch without modifying user Git HEAD", async () => {
  const tmp = makeTempDir("expert-git-worktree");
  try {
    const userDataDir = join(tmp.dir, "userData");
    const repoDir = join(tmp.dir, "repo");
    const worktreesDir = join(tmp.dir, "worktrees");
    mkdirSync(repoDir, { recursive: true });
    const initialHead = initTempGitRepo(repoDir);

    let finishedRun = null;
    const seenCwds = new Map();
    let maxInFlight = 0;
    const agents=new Map();
    let inFlight = 0;

    const config = makeExpertConfig({
      maxConcurrentPaths: 3,
      gitWorktreeIsolation: true,
      autoCleanupWorktrees: true,
      verificationMode: "command_only",
    });

    const orchestrator = new ExpertOrchestrator(userDataDir, {
      getWorkspaceCwd: () => repoDir,
      getWorktreesBaseDir: () => worktreesDir,
      getConfig: () => config,
      readReview: (record) => record.lastSummary, // Untruncated mock output only.
      getActiveSessionModel: () => ({ provider: "mock", id: "session-default" }),
      spawnWorker: async function runWorker(opts) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 40));
          if (opts.task.includes("步骤 #1")) {
            seenCwds.set("t1", opts.cwd);
            writeFileSync(join(opts.cwd, "base.txt"), "initial\nprep-done\n", "utf8");
          } else if (opts.task.includes("步骤 #2")) {
            seenCwds.set("t2", opts.cwd);
            // Must inherit t1's checkpoint!
            const base = readFileSync(join(opts.cwd, "base.txt"), "utf8");
            assert.match(base, /prep-done/);
            writeFileSync(join(opts.cwd, "left.txt"), "from-left-branch\n", "utf8");
          } else if (opts.task.includes("步骤 #3")) {
            seenCwds.set("t3", opts.cwd);
            const base = readFileSync(join(opts.cwd, "base.txt"), "utf8");
            assert.match(base, /prep-done/);
            writeFileSync(join(opts.cwd, "right.txt"), "from-right-branch\n", "utf8");
          } else if (opts.task.includes("步骤 #4")) {
            seenCwds.set("t4", opts.cwd);
            // Join worktree MUST already have both left.txt and right.txt merged!
            assert.equal(existsSync(join(opts.cwd, "left.txt")), true);
            assert.equal(existsSync(join(opts.cwd, "right.txt")), true);
            writeFileSync(join(opts.cwd, "merged.txt"), "left+right verified\n", "utf8");
          }
          const rec=makeFakeSubagentRecord({name:opts.name,cwd:opts.cwd,...(opts.agentId?{id:opts.agentId}:{})});
          agents.set(rec.id,opts);
          return rec;
        } finally {
          inFlight -= 1;
        }
      },
      continueWorker: async opts=>orchestrator.hooks.spawnWorker({...agents.get(opts.agentId),agentId:opts.agentId,task:opts.message}),
      stopWorker: async () => {},
      runCommand: async () => ({ ok: true, exitCode: 0, output: "ok" }),
      onRunUpdated: () => {},
      onRunFinished: (run) => {
        finishedRun = run;
      },
    });

    const created = orchestrator.createPendingPlan({
      sessionId: "sess-git",
      title: "Git Worktree 并行合流测试",
      summary: "Fork-Join 四节点并行隔离并洁净回写",
      markdown: "# Git 并行方案\n- t1 -> [t2, t3] -> t4",
      executionMode: "full",
      dag: {
        paths: [
          { id: "prep", name: "准备", tier: "light" },
          { id: "left", name: "左路", tier: "light" },
          { id: "right", name: "右路", tier: "light" },
          { id: "join", name: "合流", tier: "light" },
        ],
        tasks: [
          { id: "t1", title: "准备基础", description: "更新 base.txt", pathId: "prep", deps: [], ownedPaths: ["base.txt"], acceptanceCommand: "node -e 0" },
          { id: "t2", title: "生成左路产物", description: "创建 left.txt", pathId: "left", deps: ["t1"], ownedPaths: ["left.txt"], acceptanceCommand: "node -e 0" },
          { id: "t3", title: "生成右路产物", description: "创建 right.txt", pathId: "right", deps: ["t1"], ownedPaths: ["right.txt"], acceptanceCommand: "node -e 0" },
          { id: "t4", title: "合流验收", description: "创建 merged.txt", pathId: "join", deps: ["t2", "t3"], ownedPaths: ["merged.txt"], acceptanceCommand: "node -e 0" },
        ],
      },
    });

    assert.equal(created.ok, true);
    assert.equal(created.run.isolationMode, "git_worktree");

    const execRes = await orchestrator.executeRun(created.run.runId);
    assert.equal(execRes.ok, true);

    for (let i = 0; i < 120 && !finishedRun; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(finishedRun, "Git worktree run should finish");
    assert.equal(finishedRun.status, "completed", `unexpected error: ${finishedRun.lastError}`);

    assert.equal(agents.size,2);
    assert.equal(seenCwds.get("t1"),seenCwds.get("t4"));
    // Parallel paths actually executed concurrently in separate worktrees!
    assert.ok(maxInFlight >= 2, `expected parallel concurrency >= 2, got ${maxInFlight}`);
    assert.notEqual(seenCwds.get("t2"), seenCwds.get("t3"));
    assert.notEqual(seenCwds.get("t2"), repoDir);

    // Verified results cleanly applied to user working tree!
    assert.match(readFileSync(join(repoDir, "base.txt"), "utf8"), /prep-done/);
    assert.equal(readFileSync(join(repoDir, "left.txt"), "utf8").trim(), "from-left-branch");
    assert.equal(readFileSync(join(repoDir, "right.txt"), "utf8").trim(), "from-right-branch");
    assert.equal(readFileSync(join(repoDir, "merged.txt"), "utf8").trim(), "left+right verified");

    // User's Git HEAD commit was NEVER modified (no synthetic commits left in repo history)!
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), initialHead);

    // Temporary HPD worktrees were auto-cleaned!
    assert.equal(existsSync(seenCwds.get("t2")), false, "t2 worktree should be cleaned up");
    assert.equal(existsSync(seenCwds.get("t3")), false, "t3 worktree should be cleaned up");
  } finally {
    tmp.cleanup();
  }
});

test("runVerificationCommand executes POSIX && chains cleanly on Windows (never fails on PS 5.1 parser)", async () => {
  const tmp = makeTempDir("verify-shell");
  try {
    const okRes = await runVerificationCommand(
      'echo first-step && echo second-step && node -e "console.log(40+2)"',
      tmp.dir,
    );
    assert.equal(okRes.exitCode, 0, `expected exit 0, got ${okRes.exitCode}: ${okRes.output}`);
    assert.match(okRes.output, /first-step/);
    assert.match(okRes.output, /second-step/);
    assert.match(okRes.output, /42/);

    const failRes = await runVerificationCommand(
      'echo before-fail && node -e "console.error(\'boom-detail\'); process.exit(2)" && echo never-reached',
      tmp.dir,
    );
    assert.equal(failRes.exitCode, 2, `expected exit 2, got ${failRes.exitCode}: ${failRes.output}`);
    assert.match(failRes.output, /boom-detail/);
    assert.doesNotMatch(failRes.output, /never-reached/);
  } finally {
    tmp.cleanup();
  }
});

test("ExpertOrchestrator runs non-Git and 0-commit Git repos in shared_parallel mode, respects ownedPaths conflict guard, and preserves commandOutput on retry", async () => {
  const tmp = makeTempDir("expert-shared-parallel");
  try {
    const userDataDir = join(tmp.dir, "userData");
    const nonGitDir = join(tmp.dir, "plain-folder");
    const emptyGitDir = join(tmp.dir, "empty-git-repo");
    const worktreesDir = join(tmp.dir, "worktrees");
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(emptyGitDir, { recursive: true });
    runGit(emptyGitDir, ["init"]); // 0 commits!

    assert.equal(doOwnedPathsConflict(["server/"], ["web/"]), false);
    assert.equal(doOwnedPathsConflict(["src/shared/ipc.ts"], ["src/shared"]), true);
    assert.equal(doOwnedPathsConflict([], ["web/"]), true);

    // 1) Verify empty 0-commit Git repo ALSO unlocks shared_parallel (not forced serial)
    const emptyOrch = new ExpertOrchestrator(join(userDataDir, "empty"), {
      getWorkspaceCwd: () => emptyGitDir,
      getWorktreesBaseDir: () => worktreesDir,
      getConfig: () => makeExpertConfig({ gitWorktreeIsolation: true }),
      readReview: (record) => record.lastSummary, // Untruncated mock output only.
      getActiveSessionModel: () => ({ provider: "mock", id: "session-default" }),
      spawnWorker: async (opts) => makeFakeSubagentRecord({ name: opts.name, cwd: opts.cwd }),
      continueWorker: async (opts) => makeFakeSubagentRecord({ id: opts.agentId }),
      stopWorker: async () => {},
      onRunUpdated: () => {},
    });
    const emptyPlan = emptyOrch.createPendingPlan({
      sessionId: "sess-empty-git",
      title: "空仓库并行计划",
      summary: "验证 0 提交仓库可路径分区并行",
      markdown: "# 空仓库",
      executionMode: "full",
      dag: {
        paths: [
          { id: "p-be", name: "后端", tier: "light" },
          { id: "p-fe", name: "前端", tier: "light" },
        ],
        tasks: [
          { id: "t-be", title: "后端", description: "后端", pathId: "p-be", deps: [], ownedPaths: ["server/"] },
          { id: "t-fe", title: "前端", description: "前端", pathId: "p-fe", deps: [], ownedPaths: ["web/"], acceptanceCommand: "node -e 0" },
        ],
      },
    });
    assert.equal(emptyPlan.ok, true);
    assert.equal(emptyPlan.run.isolationMode, "shared_parallel");

    // 2) Non-Git workspace: disjoint server/ and web/ MUST run concurrently, while overlapping web-conflict MUST wait,
    //    AND retry prompt MUST carry actual failing commandOutput!
    let activeIds = new Set();
    let maxDisjointParallel = 0;
    let conflictRanTogether = false;
    let sawScopeGuard = false;
    let retryPromptSeen = "";
    let apiVerifyAttempts = 0;
    let finishedRun = null;

    const orch = new ExpertOrchestrator(userDataDir, {
      getWorkspaceCwd: () => nonGitDir,
      getWorktreesBaseDir: () => worktreesDir,
      getConfig: () =>
        makeExpertConfig({
          maxConcurrentPaths: 3,
          maxRejections: 1,
          gitWorktreeIsolation: true,
          verificationMode: "command_only",
        }),
      readReview: (record) => record.lastSummary, // Untruncated mock output only.
      getActiveSessionModel: () => ({ provider: "mock", id: "session-default" }),
      spawnWorker: async (opts) => {
        if (opts.task.includes("共享工作区路径分区并行约束")) sawScopeGuard = true;
        const idMatch = opts.task.match(/步骤 #(\d+)/);
        const tag = idMatch ? idMatch[1] : opts.name;
        activeIds.add(tag);
        if (activeIds.has("1") && activeIds.has("2")) maxDisjointParallel = Math.max(maxDisjointParallel, 2);
        if (activeIds.has("2") && activeIds.has("3")) conflictRanTogether = true;
        try {
          await new Promise((r) => setTimeout(r, 60));
          return makeFakeSubagentRecord({ id: `w-${tag}-${Math.random().toString(36).slice(2, 5)}`, name: opts.name, cwd: opts.cwd });
        } finally {
          activeIds.delete(tag);
        }
      },
      continueWorker: async (opts) => {
        retryPromptSeen = opts.message;
        return makeFakeSubagentRecord({ id: opts.agentId, lastSummary: "fixed after seeing stderr" });
      },
      stopWorker: async () => {},
      runCommand: async (cmd) => {
        if (cmd === "check-api") {
          apiVerifyAttempts += 1;
          if (apiVerifyAttempts === 1) {
            return { exitCode: 1, output: "EXACT_STDERR_LINE: missing export createServer", timedOut: false };
          }
          return { exitCode: 0, output: "api ok", timedOut: false };
        }
        return { exitCode: 0, output: "ok", timedOut: false };
      },
      onRunUpdated: () => {},
      onRunFinished: (run) => {
        finishedRun = run;
      },
    });

    const plan = orch.createPendingPlan({
      sessionId: "sess-non-git",
      title: "非 Git 路径分区并行与冲突保护",
      summary: "server/ 与 web/ 并发，冲突 web/app.tsx 自动错峰",
      markdown: "# 非 Git 并行",
      executionMode: "full",
      dag: {
        paths: [
          { id: "p-be", name: "后端", tier: "expert" },
          { id: "p-fe1", name: "前端主模块", tier: "light" },
          { id: "p-fe2", name: "前端冲突模块", tier: "light" },
        ],
        tasks: [
          { id: "t1", title: "后端 API", description: "实现 server", pathId: "p-be", deps: [], ownedPaths: ["server/"], acceptanceCommand: "check-api" },
          { id: "t2", title: "前端组件", description: "实现 web", pathId: "p-fe1", deps: [], ownedPaths: ["web/"], acceptanceCommand: "node -e 0" },
          { id: "t3", title: "前端入口", description: "修改 web/app.tsx", pathId: "p-fe2", deps: [], ownedPaths: ["web/app.tsx"], acceptanceCommand: "node -e 0" },
        ],
      },
    });

    assert.equal(plan.ok, true);
    assert.equal(plan.run.isolationMode, "shared_parallel");
    await orch.executeRun(plan.run.runId);
    for (let i = 0; i < 100 && !finishedRun; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.ok(finishedRun, "shared_parallel run should finish");
    assert.equal(finishedRun.status, "completed");
    assert.equal(maxDisjointParallel, 2, "disjoint server/ and web/ paths must run concurrently in non-Git dir!");
    assert.equal(conflictRanTogether, false, "overlapping web/ and web/app.tsx must be automatically serialized!");
    assert.equal(sawScopeGuard, true, "subagent prompt must include shared_parallel write-scope discipline");
    assert.match(retryPromptSeen, /EXACT_STDERR_LINE/, "retry prompt must preserve actual failing command output");
  } finally {
    tmp.cleanup();
  }
});
