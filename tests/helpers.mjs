import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "..");
export const SUBAGENTS_ROOT = process.env.PI_SUBAGENTS_ROOT || join(REPO_ROOT, "packages", "pi-hybrid-subagents");

function resolvePiNodeModules() {
  const candidates = [
    process.env.PI_RELEASE_NODE_MODULES,
    join(REPO_ROOT, "node_modules"),
    process.env.PI_CODING_AGENT_DIR
      ? join(process.env.PI_CODING_AGENT_DIR, "install", "releases", "1.9.0", "node_modules")
      : undefined,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "@earendil-works", "pi-coding-agent", "dist", "index.js"))) {
      return dir;
    }
  }
  return join(REPO_ROOT, "node_modules");
}

export const PI_RELEASE_NODE_MODULES = resolvePiNodeModules();

const TEST_TEMP_BASE = process.env.EULER_TEST_TEMP_DIR || process.env.PI_TEST_TEMP_DIR || join(tmpdir(), "euler-tests");

export function makeTempDir(prefix = "case") {
  mkdirSync(TEST_TEMP_BASE, { recursive: true });
  const canonicalBase = realpathSync.native(TEST_TEMP_BASE);
  const dir = join(canonicalBase, `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on Windows file handles
      }
    },
  };
}

let cachedJiti;

export function getJiti() {
  if (cachedJiti) return cachedJiti;
  const req = createRequire(import.meta.url);
  const jitiCandidates = [
    join(PI_RELEASE_NODE_MODULES, "jiti", "lib", "jiti.cjs"),
    join(REPO_ROOT, "node_modules", "jiti", "lib", "jiti.cjs"),
  ];
  const jitiPath = jitiCandidates.find((p) => existsSync(p));
  if (!jitiPath) {
    throw new Error(`jiti not found in: ${jitiCandidates.join(", ")}`);
  }
  const { createJiti } = req(jitiPath);
  cachedJiti = createJiti(import.meta.url, {
    interopDefault: true,
    moduleCache: false,
    alias: {
      "@shared": join(REPO_ROOT, "src", "shared"),
      "@subagent-shell-policy": join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "shell-policy.ts"),
      "@earendil-works/pi-coding-agent": join(PI_RELEASE_NODE_MODULES, "@earendil-works", "pi-coding-agent", "dist", "index.js"),
      "@earendil-works/pi-ai": join(PI_RELEASE_NODE_MODULES, "@earendil-works", "pi-ai", "dist", "index.js"),
      "@earendil-works/pi-agent-core": join(PI_RELEASE_NODE_MODULES, "@earendil-works", "pi-agent-core", "dist", "index.js"),
      typebox: join(PI_RELEASE_NODE_MODULES, "typebox", "build", "index.mjs"),
    },
  });
  return cachedJiti;
}

export async function importTs(absPath) {
  return getJiti().import(absPath);
}
