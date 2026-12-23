import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const INSTALL_MARKER_FILE = "install-root.json";
export const FALLBACK_PI_VERSION = "1.9.0";

export interface InstallRootMarker {
  mode?: "portable" | "installed";
  version?: string;
  piVersion?: string;
  installedAt?: string;
}

export interface RuntimePaths {
  mode: "portable" | "dev";
  /** Root directory selected by the user during installation (undefined in dev mode). */
  installRoot?: string;
  /** Pi coding agent data dir (sessions, memories, auth.json, models.json, settings.json, subagent-*). */
  agentDir: string;
  /** Directory containing bundled or external Pi kernel (`releases/<ver>/node_modules` or `node_modules`). */
  piRuntimeDir: string;
  /** The matching subagent package for this build (repository or portable runtime). */
  bundledSubagentsDir?: string;
  /** Electron userData dir (prefs.json, logs). */
  userDataDir: string;
  /** Electron disk cache dir. */
  cacheDir: string;
  /** Process temp dir (TEMP/TMP/TMPDIR). */
  tempDir: string;
  /** npm package cache dir. */
  npmCacheDir: string;
  /** Isolated git worktrees base dir. */
  worktreesDir: string;
  /** Default workspace directory when no saved workspaces exist. */
  defaultWorkspaceDir: string;
  /** Preferred Pi core version hint from install marker. */
  piVersionHint?: string;
}

export interface ResolveRuntimePathsOptions {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
  devAppDir?: string;
}

function tryReadMarker(dir: string): InstallRootMarker | undefined {
  const markerPath = join(dir, INSTALL_MARKER_FILE);
  try {
    if (!existsSync(markerPath)) return undefined;
    const raw = readFileSync(markerPath, "utf8").replace(/^\ufeff/, "");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as InstallRootMarker)
      : {};
  } catch {
    return undefined;
  }
}

function detectInstallRoot(execPath: string, env: NodeJS.ProcessEnv): { root: string; marker: InstallRootMarker } | undefined {
  const explicitHome = env.EULER_HOME?.trim() || env.PI_DESKTOP_HOME?.trim();
  if (explicitHome && isAbsolute(explicitHome)) {
    const resolved = resolve(explicitHome);
    return { root: resolved, marker: tryReadMarker(resolved) ?? { mode: "portable" } };
  }

  const execDir = dirname(resolve(execPath));
  const candidates = [
    execDir,
    dirname(execDir), // Standard installer layout: <INSTALL_DIR>\app\Euler.exe
    dirname(dirname(execDir)),
  ];
  for (const candidate of candidates) {
    const marker = tryReadMarker(candidate);
    if (marker) {
      return { root: candidate, marker };
    }
  }
  return undefined;
}

