import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { HostPushEvent, EulerApi } from "@shared/ipc";

const prefix = "euler:";

function invoke<K extends keyof Omit<EulerApi, "onHostEvent">>(
  method: K,
): EulerApi[K] {
  return ((...args: unknown[]) =>
    ipcRenderer.invoke(prefix + method, ...args)) as EulerApi[K];
}

const api: EulerApi = {
  bootstrap: invoke("bootstrap"),
  addWorkspace: invoke("addWorkspace"),
  selectWorkspace: invoke("selectWorkspace"),
  removeWorkspace: invoke("removeWorkspace"),
  newSession: invoke("newSession"),
  switchSession: invoke("switchSession"),
  renameSession: invoke("renameSession"),
  deleteSession: invoke("deleteSession"),
  togglePinSession: invoke("togglePinSession"),
  reorderSessions: invoke("reorderSessions"),
  forkSessionFile: invoke("forkSessionFile"),
  moveSessionToWorkspace: invoke("moveSessionToWorkspace"),
  sendPrompt: invoke("sendPrompt"),
  clearMessageQueue: invoke("clearMessageQueue"),
  abortTurn: invoke("abortTurn"),
  runSlashCommand: invoke("runSlashCommand"),
  pickAttachments: invoke("pickAttachments"),
  attachPaths: invoke("attachPaths"),
  readClipboardAttachments: invoke("readClipboardAttachments"),
  previewRevertToTurn: invoke("previewRevertToTurn"),
  revertToTurn: invoke("revertToTurn"),
  setModel: invoke("setModel"),
  setThinkingLevel: invoke("setThinkingLevel"),
  setPermissionMode: invoke("setPermissionMode"),
  resolveApproval: invoke("resolveApproval"),
  resolveQuestion: invoke("resolveQuestion"),
  executePlan: invoke("executePlan"),
  dismissPlan: invoke("dismissPlan"),
  setImagePin: invoke("setImagePin"),
  setSessionExpertMode: invoke("setSessionExpertMode"),
  updateExpertModeConfig: invoke("updateExpertModeConfig"),
  updateExpertPlanPathTier: invoke("updateExpertPlanPathTier"),
  executeExpertRun: invoke("executeExpertRun"),
  cancelExpertRun: invoke("cancelExpertRun"),
  expertEvidence: invoke("expertEvidence"),
  resumeExpertRun: invoke("resumeExpertRun"),
    retryExpertTask: invoke("retryExpertTask"),
  dismissExpertRun: invoke("dismissExpertRun"),
  refreshContext: invoke("refreshContext"),
  compactNow: invoke("compactNow"),
  getSessionTree: invoke("getSessionTree"),
  navigateTree: invoke("navigateTree"),
  forkAtEntry: invoke("forkAtEntry"),
  listSubagents: invoke("listSubagents"),
  listHistoricalSubagents: invoke("listHistoricalSubagents"),
  adoptHistoricalSubagent: invoke("adoptHistoricalSubagent"),
  stopSubagent: invoke("stopSubagent"),
  sendToSubagent: invoke("sendToSubagent"),
  inspectSubagent: invoke("inspectSubagent"),
  listSubagentRoles: invoke("listSubagentRoles"),
  getSubagentBudget: invoke("getSubagentBudget"),
  updateSubagentBudget: invoke("updateSubagentBudget"),
  listMainArtifacts: invoke("listMainArtifacts"),
  getMainArtifactDiff: invoke("getMainArtifactDiff"),
  readDirectory: invoke("readDirectory"),
  readFilePreview: invoke("readFilePreview"),
  resolveFileLink: invoke("resolveFileLink"),
  createPath: invoke("createPath"),
  renamePath: invoke("renamePath"),
  deletePath: invoke("deletePath"),
  revealInExplorer: invoke("revealInExplorer"),
  openPathWithDefaultApp: invoke("openPathWithDefaultApp"),
  getGitStatus: invoke("getGitStatus"),
  getGitDiff: invoke("getGitDiff"),
  getSettings: invoke("getSettings"),
  updateSettings: invoke("updateSettings"),
  saveModelsJson: invoke("saveModelsJson"),
  getCodexSubscription: invoke("getCodexSubscription"),
  setCodexFast: invoke("setCodexFast"),
  listProviderAccounts: invoke("listProviderAccounts"),
  startProviderLogin: invoke("startProviderLogin"),
  submitProviderLoginPrompt: invoke("submitProviderLoginPrompt"),
  cancelProviderLogin: invoke("cancelProviderLogin"),
  saveProviderApiKey: invoke("saveProviderApiKey"),
  logoutProvider: invoke("logoutProvider"),
  listCustomProviders: invoke("listCustomProviders"),
  upsertCustomProvider: invoke("upsertCustomProvider"),
  deleteCustomProvider: invoke("deleteCustomProvider"),
  fetchRemoteModels: invoke("fetchRemoteModels"),
  completeOnboarding: invoke("completeOnboarding"),
  pickDirectory: invoke("pickDirectory"),
  detectMigrationSources: invoke("detectMigrationSources"),
  scanMigrationItems: invoke("scanMigrationItems"),
  executeMigration: invoke("executeMigration"),
  openExternalUrl: invoke("openExternalUrl"),
  installPackage: invoke("installPackage"),
  removePackage: invoke("removePackage"),
  upsertMcpServer: invoke("upsertMcpServer"),
  removeMcpServer: invoke("removeMcpServer"),
  reloadPiResources: invoke("reloadPiResources"),
  getMemoryState: invoke("getMemoryState"),
  updateMemoryConfig: invoke("updateMemoryConfig"),
  saveMemorySummary: invoke("saveMemorySummary"),
  addMemoryNote: invoke("addMemoryNote"),
  deleteMemoryNote: invoke("deleteMemoryNote"),
  deleteMemorySummaryEntry: invoke("deleteMemorySummaryEntry"),
  toggleSessionMemoryExcluded: invoke("toggleSessionMemoryExcluded"),
  runMemoryPipelineNow: invoke("runMemoryPipelineNow"),
  dismissMemoryError: invoke("dismissMemoryError"),
  resetAllMemories: invoke("resetAllMemories"),
  windowMinimize: invoke("windowMinimize"),
  windowToggleMaximize: invoke("windowToggleMaximize"),
  windowClose: invoke("windowClose"),
  windowIsMaximized: invoke("windowIsMaximized"),
  onHostEvent: (listener: (event: HostPushEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: HostPushEvent) => {
      listener(payload);
    };
    ipcRenderer.on(prefix + "host-event", wrapped);
    return () => {
      ipcRenderer.removeListener(prefix + "host-event", wrapped);
    };
  },
};

contextBridge.exposeInMainWorld("euler", api);
contextBridge.exposeInMainWorld("eulerDrop", {
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
});
