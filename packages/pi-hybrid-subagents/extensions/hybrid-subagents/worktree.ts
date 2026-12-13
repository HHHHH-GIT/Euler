import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPathInside, physicalPath, resolveStoragePath, type SubagentFileArtifact, type WatchdogReport } from "./types.ts";

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 15_000,
			maxBuffer: 8 * 1024 * 1024,
			windowsHide: true,
		});
		return { ok: true, stdout: stdout.replace(/\r?\n$/, ""), stderr: "" };
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		return {
			ok: false,
			stdout: String(e.stdout ?? "").trim(),
			stderr: String(e.stderr ?? e.message ?? "").trim(),
		};
	}
}

export function getGitVersion(cwd: string): string | undefined {
	const result = runGit(cwd, ["--version"]);
	return result.ok ? result.stdout : undefined;
}

export function isGitRepository(cwd: string): boolean {
	const res = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
	return res.ok && res.stdout === "true";
}

export function getGitRepoRoot(cwd: string): string | null {
	const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	return res.ok && res.stdout ? path.resolve(res.stdout) : null;
}

export function createIsolatedWorktree(options: {
	repoCwd: string;
	worktreesBaseDir: string;
	agentId: string;
	baseRef?: string;
}): { worktreePath: string; branch: string; repoRoot: string } {
	const repoRoot = getGitRepoRoot(options.repoCwd);
	if (!repoRoot) {
		throw new Error(`Cannot create worktree: ${options.repoCwd} is not inside a Git repository.`);
	}
	const commonDir = runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!commonDir.ok) throw new Error(commonDir.stderr);
	resolveStoragePath(commonDir.stdout);
	const base = resolveStoragePath(options.worktreesBaseDir);
	if (!/^[a-z0-9][a-z0-9_-]*$/i.test(options.agentId)) throw new Error("Invalid worktree agent ID.");
	const worktreePath = resolveStoragePath(path.join(base, options.agentId), base);
	if (fs.existsSync(worktreePath)) throw new Error(`Worktree path already exists: ${worktreePath}`);
	const branch = `pi-agent/${options.agentId}`;
	const startRef = options.baseRef?.trim() || "HEAD";

	fs.mkdirSync(base, { recursive: true });
	const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
	const res = runGit(repoRoot, ["-c", `core.hooksPath=${noHooks}`, "worktree", "add", "-b", branch, worktreePath, startRef]);
	if (!res.ok) {
		throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
	}
	return { worktreePath, branch, repoRoot };
}

export function removeIsolatedWorktree(repoCwd: string, worktreePath: string, base: string, branch: string): { ok: boolean; note: string } {
	const repoRoot = getGitRepoRoot(repoCwd);
	if (!repoRoot) return { ok: false, note: `Cannot find Git repository for ${repoCwd}` };
	const commonDir = runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!commonDir.ok) return { ok: false, note: commonDir.stderr };
	resolveStoragePath(commonDir.stdout);
	const registeredPath = resolveStoragePath(worktreePath, base);
	const relative = path.relative(resolveStoragePath(base), registeredPath);
	if (!/^[a-z0-9][a-z0-9_-]*$/i.test(relative) || branch !== `pi-agent/${relative}`) {
		throw new Error(`Invalid managed worktree path or branch: ${worktreePath}`);
	}
	const rm = runGit(repoRoot, ["worktree", "remove", "--force", registeredPath]);
	const notes: string[] = [];
	if (rm.ok) {
		notes.push(`Removed worktree ${registeredPath}`);
	} else {
		const list = runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
		const registered = list.stdout.split("\0").filter((line) => line.startsWith("worktree ")).some((line) => {
			const candidate = physicalPath(path.resolve(line.slice("worktree ".length)));
			return isPathInside(candidate, registeredPath) && isPathInside(registeredPath, candidate);
		});
		if (!list.ok || fs.existsSync(registeredPath) || registered) {
			return { ok: false, note: `Worktree remove failed: ${rm.stderr}` };
		}
		notes.push(`Worktree already removed: ${registeredPath}`);
	}
	const delBranch = runGit(repoRoot, ["branch", "-D", branch]);
	if (!delBranch.ok && !/branch .* not found/i.test(delBranch.stderr)) {
		return { ok: false, note: [...notes, `Branch cleanup failed: ${delBranch.stderr}`].join(" | ") };
	}
	return { ok: true, note: [...notes, delBranch.ok ? `Deleted branch ${branch}` : `Branch already absent: ${branch}`].join(" | ") };
}

export interface GitStatusFingerprint {
	code: string;
	exists: boolean;
	size: number;
	mtimeMs: number;
}

/**
 * Capture a pre-run snapshot of the Git working tree status (plus file mtime/size)
 * so read-only subagents can be verified against unexpected mutations without false positives
 * from pre-existing dirty files.
 */
