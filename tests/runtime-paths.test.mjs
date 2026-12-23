import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const {
  INSTALL_MARKER_FILE,
  ensurePortableSubagentsPackage,
  resolvePiReleaseNodeModules,
  resolveRuntimePaths,
} = await importTs(join(REPO_ROOT, "src", "main", "runtime-paths.ts"));
const { SettingsStore } = await importTs(join(REPO_ROOT, "src", "main", "settings-store.ts"));
const { createEulerSettings } = await importTs(join(REPO_ROOT, "src", "main", "pi-loader.ts"));
const { SubagentBridge } = await importTs(join(REPO_ROOT, "src", "main", "subagent-bridge.ts"));

test("Euler selects just its own extension even when the configured older install still exists", async (t) => {
  const { dir, cleanup } = makeTempDir("extension-version");
  t.after(cleanup);
  const agentDir = join(dir, "pi");
  const cwd = join(dir, "workspace");
  const old = join(dir, "old", "pi-runtime", "packages", "pi-hybrid-subagents");
  const originalDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalDir;
  });
  for (const path of [agentDir, join(cwd, ".pi"), old]) mkdirSync(path, { recursive: true });
  writeFileSync(join(old, "package.json"), JSON.stringify({ name: "pi-hybrid-subagents", pi: { extensions: ["./index.js"] } }));
  writeFileSync(join(old, "index.js"), 'throw Error("old extension loaded");');
  const raw = JSON.stringify({ packages: [old, { source: old }], defaultThinkingLevel: "low" });
  const globalPath = join(agentDir, "settings.json");
  const projectPath = join(cwd, ".pi", "settings.json");
  writeFileSync(globalPath, raw);
  writeFileSync(projectPath, JSON.stringify({ packages: [old] }));
  const paths = resolveRuntimePaths({ cwd, devAppDir: REPO_ROOT, env: { PI_CODING_AGENT_DIR: agentDir } });
  assert.equal(paths.bundledSubagentsDir, join(REPO_ROOT, "packages", "pi-hybrid-subagents"));
  const sdk = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const pi = await import(pathToFileURL(sdk).href);
  const settings = createEulerSettings({ pi, runtimePaths: paths }, cwd, agentDir);
  assert.deepEqual(settings.getGlobalSettings().packages, [paths.bundledSubagentsDir]);
  assert.deepEqual(settings.getProjectSettings().packages, []);
  assert.equal(settings.getDefaultThinkingLevel(), "low");
  await settings.reload();
  const bus = pi.createEventBus();
  const loader = new pi.DefaultResourceLoader({ cwd, agentDir, eventBus: bus, settingsManager: settings });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const subagents = extensions.filter((ext) => ext.path.includes("pi-hybrid-subagents"));
  assert.equal(subagents.length, 1);
  assert.ok(subagents[0].path.startsWith(paths.bundledSubagentsDir));
  const bridge = new SubagentBridge(bus, () => {});
  t.after(() => bridge.dispose());
  await bridge.checkExpertSupport(5);
  const {createServer}=await import("node:http");
  const requests=[];
  const full=JSON.stringify({confidence:95,summary:"local-only",checks:[],issues:[],padding:"x".repeat(11000)});
  const server=createServer(async(req,res)=>{
    let body="";
    for await(const part of req)body+=part;
    requests.push(JSON.parse(body));
    res.writeHead(200,{"content-type":"text/event-stream"});
    for(const chunk of [{delta:{role:"assistant",content:full}},{delta:{},finish_reason:"stop"}])
      res.write("data: "+JSON.stringify({id:"offline",model:"local",object:"chat.completion.chunk",created:1,choices:[{index:0,...chunk}]})+"\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>{server.closeAllConnections();server.close()});
  const modelsPath=join(agentDir,"models.json");
  writeFileSync(modelsPath,JSON.stringify({providers:{offline:{api:"openai-completions",apiKey:"local-only",
    baseUrl:"http://127.0.0.1:"+server.address().port+"/v1",models:[{id:"local",name:"local",contextWindow:128000,maxTokens:16000}]}}}));
  const runtime=await pi.ModelRuntime.create({modelsPath,authPath:join(agentDir,"auth.json"),modelsStorePath:join(agentDir,"models-store.json")});
  const model=runtime.getModel("offline","local");
  assert.ok(model);
  const {session}=await pi.createAgentSession({cwd,agentDir,modelRuntime:runtime,model,settingsManager:settings,resourceLoader:loader,
    sessionManager:pi.SessionManager.inMemory(cwd),sessionStartEvent:{type:"session_start",reason:"startup"}});
  t.after(()=>session.dispose());
  await session.bindExtensions({mode:"rpc"});
  bridge.selectSession(session.sessionManager.getSessionId());
  const guard=Object.assign(()=>undefined,{policy:5});
  const spawned=await bridge.spawnSubagent({role:"reviewer",name:"local-review",task:"first",cwd,sandbox:"read-only",context:"fresh",worktree:false,
    model:"offline/local",silentMailbox:true,checkRunBudget:guard});
  assert.ok(spawned.ok,spawned.error);
  const first=structuredClone(await bridge.waitForSubagentRunEnd(spawned.record.id,AbortSignal.timeout(15000)));
  assert.equal(first.status,"completed",first.lastError);
  assert.equal(first.sandbox,"read-only");
  assert.equal(readFileSync(first.resultRef,"utf8"),full);
  const sent=await bridge.sendToSubagent(first.id,"second","followUp",undefined,first.executionId,guard);
  assert.ok(sent.ok,sent.error);
  const second=await bridge.waitForSubagentRunEnd(first.id,AbortSignal.timeout(15000));
  assert.equal(second.status,"completed",second.lastError);
  assert.equal(second.executionId,sent.executionId);
  assert.notEqual(second.executionId,first.executionId);
  assert.equal(readFileSync(second.resultRef,"utf8"),full);
  assert.equal(readFileSync(first.resultRef,"utf8"),full);
  assert.equal(existsSync(first.resultRef+".tmp"),false);
  const blocks=bridge.snapshot().find(a=>a.record.id===first.id).blocks;
  for(const id of [first.executionId,second.executionId]) assert.ok(blocks.some(b=>b.kind==="text"&&b.executionId===id));
  assert.equal((await bridge.sendToSubagent(first.id,"stale","followUp",undefined,first.executionId,guard)).ok,false);
  assert.equal(requests.length,2);
  const copy=await bridge.spawnSubagent({role:"reviewer",name:"local-review",task:"third",cwd,sandbox:"read-only",context:"fresh",
    worktree:false,model:"offline/local",silentMailbox:true,checkRunBudget:guard});
  assert.ok(copy.ok,copy.error);
  assert.notEqual(copy.record.id,first.id);
  const third=await bridge.waitForSubagentRunEnd(copy.record.id,AbortSignal.timeout(15000));
  assert.equal(third.status,"completed",third.lastError);
  assert.equal(requests.length,3);
  assert.ok(requests.every(r=>!(r.tools??[]).some(t=>["write","edit"].includes(t.function?.name))));
  assert.doesNotMatch(JSON.stringify(requests),/budget_status/);
  assert.equal(readFileSync(globalPath, "utf8"), raw);
  assert.equal(readFileSync(projectPath, "utf8"), JSON.stringify({ packages: [old] }));
});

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
