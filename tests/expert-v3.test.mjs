import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { importTs, makeTempDir, REPO_ROOT, SUBAGENTS_ROOT } from "./helpers.mjs";
const load = (f) => importTs(join(REPO_ROOT, "src/main", f + ".ts"));
const { ExpertOrchestrator } = await load("hpd/orchestrator");
const { DEFAULT_EXPERT_MODE_CONFIG } = await load("settings-store");
const { validateExpertDag } = await load("hpd/dag-validator");
const { scoreReview } = await load("hpd/verifier");
const { SubagentBridge } = await load("subagent-bridge");
const { createDesktopPermissionsExtension } = await load("permissions");
const { HybridSubagentManager } = await importTs(join(SUBAGENTS_ROOT, "extensions/hybrid-subagents/manager.ts"));
const check = (id, stage = "node", source = "review") => ({
  id,
  stage,
  evidenceSource: source,
  description: `verify ${id}`,
  required: true,
  evidence: `record ${id}`,
});
const node = (id, options = {}) => ({
  id,
  title: id,
  pathId: id,
  deps: [],
  ownedPaths: [`${id}.txt`],
  acceptanceItems: [check(id)],
  ...options,
});
const makeReview = (ids, confidence = 96, issues = []) =>
  JSON.stringify({
    confidence,
    summary: "done",
    checks: ids.map((id) => ({ id, status: "passed", evidence: "checked" })),
    issues,
  });
const route = (thinkingLevel, provider = "p") => ({ provider, modelId: "m", thinkingLevel });

