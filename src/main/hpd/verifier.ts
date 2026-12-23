import { accessSync, constants } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import type { ReviewCheck, ReviewIssue, ExpertPlanTask, ExpertVerificationMode } from "@shared/ipc";

import { measureTests } from "./test-evidence";

export interface VerificationResult {
  missingTests?: boolean;
  verdict: "ACCEPT" | "REJECT";
  summary: string;
  fixHints?: string[];
  pause?: boolean;
  confidence?: number;
  checks?: ReviewCheck[];
  issues?: ReviewIssue[];
  resolved?: string[];
  commandOutput?: string;
}

export interface CommandExecutionResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
  fullOutput?: string;
  metadata?: string;
  tests?: import("@shared/ipc").TestEvidence;
  cancelled?:boolean;
}

export type ReviewRunner = (prompt: string, signal?: AbortSignal, followUp?: string, arbitrate?: boolean) => Promise<string>;

const MAX_CMD_OUTPUT_CHARS = 12_000;
const DEFAULT_CMD_TIMEOUT_MS = 120_000;
const VERIFY_CMD_ENV = "EULER_VERIFY_CMD";
const WINDOWS_ENV_BASH_RUNNER = `: "\${${VERIFY_CMD_ENV}?euler: command missing}"; eval -- "unset ${VERIFY_CMD_ENV}; $${VERIFY_CMD_ENV}"`;
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

let cachedWinShells: { gitBash: string | null; pwsh: string | null } | null = null;

function pathExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isLegacyWslBash(filePath: string): boolean {
  const norm = win32.normalize(filePath).toLowerCase();
  const sysRoot = process.env.SystemRoot;
  if (sysRoot && /^[a-z]:[\\/]/i.test(sysRoot)) {
    return ["System32", "Sysnative"].some((dir) => norm === win32.join(sysRoot, dir, "bash.exe").toLowerCase());
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(norm);
}

function findWhereExe(name: string, filter?: (p: string) => boolean): string | null {
  try {
    const res = spawnSync("where", [name], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    for (const line of res.stdout.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate) continue;
      if (filter && !filter(candidate)) continue;
      if (pathExecutable(candidate)) return candidate;
    }
  } catch {
    // Ignore lookup failures
  }
  return null;
}

function detectWindowsShells(): { gitBash: string | null; pwsh: string | null } {
  if (cachedWinShells) return cachedWinShells;
  let gitBash: string | null = null;

  const known = [
    process.env.ProgramFiles ? win32.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "",
    process.env["ProgramFiles(x86)"] ? win32.join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe") : "",
  ].filter(Boolean);
  for (const p of known) {
    if (pathExecutable(p)) {
      gitBash = p;
      break;
    }
  }

  if (!gitBash) {
    const gitExe = findWhereExe("git.exe");
    if (gitExe) {
      try {
        const res = spawnSync(gitExe, ["var", "GIT_SHELL_PATH"], {
          encoding: "utf8",
          timeout: 4000,
          windowsHide: true,
        });
        if (res.status === 0 && res.stdout) {
          const gitShell = win32.normalize(res.stdout.trim());
          if (gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) {
            const candidate = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
            if (pathExecutable(candidate)) gitBash = candidate;
          }
        }
      } catch {
        // Ignore git var failure
      }
    }
  }

  if (!gitBash) {
    gitBash = findWhereExe("bash.exe", (p) => !isLegacyWslBash(p));
  }

  const pwsh = findWhereExe("pwsh.exe");
  cachedWinShells = { gitBash, pwsh };
  return cachedWinShells;
}

function looksLikePowerShellOnlyCommand(command: string): boolean {
  if (/&&|\|\|/.test(command)) return false;
  return (
    /\b(?:Get|Set|Test|Select|Where|ForEach|New|Remove|Out|Write|Measure|Compare)-[A-Z][a-zA-Z]+\b/.test(command) ||
    /\$PSVersionTable\b|\$env:[A-Za-z_]/i.test(command)
  );
}

export interface VerificationShellSpec {
  exe: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  label: string;
}

/**
 * Resolve the verification command shell consistently with Pi's bash tool:
 * - On Windows: prefers Git Bash (matching subagent `bash` tool so `&&`, `||`, `cd ... && ...`,
 *   pipes, and POSIX commands never fail on Windows PowerShell 5.1's parser), falling back to
 *   `pwsh.exe` (PS 7+) or `cmd.exe /d /s /c` which both support `&&`.
 * - Pure PowerShell cmdlet commands without `&&`/`||` still run in PowerShell.
 */
export function resolveVerificationShell(command: string): VerificationShellSpec {
  if (process.platform !== "win32") {
    return { exe: "sh", args: ["-lc", command], label: "sh" };
  }

  const { gitBash, pwsh } = detectWindowsShells();

  if (looksLikePowerShellOnlyCommand(command)) {
    if (pwsh) {
      return { exe: pwsh, args: ["-NoProfile", "-NonInteractive", "-Command", command], label: "pwsh" };
    }
    return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", command], label: "powershell" };
  }

  if (gitBash) {
    return {
      exe: gitBash,
      args: ["-c", WINDOWS_ENV_BASH_RUNNER],
      env: { ...process.env, [VERIFY_CMD_ENV]: command },
      label: "git-bash",
    };
  }

  if (pwsh) {
    return { exe: pwsh, args: ["-NoProfile", "-NonInteractive", "-Command", command], label: "pwsh" };
  }

  // cmd.exe natively supports `&&`, `||`, `cd ... && ...` on every Windows system (unlike PS 5.1)
  return { exe: "cmd.exe", args: ["/d", "/s", "/c", command], label: "cmd" };
}

export function runVerificationCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_CMD_TIMEOUT_MS,
): Promise<CommandExecutionResult> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shell = resolveVerificationShell(command);

    const child = spawn(shell.exe, shell.args, {
      cwd,
      env: shell.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let finished = false;
    let timedOut = false;

    const append = (chunk: string) => {
      out += chunk;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const finish = (exitCode: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const trimmed = out.trim();
      const bounded =
        trimmed.length > MAX_CMD_OUTPUT_CHARS
          ? `... [output truncated]\n${trimmed.slice(-MAX_CMD_OUTPUT_CHARS)}`
          : trimmed;
      resolve({ exitCode, output: bounded, fullOutput: out, timedOut });
    };

    const killChild = () => {
      try {
        if (isWin && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore kill failures
      }
    };

    const onAbort = () => {
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      out += `\n${err.message}`;
      finish(1);
    });
    child.on("close", (code) => {
      finish(signal?.aborted ? 130 : timedOut ? 124 : (code ?? 1));
    });
  });
}

/**
 * Resiliently parse structured verdict JSON emitted by the independent read-only reviewer.
 */
