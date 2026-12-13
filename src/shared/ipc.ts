export type PermissionMode = "plan" | "regular" | "full";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThemeMode = "light" | "dark";
export type StreamingBehavior = "steer" | "followUp";

export interface QueuedMessagesSnapshot {
  steering: string[];
  followUp: string[];
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  lastOpenedAt: number;
  gitBranch?: string;
}

export interface SessionSummary {
  id: string;
  filePath: string;
  cwd: string;
  name: string;
  firstMessage: string;
  messageCount: number;
  createdAt: number;
  modifiedAt: number;
  pinned?: boolean;
  orderIndex?: number;
  isRunning?: boolean;
  runningSubagents?: number;
  hasUnreadDone?: boolean;
  pendingApprovals?: number;
  pendingQuestions?: number;
  hasPendingPlan?: boolean;
}

export interface ModelItem {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  supportsImages: boolean;
  available: boolean;
  thinkingLevels: ThinkingLevel[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface ContextWindowSnapshot {
  usedTokens: number | null;
  contextWindow: number;
  effectiveLimit: number;
  percent: number | null;
  instructionsAndToolsTokens: number;
  conversationTokens: number;
  freeTokens: number;
  sessionUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    costUsd: number;
    isEstimatedCost?: boolean;
  };
  subagentUsage: {
    totalTokens: number;
    costUsd: number;
    isEstimatedCost?: boolean;
  };
  quotaLimits?: Array<{
    group: string;
    label: string;
    resetHint: string;
    percentLeft: number;
  }>;
}

export interface SkillItem {
  name: string;
  description: string;
  filePath: string;
  source: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
}

export interface AttachmentItem {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
  isImage: boolean;
  dataUrl?: string;
}

export interface ChatToolImage {
  mimeType: string;
  dataUrl: string;
  label?: string;
  path?: string;
}

export interface ChatToolCallBlock {
  kind: "tool";
  callId: string;
  toolName: string;
  args: unknown;
  output: string;
  images?: ChatToolImage[];
  isError: boolean;
  status: "running" | "done" | "error";
  startedAt: number;
  endedAt?: number;
  subagentIds?: string[];
}

export interface ChatThinkingBlock {
  kind: "thinking";
  id: string;
  text: string;
  isStreaming: boolean;
  startedAt: number;
  endedAt?: number;
}

export interface ChatTextBlock {
  kind: "text";
  id: string;
  text: string;
}

export interface ChatUserPromptBlock {
  kind: "user_message";
  id: string;
  text: string;
  sender: "parent" | "user";
  delivery?: "initial" | "steer" | "followUp";
  attachments?: Array<{ name: string; path: string; isImage: boolean }>;
  timestamp: number;
}

export type ChatContentBlock = ChatThinkingBlock | ChatToolCallBlock | ChatTextBlock | ChatUserPromptBlock;

export interface ChatCompactionMeta {
  tokensBefore?: number;
  firstKeptEntryId?: string;
  archivedTurns?: number;
  readFiles?: string[];
  modifiedFiles?: string[];
  sessionFile?: string;
  isBranchSummary?: boolean;
}

export interface ChatSubagentMailboxMeta {
  agentId?: string;
  agentName?: string;
  status?: string;
  turns?: number;
}

export interface ChatMemoryCitationEntry {
  path: string;
  absPath?: string;
  lineStart?: number;
  lineEnd?: number;
  note: string;
}

export interface ChatMemoryCitation {
  entries: ChatMemoryCitationEntry[];
  rolloutIds: string[];
}

export interface ChatMessage {
  id: string;
  entryId?: string;
  role: "user" | "assistant" | "system";
  timestamp: number;
  text?: string;
  attachments?: AttachmentItem[];
  blocks?: ChatContentBlock[];
  compaction?: ChatCompactionMeta;
  subagentMailbox?: ChatSubagentMailboxMeta;
  memoryCitation?: ChatMemoryCitation;
  isFinalReport?: boolean;
  modelLabel?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costUsd: number;
    isEstimatedCost?: boolean;
  };
  isStreaming?: boolean;
}

