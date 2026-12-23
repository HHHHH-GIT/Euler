import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import type { AttachmentItem, HostPushEvent, EulerApi } from "@shared/ipc";
import { loadPi, type ExtensionUIContext, type ExtensionUIDialogOptions } from "./pi-loader";
import { PiHost } from "./pi-host";
import { applyRuntimePathsToProcess, resolveRuntimePaths } from "./runtime-paths";
import { SettingsStore } from "./settings-store";
import {
  attachmentFromPath, createPath, deletePath, getGitDiff, getGitStatus, openPathWithDefaultApp,
  readDirectory, readFilePreview, renamePath, resolveFileLink, revealInExplorer,
} from "./workspace-fs";

const runtimePaths = resolveRuntimePaths({ devAppDir: app.getAppPath() });
applyRuntimePathsToProcess(runtimePaths);
const userData = runtimePaths.userDataDir;
const cache = runtimePaths.cacheDir;
const temp = runtimePaths.tempDir;
app.setPath("userData", userData);
app.setPath("cache", cache);
app.setPath("sessionData", userData);
app.setPath("temp", temp);
app.setAppLogsPath(join(userData, "logs"));
app.commandLine.appendSwitch("disk-cache-dir", cache);

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const rendererFile = join(moduleDirectory, "../renderer/index.html");
const devUrl = process.env.ELECTRON_RENDERER_URL;
const rendererUrl = new URL(devUrl || pathToFileURL(rendererFile).href);
const channelPrefix = "euler:";
let window: BrowserWindow | undefined;
let host: PiHost | undefined;
let activeStore: SettingsStore | undefined;
let quitting = false;
let quitReady = false;

function parseWindowsDropFiles(buffer: Buffer): string[] {
  if (buffer.length < 20) return [];
  const pFiles = buffer.readUInt32LE(0);
  const fWide = buffer.readUInt32LE(16) !== 0;
  if (pFiles < 20 || pFiles >= buffer.length) return [];
  const raw = buffer.subarray(pFiles).toString(fWide ? "utf16le" : "latin1");
  const paths: string[] = [];
  for (const part of raw.split("\0")) {
    if (!part) break;
    paths.push(part);
  }
  return paths;
}

async function readClipboardAttachments(): Promise<AttachmentItem[]> {
  const filePaths: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string) => {
    const trimmed = candidate.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    try {
      if (existsSync(trimmed) && statSync(trimmed).isFile()) {
        seen.add(key);
        filePaths.push(trimmed);
      }
    } catch {
      // Ignore unreadable clipboard paths
    }
  };

  if (process.platform === "win32") {
    try {
      const dropBuf = clipboard.readBuffer("CF_HDROP");
      for (const p of parseWindowsDropFiles(dropBuf)) addCandidate(p);
    } catch {
      // Fallback below
    }
    if (filePaths.length === 0) {
      try {
        const single = clipboard.readBuffer("FileNameW").toString("utf16le").split("\0")[0];
        if (single) addCandidate(single);
      } catch {
        // Ignore
      }
    }
  }

  if (filePaths.length === 0) {
    try {
      const uriList = clipboard.readBuffer("text/uri-list").toString("utf8");
      for (const line of uriList.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || !trimmed.startsWith("file://")) continue;
        try {
          addCandidate(fileURLToPath(trimmed));
        } catch {
          // Ignore malformed URI
        }
      }
    } catch {
      // Ignore
    }
  }

  if (filePaths.length > 0) {
    const settled = await Promise.allSettled(filePaths.map(attachmentFromPath));
    return settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
  }

  try {
    const image = clipboard.readImage();
    if (!image.isEmpty()) {
      const png = image.toPNG();
      if (png.length > 0) {
        const now = new Date();
        const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
          .map((n) => String(n).padStart(2, "0"))
          .join("");
        return [{
          id: randomUUID(),
          name: `剪贴板图片-${stamp}.png`,
          path: "",
          mimeType: "image/png",
          size: png.length,
          isImage: true,
          dataUrl: "data:image/png;base64," + png.toString("base64"),
        }];
      }
    }
  } catch {
    // Ignore image decode error
  }
  return [];
}

