import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shell } from "electron";
import type { AttachmentItem, FilePreviewResult, FileTreeNode, GitChangeEntry, GitStatusSummary, GitWorktreeEntry, ResolvedFileLink } from "@shared/ipc";
import { isPathWithin, physicalPath } from "./permissions";
import { resolveRuntimePaths } from "./runtime-paths";

const maxTextBytes = 512 * 1024;
const imageTypes: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
};
const unsupportedBinaryExtensions = new Set([
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
  ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".zst",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".msi", ".dmg", ".iso", ".apk", ".node",
  ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".m4a", ".avi", ".mov", ".mkv", ".webm",
  ".ttf", ".otf", ".woff", ".woff2", ".eot", ".ico", ".psd", ".ai", ".eps",
  ".sqlite", ".sqlite3", ".db", ".wasm", ".pyc", ".class", ".jar", ".o", ".obj", ".lib", ".a",
]);
const languages: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".json": "json", ".jsonc": "json", ".jsonl": "json", ".md": "markdown", ".mdx": "markdown", ".html": "xml", ".xml": "xml",
  ".css": "css", ".scss": "scss", ".less": "less", ".py": "python", ".rb": "ruby", ".rs": "rust", ".go": "go", ".java": "java",
  ".kt": "kotlin", ".kts": "kotlin", ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp", ".cs": "csharp",
  ".swift": "swift", ".php": "php", ".sh": "bash", ".bash": "bash", ".ps1": "powershell", ".psm1": "powershell", ".bat": "dos",
  ".cmd": "dos", ".yml": "yaml", ".yaml": "yaml", ".toml": "ini", ".ini": "ini", ".sql": "sql", ".diff": "diff", ".patch": "diff",
  ".lua": "lua", ".vue": "xml", ".svelte": "xml", ".graphql": "graphql",
};

export function worktreesDirectory(): string {
  return resolveRuntimePaths().worktreesDir;
}

function git(cwd: string, args: string[], allowDiffExit = false): Promise<string | undefined> {
  return new Promise((done) => {
    execFile("git", ["--no-pager", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
      cwd, encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => done(!error || (allowDiffExit && error.code === 1) ? stdout : undefined));
  });
}

function parseGitStatus(raw: string, root: string): { branch: string; changes: GitChangeEntry[] } {
  const [header = "", ...entries] = raw.split("\0");
  const branchText = header.replace(/^## /, "").replace(/^(?:No commits yet on|Initial commit on) /, "");
  const branch = branchText.startsWith("HEAD (no branch)") ? "HEAD" : branchText.split(/\.\.\.| \[/, 1)[0];
  const changes: GitChangeEntry[] = [];
  for (let index = 0; index < entries.length; index++) {
    const item = entries[index];
    if (item.length < 4) continue;
    const xy = item.slice(0, 2);
    const relativePath = item.slice(3);
    changes.push({ path: join(root, relativePath), relativePath, status: xy.trim(), staged: ![" ", "?", "!"].includes(xy[0]) });
    if (/[RC]/.test(xy)) index++; // The previous path is a second NUL-delimited field.
  }
  return { branch, changes };
}

function parseWorktrees(raw: string): GitWorktreeEntry[] {
  const worktrees: GitWorktreeEntry[] = [];
  for (const record of raw.split("\0\0")) {
    const fields = new Map(record.split("\0").filter(Boolean).map((field) => {
      const space = field.indexOf(" ");
      return space === -1 ? [field, ""] : [field.slice(0, space), field.slice(space + 1)];
    }));
    const worktreePath = fields.get("worktree");
    if (!worktreePath) continue;
    const path = resolve(worktreePath);
    worktrees.push({
      path, branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? (fields.has("detached") ? "HEAD" : ""),
      head: fields.get("HEAD") ?? "", isMain: worktrees.length === 0,
      isManagedSubagent: isPathWithin(worktreesDirectory(), path),
    });
  }
  return worktrees;
}

async function repositoryRoot(cwd: string): Promise<string | undefined> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  return root ? resolve(root) : undefined;
}

export async function getGitStatus(cwd: string): Promise<GitStatusSummary> {
  const root = await repositoryRoot(cwd);
  if (!root) return { isRepo: false, branch: "", changes: [], worktrees: [] };
  const [status, worktrees] = await Promise.all([
    git(root, ["status", "--porcelain=v1", "-b", "-z", "--untracked-files=all"]),
    git(root, ["worktree", "list", "--porcelain", "-z"]),
  ]);
  return { isRepo: true, ...parseGitStatus(status ?? "", root), worktrees: parseWorktrees(worktrees ?? "") };
}

export async function getGitDiff(cwd: string, filePath?: string): Promise<string> {
  const root = await repositoryRoot(cwd);
  if (!root) return "";
  const target = filePath ? resolve(cwd, filePath) : root;
  if (!isPathWithin(root, target)) throw new Error("Diff 路径必须位于 Git 仓库内部。");
  const pathspec = relative(root, target).replaceAll("\\", "/");
  const paths = pathspec ? ["--", pathspec] : ["--"];
  const flags = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  let diff = await git(root, [...flags, "HEAD", ...paths]);
  if (diff === undefined) {
    const [staged, unstaged] = await Promise.all([
      git(root, [...flags, "--cached", ...paths]),
      git(root, [...flags, ...paths]),
    ]);
    diff = (staged ?? "") + (unstaged ?? "");
  }
  if (pathspec) {
    if (diff) return diff;
    const status = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...paths]);
    if (status?.startsWith("?? ")) {
      return await git(root, [...flags, "--no-index", "--", "/dev/null", pathspec], true) ?? "";
    }
    return diff;
  }

  // When inspecting "All changes", also include untracked (??) files so new files are never hidden.
  const statusRaw = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const untracked = (statusRaw ?? "")
    .split("\0")
    .filter((entry) => entry.startsWith("?? "))
    .map((entry) => entry.slice(3))
    .slice(0, 30);

  if (untracked.length === 0) return diff;
  const extras: string[] = [];
  let totalBytes = diff.length;
  for (const rel of untracked) {
    if (totalBytes > maxTextBytes) break;
    const part = await git(root, [...flags, "--no-index", "--", "/dev/null", rel], true);
    if (part) {
      extras.push(part);
      totalBytes += part.length;
    }
  }
  return [diff, ...extras].filter(Boolean).join("\n");
}