export function captureGitStatusSnapshot(cwd: string): Map<string, GitStatusFingerprint> | undefined {
	if (!isGitRepository(cwd)) return undefined;
	const repoRoot = getGitRepoRoot(cwd);
	if (!repoRoot) return undefined;
	const statusRes = runGit(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
	if (!statusRes.ok) return undefined;

	const snapshot = new Map<string, GitStatusFingerprint>();
	const entries = statusRes.stdout.split("\0").filter(Boolean);
	for (let i = 0; i < entries.length; i++) {
		const code = entries[i].slice(0, 2);
		const file = entries[i].slice(3);
		if (/[RC]/.test(code)) i++;
		const abs = path.resolve(repoRoot, file);
		const stat = fs.statSync(abs, { throwIfNoEntry: false });
		snapshot.set(file, {
			code,
			exists: Boolean(stat),
			size: stat ? stat.size : -1,
			mtimeMs: stat ? Math.floor(stat.mtimeMs) : -1,
		});
	}
	return snapshot;
}

/**
 * Post-run Read-Only Delta Watchdog:
 * compares current Git status against the pre-run snapshot and flags any newly added,
 * modified, or deleted paths caused during a read-only subagent run.
 */
export function runReadOnlyDeltaWatchdog(
	cwd: string,
	before?: Map<string, GitStatusFingerprint>,
): WatchdogReport | undefined {
	if (!before) return undefined;
	const after = captureGitStatusSnapshot(cwd);
	if (!after) return undefined;

	const unexpected: string[] = [];
	const seen = new Set<string>([...before.keys(), ...after.keys()]);
	for (const file of [...seen].sort()) {
		const prev = before.get(file);
		const next = after.get(file);
		if (!prev && next) {
			unexpected.push(`${next.code.trim() || "??"} ${file}`);
		} else if (prev && !next) {
			unexpected.push(`CLEARED ${file}`);
		} else if (
			prev &&
			next &&
			(prev.code !== next.code || prev.exists !== next.exists || prev.size !== next.size || prev.mtimeMs !== next.mtimeMs)
		) {
			unexpected.push(`${next.code.trim() || "M"} ${file}`);
		}
	}

	if (unexpected.length === 0) {
		return {
			clean: true,
			changedFiles: [],
			diffStat: "",
			warnings: [],
		};
	}

	const diffStatRes = runGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--"]);
	const preview = unexpected.slice(0, 8).join("、") + (unexpected.length > 8 ? ` 等 ${unexpected.length} 处` : "");
	return {
		clean: false,
		changedFiles: unexpected,
		diffStat: diffStatRes.ok ? diffStatRes.stdout : "",
		warnings: [`只读子代理运行期间工作区出现意外文件变动：${preview}`],
	};
}

/**
 * Lightweight post-run Watchdog inspired by pi-subagents watchdog:
 * inspects git status/diff in the child's workspace and flags unexpected sensitive edits or large deletions.
 */
export function runPostWriteWatchdog(cwd: string): WatchdogReport | undefined {
	if (!isGitRepository(cwd)) return undefined;

	const statusRes = runGit(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
	const diffStatRes = runGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--"]);
	if (!statusRes.ok) return undefined;

	const entries = statusRes.stdout.split("\0").filter(Boolean);
	const changedFiles: string[] = [];
	const warnings: string[] = [];
	const filenames: string[] = [];
	let deletedCount = 0;

	for (let i = 0; i < entries.length; i++) {
		const code = entries[i].slice(0, 2).trim();
		const file = entries[i].slice(3);
		const source = /[RC]/.test(code) ? entries[++i] : undefined;
		const touched = source ? [source, file] : [file];
		filenames.push(...touched);
		changedFiles.push(`${code} ${touched.join(" -> ")}`);
		if (code.includes("D")) deletedCount++;
		for (const name of touched) {
			if (/(^|[\\/])(\.env(\.|$)|id_rsa|auth\.json|secrets?\b|credentials?\b)/i.test(name)) {
				warnings.push(`Sensitive file touched: ${name}`);
			}
		}
	}

	if (filenames.length > 0 && filenames.every((file) => /(?:^|[\\/])(?:package-lock\.json|pnpm-lock\.yaml|Cargo\.lock)$/i.test(file))) {
		warnings.push("Only lockfiles changed.");
	}
	if (deletedCount >= 5) {
		warnings.push(`Large deletion detected (${deletedCount} files deleted). Review carefully before merging.`);
	}

	return {
		clean: warnings.length === 0,
		changedFiles,
		diffStat: diffStatRes.ok ? diffStatRes.stdout : "",
		warnings,
	};
}

export function getGitDiffText(cwd: string, maxChars = 24_000): string {
	if (!isGitRepository(cwd)) return "(Not a Git repository)";
	const stat = runGit(cwd, ["status", "--short"]);
	const args = ["diff", "--no-ext-diff", "--no-textconv"];
	const diff = runGit(cwd, [...args, "--"]);
	const staged = runGit(cwd, [...args, "--cached", "--"]);
	const combined = [
		"### git status --short",
		stat.ok ? stat.stdout || "(clean)" : stat.stderr,
		"",
		"### git diff --cached",
		staged.ok ? staged.stdout || "(no staged diff)" : staged.stderr,
		"",
		"### git diff",
		diff.ok ? diff.stdout || "(no unstaged diff)" : diff.stderr,
	].join("\n");
	if (combined.length > maxChars) {
		return combined.slice(0, maxChars) + `\n\n... [truncated ${combined.length - maxChars} chars]`;
	}
	return combined;
}

function countFileLines(filePath: string): number {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile() || stat.size === 0 || stat.size > 4 * 1024 * 1024) return 0;
		const content = fs.readFileSync(filePath, "utf8");
		if (!content) return 0;
		const lines = content.split(/\r?\n/);
		return lines[lines.length - 1] === "" ? Math.max(1, lines.length - 1) : lines.length;
	} catch {
		return 0;
	}
}