function push(event: HostPushEvent): void {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    if (event.type === "session_state" && event.state.theme) {
      window.setBackgroundColor(event.state.theme === "dark" ? "#111214" : "#ffffff");
    }
    window.webContents.send(channelPrefix + "host-event", event);
  }
}

function isRenderer(url: string): boolean {
  try {
    const target = new URL(url);
    return devUrl ? target.origin === rendererUrl.origin : target.protocol === "file:" && target.pathname === rendererUrl.pathname;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

type DialogInput = { choices: string[] } | { placeholder?: string; prefill?: string; multiline?: boolean };

function extensionDialog(title: string, input: DialogInput, options?: ExtensionUIDialogOptions): Promise<string | undefined> {
  if (options?.signal?.aborted || "choices" in input && !input.choices.length) return Promise.resolve(undefined);
  const owner = window;
  const modal = new BrowserWindow({
    parent: owner, modal: !!owner, show: false, width: 500, height: "multiline" in input && input.multiline ? 390 : 240,
    title: "Euler", autoHideMenuBar: true, minimizable: false, maximizable: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const label = escapeHtml(title);
  let field: string;
  if ("choices" in input) {
    const choices = input.choices.map((choice, index) => '<option value="' + index + '">' + escapeHtml(choice) + "</option>").join("");
    field = '<select id="value" aria-label="' + label + '" autofocus>' + choices + "</select>";
  } else if (input.multiline) {
    field = '<textarea id="value" aria-label="' + label + '" rows="8" autofocus>' + escapeHtml(input.prefill ?? "") + "</textarea>";
  } else {
    field = '<input id="value" aria-label="' + label + '" placeholder="' + escapeHtml(input.placeholder ?? "") + '" autocomplete="off" autofocus>';
  }
  const html = [
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">',
    "<style>:root{color-scheme:light dark;font:14px system-ui}body{padding:16px}label{display:block;margin-bottom:12px;white-space:pre-wrap}textarea,input,select{box-sizing:border-box;width:100%;padding:8px;font:inherit}footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}button{font:inherit;padding:6px 14px}</style>",
    '<form><label for="value">' + label + "</label>" + field,
    '<footer><button type="button" id="cancel">Cancel</button><button type="submit">OK</button></footer></form>',
    '<script>const cancel=()=>location.hash="cancel";document.querySelector("#cancel").addEventListener("click",cancel);document.addEventListener("keydown",e=>{if(e.key==="Escape")cancel()});document.querySelector("form").addEventListener("submit",e=>{e.preventDefault();location.hash="reply="+encodeURIComponent(document.querySelector("#value").value)});</script>',
  ].join("");
  return new Promise((resolveDialog) => {
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const cancel = () => finish();
    const finish = (value?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", cancel);
      resolveDialog(value);
      if (!modal.isDestroyed()) modal.destroy();
    };
    modal.once("closed", cancel);
    modal.once("ready-to-show", () => { if (!finished) modal.show(); });
    modal.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    modal.webContents.on("will-navigate", (event) => event.preventDefault());
    modal.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame || finished) return;
      const fragment = new URL(url).hash.slice(1);
      if (fragment === "cancel") return finish();
      if (fragment.startsWith("reply=")) {
        const value = decodeURIComponent(fragment.slice(6));
        finish("choices" in input ? input.choices[Number(value)] : value);
      }
    });
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.timeout !== undefined) timer = setTimeout(cancel, options.timeout);
    void modal.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).catch(cancel);
  });
}

function createPlainTheme(): ExtensionUIContext["theme"] {
  const identity = (text: string) => text;
  return {
    name: "euler",
    appearance: "light",
    colors: {} as ExtensionUIContext["theme"]["colors"],
    style: (text: string) => text,
    fg: (_color: unknown, text: string) => text,
    bg: (_color: unknown, text: string) => text,
    bold: identity,
    italic: identity,
    underline: identity,
    inverse: identity,
    strikethrough: identity,
    getFgAnsi: () => "",
    getBgAnsi: () => "",
    getColorMode: () => "truecolor",
    getThinkingBorderColor: () => identity,
    getBashModeBorderColor: () => identity,
  } as unknown as ExtensionUIContext["theme"];
}

