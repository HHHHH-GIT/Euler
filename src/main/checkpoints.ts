import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  ".next",
  ".nuxt",
  ".vite",
  ".turbo",
  ".cache",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  "coverage",
]);

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TRACKED_FILES = 8_000;
const IO_CONCURRENCY = 24;

export interface FileEntryDigest {
  sha256: string;
  size: number;
  mtimeMs: number;
}

export interface WorkspaceCheckpoint {
  cwd: string;
  createdAt: number;
  files: Record<string, FileEntryDigest>;
  /**
   * Relative paths that existed at snapshot time but were skipped from blob capture
   * (e.g., > 10 MiB or temporarily unreadable). Recorded so restore NEVER mistakes
   * them for newly created files if they later shrink below 10 MiB.
   */
  skippedPaths?: string[];
  truncated: boolean;
}

export interface CheckpointRestorePreview {
  hasCheckpoint: boolean;
  toRestore: string[];
  toDelete: string[];
  skippedLarge: string[];
  truncated: boolean;
}

export interface CheckpointRestoreReport {
  hasCheckpoint: boolean;
  restoredFiles: number;
  deletedFiles: number;
  restoredPaths?: string[];
  deletedPaths?: string[];
  skippedLargeFiles?: number;
}

interface WorkspaceCheckpointDelta {
  cwd: string;
  createdAt: number;
  truncated: boolean;
  upsert: Record<string, FileEntryDigest>;
  deleted: string[];
  skippedPaths?: string[];
}

interface SessionCheckpointFile {
  sessionId: string;
  base?: WorkspaceCheckpoint;
  entries: Record<string, WorkspaceCheckpoint>;
  deltas?: Record<string, WorkspaceCheckpointDelta>;
}

interface WorkspaceStatCacheFile {
  cwd: string;
  updatedAt: number;
  files: Record<string, FileEntryDigest>;
}

function sha256Hex(buffer: Buffer | string): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function normalizeRel(relPath: string): string {
  return relPath.replaceAll("\\", "/");
}