export function parseReviewerVerdict(raw: string): VerificationResult {
  const text = raw.trim();
  if (!text) {
    return {
      verdict: "REJECT",
      summary: "独立审查未返回有效结论。",
      fixHints: ["请确保改动完整并输出清晰验证依据。"],
    };
  }

  // 1. Try fenced JSON block or raw JSON object
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : text;
  const braceStart = candidate.indexOf("{");
  const braceEnd = candidate.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    const slice = candidate.slice(braceStart, braceEnd + 1);
    try {
      const parsed = JSON.parse(slice) as {
        verdict?: unknown;
        pass?: unknown;
        accepted?: unknown;
        summary?: unknown;
        reason?: unknown;
        fixHints?: unknown;
        fix_hints?: unknown;
      };
      const rawVerdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toUpperCase() : "";
      const accepted =
        rawVerdict === "ACCEPT" ||
        rawVerdict === "PASS" ||
        rawVerdict === "APPROVED" ||
        parsed.pass === true ||
        parsed.accepted === true;
      const rejected =
        rawVerdict === "REJECT" ||
        rawVerdict === "FAIL" ||
        rawVerdict === "REJECTED" ||
        parsed.pass === false ||
        parsed.accepted === false;
      if (accepted || rejected) {
        const summary =
          (typeof parsed.summary === "string" && parsed.summary.trim()) ||
          (typeof parsed.reason === "string" && parsed.reason.trim()) ||
          (accepted ? "独立只读审查通过。" : "独立只读审查未通过。");
        const hintsRaw = Array.isArray(parsed.fixHints)
          ? parsed.fixHints
          : Array.isArray(parsed.fix_hints)
            ? parsed.fix_hints
            : [];
        const fixHints = hintsRaw
          .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
          .map((h) => h.trim());
        return {
          verdict: accepted ? "ACCEPT" : "REJECT",
          summary,
          ...(fixHints.length > 0 ? { fixHints } : {}),
        };
      }
    } catch {
      // Fall through to keyword detection
    }
  }

  // 2. Fallback heuristic on plain text verdict markers
  if (/\bREJECT\b|打回|不通过|未通过/i.test(text) && !/\bACCEPT\b/i.test(text)) {
    return {
      verdict: "REJECT",
      summary: text.slice(0, 600),
    };
  }
  if (/\bACCEPT\b|验收通过|审查通过/i.test(text)) {
    return {
      verdict: "ACCEPT",
      summary: text.slice(0, 600),
    };
  }

  return {
    verdict: "REJECT",
    summary: `审查输出缺少明确 ACCEPT/REJECT 结论：${text.slice(0, 320)}`,
  };
}

function text(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim());
}

function requiredItems(task: ExpertPlanTask) {
  const items = task.acceptanceItems?.filter((item) => item.required);
  return items?.length ? items : [{
    id: "AC-01", required: true, description: task.acceptanceCriteria || task.title, evidence: "实际验证结果",
  }];
}

function failedItems(task: ExpertPlanTask, checks: ReviewCheck[]) {
  return requiredItems(task).flatMap((item) => {
    const check = checks.find((c) => c.id === item.id && c.status === "failed" && text(c.evidence));
    return check ? [{ item, check }] : [];
  });
}