export async function getGitNumstatMap(
  cwd: string,
): Promise<{
  isRepo: boolean;
  stats: Map<string, { additions: number; deletions: number }>;
  statuses: Map<string, "added" | "modified" | "deleted">;
}> {
  const root = await repositoryRoot(cwd);
  const stats = new Map<string, { additions: number; deletions: number }>();
  const statuses = new Map<string, "added" | "modified" | "deleted">();
  if (!root) return { isRepo: false, stats, statuses };

  const parseNumstat = (raw: string | undefined) => {
    if (!raw) return;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const additions = parts[0] === "-" ? 0 : (Number.parseInt(parts[0], 10) || 0);
      const deletions = parts[1] === "-" ? 0 : (Number.parseInt(parts[1], 10) || 0);
      const relFile = parts.slice(2).join("\t").replace(/^.*=>\s*/, "").replace(/[{}]/g, "");
      const key = resolve(root, relFile).toLowerCase();
      const prev = stats.get(key);
      stats.set(key, {
        additions: Math.max(prev?.additions ?? 0, additions),
        deletions: Math.max(prev?.deletions ?? 0, deletions),
      });
    }
  };

  const head = await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "HEAD", "--"]);
  if (head !== undefined) {
    parseNumstat(head);
  } else {
    const [unstaged, staged] = await Promise.all([
      git(root, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--"]),
      git(root, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--cached", "--"]),
    ]);
    parseNumstat(unstaged);
    parseNumstat(staged);
  }

  const por = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (por) {
    const entries = por.split("\0").filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      const code = entries[i].slice(0, 2);
      const relFile = entries[i].slice(3);
      if (/[RC]/.test(code)) i++;
      const key = resolve(root, relFile).toLowerCase();
      statuses.set(
        key,
        code.includes("?") || code.includes("A")
          ? "added"
          : code.includes("D")
            ? "deleted"
            : "modified",
      );
    }
  }

  return { isRepo: true, stats, statuses };
}