function pathLookupKey(relPath: string): string {
  const norm = normalizeRel(relPath);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function normalizeCwdKey(cwd: string): string {
  return resolve(cwd).toLowerCase();
}

async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    try {
      await rename(tmpPath, targetPath);
    } catch {
      // Fallback on Windows when antivirus/indexer briefly holds the target file
      await writeFile(targetPath, content, "utf8");
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function computeDelta(base: WorkspaceCheckpoint, next: WorkspaceCheckpoint): WorkspaceCheckpointDelta {
  const upsert: Record<string, FileEntryDigest> = {};
  const deleted: string[] = [];

  for (const [rel, digest] of Object.entries(next.files)) {
    const prev = base.files[rel];
    if (
      !prev ||
      prev.sha256 !== digest.sha256 ||
      prev.size !== digest.size ||
      Math.abs(prev.mtimeMs - digest.mtimeMs) >= 1
    ) {
      upsert[rel] = digest;
    }
  }

  for (const rel of Object.keys(base.files)) {
    if (!Object.prototype.hasOwnProperty.call(next.files, rel)) {
      deleted.push(rel);
    }
  }

  return {
    cwd: next.cwd,
    createdAt: next.createdAt,
    truncated: next.truncated,
    upsert,
    deleted,
    ...(next.skippedPaths !== undefined ? { skippedPaths: [...next.skippedPaths] } : {}),
  };
}

function applyDelta(base: WorkspaceCheckpoint, delta: WorkspaceCheckpointDelta): WorkspaceCheckpoint {
  const files: Record<string, FileEntryDigest> = { ...base.files };
  for (const rel of delta.deleted) {
    delete files[rel];
  }
  for (const [rel, digest] of Object.entries(delta.upsert)) {
    files[rel] = digest;
  }
  return {
    cwd: delta.cwd,
    createdAt: delta.createdAt,
    files,
    ...(delta.skippedPaths !== undefined
      ? { skippedPaths: [...delta.skippedPaths] }
      : base.skippedPaths !== undefined
        ? { skippedPaths: [...base.skippedPaths] }
        : {}),
    truncated: delta.truncated,
  };
}

/**
 * Lightweight content-addressed workspace checkpoint manager on F: drive.
 * Works identically in Git repositories and non-Git folders without touching
 * `.git/index`, `HEAD`, or `node_modules`.
 *
 * Uses per-workspace `(size, mtimeMs) -> sha256` incremental caching, bounded
 * concurrent I/O, delta-compressed session files, and non-blocking atomic disk
 * persistence so prompt dispatch never stalls on large workspaces.
 */
export class TurnCheckpointStore {
  private readonly blobsDir: string;
  private readonly sessionsDir: string;
  private readonly statCacheDir: string;
  private readonly cache = new Map<string, SessionCheckpointFile>();
  private readonly knownBlobs = new Set<string>();
  private readonly lastSnapshotByCwd = new Map<string, Record<string, FileEntryDigest>>();
  private readonly statCacheLoaded = new Set<string>();
  private readonly inflightWarm = new Map<string, { startedAt: number; promise: Promise<WorkspaceCheckpoint | undefined> }>();
  private readonly pendingBindings = new Map<string, Set<Promise<void>>>();

  private readonly dirtySessions = new Set<string>();
  private readonly activeSessionWrites = new Map<string, Promise<void>>();
  private readonly dirtyStatCaches = new Map<string, { cwd: string; files: Record<string, FileEntryDigest> }>();
  private readonly activeStatCacheWrites = new Map<string, Promise<void>>();

  constructor(baseDir: string) {
    this.blobsDir = join(baseDir, "checkpoints", "blobs");
    this.sessionsDir = join(baseDir, "checkpoints", "sessions");
    this.statCacheDir = join(baseDir, "checkpoints", "stat-cache");
    mkdirSync(this.blobsDir, { recursive: true });
    mkdirSync(this.sessionsDir, { recursive: true });
    mkdirSync(this.statCacheDir, { recursive: true });
  }

  private sessionFile(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "session";
    return join(this.sessionsDir, `${safe}.json`);
  }

  private statCacheFile(cwdKey: string): string {
    const hash = sha256Hex(cwdKey).slice(0, 16);
    return join(this.statCacheDir, `${hash}.json`);
  }

  private loadSession(sessionId: string): SessionCheckpointFile {
    const hit = this.cache.get(sessionId);
    if (hit) return hit;
    const file = this.sessionFile(sessionId);
    let parsed: SessionCheckpointFile = { sessionId, entries: {}, deltas: {} };
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionCheckpointFile>;
        if (raw && typeof raw === "object") {
          parsed = {
            sessionId,
            base: raw.base && typeof raw.base === "object" ? raw.base : undefined,
            entries: raw.entries && typeof raw.entries === "object" ? raw.entries : {},
            deltas: raw.deltas && typeof raw.deltas === "object" ? raw.deltas : {},
          };
        }
      } catch {
        parsed = { sessionId, entries: {}, deltas: {} };
      }
    }
    this.cache.set(sessionId, parsed);
    return parsed;
  }

  private scheduleSaveSession(sessionId: string): void {
    this.dirtySessions.add(sessionId);
    if (this.activeSessionWrites.has(sessionId)) return;

    const run = (async () => {
      try {
        while (this.dirtySessions.has(sessionId)) {
          this.dirtySessions.delete(sessionId);
          const data = this.cache.get(sessionId);
          if (!data) break;
          const file = this.sessionFile(sessionId);
          const serialized = JSON.stringify(data);
          await writeFileAtomic(file, serialized).catch(() => undefined);
        }
      } finally {
        this.activeSessionWrites.delete(sessionId);
      }
    })();

    this.activeSessionWrites.set(sessionId, run);
  }

  private scheduleSaveStatCache(cwd: string, files: Record<string, FileEntryDigest>): void {
    const key = normalizeCwdKey(cwd);
    this.dirtyStatCaches.set(key, { cwd: resolve(cwd), files });
    if (this.activeStatCacheWrites.has(key)) return;

    const run = (async () => {
      try {
        while (this.dirtyStatCaches.has(key)) {
          const next = this.dirtyStatCaches.get(key)!;
          this.dirtyStatCaches.delete(key);
          const payload: WorkspaceStatCacheFile = {
            cwd: next.cwd,
            updatedAt: Date.now(),
            files: next.files,
          };
          await writeFileAtomic(this.statCacheFile(key), JSON.stringify(payload)).catch(() => undefined);
        }
      } finally {
        this.activeStatCacheWrites.delete(key);
      }
    })();

    this.activeStatCacheWrites.set(key, run);
  }

  private async blobExists(hash: string): Promise<boolean> {
    if (this.knownBlobs.has(hash)) return true;
    const blobPath = join(this.blobsDir, hash);
    const exists = await access(blobPath).then(() => true, () => false);
    if (exists) this.knownBlobs.add(hash);
    return exists;
  }

  private async ensureBlob(hash: string, content: Buffer): Promise<void> {
    if (this.knownBlobs.has(hash)) return;
    const blobPath = join(this.blobsDir, hash);
    try {
      await writeFile(blobPath, content, { flag: "wx" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw err;
    }
    this.knownBlobs.add(hash);
  }

  private getLatestSessionFilesForCwd(sessionId: string, cwdKey: string): Record<string, FileEntryDigest> | undefined {
    const data = this.loadSession(sessionId);
    let latestTime = -1;
    let latestCp: WorkspaceCheckpoint | undefined;

    for (const cp of Object.values(data.entries)) {
      if (normalizeCwdKey(cp.cwd) === cwdKey && cp.createdAt > latestTime) {
        latestTime = cp.createdAt;
        latestCp = cp;
      }
    }

    if (data.base && normalizeCwdKey(data.base.cwd) === cwdKey) {
      if (data.base.createdAt > latestTime) {
        latestTime = data.base.createdAt;
        latestCp = data.base;
      }
      if (data.deltas) {
        for (const delta of Object.values(data.deltas)) {
          if (normalizeCwdKey(delta.cwd) === cwdKey && delta.createdAt > latestTime) {
            latestTime = delta.createdAt;
            latestCp = applyDelta(data.base, delta);
          }
        }
      }
    }

    return latestCp?.files;
  }

  private async loadPrevSnapshot(cwd: string, sessionId?: string): Promise<Record<string, FileEntryDigest> | undefined> {
    const key = normalizeCwdKey(cwd);
    const inMem = this.lastSnapshotByCwd.get(key);
    if (inMem) return inMem;

    if (!this.statCacheLoaded.has(key)) {
      this.statCacheLoaded.add(key);
      try {
        const raw = await readFile(this.statCacheFile(key), "utf8");
        const parsed = JSON.parse(raw) as Partial<WorkspaceStatCacheFile>;
        if (parsed && parsed.files && typeof parsed.files === "object") {
          this.lastSnapshotByCwd.set(key, parsed.files);
          return parsed.files;
        }
      } catch {
        // No persisted stat-cache yet
      }
    }

    if (sessionId) {
      const fromSession = this.getLatestSessionFilesForCwd(sessionId, key);
      if (fromSession) {
        this.lastSnapshotByCwd.set(key, fromSession);
        return fromSession;
      }
    }

    return undefined;
  }

  private resolveCheckpoint(data: SessionCheckpointFile, entryId: string): WorkspaceCheckpoint | undefined {
    const direct = data.entries[entryId];
    if (direct) return direct;
    const delta = data.deltas?.[entryId];
    if (delta && data.base) {
      return applyDelta(data.base, delta);
    }
    return undefined;
  }

  private async scanFiles(rootDir: string): Promise<{ paths: string[]; truncated: boolean }> {
    const root = resolve(rootDir);
    const result: string[] = [];
    let truncated = false;

    const walk = async (current: string): Promise<void> => {
      if (truncated) return;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (truncated) return;
        const lower = entry.name.toLowerCase();
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(lower)) continue;
          await walk(join(current, entry.name));
        } else if (entry.isFile()) {
          if (lower === ".ds_store" || lower === "thumbs.db") continue;
          result.push(join(current, entry.name));
          if (result.length >= MAX_TRACKED_FILES) {
            truncated = true;
            return;
          }
        }
      }
    };

    await walk(root);
    return { paths: result, truncated };
  }

  /**
   * Background workspace cache warmup called when opening/focusing a session.
   * Loads existing stat-cache (or seeds from session checkpoints) without touching
   * workspace files; only performs a cold capture if no cache exists yet.
   */
  async warm(cwd: string, sessionId?: string): Promise<void> {
    const key = normalizeCwdKey(cwd);
    if (this.lastSnapshotByCwd.has(key) || this.inflightWarm.has(key)) return;

    const existing = await this.loadPrevSnapshot(cwd, sessionId);
    if (existing) return;

    const startedAt = Date.now();
    const promise = this.captureInternal(cwd, sessionId)
      .catch(() => undefined)
      .finally(() => {
        const cur = this.inflightWarm.get(key);
        if (cur && cur.startedAt === startedAt) this.inflightWarm.delete(key);
      });
    this.inflightWarm.set(key, { startedAt, promise });
    await promise;
  }

  private async captureInternal(cwd: string, sessionId?: string): Promise<WorkspaceCheckpoint> {
    const root = resolve(cwd);
    const key = normalizeCwdKey(root);
    const [prevFiles, scan] = await Promise.all([
      this.loadPrevSnapshot(root, sessionId),
      this.scanFiles(root),
    ]);
    const { paths, truncated } = scan;
    const files: Record<string, FileEntryDigest> = {};
    const skippedSet = new Set<string>();

    await runConcurrent(paths, IO_CONCURRENCY, async (fullPath) => {
      const rel = normalizeRel(relative(root, fullPath));
      try {
        const info = await stat(fullPath);
        if (!info.isFile()) return;
        if (info.size > MAX_FILE_BYTES) {
          skippedSet.add(rel);
          return;
        }
        const prev = prevFiles?.[rel];
        if (
          prev &&
          prev.size === info.size &&
          Math.abs(prev.mtimeMs - info.mtimeMs) < 1 &&
          (await this.blobExists(prev.sha256))
        ) {
          files[rel] = {
            sha256: prev.sha256,
            size: info.size,
            mtimeMs: info.mtimeMs,
          };
          return;
        }
        const buf = await readFile(fullPath);
        const hash = sha256Hex(buf);
        await this.ensureBlob(hash, buf);
        files[rel] = {
          sha256: hash,
          size: info.size,
          mtimeMs: info.mtimeMs,
        };
      } catch {
        // Record transiently unreadable existing paths so restore never treats them as newly created
        if (existsSync(fullPath)) {
          skippedSet.add(rel);
        }
      }
    });

    const skippedPaths = [...skippedSet].sort();
    this.lastSnapshotByCwd.set(key, files);
    this.scheduleSaveStatCache(root, files);
    return { cwd: root, createdAt: Date.now(), files, skippedPaths, truncated };
  }

  async capture(cwd: string, sessionId?: string): Promise<WorkspaceCheckpoint> {
    const key = normalizeCwdKey(cwd);
    const warming = this.inflightWarm.get(key);
    if (warming && Date.now() - warming.startedAt < 5_000) {
      const reused = await warming.promise;
      if (reused) return reused;
    }
    return this.captureInternal(cwd, sessionId);
  }

  bindEntry(sessionId: string, entryId: string, checkpoint: WorkspaceCheckpoint): void {
    const data = this.loadSession(sessionId);
    if (!data.deltas) data.deltas = {};
    this.lastSnapshotByCwd.set(normalizeCwdKey(checkpoint.cwd), checkpoint.files);

    // Migrate legacy multi-copy session files into compact base + deltas on first bind
    if (!data.base) {
      const legacyEntries = Object.entries(data.entries);
      if (legacyEntries.length > 0) {
        legacyEntries.sort((a, b) => a[1].createdAt - b[1].createdAt);
        const baseCp = legacyEntries[0][1];
        data.base = baseCp;
        const baseKey = normalizeCwdKey(baseCp.cwd);
        for (const [legacyId, legacyCp] of legacyEntries) {
          if (normalizeCwdKey(legacyCp.cwd) === baseKey) {
            data.deltas[legacyId] = computeDelta(baseCp, legacyCp);
            delete data.entries[legacyId];
          }
        }
      } else {
        data.base = checkpoint;
      }
    }

    if (data.base && normalizeCwdKey(data.base.cwd) === normalizeCwdKey(checkpoint.cwd)) {
      data.deltas[entryId] = computeDelta(data.base, checkpoint);
      delete data.entries[entryId];
    } else {
      data.entries[entryId] = checkpoint;
      delete data.deltas[entryId];
    }

    this.scheduleSaveSession(sessionId);
  }

  bindEntryAsync(
    sessionId: string,
    entryId: string,
    checkpointPromise: Promise<WorkspaceCheckpoint | undefined>,
    isCancelled?: () => boolean,
  ): void {
    let set = this.pendingBindings.get(sessionId);
    if (!set) {
      set = new Set();
      this.pendingBindings.set(sessionId, set);
    }
    const task = checkpointPromise
      .then((cp) => {
        if (cp && !isCancelled?.()) {
          this.bindEntry(sessionId, entryId, cp);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        set?.delete(task);
        if (set && set.size === 0) this.pendingBindings.delete(sessionId);
      });
    set.add(task);
  }

  async waitForPending(sessionId: string): Promise<void> {
    const set = this.pendingBindings.get(sessionId);
    if (!set || set.size === 0) return;
    await Promise.allSettled([...set]);
  }

  async flush(): Promise<void> {
    const pendingAll: Promise<unknown>[] = [];
    for (const set of this.pendingBindings.values()) {
      for (const p of set) pendingAll.push(p);
    }
    if (pendingAll.length > 0) {
      await Promise.allSettled(pendingAll);
    }
    await Promise.allSettled([
      ...this.activeSessionWrites.values(),
      ...this.activeStatCacheWrites.values(),
    ]);
  }

  hasCheckpoint(sessionId: string, entryId: string): boolean {
    const data = this.loadSession(sessionId);
    return Boolean(data.entries[entryId] || (data.base && data.deltas?.[entryId]));
  }

  getSessionBaseline(sessionId: string): WorkspaceCheckpoint | undefined {
    const data = this.loadSession(sessionId);
    let earliestTime = Number.POSITIVE_INFINITY;
    let earliest: WorkspaceCheckpoint | undefined;

    for (const cp of Object.values(data.entries)) {
      if (cp.createdAt < earliestTime) {
        earliestTime = cp.createdAt;
        earliest = cp;
      }
    }

    if (data.base) {
      if (data.deltas && Object.keys(data.deltas).length > 0) {
        let earliestDelta: WorkspaceCheckpointDelta | undefined;
        for (const delta of Object.values(data.deltas)) {
          if (delta.createdAt < earliestTime) {
            earliestTime = delta.createdAt;
            earliestDelta = delta;
          }
        }
        if (earliestDelta) {
          earliest =
            earliestDelta.deleted.length === 0 &&
            Object.keys(earliestDelta.upsert).length === 0 &&
            earliestDelta.skippedPaths === undefined
              ? data.base
              : applyDelta(data.base, earliestDelta);
        }
      } else if (data.base.createdAt < earliestTime) {
        earliestTime = data.base.createdAt;
        earliest = data.base;
      }
    }

    return earliest;
  }

  getBlobPath(sha256: string): string | undefined {
    if (!sha256) return undefined;
    const target = join(this.blobsDir, sha256);
    if (this.knownBlobs.has(sha256)) return target;
    if (existsSync(target)) {
      this.knownBlobs.add(sha256);
      return target;
    }
    return undefined;
  }

  async diffSinceBaseline(
    sessionId: string,
    cwd: string,
  ): Promise<{
    hasBaseline: boolean;
    added: Array<{ absPath: string; relPath: string }>;
    modified: Array<{ absPath: string; relPath: string; baselineSha: string }>;
    deleted: Array<{ absPath: string; relPath: string; baselineSha: string }>;
  }> {
    const baseline = this.getSessionBaseline(sessionId);
    if (!baseline) {
      return { hasBaseline: false, added: [], modified: [], deleted: [] };
    }
    const root = resolve(cwd);
    const { paths } = await this.scanFiles(root);
    const seenRel = new Set<string>();
    const added: Array<{ absPath: string; relPath: string }> = [];
    const modified: Array<{ absPath: string; relPath: string; baselineSha: string }> = [];
    const deleted: Array<{ absPath: string; relPath: string; baselineSha: string }> = [];

    const baselineSkippedKeys = new Set((baseline.skippedPaths ?? []).map(pathLookupKey));

    await runConcurrent(paths, IO_CONCURRENCY, async (fullPath) => {
      const rel = normalizeRel(relative(root, fullPath));
      seenRel.add(rel);
      const prev = baseline.files[rel];
      if (!prev) {
        if (!baselineSkippedKeys.has(pathLookupKey(rel))) {
          added.push({ absPath: fullPath, relPath: rel });
        }
        return;
      }
      try {
        const info = await stat(fullPath);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return;
        if (info.size === prev.size && Math.abs(info.mtimeMs - prev.mtimeMs) < 1) return;
        const buf = await readFile(fullPath);
        if (sha256Hex(buf) !== prev.sha256) {
          modified.push({ absPath: fullPath, relPath: rel, baselineSha: prev.sha256 });
        }
      } catch {
        // Ignore transient read failures
      }
    });

    for (const [rel, digest] of Object.entries(baseline.files)) {
      if (!seenRel.has(rel)) {
        const absPath = join(root, rel);
        if (!existsSync(absPath)) {
          deleted.push({ absPath, relPath: rel, baselineSha: digest.sha256 });
        }
      }
    }

    return { hasBaseline: true, added, modified, deleted };
  }

  private async planRestoreActions(
    target: WorkspaceCheckpoint,
    cwd: string,
  ): Promise<{
    toDelete: Array<{ rel: string; fullPath: string }>;
    toRestore: Array<{ rel: string; fullPath: string; blobPath: string }>;
    skippedLarge: string[];
  }> {
    const root = resolve(cwd);
    const hasExplicitSkipped = Array.isArray(target.skippedPaths);
    const trackedKeys = new Set(Object.keys(target.files).map(pathLookupKey));
    const skippedKeys = new Set((target.skippedPaths ?? []).map(pathLookupKey));

    const toDelete: Array<{ rel: string; fullPath: string }> = [];
    const toRestore: Array<{ rel: string; fullPath: string; blobPath: string }> = [];
    const skippedLargePresent: string[] = [];

    // 1. Identify files explicitly created AFTER the checkpoint (never delete pre-existing skipped/large files!)
    const { paths: currentPaths } = await this.scanFiles(root);
    await runConcurrent(currentPaths, IO_CONCURRENCY, async (fullPath) => {
      const rel = normalizeRel(relative(root, fullPath));
      const key = pathLookupKey(rel);
      if (trackedKeys.has(key)) return;
      if (skippedKeys.has(key)) {
        skippedLargePresent.push(rel);
        return;
      }
      try {
        const info = await stat(fullPath);
        if (!info.isFile()) return;
        // Legacy checkpoints created without skippedPaths: guard pre-existing files by birthtime/mtime
        if (!hasExplicitSkipped) {
          const oldestStamp = Math.min(info.mtimeMs, info.birthtimeMs || info.mtimeMs);
          if (oldestStamp < target.createdAt - 2_000) {
            skippedLargePresent.push(rel);
            return;
          }
        }
        if (target.truncated) {
          const oldestStamp = Math.min(info.mtimeMs, info.birthtimeMs || info.mtimeMs);
          if (oldestStamp < target.createdAt - 2_000) return;
        }
        // Only delete files we are certain did not exist when the checkpoint was captured
        if (info.size <= MAX_FILE_BYTES) {
          toDelete.push({ rel, fullPath });
        } else {
          skippedLargePresent.push(rel);
        }
      } catch {
        // Ignore already removed files
      }
    });

    // 2. Identify modified or deleted tracked files that need restoration from blobs
    const targetEntries = Object.entries(target.files);
    await runConcurrent(targetEntries, IO_CONCURRENCY, async ([rel, expected]) => {
      const fullPath = join(root, rel);
      const blobPath = join(this.blobsDir, expected.sha256);
      if (!(await this.blobExists(expected.sha256))) return;

      let needsRestore = false;
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.size === expected.size && Math.abs(info.mtimeMs - expected.mtimeMs) < 1) {
          return;
        }
        const currentBuf = await readFile(fullPath);
        if (sha256Hex(currentBuf) !== expected.sha256) {
          needsRestore = true;
        }
      } catch {
        needsRestore = true;
      }

      if (needsRestore) {
        toRestore.push({ rel, fullPath, blobPath });
      }
    });

    toDelete.sort((a, b) => a.rel.localeCompare(b.rel));
    toRestore.sort((a, b) => a.rel.localeCompare(b.rel));
    skippedLargePresent.sort();
    return { toDelete, toRestore, skippedLarge: skippedLargePresent };
  }

  async previewRestore(sessionId: string, entryId: string, cwd: string): Promise<CheckpointRestorePreview> {
    await this.waitForPending(sessionId);
    const data = this.loadSession(sessionId);
    const target = this.resolveCheckpoint(data, entryId);
    if (!target) {
      return {
        hasCheckpoint: false,
        toRestore: [],
        toDelete: [],
        skippedLarge: [],
        truncated: false,
      };
    }
    const plan = await this.planRestoreActions(target, cwd);
    return {
      hasCheckpoint: true,
      toRestore: plan.toRestore.map((x) => x.rel),
      toDelete: plan.toDelete.map((x) => x.rel),
      skippedLarge: plan.skippedLarge,
      truncated: target.truncated,
    };
  }

  async restore(sessionId: string, entryId: string, cwd: string): Promise<CheckpointRestoreReport> {
    await this.waitForPending(sessionId);
    const data = this.loadSession(sessionId);
    const target = this.resolveCheckpoint(data, entryId);
    if (!target) {
      return { hasCheckpoint: false, restoredFiles: 0, deletedFiles: 0 };
    }

    const root = resolve(cwd);
    const plan = await this.planRestoreActions(target, root);
    const restoredPaths: string[] = [];
    const deletedPaths: string[] = [];
    const deletedDirs = new Set<string>();

    // 1. Delete ONLY files confirmed to be newly created after the checkpoint
    await runConcurrent(plan.toDelete, IO_CONCURRENCY, async ({ rel, fullPath }) => {
      try {
        await rm(fullPath, { force: true });
        deletedPaths.push(rel);
        deletedDirs.add(dirname(fullPath));
      } catch {
        // Ignore already removed files
      }
    });

    // 2. Restore modified or deleted files from content-addressed blobs
    await runConcurrent(plan.toRestore, IO_CONCURRENCY, async ({ rel, fullPath, blobPath }) => {
      try {
        await mkdir(dirname(fullPath), { recursive: true });
        const blobBuf = await readFile(blobPath);
        await writeFile(fullPath, blobBuf);
        restoredPaths.push(rel);
      } catch {
        // Ignore individual restore failure
      }
    });

    const restoredFiles = restoredPaths.length;
    const deletedFiles = deletedPaths.length;

    // 3. Clean up empty directories left behind by deleted newly-created files
    const sortedDirs = [...deletedDirs].sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      let cur = dir;
      while (cur.length > root.length && cur.toLowerCase().startsWith(root.toLowerCase())) {
        try {
          const items = await readdir(cur);
          if (items.length === 0) {
            await rm(cur, { recursive: true, force: true });
            cur = dirname(cur);
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }

    // Invalidate in-memory snapshot for this cwd since files changed on disk
    this.lastSnapshotByCwd.delete(normalizeCwdKey(root));

    return {
      hasCheckpoint: true,
      restoredFiles,
      deletedFiles,
      restoredPaths: restoredPaths.sort(),
      deletedPaths: deletedPaths.sort(),
      skippedLargeFiles: plan.skippedLarge.length,
    };
  }

  forgetSession(sessionId: string): void {
    this.cache.delete(sessionId);
    this.dirtySessions.delete(sessionId);
    this.pendingBindings.delete(sessionId);
    const file = this.sessionFile(sessionId);
    if (existsSync(file)) {
      void rm(file, { force: true }).catch(() => undefined);
    }
  }
}
