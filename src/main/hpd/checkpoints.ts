import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AcceptanceItem, ExpertModeConfig, ExpertPlanTask, ExpertRunState, VerificationStage } from "@shared/ipc";

export function partitionContract(
  tasks: ExpertPlanTask[],
  final: AcceptanceItem[],
  finalCommand: string | undefined,
  mode: ExpertModeConfig["verificationMode"],
) {
  const errors: string[] = [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const groups = new Map(tasks.map((t) => [t.id, [] as AcceptanceItem[]]));
  const finalItems: AcceptanceItem[] = [];
  const add = (item: AcceptanceItem, origin?: ExpertPlanTask) => {
    const stage = item.stage ?? (origin ? "node" : "final");
    const target = stage === "integration" && item.evidenceTaskId ? byId.get(item.evidenceTaskId) : origin;
    const dest = stage === "final" ? finalItems : target && groups.get(target.id);
    if (!dest || (!origin && stage !== "final") || (item.evidenceTaskId && !byId.has(item.evidenceTaskId))) {
      errors.push(`${item.id} 的验证阶段或证据节点无效`);
      return;
    }
    const command =
      stage === "final"
        ? finalCommand || (mode === "command_only" && tasks.every((t) => t.acceptanceCommand) ? "all" : undefined)
        : target?.acceptanceCommand;
    if (
      stage === "final" &&
      mode === "command_only" &&
      !finalCommand &&
      !tasks.some((t) =>
        t.acceptanceItems?.some(
          (i) => i.description === item.description && i.evidence === item.evidence && i.required,
        ),
      )
    ) {
      errors.push(`${item.id} 新的交付条件必须提供独立的最终命令`);
    }
    const evidenceSource =
      item.evidenceSource ??
      (mode === "command_only" ? "command" : mode === "review_only" || !command ? "review" : "both");
    if (
      !["command", "review", "both"].includes(evidenceSource) ||
      (evidenceSource !== "review" && (!command || mode === "review_only")) ||
      (evidenceSource !== "command" && mode === "command_only")
    ) {
      errors.push(`${origin?.id ?? "final"}/${item.id} 证据来源 ${evidenceSource} 与命令或验收模式不符`);
    }
    const id = origin && (target !== origin || stage === "final") ? `${origin.id}/${item.id}` : item.id;
    if (dest.some((i) => i.id === id)) errors.push(`重复验收项 ${id}`);
    dest.push({ ...item, id, stage, evidenceSource, originTaskId: origin?.id });
  };
  for (const item of final) add(item);
  for (const t of tasks) for (const item of t.acceptanceItems ?? []) add(item, t);
  for (const t of tasks) {
    t.acceptanceItems = groups.get(t.id)!;
    if (!t.acceptanceItems.some((i) => i.required)) errors.push(`${t.id} 至少需要一项本地可验证的必要检查`);
  }
  return { errors, finalItems };
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export function saveEvidence(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return digest(content);
}
export function evidenceText(ref: string, hash: string) {
  try {
    const body = readFileSync(ref, "utf8");
    return digest(body) === hash ? body : undefined;
  } catch {
    return undefined;
  }
}
export function stageOf(task: ExpertPlanTask): VerificationStage {
  return task.id === "@final"
    ? "final"
    : task.acceptanceItems?.some((i) => i.stage === "integration")
      ? "integration"
      : "node";
}

// No sampling: incomplete, moving, linked or unbounded inputs disable evidence reuse.
export function fingerprint(run: ExpertRunState, task: ExpertPlanTask, cwd: string) {
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const add = (value: string) => hash.update(JSON.stringify(value) + "\n");
  const visit = (file: string) => {
    const name = relative(cwd, file);
    if (isAbsolute(name) || name === ".." || name.startsWith(`..${sep}`) || resolve(cwd, name) !== file) throw Error();
    if (seen.has(name)) return;
    seen.add(name);
    add(name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      add("absent");
      return;
    }
    if (stat.isSymbolicLink() || seen.size > 50000) throw Error();
    if (stat.isDirectory()) {
      for (const entry of readdirSync(file).sort()) {
        if (entry === ".git") continue;
        if (entry === "node_modules") {
          const lock = join(file, entry, ".package-lock.json");
          if (!existsSync(lock)) throw Error();
          visit(lock);
          add(String(lstatSync(join(file, entry)).mtimeMs));
          continue;
        }
        visit(join(file, entry));
      }
    } else if (stat.isFile() && stat.size <= 64 * 1024 * 1024) {
      add(createHash("sha256").update(readFileSync(file)).digest("hex"));
      if (lstatSync(file).mtimeMs !== stat.mtimeMs) throw Error();
    } else throw Error();
  };
  try {
    add(
      JSON.stringify([
        process.versions.node,
        process.platform,
        process.arch,
        process.cwd(),
        cwd,
        task.acceptanceCommand,
        task.acceptanceItems,
        task.testPolicy,
        run.exclusions,
      ]),
    );
    for (const key of Object.keys(process.env).sort()) {
      // Terminal instance identifiers are unrelated to code, tools, flags or dependency resolution.
      if (
        !/^(?:WT_SESSION|TERM_SESSION_ID|VSCODE_IPC_HOOK|VSCODE_IPC_HOOK_CLI|CODEX_THREAD_ID|CODEX_TOOL_CALL_ID|CODEX_SESSION_ID|CODEX_SHELL|SHLVL|_)$/i.test(
          key,
        )
      )
        add(`${key}=${process.env[key]}`);
    }
    const closure = upstreamOf(run, task);
    closure.add(task.id);
    const paths =
      task.id === "@final"
        ? ["."]
        : run.tasks.filter((t) => closure.has(t.id)).flatMap((t) => (t.ownedPaths.length ? t.ownedPaths : ["."]));
    for (const path of [...new Set(paths)].sort()) visit(resolve(cwd, path.split(/[*?\[]/)[0] || "."));
    for (const file of readdirSync(cwd).sort())
      if (/^(?:.*lock.*|.*config\..*|package\.json|\.env.*|node_modules|requirements.*|pyproject.toml)$/i.test(file)) {
        if (file === "node_modules") {
          const lock = join(cwd, file, ".package-lock.json");
          if (!existsSync(lock)) return "";
          visit(lock);
          add(String(lstatSync(join(cwd, file)).mtimeMs));
        } else visit(join(cwd, file));
      }
    return hash.digest("hex");
  } catch {
    return "";
  }
}

function causes(error:unknown) {
  const chain: Array<{status?:number; statusCode?:number; code?:string; message?:string; cause?:unknown; headers?:Record<string,string> & {get?:(key:string)=>string}}> = [];
  while (error && typeof error==="object" && chain.length<5) {
    const detail=error as typeof chain[number];
    chain.push(detail);
    error=detail.cause;
  }
  return chain;
}
export function retryDelay(error:unknown) {
  for (const {headers} of causes(error)) {
    const raw=headers?.get?.("retry-after") ?? headers?.["retry-after"] ?? headers?.["Retry-After"];
    if (raw) {
      const ms=/^\d+$/.test(raw)?Number(raw)*1000:Date.parse(raw)-Date.now();
      if (Number.isFinite(ms) && ms>=0) return ms;
    }
  }
  return Number(String(error).match(/retry[- ]after["']?\s*[:=]\s*["']?(\d+)/i)?.[1] ?? 0)*1000;
}

export function failureKind(error: unknown) {
  const chain=causes(error);
  const message = [String(error),...chain.flatMap(c=>[c.code,c.message])].join(" ");
  if (/审查原文|证据存储|ENOSPC/.test(message)) return "storage";
  if (/未获授权|permission denied/i.test(message)) return "environment";
  const status=chain.map(c=>c.status ?? c.statusCode).find(Boolean);
  if (status && [401,402,403].includes(status)) return "account";
  if (
    /\b(401|402|403)\b|insufficient[_ ](?:quota|balance|credit)|余额不足|欠费|unauthori[sz]ed|invalid api key|oauth.*(?:refresh|expired)|authentication|invalid_grant/i.test(
      message,
    )
  )
    return "account";
  if (status===408 || status===429 || status && status>=500 && status<600) return "network";
  if (
    /\b(?:408|429|5\d\d)\b|UND_ERR_SOCKET|EPIPE|EAI_AGAIN|rate limit|too many requests|bad gateway|service unavailable|internal server error|empty stream|network|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|socket|connection error|stream (?:closed|interrupted|ended|disconnected)|premature close|unexpected end of (?:stream|response)|empty response|流中断|连接重置|temporarily unavailable|overloaded|timeout|timed out|网络中断|连接超时/i.test(
      message,
    )
  )
    return "network";
  if (/artifact|证据存储|审查原文|ENOSPC/i.test(message)) return "storage";
  if (
    /not recognized as|command not found|无法识别|不是内部或外部命令|missing dependency|No module named|未获授权/i.test(
      message,
    )
  )
    return "environment";
  return "service";
}
export function pauseTask(
  task: ExpertPlanTask,
  message: string,
  reason: NonNullable<ExpertPlanTask["pause"]>["reason"],
  action?: NonNullable<ExpertPlanTask["pause"]>["action"],
) {
  task.pause = {
    id: randomUUID(),
    reason,
    message,
    at: Date.now(),
    action: action ?? (task.id === "@final" ? "finalize" : task.developmentDone ? "verify" : "execute"),
  };
  task.status =
    reason === "reply"
      ? "waiting_reply"
      : reason === "service"
        ? "waiting_service"
        : reason === "defect"
          ? "failed"
          : "waiting_evidence";
  task.lastError = message;
}

export function npmScript(command?: string) {
  return command?.trim().match(/^npm\s+run\s+([\w:.-]+)$/)?.[1];
}

// Use approved commands as the interface between a manifest owner and its consumers.
// Never infer a different command from a worker's report or edit the manifest in the host.
export function scriptConsumers(run: ExpertRunState, owner: ExpertPlanTask) {
  if (!owner.ownedPaths.some((p) => /^(?:\.\/)?package\.json$/i.test(p))) return [];
  const descendants = new Set([owner.id]);
  for (const task of run.tasks)
    if (
      task.deps.some((id) => descendants.has(id)) ||
      (task.pathId === owner.pathId && task.orderIndex > owner.orderIndex)
    )
      descendants.add(task.id);
  return run.tasks.filter((t) => t !== owner && descendants.has(t.id) && npmScript(t.acceptanceCommand));
}

export function missingScripts(run: ExpertRunState, owner: ExpertPlanTask, cwd: string) {
  const consumers = scriptConsumers(run, owner);
  if (!consumers.length || run.executionConfig?.verificationMode === "review_only") return [];
  try {
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    return consumers.filter((t) => !manifest.scripts?.[npmScript(t.acceptanceCommand)!]?.trim());
  } catch {
    return consumers;
  }
}

export function scriptContract(consumers: ExpertPlanTask[]) {
  return consumers
    .map((t) => `${t.id} · ${t.acceptanceCommand} · ${t.ownedPaths.join(", ")} · ${t.description}`)
    .join("\n");
}

// Use the same dependency closure for scheduling, fingerprinting and contract diagnostics.
export function upstreamOf(run: ExpertRunState, task: ExpertPlanTask) {
  const result = new Set<string>();
  const queue = [task];
  while (queue.length) {
    const current = queue.pop()!;
    for (const other of run.tasks) {
      if (result.has(other.id) || other === task) continue;
      if (
        current.deps.includes(other.id) ||
        (other.pathId === current.pathId && other.orderIndex < current.orderIndex)
      ) {
        result.add(other.id);
        queue.push(other);
      }
    }
  }
  return result;
}

export function futureEvidence(run: ExpertRunState, task: ExpertPlanTask, text: string) {
  if (
    /申请|请求授权|请批准|授权访问|允许|扩大|偏好|生产数据|删除|permission|outside/i.test(text) ||
    !/缺少|缺失|未交付|不存在|尚未|missing/i.test(text)
  )
    return false;
  return run.tasks.some(
    (next) =>
      !next.startedAt &&
      next.status === "pending" &&
      upstreamOf(run, next).has(task.id) &&
      next.ownedPaths.some((path) => path.length > 2 && text.includes(path) && !existsSync(join(run.workspace!, path))),
  );
}

// Two independent consumers must identify the same already delivered interface.
// A user decision, a new scope, a single diagnosis, or a live writer never qualifies.
export function contractConflict(run: ExpertRunState) {
  if (
    run.isolationMode !== "shared_parallel" ||
    !run.approval ||
    !run.executionConfig ||
    (run.autonomy ? run.autonomy.contractRepairs >= 2 : (run.finalRepairs ?? 0) >= run.executionConfig.finalRepairLimit)
  )
    return;
  // A consumer can expose drift between a peer implementation and a shared
  // declaration after the peer has already been repaired and independently checked.
  // Require a failed required check, a signed-off peer and a named upstream source.
  const paused = run.tasks.filter((t) => t.pause);
  if (paused.length === 1 && paused[0].pause?.reason === "reply") {
    const consumer = paused[0],
      q = consumer.question;
    const review = consumer.reviews?.at(-1);
    if (
      q &&
      !q.answer &&
      review &&
      evidenceText(review.outputRef, review.digest) &&
      /契约|接口|路由|声明|contract|interface|route/i.test(q.text) &&
      !/用户选择|需用户|偏好|额外授权|请求授权|申请|允许|扩大|生产数据|删除|\bpermission\b|preference/i.test(q.text)
    ) {
      const failures = (run.issues ?? []).filter(
        (i) =>
          !i.resolved &&
          i.taskId === consumer.id &&
          ["blocker", "major"].includes(i.severity) &&
          consumer.acceptanceItems?.some((a) => a.required && a.id === i.checkId) &&
          consumer.checks?.some((c) => c.id === i.checkId && c.status === "failed"),
      );
      const sources = upstreamOf(run, consumer);
      const owners = run.tasks.filter(
        (t) =>
          t.status === "completed" &&
          sources.has(t.id) &&
          run.approval!.scope[t.id]?.some((path) => path.length > 2 && failures.some((i) => i.evidence.includes(path))),
      );
      const peers = run.tasks.filter(
        (t) =>
          t.status === "completed" &&
          !sources.has(t.id) &&
          t.pathId !== consumer.pathId &&
          run.approval!.scope[t.id]?.length &&
          t.reviews?.some((r) => r.at <= review.at && evidenceText(r.outputRef, r.digest)) &&
          (t.repairedFor === consumer.id ||
            t.history?.some((h) => h.startsWith(`同一已批准计划的并行节点 ${consumer.id} 未通过验收。`))) &&
          run.tasks.some((j) => !j.startedAt && upstreamOf(run, j).has(t.id) && upstreamOf(run, j).has(consumer.id)),
      );
      if (
        owners.length === 1 &&
        peers.length === 1 &&
        !(run.contractRepair?.reporters.length === 1 && run.contractRepair.reporters[0] === consumer.id)
      ) {
        return { owners: [...owners, ...peers], reporters: [consumer] };
      }
    }
  }
  if (run.contractRepair) return;
  const reporters = run.tasks.filter(
    (t) =>
      t.pause?.reason === "reply" &&
      t.question &&
      !t.question.answer &&
      /契约|接口|协议|contract|interface/i.test(t.question.text) &&
      /协调|前置|不匹配|缺少|不兼容|未定义|mismatch|incompatible/i.test(t.question.text),
  );
  if (new Set(reporters.map((t) => t.pathId)).size < 2) return;
  if (
    run.tasks.some(
      (t) =>
        t.pause &&
        (!t.question ||
          /需用户|用户选择|偏好|额外授权|申请|请求授权|允许|扩大|生产数据|删除|permission|outside/i.test(
            t.question.text,
          ) ||
          (!reporters.includes(t) && !futureEvidence(run, t, t.question.text))),
    )
  )
    return;
  const sources = reporters.map((t) => upstreamOf(run, t));
  const shared = run.tasks.find(
    (t) =>
      t.status === "completed" &&
      sources.every((s) => s.has(t.id)) &&
      t.ownedPaths.some((p) => p.length > 2 && reporters.every((r) => r.question!.text.includes(p))),
  );
  if (!shared) return;
  const owners = run.tasks.filter(
    (t) =>
      (t.status === "completed" && sources.some((s) => s.has(t.id))) ||
      (t.question && !reporters.includes(t) && futureEvidence(run, t, t.question.text)),
  );
  if (owners.some((t) => !run.approval!.scope[t.id]?.length)) return;
  return { owners, reporters };
}

// A cross-stage diagnostic is a request for independent clarification. It never
// changes a failing check or an issue directly. Only the reviewer can close it.
export function downstreamContext(run: ExpertRunState, task: ExpertPlanTask) {
  if (task.id === "@final") return "最终阶段，核实全部必要交付条件及待复核问题。";
  const next = run.tasks.filter((t) => upstreamOf(run, t).has(task.id));
  if (!next.length) return "";
  return [
    "只验收当前步骤自身的批准契约。以下文件由下游步骤负责，当前节点通过后才有机会创建。",
    ...next.map((t) => `${t.id} [${t.ownedPaths.join(", ")}] ${t.title}`),
    "当前无需提供下游的实现或运行结果。若本节点负责测试脚本，请检查断言、行为与本地自检本身。实际联调由相应阶段另行验收。",
    "对历史问题逐项复核。若某一历史问题完全属于尚未开始的下游责任，在本地结论中说明证据、标注原编号和负责阶段。仅当已核实本地检查全部满足时，把误归到当前步骤的历史问题 ID 放入 resolved。下游检查仍会独立强制执行。不要关闭真实本地缺陷。",
  ].join("\n");
}

export function stageConflict(run: ExpertRunState, task: ExpertPlanTask) {
  if (
    task.id === "@final" ||
    !run.finalCommand ||
    run.executionConfig?.verificationMode !== "command_and_review" ||
    !task.acceptanceCommand ||
    task.acceptanceCommand === run.finalCommand ||
    !task.reviews?.length
  )
    return false;
  const command = task.commandRecords?.at(-1);
  if (
    !command ||
    command.command !== task.acceptanceCommand ||
    command.timedOut ||
    command.cancelled ||
    command.exitCode !== 0 ||
    evidenceText(command.outputRef, command.digest) === undefined ||
    !evidenceText(`${command.outputRef}.json`, digest(JSON.stringify(command)))
  )
    return false;
  const blockers = run.issues?.filter((i) => i.taskId === task.id && !i.resolved && i.severity === "blocker") ?? [];
  return blockers.length > 0 && blockers.every((i) => futureEvidence(run, task, `${i.description} ${i.evidence}`));
}

// A consumer with a failed local check may need a change from a *sibling*.
// Require independent evidence naming that sibling, an approved common join,
// and a remaining repair on the sibling. Never let the consumer write outside its scope.
export function siblingRepair(run: ExpertRunState, task: ExpertPlanTask) {
  const q = task.question;
  if (
    run.isolationMode !== "shared_parallel" ||
    !q ||
    task.waitForRepair ||
    q.answer ||
    !/接口|契约|数据源|interface|contract/i.test(q.text) ||
    !/请.{0,35}(?:补充|协调|修复)|缺少|缺失|missing/i.test(q.text) ||
    /用户选择|偏好|生产数据|额外授权|申请|允许|删除|扩大|permission|outside/i.test(q.text)
  )
    return;
  const issues = run.issues?.filter(
    (i) =>
      i.taskId === task.id &&
      !i.resolved &&
      ["blocker", "major"].includes(i.severity) &&
      task.checks?.some((c) => c.id === i.checkId && c.status === "failed"),
  );
  if (!issues?.length) return;
  const upstream = upstreamOf(run, task);
  const siblings = run.tasks.filter(
    (t) =>
      t.pathId !== task.pathId &&
      t.status === "completed" &&
      !upstream.has(t.id) &&
      t.rejections < t.maxRejections &&
      t.agentId &&
      run.approval?.scope[t.id]?.some((path) => path.length > 2 && issues.some((i) => i.evidence.includes(path))) &&
      !run.tasks.some((other) => other.startedAt && upstreamOf(run, other).has(t.id)) &&
      run.tasks.some(
        (other) => !other.startedAt && upstreamOf(run, other).has(t.id) && upstreamOf(run, other).has(task.id),
      ),
  );
  if (siblings.length === 1) return { producer: siblings[0], issues };
}

// At a join, a worker may encounter a defect in an already checked dependency.
// The report must identify a real file and line with one approved direct owner.
export function joinDependencyRepair(run: ExpertRunState, task: ExpertPlanTask) {
  const q = task.question;
  if (
    !q ||
    q.answer ||
    !run.approval ||
    !run.workspace ||
    run.isolationMode !== "shared_parallel" ||
    task.deps.length < 2 ||
    task.waitForRepair ||
    !task.acceptanceItems?.some((i) => i.stage === "integration") ||
    !/阻塞|断言|错误|缺陷|失败|不匹配|assertion|failure|defect|mismatch/i.test(q.text) ||
    /偏好|额外授权|扩大|需用户|用户选择|生产数据|删除|跳过|降低|申请|\bpermission\b|preference/i.test(q.text)
  )
    return;
  const references = [...q.text.matchAll(/(?:^|[^\w./-])([\w.-]+(?:\/[\w.-]+)*\.\w+):(\d+)/gm)];
  const files = new Set(
    references.flatMap(([, path, line]) => {
      const file = resolve(run.workspace!, path);
      if (path.includes("..") || !file.startsWith(resolve(run.workspace!) + sep) || Number(line) < 1) return [];
      try {
        const info = lstatSync(file);
        if (info.isFile() && info.size <= 2_000_000 && readFileSync(file, "utf8").split("\n").length >= Number(line))
          return [path];
      } catch {
        /* No reliable location: leave the decision to the user. */
      }
      return [];
    }),
  );
  const candidates = run.tasks.filter(
    (t) =>
      task.deps.includes(t.id) &&
      t.pathId !== task.pathId &&
      run.approval!.scope[t.id]?.some((p) =>
        [...files].some((f) => f === p || f.startsWith(p.replace(/\/$/, "") + "/")),
      ),
  );
  if (candidates.length !== 1) return;
  const producer = candidates[0];
  if (
    producer.status !== "completed" ||
    !producer.agentId ||
    producer.rejections >= producer.maxRejections ||
    producer.repairedFor === task.id ||
    run.tasks.some((t) => t !== task && t.startedAt && upstreamOf(run, t).has(producer.id))
  )
    return;
  return producer;
}