function normalizePosix(p: string): string {
	return p.replace(/\\/g, "/");
}

function buildArtifactItem(
	absPath: string,
	cwd: string,
	status: "added" | "modified" | "deleted",
	additions: number,
	deletions: number,
): SubagentFileArtifact {
	const rel = normalizePosix(path.relative(cwd, absPath));
	const fileName = path.basename(absPath);
	const rawDir = path.dirname(absPath);
	const extRaw = path.extname(fileName).replace(/^\./, "").toLowerCase();
	return {
		path: absPath,
		relativePath: rel && !rel.startsWith("..") ? rel : normalizePosix(absPath),
		directory: normalizePosix(rawDir),
		fileName,
		extension: extRaw || "file",
		status,
		additions: Math.max(0, additions),
		deletions: Math.max(0, deletions),
	};
}

/**
 * Collect strictly file outputs and changes produced by a subagent (additions/deletions/status),
 * excluding trace/debug metadata. Uses git numstat + line counts for untracked/newly created files.
 */
export function collectSubagentFileArtifacts(
	cwd: string,
	touchedPaths: ReadonlySet<string>,
	includeAllWorktreeChanges: boolean,
): SubagentFileArtifact[] {
	const normalizedTouched = new Map<string, string>();
	for (const raw of touchedPaths) {
		if (!raw) continue;
		const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
		normalizedTouched.set(abs.toLowerCase(), abs);
	}

	const isRepo = isGitRepository(cwd);
	const repoRoot = isRepo ? getGitRepoRoot(cwd) : null;
	const numstatMap = new Map<string, { additions: number; deletions: number }>();
	const statusMap = new Map<string, "added" | "modified" | "deleted">();
	const candidateAbs = new Map<string, string>();

	if (isRepo && repoRoot) {
		const parseNumstat = (stdout: string) => {
			for (const line of stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const parts = line.split("\t");
				if (parts.length < 3) continue;
				const adds = parts[0] === "-" ? 0 : (Number.parseInt(parts[0], 10) || 0);
				const dels = parts[1] === "-" ? 0 : (Number.parseInt(parts[1], 10) || 0);
				const relFile = parts.slice(2).join("\t").replace(/^.*=>\s*/, "").replace(/[{}]/g, "");
				const abs = path.resolve(repoRoot, relFile);
				const key = abs.toLowerCase();
				const prev = numstatMap.get(key);
				numstatMap.set(key, {
					additions: Math.max(prev?.additions ?? 0, adds),
					deletions: Math.max(prev?.deletions ?? 0, dels),
				});
			}
		};

		const headStat = runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "HEAD", "--"]);
		if (headStat.ok) {
			parseNumstat(headStat.stdout);
		} else {
			const unstaged = runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--"]);
			const staged = runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--cached", "--"]);
			if (unstaged.ok) parseNumstat(unstaged.stdout);
			if (staged.ok) parseNumstat(staged.stdout);
		}

		const porRes = runGit(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
		if (porRes.ok) {
			const entries = porRes.stdout.split("\0").filter(Boolean);
			for (let i = 0; i < entries.length; i++) {
				const code = entries[i].slice(0, 2);
				const relFile = entries[i].slice(3);
				if (/[RC]/.test(code)) i++;
				const abs = path.resolve(repoRoot, relFile);
				const key = abs.toLowerCase();
				const st: "added" | "modified" | "deleted" =
					code.includes("?") || code.includes("A")
						? "added"
						: code.includes("D")
							? "deleted"
							: "modified";
				statusMap.set(key, st);
				if (includeAllWorktreeChanges || normalizedTouched.has(key)) {
					candidateAbs.set(key, abs);
				}
			}
		}
	}

	for (const [key, abs] of normalizedTouched.entries()) {
		if (!candidateAbs.has(key)) {
			if (fs.existsSync(abs) || statusMap.has(key)) {
				candidateAbs.set(key, abs);
			}
		}
	}

	const items: SubagentFileArtifact[] = [];
	for (const [key, abs] of candidateAbs.entries()) {
		const status = statusMap.get(key) ?? (fs.existsSync(abs) ? "modified" : "deleted");
		const ns = numstatMap.get(key);
		let additions = ns?.additions ?? 0;
		const deletions = ns?.deletions ?? 0;
		if (status === "added" && additions === 0 && fs.existsSync(abs)) {
			additions = countFileLines(abs);
		}
		items.push(buildArtifactItem(abs, cwd, status, additions, deletions));
	}

	return items.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}
