import { accessSync, constants } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import type { ExpertPlanTask, ExpertVerificationMode } from "@shared/ipc";

export interface VerificationResult {
  verdict: "ACCEPT" | "REJECT";
  summary: string;
  fixHints?: string[];
  commandOutput?: string;
}

export interface CommandExecutionResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export type ReviewRunner = (prompt: string, signal?: AbortSignal) => Promise<string>;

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
    return ["System32", "Sysnative"].some(
      (dir) => norm === win32.join(sysRoot, dir, "bash.exe").toLowerCase(),
    );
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
            const candidate = win32.join(
              gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length),
              "bin",
              "bash.exe",
            );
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

    const append = (chunk: Buffer) => {
      if (out.length < MAX_CMD_OUTPUT_CHARS * 2) {
        out += chunk.toString("utf8");
      }
    };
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
      resolve({ exitCode, output: bounded, timedOut });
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
      finish(130);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish(124);
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      out += `\n${err.message}`;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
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

export function buildReviewerPrompt(options: {
  task: ExpertPlanTask;
  workerSummary: string;
  diffText: string;
  commandOutput?: string;
}): string {
  const { task, workerSummary, diffText, commandOutput } = options;
  return [
    "你是 Euler Expert Mode 的**独立只读验收审查员**。你没有写权限，且不偏袒执行代理，只依据任务契约、真实代码改动与验证命令输出给出客观结论。",
    "",
    `## 任务 #${task.orderIndex}：${task.title}`,
    `- 任务描述：${task.description}`,
    task.ownedPaths.length > 0 ? `- 预期修改范围：${task.ownedPaths.join(", ")}` : "",
    task.acceptanceCriteria ? `- 验收标准：${task.acceptanceCriteria}` : "",
    task.acceptanceCommand ? `- 验收命令：\`${task.acceptanceCommand}\`` : "",
    "",
    "## 执行代理汇报（仅供参考，须以真实 diff 与命令输出为准）",
    workerSummary.slice(0, 4000) || "（无汇报文本）",
    "",
    commandOutput
      ? `## 客观验证命令输出\n\`\`\`\n${commandOutput.slice(0, 4000)}\n\`\`\``
      : "",
    "",
    "## 真实工作区 Diff",
    diffText
      ? `\`\`\`diff\n${diffText}\n\`\`\``
      : "（当前为非 Git / 共享工作区或无 Git Diff，请结合上方已通过的客观验证命令输出，并用 read/ls/find 只读抽查 ownedPaths 中的真实文件内容，切勿仅因缺少 git diff 而打回）",
    "",
    "## 输出要求（严格输出 JSON，不要有多余废话）",
    "如果改动完整、正确、无明显回退与遗漏，返回 ACCEPT；否则返回 REJECT 并给出可执行的修复建议：",
    "```json",
    '{',
    '  "verdict": "ACCEPT" | "REJECT",',
    '  "summary": "一句简洁中文验收结论",',
    '  "fixHints": ["仅 REJECT 时填写：具体需要修复的问题点"]',
    '}',
    "```",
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
  if (
    (verificationMode === "command_and_review" || verificationMode === "command_only") &&
    task.acceptanceCommand
  ) {
    const cmdRes = await runCommand(task.acceptanceCommand, cwd, signal);
    commandOutput = cmdRes.output;
    if (cmdRes.exitCode !== 0) {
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
    if (verificationMode === "command_only") {
      return {
        verdict: "ACCEPT",
        summary: `验收命令通过：${task.acceptanceCommand}`,
        commandOutput,
      };
    }
  }

  // Step 2: Independent read-only review (for review_only or command_and_review)
  const shouldReview =
    Boolean(runReviewer) &&
    (verificationMode === "review_only" ||
      (verificationMode === "command_and_review" &&
        (Boolean(task.acceptanceCriteria) || !task.acceptanceCommand)));

  if (shouldReview && runReviewer) {
    const prompt = buildReviewerPrompt({ task, workerSummary, diffText, commandOutput });
    const rawReview = await runReviewer(prompt, signal);
    const parsed = parseReviewerVerdict(rawReview);
    return { ...parsed, commandOutput };
  }

  if (task.acceptanceCommand && commandOutput !== undefined) {
    return {
      verdict: "ACCEPT",
      summary: `验收命令通过：${task.acceptanceCommand}`,
      commandOutput,
    };
  }

  return {
    verdict: "ACCEPT",
    summary: "任务已完成（无额外验收命令或审查项）。",
  };
}
