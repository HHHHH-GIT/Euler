import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const {
  INSTALL_MARKER_FILE,
  ensurePortableSubagentsPackage,
  resolvePiReleaseNodeModules,
  resolveRuntimePaths,
} = await importTs(join(REPO_ROOT, "src", "main", "runtime-paths.ts"));
const { SettingsStore } = await importTs(join(REPO_ROOT, "src", "main", "settings-store.ts"));

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !rel.includes(":");
}

test("resolveRuntimePaths detects portable install-root.json and keeps 100% of paths inside <INSTALL_DIR>", () => {
  const { dir, cleanup } = makeTempDir("portable-root");
  try {
    const appDir = join(dir, "app");
    const bundledSubagents = join(dir, "pi-runtime", "packages", "pi-hybrid-subagents");
    const bundledEntry = join(dir, "pi-runtime", "releases", "1.9.0", "node_modules", "@earendil-works", "pi-coding-agent", "dist");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(bundledSubagents, { recursive: true });
    mkdirSync(bundledEntry, { recursive: true });
    writeFileSync(join(bundledEntry, "index.js"), "export {};\n", "utf8");
    writeFileSync(join(dir, "pi-runtime", "current-version"), "1.9.0\n", "utf8");
    writeFileSync(
      join(dir, INSTALL_MARKER_FILE),
      JSON.stringify({ mode: "portable", version: "0.1.0", piVersion: "1.9.0" }),
      "utf8",
    );

    const fakeExe = join(appDir, "Euler.exe");
    const paths = resolveRuntimePaths({ execPath: fakeExe, env: {} });

    assert.equal(paths.mode, "portable");
    assert.equal(paths.installRoot, dir);
    for (const [label, p] of Object.entries({
      agentDir: paths.agentDir,
      piRuntimeDir: paths.piRuntimeDir,
      userDataDir: paths.userDataDir,
      cacheDir: paths.cacheDir,
      tempDir: paths.tempDir,
      npmCacheDir: paths.npmCacheDir,
      worktreesDir: paths.worktreesDir,
      defaultWorkspaceDir: paths.defaultWorkspaceDir,
    })) {
      assert.equal(isInside(dir, p), true, `${label} (${p}) must stay inside installRoot (${dir})`);
    }

    assert.equal(paths.bundledSubagentsDir, bundledSubagents);
    const resolvedPi = resolvePiReleaseNodeModules(paths);
    assert.equal(resolvedPi.version, "1.9.0");
    assert.equal(isInside(dir, resolvedPi.releaseNodeModules), true);

    // First-run portable package seeding & relocation self-healing
    mkdirSync(paths.agentDir, { recursive: true });
    ensurePortableSubagentsPackage(paths.agentDir, bundledSubagents);
    const settings1 = JSON.parse(readFileSync(join(paths.agentDir, "settings.json"), "utf8"));
    assert.deepEqual(settings1.packages, [bundledSubagents]);

    // Simulate user moving install folder: stale package path should auto-heal
    writeFileSync(
      join(paths.agentDir, "settings.json"),
      JSON.stringify({ packages: ["Z:\\OldMovedDir\\pi-runtime\\packages\\pi-hybrid-subagents"] }),
      "utf8",
    );
    ensurePortableSubagentsPackage(paths.agentDir, bundledSubagents);
    const settings2 = JSON.parse(readFileSync(join(paths.agentDir, "settings.json"), "utf8"));
    assert.deepEqual(settings2.packages, [bundledSubagents]);
  } finally {
    cleanup();
  }
});

test("resolveRuntimePaths resolves PI_CODING_AGENT_DIR or ~/.pi/agent cleanly in dev mode", () => {
  const { dir, cleanup } = makeTempDir("dev-fallback");
  try {
    const customAgent = join(dir, "custom-pi");
    const withEnv = resolveRuntimePaths({
      execPath: join(REPO_ROOT, "node_modules", "electron", "dist", "electron.exe"),
      env: { PI_CODING_AGENT_DIR: customAgent },
      cwd: REPO_ROOT,
    });
    assert.equal(withEnv.mode, "dev");
    assert.equal(withEnv.agentDir, customAgent);
    assert.equal(withEnv.userDataDir, join(customAgent, "desktop-data", "userData"));

    const fakeHome = join(dir, "fake-home");
    const withHome = resolveRuntimePaths({
      execPath: join(REPO_ROOT, "node_modules", "electron", "dist", "electron.exe"),
      env: {},
      homeDir: fakeHome,
      cwd: REPO_ROOT,
    });
    assert.equal(withHome.mode, "dev");
    assert.equal(withHome.agentDir, join(fakeHome, ".pi", "agent"));

    const eulerHome = join(dir, "euler-portable");
    const withEulerHome = resolveRuntimePaths({
      execPath: join(REPO_ROOT, "node_modules", "electron", "dist", "electron.exe"),
      env: { EULER_HOME: eulerHome },
      cwd: REPO_ROOT,
    });
    assert.equal(withEulerHome.mode, "portable");
    assert.equal(withEulerHome.installRoot, eulerHome);

    const legacyHome = join(dir, "legacy-portable");
    const withLegacyHome = resolveRuntimePaths({
      execPath: join(REPO_ROOT, "node_modules", "electron", "dist", "electron.exe"),
      env: { PI_DESKTOP_HOME: legacyHome },
      cwd: REPO_ROOT,
    });
    assert.equal(withLegacyHome.mode, "portable");
    assert.equal(withLegacyHome.installRoot, legacyHome);
  } finally {
    cleanup();
  }
});

test("SettingsStore handles workspace switching, session pinning, and cross-workspace session ordering", () => {
  const { dir, cleanup } = makeTempDir("settings-store");
  try {
    const agentDir = join(dir, "pi");
    const userDataDir = join(dir, "userData");
    const cacheDir = join(dir, "cache");
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const store = new SettingsStore(agentDir, userDataDir, cacheDir, wsA);
    assert.equal(store.activeWorkspace, wsA);
    assert.equal(existsSync(wsA), true);

    store.selectWorkspace(wsB);
    assert.equal(store.activeWorkspace, wsB);
    assert.equal(store.workspaces.length, 2);

    assert.equal(store.togglePinSession("sess-1"), true);
    assert.equal(store.isSessionPinned("sess-1"), true);
    store.setSessionOrder(wsA, ["sess-1", "sess-2"]);
    store.moveSessionOrder("sess-2", wsA, wsB);
    assert.deepEqual(store.getSessionOrder(wsA), ["sess-1"]);
    assert.deepEqual(store.getSessionOrder(wsB), ["sess-2"]);

    // Reload from disk
    const reloaded = new SettingsStore(agentDir, userDataDir, cacheDir, wsA);
    assert.equal(reloaded.activeWorkspace, wsB);
    assert.equal(reloaded.isSessionPinned("sess-1"), true);
    assert.deepEqual(reloaded.getSessionOrder(wsB), ["sess-2"]);
  } finally {
    cleanup();
  }
});
