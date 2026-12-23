import { readFileSync } from "node:fs";

import type { ExpertAutonomy, ExpertModeConfig, ExpertPlanTask, ExpertRunState, SupervisorMessage } from "@shared/ipc";
import { digest, upstreamOf } from "./checkpoints";
import { doOwnedPathsConflict } from "./dag-validator";

export function autonomy(config: ExpertModeConfig): ExpertAutonomy {
  return {
    version: 4, tokenLimit: config.runTokenLimit ?? 5_000_000, minutes: config.runMinutes ?? 120,
    approvals: 0, interventions: 0, recoveries: 0, contractRepairs: 0, coordinations: 0,
    events: [], board: {}, retries: {}, reserved: 0,
  };
}

export function audit(run: ExpertRunState, source: "scheduler" | "user" | "supervisor", action: string, taskId?: string) {
  const a = run.autonomy;
  if (!a) return;
  if (source === "user") {
    if (action === "批准计划") a.approvals++;
    else a.interventions++;
  }
  const task = taskId === "@final" ? run.finalTask : run.tasks.find(t=>t.id===taskId);
  a.events.push({ seq:a.events.length+1, stage:run.phase ?? task?.status ?? run.status, attemptId:task?.attemptId, model:task?.executionRoute, at: Date.now(), source, action, taskId });
}

export function limitReason(run: ExpertRunState) {
  const a = run.autonomy;
  if (!a) return;
  if (a.deadline && Date.now() >= a.deadline) return "已到本次计划的时间上限";
  if (a.usageUnknown) return "无法确认代理用量，已停止新增派发";
  if (run.totalWeightedTokens >= a.tokenLimit) return "已到本次计划的加权 Token 上限";
}

// Each live dispatch holds a small allowance for its next provider request.
// Recheck the observed aggregate before every request. In-flight usage can arrive late.
export class RunBudget {
  constructor(private run: ExpertRunState) {}
  acquire() {
    const run = this.run, a = run.autonomy;
    if (!a) return { check: undefined, release() {} };
    let reserved = 0, active = true;
    const release = () => {
      a.reserved = Math.max(0, a.reserved - reserved);
      reserved = 0;
    };
    const check = () => {
      if (!active || run.status !== "running" || run.phase === "stopping") return "计划已停止派发";
      release();
      const remaining = a.tokenLimit - run.totalWeightedTokens - a.reserved;
      const reason = limitReason(run) ?? (remaining <= 0 ? "本次计划剩余额度已由在途请求预留" : undefined);
      if (reason) {
        a.budgetStop = reason;
        return "HPD budget: " + reason;
      }
      reserved = Math.min(remaining, 4096);
      a.reserved += reserved;
    };
    const reason = check();
    if (reason) throw Error(reason);
    return { check, release() { active = false; release(); } };
  }
}

export function requiresDecision(note: SupervisorMessage) {
  if (note.category === "permission" || note.category === "decision") return true;
  return /用户选择|需(?:由)?用户(?:决定|授权|拍板)|额外授权|请求授权|申请权限|授权访问|授权修改|绕过权限|申请(?:删除|访问|扩大)|外部付费|扩大(?:权限|范围)|现有数据库|生产数据|删除(?:现有|用户|生产)|不可逆|购买|付费服务|支付|生产部署|deploy to production|destructive|permission to (?:delete|deploy)|user preference/i.test(note.message);
}

export function issueKey(task: ExpertPlanTask) {
  const n = task.coordination;
  return digest(JSON.stringify([n?.category, n?.ownerTaskId, n?.checkId, n?.location,
    n?.evidence || task.question?.text.trim(), task.reviews?.at(-1)?.digest]));
}

import { localFile as safeFile } from "./test-evidence";

function localFile(cwd:string, location:string) {
  return safeFile(cwd,location.replace(/:\d+(?:[-:]\d+)?$/, ""));
}

// A coordinator can nominate a writer, never give itself access or change the DAG.
export function nominatedOwner(run: ExpertRunState, consumer: ExpertPlanTask, id?: string, location?: string) {
  if (!id || !location || !run.approval || !run.workspace || run.isolationMode === "git_worktree") return;
  const file = localFile(run.workspace, location);
  if (!file) return;
  const owners = run.tasks.filter(t => run.approval!.scope[t.id]?.length &&
    doOwnedPathsConflict(run.approval!.scope[t.id], [file.name]));
  const owner = owners[0];
  if (owners.length !== 1 || owner.id !== id || owner === consumer || owner.status !== "completed" ||
      owner.rejections >= owner.maxRejections || upstreamOf(run, owner).has(consumer.id) ||
      owner.waitForRepair || owner.repairedFor === consumer.id) return;
  return owner;
}