// Keep facts separate from instructions. Do not turn an unrelated improvement into a repair obligation.
export function repairHints(task: ExpertPlanTask, checks: ReviewCheck[], issues: ReviewIssue[]): string[] {
  const failures = failedItems(task, checks);
  const related = issues.filter((issue) => {
    if (issue.severity === "blocker") return true;
    if (issue.severity === "suggestion" || !failures.length) return false;
    if (issue.checkId) return failures.some(({ item }) => issue.checkId === item.id);
    if (failures.length === 1) return true;
    return failures.some(({ item }) => {
      const escaped = item.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`).test(
        `${issue.description} ${issue.evidence}`,
      );
    });
  });
  return [
    ...failures.map(({ item, check }) => JSON.stringify({
      id: item.id, description: item.description, requiredEvidence: item.evidence,
      requirement: check.requirement, evidence: check.evidence,
    })),
    ...related.map(({ id, checkId, severity, location, description, evidence }) =>
      JSON.stringify({ id, checkId, severity, location, description, evidence })),
  ];
}

// A supplement can correct the decision, but silence alone does not close a finding.
function mergeSupplement(previous: VerificationResult, issues: ReviewIssue[], resolved: string[]) {
  const merged = new Map(previous.issues?.map((issue) => [issue.id, issue]));
  for (const id of resolved) merged.delete(id);
  for (const issue of issues) {
    const prior = merged.get(issue.id);
    merged.set(issue.id, prior?.severity === "blocker" ? { ...issue, severity: "blocker" } : issue);
  }
  return [...merged.values()];
}

// Runtime gate is strict. The legacy text verdict parser above is for historical records only.
export function scoreReview(raw: string, task: ExpertPlanTask, threshold: number, previous?: VerificationResult): VerificationResult {
  const obj = JSON.parse(
    raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, ""),
  );
  let checks: ReviewCheck[] = obj.checks;
  let issues: ReviewIssue[] = obj.issues;
  if (
    !Number.isFinite(obj.confidence) ||
    obj.confidence < 0 ||
    obj.confidence > 100 ||
    !text(obj.summary) ||
    !Array.isArray(checks) ||
    !Array.isArray(issues) ||
    new Set(checks.map((c) => c.id)).size !== checks.length ||
    checks.some(
      (c) => !text(c.id) || !["passed", "failed", "unknown"].includes(c.status) || typeof c.evidence !== "string" ||
        (c.requirement !== undefined && typeof c.requirement !== "string"),
    ) ||
    issues.some(
      (i) =>
        !text(i.id) ||
        !text(i.description) ||
        (i.location !== undefined && typeof i.location !== "string") ||
        (i.checkId !== undefined && typeof i.checkId !== "string") ||
        !text(i.evidence) ||
        !["blocker", "major", "minor", "suggestion"].includes(i.severity),
    ) ||
    (obj.resolved !== undefined && (!Array.isArray(obj.resolved) || !obj.resolved.every(text)))
  )
    throw new Error("验收结果格式不完整");
  if (task.acceptanceItems?.length) {
    const active = new Set(task.acceptanceItems.map(item=>item.id));
    checks = checks.filter(check=>active.has(check.id));
  }
  const resolved = [...new Set<string>([...(previous?.resolved ?? []), ...(obj.resolved ?? [])])];
  if (previous) issues = mergeSupplement(previous, issues, obj.resolved ?? []);
  const required = requiredItems(task);
  const missing = required.filter(
    (item) => !checks.some((c) => c.id === item.id && text(c.evidence) && c.status !== "unknown"),
  );
  const failed = failedItems(task, checks);
  const blockers = issues.filter((i) => i.severity === "blocker");
  const reject = failed.length > 0 || blockers.length > 0;
  const pause = !reject && (missing.length > 0 || obj.confidence < threshold);
  const reason = missing.length
    ? `缺少证据 ${missing.map((i) => i.id).join(", ")}`
    : pause
      ? `评分 ${obj.confidence} 低于 ${threshold}`
      : "";
  return {
    verdict: reject || pause ? "REJECT" : "ACCEPT",
    pause,
    confidence: obj.confidence,
    checks,
    issues,
    resolved,
    summary: [reason, obj.summary].filter(Boolean).join(" · "),
    fixHints: repairHints(task, checks, issues),
  };
}

const CHECK_RULES = [
  "逐项按批准原文核对。failed 的 requirement 只从同一 ID 的 description 或 evidence 逐字摘录一段连续原文，不拼接、不引用其他文件。文件条款、位置、事实及冲突写入检查结果的 evidence。证据不足标 unknown 并说明缺什么。",
  "命令成功不证明全部行为。区分功能不满足和可选增强。通过项仍可登记非阻断问题。未要求的测试覆盖、实现偏好、假设风险和后续阶段工作不得作为本项失败依据。",
  "复审优先检查原问题及修复影响。未改变的通过项保留证据，新增问题要指明对应契约和事实。",
].join("\n");

// Ask once if successful commands, a passing score and only non-blocking findings
// disagree with the failed checks. The reviewer must still explicitly pass each item.
function clarification(task: ExpertPlanTask, result: VerificationResult, threshold: number) {
  if (result.verdict !== "REJECT" || (result.confidence ?? 0) < threshold || !result.issues?.length ||
      result.issues.some((i) => i.severity === "blocker")) return "";
  const disputed = failedItems(task, result.checks ?? []).filter(({ item, check }) => {
    const quote = check.requirement?.trim();
    return !quote || !(item.description.includes(quote) || item.evidence.includes(quote));
  });
  if (!disputed.length) return "";
  return [
    "命令通过且仅列出非阻断问题，请核实以下必要项的失败依据。分数和命令均不能代替必要检查。",
    JSON.stringify(disputed),
    "逐项引用批准条款并说明实际违反之处。确有违反须保留 failed。满足原要求时保留有证据的遗留问题到 issues，缺证时用 unknown。不得改变验收范围。",
  ].join("\n");
}

export function buildReviewerPrompt(options: {
  task: ExpertPlanTask;
  workerSummary: string;
  diffText: string;
  commandOutput?: string;
  context?: string;
}) {
  const { task, workerSummary, diffText, commandOutput, context } = options;
  return [
    "独立只读验收。仅核对已批准契约、已有问题与改动影响。不得写入或执行测试命令。禁止自行扩展需求。",
    CHECK_RULES,
    `任务 ${task.title}：${task.description}`,
    JSON.stringify(
      task.acceptanceItems ?? [{ id: "AC-01", description: task.acceptanceCriteria || task.title, required: true }],
    ),
    context,
    `执行摘要（待核实）：${workerSummary.slice(-3000)}`,
    `变化证据：${diffText || "请只读核对实际文件"}`,
    `命令记录：${commandOutput ?? "未执行"}`,
    "只输出 JSON。confidence 为 0~100 数值。checks 对应契约 ID。issues 仅列仍存在且有证据的问题。resolved 只填写已验证修复的历史问题 ID。",
    '{"confidence":88,"summary":"结论","checks":[{"id":"AC-01","status":"passed|failed|unknown","requirement":"失败时引用条款","evidence":"实际证据"}],"issues":[{"id":"I-1","checkId":"AC-01","severity":"blocker|major|minor|suggestion","location":"位置","description":"问题","evidence":"证据"}],"resolved":[]}',
  ]
    .filter(Boolean)
    .join("\n");
}

export async function verifyExpertTask(options: {
  task: ExpertPlanTask;
  cwd: string;
  verificationMode: ExpertVerificationMode;
  workerSummary: string;
  diffText: string;
  runCommand?: (cmd: string, cwd: string, signal?: AbortSignal) => Promise<CommandExecutionResult>;
  runReviewer?: ReviewRunner;
  allowArbitration?: boolean;
  onVerdict?: (result?: VerificationResult) => void;
  threshold?: number;
  context?: string;
  signal?: AbortSignal;
}): Promise<VerificationResult> {
  const {
    task,
    cwd,
    verificationMode,
    workerSummary,
    diffText,
    runCommand = runVerificationCommand,
    runReviewer,
    signal,
  } = options;

  let commandOutput: string | undefined;

  // Step 1: Hard objective command check (when enabled & declared)
  if ((verificationMode === "command_and_review" || verificationMode === "command_only") && task.acceptanceCommand) {
    const cmdRes = await runCommand(task.acceptanceCommand, cwd, signal);
    signal?.throwIfAborted();
    commandOutput = JSON.stringify({command:task.acceptanceCommand,exitCode:cmdRes.exitCode,timedOut:cmdRes.timedOut,
      tests:cmdRes.tests?.steps})+"\n"+cmdRes.output.slice(cmdRes.exitCode===0?-2400:-6000);
    if (cmdRes.cancelled) return {verdict:"REJECT",pause:true,summary:"验收命令已取消",commandOutput};
    if (cmdRes.timedOut || cmdRes.exitCode !== 0) {
      const reason = cmdRes.timedOut
        ? `验收命令超时（${task.acceptanceCommand}）`
        : `验收命令失败（退出码 ${cmdRes.exitCode}）：${task.acceptanceCommand}`;
      return {
        verdict: "REJECT",
        summary: reason,
        fixHints: [
          `修复以下验证命令报错后再提交：${task.acceptanceCommand}`,
          ...(cmdRes.output ? [cmdRes.output.slice(-1500)] : []),
        ],
        commandOutput,
      };
    }
    const tests = cmdRes.tests ?? (task.testPolicy && measureTests(task.testPolicy,cmdRes.fullOutput ?? cmdRes.output));
    if (tests && tests.status !== "valid") {
      const missing = tests.status === "missing";
      return {verdict:"REJECT", pause:missing, missingTests:missing, commandOutput,
        summary:task.acceptanceCommand + " · " + tests.reason,
        fixHints:[cmdRes.output.slice(-1500)]};
    }
    if (verificationMode === "command_only") {
      return {
        verdict: "ACCEPT",
        summary: `验收命令通过：${task.acceptanceCommand}`,
        commandOutput,
      };
    }
  }

  if (verificationMode === "command_only" || !runReviewer) {
    return { verdict: "REJECT", pause: true, summary: "缺少验收命令或审查代理" };
  }
  const prompt = buildReviewerPrompt({ task, workerSummary, diffText, commandOutput, context: options.context });
  let reason = "";
  let previous: VerificationResult | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const feedback = reason ? [
      `\n上次验收需要补证：${reason}`,
      previous?.issues?.length ? `保留已发现的问题及其 ID，确认已解决的列入 resolved：${JSON.stringify(previous.issues)}` : "",
      "仅作只读复核，按约定格式返回全部检查及证据。",
    ].filter(Boolean).join("\n") : "";
    const followUp =
      feedback ||
      [
        "按之前的只读验收契约复审。仅核对改动与未解决问题，按原 JSON 格式返回完整结果。",
        CHECK_RULES,
        options.context,
        `本次执行摘要：${workerSummary.slice(-1500)}`,
        `变化证据：${diffText || "请只读核对实际文件"}`,
        `命令记录：${commandOutput ?? "未执行"}`,
      ].join("\n");
    if (attempt) task.supplements = (task.supplements ?? 0) + 1;
    const raw = await runReviewer(prompt + feedback, signal, followUp);
    signal?.throwIfAborted();
    try {
      const threshold = options.threshold ?? 80;
      const result = scoreReview(raw, task, threshold, previous);
      options.onVerdict?.(result);
      previous = { ...result, commandOutput };
      reason = result.pause ? result.summary : !attempt && commandOutput ? clarification(task, result, threshold) : "";
      if (!reason) return previous;
    } catch (error) {
      signal?.throwIfAborted();
      options.onVerdict?.();
      reason = `输出格式错误，请只修正 JSON 格式，保留原结论。${error instanceof Error ? error.message : String(error)}`;
    }
  }
  // Disputes get one fresh expert. Never shop for a pass after a concrete failure.
  if (options.allowArbitration && (!previous || previous.pause) &&
      !previous?.checks?.some(c => c.status === "failed") &&
      !previous?.issues?.some(i => i.severity === "blocker")) {
    const dispute = JSON.stringify({ reason, checks: previous?.checks, issues: previous?.issues });
    const raw = await runReviewer(prompt + "\n独立专家仲裁。逐项核实原契约并说明分歧。缺少实证时标 unknown，写清需补交的证据，不得降低要求。原审材料仅供核实：" + dispute,
      signal, undefined, true);
    signal?.throwIfAborted();
    try {
      const judged = scoreReview(raw, task, options.threshold ?? 80, previous);
      options.onVerdict?.(judged);
      const uncertain = commandOutput && clarification(task, judged, options.threshold ?? 80);
      if (uncertain) return { ...judged, pause: true, summary: "仲裁仍缺少必要依据 · " + uncertain, commandOutput };
      return { ...judged, commandOutput };
    } catch (error) {
      options.onVerdict?.();
      reason = "仲裁输出格式错误 · " + String(error);
    }
  }
  return { ...previous, commandOutput, verdict: "REJECT", pause: true, summary: `等待复核 · ${reason}` };
}