export async function diffFilesNoIndex(
  cwd: string,
  beforePath: string | undefined,
  afterPath: string | undefined,
  displayRelPath: string,
): Promise<{ diff: string; additions: number; deletions: number }> {
  const nullDev = "/dev/null";
  const left = beforePath ?? nullDev;
  const right = afterPath ?? nullDev;
  if (left === nullDev && right === nullDev) {
    return { diff: "", additions: 0, deletions: 0 };
  }
  const raw = await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-index", "--", left, right], true);
  if (!raw) return { diff: "", additions: 0, deletions: 0 };

  const cleanRel = displayRelPath.replaceAll("\\", "/");
  let additions = 0;
  let deletions = 0;
  const lines = raw.split(/\r?\n/).map((line) => {
    if (line.startsWith("diff --git ")) return `diff --git a/${cleanRel} b/${cleanRel}`;
    if (line.startsWith("--- ")) return beforePath ? `--- a/${cleanRel}` : "--- /dev/null";
    if (line.startsWith("+++ ")) return afterPath ? `+++ b/${cleanRel}` : "+++ /dev/null";
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    return line;
  });
  return { diff: lines.join("\n"), additions, deletions };
}

export async function readDirectory(dirPath: string, workspace = dirPath): Promise<FileTreeNode[]> {
  const directory = resolve(dirPath);
  const [entries, gitStatus] = await Promise.all([readdir(directory, { withFileTypes: true }), getGitStatus(directory)]);
  const statuses = new Map(gitStatus.changes.map((change) => [resolve(change.path).toLowerCase(), change.status]));
  const nodes = await Promise.all(entries.filter((entry) => entry.name.toLowerCase() !== ".git").map(async (entry): Promise<FileTreeNode> => {
    const path = join(directory, entry.name);
    const info = entry.isDirectory() ? undefined : await stat(path).catch(() => undefined);
    const isDirectory = entry.isDirectory() || Boolean(info?.isDirectory());
    return {
      name: entry.name, path, relativePath: relative(workspace, path), isDirectory,
      gitStatus: statuses.get(path.toLowerCase()), size: isDirectory ? undefined : info?.size,
    };
  }));
  return nodes.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

function imageMime(path: string): string | undefined {
  return imageTypes[extname(path).toLowerCase()];
}

export async function readFilePreview(filePath: string): Promise<FilePreviewResult> {
  const path = resolve(filePath);
  const name = basename(path);
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const ext = extname(name).toLowerCase();
    const language = languages[ext] ?? (name.toLowerCase() === "dockerfile" ? "dockerfile" : "plaintext");
    const mimeType = imageMime(path);
    if (mimeType) {
      const image = await handle.readFile();
      return { path, name, size, language, isImage: true, isBinary: mimeType !== "image/svg+xml", truncated: false,
        content: "", dataUrl: `data:${mimeType};base64,${image.toString("base64")}` };
    }
    if (unsupportedBinaryExtensions.has(ext)) {
      return { path, name, size, language: ext.replace(/^\./, "") || "binary", isImage: false, isBinary: true, truncated: false, content: "" };
    }
    const bytes = Buffer.alloc(Math.min(size, maxTextBytes));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const isBinary = bytes.subarray(0, Math.min(bytesRead, 4096)).includes(0);
    const truncated = size > maxTextBytes;
    const content = isBinary ? "" : new TextDecoder().decode(bytes.subarray(0, bytesRead), { stream: truncated });
    return { path, name, size, language, isImage: false, isBinary, truncated, content };
  } finally {
    await handle.close();
  }
}

