// Opt-in only. Runs a real paid provider using a temporary Euler data root and PiHost.
import { build } from "esbuild";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { commandDecision, planMatches, resolveAnswers, reviewProposal } from "./expert-live-policy.mjs";
import { REPO_ROOT } from "./helpers.mjs";
const [base, spec, resume, repairPauseId] = process.argv.slice(2);
const interactive = process.env.EULER_LIVE_OPERATOR === "1";
const fullTrial = process.env.EULER_LIVE_FULL === "1";
delete process.env.EULER_LIVE_FULL;
if (fullTrial && (!interactive || resume))
  throw Error("Full trial requires a fresh isolated workspace and explicit operator approval");
if (!base || !spec || !process.env.EULER_ACCEPTANCE_PROVIDER_DIR)
  throw Error("Specify a scratch parent, provider/model, and EULER_ACCEPTANCE_PROVIDER_DIR");
const [provider, ...parts] = spec.split("/"),
  modelId = parts.join("/");
const dir = resume ? resolve(resume) : mkdtempSync(join(resolve(base), "euler-v3-"));
const marker = join(dir, "acceptance.json");
if (resume && (!existsSync(marker) || !dir.startsWith(join(resolve(base), "euler-v3-"))))
  throw Error("Not an acceptance directory");
const cwd = join(dir, "workspace"),
  agentDir = join(dir, "agent");
if (!resume) {
  mkdirSync(cwd);
  mkdirSync(agentDir);
  writeFileSync(marker, JSON.stringify({ spec, startedAt: Date.now() }));
}
if (JSON.parse(readFileSync(marker)).spec !== spec) throw Error("Route changed");
console.log("ISOLATED", dir);
for (const key of ["EULER_HOME", "PI_DESKTOP_HOME", "PI_MEMORY_DIR", "PI_SUBAGENTS_ROOT"]) delete process.env[key];
Object.assign(process.env, {
  PI_RUNTIME_DIR: REPO_ROOT,
  PI_CODING_AGENT_DIR: agentDir,
  EULER_BASE_TEMP: join(dir, "data"),
  PI_SUBAGENTS_WORKTREES_DIR: join(dir, "data", "worktrees"),
  PI_NPM_CACHE: join(dir, "data", "npm-cache"),
  PI_MEMORY_DIR: join(agentDir, "memories"),
});
const outfile = join(dir, "host.mjs");
await build({
  stdin: {
    contents: `export {PiHost} from './src/main/pi-host';export {loadPi} from './src/main/pi-loader';export * from './src/main/runtime-paths';export {SettingsStore} from './src/main/settings-store'`,
    loader: "ts",
    resolveDir: REPO_ROOT,
  },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  tsconfig: join(REPO_ROOT, "tsconfig.node.json"),
  outfile,
  plugins: [
    {
      name: "headless",
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "headless" }));
        b.onLoad({ filter: /.*/, namespace: "headless" }, () => ({
          contents: `export const net={fetch:globalThis.fetch};export const shell={openExternal(){throw Error('No external applications')}}`,
        }));
      },
    },
  ],
});
const { loadPi, PiHost, resolveRuntimePaths, applyRuntimePathsToProcess, SettingsStore } = await import(
  pathToFileURL(outfile)
);
const paths = resolveRuntimePaths();
if (paths.agentDir !== agentDir || paths.userDataDir !== join(dir, "data", "userData") || paths.mode !== "dev")
  throw Error("Isolation check failed");
if (!resume)
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: modelId,
      defaultThinkingLevel: "medium",
      retry: { enabled: false },
    }),
  );
applyRuntimePathsToProcess(paths);
const file = join(agentDir, "models.json");
const configured = JSON.parse(readFileSync(join(process.env.EULER_ACCEPTANCE_PROVIDER_DIR, "models.json"))).providers[
  provider
];
delete process.env.EULER_ACCEPTANCE_PROVIDER_DIR;
const models = configured.models.filter((m) => m.id === modelId);
if (models.length !== 1) throw Error("Provider model unavailable");
writeFileSync(file, JSON.stringify({ providers: { [provider]: { ...configured, models } } }), { mode: 0o600 });
const removeConfig = () => rmSync(file, { force: true });
process.once("exit", removeConfig);
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => { removeConfig(); process.exit(code); });
}
const log = (...data) => {
  const line = JSON.stringify([new Date().toISOString(), ...data]);
  appendFileSync(join(dir, "events.jsonl"), line + "\n");
  console.log(line.slice(0, 800));
};
const loaded = await loadPi(paths),
  store = new SettingsStore(agentDir, paths.userDataDir, paths.cacheDir, cwd);
