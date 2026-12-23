import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const NO_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";

export interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function runGitSync(cwd: string, args: string[], timeoutMs = 20_000): GitCommandResult {
  try {
    const stdout = execFileSync(
      "git",
      ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return { ok: true, stdout: stdout.replace(/\r?\n$/, ""), stderr: "" };
  } catch (error: unknown) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? "").trim(),
      stderr: String(e.stderr ?? e.message ?? "").trim(),
    };
  }
}

export function detectGitRepoRoot(cwd: string): string | null {
  const res = runGitSync(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok && res.stdout ? resolve(res.stdout) : null;
}

export function getGitHeadSha(cwd: string): string | null {
  const res = runGitSync(cwd, ["rev-parse", "HEAD"]);
  return res.ok && res.stdout ? res.stdout.trim() : null;
}

export function hasGitUncommittedChanges(cwd: string): boolean {
  const res = runGitSync(cwd, ["status", "--porcelain"]);
  return !res.ok || res.stdout.trim().length > 0;
}

/**
 * Create a clean, isolated HPD worktree branched from an explicit `baseRef` (default HEAD).
 * Never runs repo Git hooks and never touches the user's primary branch.
 */
export function createHpdWorktree(options: {
  repoRoot: string;
  worktreesBaseDir: string;
  slug: string;
  baseRef?: string;
}): { worktreePath: string; branch: string } {
  const prefix = options.slug.replace(/[^a-z0-9_-]/gi, "-").slice(0, 48) || "hpd";
  const safeSlug = `${prefix}-${randomUUID().slice(0, 12)}`;
  const worktreePath = join(options.worktreesBaseDir, safeSlug);
  const branch = `euler-hpd/${safeSlug}`;
  mkdirSync(options.worktreesBaseDir, { recursive: true });
  const ref = options.baseRef?.trim() || "HEAD";
  const res = runGitSync(options.repoRoot, [
    "-c", `core.hooksPath=${NO_HOOKS}`,
    "worktree", "add", "-b", branch, worktreePath, ref,
  ]);
  if (!res.ok) {
    throw new Error(`创建隔离 Worktree 失败：${res.stderr || res.stdout}`);
  }
  return { worktreePath, branch };
}

/**
 * Stage all working-tree edits inside an isolated HPD worktree and record an immutable
 * Git checkpoint commit (never touching the user's primary Git branch or identity config).
 */
export function commitWorktreeCheckpoint(worktreePath: string, message: string): string {
  const add = runGitSync(worktreePath, ["add", "-A"]);
  if (!add.ok) {
    throw new Error(`提交检查点前 git add 失败：${add.stderr || add.stdout}`);
  }
  const commit = runGitSync(worktreePath, [
    "-c", "user.name=Euler HPD",
    "-c", "user.email=euler-hpd@local",
    "-c", `core.hooksPath=${NO_HOOKS}`,
    "commit", "--no-gpg-sign", "--allow-empty", "-m", message,
  ]);
  if (!commit.ok) {
    throw new Error(`创建冻结检查点失败：${commit.stderr || commit.stdout}`);
  }
  const sha = getGitHeadSha(worktreePath);
  if (!sha) {
    throw new Error("无法解析已创建的检查点 SHA。");
  }
  return sha;
}

/** Capture HEAD after the scheduler has checked for a clean worktree. */
export function captureBaselineRef(repoRoot: string): string {
  const head = getGitHeadSha(repoRoot);
  if (!head) {
    throw new Error("当前 Git 仓库尚无任何提交（HEAD 不存在），无法创建隔离 Worktree。");
  }
  return head;
}

export interface MergeCheckpointResult {
  ok: boolean;
  conflictFiles: string[];
  summary: string;
}

/**
 * Merge an accepted upstream checkpoint commit into a Join worktree.
 * On conflicts, leaves conflict markers intact inside the isolated Join worktree
 * and returns the conflicting file list so the Join Expert agent can resolve them cleanly.
 */
export function mergeCheckpointIntoWorktree(worktreePath: string, sourceRef: string): MergeCheckpointResult {
  const res = runGitSync(worktreePath, [
    "-c", "user.name=Euler HPD",
    "-c", "user.email=euler-hpd@local",
    "-c", `core.hooksPath=${NO_HOOKS}`,
    "merge", "--no-ff", "--no-edit", sourceRef,
  ]);
  if (res.ok) {
    return { ok: true, conflictFiles: [], summary: res.stdout || "Merged cleanly." };
  }
  const status = runGitSync(worktreePath, ["diff", "--name-only", "--diff-filter=U"]);
  const conflictFiles = status.ok
    ? status.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  return {
    ok: false,
    conflictFiles,
    summary: res.stderr || res.stdout || "Merge conflict detected.",
  };
}

/**
 * Compute full unified diff inside a worktree relative to `baseRef` (for independent verifier review).
 */
export function getDiffBetweenRefs(cwd: string, baseRef: string, targetRef = "HEAD"): string {
  const stat = runGitSync(cwd, ["diff", "--stat", baseRef, targetRef]);
  const patch = runGitSync(cwd, ["diff", baseRef, targetRef]);
  const combined = [stat.stdout, patch.stdout].filter(Boolean).join("\n\n");
  return combined.length > 28_000 ? `${combined.slice(0, 28_000)}\n\n... [diff truncated]` : combined;
}

/**
 * Apply the verified final diff between `baseRef` and `finalRef` onto the user's primary
 * working tree WITHOUT modifying their Git HEAD or commit history.
 * Returns the list of modified/added/deleted file paths.
 */
export function applyVerifiedResultToWorkspace(
  repoRoot: string,
  baseRef: string,
  finalRef: string,
): { ok: boolean; changedFiles: string[]; error?: string } {
  const namesRes = runGitSync(repoRoot, ["diff", "--name-only", baseRef, finalRef]);
  if (!namesRes.ok) return { ok: false, changedFiles: [], error: namesRes.stderr };
  const changedFiles = namesRes.ok
    ? namesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  if (changedFiles.length === 0) {
    return { ok: true, changedFiles: [] };
  }

  if (hasGitUncommittedChanges(repoRoot) || runGitSync(repoRoot, ["rev-parse", "HEAD"]).stdout.trim() !== baseRef) {
    return { ok: false, changedFiles, error: "工作区基线已改变，保留隔离结果，请处理更改后重试。" };
  }
  // Generate binary-safe patch from baseRef..finalRef and apply to working tree
  let patchBuf: Buffer;
  try {
    patchBuf = execFileSync(
      "git",
      ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "diff", "--binary", baseRef, finalRef],
      { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
  } catch (error: unknown) {
    return {
      ok: false,
      changedFiles,
      error: `导出最终补丁失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (patchBuf.length === 0) {
    return { ok: true, changedFiles: [] };
  }

  try {
    execFileSync(
      "git",
      ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "apply", "--whitespace=nowarn", "-"],
      {
        cwd: repoRoot,
        input: patchBuf,
        stdio: ["pipe", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return { ok: true, changedFiles };
  } catch (error: unknown) {
    const e = error as { stderr?: Buffer | string; message?: string };
    const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : String(e.stderr ?? e.message ?? "");
    return {
      ok: false,
      changedFiles,
      error: `将最终改动合入主工作区失败：${stderr.trim()}`,
    };
  }
}

// Restored records must still point to a managed checkout of this repository.
export function isHpdWorktree(repoRoot: string, base: string, path: string, branch: string): boolean {
  try {
    const actual = realpathSync(path);
    if (dirname(actual) !== realpathSync(base) || branch !== `euler-hpd/${basename(actual)}`) return false;
    const commonDir = (dir: string) => {
      const result = runGitSync(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (!result.ok) throw new Error(result.stderr);
      return realpathSync(result.stdout);
    };
    return actual !== realpathSync(repoRoot) && detectGitRepoRoot(path) === actual &&
      runGitSync(path, ["branch", "--show-current"]).stdout === branch && commonDir(path) === commonDir(repoRoot);
  } catch {
    return false;
  }
}

export function cleanupHpdWorktree(repoRoot: string, base: string, path: string, branch: string): void {
  if (!isHpdWorktree(repoRoot, base, path, branch)) return;
  if (runGitSync(repoRoot, ["worktree", "remove", "--force", path]).ok) {
    runGitSync(repoRoot, ["branch", "-D", branch]);
  }
}
