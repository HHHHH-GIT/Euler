import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { REPO_ROOT, importTs, makeTempDir } from "./helpers.mjs";
const load = (f) => importTs(join(REPO_ROOT, "src/main", f + ".ts"));
const { ExpertOrchestrator } = await load("hpd/orchestrator");
const { scoreReview, verifyExpertTask, runVerificationCommand } = await load("hpd/verifier");
const { SettingsStore, DEFAULT_EXPERT_MODE_CONFIG: defaults } = await load("settings-store");
const { recordIssues } = await load("hpd/evidence");
const check = { id: "AC-01", required: true, description: "功能正常", evidence: "实际检查" };
const issue = {
  id: "I1",
  severity: "minor",
  checkId: "AC-01",
  location: "a.txt",
  description: "遗留",
  evidence: "文件内容",
};
const review = (options = {}) =>
  JSON.stringify({
    confidence: 80,
    summary: "checked",
    checks: [{ id: "AC-01", status: "passed", evidence: "verified" }],
    issues: [],
    ...options,
  });
const task = {
  id: "one",
  pathId: "main",
  title: "实现",
  deps: [],
  ownedPaths: ["a.txt"],
  acceptanceItems: [check],
};
const temp = (t) => {
  const tmp = makeTempDir("euler-v2");
  t.after(() => tmp.cleanup());
  return tmp.dir;
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
function fixture(t, { id = "a", tasks = [task], config = {}, respond, gitRepo = false, ...hooks } = {}) {
  const dir = temp(t),
    cwd = join(dir, "ws");
  mkdirSync(cwd);
  if (gitRepo) {
    git(cwd, "init", "-q");
    git(cwd, "config", "user.name", "Test");
    git(cwd, "config", "user.email", "test@example.com");
    git(cwd, "commit", "--allow-empty", "-qm", "base");
  }
  const calls = [],
    counts = new Map(),
    agents = new Map(),
    done = Promise.withResolvers();
  const invoke = async (opts) => {
    const agentId = opts.agentId ?? `agent${agents.size}`;
    const info = agents.get(agentId) ?? opts;
    agents.set(agentId, info);
    opts.onStarted?.(agentId);
    const count = (counts.get(agentId) ?? 0) + 1;
    counts.set(agentId, count);
    const call = { ...info, ...opts, agentId, count };
    calls.push(call);
    const lastSummary = (await respond?.(call)) ?? (info.role === "reviewer" ? review() : "done");
    return {
      id: agentId,
      status: "completed",
      lastSummary,
      usage: { weightedTokens: 10 * count, costUsd: count },
    };
  };
  const settings = {
    ...defaults,
    lightRoute: { provider: "mock", modelId: "mini" },
    expertRoute: { provider: "mock", modelId: "pro" },
    ...config,
  };
  const orch = new ExpertOrchestrator(dir, {
    getConfig: () => settings,
    getWorkspaceCwd: () => cwd,
    getWorktreesBaseDir: () => join(dir, "trees"),
    readReview: (record) => record.lastSummary, // Untruncated mock output only.
    getActiveSessionModel: () => null,
    spawnWorker: invoke,
    continueWorker: invoke,
    stopWorker: async () => {},
    onRunUpdated: () => {},
    onRunFinished: done.resolve,
    ...hooks,
  });
  const plan = {
    sessionId: id,
    title: "test",
    summary: "deliver",
    markdown: "# test",
    executionMode: "full",
    dag: {
      tasks,
      paths: [...new Set(tasks.map((t) => t.pathId))].map((id) => ({ id, name: id, tier: "expert" })),
      finalItems: [check],
    },
  };
  const created = orch.createPendingPlan(plan);
  assert.ok(created.ok, JSON.stringify(created.errors));
  const runId = created.run.runId;
  return {
    orch,
    plan,
    calls,
    cwd,
    settings,
    runId,
    start: async () => assert.ok((await orch.executeRun(runId)).ok),
    finished: done.promise,
  };
}
test("renderer prohibits decorative AI icons and effects", () => {
  const root = join(REPO_ROOT, "src/renderer");
  for (const path of readdirSync(root, { recursive: true }).filter((p) => /\.(tsx?|css|svg)$/.test(p)))
    assert.doesNotMatch(
      readFileSync(join(root, path), "utf8"),
      /\b(?:Sparkles?|Wand2?|WandSparkles|Star|Stars|MagicWand)\b|✨|✦|euler-expert-composer|euler-dag-pulse/,
      path,
    );
});
test("79/80/81 and required evidence, failed checks or blockers override score", () => {
  for (const n of [79, 80, 81])
    assert.equal(scoreReview(review({ confidence: n }), task, 80).verdict, n >= 80 ? "ACCEPT" : "REJECT");
  for (const options of [
    { checks: [] },
    { checks: [{ id: "AC-01", status: "passed", evidence: "" }] },
    { checks: [{ id: "AC-01", status: "failed", evidence: "failure" }] },
    { issues: [{ ...issue, severity: "blocker" }] },
  ])
    assert.equal(scoreReview(review({ ...options, confidence: 100 }), task, 80).verdict, "REJECT");
});
test("hard command gates, review after success and bounded evidence retries", async () => {
  for (const [exitCode, answer, expected, calls] of [
    [1, review(), "REJECT", 0],
    [0, review(), "ACCEPT", 1],
    [0, "bad", "REJECT", 2],
    [0, review({ confidence: 79 }), "REJECT", 2],
  ]) {
    let n = 0;
    const result = await verifyExpertTask({
      task: { ...task, acceptanceCommand: "test" },
      verificationMode: "command_and_review",
      workerSummary: "",
      runCommand: async () => ({ exitCode, output: "result" }),
      runReviewer: async () => {
        n++;
        return answer;
      },
    });
    assert.equal(result.verdict, expected);
    assert.equal(n, calls);
    if (n === 2) assert.equal(result.pause, true);
  }
});
test(
  "three reviews use one read-only agent, delta usage and no redundant final review",
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t, {
      respond: ({ role, count }) =>
        role === "reviewer" && count < 3
          ? review({ checks: [{ id: "AC-01", status: "failed", evidence: "retry" }] })
          : undefined,
    });
    await f.start();
    const run = await f.finished;
    assert.equal(run.status, "completed", run.lastError);
    const reviews = f.calls.filter((c) => c.role === "reviewer");
    assert.equal(reviews.length, 3);
    assert.equal(new Set(reviews.map((c) => c.agentId)).size, 1);
    assert.equal(reviews[0].model, "mock/mini");
    assert.equal(reviews[0].sandbox, "read-only");
    assert.equal(run.totalWeightedTokens, 60);
    assert.equal(run.totalCostUsd, 6);
  },
);
test("deferred issues deduplicate, repair then independent expert review", { timeout: 5000 }, async (t) => {
  const f = fixture(t, {
    respond: ({ name }) =>
      name === "verify-one"
        ? review({ issues: [issue, { ...issue, id: "I2" }] })
        : name === "verify-@final"
          ? review({ resolved: ["one/1"] })
          : undefined,
  });
  await f.start();
  const run = await f.finished;
  assert.equal(run.status, "completed");
  assert.equal(run.issues.length, 1);
  assert.ok(run.issues[0].resolved);
  assert.deepEqual(
    f.calls.slice(-2).map((c) => [c.model, c.sandbox]),
    [
      ["mock/pro", "workspace-write"],
      ["mock/pro", "read-only"],
    ],
  );
  recordIssues(run, "one", { issues: [issue] });
  assert.equal(run.issues.length, 1);
  assert.equal(run.issues[0].resolved, false);
});
test(
  "legacy default and per-session overrides persist, A and C execute with separate snapshots",
  { timeout: 6000 },
  async (t) => {
    const dir = temp(t);
    writeFileSync(join(dir, "prefs.json"), JSON.stringify({ expertMode: { enabled: true } }));
    const store = new SettingsStore(dir, dir, dir, dir);
    assert.equal(store.expertMode.defaultEnabled, true);
    for (const id of ["a", "b", "c"]) store.setSessionMode(id, id !== "b");
    const restored = new SettingsStore(dir, dir, dir, dir);
    assert.deepEqual(
      ["a", "b", "c"].map((id) => restored.sessionMode(id)),
      [true, false, true],
    );
    const gate = Promise.withResolvers();
    const fixtures = ["a", "c"].map((id) =>
      fixture(t, {
        id,
        respond: async () => {
          await gate.promise;
        },
      }),
    );
    await Promise.all(fixtures.map((f) => f.start()));
    for (const f of fixtures) {
      assert.ok(f.orch.hasActiveRunningRun());
      f.settings.reviewThreshold = 99;
    }
    gate.resolve();
    const runs = await Promise.all(fixtures.map((f) => f.finished));
    assert.deepEqual(
      runs.map((r) => [r.sessionId, r.status, r.executionConfig.reviewThreshold]),
      [
        ["a", "completed", 80],
        ["c", "completed", 80],
      ],
    );
  },
);
for (const phase of ["worker", "reviewer", "command", "repair"])
  test(`stop waits for ${phase} and ignores late completion`, { timeout: 6000 }, async (t) => {
    const ready = Promise.withResolvers(),
      stopped = [];
    const wait = (signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve("late"), { once: true });
        ready.resolve();
      });
    const f = fixture(t, {
      tasks: [{ ...task, acceptanceCommand: "check" }],
      stopWorker: async (id) => {
        stopped.push(id);
      },
      runCommand: async (cmd, cwd, sig) => {
        if (phase === "command") await wait(sig);
        return { exitCode: 0, output: "ok" };
      },
      respond: ({ role, signal, name }) => {
        if (phase === role || (phase === "repair" && name.startsWith("final-repair"))) return wait(signal);
        if (phase === "repair" && role === "reviewer") return review({ issues: [issue] });
      },
    });
    await f.start();
    await ready.promise;
    assert.ok((await f.orch.cancelRun(f.runId)).ok);
    assert.equal(f.orch.getRun(f.runId).status, "cancelled");
    assert.equal(stopped.length, phase === "command" ? 0 : 1);
    assert.ok(!f.orch.hasActiveRunningRun());
  });