const route = (thinkingLevel) => ({ provider, modelId, thinkingLevel });
if (!resume)
  store.updateExpertModeConfig({
    expertRoute: route("medium"),
    lightRoute: route("low"),
    reviewerRoute: null,
    gitWorktreeIsolation: false,
    verificationMode: "command_and_review",
  });
let current, last;
// Optional operator channel: one plan approval and replies to explicit questions only.
// No prompt injection, retries or state edits via this channel.
const input = interactive ? createInterface({ input: process.stdin, terminal: false }) : null;
const questions = new Map();
// A restored regular-permission session may ask separately for each approved check.
// Pin the reviewed proposal bytes rather than trusting the mutable run or command prefix.
const reviewedHash = process.env.EULER_LIVE_REVIEWED_SHA256;
delete process.env.EULER_LIVE_REVIEWED_SHA256;
const proposal = resume ? reviewProposal(readFileSync(join(dir, "proposal.json")), reviewedHash) : null;
let reviewed = reviewedHash ? proposal : null;
const reportedQuestions = new Set();
let approve;
input?.on("line", async (line) => {
  try {
    const [op, id, ...words] = line.trim().split(/\s+/);
    if (op === "approve" && approve && current?.status === "pending_approval" && id === current.runId) {
      const accept = approve;
      approve = undefined;
      accept();
      return;
    }
    const answer = words.join(" ").trim();
    if (op !== "answer" || !answer) throw Error("Expected answer <requestId> <response>");
    const request = questions.get(id);
    if (request) {
      const answers = resolveAnswers(request, JSON.parse(answer));
      await host.resolveQuestion(id, { cancelled: false, answers });
      questions.delete(id);
    } else {
      const task = [...(current?.tasks ?? []), current?.finalTask].find((t) =>
        t?.question?.questionId === id && t.question.owner === "user" && t.pause?.action === "answer");
      if (!task) throw Error("No matching open question");
      const result = await host.resumeExpertRun({
        sessionId: current.sessionId, runId: current.runId, taskId: task.id,
        pauseId: task.pause.id, action: "answer", answer,
      });
      if (!result.ok) throw Error(result.error);
    }
    log("operator-answer", id, answer);
  } catch (err) {
    console.error("Operator input refused:", err.message);
  }
});
const noop = () => {};
const host = new PiHost({
  loaded,
  store,
  createUi: (notify) =>
    new Proxy(
      {
        notify,
        theme: { fg: (_, s) => s, bg: (_, s) => s, bold: (s) => s },
        getEditorText: () => "",
        getToolsExpanded: () => false,
      },
      { get: (o, k) => o[k] ?? noop },
    ),
  pickWorkspace: async () => cwd,
  pickAttachments: async () => [],
  attachPaths: async () => [],
  quit: noop,
  push: (event) => {
    if (event.type === "question_requested") {
      if (!interactive) {
        log("unanswered-question", event.request.requestId);
        void host.resolveQuestion(event.request.requestId, { cancelled: true, answers: [] });
        return;
      }
      questions.set(event.request.requestId, event.request);
      log("question", event.request);
    }
    if (event.type === "question_resolved") questions.delete(event.requestId);
    if (event.type === "toast") log(event.type, event.message);
    if (event.type === "approval_requested") {
      const req = event.request;
      const decision = fullTrial ? "deny" : commandDecision(reviewed, current, cwd, req);
      log("command-confirm", req.toolName, req.toolName === "验收命令" ? req.detail : null, decision);
      void host.resolveApproval(req.requestId, decision);
    }
    if (event.type === "chat_message_end")
      log(
        "chat",
        event.message.role,
        event.message.stopReason,
        event.message.errorMessage,
        event.message.text?.slice(-350),
      );
    if (event.type === "subagent_event" && ["run_end", "agent_spawned"].includes(event.event.type)) {
      const r = event.event.record;
      log(event.event.type, r.id, r.name, r.status, r.modelLabel, r.usage, r.lastError);
    }
    if (event.type === "expert_run_updated") {
      current = event.run;
      for (const t of [...current.tasks, current.finalTask]) {
        const q = t?.question;
        if (t?.pause?.action !== "answer" || q?.owner !== "user" || q.answer || reportedQuestions.has(q.questionId)) continue;
        reportedQuestions.add(q.questionId);
        log("worker-question", q.questionId, t.id, q.text);
      }
      const state = JSON.stringify([
        current.runId,
        current.status,
        current.phase,
        current.tasks.map((t) => [t.id, t.status, t.rejections]),
        current.lastError,
        current.finalTask?.status,
        current.finalRepairs,
      ]);
      if (last !== state) {
        log("run", JSON.parse(state));
        last = state;
      }
    }
  },
});
try {
  const boot = await host.bootstrap();
  if (boot.activeWorkspace !== cwd) throw Error("Unexpected workspace");
  if (!resume) {
    await host.setModel(provider, modelId);
    await host.setThinkingLevel("medium");
    await host.setPermissionMode(interactive && !fullTrial ? "regular" : "full");
    await host.setSessionExpertMode(boot.activeSessionId, true);
  }
  log("start", boot.activeSessionId, store.expertMode);
  const text = `请从空目录建成可交付的中文全栈应用「港湾运维台」，供两家企业管理设备与工单。必须有可持久化的本地 SQLite、前后端、登录、角色权限和服务端租户隔离，工单创建、分派、处理、审核及归档全流程，数据概览、设备管理和团队页面，搜索筛选、分页、CSV 导出与网络异常重试，桌面和手机上好用。提供可复现实例、启动与交付文档。验证必须实际构建，真实 API 自动测试覆盖权限/隔离/持久化/生命周期，真实 Chrome 无头浏览器自动操作验证登录、导航、工单、筛选、导出与恢复，并输出桌面和移动端截图（artifacts/desktop.png、artifacts/mobile.png）以及清晰的验证输出。仅用测试数据，临时 SQLite 和随机本地端口，不触碰工作区之外的项目或用户数据，不依赖外部业务服务。机器是 Windows，Node 24 支持 node:sqlite，Chrome 已安装，可用 playwright-core 指向本机 Chrome。可安装必要的 npm 依赖，优先简洁可靠的低依赖方案，无需向我提问，技术方案由你定。请一次提交可执行的 present_expert_plan，至少五个实质开发节点，骨架及共享契约先行，至少两条不同 ownedPaths 的并行开发路径（专家与轻量档均使用），最后一个业务汇聚节点负责接线和真实联调。节点检查仅用本阶段可证明的内容，跨端检查由汇聚或最终验证负责。所有节点至少一个必要检查。finalCommand 必须覆盖完整构建、API 和真实浏览器交互，finalItems 明确上述全局交付要求。验收命令均从根目录执行且能自行退出，使用简单 npm run 或 node 脚本。`;
  if (!resume) {
    const sent = await host.sendPrompt({ text, attachments: [], sessionId: boot.activeSessionId });
    log("sent", sent);
    if (!sent.ok) throw Error(sent.error);
    for (let i = 0; i < 600 && (!current || host.currentSlot.runtime.session.isStreaming); i++) {
      await delay(1000);
      if (i > 8 && !host.currentSlot.runtime.session.isStreaming && !current) break;
    }
    if (!current || current.status !== "pending_approval") throw Error("Planner did not produce an approvable plan");
    if (
      current.tasks.length < 5 ||
      current.isolationMode !== "shared_parallel" ||
      !current.finalCommand ||
      !current.tasks.some((t) => t.deps.length >= 2)
    )
      throw Error("Acceptance plan requirements not met");
    writeFileSync(join(dir, "proposal.json"), JSON.stringify(current, null, 2));
    const commands = [...current.tasks.map((t) => t.acceptanceCommand), current.finalCommand].filter(Boolean);
    log("commands", commands);
    if (
      !interactive && !commands.every((c) =>
        c
          .split(/\s*&&\s*/)
          .every(
            (part) => /^(?:npm (?:run |test|ci|install)|node |npx )[\w ./@:\-=]*$/.test(part) && !part.includes(".."),
          ),
      )
    )
      throw Error("Please inspect proposed command before approval");
  } else {
    if (existsSync(join(dir, "observed.json"))) {
      const previous = JSON.parse(readFileSync(join(dir, "observed.json")));
      writeFileSync(
        join(dir, `observed-${previous.completedAt ?? Date.now()}.json`),
        JSON.stringify(previous, null, 2),
      );
    }
    current = boot.expertRuns.find((r) => r.runId === proposal.runId);
    if (!current || current.status === "completed") throw Error("No resumable run");
    if (boot.activeSessionId !== current.sessionId || !planMatches(proposal, current, cwd))
      throw Error("Resumed session or contract does not match proposal");
    if (current.approval && current.executionMode !== "full" && !reviewed)
      throw Error("Review proposal.json and supply EULER_LIVE_REVIEWED_SHA256 before resuming regular permissions");
  }
  if (current.status === "pending_approval") {
    if (repairPauseId || (resume && !interactive)) throw Error("Inspect proposal.json before approval. Use EULER_LIVE_OPERATOR=1.");
    const pending = structuredClone(current);
    if (interactive) {
      log("await-approval", pending.runId, [...pending.tasks.map(t => t.acceptanceCommand), pending.finalCommand]);
      await new Promise((resolve, reject) => {
        if (input.closed) return reject(Error("Operator input closed"));
        const closed = () => reject(Error("Operator input closed"));
        input.once("close", closed);
        approve = () => { input.off("close", closed); resolve(); };
      });
      if (!planMatches(pending, current, cwd)) throw Error("Plan changed during approval");
      reviewed = pending;
    }
    if (fullTrial) {
      const slot = host.currentSlot;
      log("approval-mode", pending.runId, pending.executionMode, slot.executionMode);
      if (slot.id !== pending.sessionId || slot.executionMode !== "full" || pending.executionMode !== "full")
        throw Error("Session or execution permission changed before approval");
    }
    const approved = await host.executeExpertRun(pending.runId);
    log("approval", approved);
    if (!approved.ok) throw Error(approved.error);
    if (fullTrial) {
      const frozen = host.currentSlot.expert.getRun(pending.runId);
      log("frozen-mode", frozen?.runId, frozen?.executionMode, frozen?.approval?.at);
      if (frozen?.executionMode !== "full" || !frozen.approval) {
        await host.cancelExpertRun(pending.runId);
        throw Error("Full permission was not frozen");
      }
    }
  } else {
    if (
      repairPauseId &&
      (current.finalTask?.pause?.id !== repairPauseId || current.finalTask.pause.reason !== "defect")
    )
      throw Error("Final repair requires the current defect pause ID");
    if (repairPauseId) log("manual-repair", current.runId, repairPauseId);
    const outcome = repairPauseId
      ? await host.resumeExpertRun({
          sessionId: boot.activeSessionId,
          runId: current.runId,
          taskId: "@final",
          pauseId: repairPauseId,
          action: "repair",
        })
      : await host.sendPrompt({ text: "继续", attachments: [], sessionId: boot.activeSessionId });
    log("resume", outcome);
    if (!outcome.ok) throw Error(outcome.error);
  }
  const awaitingAnswer = () => [...current.tasks, current.finalTask].some((t) =>
    t?.pause?.action === "answer" && t.question?.owner === "user" && !t.question.answer);
  while (current.status === "running" || (interactive && !input.closed && current.status === "paused" && awaitingAnswer()))
    await delay(1500);
  await delay(1200);
  for (let i = 0; i < 150 && host.currentSlot.runtime.session.isStreaming; i++) await delay(1000);
  log(
    "end",
    current.runId,
    current.status,
    current.totalWeightedTokens,
    current.totalCostUsd,
    host.currentSlot.runtime.session.getSessionStats()?.tokens,
  );
  writeFileSync(join(dir, "observed.json"), JSON.stringify(current, null, 2));
  if (current.status !== "completed") process.exitCode = 2;
} finally {
  input?.close();
  try { await host.dispose(); } finally { removeConfig(); }
}
