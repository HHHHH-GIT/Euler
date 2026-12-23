import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePiReleaseNodeModules, resolveRuntimePaths, type RuntimePaths } from "./runtime-paths";

// Compatible Pi SDK contract (installed via npm `@earendil-works/pi-coding-agent` & `@earendil-works/pi-ai`).
// At runtime, Electron dynamically loads the bundled portable or configured Pi kernel JS entry.
export const PI_SDK_COMPATIBLE_VERSION = "1.9.0";
export type PiSdk = typeof import("@earendil-works/pi-coding-agent");
export type PiAiSdk = typeof import("@earendil-works/pi-ai");
export type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  EventBus,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
  InlineExtension,
  PromptOptions,
  SessionEntry,
  SessionInfo,
  SessionTreeNode,
} from "@earendil-works/pi-coding-agent";

export interface LoadedPi {
  pi: PiSdk;
  piAi: PiAiSdk;
  version: string;
  agentDir: string;
  releaseNodeModules: string;
  runtimePaths: RuntimePaths;
}

// Pi resolves packages on every reload, from both scopes, before initializing
// extensions. A second copy would register another listener on the same bus.
// Only change the session's resource view, never the Pi CLI's persisted paths.
export function createEulerSettings(loaded: Pick<LoadedPi, "pi" | "runtimePaths">, cwd: string, agentDir: string) {
  const settings = loaded.pi.SettingsManager.create(cwd, agentDir);
  const bundled = loaded.runtimePaths.bundledSubagentsDir;
  if (!bundled) return settings;

  const global = settings.getGlobalSettings.bind(settings);
  const project = settings.getProjectSettings.bind(settings);
  const scoped = (source: ReturnType<typeof global>, user: boolean) => {
    let matched = false;
    const packages: NonNullable<typeof source.packages> = [];
    for (const entry of source.packages ?? []) {
      const path = typeof entry === "string" ? entry : entry.source;
      if (!/(?:^|[\\/])pi-hybrid-subagents[\\/]*$/i.test(path.trim())) {
        packages.push(entry);
      } else if (user && !matched) {
        packages.push(typeof entry === "string" ? bundled : { ...entry, source: bundled });
        matched = true;
      }
    }
    if (user && !matched) packages.push(bundled);
    return { ...source, packages };
  };
  settings.getGlobalSettings = () => scoped(global(), true);
  settings.getProjectSettings = () => scoped(project(), false);
  return settings;
}

let loading: Promise<LoadedPi> | undefined;

async function importPi(runtimePaths: RuntimePaths): Promise<LoadedPi> {
  const { version, releaseNodeModules } = resolvePiReleaseNodeModules(runtimePaths);
  const entryPath = join(releaseNodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piAiEntryPath = join(releaseNodeModules, "@earendil-works", "pi-ai", "dist", "index.js");
  if (!existsSync(entryPath) || !existsSync(piAiEntryPath)) {
    throw new Error(
      `未找到 Pi 内核运行库（期望位置：${releaseNodeModules}）。请确认安装包完整或配置 PI_RUNTIME_DIR。`,
    );
  }
  const [pi, piAi] = await Promise.all([
    import(pathToFileURL(entryPath).href) as Promise<PiSdk>,
    import(pathToFileURL(piAiEntryPath).href) as Promise<PiAiSdk>,
  ]);
  return { pi, piAi, version, agentDir: runtimePaths.agentDir, releaseNodeModules, runtimePaths };
}

export function loadPi(runtimePaths?: RuntimePaths): Promise<LoadedPi> {
  const resolved = runtimePaths ?? resolveRuntimePaths();
  loading ??= importPi(resolved).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