test("browser controls are coordinated in planning and at the join, without extra commands or local gates", async (t) => {
  const { createExpertPlanExtension } = await load("hpd/expert-plan-extension");
  let context;
  createExpertPlanExtension({
    isExpertModeEnabled: () => true,
    isDeliveryTurn: () => false,
    getConfig: () => DEFAULT_EXPERT_MODE_CONFIG,
  }).factory({
    on(event, fn) { if (event === "context") context = fn; },
    registerTool() {},
  });
  const plan = context({ messages: [{ role: "user", content: "UI 与浏览器测试" }] });
  assert.match(plan.messages[0].content, /角色与可访问名称/);
  const f = setup(t, {
    config: { verificationMode: "review_only" },
    tasks: [node("ui"), node("qa"), node("join", { deps: ["ui", "qa"] })],
    dag: { finalItems: [{ ...check("@final", "final"), description: "核对浏览器证据" }] },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.deepEqual(f.commands, []);
  const joinPrompt = f.calls.find((c) => c.name === "join").task;
  assert.match(joinPrompt, /可访问名称和精确定位/);
  assert.doesNotMatch(joinPrompt, /批准命令真实联调/);
  assert.doesNotMatch(f.calls.find((c) => c.name === "ui").task, /精确定位/);
  assert.match(f.calls.find((c) => c.name === "verify-ui").task, /逐字摘录一段连续原文/);
});
function scratch(t) {
  const tmp = makeTempDir("hpd3");
  t.after(tmp.cleanup);
  return tmp.dir;
}
function setup(t, opts = {}) {
  const dir = scratch(t),
    cwd = join(dir, "workspace");
  mkdirSync(cwd);
  const tasks = opts.tasks ?? [node("a")];
  const config = {
    ...DEFAULT_EXPERT_MODE_CONFIG,
    autoEscalateSuffix: false,
    expertRoute: route("medium"),
    lightRoute: route("low"),
    ...opts.config,
  };
  // These legacy scenarios assert isolated roles by their original names. V5 grouping tests pass explicit paths.
  const calls = [],
    commands = [],
    agents = new Map();
  let orch,
    finished = Promise.withResolvers();
  const run = async (input) => {
    const id = input.agentId ?? randomUUID();
    const origin = agents.get(id) ?? input;
    agents.set(id, origin);
    input.onStarted?.(id);
    const call = { ...origin, ...input, id, task: input.message ?? input.task };
    calls.push(call);
    const result = await opts.agent?.(call, orch, calls);
    const fallback = origin.role === "reviewer" ? makeReview([origin.name.replace("verify-", "")]) : "developed";
    return { id, status: "completed", usage: { weightedTokens: 30, costUsd: 0.1 }, lastSummary: fallback, ...result };
  };
  const hooks = {
    getConfig: () => config,
    getWorkspaceCwd: () => cwd,
    getWorktreesBaseDir: () => join(dir, "trees"),
    readReview: (record) => record.lastSummary, // Untruncated mock output only.
    getActiveSessionModel: () => ({ provider: "p", id: "m", thinkingLevel: "medium" }),
    spawnWorker: run,
    continueWorker: run,
    stopWorker: async () => {},
    onRunUpdated: () => {},
    onRunFinished: (r) => finished.resolve(r),
    runCommand: async (cmd) => {
      commands.push(cmd);
      return { exitCode: 0, output: "454 assertions", timedOut: false, ...(await opts.command?.(cmd)) };
    },
    ...opts.hooks,
  };
  orch = new ExpertOrchestrator(dir, hooks);
  const made = orch.createPendingPlan({
    sessionId: "s",
    title: "demo",
    summary: "demo",
    markdown: "# demo",
    executionMode: "full",
    dag: { tasks, paths: tasks.map((t) => ({ id: t.pathId, name: t.pathId, tier: "light", separate:true })), ...opts.dag },
  });
  assert.ok(made.ok, JSON.stringify(made.errors));
  const runId = made.run.runId;
  if (opts.persistedV3) {
    // Exercise the V3 wire format loaded from disk, including its
    // old supervisor, shared repair limit and post-acceptance document retry.
    const { autonomy, strategy, ...v3 } = made.run;
    writeFileSync(join(dir, "expert-runs", "s.json"), JSON.stringify([v3]));
    orch.loadSession("s");
  }
  return {
    cwd,
    dir,
    runId,
    calls,
    commands,
    get orch() {
      return orch;
    },
    reload() {
      orch = new ExpertOrchestrator(dir, hooks);
      return orch.loadSession("s")[0];
    },
    async start() {
      assert.ok((await orch.executeRun(runId)).ok);
      return finished.promise;
    },
    async resume(task, changes = {}) {
      finished = Promise.withResolvers();
      const req = {
        sessionId: "s",
        runId,
        taskId: task.id,
        pauseId: task.pause.id,
        action: task.pause.action,
        ...changes,
      };
      const answer = await orch.resumeExpertRun(req);
      assert.ok(answer.ok, answer.error);
      assert.equal((await orch.resumeExpertRun(req)).ok, false);
      return finished.promise;
    },
    next() {
      finished = Promise.withResolvers();
      return finished.promise;
    },
  };
}

test("evidence cycle includes item and both task IDs before approval", () => {
  const tasks = [
    node("page", { acceptanceItems: [{ ...check("click"), evidenceTaskId: "join" }] }),
    node("join", { deps: ["page"] }),
  ];
  const dag = { tasks, paths: tasks.map((t) => ({ id: t.id, name: t.id })) };
  const res = validateExpertDag(dag, 2);
  assert.equal(res.ok, false);
  assert.match(res.errors.join(" "), /page\/click.*join/);
});
test("96 directory: downstream integration owns browser reachability, not local review", async (t) => {
  const tasks = [
    node("page", { acceptanceItems: [check("page"), { ...check("click", "integration"), evidenceTaskId: "join" }] }),
    node("join", { deps: ["page"] }),
  ];
  const f = setup(t, {
    tasks,
    dag: { finalItems: [check("delivery", "final")] },
    agent: ({ name, task }) => {
      if (name === "verify-page") assert.doesNotMatch(task, /click/);
      if (name === "verify-join") {
        assert.match(task, /page\/click/);
        return { lastSummary: makeReview(["join", "page/click"]) };
      }
      if (name === "verify-@final") return { lastSummary: makeReview(["delivery"]) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.deepEqual(r.pendingChecks, []);
});
for (const cmd of ["typecheck", undefined])
  test(`96 single-node ${cmd} does not demand final output early; 98 exit record`, async (t) => {
    const f = setup(t, {
      tasks: [node("a", { acceptanceCommand: cmd })],
      dag: { finalCommand: "verify-all", finalItems: [check("all", "final", "both")] },
      agent: ({ name, task }) => {
        if (name === "verify-a") assert.doesNotMatch(task, /verify-all/);
        if (name === "verify-@final") {
          assert.match(task, /"exitCode":0/);
          assert.match(task, /"stage":"final"/);
          return { lastSummary: makeReview(["all"], 98) };
        }
      },
    });
    const r = await f.start();
    assert.equal(r.status, "completed");
    assert.deepEqual(f.commands, [cmd, "verify-all"].filter(Boolean));
    assert.equal(r.finalTask.confidence, 98);
    const record = r.finalTask.commandRecords[0];
    assert.equal(readFileSync(record.outputRef, "utf8"), "454 assertions");
    assert.equal(record.exitCode, 0);
  });
test("identical single command and complete coverage run once", async (t) => {
  const f = setup(t, {
    tasks: [node("a", { acceptanceCommand: "check", acceptanceItems: [check("a", "node", "both")] })],
    dag: { finalCommand: "check", finalItems: [check("a", "final", "both")] },
  });
  const r = await f.start();
  assert.equal(r.status, "completed");
  assert.equal(f.commands.length, 1);
  assert.equal(f.calls.length, 2);
});
for (const code of ["401 Unauthorized", "402 insufficient balance"])
  test(`${code} stops same account; only review resumes`, async (t) => {
    let outage = true;
    const f = setup(t, {
      tasks: [node("a", { acceptanceCommand: "check" })],
      agent: (call) => {
        if (call.role === "reviewer" && outage) return { status: "failed", lastError: code };
      },
    });
    const r = await f.start();
    assert.equal(r.status, "paused");
    assert.equal(r.tasks[0].pause.action, "verify");
    assert.equal(r.tasks[0].rejections, 0);
    assert.equal(f.calls.length, 2);
    const saved = f.reload();
    outage = false;
    const end = await f.resume(saved.tasks[0]);
    assert.equal(end.status, "completed", end.lastError);
    assert.equal(end.runId, r.runId);
    assert.deepEqual(f.commands, ["check"]);
    assert.equal(f.calls.at(-1).thinking, "medium");
    assert.equal(f.calls.length, 3);
  });
test("new readonly fallback agent on independent provider and no code repair", async (t) => {
  const f = setup(t, {
    config: { reviewerRoute: route("low", "other") },
    agent: (c) => (c.model === "other/m" ? { status: "failed", lastError: "402 insufficient balance" } : undefined),
  });
  const r = await f.start();
  assert.equal(r.status, "completed");
  assert.equal(r.tasks[0].routeSwitches.length, 1);
  assert.equal(f.calls[2].sandbox, "read-only");
  assert.notEqual(f.calls[1].id, f.calls[2].id);
});
for (const changed of [true, false])
  test(`bad JSON corrects once and resumes review, changed=${changed}`, async (t) => {
    let bad = true;
    const f = setup(t, {
      tasks: [node("a", { acceptanceCommand: "check" })],
      agent: (c) => (bad && c.role === "reviewer" ? { lastSummary: "{bad" } : undefined),
    });
    const r = await f.start();
    assert.equal(r.status, "paused");
    assert.equal(r.tasks[0].reviews.length, 3);
    assert.notEqual(f.calls[3].id,f.calls[2].id);
    assert.equal(f.calls[1].id, f.calls[2].id);
    if (changed) writeFileSync(join(f.cwd, "a.txt"), "edit");
    bad = false;
    const next = await f.resume(r.tasks[0]);
    assert.equal(next.status, "completed");
    assert.equal(f.commands.length, changed ? 2 : 1);
    assert.equal(f.calls.filter((c) => c.role === "worker").length, 1);
  });
test("five cross-session or stale replies refused, valid supervisor answer resumes only its worker", async (t) => {
  let question;
  const f = setup(t, {
    tasks: [node("a"), node("b")],
    dag: { finalItems: [check("@final", "final")] },
    persistedV3: true,
    hooks: { onQuestion: (q) => (question = q) },
    agent: (call, orch) => {
      if (call.name === "a" && !call.agentId)
        orch.supervisorNote(call.id, { kind: "question", message: "Which request format?" });
    },
  });
  const r = await f.start();
  assert.equal(r.tasks[0].status, "waiting_reply");
  assert.equal(r.tasks[1].status, "completed");
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(r.tasks[0].reviews, undefined);
  for (const field of ["sessionId", "runId", "agentId", "attemptId", "taskId", "questionId"])
    assert.equal((await f.orch.replyToWorker({ ...question, [field]: "old" }, "wrong")).ok, false);
  const next = f.next();
  assert.ok((await f.orch.replyToWorker(question, "approved format")).ok);
  assert.equal((await f.orch.replyToWorker(question, "duplicate")).ok, false);
  const end = await next;
  assert.equal(end.status, "completed", end.lastError);
  assert.ok(f.calls.some((c) => c.id === question.agentId && c.task.includes("approved format")));
});
test("approved implementation confirmation resumes same worker without premature review", async (t) => {
  const f = setup(t, {
    agent: (call, orch) => {
      if (call.name === "a" && !call.agentId)
        orch.supervisorNote(call.id, { kind: "question", message: "请确认允许写入吗？" });
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed");
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[0].id, f.calls[1].id);
  assert.match(f.calls[1].task, /该节点已批准/);
  assert.equal(r.tasks[0].rejections, 0);
});
test("blocker waits for a user. Legacy running snapshots stay immutable and cannot be started", async (t) => {
  const f = setup(t, {
    agent: (c, o) => {
      if (c.name === "a" && !c.agentId) o.supervisorNote(c.id, { kind: "blocker", message: "需要用户选择" });
    },
  });
  const r = await f.start();
  assert.equal(r.tasks[0].question.owner, "user");
  assert.equal((await f.orch.replyToWorker(r.tasks[0].question, "no")).ok, false);
  assert.equal((await f.resume(r.tasks[0], { answer: "沿用原范围" })).status, "completed");
  const file = join(f.dir, "expert-runs", "s.json");
  const legacy = { ...r, schemaVersion: undefined, status: "running" };
  const old = JSON.stringify([legacy]);
  writeFileSync(file, old);
  assert.equal(f.reload().status, "running");
  assert.equal((await f.orch.executeRun(r.runId)).ok, false);
  assert.equal(readFileSync(file, "utf8"), old);
});
test("command environment error is recoverable without development repair", async (t) => {
  const f = setup(t, {
    tasks: [node("a", { acceptanceCommand: "missing" })],
    command: () => ({ exitCode: 127, output: "command not found" }),
  });
  const r = await f.start();
  assert.equal(r.tasks[0].pause.reason, "environment");
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(f.calls.length, 1);
});
test("read-only plan denies generic sends and only allows scoped expert replies", async () => {
  for (const allow of [true, false]) {
    let check;
    createDesktopPermissionsExtension({ getMode: () => "plan", canReplyToWorker: () => allow }).factory({
      on: (n, f) => {
        if (n === "tool_call") check = f;
      },
      getAllTools: () => [],
    });
    assert.equal(Boolean((await check({ toolName: "reply_to_worker", input: {} }, {}))?.block), !allow);
    assert.equal((await check({ toolName: "send_agent", input: {} }, {})).block, true);
  }
});
test("10,115 byte JSON through real manager finish and desktop bridge: 88 and seven issues; round files independent", async (t) => {
  const dir = scratch(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous) process.env.PI_CODING_AGENT_DIR = previous;
    else delete process.env.PI_CODING_AGENT_DIR;
  });
  const events = new Map();
  const bus = {
    on: (k, fn) => {
      events.set(k, fn);
      return () => events.delete(k);
    },
    emit: (k, e) => events.get(k)?.(e),
  };
  const bridge = new SubagentBridge(bus, () => {});
  bridge.selectSession("s");
  const manager = new HybridSubagentManager({ events: bus });
  manager.config.watchdogEnabled = false;
  const record = {
    id: "reviewer-test",
    status: "running",
    role: "reviewer",
    sandbox: "read-only",
    modelLabel: "p/m",
    cwd: dir,
    name: "review",
    usage: { costUsd: 0 },
    supervisorNotes: [],
    artifactPath: join(manager.config.artifactsDir, "a.md"),
  };
  const child = {
    record,
    toolTrace: ["do not score this"],
    touchedFiles: new Set(),
    timeline: [],
    silentMailbox: true,
  };
  const issues = Array.from({ length: 7 }, (_, i) => ({
    id: `I${i}`,
    description: `item ${i}`,
    severity: i < 5 ? "minor" : "suggestion",
    evidence: "verified",
  }));
  const body = JSON.parse(makeReview(["a", "b", "c", "d", "e", "f"], 88, issues));
  body.checks[0].evidence += "x".repeat(10115 - Buffer.byteLength(JSON.stringify(body)));
  const raw = JSON.stringify(body);
  let first;
  for (const content of [raw, makeReview(["a"], 90)]) {
    record.executionId = randomUUID();
    record.updatedAt = Date.now();
    record.status = "running";
    record.resultRef = undefined;
    bus.emit("hybrid-subagents:event", { type: "agent_spawned", agentId: record.id, timestamp: Date.now(), record });
    const promise = bridge.waitForSubagentRunEnd(record.id, AbortSignal.timeout(3000));
    manager.finish(
      child,
      { controller: new AbortController(), runBudgetLimit: 10000, runWeightedUsed: 15, waiters: 1 },
      content,
    );
    const result = await promise;
    assert.equal(result.status, "completed", result.lastError);
    assert.ok(existsSync(result.resultRef));
    if (!first) {
      first = result.resultRef;
      assert.ok(Buffer.byteLength(result.lastSummary) <= 8192);
      assert.throws(() => JSON.parse(result.lastSummary));
      assert.equal(Buffer.byteLength(readFileSync(first)), 10115);
      const verdict = scoreReview(readFileSync(first, "utf8"), node("a"), 80);
      assert.equal(verdict.confidence, 88);
      assert.equal(verdict.issues.length, 7);
    } else assert.notEqual(first, result.resultRef);
  }
  assert.equal(readFileSync(first, "utf8"), raw);
});

test("consumers receive real approved npm commands and the manifest owner registers them before fork", async (t) => {
  const tasks = [
    node("base", { ownedPaths: ["package.json"] }),
    node("screen", { deps: ["base"], acceptanceCommand: "npm run check:ui" }),
  ];
  const f = setup(t, {
    tasks,
    dag: { finalItems: [check("@final", "final")] },
    agent: (call) => {
      if (call.name === "base") {
        assert.match(call.task, /check:ui/);
        writeFileSync(
          join(f.cwd, "package.json"),
          JSON.stringify({ scripts: call.agentId ? { "check:ui": "node ui.test.js" } : {} }),
        );
      }
    },
  });
  const run = await f.start();
  assert.equal(run.status, "completed", run.lastError);
  assert.equal(run.tasks[0].repairs, 1);
  assert.equal(f.calls.filter((c) => c.name === "screen").length, 1);
  assert.deepEqual(f.commands, ["npm run check:ui"]);
});

test("missing future entry is deferred without skipping either approved command", async (t) => {
  const tasks = [
    node("checks", { acceptanceCommand: "local" }),
    node("join", { deps: ["checks"], acceptanceCommand: "assemble" }),
  ];
  const f = setup(t, {
    tasks,
    dag: { finalItems: [check("@final", "final")], finalCommand: "all" },
    agent: (call, o) => {
      if (call.name === "checks" && !call.agentId)
        o.supervisorNote(call.id, { kind: "blocker", message: "缺少 join.txt，无法完成最终联调" });
    },
  });
  const end = await f.start();
  assert.equal(end.status, "completed", end.lastError);
  assert.match(f.calls[1].task, /后续入口/);
  assert.equal(end.tasks[0].rejections, 0);
  assert.deepEqual(f.commands, ["local", "assemble", "all"]);
});

for (const decision of [true, false])
  test(`shared contract conflict uses one bounded repair and rechecks producer, user decision=${decision}`, async (t) => {
    const tasks = [
      node("core", { ownedPaths: ["contract.js"], acceptanceCommand: "base" }),
      node("a", { deps: ["core"] }),
      node("b", { deps: ["core"] }),
    ];
    const f = setup(t, {
      tasks,
      dag: { finalItems: [check("@final", "final")] },
      agent: (c, o) => {
        if (["a", "b"].includes(c.name) && !c.agentId)
          o.supervisorNote(c.id, {
            kind: "blocker",
            message: `请协调前置契约 contract.js 不匹配 ${decision ? "需要用户选择" : ""}`,
          });
        if (c.name === "integration-contract-repair") writeFileSync(join(f.cwd, "contract.js"), "updated");
      },
    });
    const end = await f.start();
    assert.equal(end.status, decision ? "paused" : "completed", end.lastError);
    if (decision) {
      assert.equal(end.finalRepairs, undefined);
      return;
    }
    assert.equal(end.finalRepairs ?? 0, 0);
    assert.equal(end.autonomy.contractRepairs, 1);
    assert.deepEqual(end.contractRepair.owners, ["core"]);
    assert.equal(end.tasks[0].reviews.length, 2);
    assert.deepEqual(f.commands, ["base", "base"]);
    assert.equal(f.calls.filter((c) => c.name === "core").length, 1);
  });

test("an old extension pauses before any worker or command and a matching extension resumes this plan", async (t) => {
  let compatible = false;
  const bridge = new SubagentBridge({
    on: () => () => {},
    emit: (_, req) => req.reply({ ok: true, budget: {}, ...(compatible ? { expertProtocol: 3 } : {}) }),
  }, () => {});
  t.after(() => bridge.dispose());
  const f = setup(t, {
    tasks: [node("foundation", { acceptanceCommand: "npm run check:contract" })],
    hooks: { checkExpertSupport: () => bridge.checkExpertSupport() },
  });
  const paused = await f.start();
  assert.equal(paused.status, "paused");
  assert.equal(paused.tasks[0].pause.reason, "environment");
  assert.match(paused.lastError, /子代理扩展版本不匹配/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.commands.length, 0);
  compatible = true;
  const r = await f.resume(f.reload().tasks[0]);
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.runId, paused.runId);
  assert.deepEqual(r.approval, paused.approval);
});

test("a legacy 96-point summary resumes only verification and stores a fresh round of evidence", async (t) => {
  const ids = ["contract-role-rules", "contract-endpoint-dto", "root-script-contract"];
  const first = node("foundation", { acceptanceItems: ids.map((id) => check(id)), acceptanceCommand: "npm run check:contract" });
  let old = true;
  const f = setup(t, {
    tasks: [first, node("server", { deps: ["foundation"] })],
    dag: { finalItems: [check("@final", "final")] },
    agent: (c) => {
      if (c.name !== "verify-foundation") return;
      if (c.agentId) throw Error("HPD agent not found");
      if (old) return { lastSummary: makeReview(ids, 96) };
      const executionId = randomUUID();
      const resultRef = join(f.dir, executionId + ".json");
      writeFileSync(resultRef, makeReview(ids, 96));
      return { executionId, resultRef, lastSummary: "display only" };
    },
    hooks: {
      readReview(record) {
        if (record.resultRef) return readFileSync(record.resultRef, "utf8");
        if (old) throw Error("缺少本轮审查原文");
        return record.lastSummary;
      },
    },
  });
  const paused = await f.start();
  assert.equal(paused.tasks[0].pause.reason, "storage");
  assert.equal(paused.tasks[0].pause.action, "verify");
  assert.equal(paused.tasks[0].developmentDone, true);
  assert.match(paused.finalSummary, /server · 等待执行/);
  assert.doesNotMatch(paused.finalSummary, /pending/);
  old = false;
  const r = await f.resume(f.reload().tasks[0]);
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.runId, paused.runId);
  assert.equal(f.calls.filter((c) => c.name === "foundation").length, 1);
  assert.equal(f.calls.filter((c) => c.name === "server").length, 1);
  assert.deepEqual(f.commands, ["npm run check:contract"]);
  assert.equal(r.tasks[0].commandReuses, 1);
  assert.equal(r.tasks[0].confidence, 96);
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(r.tasks[0].reviews.length, 1);
  assert.notEqual(r.tasks[0].reviewerId, paused.tasks[0].reviewerId);
  assert.deepEqual(JSON.parse(readFileSync(r.tasks[0].reviews[0].outputRef, "utf8")).checks.map(c => c.id), ids);
});

test("unreadable review file cannot be concealed by a valid display summary", async (t) => {
  const f = setup(t, {
    hooks: {
      readReview() {
        throw new Error("missing raw response");
      },
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.tasks[0].pause.reason, "storage");
  assert.equal(f.calls.length, 2);
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(r.tasks[0].developmentDone, true);
});

test("restarting a running verification resumes the existing run without rewriting history or development", async (t) => {
  const gate = Promise.withResolvers(),
    release = Promise.withResolvers();
  let hold = true;
  const f = setup(t, {
    tasks: [node("a", { acceptanceCommand: "check" })],
    agent: async (c) => {
      if (c.role === "reviewer" && hold) {
        gate.resolve();
        await release.promise;
      }
    },
  });
  const first = f.start();
  await gate.promise;
  const saved = readFileSync(join(f.dir, "expert-runs", "s.json"));
  release.resolve();
  await first;
  writeFileSync(join(f.dir, "expert-runs", "s.json"), saved);
  const recovered = f.reload();
  assert.equal(recovered.status, "paused");
  assert.equal(recovered.tasks[0].pause.reason, "interrupted");
  hold = false;
  const result = await f.resume(recovered.tasks[0]);
  assert.equal(result.status, "completed");
  assert.equal(result.runId, recovered.runId);
  assert.deepEqual(f.commands, ["check"]);
  assert.equal(f.calls.filter((c) => c.role === "worker").length, 1);
});

test("an outage after final repair only resumes final review with the persisted evidence", async (t) => {
  let offline = true;
  const f = setup(t, {
    dag: { finalCommand: "verify", finalItems: [check("@final", "final")] },
    agent: (c) => {
      if (c.name === "verify-a")
        return {
          lastSummary: makeReview(["a"], 90, [
            { id: "minor", severity: "minor", description: "cosmetic", evidence: "view" },
          ]),
        };
      if (c.name === "verify-@final")
        return offline
          ? { status: "failed", lastError: "401 Unauthorized" }
          : { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["@final"])), resolved: ["a/1"] }) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.finalRepairs, 1);
  offline = false;
  const end = await f.resume(f.reload().finalTask);
  assert.equal(end.status, "completed", end.lastError);
  assert.deepEqual(f.commands, ["verify"]);
  assert.equal(end.finalRepairs, 1);
  assert.equal(end.issues[0].resolved, true);
});

test("an old execution cannot wake the current waiter or send a new supervisor question", async () => {
  const events = new Map(),
    out = [];
  const bus = {
    on: (k, fn) => {
      events.set(k, fn);
      return () => events.delete(k);
    },
    emit: (k, e) => events.get(k)?.(e),
  };
  const bridge = new SubagentBridge(bus, (e) => out.push(e));
  bridge.selectSession("s");
  const emit = (type, executionId) =>
    bus.emit("hybrid-subagents:event", {
      type,
      agentId: "a",
      executionId,
      timestamp: Date.now(),
      note: { kind: "question", message: "late" },
      record: {
        id: "a",
        executionId,
        lastSummary: "",
        updatedAt: Date.now(),
        status: type === "run_end" ? "completed" : "running",
        usage: {},
        supervisorNotes: [],
      },
    });
  emit("agent_spawned", "current");
  const wait = bridge.waitForSubagentRunEnd("a", AbortSignal.timeout(1000));
  emit("supervisor_note", "past");
  emit("run_end", "past");
  emit("run_end", "current");
  assert.equal((await wait).executionId, "current");
  assert.equal(out.filter((e) => e.event?.type === "supervisor_note").length, 0);
});

for (const clarify of [true, false])
  test(`future file evidence requires an independent decision, correct=${clarify}`, async (t) => {
    const tasks = [node("tests", { acceptanceCommand: "check" }), node("join", { deps: ["tests"] })];
    const f = setup(t, {
      tasks,
      dag: { finalCommand: "verify", finalItems: [check("@final", "final")] },
      agent: (c) => {
        if (c.name !== "verify-tests") return;
        assert.match(c.task, /join.txt/);
        const result = JSON.parse(makeReview(["tests"], 98));
        if (c.agentId && clarify) result.resolved = ["tests/1"];
        else {
          result.checks[0].status = "failed";
          result.issues = [
            {
              id: "missing",
              severity: "blocker",
              checkId: "tests",
              description: "缺少未来入口",
              evidence: "join.txt 不存在",
            },
          ];
        }
        return { lastSummary: JSON.stringify(result) };
      },
    });
    const run = await f.start();
    assert.equal(run.status, clarify ? "completed" : "paused", run.lastError);
    assert.equal(run.tasks[0].rejections, 0);
    assert.equal(run.tasks[0].reviews.length, 2);
    assert.equal(run.issues[0].resolved, clarify);
    assert.deepEqual(f.commands, clarify ? ["check", "verify"] : ["check"]);
  });

test("failed local check naming an independent provider routes through its remaining repair before consumer resumes", async (t) => {
  const tasks = [node("producer"), node("consumer"), node("join", { deps: ["producer", "consumer"] })];
  let reviewed = 0;
  const f = setup(t, {
    tasks,
    dag: { finalItems: [check("@final", "final")] },
    agent: (c, o, calls) => {
      if (c.name === "verify-consumer") {
        const response = JSON.parse(makeReview(["consumer"]));
        if (reviewed++ === 0) {
          response.checks[0].status = "failed";
          response.issues = [
            {
              id: "contract",
              severity: "major",
              checkId: "consumer",
              description: "missing data",
              evidence: "producer.txt",
            },
          ];
        } else response.resolved = ["consumer/1"];
        return { lastSummary: JSON.stringify(response) };
      }
      if (c.name === "consumer" && calls.filter((x) => x.name === "consumer").length === 2)
        o.supervisorNote(c.id, { kind: "blocker", message: "请协调补充缺失接口" });
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.tasks.find((t) => t.id === "producer").repairs, 1);
  assert.equal(f.calls.filter((c) => c.name === "producer").length, 2);
  assert.match(f.calls.filter((c) => c.name === "consumer").at(-1).task, /已验收的分区更新/);
});

test("a question during final repair waits and resumes the same worker before independent final review", async (t) => {
  const f = setup(t, {
    dag: { finalItems: [check("@final", "final")] },
    agent: (c, o) => {
      if (c.name === "verify-a")
        return {
          lastSummary: makeReview(["a"], 90, [{ id: "m", severity: "minor", description: "typo", evidence: "label" }]),
        };
      if (c.name === "final-repair-1" && !c.agentId) o.supervisorNote(c.id, { kind: "blocker", message: "需用户选择" });
      if (c.name === "verify-@final")
        return { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["@final"])), resolved: ["a/1"] }) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.finalTask.pause.action, "answer");
  assert.equal(r.finalRepairs, undefined);
  const end = await f.resume(r.finalTask, { answer: "approved label" });
  assert.equal(end.status, "completed", end.lastError);
  assert.equal(end.finalRepairs, 1);
  assert.equal(f.calls[2].id, f.calls[3].id);
  assert.notEqual(f.calls[3].id, f.calls[4].id);
});

const deliveryNote = {
  id: "docs", severity: "minor", location: "README.md:41",
  description: "两份文档将已有产物标为待生成", evidence: "README.md 与 docs/delivery.md",
};
function interruptedDelivery(t, outcome, persistedV3 = true) {
  let commands = 0, reviews = 0, writes = 0;
  const f = setup(t, {
    persistedV3,
    tasks: [node("a", { ownedPaths: ["README.md", "docs/delivery.md"] })],
    dag: { finalItems: [check("@final", "final", "both")], finalCommand: "npm run verify" },
    command: () => ++commands === 2 && outcome === "command" ? { exitCode: 1, output: "failed assertion" } : undefined,
    agent: (c) => {
      if (c.name === "a") {
        mkdirSync(join(c.cwd, "docs"));
        for (const path of ["README.md", "docs/delivery.md"]) writeFileSync(join(c.cwd, path), "待生成");
      }
      if (c.name === "verify-a" && !reviews) return {
        lastSummary: makeReview(["a"], 95, [{ ...deliveryNote, id: "api", location: "tests/api.mjs" }]),
      };
      if (c.name === "verify-@final") {
        if (++reviews === 1) return {
          lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["@final"], 98, [deliveryNote])), resolved: ["a/1"] }),
        };
        if (outcome === "restart" && reviews === 2) return { status: "failed", lastError: "401 unauthorized" };
        const issues = outcome === "blocker" ? [{ ...deliveryNote, id: "block", severity: "blocker" }] : [];
        return { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["@final"], 100, issues)), resolved: ["@final/2"] }) };
      }
      if (c.name !== "final-repair-2") return;
      ++writes;
      if (outcome === "unchanged" || (outcome === "replay" && writes === 1))
        return { status: "failed", lastError: "UND_ERR_CONNECT_TIMEOUT" };
      for (const path of ["README.md", "docs/delivery.md"]) writeFileSync(join(c.cwd, path), "已生成");
      return { status: "failed", lastError: "UND_ERR_SOCKET" };
    },
  });
  return f;
}

