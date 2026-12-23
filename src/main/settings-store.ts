import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { CustomRelayModelDto, CustomRelayProviderDto, ExpertModeConfig, ExpertModelRoute, ExpertVerificationMode, McpServerConfigDto, EulerApi, SettingsSnapshot, StreamingBehavior, ThinkingLevel, WorkspaceEntry } from "@shared/ipc";
import type { AgentSession, PiSdk } from "./pi-loader";
import { evaluateMutationPath } from "./permissions";
import { worktreesDirectory } from "./workspace-fs";

export const defaultWorkspace = process.cwd();
export const defaultContextWindow = 524_288;
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

type SettingsPatch = Parameters<EulerApi["updateSettings"]>[0];
type JsonObject = Record<string, unknown>;
interface Preferences {
  activeWorkspace: string;
  workspaces: WorkspaceEntry[];
  theme: SettingsSnapshot["theme"];
  defaultPermissionMode: SettingsSnapshot["defaultPermissionMode"];
  defaultStreamingBehavior: StreamingBehavior;
  defaultContextWindow: number;
  pinnedSessions: string[];
  sessionOrder: Record<string, string[]>;
  onboardingCompleted: boolean;
  imagePins: Record<string, string[]>;
  sessionModes: Record<string, boolean>;
  expertMode: ExpertModeConfig;
  codexFast: boolean;
  openaiFast: boolean;
}

export const DEFAULT_EXPERT_MODE_CONFIG: ExpertModeConfig = {
  defaultEnabled: false,
  reviewerRoute: null,
  reviewThreshold: 80,
  reuseReviewer: true, reviewerFallback: true,
  finalRepairLimit: 2,
  runMinutes: 120,
  runTokenLimit: 5_000_000,
  lightRoute: null,
  expertRoute: null,
  maxRejections: 2,
  autoEscalateSuffix: true,
  maxConcurrentPaths: 3,
  gitWorktreeIsolation: true,
  autoCleanupWorktrees: true,
  verificationMode: "command_and_review",
  reducedMotion: false,
};

function sanitizeExpertRoute(raw: unknown): ExpertModelRoute | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const modelId = typeof obj.modelId === "string" ? obj.modelId.trim() : "";
  if (!provider || !modelId) return null;
  const level = obj.thinkingLevel as ThinkingLevel | undefined;
  const thinkingLevel = level && thinkingLevels.includes(level) ? level : undefined;
  return thinkingLevel ? { provider, modelId, thinkingLevel } : { provider, modelId };
}

function sanitizeVerificationMode(raw: unknown): ExpertVerificationMode {
  if (raw === "command_only" || raw === "review_only" || raw === "command_and_review") return raw;
  return DEFAULT_EXPERT_MODE_CONFIG.verificationMode;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

export function normalizeExpertModeConfig(raw: unknown, base: ExpertModeConfig = DEFAULT_EXPERT_MODE_CONFIG): ExpertModeConfig {
  const obj = asObject(raw);
  if (!obj) return structuredClone(base);
  return {
    defaultEnabled: typeof obj.defaultEnabled === "boolean" ? obj.defaultEnabled : typeof obj.enabled === "boolean" ? obj.enabled : base.defaultEnabled,
    reviewThreshold: clampInt(obj.reviewThreshold, base.reviewThreshold, 0, 100),
    runMinutes: clampInt(obj.runMinutes, base.runMinutes ?? 120, 5, 1440),
    runTokenLimit: clampInt(obj.runTokenLimit, base.runTokenLimit ?? 5_000_000, 10000, 100_000_000),
    finalRepairLimit: clampInt(obj.finalRepairLimit, base.finalRepairLimit, 0, 2),
    reviewerRoute: obj.reviewerRoute === undefined ? base.reviewerRoute : sanitizeExpertRoute(obj.reviewerRoute),
    reviewerFallback: typeof obj.reviewerFallback === "boolean" ? obj.reviewerFallback : base.reviewerFallback,
    reviewerScope: obj.reviewerScope==="task"?"task":"path",
    reuseReviewer: typeof obj.reuseReviewer === "boolean" ? obj.reuseReviewer : base.reuseReviewer,
    lightRoute: obj.lightRoute === null ? null : (obj.lightRoute !== undefined ? sanitizeExpertRoute(obj.lightRoute) : base.lightRoute),
    expertRoute: obj.expertRoute === null ? null : (obj.expertRoute !== undefined ? sanitizeExpertRoute(obj.expertRoute) : base.expertRoute),
    maxRejections: obj.maxRejections !== undefined ? clampInt(obj.maxRejections, base.maxRejections, 0, 5) : base.maxRejections,
    autoEscalateSuffix: typeof obj.autoEscalateSuffix === "boolean" ? obj.autoEscalateSuffix : base.autoEscalateSuffix,
    maxConcurrentPaths: obj.maxConcurrentPaths !== undefined ? clampInt(obj.maxConcurrentPaths, base.maxConcurrentPaths, 1, 6) : base.maxConcurrentPaths,
    gitWorktreeIsolation: typeof obj.gitWorktreeIsolation === "boolean" ? obj.gitWorktreeIsolation : base.gitWorktreeIsolation,
    autoCleanupWorktrees: typeof obj.autoCleanupWorktrees === "boolean" ? obj.autoCleanupWorktrees : base.autoCleanupWorktrees,
    verificationMode: obj.verificationMode !== undefined ? sanitizeVerificationMode(obj.verificationMode) : base.verificationMode,
    reducedMotion: typeof obj.reducedMotion === "boolean" ? obj.reducedMotion : base.reducedMotion,
  };
}

function workspaceKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}