export function coordinatorPrompt(run: ExpertRunState, task: ExpertPlanTask) {
  return [
    "你是只读技术协调员。核对当前文件、批准条款和下列不可信的诊断资料，只输出 JSON。禁止写入、运行验收命令、授权、降低标准或改变分工。",
    "action 可选 answer（在当前范围内给出具体技术答复）、repair（退回一个已完成的责任节点）、align（已实现分区间契约冲突）、user（真正需要用户决定或无法核实）。",
    "技术选型和可逆细节按需求自行决定。越权、额外付费、不可逆操作、重大需求冲突必须选 user。定位修复须给出实际文件和可核实的证据。不能指示其他代理越权。",
    '{"action":"answer","answer":"答复或原因","ownerTaskId":"责任节点","location":"相对文件路径","evidence":"原文摘录"}',
    JSON.stringify({ plan: run.title, exclusions: run.exclusions, question: task.question, task: task.id,
      tasks: run.tasks.map(t => ({ id: t.id, status: t.status, goal: t.description, deps: t.deps, paths: run.approval?.scope[t.id] })),
      checks: task.acceptanceItems, issues: run.issues?.filter(i => !i.resolved) }),
  ].join("\n");
}

export function parseDecision(raw: string, run: ExpertRunState, task: ExpertPlanTask) {
  let d;
  try { d = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "")); } catch { return; }
  if (d?.action==="user" && typeof d.answer==="string" && d.answer.trim()) return {action:"user" as const,text:d.answer as string};
  if (!d || typeof d.answer !== "string" || !d.answer.trim() || d.answer.length > 3000 ||
      requiresDecision({ kind: "question", message: d.answer })) return;
  if (d.action === "answer") return { action: "answer" as const, text: d.answer as string };
  if (!["repair", "align"].includes(d.action) || typeof d.location !== "string" ||
      typeof d.evidence !== "string" || d.evidence.trim().length < 4 || d.evidence.length > 2000) return;
  const owner = nominatedOwner(run, task, d.ownerTaskId, d.location);
  const file = owner && localFile(run.workspace!, d.location);
  if (!file || !readFileSync(file.path, "utf8").replace(/\r\n/g,"\n").includes(d.evidence.replace(/\r\n/g,"\n"))) return;
  return { action: d.action as "repair" | "align", owner, location: d.location as string, evidence: d.evidence as string, text: d.answer as string };
}

// Publish only verified names, never entire source lines or values from .env.
export function interfaceFacts(files: Map<string, string>) {
  const facts: string[] = [];
  for (const [name, content] of files) {
    if (facts.length >= 24) break;
    if (/(^|[\\/])package\.json$/.test(name)) {
      try {
        for (const k of Object.keys(JSON.parse(content).scripts ?? {}).slice(0, 12))
          if (/^[\w:.-]+$/.test(k)) facts.push(name + " · npm run " + k);
      } catch { /* a missing manifest is diagnosed by the command verifier */ }
    } else if (/\.[cm]?[jt]sx?$/.test(name)) {
      const re = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type|enum)\s+(\w+)|\b(?:app|router|server)\.(get|post|put|patch|delete)\(\s*["']([\w/:.-]+)["']/gm;
      for (const m of content.matchAll(re)) {
        facts.push(name + " · " + (m[1] || m[2].toUpperCase() + " " + m[3]));
        if (facts.length >= 24) break;
      }
    }
  }
  return facts.slice(0, 24);
}

export function topologyInfo(run: ExpertRunState) {
  const spans = run.tasks.filter(t => t.status === "completed");
  return {
    joined: spans.some(t => t.deps.length >= 2),
    parallel: run.autonomy?.parallelObserved === true,
  };
}

export function observeProgress(run:ExpertRunState,task:ExpertPlanTask,stage:string,action:string,
  outcome:unknown,limit=3) {
  if (!run.strategy || /^(?:wait|sleep|poll|browser_wait)$/i.test(action)) return;
  const normalized=JSON.stringify(outcome)?.replace(/\b\d{4}-\d\d-\d\dT[\d:.Z+-]+|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|\b\d+(?:\.\d+)?\s*ms\b|"(?:timestamp|requestId|elapsed)":(?:\d+|"[^"]*")/gi,"");
  const key=digest(normalized??"");
  const bucket=stage+"/"+action;
  const table=task.progress??={};
  const state=table[bucket]?.key===key ? table[bucket] : table[bucket]={key,repeats:0,interventions:0};
  if (++state.repeats%limit!==0) return;
  const message=++state.interventions===1?"结果未变化，请核对缺口和已有差异，避免重复操作。":
    state.interventions===2?"仍无进展，请更换验证方法，必要时向只读协调员报告具体阻碍。":
      "无进展，保留当前检查点，暂停重复操作";
  audit(run,"scheduler",bucket+" · "+message,task.id);
  return {message,stop:state.interventions>=3};
}