function createExtensionUi(notify: ExtensionUIContext["notify"]): ExtensionUIContext {
  let editorText = "";
  const noop = () => {};
  const plainTheme = createPlainTheme();
  return {
    select: (title, choices, options) => extensionDialog(title, { choices }, options),
    confirm: async (title, message, options) => (await extensionDialog(title + "\n\n" + message, { choices: ["Cancel", "Confirm"] }, options)) === "Confirm",
    input: (title, placeholder, options) => extensionDialog(title, { placeholder }, options),
    editor: (title, prefill) => extensionDialog(title, { multiline: true, prefill }),
    notify,
    onTerminalInput: () => noop,
    setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop,
    custom: async () => { throw new Error("This extension component requires the Pi terminal UI."); },
    pasteToEditor: (text) => { editorText += text; },
    setEditorText: (text) => { editorText = text; },
    getEditorText: () => editorText,
    addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: () => undefined,
    get theme() { return plainTheme; },
    getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Use Euler settings to change the theme." }),
    getToolsExpanded: () => false, setToolsExpanded: noop,
  };
}

async function chooseFiles(properties: Array<"openDirectory" | "openFile" | "multiSelections">): Promise<string[]> {
  const result = window
    ? await dialog.showOpenDialog(window, { properties })
    : await dialog.showOpenDialog({ properties });
  return result.canceled ? [] : result.filePaths;
}