function isDirectory(path: string): boolean {
  try { return Boolean(statSync(path, { throwIfNoEntry: false })?.isDirectory()); }
  catch { return false; }
}

function readText(file: string, fallback: string): string {
  try { return readFileSync(file, "utf8").replace(/^\ufeff/, ""); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

function parseObject(text: string, name: string): JsonObject {
  const value = asObject(JSON.parse(text.replace(/^\ufeff/, "")));
  if (!value) throw new Error(`${name} must contain a JSON object.`);
  return value;
}

function readJson(file: string): JsonObject {
  return parseObject(readText(file, "{}"), basename(file));
}

function writeText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function writeJson(file: string, value: object): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function workspaceEntry(path: string, previous?: WorkspaceEntry): WorkspaceEntry {
  return { path, name: previous?.name || basename(path) || path, lastOpenedAt: Date.now(), gitBranch: previous?.gitBranch };
}

function readMcpFile(file: string) {
  const config = readJson(file);
  const servers = asObject(config.mcpServers);
  if (config.mcpServers !== undefined && !servers) throw new Error(`${file} must contain an mcpServers object.`);
  return { config, servers: servers ?? {} };
}

export class SettingsStore {
  private readonly preferencesPath: string;
  private readonly settingsPath: string;
  private readonly modelsPath: string;
  private readonly prefs: Preferences;

  constructor(
    readonly agentDir: string,
    readonly userDataDir: string,
    readonly cacheDir: string,
    fallbackWorkspaceDir?: string,
  ) {
    this.preferencesPath = join(userDataDir, "prefs.json");
    this.settingsPath = join(agentDir, "settings.json");
    this.modelsPath = join(agentDir, "models.json");
    const hasPrefsFile = existsSync(this.preferencesPath);
    let saved: JsonObject;
    try { saved = readJson(this.preferencesPath); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      saved = {};
    }
    const hadSavedWorkspaces = Array.isArray(saved.workspaces) && saved.workspaces.length > 0;
    const workspaces: WorkspaceEntry[] = [];
    for (const entry of Array.isArray(saved.workspaces) ? saved.workspaces : []) {
      if (typeof entry?.path !== "string" || !isAbsolute(entry.path)) continue;
      const path = resolve(entry.path);
      if (workspaces.some((workspace) => samePath(workspace.path, path))) continue;
      workspaces.push({ path, name: typeof entry.name === "string" && entry.name ? entry.name : basename(path) || path,
        lastOpenedAt: typeof entry.lastOpenedAt === "number" ? entry.lastOpenedAt : 0,
        gitBranch: typeof entry.gitBranch === "string" ? entry.gitBranch : undefined });
    }
    let active = workspaces.find(({ path }) => typeof saved.activeWorkspace === "string" && samePath(saved.activeWorkspace, path) && isDirectory(path));
    active ??= workspaces.find(({ path }) => isDirectory(path));
    if (!active) {
      const initialWorkspace = fallbackWorkspaceDir && isAbsolute(fallbackWorkspaceDir)
        ? resolve(fallbackWorkspaceDir)
        : (isDirectory(defaultWorkspace) ? defaultWorkspace : join(agentDir, "workspace"));
      if (!isDirectory(initialWorkspace)) {
        try { mkdirSync(initialWorkspace, { recursive: true }); } catch { /* ignore */ }
      }
      active = workspaceEntry(initialWorkspace);
      if (!workspaces.some(({ path }) => samePath(path, active!.path))) workspaces.push(active);
    }
    const pinnedSessions = Array.isArray(saved.pinnedSessions)
      ? [...new Set(saved.pinnedSessions.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : [];
    const sessionOrder: Record<string, string[]> = {};
    const savedOrder = asObject(saved.sessionOrder);
    if (savedOrder) {
      for (const [ws, list] of Object.entries(savedOrder)) {
        if (Array.isArray(list)) {
          sessionOrder[workspaceKey(ws)] = [
            ...new Set(list.filter((id): id is string => typeof id === "string" && id.trim().length > 0)),
          ];
        }
      }
    }
    this.prefs = {
      workspaces, activeWorkspace: active.path,
      theme: saved.theme === "dark" ? "dark" : "light",
      defaultPermissionMode: saved.defaultPermissionMode === "plan" || saved.defaultPermissionMode === "full" ? saved.defaultPermissionMode : "regular",
      defaultStreamingBehavior: saved.defaultStreamingBehavior === "followUp" ? "followUp" : "steer",
      defaultContextWindow: validTokenCount(saved.defaultContextWindow) ? saved.defaultContextWindow : defaultContextWindow,
      pinnedSessions,
      sessionOrder,
      onboardingCompleted: typeof saved.onboardingCompleted === "boolean"
        ? saved.onboardingCompleted
        : (hasPrefsFile && hadSavedWorkspaces),
      imagePins: Object.fromEntries(Object.entries(asObject(saved.imagePins) ?? {})
        .filter(([,refs]) => Array.isArray(refs) && refs.every(r=>typeof r==="string"))) as Record<string,string[]>,
      sessionModes: Object.fromEntries(Object.entries(asObject(saved.sessionModes) ?? {}).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>,
      expertMode: normalizeExpertModeConfig(saved.expertMode, DEFAULT_EXPERT_MODE_CONFIG),
      codexFast: saved.codexFast === true,
      openaiFast: saved.openaiFast === true,
    };
  }

  get activeWorkspace(): string { return this.prefs.activeWorkspace; }
  get workspaces(): WorkspaceEntry[] { return this.prefs.workspaces.map((workspace) => ({ ...workspace })); }
  get theme(): Preferences["theme"] { return this.prefs.theme; }
  get defaultPermissionMode(): Preferences["defaultPermissionMode"] { return this.prefs.defaultPermissionMode; }
  get defaultStreamingBehavior(): StreamingBehavior { return this.prefs.defaultStreamingBehavior; }
  get defaultContextWindow(): number { return this.prefs.defaultContextWindow; }
  get onboardingCompleted(): boolean { return this.prefs.onboardingCompleted; }

  markOnboardingCompleted(completed = true): void {
    if (this.prefs.onboardingCompleted === completed) return;
    this.savePreferences({ onboardingCompleted: completed });
  }

  ensureWorkspaceRegistered(inputPath: string): boolean {
    if (!inputPath || !isAbsolute(inputPath) || !isDirectory(inputPath)) return false;
    const resolved = resolve(inputPath);
    if (this.prefs.workspaces.some((item) => samePath(item.path, resolved))) return false;
    const next = [...this.prefs.workspaces, workspaceEntry(resolved)];
    this.savePreferences({ workspaces: next });
    return true;
  }

  isSessionPinned(sessionId: string): boolean {
    return this.prefs.pinnedSessions.includes(sessionId);
  }

  togglePinSession(sessionId: string): boolean {
    const exists = this.prefs.pinnedSessions.includes(sessionId);
    const next = exists
      ? this.prefs.pinnedSessions.filter((id) => id !== sessionId)
      : [sessionId, ...this.prefs.pinnedSessions];
    this.savePreferences({ pinnedSessions: next });
    return !exists;
  }

  getSessionOrder(workspacePath: string): string[] {
    return [...(this.prefs.sessionOrder[workspaceKey(workspacePath)] ?? [])];
  }

  setSessionOrder(workspacePath: string, orderedSessionIds: string[]): void {
    const key = workspaceKey(workspacePath);
    const deduped = [...new Set(orderedSessionIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
    this.savePreferences({
      sessionOrder: { ...this.prefs.sessionOrder, [key]: deduped },
    });
  }

  moveSessionOrder(sessionId: string, fromWorkspace: string, toWorkspace: string, insertBeforeId?: string): void {
    const fromKey = workspaceKey(fromWorkspace);
    const toKey = workspaceKey(toWorkspace);
    const nextOrder: Record<string, string[]> = { ...this.prefs.sessionOrder };
    if (nextOrder[fromKey]) {
      nextOrder[fromKey] = nextOrder[fromKey].filter((id) => id !== sessionId);
    }
    const targetList = (nextOrder[toKey] ?? []).filter((id) => id !== sessionId);
    if (insertBeforeId) {
      const idx = targetList.indexOf(insertBeforeId);
      if (idx >= 0) targetList.splice(idx, 0, sessionId);
      else targetList.unshift(sessionId);
    } else {
      targetList.unshift(sessionId);
    }
    nextOrder[toKey] = targetList;
    this.savePreferences({ sessionOrder: nextOrder });
  }

  removeSessionMetadata(sessionId: string): void {
    const nextPinned = this.prefs.pinnedSessions.filter((id) => id !== sessionId);
    const nextOrder: Record<string, string[]> = {};
    let orderChanged = false;
    for (const [key, list] of Object.entries(this.prefs.sessionOrder)) {
      const filtered = list.filter((id) => id !== sessionId);
      if (filtered.length !== list.length) orderChanged = true;
      nextOrder[key] = filtered;
    }
    if (nextPinned.length !== this.prefs.pinnedSessions.length || orderChanged || this.imagePins(sessionId).length || this.sessionMode(sessionId) !== undefined) {
      const sessionModes = { ...this.prefs.sessionModes };
      delete sessionModes[sessionId];
      const imagePins = {...this.prefs.imagePins};
      delete imagePins[sessionId];
      this.savePreferences({ pinnedSessions: nextPinned, sessionOrder: nextOrder, sessionModes, imagePins });
    }
  }

  selectWorkspace(inputPath: string): string {
    if (!isAbsolute(inputPath) || !isDirectory(inputPath)) throw new Error(`Workspace directory is unavailable: ${inputPath}`);
    const path = resolve(inputPath);
    const prior = this.prefs.workspaces.find((item) => samePath(item.path, path));
    const active = workspaceEntry(prior?.path ?? path, prior);
    const workspaces = prior ? this.prefs.workspaces.map((item) => item === prior ? active : item) : [...this.prefs.workspaces, active];
    this.savePreferences({ activeWorkspace: active.path, workspaces });
    return active.path;
  }

  removeWorkspace(path: string): WorkspaceEntry[] {
    if (samePath(path, this.activeWorkspace)) throw new Error("Select another active workspace before removing this folder.");
    this.savePreferences({ workspaces: this.prefs.workspaces.filter((item) => !samePath(item.path, path)) });
    return this.workspaces;
  }

  private savePreferences(patch: Partial<Preferences>): void {
    const next = { ...this.prefs, ...patch };
    writeJson(this.preferencesPath, next);
    Object.assign(this.prefs, next);
  }

  imagePins(id: string): string[] {
    return Array.isArray(this.prefs.imagePins[id]) ? [...this.prefs.imagePins[id]] : [];
  }
  saveImagePins(id: string, refs: string[]) {
    const imagePins = {...this.prefs.imagePins, [id]: refs};
    if (!refs.length) delete imagePins[id];
    this.savePreferences({imagePins});
  }

  get codexFast(): boolean { return this.prefs.codexFast; }
  fastFor(provider: string) {
    return provider === "openai" ? this.prefs.openaiFast : provider === "openai-codex" && this.prefs.codexFast;
  }
  setCodexFast(enabled: boolean, provider = "openai-codex") {
    if (provider === "openai") {
      if (this.prefs.openaiFast !== enabled) this.savePreferences({openaiFast:enabled});
      return;
    }
    if (this.prefs.codexFast !== enabled) this.savePreferences({ codexFast: enabled });
  }

  get expertMode(): ExpertModeConfig {
    return structuredClone(this.prefs.expertMode);
  }

  sessionMode(id: string): boolean | undefined {
    return Object.hasOwn(this.prefs.sessionModes, id) ? this.prefs.sessionModes[id] : undefined;
  }

  setSessionMode(id: string, enabled: boolean): void {
    if (this.sessionMode(id) !== enabled) this.savePreferences({ sessionModes: { ...this.prefs.sessionModes, [id]: enabled } });
  }

  updateExpertModeConfig(patch: Partial<ExpertModeConfig>): ExpertModeConfig {
    const next = normalizeExpertModeConfig(patch, this.prefs.expertMode);
    this.savePreferences({ expertMode: next });
    return structuredClone(next);
  }

  getPackages(): string[] {
    const { packages } = readJson(this.settingsPath);
    if (!Array.isArray(packages)) return [];
    return packages.flatMap((entry) => {
      const source = typeof entry === "string" ? entry : asObject(entry)?.source;
      return typeof source === "string" ? [source] : [];
    });
  }

  snapshot(cwd: string): SettingsSnapshot {
    const settings = readJson(this.settingsPath);
    const compaction = asObject(settings.compaction) ?? {};
    const level = settings.defaultThinkingLevel as SettingsSnapshot["defaultThinkingLevel"];
    return {
      agentDir: this.agentDir, userDataDir: this.userDataDir, cacheDir: this.cacheDir,
      defaultProvider: typeof settings.defaultProvider === "string" ? settings.defaultProvider : "",
      defaultModel: typeof settings.defaultModel === "string" ? settings.defaultModel : "",
      defaultThinkingLevel: thinkingLevels.includes(level) ? level : "medium",
      defaultContextWindow: this.defaultContextWindow,
      compaction: {
        enabled: compaction.enabled !== false,
        reserveTokens: validTokenCount(compaction.reserveTokens) ? compaction.reserveTokens : 32_768,
        keepRecentTokens: validTokenCount(compaction.keepRecentTokens) ? compaction.keepRecentTokens : 20_000,
      },
      packages: this.getPackages(),
      mcpServers: this.listMcpServers(cwd),
      modelsJsonRaw: readText(this.modelsPath, "{\n  \"providers\": {}\n}\n"),
      theme: this.theme, defaultPermissionMode: this.defaultPermissionMode, defaultStreamingBehavior: this.defaultStreamingBehavior,
      expertMode: this.expertMode,
      storagePaths: {
        agentDir: this.agentDir, userDataDir: this.userDataDir, cacheDir: this.cacheDir,
        sessionsDir: join(this.agentDir, "sessions"), subagentSessionsDir: join(this.agentDir, "subagent-sessions"),
        subagentArtifactsDir: join(this.agentDir, "subagent-artifacts"), worktreesDir: worktreesDirectory(),
      },
    };
  }

  update(patch: SettingsPatch): { modelsChanged: boolean } {
    const { theme, defaultPermissionMode, defaultStreamingBehavior, defaultContextWindow: window, compaction, defaultProvider, defaultModel, defaultThinkingLevel } = patch;
    if (theme !== undefined && theme !== "light" && theme !== "dark") throw new Error("Invalid theme.");
    if (defaultPermissionMode !== undefined && !["plan", "regular", "full"].includes(defaultPermissionMode)) throw new Error("Invalid permission mode.");
    if (defaultStreamingBehavior !== undefined && defaultStreamingBehavior !== "steer" && defaultStreamingBehavior !== "followUp") throw new Error("Invalid streaming behavior.");
    if (window !== undefined && !validTokenCount(window)) throw new Error("Context window must be a positive integer.");
    if (defaultThinkingLevel !== undefined && !thinkingLevels.includes(defaultThinkingLevel)) throw new Error("Invalid thinking level.");
    if (compaction && (typeof compaction.enabled !== "boolean" || !validTokenCount(compaction.reserveTokens) || !validTokenCount(compaction.keepRecentTokens))) {
      throw new Error("Compaction token counts must be positive integers.");
    }
    const settingsPatch = { defaultProvider, defaultModel, defaultThinkingLevel, compaction };
    if (Object.values(settingsPatch).some((value) => value !== undefined)) {
      const settings = readJson(this.settingsPath);
      for (const [key, value] of Object.entries(settingsPatch)) {
        if (value !== undefined) settings[key] = key === "compaction" ? { ...asObject(settings.compaction), ...compaction } : value;
      }
      writeJson(this.settingsPath, settings);
    }
    const modelsChanged = window !== undefined && window !== this.defaultContextWindow && this.applyDefaultContextWindowToModelsJson(window);
    if (theme !== undefined || defaultPermissionMode !== undefined || defaultStreamingBehavior !== undefined || window !== undefined) {
      this.savePreferences({
        theme: theme ?? this.theme,
        defaultPermissionMode: defaultPermissionMode ?? this.defaultPermissionMode,
        defaultStreamingBehavior: defaultStreamingBehavior ?? this.defaultStreamingBehavior,
        defaultContextWindow: window ?? this.defaultContextWindow,
      });
    }
    return { modelsChanged };
  }

  saveModelsJson(raw: string): void {
    const models = parseObject(raw, "models.json");
    if (models.providers !== undefined && !asObject(models.providers)) throw new Error("models.json providers must be an object.");
    writeText(this.modelsPath, `${raw.replace(/^\ufeff/, "").trimEnd()}\n`);
  }

  listCustomProviders(): CustomRelayProviderDto[] {
    const raw = readJson(this.modelsPath);
    const providers = asObject(raw.providers) ?? {};
    const out: CustomRelayProviderDto[] = [];
    for (const [id, value] of Object.entries(providers)) {
      const cfg = asObject(value);
      if (!cfg) continue;
      const baseUrl = typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim() : "";
      const api = typeof cfg.api === "string" ? cfg.api.trim() : "";
      const apiKey = typeof cfg.apiKey === "string" ? cfg.apiKey : "";
      const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
      // Only treat entries that define a custom endpoint or explicit custom models as custom relays
      // (built-in override-only entries like modelOverrides remain untouched).
      if (!baseUrl && rawModels.length === 0) continue;
      const models: CustomRelayModelDto[] = rawModels.flatMap((entry): CustomRelayModelDto[] => {
        const m = asObject(entry);
        if (!m || typeof m.id !== "string" || !m.id.trim()) return [];
        return [{
          id: m.id.trim(),
          name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : undefined,
          contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : undefined,
          maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : undefined,
          reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
        }];
      });
      out.push({
        id,
        name: typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : undefined,
        api: api || "openai-completions",
        baseUrl,
        apiKey,
        models,
      });
    }
    return out;
  }

  upsertCustomProvider(dto: CustomRelayProviderDto): CustomRelayProviderDto[] {
    const id = dto.id.trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
      throw new Error("服务商 ID 仅支持英文字母、数字、短横线或下划线（如 my-relay）。");
    }
    const baseUrl = dto.baseUrl.trim();
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("请输入合法的 HTTP/HTTPS 接口地址（Base URL）。");
    }
    const api = dto.api.trim() || "openai-completions";
    const apiKey = dto.apiKey.trim();
    const root = readJson(this.modelsPath);
    const providers = { ...(asObject(root.providers) ?? {}) };
    const existing = asObject(providers[id]) ?? {};
    const existingModelsById = new Map<string, JsonObject>();
    if (Array.isArray(existing.models)) {
      for (const rawModel of existing.models) {
        const obj = asObject(rawModel);
        if (obj && typeof obj.id === "string" && obj.id.trim()) {
          existingModelsById.set(obj.id.trim(), obj);
        }
      }
    }
    const defaultThinkingMap = (modelId: string, reasoning: boolean): Record<string, string | null> | undefined => {
      if (!reasoning) return undefined;
      const lower = modelId.toLowerCase();
      if (/^gpt-6\./.test(lower)) {
        return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
      }
      if (
        api === "openai-responses" ||
        api === "openai-codex-responses" ||
        api === "azure-openai-responses" ||
        /^gpt-[5-9]/.test(lower)
      ) {
        return { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
      }
      if (api === "anthropic-messages" || /claude/.test(lower)) {
        return { low: "low", medium: "medium", high: "high", xhigh: "high", max: "max" };
      }
      return { xhigh: "xhigh", max: "max" };
    };
    const cleanModels = dto.models
      .map((m) => {
        const modelId = m.id.trim();
        const reasoning = m.reasoning ?? true;
        const prevModel = existingModelsById.get(modelId);
        const existingThinkingMap = asObject(prevModel?.thinkingLevelMap);
        const thinkingLevelMap = reasoning
          ? (existingThinkingMap ?? defaultThinkingMap(modelId, reasoning))
          : undefined;
        const prevRest = prevModel ? { ...prevModel } : {};
        delete prevRest.thinkingLevelMap;
        return {
          ...prevRest,
          id: modelId,
          name: m.name?.trim() || modelId,
          api,
          reasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          input: ["text", "image"] as const,
          contextWindow: m.contextWindow && m.contextWindow > 0 ? m.contextWindow : this.defaultContextWindow,
          maxTokens: m.maxTokens && m.maxTokens > 0 ? m.maxTokens : 32_768,
          cost: asObject(prevModel?.cost) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      })
      .filter((m) => Boolean(m.id));
    if (cleanModels.length === 0) {
      throw new Error("请至少填写一个模型 ID（例如 gpt-5.2 或 claude-sonnet-4-5）。");
    }

    const nextEntry: JsonObject = {
      ...existing,
      ...(dto.name?.trim() ? { name: dto.name.trim() } : {}),
      api,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      models: cleanModels,
    };
    if (!dto.name?.trim()) delete nextEntry.name;
    if (!apiKey) delete nextEntry.apiKey;
    providers[id] = nextEntry;
    writeJson(this.modelsPath, { ...root, providers });
    return this.listCustomProviders();
  }

  deleteCustomProvider(providerId: string): CustomRelayProviderDto[] {
    const id = providerId.trim();
    const root = readJson(this.modelsPath);
    const providers = { ...(asObject(root.providers) ?? {}) };
    const existing = asObject(providers[id]);
    if (!existing) return this.listCustomProviders();

    if (existing.modelOverrides && Object.keys(asObject(existing.modelOverrides) ?? {}).length > 0) {
      const rest = { ...existing };
      delete rest.baseUrl;
      delete rest.api;
      delete rest.apiKey;
      delete rest.models;
      delete rest.name;
      providers[id] = rest;
    } else {
      delete providers[id];
    }
    writeJson(this.modelsPath, { ...root, providers });
    return this.listCustomProviders();
  }

  applyDefaultContextWindowToModelsJson(limit: number): boolean {
    if (!validTokenCount(limit)) throw new Error("Context window must be a positive integer.");
    const models = readJson(this.modelsPath);
    const catalog = readJson(join(this.agentDir, "models-store.json"));
    const providers = asObject(models.providers) ?? {};
    let changed = false;
    for (const [name, config] of Object.entries(providers)) {
      const provider = asObject(config);
      const cached = Object.hasOwn(catalog, name) ? asObject(catalog[name]) : undefined;
      if (!provider || !cached) continue;
      const entries = [...(Array.isArray(cached.models) ? cached.models : []), ...(Array.isArray(provider.models) ? provider.models : [])];
      const overrides = asObject(provider.modelOverrides) ?? {};
      const ids = new Set(Object.keys(overrides));
      for (const entry of entries) {
        const id = asObject(entry)?.id;
        if (typeof id === "string" && id) ids.add(id);
      }
      provider.modelOverrides = Object.fromEntries([...ids].map((id) => {
        const override = Object.hasOwn(overrides, id) ? asObject(overrides[id]) : undefined;
        if (override?.contextWindow !== limit) changed = true;
        return [id, { ...override, contextWindow: limit }];
      }));
    }
    if (changed) writeJson(this.modelsPath, models);
    return changed;
  }

  private mcpPath(cwd: string, scope: McpServerConfigDto["scope"], writing = false): string {
    if (scope === "global") return join(this.agentDir, "mcp.json");
    if (scope !== "project") throw new Error("Invalid MCP server scope.");
    const file = join(cwd, ".pi", "mcp.json");
    if (writing && !evaluateMutationPath(file, cwd)) throw new Error("The project MCP configuration must be inside the workspace.");
    return file;
  }

  listMcpServers(cwd: string): McpServerConfigDto[] {
    return (["global", "project"] as const).flatMap((scope) => {
      const { servers } = readMcpFile(this.mcpPath(cwd, scope));
      return Object.entries(servers).flatMap(([name, value]): McpServerConfigDto[] => {
        const server = asObject(value);
        if (!server) return [];
        return [{ name, scope,
          command: typeof server.command === "string" ? server.command : undefined,
          args: Array.isArray(server.args) ? server.args.filter((item): item is string => typeof item === "string") : undefined,
          url: typeof server.url === "string" ? server.url : undefined,
          env: server.env === undefined ? undefined : Object.fromEntries(Object.entries(asObject(server.env) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
          exposure: server.exposure === "direct" ? "direct" : server.exposure === "deferred" ? "search" : undefined,
          enabled: typeof server.enabled === "boolean" ? server.enabled : undefined,
        }];
      });
    });
  }

  upsertMcpServer(cwd: string, dto: McpServerConfigDto): McpServerConfigDto[] {
    const name = dto.name.trim();
    if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("MCP server names can contain letters, numbers, hyphens and underscores.");
    const file = this.mcpPath(cwd, dto.scope, true);
    const { config, servers } = readMcpFile(file);
    const previous = Object.hasOwn(servers, name) ? asObject(servers[name]) : undefined;
    const server: JsonObject = { ...previous };
    const command = dto.command?.trim();
    const url = dto.url?.trim();
    if (command && url) throw new Error("Choose a command or an HTTP URL for the MCP server.");
    if (command) {
      if ("url" in server) {
        for (const key of ["url", "headers", "auth", "oauth"]) delete server[key];
      }
      Object.assign(server, { command, type: "stdio" });
      if (dto.args !== undefined) server.args = dto.args;
      if (dto.env !== undefined) server.env = dto.env;
    } else if (url) {
      if (!["https:", "http:"].includes(new URL(url).protocol)) throw new Error("MCP server URLs must use HTTP or HTTPS.");
      for (const key of ["command", "args", "env", "cwd"]) delete server[key];
      Object.assign(server, { url, type: "http" });
    } else if (!previous?.command && !previous?.url) {
      const globals = readMcpFile(this.mcpPath(cwd, "global")).servers;
      if (dto.scope !== "project" || !Object.hasOwn(globals, name)) throw new Error("Enter an MCP server command or HTTP URL.");
    }
    if (dto.exposure !== undefined) {
      if (dto.exposure !== "direct" && dto.exposure !== "search") throw new Error("Invalid MCP tool exposure.");
      server.exposure = dto.exposure === "search" ? "deferred" : "direct";
    }
    if (dto.enabled !== undefined) server.enabled = dto.enabled;
    writeJson(file, { ...config, mcpServers: { ...servers, [name]: server } });
    return this.listMcpServers(cwd);
  }

  removeMcpServer(cwd: string, name: string, scope: McpServerConfigDto["scope"]): McpServerConfigDto[] {
    const file = this.mcpPath(cwd, scope, true);
    const { config, servers } = readMcpFile(file);
    if (Object.hasOwn(servers, name)) {
      delete servers[name];
      writeJson(file, { ...config, mcpServers: servers });
    }
    return this.listMcpServers(cwd);
  }

  async changePackage(pi: PiSdk, cwd: string, settingsManager: AgentSession["settingsManager"], input: string, install: boolean): Promise<string[]> {
    const source = input.trim();
    if (!source) throw new Error("Enter a Pi package source.");
    await settingsManager.flush();
    await settingsManager.reload();
    // Persist edits against the original config, without the desktop-only package selection.
    const persisted = pi.SettingsManager.create(cwd, this.agentDir, { projectTrusted: settingsManager.isProjectTrusted() });
    const manager = new pi.DefaultPackageManager({ cwd, agentDir: this.agentDir, settingsManager: persisted, commandOutput: "capture" });
    if (install) await manager.installAndPersist(source);
    else if (!await manager.removeAndPersist(source)) throw new Error(`Package is not configured: ${source}`);
    await persisted.flush();
    const [failure] = persisted.drainErrors();
    if (failure) throw failure.error;
    await settingsManager.reload();
    return this.getPackages();
  }
}