export interface PermissionApprovalRequest {
  requestId: string;
  toolName: string;
  summary: string;
  detail: string;
  reason: string;
  riskLevel: "medium" | "high";
  createdAt: number;
}

export type PermissionDecision = "allow-once" | "allow-session" | "deny";

export type SubagentRunner = "in-process" | "codex-cli" | "claude-cli";
export type SubagentStatus = "queued" | "running" | "idle" | "completed" | "budget_paused" | "failed" | "aborted";

export interface SubagentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  weightedTokens?: number;
  costUsd: number;
  isEstimatedCost?: boolean;
  lastContextTokens?: number;
}

export interface SubagentRunBudgetState {
  limit: number;
  used: number;
  remainingPct: number;
  softHandoffTriggered: boolean;
  paused: boolean;
  autoRenewals: number;
  maxAutoRenewals: number;
}

export interface SubagentFileArtifact {
  path: string;
  relativePath: string;
  directory: string;
  fileName: string;
  extension: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export interface SubagentRecord {
  id: string;
  name: string;
  role: string;
  runner: SubagentRunner;
  sandbox: "read-only" | "workspace-write";
  contextMode: "fresh" | "fork";
  status: SubagentStatus;
  residency: "hot" | "evicted" | "external";
  cwd: string;
  originCwd: string;
  worktreePath?: string;
  worktreeBranch?: string;
  sessionFile?: string;
  externalSessionId?: string;
  artifactPath: string;
  artifactAvailable: boolean;
  modelLabel: string;
  task: string;
  turns: number;
  usage: SubagentUsage;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  lastSummary: string;
  lastError?: string;
  fileArtifacts?: SubagentFileArtifact[];
  runBudget?: SubagentRunBudgetState;
  restoredFromHistory?: boolean;
  originSessionTag?: string;
  supervisorNotes: Array<{ timestamp: string; kind: "question" | "blocker" | "progress"; message: string }>;
}

export interface HistoricalSubagentItem {
  record: SubagentRecord;
  parentSessionTag: string;
  parentSessionId?: string;
}

export interface SubagentRoleInfo {
  name: string;
  description: string;
  runner: SubagentRunner;
  sandbox: "read-only" | "workspace-write";
  context: "fresh" | "fork";
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns: number;
  sourcePath: string;
  sourceScope: "builtin" | "user" | "project";
}

export interface SubagentPreviewState {
  record: SubagentRecord;
  blocks: ChatContentBlock[];
  lastActivity: string;
}

export type SubagentWireEvent =
  | { type: "snapshot"; agents: SubagentPreviewState[] }
  | { type: "agent_spawned"; agentId: string; record: SubagentRecord }
  | { type: "status"; agentId: string; patch: Partial<SubagentRecord>; lastActivity?: string }
  | { type: "turn_start"; agentId: string; turn: number }
  | {
    type: "user_message";
    agentId: string;
    itemId: string;
    text: string;
    sender: "parent" | "user";
    delivery?: "initial" | "steer" | "followUp";
    attachments?: Array<{ name: string; path: string; isImage: boolean }>;
    timestamp: number;
  }
  | { type: "thinking_delta"; agentId: string; itemId: string; delta: string }
  | { type: "text_delta"; agentId: string; itemId: string; delta: string }
  | { type: "tool_start"; agentId: string; callId: string; toolName: string; args: unknown }
  | { type: "tool_output_delta"; agentId: string; callId: string; delta: string }
  | { type: "tool_end"; agentId: string; callId: string; toolName: string; result: string; isError: boolean; images?: ChatToolImage[] }
  | { type: "usage"; agentId: string; usage: SubagentUsage }
  | { type: "supervisor_note"; agentId: string; note: { timestamp: string; kind: "question" | "blocker" | "progress"; message: string } }
  | { type: "error"; agentId: string; error: string }
  | { type: "run_end"; agentId: string; record: SubagentRecord };

export interface SessionTreeNodeDto {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: number;
  role?: string;
  label?: string;
  preview: string;
  isOnActiveBranch: boolean;
  isLeaf: boolean;
  children: SessionTreeNodeDto[];
}

export interface FileTreeNode {
  name: string;
  path: string;
  relativePath: string;
  isDirectory: boolean;
  gitStatus?: string;
  size?: number;
}

export interface FilePreviewResult {
  path: string;
  name: string;
  language: string;
  isBinary: boolean;
  isImage: boolean;
  truncated: boolean;
  size: number;
  content: string;
  dataUrl?: string;
}

export interface ResolvedFileLink {
  ok: boolean;
  path?: string;
  line?: number;
  endLine?: number;
  isDirectory?: boolean;
  error?: string;
}

export interface GitChangeEntry {
  path: string;
  relativePath: string;
  status: string;
  staged: boolean;
}

export interface GitWorktreeEntry {
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  isManagedSubagent: boolean;
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string;
  changes: GitChangeEntry[];
  worktrees: GitWorktreeEntry[];
}

export interface McpServerConfigDto {
  name: string;
  scope: "global" | "project";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  exposure?: "direct" | "search";
  enabled?: boolean;
}

export interface ProviderAccountItem {
  id: string;
  name: string;
  supportsOAuth: boolean;
  supportsApiKey: boolean;
  isSubscription: boolean;
  loginLabel?: string;
  signedInLabel?: string;
  configured: boolean;
  authSource?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
  authType?: "oauth" | "api_key";
  statusLabel?: string;
  modelCount: number;
}

export interface CustomRelayModelDto {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export interface CustomRelayProviderDto {
  id: string;
  name?: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  models: CustomRelayModelDto[];
}

export type AuthLoginPushEvent =
  | { kind: "started"; flowId: string; providerId: string; providerName: string; authType: "oauth" | "api_key" }
  | { kind: "auth_url"; flowId: string; url: string; instructions?: string }
  | { kind: "device_code"; flowId: string; userCode: string; verificationUri: string }
  | { kind: "info"; flowId: string; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: "progress"; flowId: string; message: string }
  | {
    kind: "prompt";
    flowId: string;
    promptId: string;
    promptType: "text" | "secret" | "select" | "manual_code";
    message: string;
    placeholder?: string;
    options?: Array<{ id: string; label: string; description?: string }>;
  }
  | { kind: "prompt_dismissed"; flowId: string; promptId: string }
  | { kind: "succeeded"; flowId: string; providerId: string; message: string }
  | { kind: "failed"; flowId: string; providerId: string; error: string; cancelled?: boolean };

export interface SettingsSnapshot {
  agentDir: string;
  userDataDir: string;
  cacheDir: string;
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel: ThinkingLevel;
  defaultContextWindow: number;
  compaction: {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  };
  packages: string[];
  mcpServers: McpServerConfigDto[];
  modelsJsonRaw: string;
  theme: ThemeMode;
  defaultPermissionMode: PermissionMode;
  defaultStreamingBehavior: StreamingBehavior;
  expertMode: ExpertModeConfig;
  storagePaths: {
    agentDir: string;
    sessionsDir: string;
    subagentSessionsDir: string;
    subagentArtifactsDir: string;
    worktreesDir: string;
    userDataDir: string;
    cacheDir: string;
  };
}

export type ExecutionPermissionMode = Exclude<PermissionMode, "plan">;

export interface UserQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect: boolean;
  allowCustom: boolean;
  options: UserQuestionOption[];
}

export interface UserQuestionRequest {
  requestId: string;
  title?: string;
  questions: UserQuestionItem[];
  createdAt: number;
}

export interface UserQuestionAnswer {
  id: string;
  question: string;
  selected: string[];
  customText?: string;
}

export interface UserQuestionSubmission {
  cancelled: boolean;
  answers: UserQuestionAnswer[];
}

export interface PlanProposal {
  planId: string;
  sessionId: string;
  title: string;
  summary: string;
  filePath: string;
  fileName: string;
  markdown: string;
  createdAt: number;
  status: "pending" | "approved" | "dismissed";
  targetExecutionMode: ExecutionPermissionMode;
}

export type ExpertVerificationMode = "command_and_review" | "command_only" | "review_only";

export type ExpertTier = "light" | "expert";

export interface ExpertModelRoute {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ExpertModeConfig {
  enabled: boolean;
  lightRoute: ExpertModelRoute | null;
  expertRoute: ExpertModelRoute | null;
  maxRejections: number;
  autoEscalateSuffix: boolean;
  maxConcurrentPaths: number;
  gitWorktreeIsolation: boolean;
  autoCleanupWorktrees: boolean;
  verificationMode: ExpertVerificationMode;
  reducedMotion: boolean;
}

export type ExpertTaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "verifying"
  | "retrying"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export type ExpertPathStatus = "pending" | "running" | "escalated" | "completed" | "failed" | "cancelled";

export interface ExpertPlanPath {
  id: string;
  name: string;
  tier: ExpertTier;
  effectiveTier: ExpertTier;
  colorIndex: number;
  forkFromTaskId?: string;
  isJoin?: boolean;
  escalated?: boolean;
  escalatedAtTaskId?: string;
  activeAgentId?: string;
  recoveryAgentId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  status: ExpertPathStatus;
  resolvedModelLabel?: string;
}

export interface ExpertPlanTask {
  id: string;
  orderIndex: number;
  title: string;
  description: string;
  pathId: string;
  deps: string[];
  ownedPaths: string[];
  acceptanceCommand?: string;
  acceptanceCriteria?: string;
  status: ExpertTaskStatus;
  rejections: number;
  maxRejections: number;
  escalated: boolean;
  checkpointRef?: string;
  agentId?: string;
  verificationSummary?: string;
  lastError?: string;
  startedAt?: number;
  endedAt?: number;
}

export type ExpertRunStatus =
  | "pending_approval"
  | "running"
  | "completed"
  | "failed"
  | "paused"
  | "cancelled";

export interface ExpertRunState {
  runId: string;
  sessionId: string;
  planId: string;
  title: string;
  summary: string;
  markdown: string;
  filePath: string;
  fileName: string;
  executionMode: ExecutionPermissionMode;
  status: ExpertRunStatus;
  isolationMode: "git_worktree" | "shared_parallel" | "serial_fallback";
  fallbackReason?: string;
  paths: ExpertPlanPath[];
  tasks: ExpertPlanTask[];
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  totalWeightedTokens: number;
  totalCostUsd: number;
  finalSummary?: string;
  lastError?: string;
}

export interface MemoryConfigDto {
  enabled: boolean;
  useMemories: boolean;
  generateMemories: boolean;
  subagentReadEnabled: boolean;
  /** Empty string means reuse the active session's model; otherwise "provider/modelId". */
  modelSpec: string;
  maxRolloutsPerStartup: number;
  maxRolloutAgeDays: number;
  minRolloutIdleHours: number;
  maxRawMemoriesForConsolidation: number;
  maxUnusedDays: number;
  excludedSessionIds: string[];
}

export interface MemoryRolloutSummaryItem {
  threadId: string;
  slug: string;
  fileName: string;
  filePath: string;
  cwd: string;
  rolloutPath: string;
  sourceUpdatedAt: number;
  generatedAt: number;
  usageCount: number;
  lastUsage: number | null;
  selectedForPhase2: boolean;
  preview: string;
}

export interface MemoryAdHocNoteItem {
  fileName: string;
  filePath: string;
  createdAt: number;
  content: string;
}

export interface MemoryPipelineStatus {
  running: boolean;
  stage: "idle" | "phase1" | "phase2";
  lastRunAt: number | null;
  phase1Claimed: number;
  phase1Succeeded: number;
  phase1NoOp: number;
  phase1Failed: number;
  phase2Status: string;
  lastError?: string;
}

export interface MemoryDashboardState {
  memoryRoot: string;
  config: MemoryConfigDto;
  summaryMarkdown: string;
  summaryBytes: number;
  rolloutSummaries: MemoryRolloutSummaryItem[];
  adHocNotes: MemoryAdHocNoteItem[];
  status: MemoryPipelineStatus;
}

export interface AppBootstrapState {
  activeWorkspace: string;
  workspaces: WorkspaceEntry[];
  sessions: SessionSummary[];
  activeSessionId: string;
  activeSessionFile: string | null;
  messages: ChatMessage[];
  models: ModelItem[];
  activeModel: { provider: string; id: string } | null;
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  planReturnMode: ExecutionPermissionMode;
  defaultStreamingBehavior: StreamingBehavior;
  theme: ThemeMode;
  isStreaming: boolean;
  queuedMessages: QueuedMessagesSnapshot;
  contextWindow: ContextWindowSnapshot;
  skills: SkillItem[];
  commands: SlashCommandItem[];
  subagents: SubagentPreviewState[];
  pendingApprovals: PermissionApprovalRequest[];
  pendingQuestions: UserQuestionRequest[];
  pendingPlan: PlanProposal | null;
  expertMode: ExpertModeConfig;
  expertRuns: ExpertRunState[];
  piVersion: string;
  onboardingCompleted: boolean;
}

export type HostPushEvent =
  | { type: "session_state"; state: Partial<AppBootstrapState> }
  | { type: "messages_replace"; messages: ChatMessage[] }
  | { type: "chat_delta"; messageId: string; blockKind: "thinking" | "text"; blockId: string; delta: string }
  | { type: "chat_thinking_end"; messageId: string; blockId: string; endedAt: number }
  | { type: "chat_tool_start"; messageId: string; callId: string; toolName: string; args: unknown }
  | { type: "chat_tool_update"; messageId: string; callId: string; output: string }
  | { type: "chat_tool_end"; messageId: string; callId: string; toolName: string; output: string; isError: boolean; subagentIds?: string[]; images?: ChatToolImage[] }
  | { type: "chat_message_end"; message: ChatMessage }
  | { type: "streaming_changed"; isStreaming: boolean }
  | { type: "queue_updated"; queuedMessages: QueuedMessagesSnapshot }
  | { type: "sessions_status"; sessions: SessionSummary[] }
  | { type: "context_updated"; contextWindow: ContextWindowSnapshot }
  | { type: "approval_requested"; request: PermissionApprovalRequest }
  | { type: "approval_resolved"; requestId: string }
  | { type: "question_requested"; request: UserQuestionRequest }
  | { type: "question_resolved"; requestId: string }
  | { type: "plan_updated"; plan: PlanProposal | null; planReturnMode?: ExecutionPermissionMode }
  | { type: "expert_mode_changed"; config: ExpertModeConfig }
  | { type: "expert_run_updated"; run: ExpertRunState }
  | { type: "expert_runs_replace"; runs: ExpertRunState[] }
  | { type: "memory_status_updated"; status: MemoryPipelineStatus }
  | { type: "subagent_event"; event: SubagentWireEvent }
  | { type: "auth_login_event"; event: AuthLoginPushEvent }
  | { type: "window_state"; isMaximized: boolean }
  | { type: "toast"; level: "info" | "warning" | "error"; message: string };

export interface SubagentBudgetSnapshot {
  maxConcurrent: number;
  maxTotalTokens: number;
  perRunWeightedTokens: number;
  maxAutoRenewals: number;
  totalSpawns?: number;
  maxSpawns?: number;
  activeRuns?: number;
  usage?: SubagentUsage;
}

export interface RemoteModelCandidate {
  id: string;
  name?: string;
  ownedBy?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export type MigrationSourceId = "claude" | "codex" | "antigravity";

export interface DetectedMigrationSource {
  id: MigrationSourceId;
  label: string;
  detected: boolean;
  rootPath: string | null;
  resolvedVia: "env" | "default" | "junction" | "manual" | "none";
  envVarName?: string;
  sessionCount: number;
  skillCount: number;
  mcpCount: number;
  error?: string;
}

export interface MigratableSessionItem {
  uid: string;
  source: MigrationSourceId;
  sourceId: string;
  filePath: string;
  title: string;
  cwd: string | null;
  targetWorkspace: string;
  cwdExists: boolean;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  alreadyImported: boolean;
}

export interface MigratableSkillItem {
  uid: string;
  source: MigrationSourceId;
  name: string;
  description: string;
  sourceDir: string;
  fileCount: number;
  conflict: boolean;
}

export interface MigratableMcpItem {
  uid: string;
  source: MigrationSourceId;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  conflict: boolean;
}

export interface MigrationScanResult {
  sessions: MigratableSessionItem[];
  skills: MigratableSkillItem[];
  mcpServers: MigratableMcpItem[];
  filteredInternalMcpCount: number;
}

export interface MigrationExecuteRequest {
  sources: Array<{ id: MigrationSourceId; rootPath: string }>;
  sessionUids: string[];
  skillUids: string[];
  mcpUids: string[];
  overwriteConflicts: boolean;
}

export interface MigrationExecuteResult {
  ok: boolean;
  importedSessions: number;
  skippedSessions: number;
  importedSkills: number;
  skippedSkills: number;
  importedMcp: number;
  skippedMcp: number;
  registeredWorkspaces: string[];
  errors: string[];
}

export interface TurnRevertPreview {
  hasCheckpoint: boolean;
  toRestore: string[];
  toDelete: string[];
  skippedLarge: string[];
  truncated: boolean;
}

export interface TurnRevertResult {
  ok: boolean;
  error?: string;
  state?: AppBootstrapState;
  restoredText?: string;
  restoredAttachments?: AttachmentItem[];
  fileRollback?: {
    hasCheckpoint: boolean;
    restoredFiles: number;
    deletedFiles: number;
    restoredPaths?: string[];
    deletedPaths?: string[];
    skippedLargeFiles?: number;
  };
}

export interface EulerApi {
  bootstrap: () => Promise<AppBootstrapState>;
  // Workspaces & Sessions
  addWorkspace: () => Promise<{ workspaces: WorkspaceEntry[]; activeWorkspace: string } | null>;
  selectWorkspace: (workspacePath: string) => Promise<AppBootstrapState>;
  removeWorkspace: (workspacePath: string) => Promise<WorkspaceEntry[]>;
  newSession: (workspacePath?: string) => Promise<AppBootstrapState>;
  switchSession: (sessionFilePath: string) => Promise<AppBootstrapState>;
  renameSession: (sessionFilePath: string, name: string) => Promise<SessionSummary[]>;
  deleteSession: (sessionFilePath: string) => Promise<AppBootstrapState>;
  togglePinSession: (sessionId: string) => Promise<SessionSummary[]>;
  reorderSessions: (workspacePath: string, orderedSessionIds: string[]) => Promise<SessionSummary[]>;
  forkSessionFile: (sessionFilePath: string) => Promise<AppBootstrapState>;
  moveSessionToWorkspace: (
    sessionFilePath: string,
    targetWorkspacePath: string,
    insertBeforeSessionId?: string,
  ) => Promise<AppBootstrapState>;
  // Chat & Composer
  sendPrompt: (payload: {
    text: string;
    attachments: AttachmentItem[];
    streamingBehavior?: StreamingBehavior;
  }) => Promise<{ ok: boolean; error?: string; queued?: StreamingBehavior; handled?: boolean }>;
  clearMessageQueue: () => Promise<void>;
  abortTurn: () => Promise<void>;
  runSlashCommand: (commandText: string) => Promise<{ ok: boolean; output?: string; error?: string }>;
  pickAttachments: () => Promise<AttachmentItem[]>;
  attachPaths: (filePaths: string[]) => Promise<AttachmentItem[]>;
  readClipboardAttachments: () => Promise<AttachmentItem[]>;
  previewRevertToTurn: (entryId: string) => Promise<TurnRevertPreview>;
  revertToTurn: (entryId: string) => Promise<TurnRevertResult>;
  setModel: (provider: string, modelId: string) => Promise<{ activeModel: { provider: string; id: string } | null; contextWindow: ContextWindowSnapshot }>;
  setThinkingLevel: (level: ThinkingLevel) => Promise<ThinkingLevel>;
  setPermissionMode: (mode: PermissionMode) => Promise<PermissionMode>;
  resolveApproval: (requestId: string, decision: PermissionDecision) => Promise<void>;
  resolveQuestion: (requestId: string, submission: UserQuestionSubmission) => Promise<void>;
  executePlan: (planId: string) => Promise<{ ok: boolean; error?: string; permissionMode?: PermissionMode }>;
  dismissPlan: (planId: string, exitPlanMode?: boolean) => Promise<{ ok: boolean; permissionMode?: PermissionMode }>;
  // Expert Mode (HPD Multi-Agent Orchestration)
  setExpertModeEnabled: (enabled: boolean) => Promise<ExpertModeConfig>;
  updateExpertModeConfig: (patch: Partial<ExpertModeConfig>) => Promise<ExpertModeConfig>;
  updateExpertPlanPathTier: (
    runId: string,
    pathId: string,
    tier: ExpertTier,
  ) => Promise<{ ok: boolean; run?: ExpertRunState; error?: string }>;
  executeExpertRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  cancelExpertRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  retryExpertTask: (
    runId: string,
    taskId: string,
    escalateToExpert?: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  dismissExpertRun: (runId: string) => Promise<{ ok: boolean }>;
  refreshContext: () => Promise<ContextWindowSnapshot>;
  compactNow: () => Promise<{ ok: boolean; error?: string }>;
  // Tree & Fork
  getSessionTree: () => Promise<{ nodes: SessionTreeNodeDto[]; leafId: string | null }>;
  navigateTree: (targetId: string, summarize?: boolean) => Promise<AppBootstrapState>;
  forkAtEntry: (entryId: string) => Promise<AppBootstrapState>;
  // Subagents
  listSubagents: () => Promise<SubagentPreviewState[]>;
  listHistoricalSubagents: (cwd?: string) => Promise<HistoricalSubagentItem[]>;
  adoptHistoricalSubagent: (agentId: string, sessionTag?: string) => Promise<{ ok: boolean; agent?: SubagentPreviewState; error?: string }>;
  stopSubagent: (agentId: string, cleanupWorktree?: boolean) => Promise<{ ok: boolean; notes?: string[]; error?: string }>;
  sendToSubagent: (
    agentId: string,
    message: string,
    delivery?: "steer" | "followUp",
    attachments?: AttachmentItem[],
  ) => Promise<{ ok: boolean; error?: string }>;
  inspectSubagent: (
    agentId: string,
    mode: "artifact" | "diff" | "files",
  ) => Promise<{ ok: boolean; content?: string; fileArtifacts?: SubagentFileArtifact[]; error?: string }>;
  listSubagentRoles: () => Promise<SubagentRoleInfo[]>;
  getSubagentBudget: () => Promise<SubagentBudgetSnapshot | null>;
  updateSubagentBudget: (update: {
    maxTotalTokens?: number;
    perRunWeightedTokens?: number;
    maxConcurrent?: number;
    maxAutoRenewals?: number;
  }) => Promise<{ ok: boolean; budget?: SubagentBudgetSnapshot; error?: string }>;
  // Main-agent session artifacts (works in both Git and non-Git workspaces)
  listMainArtifacts: () => Promise<SubagentFileArtifact[]>;
  getMainArtifactDiff: (filePath: string) => Promise<string>;
  // Files, Git & Worktrees
  readDirectory: (dirPath: string) => Promise<FileTreeNode[]>;
  readFilePreview: (filePath: string) => Promise<FilePreviewResult>;
  resolveFileLink: (href: string, baseCwd?: string) => Promise<ResolvedFileLink>;
  createPath: (parentDir: string, name: string, isDirectory: boolean) => Promise<{ ok: boolean; path?: string; error?: string }>;
  renamePath: (oldPath: string, newName: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
  deletePath: (targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  revealInExplorer: (targetPath: string) => Promise<void>;
  openPathWithDefaultApp: (targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  getGitStatus: (cwd?: string) => Promise<GitStatusSummary>;
  getGitDiff: (cwd: string, filePath?: string) => Promise<string>;
  // Settings, Packages, MCP
  getSettings: () => Promise<SettingsSnapshot>;
  updateSettings: (patch: {
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: ThinkingLevel;
    defaultContextWindow?: number;
    compaction?: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
    theme?: ThemeMode;
    defaultPermissionMode?: PermissionMode;
    defaultStreamingBehavior?: StreamingBehavior;
  }) => Promise<SettingsSnapshot>;
  saveModelsJson: (rawJson: string) => Promise<{ ok: boolean; error?: string; models?: ModelItem[] }>;
  // Accounts, OAuth Login, API Keys & Custom Relays
  listProviderAccounts: () => Promise<ProviderAccountItem[]>;
  startProviderLogin: (providerId: string, authType?: "oauth" | "api_key") => Promise<{ ok: boolean; flowId?: string; error?: string }>;
  submitProviderLoginPrompt: (flowId: string, promptId: string, value: string) => Promise<void>;
  cancelProviderLogin: (flowId?: string) => Promise<void>;
  saveProviderApiKey: (providerId: string, apiKey: string) => Promise<{ ok: boolean; error?: string; providers?: ProviderAccountItem[] }>;
  logoutProvider: (providerId: string) => Promise<{ ok: boolean; error?: string; providers?: ProviderAccountItem[] }>;
  listCustomProviders: () => Promise<CustomRelayProviderDto[]>;
  upsertCustomProvider: (provider: CustomRelayProviderDto) => Promise<{ ok: boolean; error?: string; providers?: CustomRelayProviderDto[] }>;
  deleteCustomProvider: (providerId: string) => Promise<{ ok: boolean; error?: string; providers?: CustomRelayProviderDto[] }>;
  fetchRemoteModels: (input: {
    baseUrl: string;
    apiKey?: string;
    api: string;
  }) => Promise<{ ok: boolean; models: RemoteModelCandidate[]; error?: string }>;
  // Onboarding & Programmatic Migration (Claude Code / Antigravity / Codex)
  completeOnboarding: () => Promise<void>;
  pickDirectory: (title?: string) => Promise<string | null>;
  detectMigrationSources: (
    overrides?: Partial<Record<MigrationSourceId, string>>,
  ) => Promise<DetectedMigrationSource[]>;
  scanMigrationItems: (
    sources: Array<{ id: MigrationSourceId; rootPath: string }>,
  ) => Promise<MigrationScanResult>;
  executeMigration: (req: MigrationExecuteRequest) => Promise<MigrationExecuteResult>;
  openExternalUrl: (url: string) => Promise<void>;
  installPackage: (source: string) => Promise<{ ok: boolean; error?: string; packages?: string[] }>;
  removePackage: (source: string) => Promise<{ ok: boolean; error?: string; packages?: string[] }>;
  upsertMcpServer: (server: McpServerConfigDto) => Promise<{ ok: boolean; error?: string; servers?: McpServerConfigDto[] }>;
  removeMcpServer: (name: string, scope: "global" | "project") => Promise<{ ok: boolean; error?: string; servers?: McpServerConfigDto[] }>;
  reloadPiResources: () => Promise<AppBootstrapState>;
  // Memory System (Codex V2 architecture)
  getMemoryState: () => Promise<MemoryDashboardState>;
  updateMemoryConfig: (patch: Partial<MemoryConfigDto>) => Promise<MemoryDashboardState>;
  saveMemorySummary: (markdown: string) => Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }>;
  addMemoryNote: (title: string, content: string) => Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }>;
  deleteMemoryNote: (fileName: string) => Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }>;
  deleteMemorySummaryEntry: (threadId: string) => Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }>;
  toggleSessionMemoryExcluded: (sessionId: string, excluded: boolean) => Promise<MemoryDashboardState>;
  runMemoryPipelineNow: () => Promise<{ ok: boolean; error?: string; message?: string; state?: MemoryDashboardState }>;
  dismissMemoryError: () => Promise<MemoryDashboardState>;
  resetAllMemories: () => Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }>;
  // Window Controls (frameless custom titlebar)
  windowMinimize: () => Promise<void>;
  windowToggleMaximize: () => Promise<boolean>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;
  // Event Stream
  onHostEvent: (listener: (event: HostPushEvent) => void) => () => void;
}

declare global {
  interface Window {
    euler: EulerApi;
    eulerDrop?: {
      getPathForFile: (file: File) => string;
    };
  }
}