export async function attachmentFromPath(filePath: string): Promise<AttachmentItem> {
  const path = resolve(filePath);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Attachment is not a file: ${path}`);
  const mimeType = imageMime(path);
  // Pi's multimodal providers accept raster formats. SVGs can still be attached as files.
  const isImage = mimeType !== undefined && mimeType !== "image/svg+xml";
  return {
    id: randomUUID(), name: basename(path), path, size: info.size, isImage, mimeType: mimeType ?? "application/octet-stream",
    dataUrl: isImage ? `data:${mimeType};base64,${(await readFile(path)).toString("base64")}` : undefined,
  };
}

function childPath(parent: string, name: string): string {
  if (!name || /^[. ]+$|[. ]$|[\\/:*?"<>|\x00-\x1f]/.test(name) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new Error("Enter a single valid file or directory name.");
  }
  return join(parent, name);
}

function mutationTarget(input: string): string {
  if (!isAbsolute(input) || /^[\\/]{2}[?.][\\/]/.test(input)) throw new Error("An absolute filesystem path is required.");
  const target = resolve(input);
  const protectedPath = (path: string) => path === parse(path).root || /^c:[\\/](?:windows|program files(?: \(x86\))?)(?:[\\/]|$)/i.test(path);
  if (protectedPath(target) || protectedPath(physicalPath(target))) throw new Error("This operation targets a protected filesystem location.");
  return target;
}

export async function createPath(parentDir: string, name: string, isDirectory: boolean) {
  const path = mutationTarget(childPath(parentDir, name));
  if (isDirectory) await mkdir(path);
  else await writeFile(path, "", { flag: "wx" });
  return path;
}

export async function renamePath(oldPath: string, newName: string) {
  const original = mutationTarget(oldPath);
  const path = mutationTarget(childPath(dirname(original), newName));
  if (path === original) return path;
  const existing = await lstat(path).catch(() => undefined);
  if (existing && path.toLowerCase() !== original.toLowerCase()) throw new Error("A file or directory with that name already exists.");
  await rename(original, path);
  return path;
}

export async function deletePath(targetPath: string): Promise<void> {
  await rm(mutationTarget(targetPath), { recursive: true, force: true });
}

export function revealInExplorer(targetPath: string): void {
  shell.showItemInFolder(resolve(targetPath));
}

export async function openPathWithDefaultApp(targetPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const resolved = resolve(targetPath);
    const err = await shell.openPath(resolved);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function resolveFileLink(rawHref: string, baseCwd: string): Promise<ResolvedFileLink> {
  try {
    let href = rawHref.trim().replace(/^<|>$/g, "");
    if (!href) return { ok: false, error: "空文件路径。" };

    let line: number | undefined;
    let endLine: number | undefined;

    // Extract #L123-L145 or #L123 or #123 anchor first
    const hashIdx = href.indexOf("#");
    if (hashIdx >= 0) {
      const fragment = href.slice(hashIdx + 1);
      href = href.slice(0, hashIdx);
      const lineMatch = /^L?(\d+)(?:-L?(\d+))?/i.exec(fragment);
      if (lineMatch) {
        line = Number.parseInt(lineMatch[1], 10);
        if (lineMatch[2]) endLine = Number.parseInt(lineMatch[2], 10);
      }
    }

    // Strip query string if present
    const qIdx = href.indexOf("?");
    if (qIdx >= 0) href = href.slice(0, qIdx);

    // Handle file:// URLs
    if (/^file:/i.test(href)) {
      try {
        href = fileURLToPath(href);
      } catch {
        href = decodeURIComponent(href.replace(/^file:\/+/i, ""));
        if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(href)) {
          href = href.slice(1);
        }
      }
    } else {
      try {
        href = decodeURIComponent(href);
      } catch {
        // Keep raw if not valid URI encoding
      }
    }

    // Extract trailing :line(:col) or :line-endLine (careful not to strip Windows drive letter C:)
    const colonMatch = /:(\d+)(?:-(\d+)|:\d+)?$/.exec(href);
    if (colonMatch && colonMatch.index > 2) {
      const candidateWithoutLine = href.slice(0, colonMatch.index);
      if (!line) {
        line = Number.parseInt(colonMatch[1], 10);
        if (colonMatch[2]) endLine = Number.parseInt(colonMatch[2], 10);
      }
      href = candidateWithoutLine;
    }

    // Normalize Windows /F:/... paths emitted by some models
    if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(href)) {
      href = href.slice(1);
    }

    const candidates: string[] = [];
    if (isAbsolute(href) || (process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(href))) {
      candidates.push(resolve(href));
    } else {
      candidates.push(resolve(baseCwd, href));
    }
    // Fallback if model wrote leading-slash workspace-relative path like /src/foo.ts on Windows
    if (process.platform === "win32" && /^\/[^\\/:]/.test(href)) {
      candidates.push(resolve(baseCwd, href.replace(/^\/+/, "")));
    }

    for (const candidate of candidates) {
      const info = await stat(candidate).catch(() => undefined);
      if (info) {
        return {
          ok: true,
          path: candidate,
          line,
          endLine,
          isDirectory: info.isDirectory(),
        };
      }
    }

    return { ok: false, error: `找不到本地文件：${candidates[0] ?? href}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
