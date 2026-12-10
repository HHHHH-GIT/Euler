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
