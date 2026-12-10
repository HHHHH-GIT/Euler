import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importTs, makeTempDir, PI_RELEASE_NODE_MODULES, REPO_ROOT } from "./helpers.mjs";

const { detectMigrationSources, scanMigrationSources } = await importTs(
  join(REPO_ROOT, "src", "main", "migration", "detect.ts"),
);
const { executeProgrammaticMigration, encodePiSessionDir } = await importTs(
  join(REPO_ROOT, "src", "main", "migration", "writer.ts"),
);
const { SettingsStore } = await importTs(join(REPO_ROOT, "src", "main", "settings-store.ts"));
const { SessionManager } = await importTs(
  join(PI_RELEASE_NODE_MODULES, "@earendil-works", "pi-coding-agent", "dist", "index.js"),
);

function buildFixtures(rootDir) {
  const fakeHome = join(rootDir, "home");
  const projA = join(rootDir, "projects", "alpha");
  const projB = join(rootDir, "projects", "beta");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  // 1. Claude Code fixtures (via env CLAUDE_CONFIG_DIR)
  const claudeDir = join(rootDir, "claude-data");
  mkdirSync(join(claudeDir, "projects", "proj-alpha"), { recursive: true });
  mkdirSync(join(claudeDir, "skills", "cl-helper"), { recursive: true });
  writeFileSync(
    join(claudeDir, "projects", "proj-alpha", "claude-sess-001.jsonl"),
    [
      JSON.stringify({ type: "queue-operation", timestamp: "2026-12-01T10:00:00Z" }),
      JSON.stringify({
        type: "user",
        cwd: projA,
        timestamp: "2026-12-01T10:00:01Z",
        message: { role: "user", content: "检查 alpha 项目的依赖问题" },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: projA,
        timestamp: "2026-12-01T10:00:02Z",
        message: {
          id: "msg_1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "thinking", thinking: "先读取 package.json" },
            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "package.json" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        cwd: projA,
        timestamp: "2026-12-01T10:00:03Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "{\"name\":\"alpha\"}" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: projA,
        timestamp: "2026-12-01T10:00:04Z",
        message: {
          id: "msg_2",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "依赖检查完成，一切正常。" }],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    join(claudeDir, "skills", "cl-helper", "SKILL.md"),
    "---\nname: cl-helper\ndescription: Claude test helper skill\n---\n# Body\n",
    "utf8",
  );
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(
    join(fakeHome, ".claude.json"),
    JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } }),
    "utf8",
  );

  // 2. Codex fixtures (via env CODEX_HOME)
  const codexDir = join(rootDir, "codex-data");
  mkdirSync(join(codexDir, "sessions", "2026", "12", "02"), { recursive: true });
  mkdirSync(join(codexDir, "skills", ".system", "sys-only"), { recursive: true });
  mkdirSync(join(codexDir, "skills", "codex-pdf"), { recursive: true });
  writeFileSync(
    join(codexDir, "sessions", "2026", "12", "02", "rollout-2026-12-02-cx001.jsonl"),
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-02T08:00:00Z",
        payload: { id: "cx-session-1", cwd: projB },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-02T08:00:01Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context><cwd>x</cwd></environment_context>" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-02T08:00:02Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "帮我优化 beta 项目的构建速度" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-02T08:00:03Z",
        payload: { type: "reasoning", summary: [{ type: "summary_text", text: "分析构建脚本" }] },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-02T08:00:04Z",
        payload: { type: "function_call", call_id: "call_orphan_no_out", name: "shell", arguments: "{\"cmd\":\"dir\"}" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-02T08:00:05Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "建议开启持久化缓存。" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(join(codexDir, "skills", ".system", "sys-only", "SKILL.md"), "---\nname: sys-only\n---\n", "utf8");
  writeFileSync(
    join(codexDir, "skills", "codex-pdf", "SKILL.md"),
    "---\nname: codex-pdf\ndescription: PDF workflow\n---\n# PDF\n",
    "utf8",
  );
  writeFileSync(
    join(codexDir, "config.toml"),
    [
      "[mcp_servers.node_repl]",
      "command = 'C:\\Users\\Me\\AppData\\Local\\OpenAI\\Codex\\runtimes\\cua_node\\bin\\node_repl.exe'",
      "args = []",
      "",
      "[mcp_servers.my_docs]",
      "command = 'npx'",
      "args = ['-y', '@example/docs-mcp']",
      "",
      "[mcp_servers.my_docs.env]",
      "API_MODE = 'read'",
    ].join("\n"),
    "utf8",
  );

  // 3. Antigravity fixtures (under fakeHome/.gemini/antigravity + fakeHome/.gemini/config)
  const agyDir = join(fakeHome, ".gemini", "antigravity");
  const agyCfgDir = join(fakeHome, ".gemini", "config");
  const agyLogs = join(agyDir, "brain", "agy-conv-999", ".system_generated", "logs");
  mkdirSync(agyLogs, { recursive: true });
  mkdirSync(join(agyCfgDir, "skills", "agy-design"), { recursive: true });
  writeFileSync(
    join(agyLogs, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-03T12:00:00Z",
        content: "<USER_REQUEST>\n设计一个极简引导页\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-03T12:00:05Z",
        model: "gemini-4-neon",
        thinking: "使用三层柔和飘带光晕",
        tool_calls: [{ id: "agy_tc_1", name: "read_file", arguments: { Path: "tokens.css" } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-12-03T12:00:06Z",
        content: "tokens.css contents",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-03T12:00:09Z",
        model: "gemini-4-neon",
        content: "已完成引导页设计方案。",
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    join(agyCfgDir, "skills", "agy-design", "SKILL.md"),
    "---\nname: agy-design\ndescription: Frontend design skill\n---\n# Design\n",
    "utf8",
  );
  writeFileSync(
    join(agyCfgDir, "mcp_config.json"),
    JSON.stringify({ mcpServers: { linear_remote: { url: "https://mcp.example.com/linear" } } }),
    "utf8",
  );

  return { fakeHome, projA, projB, claudeDir, codexDir, agyDir };
}

test("detect, scan, and programmatically migrate Claude Code, Codex, and Antigravity into valid Pi v3 sessions, skills, and MCP", () => {
  const { dir, cleanup } = makeTempDir("migration-e2e");
  try {
    const fx = buildFixtures(dir);
    const piAgentDir = join(dir, "pi-data");
    const piUserData = join(dir, "pi-userdata");
    const piCache = join(dir, "pi-cache");
    const defaultWs = join(dir, "default-workspace");
    mkdirSync(piAgentDir, { recursive: true });
    mkdirSync(piUserData, { recursive: true });
    mkdirSync(defaultWs, { recursive: true });

    // Pre-create one conflicting skill to verify default skip vs overwrite behavior
    mkdirSync(join(piAgentDir, "skills", "codex-pdf"), { recursive: true });
    writeFileSync(join(piAgentDir, "skills", "codex-pdf", "SKILL.md"), "OLD_CONTENT", "utf8");

    const env = { CLAUDE_CONFIG_DIR: fx.claudeDir, CODEX_HOME: fx.codexDir };
    const detected = detectMigrationSources(undefined, { env, homeDir: fx.fakeHome });
    assert.equal(detected.length, 3);
    assert.equal(detected.find((d) => d.id === "claude")?.resolvedVia, "env");
    assert.equal(detected.find((d) => d.id === "codex")?.resolvedVia, "env");
    assert.equal(detected.find((d) => d.id === "antigravity")?.resolvedVia, "default");
    assert.equal(detected.find((d) => d.id === "codex")?.skillCount, 1, ".system skill must be excluded");
    assert.equal(detected.find((d) => d.id === "codex")?.mcpCount, 1, "internal node_repl MCP must be filtered");

    const store = new SettingsStore(piAgentDir, piUserData, piCache, defaultWs);
    assert.equal(store.onboardingCompleted, false, "fresh install must start with onboardingCompleted = false");

    const activeSources = detected.filter((d) => d.detected && d.rootPath).map((d) => ({ id: d.id, rootPath: d.rootPath }));
    const scanned = scanMigrationSources(activeSources, piAgentDir, defaultWs, new Set(), { env, homeDir: fx.fakeHome });

    assert.equal(scanned.scanResult.sessions.length, 3);
    assert.equal(scanned.scanResult.skills.length, 3);
    assert.equal(scanned.scanResult.mcpServers.length, 3);
    assert.equal(scanned.scanResult.filteredInternalMcpCount, 1);
    assert.equal(scanned.scanResult.skills.find((s) => s.name === "codex-pdf")?.conflict, true);

    // Execute programmatic migration (overwriteConflicts = false)
    const res = executeProgrammaticMigration(
      {
        sources: activeSources,
        sessionUids: scanned.scanResult.sessions.map((s) => s.uid),
        skillUids: scanned.scanResult.skills.map((s) => s.uid),
        mcpUids: scanned.scanResult.mcpServers.map((m) => m.uid),
        overwriteConflicts: false,
      },
      store,
      { env, homeDir: fx.fakeHome },
    );

    assert.equal(res.ok, true, `Unexpected migration errors: ${res.errors.join("; ")}`);
    assert.equal(res.importedSessions, 3);
    assert.equal(res.importedSkills, 2);
    assert.equal(res.skippedSkills, 1, "conflicting codex-pdf should be skipped when overwrite=false");
    assert.equal(res.importedMcp, 3);
    assert.equal(readFileSync(join(piAgentDir, "skills", "codex-pdf", "SKILL.md"), "utf8"), "OLD_CONTENT");
    assert.equal(existsSync(join(piAgentDir, "skills", "cl-helper", "SKILL.md")), true);
    assert.equal(existsSync(join(piAgentDir, "skills", "agy-design", "SKILL.md")), true);

    // Verify original project dirs were auto-registered as workspaces, and AGY (no cwd) landed in defaultWs
    assert.equal(res.registeredWorkspaces.length, 2);
    const codexPiDir = encodePiSessionDir(piAgentDir, fx.projB);
    const codexOutFiles = existsSync(codexPiDir) ? readFileSync(join(codexPiDir, readdirSorted(codexPiDir)[0]), "utf8") : "";
    assert.ok(codexOutFiles.includes("pi-desktop-import"));
    assert.ok(codexOutFiles.includes("call_orphan_no_out"));
    assert.ok(codexOutFiles.includes("导入记录中无工具输出"), "Missing tool output must synthesize paired toolResult");

    // Verify native Pi SessionManager.open() can open all 3 migrated sessions without error
    for (const targetWs of [fx.projA, fx.projB, defaultWs]) {
      const sDir = encodePiSessionDir(piAgentDir, targetWs);
      const files = readdirSorted(sDir);
      assert.equal(files.length, 1, `Expected 1 migrated session in ${sDir}`);
      const sm = SessionManager.open(join(sDir, files[0]), sDir);
      assert.ok(sm.getHeader(), "Session header must parse via Pi SessionManager");
      const branch = sm.getBranch();
      assert.ok(branch.length >= 3, "Migrated session must contain entries");
      // Verify strict toolCall <-> toolResult pairing
      for (let i = 0; i < branch.length; i++) {
        const entry = branch[i];
        if (entry.type === "message" && entry.message.role === "assistant") {
          const calls = entry.message.content.filter((c) => c.type === "toolCall");
          for (let c = 0; c < calls.length; c++) {
            const next = branch[i + 1 + c];
            assert.equal(next?.type, "message");
            assert.equal(next?.message?.role, "toolResult");
            assert.equal(next?.message?.toolCallId, calls[c].id);
          }
        }
      }
    }

    // Re-scan should detect all 3 sessions as `alreadyImported: true` (idempotent!)
    const rescan = scanMigrationSources(activeSources, piAgentDir, defaultWs, new Set(["context7", "my_docs", "linear_remote"]), {
      env,
      homeDir: fx.fakeHome,
    });
    assert.equal(rescan.scanResult.sessions.every((s) => s.alreadyImported), true);

    // Verify markOnboardingCompleted persists
    store.markOnboardingCompleted(true);
    const reloadedStore = new SettingsStore(piAgentDir, piUserData, piCache, defaultWs);
    assert.equal(reloadedStore.onboardingCompleted, true);
  } finally {
    cleanup();
  }
});

import { readdirSync } from "node:fs";
function readdirSorted(d) {
  return readdirSync(d).filter((f) => f.endsWith(".jsonl")).sort();
}