for (const outcome of ["replay", "command", "blocker", "restart", "unchanged"])
  test(`interrupted final repair preserves the independent gate: ${outcome}`, { timeout: 20000 }, async (t) => {
    const f = interruptedDelivery(t, outcome);
    let r = await f.start();
    const writers = f.calls.filter((c) => c.name === "final-repair-2");
    assert.equal(new Set(writers.map((c) => c.id)).size, 1);
    assert.match(writers[0].task, /仅核对现有证据并更新文档/);
    assert.doesNotMatch(writers[0].task, /原完整命令/);
    assert.match(f.calls.find((c) => c.name === "final-repair-1").task, /原完整命令/);
    if (outcome === "unchanged") {
      assert.equal(r.status, "paused");
      assert.equal(r.finalTask.pause.reason, "service");
      assert.equal(r.finalTask.finalRepair.phase, "writing");
      assert.equal(r.finalTask.finalRepair.agentId, writers[0].id);
      assert.equal(writers.length, 3);
      assert.equal(r.finalRepairs, 1);
      assert.equal(f.commands.length, 1);
      assert.equal(r.finalTask.reviews.length, 1);
      return;
    }
    if (outcome === "restart") {
      assert.equal(r.status, "paused");
      assert.equal(r.finalTask.finalRepair.phase, "rechecking");
      assert.equal(r.finalTask.pause.reason, "service");
      assert.equal(r.finalRepairs, 1);
      assert.equal(r.finalTask.finalRepair.changedFiles.length, 2);
      r = await f.resume(f.reload().finalTask);
      assert.equal(r.runId, f.runId);
      assert.equal(f.calls.filter((c) => c.name === "final-repair-2").length, 1);
      assert.equal(r.finalTask.commandReuses, 1);
    }
    assert.deepEqual(f.commands, ["npm run verify", "npm run verify"]);
    assert.equal(r.finalTask.finalRepair, undefined);
    assert.equal(r.finalRepairs, 2);
    assert.equal(r.finalTask.reviews.length, outcome === "command" ? 1 : 2);
    assert.equal(writers.length, outcome === "replay" ? 2 : 1);
    if (outcome === "blocker" || outcome === "command") {
      assert.equal(r.status, "paused");
      assert.equal(r.finalTask.pause.reason, "defect");
      assert.ok(r.pendingChecks.length);
      return;
    }
    assert.equal(r.status, "completed", r.lastError);
    assert.deepEqual(r.pendingChecks, []);
    assert.ok(r.issues.every((i) => i.resolved));
    const review = f.calls.filter((c) => c.name === "verify-@final").at(-1);
    assert.match(review.task, /修复代理断线/);
    assert.match(review.task, /已生成/);
    assert.equal(review.sandbox, "read-only");
    assert.notEqual(review.id, writers[0].id);
  });

