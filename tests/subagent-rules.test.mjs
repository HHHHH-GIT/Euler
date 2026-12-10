import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { importTs, makeTempDir, REPO_ROOT, SUBAGENTS_ROOT } from "./helpers.mjs";

const { discoverRoles } = await importTs(join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "roles.ts"));
const { resolveChildTools } = await importTs(join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "policy.ts"));
const { resolveEffectiveTurnCap, UNLIMITED_BUDGET_SAFETY_TURN_CAP } = await importTs(
  join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "manager.ts"),
);
const { captureGitStatusSnapshot, runReadOnlyDeltaWatchdog } = await importTs(
  join(SUBAGENTS_ROOT, "extensions", "hybrid-subagents", "worktree.ts"),
);

test("all 7 builtin subagent roles have maxTurns === 0 and read-only roles allow bash/powershell", () => {
  const roles = discoverRoles(REPO_ROOT, false);
  const expectedNames = ["oracle", "planner", "scout", "reviewer", "worker", "codex-cli", "claude-cli"];
  for (const name of expectedNames) {
    const role = roles.get(name);
    assert.ok(role, `Missing builtin role: ${name}`);
    assert.equal(role.maxTurns, 0, `Role ${name} should default to maxTurns === 0 (pure weighted token control)`);
  }
  for (const roName of ["oracle", "planner", "scout", "reviewer"]) {
    const role = roles.get(roName);
    assert.equal(role.sandbox, "read-only");
    assert.ok(role.tools?.includes("bash"), `${roName} should include bash`);
    assert.ok(role.tools?.includes("powershell"), `${roName} should include powershell`);
    assert.ok(!role.tools?.includes("edit"), `${roName} must NOT include edit`);
    assert.ok(!role.tools?.includes("write"), `${roName} must NOT include write`);
  }
});

test("resolveChildTools grants read-only shell tools while blocking edit/write", () => {
  const roTools = resolveChildTools({
    sandbox: "read-only",
    parentActiveTools: ["read", "bash", "powershell", "edit", "write"],
  });
  assert.ok(roTools.includes("read"));
  assert.ok(roTools.includes("bash"));
  assert.ok(roTools.includes("powershell"));
  assert.ok(!roTools.includes("edit"));
  assert.ok(!roTools.includes("write"));
});

test("resolveEffectiveTurnCap disables turn limit under token budget and enables 200-turn safety cap only on double-unlimited", () => {
  // Normal 1M per-run budget -> pure token control (0 = unlimited turns)
  assert.equal(
    resolveEffectiveTurnCap({ roleMaxTurns: 0, runBudgetLimit: 1_000_000, sessionMaxTokens: 5_000_000 }),
    0,
  );
  // Per-run unlimited, session cap active -> still pure token control
  assert.equal(
    resolveEffectiveTurnCap({ roleMaxTurns: 0, runBudgetLimit: 0, sessionMaxTokens: 5_000_000 }),
    0,
  );
  // Both per-run and session budgets unlimited (0) -> 200-turn infinite-loop safety cap
  assert.equal(
    resolveEffectiveTurnCap({ roleMaxTurns: 0, runBudgetLimit: 0, sessionMaxTokens: 0 }),
    UNLIMITED_BUDGET_SAFETY_TURN_CAP,
  );
  assert.equal(UNLIMITED_BUDGET_SAFETY_TURN_CAP, 200);
  // Explicit override always honored
  assert.equal(
    resolveEffectiveTurnCap({ explicitMaxTurns: 15, roleMaxTurns: 0, runBudgetLimit: 1_000_000, sessionMaxTokens: 5_000_000 }),
    15,
  );
});

test("Read-Only Delta Watchdog ignores pre-existing dirty files and flags newly introduced mutations", () => {
  const { dir, cleanup } = makeTempDir("ro-watchdog");
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true });
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");

    const tracked = join(dir, "tracked.txt");
    writeFileSync(tracked, "initial\n", "utf8");
    git("add", "tracked.txt");
    git("commit", "-m", "init");

    // Pre-existing dirty edit before subagent starts
    writeFileSync(tracked, "dirty-before\n", "utf8");

    const snap = captureGitStatusSnapshot(dir);
    assert.ok(snap, "Git status snapshot should succeed");

    // No changes during read-only run -> clean!
    const cleanReport = runReadOnlyDeltaWatchdog(dir, snap);
    assert.ok(cleanReport);
    assert.equal(cleanReport.clean, true);
    assert.equal(cleanReport.warnings.length, 0);

    // Unexpected new file created during read-only run -> flagged!
    writeFileSync(join(dir, "leaked.txt"), "oops\n", "utf8");
    const dirtyReport = runReadOnlyDeltaWatchdog(dir, snap);
    assert.ok(dirtyReport);
    assert.equal(dirtyReport.clean, false);
    assert.ok(dirtyReport.changedFiles.some((f) => f.includes("leaked.txt")));
    assert.ok(dirtyReport.warnings[0]?.includes("意外文件变动"));
  } finally {
    cleanup();
  }
});