test("real command process closes before cancellation resolves", { timeout: 10000 }, async (t) => {
  const controller = new AbortController();
  const command = runVerificationCommand('node -e "setTimeout(()=>{},20000)"', temp(t), controller.signal);
  setTimeout(() => controller.abort(), 300);
  assert.equal((await command).exitCode, 130);
});
test("failed final review in real Git leaves HEAD, files and user edits intact", { timeout: 30000 }, async (t) => {
  const f = fixture(t, {
    gitRepo: true,
    config: { finalRepairLimit: 0 },
    tasks: [task, { ...task, id: "two", pathId: "other", ownedPaths: ["b.txt"] }],
    respond: ({ role, name, cwd, count }) => {
      if (role === "worker") writeFileSync(join(cwd, name === "main" ? "a.txt" : "b.txt"), String(count));
      if (name === "verify-@final") {
        writeFileSync(join(f.cwd, "local.txt"), "user");
        return review({ issues: [{ ...issue, severity: "blocker" }] });
      }
    },
  });
  const before = git(f.cwd, "rev-parse", "HEAD");
  await f.start();
  const run = await f.finished;
  assert.equal(run.isolationMode, "git_worktree");
  assert.equal(run.status, "paused", run.lastError);
  assert.equal(git(f.cwd, "rev-parse", "HEAD"), before);
  assert.equal(existsSync(join(f.cwd, "a.txt")), false);
  assert.equal(readFileSync(join(f.cwd, "local.txt"), "utf8"), "user");
});
test(
  "Git retry reviews the same integrated repairs and applies only after acceptance",
  { timeout: 40000 },
  async (t) => {
    const resumed = Promise.withResolvers();
    let resumedRun = false;
    const f = fixture(t, {
      gitRepo: true,
      config: { finalRepairLimit: 1, autoCleanupWorktrees: true },
      tasks: [task, { ...task, id: "two", pathId: "other", ownedPaths: ["b.txt"] }],
      respond: ({ name, cwd, task: prompt }) => {
        if (name === "main" || name === "other")
          writeFileSync(join(cwd, name === "main" ? "a.txt" : "b.txt"), name);
        if (name === "verify-one") return review({ issues: [issue] });
        if (name === "final-repair-1") writeFileSync(join(cwd, "repair.txt"), "fixed");
        if (name === "verify-@final") {
          if (!resumedRun) return "invalid";
          resumed.resolve({ cwd, prompt, content: readFileSync(join(cwd, "repair.txt"), "utf8") });
          return review({ resolved: ["one/1"] });
        }
      },
    });
    const head = git(f.cwd, "rev-parse", "HEAD");
    await f.start();
    const paused = await f.finished;
    assert.equal(paused.status, "paused", paused.lastError);
    assert.equal(paused.finalRepairs, 1);
    assert.equal(git(f.cwd, "status", "--porcelain"), "");
    assert.equal((await f.orch.retryTask(f.runId, "one")).ok, false);
    await new Promise((resolve) => setImmediate(resolve));
    resumedRun = true;
    assert.equal((await f.orch.executeRun(f.runId)).ok, false);
    assert.ok((await f.orch.resumeExpertRun({
      sessionId: paused.sessionId, runId: f.runId, taskId: "@final",
      pauseId: paused.finalTask.pause.id, action: paused.finalTask.pause.action,
    })).ok);
    while (f.orch.hasActiveRunningRun()) await new Promise((resolve) => setTimeout(resolve, 15));
    const run = f.orch.getRun(f.runId);
    assert.equal(run.status, "completed", run.lastError);
    const result = await resumed.promise;
    assert.equal(result.cwd, paused.integrationWorktree.worktreePath);
    assert.equal(result.content, "fixed");
    assert.match(result.prompt, /repair.txt/);
    assert.equal(f.calls.filter((c) => c.name.startsWith("final-repair")).length, 1);
    assert.equal(git(f.cwd, "rev-parse", "HEAD"), head);
    for (const name of ["a.txt", "b.txt", "repair.txt"]) assert.ok(existsSync(join(f.cwd, name)));
    assert.equal(git(f.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  },
);

test("approval freezes permissions and reviewer thinking from matching selected route", async (t) => {
  let approvals = 0;
  const f = fixture(t, {
    config: {
      reviewerRoute: { provider: "mock", modelId: "pro" },
      expertRoute: { provider: "mock", modelId: "pro", thinkingLevel: "high" },
    },
    getExecutionMode: () => "regular",
    authorizeCommand: async () => {
      approvals++;
      return true;
    },
    tasks: [{ ...task, acceptanceCommand: "check" }],
    runCommand: async () => ({ exitCode: 0, output: "passed" }),
  });
  await f.start();
  const run = await f.finished;
  assert.equal(run.status, "completed");
  assert.equal(approvals, 1);
  assert.equal(run.executionMode, "regular");
  const reviewer = f.calls.find((c) => c.role === "reviewer");
  assert.equal(reviewer.model, "mock/pro");
  assert.equal(reviewer.thinking, "high");
});
test("review only skips commands and command only skips reviews", async (t) => {
  for (const verificationMode of ["review_only", "command_only"]) {
    let commands = 0;
    const f = fixture(t, {
      config: { verificationMode },
      tasks: [{ ...task, acceptanceCommand: "check" }],
      runCommand: async () => {
        commands++;
        return { exitCode: 0, output: "ok" };
      },
    });
    await f.start();
    const run = await f.finished;
    assert.equal(run.status, "completed");
    assert.equal(commands, verificationMode === "command_only" ? 1 : 0);
    assert.equal(f.calls.filter((c) => c.role === "reviewer").length, verificationMode === "review_only" ? 1 : 0);
  }
});

test("B06 invalid JSON twice allows one independent read-only adjudication",async()=>{
  const calls=[];
  const result=await verifyExpertTask({task,verificationMode:"review_only",cwd:".",workerSummary:"done",
    diffText:"",allowArbitration:true,runReviewer:async(prompt,_signal,_followUp,arbitrate)=>{
      calls.push(!!arbitrate);
      return arbitrate?review({confidence:98}):"{bad";
    }});
  assert.deepEqual(calls,[false,false,true]);
  assert.equal(result.verdict,"ACCEPT",result.summary);
});
test("B03 actual Node empty discovery is evidence missing, not a successful test",async t=>{
  const temp=makeTempDir("real-zero");
  t.after(temp.cleanup);
  // Node's parent test runner sets NODE_TEST_CONTEXT, which suppresses recursive discovery.
  writeFileSync(join(temp.dir,"discover.cjs"),"delete process.env.NODE_TEST_CONTEXT; require('node:child_process').execFileSync(process.execPath,['--test','--test-reporter=tap'],{stdio:'inherit'});");
  const result=await verifyExpertTask({task:{...task,acceptanceCommand:"node discover.cjs",testPolicy:{format:"node"}},
    verificationMode:"command_only",cwd:temp.dir,workerSummary:"",diffText:""});
  assert.equal(result.missingTests,true,result.summary);
  assert.equal(result.verdict,"REJECT");
  assert.match(result.summary,/实际执行 0/);
});

test("B14 real conflict stays in integration worktree and a user edit prevents application", {timeout:30000},async t=>{
 const tasks=["left","right"].map(id=>({...task,id,pathId:id}));
 let conflicts=0;
 const f=fixture(t,{gitRepo:true,tasks,config:{gitWorktreeIsolation:true,maxConcurrentPaths:2},
   respond({name,role,cwd}){
     if(role==="worker"){
       const file=join(cwd,"a.txt");
       if(name.endsWith("join-resolver")){
         assert.match(readFileSync(file,"utf8"),/<<<<<<<[\s\S]*>>>>>>>/);
         conflicts++;
         writeFileSync(file,"combined\n");
       }else writeFileSync(file,name+"\n");
     } else if(name==="verify-@final"){
       assert.equal(readFileSync(join(cwd,"a.txt"),"utf8"),"combined\n");
       writeFileSync(join(f.cwd,"a.txt"),"user edit\n");
     }
   }});
 const head=git(f.cwd,"rev-parse","HEAD");
 await f.start();
 const run=await f.finished;
 assert.equal(conflicts,1,run.lastError);
 assert.equal(run.status,"paused",run.lastError);
 assert.match(run.lastError,/基线已改变/);
 assert.equal(readFileSync(join(f.cwd,"a.txt"),"utf8"),"user edit\n");
 assert.equal(git(f.cwd,"rev-parse","HEAD"),head);
});
test("A07 manual tier change updates saved Markdown and freezes the effective route",async t=>{
 const f=fixture(t);
 const changed=f.orch.updatePathTier(f.runId,"main","light");
 assert.equal(changed.ok,true);
 assert.equal(changed.run.markdown,readFileSync(changed.run.filePath,"utf8"));
 assert.match(changed.run.markdown,/main · light/);
 f.settings.lightRoute.modelId="drift";
 await f.start();
 const run=await f.finished;
 assert.equal(run.status,"completed",run.lastError);
 assert.equal(f.calls[0].model,"mock/mini");
 assert.equal(f.orch.updatePathTier(f.runId,"main","expert").ok,false);
});
for(const phase of ["coordination","arbitration","final review","application"])test("B12 stop during "+phase,{timeout:30000},async t=>{
 const ready=Promise.withResolvers();
 const hold=signal=>new Promise(resolve=>{ready.resolve();signal.addEventListener("abort",()=>resolve("late"),{once:true});});
 const multi=["final review","application"].includes(phase);
 let cancellation;
 const f=fixture(t,{gitRepo:phase==="application",tasks:multi?[task,{...task,id:"two",pathId:"second",ownedPaths:["b.txt"]}]:[task],
   config:{gitWorktreeIsolation:true},
   onRunUpdated(run){
     if(phase==="application"&&run.phase==="applying"){
       cancellation=f.orch.cancelRun(f.runId);
       ready.resolve();
     }
   },
   respond({role,agentId,signal,name,cwd}){
     if(role==="worker"&&phase==="application")writeFileSync(join(cwd,name+".txt"),"draft");
     if(phase==="coordination"&&role==="worker")f.orch.supervisorNote(agentId,{kind:"question",category:"technical",message:"选用哪个可逆方案？"});
     if(role==="reviewer"&&phase==="arbitration"){
       if(f.calls.filter(c=>c.role==="reviewer").length<3)return review({confidence:30});
       return hold(signal);
     }
     if(phase==="coordination"&&name.startsWith("coordinate-")||phase==="final review"&&name==="verify-@final")return hold(signal);
   }});
 await f.start();await ready.promise;
 assert.ok((await(cancellation??f.orch.cancelRun(f.runId))).ok);
 const run=f.orch.getRun(f.runId);
 assert.equal(run.status,"cancelled");
 assert.equal(run.autonomy.reserved,0);
 assert.equal(run.finalSummary,undefined);
 if(phase==="application")assert.equal(existsSync(join(f.cwd,"main.txt")),false);
});

test("A12 application exit checkpoints work without recording a user stop or replaying on read",async t=>{
  const started=Promise.withResolvers();
  const f=fixture(t,{respond:({signal})=>new Promise(resolve=>{
    started.resolve();
    signal.addEventListener("abort",()=>resolve("late"),{once:true});
  })});
  await f.start();await started.promise;
  assert.ok((await f.orch.cancelRun(f.runId,true)).ok);
  const saved=f.orch.loadSession("a")[0];
  assert.equal(saved.status,"paused");
  assert.equal(saved.tasks[0].pause.reason,"interrupted");
  assert.equal(saved.runId,f.runId);
  assert.equal(saved.autonomy.interventions,0);
  assert.equal(f.calls.length,1);
});