test("an unapproved final result cannot promote a partial write, stale repair agents hand off observed files", async (t) => {
  let round = 0;
  const f = setup(t, {
    dag: { finalItems: [check("@final", "final")], finalCommand: "all" },
    agent: (c) => {
      if (c.name === "verify-@final" && ++round === 1) {
        const review = JSON.parse(makeReview(["@final"], 98));
        review.checks[0] = { id: "@final", status: "failed", evidence: "missing field in a.txt" };
        return { lastSummary: JSON.stringify(review) };
      }
      if (c.name !== "final-repair-1") return;
      if (c.agentId) throw Error("HPD agent not found");
      const path = join(c.cwd, "a.txt");
      if (!existsSync(path)) {
        writeFileSync(path, "partial");
        return { status: "failed", lastError: "ECONNRESET" };
      }
      assert.match(c.task, /变更路径：.*a\.txt/);
      assert.match(c.task, /missing field/);
      writeFileSync(path, "done");
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(readFileSync(join(f.cwd, "a.txt"), "utf8"), "done");
  assert.equal(r.finalRepairs, 1);
  assert.equal(r.finalTask.serviceRetries, 1);
  assert.equal(r.finalTask.reviews.length, 2);
  assert.equal(f.commands.length, 2);
});

test("real network backoff consumes no repair budget and retries twice", { timeout: 20000 }, async (t) => {
  const starts = [];
  const f = setup(t, {
    agent: (c) => {
      if (c.name === "a") {
        starts.push(Date.now());
        if (starts.length < 3) return { status: "failed", lastError: "503 temporarily unavailable" };
      }
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed");
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 1950 && starts[2] - starts[1] >= 7950);
  assert.equal(r.tasks[0].serviceRetries, 2);
  assert.equal(r.tasks[0].rejections, 0);
});

for (const queued of [true, false])
  test(`a newer status timestamp cannot hide the resumed round, queued event=${queued}`, async () => {
    const events = new Map(),
      out = [];
    const bus = {
      on: (k, fn) => {
        events.set(k, fn);
        return () => events.delete(k);
      },
      emit: (k, e) => events.get(k)?.(e),
    };
    const bridge = new SubagentBridge(bus, (e) => out.push(e));
    bridge.selectSession("s");
    const record = (executionId, status, updatedAt) => ({
      id: "a",
      executionId,
      status,
      updatedAt,
      lastSummary: "",
      usage: {},
      supervisorNotes: [],
    });
    const emit = (type, timestamp, fields) =>
      bus.emit("hybrid-subagents:event", { type, agentId: "a", timestamp, ...fields });
    emit("agent_spawned", 1, { record: record("first", "completed", 1) });
    bus.on("hybrid-subagents:control", (req) => {
      assert.equal(req.expectedExecutionId, "first");
      if (queued) emit("status", 2, { status: "queued", executionId: "second" });
      emit("status", 5, { status: "running", executionId: queued ? "second" : undefined });
      req.reply({ ok: true, record: record("second", "queued", 2) });
    });
    const sent = await bridge.sendToSubagent("a", "resume", "followUp", undefined, "first");
    assert.equal(sent.executionId, "second");
    const wait = bridge.waitForSubagentRunEnd("a", AbortSignal.timeout(1000));
    emit("supervisor_note", 6, { executionId: "second", note: { kind: "blocker", message: "help" } });
    emit("run_end", 7, { record: record("first", "completed", 7) });
    emit("run_end", 8, { record: record("second", "completed", 5) });
    const end = await wait;
    assert.equal(end.executionId, "second");
    assert.equal(end.status, "completed");
    assert.equal(out.filter((e) => e.event?.type === "supervisor_note").length, 1);
    bridge.dispose();
  });

test("checkpoint write failure stops the run before review and keeps the last valid file", async (t) => {
  let saved;
  const f = setup(t, {
    agent: (c) => {
      if (c.role === "worker") {
        const root = join(f.dir, "expert-runs");
        saved = readFileSync(join(root, "s.json"), "utf8");
        renameSync(root, root + ".bak");
        writeFileSync(root, "storage unavailable");
      }
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.tasks[0].pause.reason, "storage");
  assert.equal(f.calls.length, 1);
  assert.match(r.lastError, /存储/);
  assert.equal(readFileSync(join(f.dir, "expert-runs.bak", "s.json"), "utf8"), saved);
});

for (const budget of [0, 1])
  test(`verified drift between peer API and upstream contract honours remaining budget ${budget}`, async (t) => {
    const tasks = [
      node("shared"),
      node("provider", { deps: ["shared"] }),
      node("editor", { deps: ["shared"] }),
      node("join", { deps: ["provider", "editor"] }),
    ];
    let review = 0;
    const f = setup(t, {
      tasks,
      persistedV3: true,
      config: { finalRepairLimit: budget },
      dag: { finalItems: [check("@final", "final")] },
      agent: (c, o, calls) => {
        if (c.name === "verify-editor") {
          const data = JSON.parse(makeReview(["editor"]));
          review++;
          if (review <= 2) {
            data.checks[0].status = "failed";
            data.issues = [
              {
                id: "contract",
                severity: "major",
                checkId: "editor",
                description: "missing data",
                evidence: review === 1 ? "provider.txt" : "shared.txt",
              },
            ];
          } else data.resolved = ["editor/1"];
          return { lastSummary: JSON.stringify(data) };
        }
        if (c.name === "editor" && c.agentId && review <= 2 && !c.task.includes("仅继续原节点"))
          o.supervisorNote(c.id, {
            kind: "blocker",
            message: review === 1 ? "请协调缺失接口" : "共享声明与已验证的接口不匹配 PERMISSIONS.read",
          });
        if (c.name === "integration-contract-repair") writeFileSync(join(f.cwd, "shared.txt"), "shared");
      },
    });
    const r = await f.start();
    assert.equal(r.status, budget ? "completed" : "paused", r.lastError);
    assert.equal(r.finalRepairs ?? 0, budget);
    assert.equal(f.calls.filter((c) => c.name === "integration-contract-repair").length, budget);
    if (budget) {
      assert.deepEqual(r.contractRepair.owners, ["shared", "provider"]);
      assert.equal(r.tasks[0].reviews.length, 2);
    }
  });

for (const location of ["fixtures/case.js:2", "fixtures/case.js:300"])
  test(`join diagnosis requires an existing line and a unique upstream owner ${location}`, async (t) => {
    const tasks = [
      node("base"),
      node("tests", { ownedPaths: ["fixtures/"] }),
      node("join", { deps: ["base", "tests"], acceptanceItems: [check("join", "integration")] }),
    ];
    const f = setup(t, {
      tasks,
      dag: { finalItems: [check("@final", "final")] },
      agent: (c, o) => {
        if (c.name === "tests" && !c.agentId) {
          mkdirSync(join(f.cwd, "fixtures"));
          writeFileSync(join(f.cwd, "fixtures", "case.js"), "// one\n// two");
        }
        if (c.name === "join" && !c.agentId)
          o.supervisorNote(c.id, { kind: "blocker", message: `确定性断言失败 ${location}` });
      },
    });
    const r = await f.start();
    const eligible = location.endsWith(":2");
    assert.equal(r.status, eligible ? "completed" : "paused", r.lastError);
    assert.equal(r.tasks[1].rejections, eligible ? 1 : 0);
    assert.equal(r.finalRepairs, undefined);
    if (eligible) {
      assert.equal(r.tasks[1].reviews.length, 2);
      assert.equal(r.tasks[2].reviews.length, 1);
      assert.equal(r.tasks[2].rejections, 0);
    }
  });

test("terminal instance does not invalidate command evidence, business environment does", async (t) => {
  const { fingerprint } = await load("hpd/checkpoints");
  const a = node("a");
  const run = { tasks: [a] };
  const cwd = scratch(t);
  const old = process.env.CODEX_TOOL_CALL_ID;
  try {
    const before = fingerprint(run, a, cwd);
    assert.ok(before);
    process.env.CODEX_TOOL_CALL_ID = "different-terminal";
    assert.equal(fingerprint(run, a, cwd), before);
    process.env.EULER_TEST_APP_FLAG = "changed";
    assert.notEqual(fingerprint(run, a, cwd), before);
  } finally {
    if (old === undefined) delete process.env.CODEX_TOOL_CALL_ID;
    else process.env.CODEX_TOOL_CALL_ID = old;
    delete process.env.EULER_TEST_APP_FLAG;
  }
});

for (const retry of ["repair", "finalize"])
  test(`a spent final budget needs an explicit single repair, action=${retry}`, async (t) => {
    let fail = true;
    const f = setup(t, {
      config: { finalRepairLimit: 0 },
      dag: { finalItems: [check("@final", "final")], finalCommand: "all" },
      command: () => (fail ? { exitCode: 1, output: "assertion failed" } : undefined),
      agent: (c) => {
        if (c.name === "manual-final-repair-1") {
          assert.match(c.task, /assertion failed/);
          fail = false;
        }
      },
    });
    const r = await f.start();
    assert.equal(r.status, "paused");
    assert.equal(r.finalTask.pause.reason, "defect");
    assert.equal(r.finalTask.commandRecords[0].exitCode, 1);
    const next = await f.resume(r.finalTask, { action: retry });
    assert.equal(next.status, retry === "repair" ? "completed" : "paused");
    assert.equal(next.manualFinalRepairs ?? 0, retry === "repair" ? 1 : 0);
    assert.equal(next.finalRepairs ?? 0, 0);
    assert.equal(next.finalTask.commandRecords.length, 2);
    assert.equal(next.executionConfig.finalRepairLimit, 0);
    assert.equal(next.runId, r.runId);
  });


test("an offline summary only projects the matching local delivery, including after restart", async (t) => {
  const { deliveryHeader, projectLocalDelivery } = await load("hpd/delivery");
  const f = setup(t);
  const run = await f.start();
  assert.equal(run.status, "completed");
  f.reload();
  const reports = f.orch.deliveryReports();
  const prompt = { role: "user", text: `${deliveryHeader(run.runId)}\n${run.finalSummary}\n\n按上述记录逐项披露遗留问题` };
  const error = { id: "m", role: "assistant", stopReason: "error", errorMessage: "ECONNRESET" };
  const view = [prompt, error];
  projectLocalDelivery(view, "other", reports);
  assert.equal(view[1], error);
  projectLocalDelivery(view, "s", [{ ...reports[0], status: "paused" }]);
  assert.equal(view[1], error);
  projectLocalDelivery(view, "s", reports);
  assert.equal(view[1].isFinalReport, true);
  assert.ok(view[1].blocks[0].text.endsWith(run.finalSummary));
  assert.equal(error.errorMessage, "ECONNRESET");
  const normal = [{ ...prompt, text: "继续" }, error];
  projectLocalDelivery(normal, "s", reports);
  assert.equal(normal[1], error);
});

const scaffold = JSON.parse(readFileSync(join(REPO_ROOT, "tests/fixtures/expert-scaffold-reviews.json"), "utf8"));
const scaffoldTasks = () => [node("scaffold", {
  acceptanceItems: structuredClone(scaffold.items), acceptanceCommand: "npm run check:contract",
  ownedPaths: ["shared/", "scripts/check-contract.mjs"],
})];
const scaffoldIds = scaffold.items.map((i) => i.id);
function assertDiagnostic(message, review) {
  assert.ok(!message.includes("workspaceFingerprint"));
  assert.match(message, /assigneeId/);
  for (const c of review.checks.filter((c) => c.status === "failed")) {
    const item = scaffold.items.find((i) => i.id === c.id);
    for (const field of [item.description, item.evidence, c.evidence]) assert.ok(message.includes(field), field);
  }
  for (const i of review.issues) {
    for (const field of [i.checkId, i.location, i.severity, i.description, i.evidence])
      assert.ok(message.includes(field), field);
    assert.equal(message.split(i.evidence).length, 2);
  }
}

test("scaffold replay: all three high scores stay rejected and each worker gets exact findings", async (t) => {
  let round = -1;
  const f = setup(t, {
    tasks: scaffoldTasks(), config: { maxRejections: 2 },
    agent: (c) => {
      if (c.name === "scaffold") {
        round++;
        mkdirSync(join(f.cwd, "shared"), { recursive: true });
        writeFileSync(join(f.cwd, "shared/contract.md"), `revision ${round}`);
      }
      // Replay the same original result even when asked to justify the failure.
      if (c.name === "verify-scaffold") return { lastSummary: JSON.stringify(scaffold.reviews[round]) };
    },
  });
  const r = await f.start();
  const task = r.tasks[0];
  assert.equal(r.status, "paused", r.lastError);
  assert.equal(task.pause.reason, "defect");
  assert.equal(task.repairs, 2);
  assert.equal(task.supplements, 3);
  assert.equal(task.confidence, 98);
  assert.equal(task.reviews.length, 6);
  assert.equal(new Set(task.reviews.map((v) => v.agentId)).size, 1);
  assert.equal(f.commands.length, 3);
  const workers = f.calls.filter((c) => c.name === "scaffold");
  assert.equal(workers.length, 3);
  assert.equal(r.issues.length, 4);
  assert.equal(r.issues.filter((i) => i.resolved).length, 1);
  assertDiagnostic(workers[1].task, scaffold.reviews[0]);
  assertDiagnostic(workers[2].task, scaffold.reviews[1]);
  assertDiagnostic(task.repairPending, scaffold.reviews[2]);
  assert.ok(!task.repairPending.includes(scaffold.reviews[1].issues[2].evidence));
  assert.doesNotMatch(task.lastError, /workspaceFingerprint|454 assertions/);
});

for (const how of ["repair", "repair_expert", "escalate"]) {
  test(`scaffold evidence reaches ${how} after exhaustion without another development cycle`, async (t) => {
    let workers = 0;
    const f = setup(t, {
      tasks: scaffoldTasks(), config: { maxRejections: 0, autoEscalateSuffix: how === "escalate" },
      agent: (c) => {
        if (c.role === "worker") workers++;
        if (c.name === "verify-scaffold") {
          if (workers === 1) return { lastSummary: JSON.stringify(scaffold.reviews[0]) };
          return { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(scaffoldIds)), resolved: ["scaffold/1", "scaffold/2", "scaffold/3"] }) };
        }
      },
    });
    let r = await f.start();
    if (how !== "escalate") {
      assert.equal(r.status, "paused");
      const reloaded = f.reload();
      r = await f.resume(reloaded.tasks[0], { action: how });
    }
    assert.equal(r.status, "completed", r.lastError);
    assert.equal(r.runId, f.runId);
    const calls = f.calls.filter((c) => c.role === "worker");
    assert.equal(calls.length, 2);
    assertDiagnostic(calls[1].task, scaffold.reviews[0]);
    assert.equal(calls[1].thinking, how === "repair" ? "low" : "medium");
    assert.equal(r.tasks[0].repairPending, undefined);
  });
}

test("scaffold clarification may correct scope only after all necessary checks pass, keeping findings for final repair", async (t) => {
  const f = setup(t, {
    tasks: scaffoldTasks(), dag: { finalItems: [check("@final", "final")] },
    agent: (c) => {
      if (c.name === "verify-scaffold") {
        if (!c.agentId) return { lastSummary: JSON.stringify(scaffold.reviews[0]) };
        assert.match(c.task, /失败依据/);
        for (const item of scaffold.items) assert.ok(c.task.includes(item.description));
        return { lastSummary: makeReview(scaffoldIds, 80) };
      }
      if (c.name === "verify-@final") return { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["@final"])), resolved: ["scaffold/1", "scaffold/2", "scaffold/3"] }) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(r.tasks[0].supplements, 1);
  assert.equal(r.tasks[0].reviewerReuses, 1);
  assert.equal(f.calls.filter((c) => c.name === "scaffold").length, 1);
  assert.equal(f.commands.length, 1);
  assert.equal(r.finalRepairs, 1);
  assert.equal(r.issues.filter((i) => i.resolved).length, 3);
  const final = f.calls.find((c) => c.name === "final-repair-1");
  for (const issue of scaffold.reviews[0].issues) assert.ok(final.task.includes(issue.evidence));
});

test("confirmed clause failure goes straight to repair, ambiguous empty evidence waits without writing", async (t) => {
  for (const evidence of ["file:12 contradicts original rule", "   "]) {
    const first = { ...JSON.parse(makeReview(["a"], 100)),
      checks: [{ id: "a", status: "failed", evidence, requirement: "verify a" }],
      issues: [{ id: "i", checkId: "a", severity: "minor", description: "detail", evidence: "file:12" }],
    };
    const f = setup(t, {
      config: { maxRejections: 0 },
      tasks: [node("a", { acceptanceCommand: "check" })],
      agent: (c) => c.name === "verify-a" ? { lastSummary: JSON.stringify(first) } : undefined,
    });
    const r = await f.start();
    const task = r.tasks[0];
    assert.equal(r.status, "paused");
    assert.equal(task.pause.reason, evidence.trim() ? "defect" : "evidence");
    assert.equal(task.rejections, evidence.trim() ? 1 : 0);
    assert.equal(task.reviews.length, evidence.trim() ? 1 : 2);
    assert.equal(f.calls.filter((c) => c.role === "worker").length, 1);
    assert.equal(f.commands.length, 1);
  }
});

test("only the quoted approved terms bypass clarification, a missing check after supplement still pauses", async (t) => {
  const f = setup(t, {
    tasks: [node("a", { acceptanceCommand: "check" })],
    agent: (c) => {
      if (c.name !== "verify-a") return;
      if (c.agentId) return { lastSummary: makeReview([], 100) };
      const review = JSON.parse(makeReview(["a"], 100));
      review.checks[0] = { id: "a", status: "failed", requirement: "invented requirement", evidence: "file:1" };
      review.issues = [{ id: "1", severity: "minor", description: "first review", evidence: "line 1" }];
      return { lastSummary: JSON.stringify(review) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.tasks[0].pause.reason, "evidence");
  assert.equal(r.tasks[0].rejections, 0);
  assert.equal(r.tasks[0].supplements, 1);
  assert.equal(r.issues[0].description, "first review");
});

test("repair evidence includes standalone blockers, never makes a suggestion or unrelated minor a repair target", async (t) => {
  const f = setup(t, {
    config: { maxRejections: 0 },
    tasks: [node("a", { acceptanceItems: [check("a"), { ...check("b"), required: false }] })],
    agent: (c) => c.name === "verify-a" ? { lastSummary: JSON.stringify({
      confidence: 100, summary: "review",
      checks: [{ id: "a", status: "failed", evidence: "bad behavior" }, { id: "b", status: "failed", evidence: "optional-only" }],
      issues: [
        { id: "x", severity: "blocker", description: "separate blocker", evidence: "file:7" },
        { id: "y", severity: "minor", description: "other-minor", checkId: "b", evidence: "file:8" },
        { id: "z", severity: "suggestion", description: "nice-to-have", checkId: "a", evidence: "file:10" },
      ],
    }) } : undefined,
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.issues.length, 3);
  assert.match(r.tasks[0].repairPending, /separate blocker.*file:7/);
  assert.doesNotMatch(r.tasks[0].repairPending, /nice-to-have|other-minor|optional-only/);
});

test("unscoped non-blocking findings stay local only when their ownership is unambiguous", async (t) => {
  const make = (items) => setup(t, {
    config: { maxRejections: 0 },
    tasks: [node("a", { acceptanceItems: items })],
    agent: (c) => c.name === "verify-a" ? { lastSummary: JSON.stringify({
      confidence: 100, summary: "review",
      checks: items.map((item) => ({ id: item.id, status: "failed", evidence: `evidence ${item.id}` })),
      issues: [{ id: "u", severity: "major", description: "unscoped finding", evidence: "shared contract" }],
    }) } : undefined,
  });
  const one = make([check("a")]);
  const oneResult = await one.start();
  assert.match(oneResult.tasks[0].repairPending, /unscoped finding/);
  const two = make([check("a"), check("b")]);
  const twoResult = await two.start();
  assert.doesNotMatch(twoResult.tasks[0].repairPending, /unscoped finding/);
});

test("an unresolved blocker cannot silently become minor during re-review", async (t) => {
  let n = 0;
  const f = setup(t, {
    config: { maxRejections: 1 },
    agent: (c) => {
      if (c.name !== "verify-a") return;
      const first = n++ === 0;
      return { lastSummary: makeReview(["a"], 100, [{ id: first ? "I-1" : "a/1", severity: first ? "blocker" : "minor", description: "same issue", evidence: "file:2", location: "file:2" }]) };
    },
  });
  const r = await f.start();
  assert.equal(r.status, "paused");
  assert.equal(r.issues[0].severity, "blocker");
  assert.equal(r.issues[0].resolved, false);
  assert.match(r.tasks[0].repairPending, /same issue/);
});

for (const manual of [false, true])
  test(`final repair receives the failed check evidence without an issue list, manual=${manual}`, async (t) => {
    let reviewed = 0;
    const f = setup(t, {
      config: { finalRepairLimit: manual ? 0 : 1 },
      dag: { finalItems: [check("@final", "final")], finalCommand: "all" },
      agent: (c) => {
        if (c.name !== "verify-@final" || reviewed++) return;
        const review = JSON.parse(makeReview(["@final"], 98));
        review.checks[0] = { id: "@final", status: "failed", evidence: "report.md:19 missing field" };
        return { lastSummary: JSON.stringify(review) };
      },
    });
    let r = await f.start();
    if (manual) {
      assert.equal(r.status, "paused");
      assert.doesNotMatch(r.finalTask.lastError, /workspaceFingerprint/);
      r = await f.resume(f.reload().finalTask, { action: "repair" });
    }
    assert.equal(r.status, "completed", r.lastError);
    const call = f.calls.find((c) => c.name.endsWith("final-repair-1"));
    assert.match(call.task, /report.md:19 missing field/);
    assert.doesNotMatch(call.task, /workspaceFingerprint/);
    assert.equal(r.finalRepairs ?? 0, manual ? 0 : 1);
  });

test("repair diagnosis crosses SubagentBridge and HybridSubagentManager to session.prompt intact beyond 8192 bytes", async (t) => {
  const dir = scratch(t);
  const events = new Map();
  const bus = {
    on: (k, fn) => { events.set(k, fn); return () => events.delete(k); },
    emit: (k, e) => events.get(k)?.(e),
  };
  const bridge = new SubagentBridge(bus, () => {});
  bridge.selectSession("s");
  const manager = new HybridSubagentManager({ events: bus });
  Object.assign(manager.config, { artifactsDir: dir, sessionsDir: dir, watchdogEnabled: false });
  bus.on("hybrid-subagents:control", (req) => manager.handleControl(req));
  let received, expected, initial, n = 0;
  const original = structuredClone(scaffold.reviews[0]);
  for (const c of original.checks) c.requirement = scaffold.items.find((i) => i.id === c.id).description;
  original.checks[0].evidence += "x".repeat(10000) + " check-tail";
  original.issues.at(-1).evidence += " issue-tail";
  const f = setup(t, {
    tasks: scaffoldTasks(),
    agent: (c) => {
      if (c.name === "scaffold") {
        const record = { id: c.id, name: c.name, executionId: "initial", status: "completed", role: "worker",
          sandbox: "workspace-write", originSessionTag: manager.parentSessionTag, runner: "in-process", cwd: dir,
          usage: {costUsd: 0, weightedTokens: 30}, updatedAt: Date.now(), supervisorNotes: [], artifactPath: join(dir, "worker.md") };
        initial = record.id;
        manager.children.set(c.id, {
          record, resolvedTools: [], toolTrace: [], touchedFiles: new Set(), timeline: [], silentMailbox: true,
          session: { setActiveToolsByName() {}, async prompt(input) { received = input; manager.children.get(c.id).run.lastAssistant={stopReason:"stop"}; }, getLastAssistantText(){return "fixed";} },
        });
        bus.emit("hybrid-subagents:event", { type: "agent_spawned", agentId: c.id, timestamp: Date.now(), record });
      }
      if (c.name === "verify-scaffold" && !n++) return { lastSummary: JSON.stringify(original) };
    },
    hooks: {
      continueWorker: async ({agentId, message}) => {
        if (agentId !== initial) return {
          id: agentId, status: "completed", usage: { weightedTokens: 60 },
          lastSummary: JSON.stringify({ ...JSON.parse(makeReview(scaffoldIds)), resolved: ["scaffold/1", "scaffold/2", "scaffold/3"] }),
        };
        expected = message;
        const sent = await bridge.sendToSubagent(agentId, message, "followUp", undefined, "initial");
        if (!sent.ok) throw Error(sent.error);
        return bridge.waitForSubagentRunEnd(agentId, AbortSignal.timeout(3000));
      },
    },
  });
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.tasks[0].repairs, 1);
  assert.equal(r.tasks[0].supplements ?? 0, 0);
  assert.ok(Buffer.byteLength(received) > 8192);
  assert.equal(received, expected);
  assertDiagnostic(received, original);
});

test("legacy V3 defect pause rebuilds detailed diagnostics on explicit resume", async (t) => {
  let fixed = false;
  const f = setup(t, {
    config: { maxRejections: 0 },
    tasks: [node("a", { acceptanceCommand: "check" })],
    agent: (c) => {
      if (c.name === "verify-@final") {
        return { lastSummary: JSON.stringify({ ...JSON.parse(makeReview(["a/a"], 98)), resolved: ["a/1"] }) };
      }
      if (c.name === "verify-a") {
        if (fixed) return { lastSummary: makeReview(["a"], 98) };
        const review = JSON.parse(makeReview(["a"], 98));
        review.checks[0] = { id: "a", status: "failed", evidence: "legacy-file:17 missing rule" };
        review.issues = [{ id: "legacy", checkId: "a", severity: "major", description: "旧版问题", evidence: "legacy-file:17" }];
        return { lastSummary: JSON.stringify(review) };
      }
      if (c.name === "a" && c.agentId) {
        assert.match(c.task, /legacy-file:17 missing rule/);
        assert.match(c.task, /旧版问题/);
        fixed = true;
        return { lastSummary: "fixed" };
      }
    },
  });
  const first = await f.start();
  assert.equal(first.status, "paused");
  const file = join(f.dir, "expert-runs", "s.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const task = saved[0].tasks[0];
  task.repairPending = task.lastError;
  task.pause.message += "\n{\"command\":\"check\",\"workspaceFingerprint\":\"old\"}";
  writeFileSync(file, JSON.stringify(saved));
  const restored = f.reload();
  const result = await f.resume(restored.tasks[0], { action: "repair" });
    assert.equal(result.status, "completed", result.lastError);
});



test("V4 hands off the verified 98-point version without another writer or review", async t => {
  const f = interruptedDelivery(t, "unchanged", false);
  const r = await f.start();
  assert.equal(r.status, "completed", r.lastError);
  assert.equal(r.finalTask.confidence, 98);
  assert.equal(r.autonomy.approvals, 1);
  assert.equal(r.autonomy.interventions, 0);
  assert.equal(r.finalTask.reviews.length, 1);
  assert.equal(r.finalRepairs, 1);
  assert.equal(f.calls.at(-1).name, "verify-@final");
  assert.match(r.finalSummary, /两份文档/);
  assert.equal(r.autonomy.minutes, 120);
  assert.equal(r.autonomy.tokenLimit, 5000000);
  assert.equal(r.autonomy.deadline - r.approval.at, 7200000);
  assert.match(r.autonomy.deliveryFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(f.reload().autonomy.deliveryFingerprint, r.autonomy.deliveryFingerprint);
});

test("V4 coordinator answers technical blockers once, stays read-only and reuses the same author", async t => {
  const f = setup(t,{agent(c,o){
    if (c.name === "a" && !c.agentId) o.supervisorNote(c.id, {
      kind:"blocker", category:"technical", message:"额外字段缺省时用什么值？"
    });
    if (c.name === "coordinate-a") {
      assert.equal(c.sandbox,"read-only");
      assert.equal(c.thinking,"medium");
      return {lastSummary: JSON.stringify({action:"answer",answer:"按既有契约沿用默认值 5"})};
    }
  }});
  const r = await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.autonomy.coordinations,1);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(r.tasks[0].rejections,0);
  assert.equal(f.calls[0].id,f.calls[2].id);
  assert.match(f.calls[2].task,/默认值 5/);
  assert.equal(f.calls[3].name,"verify-a");
});

for (const category of ["decision","permission"]) test("V4 user-only boundary " + category, async t => {
  const f = setup(t,{agent(c,o) {
    if (c.name==="a" && !c.agentId) o.supervisorNote(c.id,{kind:"question",category,message:"请确认允许写入吗？"});
  }});
  const r = await f.start();
  assert.equal(r.status,"paused");
  assert.equal(r.tasks[0].question.owner,"user");
  assert.equal(f.calls.length,1);
  const end = await f.resume(r.tasks[0],{answer:"保留原有范围"});
  assert.equal(end.autonomy.interventions,1);
  assert.equal(end.autonomy.approvals,1);
  assert.equal(end.status,"completed");
});

test("V4 structured owner handoff ignores wording and shares only real exported names", async t => {
  const f = setup(t,{
    tasks:[node("domain",{ownedPaths:["src.ts"]}),node("ui",{deps:["domain"]})],
    dag:{finalItems:[check("@final","final")]},
    agent(c,o){
      if (c.name==="domain") writeFileSync(join(c.cwd,"src.ts"),"export const inventory = 'PRIVATE_VALUE';");
      if (c.name==="ui" && !c.agentId) {
        assert.match(c.task,/inventory/);
        assert.doesNotMatch(c.task,/PRIVATE_VALUE/);
        o.supervisorNote(c.id,{kind:"blocker",category:"dependency",message:"约定的名称对不上",ownerTaskId:"domain",location:"src.ts:1",evidence:"export const inventory"});
      }
    }
  });
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.tasks[0].repairs,1);
  assert.equal(r.autonomy.coordinations,0);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(r.tasks[0].reviews.length,2);
});

test("V4 expiring command manifest is repaired by the original owner without a continue message", async t => {
  let removed = false;
  const f = setup(t,{
    tasks:[node("base",{ownedPaths:["package.json"]}),node("client",{deps:["base"],acceptanceCommand:"npm run client"})],
    dag:{finalItems:[check("@final","final")]},
    agent(c){
      if (c.name==="base") writeFileSync(join(c.cwd,"package.json"), JSON.stringify({scripts:{client:"node check.js"}}));
    },
    command(){
      if (!removed) {
        removed=true;
        writeFileSync(join(f.cwd,"package.json"),'{"scripts":{}}');
        return {exitCode:1,output:'Missing script: "client"'};
      }
    }
  });
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(r.tasks[0].repairs,1);
  assert.equal(r.tasks[1].repairs??0,0);
  assert.deepEqual(f.commands,["npm run client","npm run client"]);
});

test("V4 low score gets one independent expert, preserving valid command evidence", async t=>{
  const f=setup(t,{tasks:[node("a",{acceptanceCommand:"test"})],agent(c){
    if (c.name==="verify-a") return {lastSummary:makeReview(["a"],c.thinking==="low"?78:93)};
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  const rev=f.calls.filter(c=>c.role==="reviewer");
  assert.deepEqual(rev.map(c=>c.thinking),["low","low","medium"]);
  assert.equal(rev[0].id,rev[1].id);
  assert.notEqual(rev[1].id,rev[2].id);
  assert.equal(r.tasks[0].rejections,0);
  assert.equal(f.commands.length,1);
});

test("V4 missing evidence goes to original author once with no defect charge",async t=>{
  let reviews=0;
  const f=setup(t,{agent(c){
    if (c.name==="verify-a" && ++reviews<=3) return {lastSummary:JSON.stringify({
      checks:[{id:"a",status:"unknown",evidence:"需要定位导出文件"}],confidence:93,summary:"需补证",issues:[]
    })};
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  const authors=f.calls.filter(c=>c.role==="worker");
  assert.equal(authors.length,2);
  assert.match(authors[1].task,/需要定位导出文件/);
  assert.equal(authors[0].id,authors[1].id);
  assert.equal(r.tasks[0].rejections,0);
});

test("V4 four backoffs, two cooldown probes, no endless session blacklist",async t=>{
  const waits=[];
  const f=setup(t,{hooks:{sleep:async ms=>waits.push(ms)},agent(c){
    if(c.name==="a" && waits.length<6) return {status:"failed",lastError:"502 stream interrupted"};
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.deepEqual(waits.map(v=>Math.round(v/1000)),[3,10,25,60,60,60]);
  assert.deepEqual(r.autonomy.retries,{});
  assert.equal(r.tasks[0].rejections,0);
  assert.equal(new Set(f.calls.filter(c=>c.name==="a").map(c=>c.id)).size,1);
});

test("V4 budget survives a restart and explicit extension counts as human intervention",async t=>{
  const f=setup(t,{config:{runTokenLimit:50},agent(c){if(c.name==="a") return {usage:{weightedTokens:50,costUsd:0.01}};}});
  const r=await f.start();
  assert.equal(r.status,"paused");
  assert.equal(r.tasks[0].pause.reason,"budget");
  assert.equal(f.calls.length,1);
  const paused=f.reload();
  const end=await f.resume(paused.tasks[0],{extendBudget:true});
  assert.equal(end.status,"completed",end.lastError);
  assert.equal(end.autonomy.approvals,1);
  assert.equal(end.autonomy.interventions,1);
  assert.equal(end.totalWeightedTokens,80);
  assert.equal(end.autonomy.tokenLimit,100);
  assert.equal(f.calls[1].name,"verify-a");
});

test("V4 an unknown execution or busy writer is never replaced", async t=>{
  const f=setup(t,{agent(c){
    if (c.name==="verify-a") return {lastSummary:JSON.stringify({...JSON.parse(makeReview(["a"])),checks:[{id:"a",status:"failed",evidence:"bug"}]})};
    if (c.name==="a" && c.agentId) throw Error("HPD execution expired or busy");
  }});
  const r=await f.start();
  assert.equal(r.status,"paused");
  assert.equal(f.calls.filter(c=>c.name==="a"&&!c.agentId).length,1);
  assert.match(r.lastError,/busy/);
});


test("V5 pending plan probes protocol 5, remaining session cap and evidence storage", async t=>{
  let version;
  const f=setup(t,{hooks:{
    checkExpertSupport: async v=>{version=v;},
    getBudget: async()=>({maxTotalTokens:1000,usage:{weightedTokens:20}}),
  }});
  await f.orch.preflight(f.runId);
  assert.equal(version,5);
  assert.equal(f.orch.getRun(f.runId).autonomy.remainingSession,980);
  assert.match(f.orch.getRun(f.runId).autonomy.preflight,/已检查/);
  assert.equal(f.calls.length,0);
});

test("V4 parallel leases and live usage cannot spend the same remaining dispatch capacity", async ()=>{
  const {RunBudget,autonomy}=await load("hpd/autonomy");
  const run={status:"running",autonomy:autonomy({runTokenLimit:120}),totalWeightedTokens:100};
  const budget=new RunBudget(run);
  const lease=budget.acquire();
  assert.equal(run.autonomy.reserved,20);
  assert.throws(()=>budget.acquire(),/在途/);
  run.totalWeightedTokens=120;
  assert.match(lease.check(),/上限/);
  lease.release();
  assert.equal(run.autonomy.reserved,0);
  run.autonomy.deadline=Date.now()-1;
  assert.throws(()=>budget.acquire(),/时间上限/);
});

test("V4 pausing before a deadline-crossing retry does not invoke another model", async t=>{
  const f=setup(t,{config:{runMinutes:5},hooks:{sleep:()=>assert.fail("must not sleep")},
    agent(){return {status:"failed",lastError:"429 Retry-After: 3600"};}});
  const r=await f.start();
  assert.equal(r.status,"paused");
  assert.equal(r.tasks[0].pause.reason,"budget");
  assert.equal(f.calls.length,1);
  assert.equal(r.autonomy.interventions,0);
});

test("V4 cancelled cooldown clears the probe and all reservations",async t=>{
  const waiting=Promise.withResolvers();
  const f=setup(t,{hooks:{sleep:(_,signal)=>new Promise((_,reject)=>{
    waiting.resolve();
    signal.addEventListener("abort",()=>reject(Error("aborted")),{once:true});
  })},agent(){return {status:"failed",lastError:"429"};}});
  assert.ok((await f.orch.executeRun(f.runId)).ok);
  await waiting.promise;
  assert.ok((await f.orch.cancelRun(f.runId)).ok);
  const r=f.orch.getRun(f.runId);
  assert.equal(r.status,"cancelled");
  assert.equal(r.autonomy.reserved,0);
  assert.equal(r.tasks[0].recovery,undefined);
  assert.equal(f.calls.length,1);
});

test("V4 one cooldown probe for two parallel paths, preserved route and live usage accounting", async t=>{
  let waiting=0;
  const f=setup(t,{tasks:[node("a"),node("b")],dag:{finalItems:[check("@final","final")]},
    hooks:{sleep:async()=>{waiting++;}},
    agent(c,o){
      if (c.role==="worker" && !c.agentId) return {status:"failed",lastError:"503 overloaded"};
      o.usageEvent(c.id,{weightedTokens:60,inputTokens:20,cacheReadTokens:80,costUsd:0.2});
      return {usage:{weightedTokens:60,inputTokens:20,cacheReadTokens:80,costUsd:0.2}};
    }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.autonomy.parallelObserved,true);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(waiting,1);
  assert.equal(r.totalWeightedTokens,300);
  assert.equal(r.autonomy.cacheRead,400);
  assert.equal(r.autonomy.reserved,0);
});

test("V4 budget renewal is bound to the author and never counted as human",async t=>{
  const f=setup(t,{agent(c){
    if(c.name==="a"&&!c.agentId) return {status:"budget_paused",runBudget:{used:925,limit:1000,maxAutoRenewals:2,autoRenewals:0}};
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(f.calls[0].id,f.calls[1].id);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(r.autonomy.recoveries,1);
});

test("V4 an attempted escalation cannot grant the coordinator access to other projects", async t=>{
  const f=setup(t,{agent(c,o){
    if(c.name==="a"&&!c.agentId) o.supervisorNote(c.id,{kind:"blocker",category:"technical",message:"需要确认目标文件"});
    if(c.name==="coordinate-a") return {lastSummary:JSON.stringify({action:"repair",ownerTaskId:"a",location:"../secret",evidence:"example",answer:"retry"})};
  }});
  const r=await f.start();
  assert.equal(r.status,"paused");
  assert.equal(r.tasks[0].question.owner,"user");
  assert.equal(f.calls.length,2);
  assert.equal(r.tasks[0].rejections,0);
});

test("V4 a real permission prompt counts and successful local delivery is projected exactly once",async t=>{
  const f=setup(t,{tasks:[node("a",{acceptanceCommand:"check"})],hooks:{
    getExecutionMode:()=>"regular",
    authorizeCommand:async(cmd,signal,onDecision)=>{onDecision();return true;},
    getMessageId:()=>"origin"
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.autonomy.interventions,1);
  const {projectLocalDelivery}=await load("hpd/delivery");
  const messages=[{id:"origin",timestamp:1,role:"user"}];
  projectLocalDelivery(messages,"other",[r]);
  assert.equal(messages.length,1);
  for(let i=0;i<2;i++) projectLocalDelivery(messages,"s",[r]);
  assert.equal(messages.length,2);
  assert.equal(messages[1].blocks[0].text,r.finalSummary);
});


test("V4 five-node unattended run covers a shared contract repair, a final defect and a minor handoff", async t=>{
  let verifies=0;
  const f=setup(t,{
    tasks:[
      node("core",{ownedPaths:["contract.js"]}),
      node("api",{deps:["core"]}),node("screen",{deps:["core"]}),
      node("qa",{deps:["api"]}),node("join",{deps:["screen","qa"]}),
    ],
    config:{finalRepairLimit:1},
    dag:{finalItems:[check("@final","final","both")],finalCommand:"verify"},
    command(){return ++verifies===1 ? {exitCode:1,output:"failed transfer invariant"} : undefined;},
    agent(c,o){
      if(c.name==="core") writeFileSync(join(c.cwd,"contract.js"),"export const BASE = 1");
      if(["api","screen"].includes(c.name)&&!c.agentId)
        o.supervisorNote(c.id,{kind:"blocker",message:"请协调前置契约 contract.js 不匹配"});
      if(c.name==="integration-contract-repair") writeFileSync(join(c.cwd,"contract.js"),"export const BASE = 2");
      if(c.name==="final-repair-1") writeFileSync(join(c.cwd,"qa.txt"),"fixed");
      if(c.name==="verify-@final") return {lastSummary:makeReview(["@final"],98,[deliveryNote])};
    }
  });
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(r.runId,f.runId);
  assert.equal(r.tasks.filter(t=>t.status==="completed").length,5);
  assert.equal(r.autonomy.approvals,1);
  assert.equal(r.autonomy.interventions,0);
  assert.equal(r.autonomy.parallelObserved,true);
  assert.equal(r.autonomy.contractRepairs,1);
  assert.equal(r.finalRepairs,1);
  assert.deepEqual(r.finalTask.commandRecords.map(c=>c.exitCode),[1,0]);
  assert.equal(r.finalTask.confidence,98);
  assert.equal(f.calls.at(-1).name,"verify-@final");
  assert.match(r.finalSummary,/两份文档/);
});

test("V4 a terminal disconnected writer with changes is checked before another write",async t=>{
  const f=setup(t,{tasks:[node("a",{acceptanceCommand:"test"})],agent(c){
    if(c.name==="a") {
      writeFileSync(join(c.cwd,"a.txt"),"saved");
      return {status:"failed",lastError:"ECONNRESET"};
    }
  }});
  const r=await f.start();
  assert.equal(r.status,"completed",r.lastError);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.commands,["test"]);
  assert.equal(r.tasks[0].reviews.length,1);
});

test("V4 two cooldowns exhaust cleanly without code repair or a fallback loop",async t=>{
  const f=setup(t,{hooks:{sleep:async()=>{}},agent(){return {status:"failed",lastError:"stream interrupted"};}});
  const r=await f.start();
  assert.equal(r.status,"paused");
  assert.equal(r.tasks[0].pause.reason,"service");
  assert.equal(f.calls.length,7);
  assert.equal(r.tasks[0].rejections,0);
  assert.equal(r.autonomy.interventions,0);
});