async function fileAction<T extends object>(run: () => Promise<T>): Promise<({ ok: true } & T) | { ok: false; error: string }> {
  try { return { ok: true, ...await run() }; }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

function registerIpc(pi: PiHost): void {
  const methods: Omit<EulerApi, "onHostEvent"> = {
    bootstrap: () => pi.bootstrap(),
    addWorkspace: () => pi.addWorkspace(),
    selectWorkspace: (path) => pi.selectWorkspace(path),
    removeWorkspace: (path) => pi.removeWorkspace(path),
    newSession: (path) => pi.newSession(path),
    switchSession: (file) => pi.switchSession(file),
    renameSession: (file, name) => pi.renameSession(file, name),
    deleteSession: (file) => pi.deleteSession(file),
    togglePinSession: (sessionId) => pi.togglePinSession(sessionId),
    reorderSessions: (workspacePath, orderedIds) => pi.reorderSessions(workspacePath, orderedIds),
    forkSessionFile: (file) => pi.forkSessionFile(file),
    moveSessionToWorkspace: (file, targetWorkspace, insertBeforeId) =>
      pi.moveSessionToWorkspace(file, targetWorkspace, insertBeforeId),
    sendPrompt: (payload) => pi.sendPrompt(payload),
    clearMessageQueue: () => pi.clearMessageQueue(),
    abortTurn: () => pi.abortTurn(),
    runSlashCommand: (command) => pi.runSlashCommand(command),
    pickAttachments: () => pi.pickAttachments(),
    attachPaths: (paths) => pi.attachPaths(paths),
    readClipboardAttachments: () => readClipboardAttachments(),
    previewRevertToTurn: (entryId) => pi.previewRevertToTurn(entryId),
    revertToTurn: (entryId) => pi.revertToTurn(entryId),
    setModel: (provider, id) => pi.setModel(provider, id),
    setThinkingLevel: (level) => pi.setThinkingLevel(level),
    setPermissionMode: (mode) => pi.setPermissionMode(mode),
    resolveApproval: (id, decision) => pi.resolveApproval(id, decision),
    resolveQuestion: (id, submission) => pi.resolveQuestion(id, submission),
    executePlan: (planId) => pi.executePlan(planId),
    dismissPlan: (planId, exitPlanMode) => pi.dismissPlan(planId, exitPlanMode),
    setImagePin: (sessionId, ref, enabled) => pi.setImagePin(sessionId, ref, enabled),
    setSessionExpertMode: (sessionId, enabled) => pi.setSessionExpertMode(sessionId, enabled),
    updateExpertModeConfig: (patch) => pi.updateExpertModeConfig(patch),
    updateExpertPlanPathTier: (runId, pathId, tier) => pi.updateExpertPlanPathTier(runId, pathId, tier),
    executeExpertRun: (runId) => pi.executeExpertRun(runId),
    cancelExpertRun: (runId) => pi.cancelExpertRun(runId),
    expertEvidence: request=>pi.expertEvidence(request),
    resumeExpertRun: (request) => pi.resumeExpertRun(request),
    retryExpertTask: (runId, taskId, escalateToExpert) => pi.retryExpertTask(runId, taskId, escalateToExpert),
    dismissExpertRun: (runId) => pi.dismissExpertRun(runId),
    refreshContext: () => pi.refreshContext(),
    compactNow: () => pi.compactNow(),
    getSessionTree: () => pi.getSessionTree(),
    navigateTree: (id, summarize) => pi.navigateTree(id, summarize),
    forkAtEntry: (id) => pi.forkAtEntry(id),
    listSubagents: () => pi.listSubagents(),
    listHistoricalSubagents: (cwd) => pi.listHistoricalSubagents(cwd),
    adoptHistoricalSubagent: (agentId, sessionTag) => pi.adoptHistoricalSubagent(agentId, sessionTag),
    stopSubagent: (id, cleanup) => pi.stopSubagent(id, cleanup),
    sendToSubagent: (id, message, delivery, attachments) => pi.sendToSubagent(id, message, delivery, attachments),
    inspectSubagent: (id, mode) => pi.inspectSubagent(id, mode),
    listSubagentRoles: () => pi.listSubagentRoles(),
    getSubagentBudget: () => pi.getSubagentBudget(),
    updateSubagentBudget: (update) => pi.updateSubagentBudget(update),
    listMainArtifacts: () => pi.listMainArtifacts(),
    getMainArtifactDiff: (filePath) => pi.getMainArtifactDiff(filePath),
    readDirectory: (path) => readDirectory(path, pi.workspace),
    readFilePreview,
    resolveFileLink: (href, baseCwd) => resolveFileLink(href, baseCwd ?? pi.workspace),
    createPath: (parent, name, directory) => fileAction(async () => ({ path: await createPath(parent, name, directory) })),
    renamePath: (oldPath, name) => fileAction(async () => ({ path: await renamePath(oldPath, name) })),
    deletePath: (path) => fileAction(async () => { await deletePath(path); return {}; }),
    revealInExplorer: async (path) => revealInExplorer(path),
    openPathWithDefaultApp: (path) => openPathWithDefaultApp(path),
    getGitStatus: (cwd) => getGitStatus(cwd ?? pi.workspace),
    getGitDiff,
    getSettings: () => pi.getSettings(),
    updateSettings: (patch) => pi.updateSettings(patch),
    saveModelsJson: (raw) => pi.saveModelsJson(raw),
    getCodexSubscription: (force, provider) => pi.getCodexSubscription(force, provider),
    setCodexFast: (enabled, provider) => pi.setCodexFast(enabled, provider),
    listProviderAccounts: () => pi.listProviderAccounts(),
    startProviderLogin: (providerId, authType) => pi.startProviderLogin(providerId, authType),
    submitProviderLoginPrompt: (flowId, promptId, value) => pi.submitProviderLoginPrompt(flowId, promptId, value),
    cancelProviderLogin: (flowId) => pi.cancelProviderLogin(flowId),
    saveProviderApiKey: (providerId, apiKey) => pi.saveProviderApiKey(providerId, apiKey),
    logoutProvider: (providerId) => pi.logoutProvider(providerId),
    listCustomProviders: () => pi.listCustomProviders(),
    upsertCustomProvider: (provider) => pi.upsertCustomProvider(provider),
    deleteCustomProvider: (providerId) => pi.deleteCustomProvider(providerId),
    fetchRemoteModels: (input) => pi.fetchRemoteModels(input),
    completeOnboarding: () => pi.completeOnboarding(),
    pickDirectory: async (title) => {
      const opts = { properties: ["openDirectory" as const], ...(title ? { title } : {}) };
      const res = window ? await dialog.showOpenDialog(window, opts) : await dialog.showOpenDialog(opts);
      return res.canceled ? null : (res.filePaths[0] ?? null);
    },
    detectMigrationSources: (overrides) => pi.detectMigrationSources(overrides),
    scanMigrationItems: (sources) => pi.scanMigrationItems(sources),
    executeMigration: (req) => pi.executeMigration(req),
    openExternalUrl: (url) => pi.openExternalUrl(url),
    installPackage: (source) => pi.changePackage(source, true),
    removePackage: (source) => pi.changePackage(source, false),
    upsertMcpServer: (server) => pi.changeMcpServer((store, cwd) => store.upsertMcpServer(cwd, server)),
    removeMcpServer: (name, scope) => pi.changeMcpServer((store, cwd) => store.removeMcpServer(cwd, name, scope)),
    reloadPiResources: () => pi.reloadPiResources(),
    getMemoryState: () => pi.getMemoryState(),
    updateMemoryConfig: (patch) => pi.updateMemoryConfig(patch),
    saveMemorySummary: (markdown) => pi.saveMemorySummary(markdown),
    addMemoryNote: (title, content) => pi.addMemoryNote(title, content),
    deleteMemoryNote: (fileName) => pi.deleteMemoryNote(fileName),
    deleteMemorySummaryEntry: (threadId) => pi.deleteMemorySummaryEntry(threadId),
    toggleSessionMemoryExcluded: (sessionId, excluded) => pi.toggleSessionMemoryExcluded(sessionId, excluded),
    runMemoryPipelineNow: () => pi.runMemoryPipelineNow(),
    dismissMemoryError: () => pi.dismissMemoryError(),
    resetAllMemories: () => pi.resetAllMemories(),
    windowMinimize: async () => { window?.minimize(); },
    windowToggleMaximize: async () => {
      if (!window) return false;
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
      return window.isMaximized();
    },
    windowClose: async () => { window?.close(); },
    windowIsMaximized: async () => window?.isMaximized() ?? false,
  };
  for (const [method, handler] of Object.entries(methods)) {
    ipcMain.handle(channelPrefix + method, (event, ...args: unknown[]) => {
      const contents = window?.webContents;
      if (!contents || event.sender !== contents || !event.senderFrame
        || event.senderFrame !== contents.mainFrame || !isRenderer(event.senderFrame.url)) {
        throw new Error("Untrusted Euler IPC sender.");
      }
      return (handler as (...values: unknown[]) => unknown)(...args);
    });
  }
}

async function createWindow(): Promise<void> {
  const isDark = activeStore?.theme === "dark";
  const iconCandidates = [
    join(process.resourcesPath, "icon.ico"),
    join(moduleDirectory, "../../installer/euler.ico"),
  ];
  const windowIcon = iconCandidates.find((p) => existsSync(p));
  const next = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1024, minHeight: 680,
    title: "Euler", autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    titleBarStyle: "hidden",
    backgroundColor: isDark ? "#111214" : "#ffffff",
    webPreferences: { preload: join(moduleDirectory, "../preload/index.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  window = next;
  next.on("maximize", () => push({ type: "window_state", isMaximized: true }));
  next.on("unmaximize", () => push({ type: "window_state", isMaximized: false }));
  next.on("closed", () => { if (window === next) window = undefined; });
  next.webContents.on("will-navigate", (event, url) => { if (!isRenderer(url)) event.preventDefault(); });
  next.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: "deny" };
  });
  if (devUrl) await next.loadURL(devUrl);
  else await next.loadFile(rendererFile);
}

app.on("before-quit", (event) => {
  if (!host || quitReady) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void host.dispose().catch((error: unknown) => console.error(error)).finally(() => {
    quitReady = true;
    app.quit();
  });
});
app.on("window-all-closed", () => app.quit());
app.on("activate", () => { if (!window && host && !quitting) void createWindow(); });

void app.whenReady().then(async () => {
  const loaded = await loadPi(runtimePaths);
  const store = new SettingsStore(loaded.agentDir, userData, cache, runtimePaths.defaultWorkspaceDir);
  activeStore = store;
  host = new PiHost({
    loaded, store, push, createUi: createExtensionUi,
    pickWorkspace: async () => (await chooseFiles(["openDirectory"]))[0],
    pickAttachments: async () => Promise.all((await chooseFiles(["openFile", "multiSelections"])).map(attachmentFromPath)),
    attachPaths: async (paths) => Promise.all(paths.filter(Boolean).map(attachmentFromPath)),
    quit: () => app.quit(),
  });
  registerIpc(host);
  await createWindow();
}).catch((error: unknown) => {
  dialog.showErrorBox("Euler", error instanceof Error ? error.message : String(error));
  app.quit();
});