function isDir(dir: string): boolean {
  try {
    return Boolean(statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

/**
 * Resolve all Euler & Pi runtime paths.
 *
 * Priority:
 * 1. Explicit `EULER_HOME` (or legacy `PI_DESKTOP_HOME`) env var OR `install-root.json` beside/above `process.execPath`
 *    -> Self-contained portable/installed layout where 100% of app + kernel + data + cache + temp
 *       stay inside `<INSTALL_DIR>`.
 * 2. Standard / Dev mode -> respects `PI_CODING_AGENT_DIR` (falling back to `~/.pi/agent`) and
 *    optional overrides (`PI_RUNTIME_DIR`, `EULER_BASE_TEMP`, `PI_NPM_CACHE`, `PI_SUBAGENTS_WORKTREES_DIR`),
 *    keeping desktop state cleanly under `<agentDir>/desktop-data` unless overridden.
 */
export function resolveRuntimePaths(options?: ResolveRuntimePathsOptions): RuntimePaths {
  const execPath = options?.execPath ?? process.execPath;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? homedir();
  const cwd = options?.cwd ?? process.cwd();
  const detected = detectInstallRoot(execPath, env);

  if (detected) {
    const installRoot = detected.root;
    const dataRoot = join(installRoot, "data");
    const piRuntimeDir = env.PI_RUNTIME_DIR?.trim()
      ? resolve(env.PI_RUNTIME_DIR.trim())
      : join(installRoot, "pi-runtime");
    const agentDir = env.PI_CODING_AGENT_DIR?.trim()
      ? resolve(env.PI_CODING_AGENT_DIR.trim())
      : join(dataRoot, "pi");
    const baseTempOverride = env.EULER_BASE_TEMP?.trim() || env.PI_DESKTOP_BASE_TEMP?.trim();
    const baseTemp = baseTempOverride
      ? resolve(baseTempOverride)
      : dataRoot;
    const bundledSubagentsDir = join(piRuntimeDir, "packages", "pi-hybrid-subagents");

    return {
      mode: "portable",
      installRoot,
      agentDir,
      piRuntimeDir,
      bundledSubagentsDir: existsSync(bundledSubagentsDir) ? bundledSubagentsDir : undefined,
      userDataDir: join(baseTemp, "userData"),
      cacheDir: join(baseTemp, "cache"),
      tempDir: join(baseTemp, "tmp"),
      npmCacheDir: env.PI_NPM_CACHE?.trim() ? resolve(env.PI_NPM_CACHE.trim()) : join(dataRoot, "npm-cache"),
      worktreesDir: env.PI_SUBAGENTS_WORKTREES_DIR?.trim()
        ? resolve(env.PI_SUBAGENTS_WORKTREES_DIR.trim())
        : join(dataRoot, "worktrees"),
      defaultWorkspaceDir: join(installRoot, "workspace"),
      piVersionHint: detected.marker.piVersion,
    };
  }

  const agentDir = env.PI_CODING_AGENT_DIR?.trim()
    ? resolve(env.PI_CODING_AGENT_DIR.trim())
    : join(home, ".pi", "agent");
  const piRuntimeDir = env.PI_RUNTIME_DIR?.trim()
    ? resolve(env.PI_RUNTIME_DIR.trim())
    : isDir(join(agentDir, "install"))
      ? join(agentDir, "install")
      : cwd;
  const devBaseTempOverride = env.EULER_BASE_TEMP?.trim() || env.PI_DESKTOP_BASE_TEMP?.trim();
  const baseTemp = devBaseTempOverride
    ? resolve(devBaseTempOverride)
    : join(agentDir, "desktop-data");
  const repoSubagents = join(options?.devAppDir ?? cwd, "packages", "pi-hybrid-subagents");

  return {
    mode: "dev",
    agentDir,
    piRuntimeDir,
    bundledSubagentsDir: existsSync(repoSubagents) ? repoSubagents : undefined,
    userDataDir: join(baseTemp, "userData"),
    cacheDir: join(baseTemp, "cache"),
    tempDir: join(baseTemp, "tmp"),
    npmCacheDir: env.PI_NPM_CACHE?.trim() ? resolve(env.PI_NPM_CACHE.trim()) : join(baseTemp, "npm-cache"),
    worktreesDir: env.PI_SUBAGENTS_WORKTREES_DIR?.trim()
      ? resolve(env.PI_SUBAGENTS_WORKTREES_DIR.trim())
      : join(baseTemp, "worktrees"),
    defaultWorkspaceDir: isDir(cwd) ? cwd : join(agentDir, "workspace"),
  };
}

/**
 * Apply resolved runtime paths to process.env and ensure required directories and
 * first-run portable bootstrap config exist inside the chosen root.
 */
export function applyRuntimePathsToProcess(paths: RuntimePaths): void {
  const dirsToCreate = [
    paths.agentDir,
    paths.userDataDir,
    paths.cacheDir,
    paths.tempDir,
    paths.npmCacheDir,
    paths.worktreesDir,
  ];
  if (paths.mode === "portable") {
    dirsToCreate.push(paths.defaultWorkspaceDir);
  }
  for (const dir of dirsToCreate) {
    mkdirSync(dir, { recursive: true });
  }

  if (paths.installRoot) {
    process.env.EULER_HOME = paths.installRoot;
    process.env.PI_DESKTOP_HOME = paths.installRoot;
  }
  process.env.PI_CODING_AGENT_DIR = paths.agentDir;
  process.env.PI_RUNTIME_DIR = paths.piRuntimeDir;
  process.env.EULER_GUI = "1";
  process.env.PI_DESKTOP_GUI = "1";
  process.env.PI_SUBAGENTS_WORKTREES_DIR = paths.worktreesDir;
  process.env.PI_SUBAGENTS_TEMP_DIR = paths.tempDir;
  process.env.TEMP = paths.tempDir;
  process.env.TMP = paths.tempDir;
  process.env.TMPDIR = paths.tempDir;
  process.env.npm_config_cache = paths.npmCacheDir;

  if (paths.mode === "portable" && paths.bundledSubagentsDir) {
    ensurePortableSubagentsPackage(paths.agentDir, paths.bundledSubagentsDir);
  }
}

/**
 * Ensure settings.json registers the bundled `pi-hybrid-subagents` package on fresh installs,
 * and auto-heal its path if the user later relocates the portable install folder.
 */
export function ensurePortableSubagentsPackage(agentDir: string, bundledSubagentsDir: string): void {
  const settingsPath = join(agentDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\ufeff/, "")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>;
      }
    } catch {
      return;
    }
  }

  const rawPackages = Array.isArray(settings.packages) ? [...settings.packages] : [];
  const normalizedTarget = resolve(bundledSubagentsDir).toLowerCase();
  let hasTarget = false;
  let changed = false;

  const updatedPackages = rawPackages.map((entry) => {
    const source = typeof entry === "string"
      ? entry
      : (entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string"
        ? (entry as { source: string }).source
        : undefined);
    if (!source) return entry;
    const isSubagents = /pi-hybrid-subagents[\\/]*$/i.test(source.trim());
    if (!isSubagents) return entry;
    if (resolve(source).toLowerCase() === normalizedTarget) {
      hasTarget = true;
      return entry;
    }
    if (!existsSync(source)) {
      hasTarget = true;
      changed = true;
      return typeof entry === "string" ? bundledSubagentsDir : { ...(entry as Record<string, unknown>), source: bundledSubagentsDir };
    }
    hasTarget = true;
    return entry;
  });

  if (!hasTarget) {
    updatedPackages.push(bundledSubagentsDir);
    changed = true;
  }

  if (changed || !existsSync(settingsPath)) {
    settings.packages = updatedPackages;
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  }
}

/**
 * Resolve the Pi SDK `node_modules` directory containing `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai`.
 */
export function resolvePiReleaseNodeModules(paths: RuntimePaths): { version: string; releaseNodeModules: string } {
  let version = paths.piVersionHint || FALLBACK_PI_VERSION;
  const versionMarkerPath = join(paths.piRuntimeDir, "current-version");
  if (existsSync(versionMarkerPath)) {
    try {
      const marker = readFileSync(versionMarkerPath, "utf8").trim();
      if (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(marker)) {
        version = marker;
      }
    } catch {
      // Ignore unreadable version marker
    }
  }

  const candidates = [
    join(paths.piRuntimeDir, "releases", version, "node_modules"),
    join(paths.piRuntimeDir, "node_modules"),
    join(paths.agentDir, "install", "releases", version, "node_modules"),
    join(process.cwd(), "node_modules"),
  ];

  for (const candidate of candidates) {
    const entry = join(candidate, "@earendil-works", "pi-coding-agent", "dist", "index.js");
    if (existsSync(entry)) {
      return { version, releaseNodeModules: candidate };
    }
  }

  return { version, releaseNodeModules: candidates[0] };
}
