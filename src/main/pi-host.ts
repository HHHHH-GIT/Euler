import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createReadStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { net, shell } from "electron";
import { branchImages, guardRequestSize, imageContextExtension, installImageReadCache, MAX_IMAGE_BYTES, uniqueImageBytes } from "../../packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context";
import { CodexLimits, codexProvider, codexSpeedExtension, hasFast, isOfficialSubscription, isSubscriptionProvider, PublicSubscriptionLimits, publicProvider } from "./codex-subscription";
import type {
  AppBootstrapState, AttachmentItem, AuthLoginPushEvent, ChatCompactionMeta, ChatContentBlock, ChatMemoryCitation,
  ChatMessage, ChatSubagentMailboxMeta, ChatToolCallBlock, ChatToolImage, ContextWindowSnapshot, CustomRelayProviderDto,
  DetectedMigrationSource, ExecutionPermissionMode, ExpertModeConfig, ExpertRunState, ExpertTier, HostPushEvent, MemoryConfigDto, MemoryDashboardState,
  MigrationExecuteRequest, MigrationExecuteResult, MigrationScanResult, MigrationSourceId, ModelItem, PermissionDecision,
  PermissionMode, EulerApi, PlanProposal, ProviderAccountItem, QueuedMessagesSnapshot, RemoteModelCandidate,
  SessionSummary, SessionTreeNodeDto, SlashCommandItem, StreamingBehavior, SubagentFileArtifact, SubagentUsage,
  ThinkingLevel, TurnRevertPreview, TurnRevertResult, UserQuestionSubmission,
} from "@shared/ipc";
import type {
  AgentSession, AgentSessionEvent, AgentSessionRuntime, CreateAgentSessionRuntimeFactory,
  ExtensionUIContext, LoadedPi, PromptOptions, SessionEntry, SessionInfo, SessionTreeNode,
} from "./pi-loader";
import { createEulerSettings } from "./pi-loader";
import { TurnCheckpointStore, type WorkspaceCheckpoint } from "./checkpoints";
import { createHistoryTraceExtension } from "./history-trace-extension";
import { createDesktopMemoryExtension } from "./memory-extension";
import { MemoryPipeline, type MemoryLlmInvoker } from "./memory-pipeline";
import { defaultMemoryRoot, extractMemoryCitation, MemoryStore } from "./memory-store";
import { detectMigrationSources, scanMigrationSources } from "./migration/detect";
import { executeProgrammaticMigration } from "./migration/writer";
import { createDesktopPermissionsExtension, isPathWithin, PermissionApprovals, physicalPath } from "./permissions";
import { createExpertPlanExtension } from "./hpd/expert-plan-extension";
import { localFile as hpdFile } from "./hpd/test-evidence";
import { ExpertOrchestrator } from "./hpd/orchestrator";
import { deliveryHeader, projectLocalDelivery } from "./hpd/delivery";
import { createDesktopPlanExtension, permissionModeLabel, PlanManager } from "./plan-extension";
import { createDesktopQuestionExtension, UserQuestionQueue } from "./question-extension";
import { fetchRemoteModels } from "./remote-models";
import { createSafeCompactionExtension, sanitizeUnicodeText, type SafeCompactionUsage } from "./safe-compaction";
import { defaultContextWindow, samePath, SettingsStore, thinkingLevels } from "./settings-store";
import { createSkillDisclosureExtension } from "./skill-disclosure-extension";
import { SubagentBridge } from "./subagent-bridge";
import { createDesktopWebToolsExtension } from "./web-tools-extension";
import { diffFilesNoIndex, getGitDiff, getGitNumstatMap, getGitStatus, worktreesDirectory } from "./workspace-fs";

type PiMessage = AgentSession["messages"][number];
type PiImage = NonNullable<PromptOptions["images"]>[number];
type PiAssistant = Extract<PiMessage, { role: "assistant" }>;
type SettingsPatch = Parameters<EulerApi["updateSettings"]>[0];
type PromptPayload = Parameters<EulerApi["sendPrompt"]>[0];
type ChatResult = Awaited<ReturnType<EulerApi["runSlashCommand"]>>;

const attachmentHeading = "Attached files (use the read tool on these paths):";
const builtins = [
  { name: "plan", description: "进入 Plan 规划模式（只读、联网搜索、可提问并生成计划文档）" },
  { name: "memory", description: "查看记忆状态、立即整理记忆（/memory sync）或记一条笔记（/memory remember ...）" },
  { name: "new", description: "新建会话" },
  { name: "clear", description: "清空当前工作区会话" },
  { name: "compact", description: "压缩当前对话上下文" },
  { name: "reload", description: "重新加载 Pi 扩展与技能" },
] as const;

type ReferenceCostLookup = (
  modelIdOrLabel: string | undefined,
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; reportedCost: number },
) => { costUsd: number; isEstimatedCost: boolean };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function outputText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return result.flatMap((part) => {
    const block = object(part);
    if (block?.type === "text" && typeof block.text === "string") return [block.text];
    return block?.type === "image" ? ["[Image]"] : [];
  }).join("\n");
  const value = object(result);
  if (Array.isArray(value?.content)) return outputText(value.content);
  return result === undefined || result === null ? "" : JSON.stringify(result, null, 2);
}

function outputImages(result: unknown, args?: unknown): ChatToolImage[] | undefined {
  const parts = Array.isArray(result)
    ? result
    : Array.isArray(object(result)?.content)
      ? (object(result)?.content as unknown[])
      : [];
  const rawPath = typeof object(args)?.path === "string"
    ? String(object(args)?.path).trim()
    : typeof object(args)?.file_path === "string"
      ? String(object(args)?.file_path).trim()
      : undefined;
  const images: ChatToolImage[] = [];
  for (const part of parts) {
    const block = object(part);
    if (block?.type === "image" && typeof block.data === "string" && block.data.length > 0 && typeof block.mimeType === "string") {
      images.push({
        mimeType: block.mimeType,
        dataUrl: `data:${block.mimeType};base64,${block.data}`,
        label: rawPath ? basename(rawPath) : undefined,
        path: rawPath,
      });
      if (images.length >= 8) break;
    }
  }
  return images.length > 0 ? images : undefined;
}

function parseSubagentMailboxMeta(customType: string, text: string): ChatSubagentMailboxMeta | undefined {
  if (customType !== "subagent-mailbox" && !/^(?:subagent-|hybrid-subagent)/.test(customType)) {
    return undefined;
  }
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const match = /^Subagent\s+([^\s(]+)\s+\(([^)]+)\)\s+([a-z_]+)\s*·\s*(\d+)\s+turns/i.exec(firstLine);
  if (match) {
    return {
      agentName: match[1],
      agentId: match[2],
      status: match[3],
      turns: Number.parseInt(match[4], 10) || undefined,
    };
  }
  return {};
}

function subagentIds(toolName: string, result: unknown): string[] | undefined {
  if (!["spawn_agent", "send_agent", "wait_agent"].includes(toolName)) return;
  const value = object(result);
  let payload = object(value?.details);
  if (!payload || (typeof payload.id !== "string" && !payload.results && !payload.completed && !payload.stillRunning)) {
    try {
      payload = object(JSON.parse(outputText(result)));
    } catch {
      return;
    }
  }
  const ids = new Set<string>();
  const add = (item: unknown) => {
    const id = object(item)?.id;
    if (typeof id === "string" && id) ids.add(id);
  };
  add(payload);
  if (Array.isArray(payload?.results)) for (const item of payload.results) add(object(item)?.agent);
  for (const key of ["completed", "stillRunning"]) {
    const agents = payload?.[key];
    if (Array.isArray(agents)) for (const agent of agents) add(agent);
  }
  return ids.size ? [...ids] : undefined;
}

function userMessage(message: Extract<PiMessage, { role: "user" }>, id: string): ChatMessage {
  const attachments: AttachmentItem[] = [];
  let text = typeof message.content === "string" ? message.content : outputText(message.content.filter((part) => part.type === "text"));
  let imageNumber = 0;
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type !== "image") continue;
      const extension = part.mimeType === "image/jpeg" ? "jpg" : part.mimeType.split("/")[1] || "png";
      attachments.push({ id: id + "-image-" + ++imageNumber, name: "Image " + imageNumber + "." + extension,
        path: "", mimeType: part.mimeType, size: Buffer.byteLength(part.data, "base64"), isImage: true,
        dataUrl: "data:" + part.mimeType + ";base64," + part.data });
    }
  }
  const lines = text.split("\n");
  const header = lines.indexOf(attachmentHeading);
  if (header !== -1) {
    let end = header + 1;
    while (lines[end]?.startsWith("@file ")) {
      let path: unknown;
      try { path = JSON.parse(lines[end].slice(6)); } catch { break; }
      if (typeof path !== "string") break;
      attachments.push({ id: id + "-file-" + end, name: basename(path), path, mimeType: "application/octet-stream", size: 0, isImage: false });
      end++;
    }
    if (end > header + 1) {
      if (lines[end] === "") end++;
      lines.splice(header, end - header);
      text = lines.join("\n").trim();
    }
  }
  // Clean up legacy eagerly-expanded <skill name="..." location="...">...</skill> blocks from older sessions
  const legacySkillNames: string[] = [];
  text = text
    .replace(/<skill\s+name="([^"]+)"(?:\s+location="[^"]*")?>[\s\S]*?<\/skill>/g, (_m, name: string) => {
      if (name && !legacySkillNames.includes(name)) legacySkillNames.push(name);
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (legacySkillNames.length > 0) {
    const missing = legacySkillNames.filter(
      (name) => !new RegExp(`(?<![\\w\\\\$])\\$${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(text),
    );
    if (missing.length > 0) {
      const prefix = missing.map((n) => "$" + n).join(" ");
      text = text ? `${prefix} ${text}` : prefix;
    }
  }
  return { id, role: "user", timestamp: message.timestamp, text, attachments };
}

type ThinkingTiming = { startedAt: number; endedAt?: number };

function assistantMessage(
  message: PiAssistant,
  id: string,
  liveTools: Map<string, ChatToolCallBlock>,
  estimateCost?: ReferenceCostLookup,
  thinkingTimings?: Map<string, ThinkingTiming>,
  entryId?: string,
  memoryRoot?: string,
): ChatMessage {
  const blocks: NonNullable<ChatMessage["blocks"]> = [];
  const citedEntries: ChatMemoryCitation["entries"] = [];
  const citedRolloutIds: string[] = [];
  const seenRolloutIds = new Set<string>();

  for (const [index, part] of message.content.entries()) {
    const blockId = id + "-" + index;
    if (part.type === "text") {
      const { cleanText, citation } = extractMemoryCitation(part.text, memoryRoot);
      if (citation) {
        citedEntries.push(...citation.entries);
        for (const rid of citation.rolloutIds) {
          if (!seenRolloutIds.has(rid)) {
            seenRolloutIds.add(rid);
            citedRolloutIds.push(rid);
          }
        }
      }
      if (cleanText || !citation) {
        blocks.push({ kind: "text", id: blockId, text: cleanText });
      }
    }
    if (part.type === "thinking") {
      const saved = thinkingTimings?.get(blockId) ?? (entryId ? thinkingTimings?.get(`${entryId}-${index}`) : undefined);
      blocks.push({
        kind: "thinking",
        id: blockId,
        text: part.thinking,
        isStreaming: false,
        startedAt: saved?.startedAt ?? message.timestamp,
        ...(saved?.endedAt ? { endedAt: saved.endedAt } : {}),
      });
    }
    if (part.type === "toolCall") {
      blocks.push({ ...(liveTools.get(part.id) ?? {
        kind: "tool", callId: part.id, toolName: part.name, args: part.arguments, output: "", isError: false,
        status: message.stopReason === "aborted" || message.stopReason === "error" ? "error" : "running", startedAt: message.timestamp,
      }) });
    }
  }
  const { usage } = message;
  const resolvedCost = usage
    ? (estimateCost
      ? estimateCost(message.model, {
        input: Number(usage.input) || 0,
        output: Number(usage.output) || 0,
        cacheRead: Number(usage.cacheRead) || 0,
        cacheWrite: Number(usage.cacheWrite) || 0,
        totalTokens: Number(usage.totalTokens) || 0,
        reportedCost: Number(usage.cost?.total) || 0,
      })
      : { costUsd: Number(usage.cost?.total) || 0, isEstimatedCost: false })
    : undefined;
  const hasToolCalls = blocks.some((block) => block.kind === "tool");
  const hasFinalText = blocks.some((block) => block.kind === "text" && block.text.trim().length > 0);
  const isFinalReport =
    !hasToolCalls &&
    hasFinalText &&
    (message.stopReason === "stop" || message.stopReason === "length");
  const memoryCitation: ChatMemoryCitation | undefined =
    citedEntries.length > 0 || citedRolloutIds.length > 0
      ? { entries: citedEntries, rolloutIds: citedRolloutIds }
      : undefined;
  return { id, role: "assistant", timestamp: message.timestamp, blocks, modelLabel: message.provider + "/" + message.model,
    stopReason: message.stopReason, errorMessage: message.errorMessage, isFinalReport, isStreaming: false,
    ...(memoryCitation ? { memoryCitation } : {}),
    usage: usage && resolvedCost ? { input: Number(usage.input) || 0, output: Number(usage.output) || 0, cacheRead: Number(usage.cacheRead) || 0,
      cacheWrite: Number(usage.cacheWrite) || 0, totalTokens: Number(usage.totalTokens) || 0, costUsd: resolvedCost.costUsd,
      isEstimatedCost: resolvedCost.isEstimatedCost } : undefined };
}

function extractStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function projectChat(
  entries: SessionEntry[],
  liveIds: Map<string, string>,
  liveTools: Map<string, ChatToolCallBlock>,
  estimateCost?: ReferenceCostLookup,
  thinkingTimings?: Map<string, ThinkingTiming>,
  sessionFile?: string,
  memoryRoot?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const calls = new Map<string, ChatToolCallBlock>();
  const userTurnCountByEntry = new Map<string, number>();
  let userTurns = 0;

  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") {
      userTurns++;
    }
    userTurnCountByEntry.set(entry.id, userTurns);
  }

  for (const entry of entries) {
    const id = liveIds.get(entry.id) ?? entry.id;
    const timestamp = Date.parse(entry.timestamp);
    let chat: ChatMessage | undefined;
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "user") chat = userMessage(message, id);
      if (message.role === "assistant") {
        chat = assistantMessage(message, id, liveTools, estimateCost, thinkingTimings, entry.id, memoryRoot);
        for (const block of chat.blocks ?? []) if (block.kind === "tool") calls.set(block.callId, block);
      }
      if (message.role === "toolResult") {
        const call = calls.get(message.toolCallId);
        if (call) {
          const images = outputImages(message, call.args);
          Object.assign(call, {
            output: outputText(message), isError: message.isError, status: message.isError ? "error" : "done",
            endedAt: message.timestamp, subagentIds: subagentIds(call.toolName, message),
            ...(images ? { images } : {}),
          });
        }
      }
      if (message.role === "bashExecution") chat = { id, role: "system", timestamp, text: "$ " + message.command + "\n" + message.output };
    } else if (entry.type === "compaction") {
      const details = object(entry.details);
      const keptTurns = entry.firstKeptEntryId ? userTurnCountByEntry.get(entry.firstKeptEntryId) : undefined;
      const turnsAtCompaction = userTurnCountByEntry.get(entry.id) ?? 0;
      // Count user turns strictly before firstKeptEntryId (or all prior turns if null)
      const firstKeptIsUser = entry.firstKeptEntryId
        ? entries.some((e) => e.id === entry.firstKeptEntryId && e.type === "message" && e.message.role === "user")
        : false;
      const archivedTurns = keptTurns !== undefined
        ? Math.max(0, keptTurns - (firstKeptIsUser ? 1 : 0))
        : turnsAtCompaction;
      const compaction: ChatCompactionMeta = {
        tokensBefore: entry.tokensBefore,
        firstKeptEntryId: entry.firstKeptEntryId ?? undefined,
        archivedTurns,
        readFiles: extractStringList(details?.readFiles),
        modifiedFiles: extractStringList(details?.modifiedFiles),
        sessionFile,
        isBranchSummary: false,
      };
      chat = { id, role: "system", timestamp, text: entry.summary, compaction };
    } else if (entry.type === "branch_summary") {
      chat = { id, role: "system", timestamp, text: entry.summary, compaction: { isBranchSummary: true, sessionFile } };
    } else if (entry.type === "custom_message" && entry.display) {
      const text = outputText(entry.content);
      const subagentMailbox = parseSubagentMailboxMeta(entry.customType, text);
      chat = { id, role: "system", timestamp, text, ...(subagentMailbox ? { subagentMailbox } : {}) };
    }
    if (chat) messages.push({ ...chat, entryId: entry.id });
  }
  return messages;
}

function treeNode(node: SessionTreeNode, active: Set<string>): SessionTreeNodeDto {
  const { entry, children, label } = node;
  let role: string | undefined;
  let preview: string = entry.type;
  if (entry.type === "message") {
    role = entry.message.role;
    if ("content" in entry.message) {
      preview = outputText(entry.message.content);
      if (entry.message.role === "assistant" && !preview.trim()) {
        preview = entry.message.content.flatMap((part) => part.type === "toolCall" ? [part.name] : []).join(", ");
      }
    } else if (entry.message.role === "bashExecution") preview = entry.message.command;
  } else if (entry.type === "compaction" || entry.type === "branch_summary") {
    preview = entry.summary;
  } else if (entry.type === "custom_message") {
    preview = outputText(entry.content);
  } else if (entry.type === "model_change") {
    preview = entry.provider + "/" + entry.modelId;
  } else if (entry.type === "session_info") {
    preview = entry.name ?? "Session name";
  }
  return {
    id: entry.id, parentId: entry.parentId, type: entry.type, timestamp: Date.parse(entry.timestamp),
    role, label, preview: preview.replace(/\s+/g, " ").trim().slice(0, 200), isOnActiveBranch: active.has(entry.id),
    isLeaf: children.length === 0, children: children.map((child) => treeNode(child, active)),
  };
}

interface HostOptions {
  loaded: LoadedPi;
  store: SettingsStore;
  push: (event: HostPushEvent) => void;
  createUi: (notify: ExtensionUIContext["notify"]) => ExtensionUIContext;
  pickWorkspace: () => Promise<string | undefined>;
  pickAttachments: () => Promise<AttachmentItem[]>;
  attachPaths: (paths: string[]) => Promise<AttachmentItem[]>;
  quit: () => void;
}

interface PendingCheckpointToken {
  promise: Promise<WorkspaceCheckpoint | undefined>;
  resolved?: WorkspaceCheckpoint;
  cancelled: boolean;
}

interface SessionSlot {
  id: string;
  cwd: string;
  runtime: AgentSessionRuntime;
  invalidated: boolean;
  unsubscribe?: () => void;
  bus: ReturnType<LoadedPi["pi"]["createEventBus"]>;
  bridge: SubagentBridge;
  approvals: PermissionApprovals;
  questions: UserQuestionQueue;
  plans: PlanManager;
  expert: ExpertOrchestrator;
  expertEnabled: boolean;
  expertDeliveryTurn: boolean;
  expertReplyTurn?: boolean;
  mode: PermissionMode;
  executionMode: ExecutionPermissionMode;
  liveIds: Map<string, string>;
  liveTools: Map<string, ChatToolCallBlock>;
  toolOwners: Map<string, string>;
  pendingCheckpoints: PendingCheckpointToken[];
  assistant?: ChatMessage;
  stats?: Map<string,NonNullable<ChatMessage["requestStats"]>>;
  requestStart?: number;
  requestBytes?: number;
  firstDelta?: number;
  compactionStart?: number;
  compactionMs?: number;
  retries?: number;
  streaming: boolean;
  hasUnreadDone: boolean;
  lastActiveAt: number;
  queuedMessages: QueuedMessagesSnapshot;
}

const maxWarmIdleSlots = 12;
const gitStatusCacheTtlMs = 5_000;

interface CachedSessionInfoEntry {
  mtimeMs: number;
  size: number;
  info: SessionInfo;
}

interface CachedGitStatusEntry {
  at: number;
  status: Awaited<ReturnType<typeof getGitStatus>>;
}

interface StandbySlotBundle {
  cwd: string;
  setSlotRef: (slot: SessionSlot | undefined) => void;
  bus: ReturnType<LoadedPi["pi"]["createEventBus"]>;
  approvals: PermissionApprovals;
  questions: UserQuestionQueue;
  plans: PlanManager;
  expert: ExpertOrchestrator;
  bridge: SubagentBridge;
  servicesPromise: Promise<AgentSessionRuntime["services"]>;
  createFactory: (preloadedServices?: AgentSessionRuntime["services"]) => CreateAgentSessionRuntimeFactory;
  disposed: boolean;
}

function parseIsoOrEpochMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

async function readSessionInfoFast(filePath: string, stats: { mtime: Date; mtimeMs: number; size: number }): Promise<SessionInfo | null> {
  if (stats.size === 0) return null;
  let header: { id?: string; cwd?: string; timestamp?: string; parentSession?: string; type?: string } | null = null;
  let name: string | undefined;
  let firstMessage = "";
  let messageCount = 0;
  let lastActivityTime: number | undefined;

  const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 128 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let isFirstNonEmpty = true;
    for await (const rawLine of rl) {
      const line = isFirstNonEmpty ? rawLine.replace(/^\ufeff/, "") : rawLine;
      if (!line.trim()) continue;

      if (isFirstNonEmpty) {
        isFirstNonEmpty = false;
        try {
          const parsed = JSON.parse(line) as { type?: string; id?: string; cwd?: string; timestamp?: string; parentSession?: string };
          if (!parsed || parsed.type !== "session" || typeof parsed.id !== "string") return null;
          header = parsed;
        } catch {
          return null;
        }
        continue;
      }

      const head = line.slice(0, 160);
      if (head.includes('"session_info"')) {
        try {
          const entry = JSON.parse(line) as { type?: string; name?: string };
          if (entry?.type === "session_info") {
            name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
          }
        } catch {
          // ignore malformed line
        }
        continue;
      }

      if (head.includes('"type":"message"') || head.includes('"type": "message"')) {
        messageCount += 1;
        // Extract timestamp cheaply without JSON.parse on multi-MB toolResult lines
        const tsMatch = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+))/.exec(head);
        if (tsMatch) {
          const ms = parseIsoOrEpochMs(tsMatch[1] ?? Number(tsMatch[2]));
          if (ms !== undefined) lastActivityTime = Math.max(lastActivityTime ?? 0, ms);
        }
        if (!firstMessage && (line.includes('"role":"user"') || line.includes('"role": "user"'))) {
          try {
            const entry = JSON.parse(line) as {
              type?: string;
              timestamp?: string | number;
              message?: { role?: string; content?: unknown; timestamp?: number };
            };
            if (entry?.type === "message" && entry.message?.role === "user") {
              const extracted = outputText(entry.message.content).trim();
              if (extracted) firstMessage = extracted.slice(0, 400);
              const msgMs = parseIsoOrEpochMs(entry.message.timestamp ?? entry.timestamp);
              if (msgMs !== undefined) lastActivityTime = Math.max(lastActivityTime ?? 0, msgMs);
            }
          } catch {
            // ignore malformed line
          }
        }
      }
    }
  } catch {
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }

  if (!header || typeof header.id !== "string") return null;
  const headerTime = header.timestamp ? Date.parse(header.timestamp) : NaN;
  const modified =
    typeof lastActivityTime === "number" && lastActivityTime > 0
      ? new Date(lastActivityTime)
      : !Number.isNaN(headerTime)
        ? new Date(headerTime)
        : stats.mtime;
  return {
    path: filePath,
    id: header.id,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    name,
    parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
    created: !Number.isNaN(headerTime) ? new Date(headerTime) : stats.mtime,
    modified,
    messageCount,
    firstMessage: firstMessage || "(no messages)",
    allMessagesText: "",
  };
}

export class PiHost {
  private readonly slots = new Map<string, SessionSlot>();
  private activeSlot?: SessionSlot;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private readonly checkpoints: TurnCheckpointStore;
  private readonly memoryStore: MemoryStore;
  private readonly memoryPipeline: MemoryPipeline;
  private memoryStartupTimer?: NodeJS.Timeout;
  private readonly commandOutput = new AsyncLocalStorage<{ lines: string[]; error?: string }>();
  private activeLogin?: {
    flowId: string;
    controller: AbortController;
    pendingPrompts: Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>;
  };
  private readonly liveThinking = new Map<string, ThinkingTiming>();
  private readonly thinkingTimingFile: string;
  private readonly sessionInfoCache = new Map<string, CachedSessionInfoEntry>();
  private readonly gitStatusCache = new Map<string, CachedGitStatusEntry>();
  private sharedModelRuntime?: AgentSessionRuntime["services"]["modelRuntime"];
  private standbyBundle?: StandbySlotBundle;
  private standbyTimer?: NodeJS.Timeout;
  private sessionsStatusTimer?: NodeJS.Timeout;
  private closing = false;
  private readonly publicLimits = new PublicSubscriptionLimits();
  private readonly codexLimits = new CodexLimits((url, init) => net.fetch(url, init));

  constructor(private readonly options: HostOptions) {
    this.thinkingTimingFile = join(options.store.userDataDir, "thinking-timings.json");
    this.loadThinkingTimings();
    this.checkpoints = new TurnCheckpointStore(options.store.userDataDir);
    this.memoryStore = new MemoryStore(defaultMemoryRoot(options.loaded.agentDir));
    this.memoryPipeline = new MemoryPipeline(this.memoryStore, (status) => {
      if (!this.closing) this.push({ type: "memory_status_updated", status });
    });
  }

  private get pi() { return this.options.loaded.pi; }
  private get store() { return this.options.store; }
  get workspace(): string { return this.activeSlot?.cwd ?? this.store.activeWorkspace; }
  private get currentSlot(): SessionSlot {
    if (!this.activeSlot || this.activeSlot.invalidated) {
      throw new Error("Pi is still initializing or replacing its session.");
    }
    return this.activeSlot;
  }
  private get current(): AgentSessionRuntime {
    return this.currentSlot.runtime;
  }
  private isForeground(slot: SessionSlot): boolean {
    return !this.closing && !slot.invalidated && this.activeSlot === slot;
  }
  private defaultExecutionMode(): ExecutionPermissionMode {
    return this.store.defaultPermissionMode === "plan" ? "regular" : this.store.defaultPermissionMode;
  }

  private enterPlanMode(slot: SessionSlot): void {
    if (slot.expertEnabled) throw new Error("请先关闭当前会话的专家模式再进入普通规划模式。");
    if (slot.mode !== "plan") {
      slot.executionMode = slot.mode;
      slot.approvals.cancelPending();
    }
    slot.mode = "plan";
    slot.plans.updateTargetExecutionMode(slot.executionMode);
    if (this.isForeground(slot)) {
      this.push({
        type: "session_state",
        state: { permissionMode: "plan", planReturnMode: slot.executionMode },
      });
    }
  }

  private isSlotBusy(slot: SessionSlot): boolean {
    if (slot.invalidated) return false;
    const session = slot.runtime.session;
    return (
      slot.streaming ||
      session.isStreaming ||
      session.isCompacting ||
      slot.bridge.runningCount() > 0 ||
      slot.approvals.requests().length > 0 ||
      slot.questions.requests().length > 0 ||
      Boolean(slot.plans.getPending()) ||
      slot.expert.hasActiveRunningRun() ||
      slot.expert.hasPendingApprovalRun()
    );
  }
  private isSlotEmpty(slot: SessionSlot): boolean {
    if (slot.invalidated) return true;
    const session = slot.runtime.session;
    return (
      session.sessionManager.getBranch().length === 0 &&
      (!session.sessionFile || !existsSync(session.sessionFile)) &&
      !this.isSlotBusy(slot) &&
      !slot.hasUnreadDone
    );
  }

  private scheduleSessionsStatusPush(): void {
    if (this.closing) return;
    if (this.sessionsStatusTimer) return;
    this.sessionsStatusTimer = setTimeout(() => {
      this.sessionsStatusTimer = undefined;
      if (this.closing) return;
      void this.listSessions()
        .then((sessions) => {
          if (!this.closing) this.push({ type: "sessions_status", sessions });
        })
        .catch(() => undefined);
    }, 100);
  }

  private estimateReferenceCostFor(slot: SessionSlot | undefined): ReferenceCostLookup {
    return (modelIdOrLabel, tokens) => {
      if (tokens.reportedCost > 0) {
        return { costUsd: tokens.reportedCost, isEstimatedCost: false };
      }
      const runtime = slot?.runtime ?? this.activeSlot?.runtime;
      if (tokens.totalTokens <= 0 || !modelIdOrLabel || !runtime) {
        return { costUsd: 0, isEstimatedCost: false };
      }
      const raw = modelIdOrLabel.trim().toLowerCase();
      const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
      const allModels = runtime.services.modelRuntime.getModels();
      const match =
        allModels.find((m) => (m.id.toLowerCase() === bare || `${m.provider}/${m.id}`.toLowerCase() === raw) && Boolean(m.cost) && ((m.cost.input ?? 0) > 0 || (m.cost.output ?? 0) > 0)) ??
        allModels.find((m) => m.id.toLowerCase().endsWith(`/${bare}`) && Boolean(m.cost) && ((m.cost.input ?? 0) > 0 || (m.cost.output ?? 0) > 0));
      if (!match || !match.cost) return { costUsd: 0, isEstimatedCost: false };
      const { cost } = match;
      const est =
        (tokens.input * (cost.input ?? 0) +
          tokens.output * (cost.output ?? 0) +
          tokens.cacheRead * (cost.cacheRead ?? 0) +
          tokens.cacheWrite * (cost.cacheWrite ?? 0)) /
        1_000_000;
      return { costUsd: est, isEstimatedCost: est > 0 };
    };
  }

  private enrichSubagentUsage(slot: SessionSlot | undefined, modelLabel: string | undefined, usage: SubagentUsage): SubagentUsage {
    if (usage.costUsd > 0 || usage.totalTokens <= 0) return usage;
    const est = this.estimateReferenceCostFor(slot)(modelLabel, {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      totalTokens: usage.totalTokens,
      reportedCost: usage.costUsd,
    });
    if (est.costUsd <= 0) return usage;
    return { ...usage, costUsd: est.costUsd, isEstimatedCost: true };
  }

  private loadThinkingTimings(): void {
    try {
      if (!existsSync(this.thinkingTimingFile)) return;
      const parsed = JSON.parse(readFileSync(this.thinkingTimingFile, "utf8")) as Record<string, ThinkingTiming>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.startedAt === "number") {
          this.liveThinking.set(k, { startedAt: v.startedAt, ...(typeof v.endedAt === "number" ? { endedAt: v.endedAt } : {}) });
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  private saveThinkingTimings(): void {
    try {
      const persisted: Array<[string, ThinkingTiming]> = [];
      for (const [k, v] of this.liveThinking.entries()) {
        // Persist entryId-keyed records (short hex IDs like 707496aa-0), skip transient UUIDs
        if (v.endedAt && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(k)) {
          persisted.push([k, v]);
        }
      }
      const trimmed = persisted.slice(-2000);
      writeFileSync(this.thinkingTimingFile, JSON.stringify(Object.fromEntries(trimmed)), "utf8");
    } catch {
      // Ignore write failures
    }
  }

  private finalizeOpenThinkingBlocks(slot: SessionSlot): void {
    const blocks = slot.assistant?.blocks;
    const messageId = slot.assistant?.id;
    if (!blocks || !messageId) return;
    const now = Date.now();
    for (const block of blocks) {
      if (block.kind === "thinking" && block.isStreaming) {
        block.isStreaming = false;
        block.endedAt = now;
        const timing = this.liveThinking.get(block.id);
        this.liveThinking.set(block.id, { startedAt: timing?.startedAt ?? block.startedAt, endedAt: now });
        if (this.isForeground(slot)) {
          this.push({ type: "chat_thinking_end", messageId, blockId: block.id, endedAt: now });
        }
      }
    }
  }

  private push(event: HostPushEvent): void {
    if (!this.closing) this.options.push(event);
  }

  private notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.push({ type: "toast", level, message });
  }

  private change<T>(action: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(() => {
      if (this.closing) throw new Error("Euler is closing.");
      return action();
    });
    this.lifecycle = result.catch(() => undefined);
    return result;
  }

  private createSlotRuntimeFactory(
    getSlot: () => SessionSlot | undefined,
    bus: ReturnType<LoadedPi["pi"]["createEventBus"]>,
    approvals: PermissionApprovals,
    questions: UserQuestionQueue,
    plans: PlanManager,
    expert: ExpertOrchestrator,
    bridge: SubagentBridge,
    preloadedServices?: AgentSessionRuntime["services"],
  ): CreateAgentSessionRuntimeFactory {
    const { pi } = this.options.loaded;
    const permissionsExtension = createDesktopPermissionsExtension({
      canReplyToWorker: () => expert.hasPendingSupervisorQuestion(),
      getMode: () => {
        if (getSlot()?.expertEnabled || expert.hasActiveRunningRun() || getSlot()?.expertDeliveryTurn || getSlot()?.expertReplyTurn) return "plan";
        return getSlot()?.mode ?? this.store.defaultPermissionMode;
      },
      approvals,
      getRoles: (cwd) => bridge.listSubagentRoles(cwd),
    });
    const historyTraceExtension = createHistoryTraceExtension();
    const safeCompactionExtension = createSafeCompactionExtension({
      getSessionRuntime: () => {
        const slot = getSlot();
        if (!slot || slot.invalidated) return undefined;
        const { session } = slot.runtime;
        const model = session.model;
        if (!model) return undefined;
        return {
          model: {
            provider: model.provider,
            id: model.id,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            reasoning: model.reasoning,
          },
          contextWindowFallback: this.store.defaultContextWindow,
          onProgress: (msg) => {
            if (this.isForeground(slot)) this.notify(msg, "info");
          },
          invokeSummaryLlm: async ({ systemPrompt, userPrompt, maxTokens, signal }) => {
            const context = this.options.loaded.piAi.normalizeContext({
              systemPrompt,
              messages: [
                {
                  role: "user",
                  content: [{ type: "text", text: userPrompt }],
                  timestamp: Date.now(),
                },
              ],
            });
            const stream = await session.agent.streamFunction(model, context, {
              cacheRetention: "none",
              maxRetries: 0,
              maxTokens,
              signal,
            });
            const response = await stream.result();
            const text = response.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
              .map((c) => c.text)
              .join("\n")
              .trim();
            return {
              text,
              stopReason: response.stopReason,
              errorMessage: response.errorMessage,
              usage: response.usage as SafeCompactionUsage | undefined,
            };
          },
        };
      },
    });
    const skillDisclosureExtension = createSkillDisclosureExtension({
      getSkills: () => getSlot()?.runtime.session.resourceLoader.getSkills().skills ?? [],
      stripFrontmatter: (content) => this.pi.stripFrontmatter(content),
    });
    const questionExtension = createDesktopQuestionExtension({ questions });
    const webToolsExtension = createDesktopWebToolsExtension({
      fetcher: (url, init) => net.fetch(url, init),
    });
    const planExtension = createDesktopPlanExtension({
      getMode: () => (Boolean(getSlot()?.expertEnabled) ? "regular" : (getSlot()?.mode ?? this.store.defaultPermissionMode)),
      getExecutionMode: () => getSlot()?.executionMode ?? this.defaultExecutionMode(),
      getSessionId: () => getSlot()?.id ?? "session",
      plans,
    });
    const expertPlanExtension = createExpertPlanExtension({
      isExpertModeEnabled: () => Boolean(getSlot()?.expertEnabled),
      isDeliveryTurn: () => Boolean(getSlot()?.expertDeliveryTurn),
      isReplyTurn: () => Boolean(getSlot()?.expertReplyTurn),
      getConfig: () => this.store.expertMode,
      getExecutionMode: () => getSlot()?.executionMode ?? this.defaultExecutionMode(),
      getSessionId: () => getSlot()?.id ?? "session",
      orchestrator: expert,
    });
    const memoryExtension = createDesktopMemoryExtension({
      store: this.memoryStore,
      getSessionId: () => getSlot()?.id ?? "",
      onNoteAdded: () => this.scheduleMemoryStartup(4_000),
    });
    let consumedPreloaded = preloadedServices;
    return async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      let services: AgentSessionRuntime["services"];
      if (consumedPreloaded && samePath(consumedPreloaded.cwd, cwd)) {
        services = consumedPreloaded;
        consumedPreloaded = undefined;
      } else {
        consumedPreloaded = undefined;
        services = await pi.createAgentSessionServices({
          cwd,
          agentDir,
          settingsManager: createEulerSettings(this.options.loaded, cwd, agentDir),
          ...(this.sharedModelRuntime ? { modelRuntime: this.sharedModelRuntime } : {}),
          resourceLoaderOptions: {
            eventBus: bus,
            packageCommandOutput: "capture",
            extensionFactories: [
              pi.createCodemodeExtension({ mode: "on" }),
              pi.createToolSearchExtension(),
              pi.createMcpExtension({ openUrl: (url) => {
                if (["https:", "http:"].includes(new URL(url).protocol)) {
                  void shell.openExternal(url).catch((error: unknown) => this.notify(messageOf(error), "error"));
                }
              } }),
              permissionsExtension,
              historyTraceExtension,
              imageContextExtension(id => this.store.imagePins(id)),
              codexSpeedExtension(provider => this.store.fastFor(provider), this.publicLimits),
              safeCompactionExtension,
              skillDisclosureExtension,
              questionExtension,
              webToolsExtension,
              planExtension,
              expertPlanExtension,
              memoryExtension,
            ],
          },
        });
        if (!this.sharedModelRuntime) {
          this.sharedModelRuntime = services.modelRuntime;
        }
      }
      const created = await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
      return { ...created, services, diagnostics: services.diagnostics };
    };
  }

  private createSlotComponents(getSlot: () => SessionSlot | undefined) {
    const bus = this.pi.createEventBus();
    bus.on("euler:codex-fast", (event) => {
      const query = event as {provider?:string; modelId?: string; enable?: () => void};
      if (!query?.provider || !this.store.fastFor(query.provider) || !query.modelId || typeof query.enable !== "function") return;
      const runtime = getSlot()?.runtime.services.modelRuntime;
      const model = runtime?.getModel(query.provider, query.modelId);
      if (model && hasFast(model) && runtime?.isUsingSubscription(query.provider)) query.enable();
    });
    const approvals = new PermissionApprovals((event) => {
      const slot = getSlot();
      if (!slot) return;
      if (this.isForeground(slot)) {
        this.push(event);
      } else if (event.type === "approval_requested") {
        const title = slot.runtime.session.sessionManager.getSessionName()?.trim() || basename(slot.cwd);
        this.notify(`后台会话「${title}」需要权限审批：${event.request.toolName}`, "warning");
      }
      this.scheduleSessionsStatusPush();
    });
    const questions = new UserQuestionQueue((event) => {
      const slot = getSlot();
      if (!slot) return;
      if (this.isForeground(slot)) {
        this.push(event);
      } else if (event.type === "question_requested") {
        const title = slot.runtime.session.sessionManager.getSessionName()?.trim() || basename(slot.cwd);
        this.notify(`后台会话「${title}」向你发起了提问，请切换查看并选择。`, "info");
      }
      this.scheduleSessionsStatusPush();
    });
    const plans = new PlanManager(join(this.store.userDataDir, "plans"), (plan: PlanProposal | null) => {
      const slot = getSlot();
      if (!slot) return;
      if (this.isForeground(slot)) {
        this.push({ type: "plan_updated", plan, planReturnMode: slot.executionMode });
      } else if (plan && plan.status === "pending") {
        const title = slot.runtime.session.sessionManager.getSessionName()?.trim() || basename(slot.cwd);
        this.notify(`后台会话「${title}」已生成实施计划，等待确认执行。`, "info");
      }
      this.scheduleSessionsStatusPush();
    });
    const bridge = new SubagentBridge(
      bus,
      (event) => {
        const slot = getSlot();
        if (!slot) return;
        if (event.type === "subagent_event" && event.event.type === "usage") slot.expert.usageEvent(event.event.agentId,event.event.usage);
        if (event.type === "subagent_event" && event.event.type === "supervisor_note") slot.expert.supervisorNote(event.event.agentId,event.event.note);
        if (this.isForeground(slot)) {
          this.push(event);
          if (event.type === "subagent_event" && (event.event.type === "usage" || event.event.type === "run_end")) {
            this.pushContext(slot);
          }
        }
        if (
          event.type === "subagent_event" &&
          (event.event.type === "agent_spawned" || event.event.type === "status" || event.event.type === "run_end")
        ) {
          this.scheduleSessionsStatusPush();
        }
      },
      (modelLabel, usage) => this.enrichSubagentUsage(getSlot(), modelLabel, usage),
    );
    const expert = new ExpertOrchestrator(this.store.userDataDir, {
      checkExpertSupport: version => bridge.checkExpertSupport(version),
      inspectRoutes: config=>{
        const runtime=getSlot()?.runtime;
        if (!runtime) throw Error("当前会话尚未就绪");
        const paths=runtime.session.resourceLoader.getExtensions().extensions.map(e=>e.path)
          .filter(file=>/[\\/]pi-hybrid-subagents[\\/]/i.test(file));
        if (paths.length!==1) throw Error("无法确认唯一的子代理扩展来源");
        const available=runtime.services.modelRuntime.getAvailableSnapshot();
        for(const route of [config.expertRoute,config.lightRoute,config.verificationMode==="command_only"?null:config.reviewerRoute]){
          if(route&&!available.some(m=>m.id===route.modelId&&m.provider===route.provider)) throw Error("模型未就绪 "+route.provider+"/"+route.modelId);
        }
        return paths[0];
      },
      getBudget: () => bridge.getSubagentBudget(),
      getAgent: id => bridge.getSubagentRecord(id),
      getBuild: () => {
        try {
          return "V5 · " + createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex").slice(0, 12);
        } catch { return "V5 · 构建标识不可用"; }
      },
      getWorkspaceCwd: () => getSlot()?.cwd ?? this.store.activeWorkspace,
      getWorktreesBaseDir: () => worktreesDirectory(),
      getExecutionMode: () => getSlot()?.executionMode ?? this.defaultExecutionMode(),
      getMessageId: () => {
        const slot = getSlot();
        const msg = slot && this.messages(slot).filter(m => m.role === "user").at(-1);
        return msg?.entryId ?? msg?.id;
      },
      authorizeCommand: async (command, signal, onDecision) => {
        const result = await approvals.request(`expert:${command}`, { toolName: "验收命令", summary: command.slice(0,160), detail: command,
          reason: "计划中的验证命令需要执行权限", riskLevel: "high" }, signal, onDecision);
        return result !== "deny" && result !== "aborted";
      },
      getConfig: () => this.store.expertMode,
      getActiveSessionModel: () => {
        const s = getSlot()?.runtime.session;
        if (!s?.model) return null;
        return { provider: s.model.provider, id: s.model.id, thinkingLevel: s.thinkingLevel };
      },
      readReview: record => {
        if (!record.executionId) throw Error("子代理扩展未提供审查轮次，请核对扩展版本后重新验收。");
        if (!record.resultRef) throw Error("审查代理未返回本轮原文路径，请核对扩展版本及写入权限后重新验收。");
        if (basename(record.resultRef) !== `${record.executionId}.json`) throw Error("审查原文与当前轮次不匹配，请重新验收。");
        const base=this.options.loaded.agentDir;
        const file=hpdFile(base,join("subagent-artifacts","review-results",record.executionId+".json"),4_194_304);
        if(!file || relative(file.path,record.resultRef)) throw Error("审查原文不在当前证据目录");
        const raw=readFileSync(file.path,"utf8");
        if(record.resultDigest && createHash("sha256").update(raw).digest("hex")!==record.resultDigest) throw Error("审查原文摘要不匹配");
        return raw;
      },
      onQuestion: question => {
        const slot = getSlot();
        if (!slot || slot.invalidated || question.sessionId !== slot.id) return;
        const run = slot.expert.getRun(question.runId);
        if (run?.autonomy) return;
        const task = question.taskId === "@final" ? run?.finalTask : run?.tasks.find(t=>t.id === question.taskId);
        const input = `[Euler 待答问题] 仅使用 reply_to_worker 回答以下技术问题，不得扩大已批准范围或创建计划。\n${JSON.stringify(question)}\n原任务 ${task?.description}。排除事项 ${JSON.stringify(run?.exclusions)}`;
        slot.expertReplyTurn = true;
        void this.dispatchPrompt(slot,slot.runtime.session,input,[],"followUp").then(result=>{
          if (!result.ok) slot.expertReplyTurn = false;
        });
      },
      spawnWorker: async ({ role, name, task, cwd, sandbox, model, thinking, signal, onStarted, checkRunBudget }) => {
        const spawned = await bridge.spawnSubagent({
          role,
          name,
          task,
          cwd,
          sandbox,
          context: "fresh",
          worktree: false,
          model,
          thinking,
          silentMailbox: true, checkRunBudget,
        });
        if (!spawned.ok || !spawned.record) {
          throw new Error(spawned.error || `无法派发子代理 ${name}`);
        }
        onStarted?.(spawned.record.id,spawned.record.executionId);
        const result=await bridge.waitForSubagentRunEnd(spawned.record.id,signal);
        if (!spawned.record.executionId || spawned.record.executionId!==result.executionId) throw Error("HPD execution mismatch");
        return result;
      },
      continueWorker: async ({ agentId, message, signal, checkRunBudget, onDispatched }) => {
        signal?.throwIfAborted();
        const known = bridge.getSubagentRecord(agentId);
        if (known && ["running","queued"].includes(known.status)) throw Error("HPD execution busy");
        const prior = known?.executionId;
        if (!prior) throw Error("HPD agent not found");
        const sent = await bridge.sendToSubagent(agentId, message, "followUp", undefined, prior, checkRunBudget);
        if (!sent.ok) {
          throw new Error(sent.error || `无法向子代理 ${agentId} 追加任务`);
        }
        onDispatched?.(agentId,sent.executionId);
        const record = await bridge.waitForSubagentRunEnd(agentId, signal);
        if (!sent.executionId || sent.executionId !== record.executionId || record.executionId === prior) throw Error("代理返回了过期轮次");
        return record;
      },
      stopWorker: async (agentId) => {
        const stopped = await bridge.stopSubagent(agentId, false);
        if (!stopped.ok) throw new Error(stopped.error || `停止失败 ${agentId}`);
        await bridge.waitForSubagentRunEnd(agentId, AbortSignal.timeout(15000));
      },
      onRunUpdated: (run) => {
        const slot = getSlot();
        if (!slot) return;
        if (this.isForeground(slot)) {
          this.push({ type: "expert_run_updated", run });
        } else if (run.status === "pending_approval") {
          const title = slot.runtime.session.sessionManager.getSessionName()?.trim() || basename(slot.cwd);
          this.notify(`后台会话「${title}」已生成专家编排计划，等待确认执行。`, "info");
        }
        this.scheduleSessionsStatusPush();
      },
      onRunFinished: (run) => {
        const slot = getSlot();
        if (!slot || slot.invalidated) return;
        const summary = run.finalSummary || `专家计划「${run.title}」已暂停。${run.lastError ?? ""}${run.isolationMode === "git_worktree" ? "尚未应用到工作区。" : "共享工作区可能已有改动。"}`;
        if (!this.isForeground(slot)) {
          slot.hasUnreadDone = true;
          this.notify(
            run.status === "completed"
              ? `后台专家任务「${run.title}」已完成验收并交付。`
              : `后台专家任务「${run.title}」已暂停：${run.lastError || "存在未通过节点"}`,
            run.status === "completed" ? "info" : "warning",
          );
          this.scheduleSessionsStatusPush();
        }
        // A V4 delivery is projected from the accepted run. No extra paid client
        // turn can change the deliverable or spend the remaining run budget.
        if (run.autonomy) {
          if (run.status === "completed" && this.isForeground(slot)) this.push({ type: "messages_replace", messages: this.messages(slot) });
          return;
        }
        // Pending decisions are already represented by the card. Do not send a second
        // prompt while the supervisor is deciding or the account is unavailable.
        if (run.status !== "completed" && [...run.tasks, run.finalTask].some(t =>
          t?.question || t?.pause?.reason === "service" || t?.pause?.reason === "storage" ||
          (t?.pause?.reason === "environment" && t.pause.message.startsWith("子代理扩展"))
        )) return;
        // Deliver through the originating session even if the user changed tabs.
        slot.expertDeliveryTurn = true;
        const deliveryPrompt = [
          deliveryHeader(run.runId),
          summary,
          "",
          run.status === "completed"
            ? "按上述记录逐项披露遗留问题和未验证范围，准确说明实际验收方式。请用简洁清晰的中文向用户呈现最终交付报告（核心改动、验证结论与下一步建议），不要再调用 present_expert_plan。"
            : "部分步骤未通过验收已暂停。请用简洁清晰的中文向用户说明当前已完成部分、具体卡点原因，并告知可在 DAG 卡片中点击失败节点重试或补充说明，不要再调用 present_expert_plan。",
        ].join("\n");
        void this.dispatchPrompt(slot, slot.runtime.session, deliveryPrompt, [], "followUp")
          .then(result => { if (!result.ok) slot.expertDeliveryTurn = false; });
      },
    });
    return { bus, approvals, questions, plans, expert, bridge };
  }

  private clearStandbyBundle(): void {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = undefined;
    }
    const existing = this.standbyBundle;
    this.standbyBundle = undefined;
    if (existing && !existing.disposed) {
      existing.disposed = true;
      existing.approvals.cancelPending();
      existing.questions.cancelPending();
      existing.plans.reset();
      existing.bridge.dispose();
      existing.bus.clear();
    }
  }

  private scheduleStandbyPrewarm(cwd: string): void {
    if (this.closing || !existsSync(cwd)) return;
    if (this.standbyBundle && !this.standbyBundle.disposed && samePath(this.standbyBundle.cwd, cwd)) {
      return;
    }
    if (this.standbyTimer) clearTimeout(this.standbyTimer);
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      if (this.closing) return;
      if (this.standbyBundle && !this.standbyBundle.disposed && samePath(this.standbyBundle.cwd, cwd)) {
        return;
      }
      this.clearStandbyBundle();
      let slotRef: SessionSlot | undefined;
      const getSlot = () => slotRef;
      const { bus, approvals, questions, plans, expert, bridge } = this.createSlotComponents(getSlot);
      const { pi } = this.options.loaded;
      const permissionsExtension = createDesktopPermissionsExtension({
      canReplyToWorker: () => expert.hasPendingSupervisorQuestion(),
        getMode: () => {
          if (getSlot()?.expertEnabled || expert.hasActiveRunningRun() || getSlot()?.expertDeliveryTurn || getSlot()?.expertReplyTurn) return "plan";
          return getSlot()?.mode ?? this.store.defaultPermissionMode;
        },
        approvals,
        getRoles: (dir) => bridge.listSubagentRoles(dir),
      });
      const historyTraceExtension = createHistoryTraceExtension();
      const safeCompactionExtension = createSafeCompactionExtension({
        getSessionRuntime: () => {
          const slot = getSlot();
          if (!slot || slot.invalidated) return undefined;
          const { session } = slot.runtime;
          const model = session.model;
          if (!model) return undefined;
          return {
            model: {
              provider: model.provider,
              id: model.id,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens,
              reasoning: model.reasoning,
            },
            contextWindowFallback: this.store.defaultContextWindow,
            onProgress: (msg) => {
              if (this.isForeground(slot)) this.notify(msg, "info");
            },
            invokeSummaryLlm: async ({ systemPrompt, userPrompt, maxTokens, signal }) => {
              const context = this.options.loaded.piAi.normalizeContext({
                systemPrompt,
                messages: [
                  {
                    role: "user",
                    content: [{ type: "text", text: userPrompt }],
                    timestamp: Date.now(),
                  },
                ],
              });
              const stream = await session.agent.streamFunction(model, context, {
                cacheRetention: "none",
                maxRetries: 0,
                maxTokens,
                signal,
              });
              const response = await stream.result();
              const text = response.content
                .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
                .map((c) => c.text)
                .join("\n")
                .trim();
              return {
                text,
                stopReason: response.stopReason,
                errorMessage: response.errorMessage,
                usage: response.usage as SafeCompactionUsage | undefined,
              };
            },
          };
        },
      });
      const skillDisclosureExtension = createSkillDisclosureExtension({
        getSkills: () => getSlot()?.runtime.session.resourceLoader.getSkills().skills ?? [],
        stripFrontmatter: (content) => this.pi.stripFrontmatter(content),
      });
      const questionExtension = createDesktopQuestionExtension({ questions });
      const webToolsExtension = createDesktopWebToolsExtension({
        fetcher: (url, init) => net.fetch(url, init),
      });
      const planExtension = createDesktopPlanExtension({
        getMode: () => (Boolean(getSlot()?.expertEnabled) ? "regular" : (getSlot()?.mode ?? this.store.defaultPermissionMode)),
        getExecutionMode: () => getSlot()?.executionMode ?? this.defaultExecutionMode(),
        getSessionId: () => getSlot()?.id ?? "session",
        plans,
      });
      const expertPlanExtension = createExpertPlanExtension({
        isExpertModeEnabled: () => Boolean(getSlot()?.expertEnabled),
        isDeliveryTurn: () => Boolean(getSlot()?.expertDeliveryTurn),
      isReplyTurn: () => Boolean(getSlot()?.expertReplyTurn),
        getConfig: () => this.store.expertMode,
        getExecutionMode: () => getSlot()?.executionMode ?? this.defaultExecutionMode(),
        getSessionId: () => getSlot()?.id ?? "session",
        getWorkspaceCwd: () => getSlot()?.cwd ?? cwd,
        orchestrator: expert,
      });
      const memoryExtension = createDesktopMemoryExtension({
        store: this.memoryStore,
        getSessionId: () => getSlot()?.id ?? "",
        onNoteAdded: () => this.scheduleMemoryStartup(4_000),
      });
      const servicesPromise = pi
        .createAgentSessionServices({
          cwd,
          agentDir: this.options.loaded.agentDir,
          settingsManager: createEulerSettings(this.options.loaded, cwd, this.options.loaded.agentDir),
          ...(this.sharedModelRuntime ? { modelRuntime: this.sharedModelRuntime } : {}),
          resourceLoaderOptions: {
            eventBus: bus,
            packageCommandOutput: "capture",
            extensionFactories: [
              pi.createCodemodeExtension({ mode: "on" }),
              pi.createToolSearchExtension(),
              pi.createMcpExtension({ openUrl: (url) => {
                if (["https:", "http:"].includes(new URL(url).protocol)) {
                  void shell.openExternal(url).catch((error: unknown) => this.notify(messageOf(error), "error"));
                }
              } }),
              permissionsExtension,
              historyTraceExtension,
              imageContextExtension(id => this.store.imagePins(id)),
              codexSpeedExtension(provider => this.store.fastFor(provider), this.publicLimits),
              safeCompactionExtension,
              skillDisclosureExtension,
              questionExtension,
              webToolsExtension,
              planExtension,
              expertPlanExtension,
              memoryExtension,
            ],
          },
        })
        .then((services) => {
          if (!this.sharedModelRuntime) {
            this.sharedModelRuntime = services.modelRuntime;
          }
          return services;
        });
      // Suppress unhandled rejection if discarded before claimed
      void servicesPromise.catch(() => undefined);

      const bundle: StandbySlotBundle = {
        cwd,
        setSlotRef: (s) => {
          slotRef = s;
        },
        bus,
        approvals,
        questions,
        plans,
        expert,
        bridge,
        servicesPromise,
        createFactory: (preloaded) =>
          this.createSlotRuntimeFactory(getSlot, bus, approvals, questions, plans, expert, bridge, preloaded),
        disposed: false,
      };
      this.standbyBundle = bundle;
    }, 450);
  }

  private async openSlot(cwd: string, sessionFile?: string): Promise<SessionSlot> {
    let slotRef: SessionSlot | undefined;
    let setSlotRef = (slot: SessionSlot | undefined) => {
      slotRef = slot;
    };
    let bus: ReturnType<LoadedPi["pi"]["createEventBus"]>;
    let approvals: PermissionApprovals;
    let questions: UserQuestionQueue;
    let plans: PlanManager;
    let expert: ExpertOrchestrator;
    let bridge: SubagentBridge;
    let runtimeFactory: CreateAgentSessionRuntimeFactory;

    // Claim pre-warmed standby services bundle for this workspace if available (avoids 800ms+ jiti/skill reload)
    const candidate = this.standbyBundle;
    if (candidate && !candidate.disposed && samePath(candidate.cwd, cwd)) {
      this.standbyBundle = undefined;
      let preloaded: AgentSessionRuntime["services"] | undefined;
      try {
        preloaded = await candidate.servicesPromise;
      } catch {
        preloaded = undefined;
      }
      if (preloaded && !candidate.disposed) {
        setSlotRef = candidate.setSlotRef;
        bus = candidate.bus;
        approvals = candidate.approvals;
        questions = candidate.questions;
        plans = candidate.plans;
        expert = candidate.expert;
        bridge = candidate.bridge;
        runtimeFactory = candidate.createFactory(preloaded);
      } else {
        candidate.disposed = true;
        candidate.bridge.dispose();
        candidate.bus.clear();
        const fresh = this.createSlotComponents(() => slotRef);
        bus = fresh.bus;
        approvals = fresh.approvals;
        questions = fresh.questions;
        plans = fresh.plans;
        expert = fresh.expert;
        bridge = fresh.bridge;
        runtimeFactory = this.createSlotRuntimeFactory(() => slotRef, bus, approvals, questions, plans, expert, bridge);
      }
    } else {
      const fresh = this.createSlotComponents(() => slotRef);
      bus = fresh.bus;
      approvals = fresh.approvals;
      questions = fresh.questions;
      plans = fresh.plans;
      expert = fresh.expert;
      bridge = fresh.bridge;
      runtimeFactory = this.createSlotRuntimeFactory(() => slotRef, bus, approvals, questions, plans, expert, bridge);
    }

    const manager = sessionFile
      ? this.pi.SessionManager.open(sessionFile, undefined, cwd)
      : this.pi.SessionManager.create(cwd);
    const runtime = await this.pi.createAgentSessionRuntime(runtimeFactory, {
      cwd, agentDir: this.options.loaded.agentDir, sessionManager: manager,
      sessionStartEvent: { type: "session_start", reason: sessionFile ? "resume" : "startup" },
    });

    const initialMode = this.store.defaultPermissionMode;
    const slot: SessionSlot = {
      id: runtime.session.sessionId,
      cwd: runtime.cwd,
      runtime,
      invalidated: false,
      bus,
      bridge,
      approvals,
      questions,
      plans,
      expert,
      expertEnabled: false,
      expertDeliveryTurn: false,
      mode: initialMode,
      executionMode: this.defaultExecutionMode(),
      liveIds: new Map(),
      liveTools: new Map(),
      toolOwners: new Map(),
      pendingCheckpoints: [],
      assistant: undefined,
      streaming: false,
      hasUnreadDone: false,
      lastActiveAt: Date.now(),
      queuedMessages: { steering: [], followUp: [] },
    };
    setSlotRef(slot);
    this.slots.set(slot.id, slot);

    runtime.setBeforeSessionInvalidate(() => {
      slot.invalidated = true;
      slot.unsubscribe?.();
      slot.unsubscribe = undefined;
      slot.approvals.reset();
      slot.questions.reset();
      slot.plans.reset();
      slot.bridge.retireSession();
    });
    runtime.setRebindSession((session) => this.bindSlotSession(slot, session));

    try {
      await this.bindSlotSession(slot, runtime.session);
      return slot;
    } catch (error) {
      this.slots.delete(slot.id);
      slot.unsubscribe?.();
      slot.approvals.cancelPending();
      slot.questions.cancelPending();
      slot.plans.reset();
      slot.bridge.dispose();
      slot.bus.clear();
      await runtime.dispose().catch(() => undefined);
      throw error;
    }
  }

  private async bindSlotSession(slot: SessionSlot, session: AgentSession): Promise<void> {
    if (slot.id !== session.sessionId) {
      if (this.slots.get(slot.id) === slot) this.slots.delete(slot.id);
      slot.id = session.sessionId;
      this.slots.set(slot.id, slot);
    }
    slot.cwd = slot.runtime.cwd;
    slot.invalidated = false;
    slot.mode = this.store.defaultPermissionMode;
    slot.executionMode = this.defaultExecutionMode();
    slot.approvals.reset();
    slot.questions.reset();
    slot.plans.reset();
    slot.liveIds.clear();
    slot.stats = new Map();
    slot.requestStart = slot.firstDelta = slot.requestBytes = undefined;
    slot.compactionStart = slot.compactionMs = slot.retries = undefined;
    slot.liveTools.clear();
    slot.toolOwners.clear();
    for (const token of slot.pendingCheckpoints) token.cancelled = true;
    slot.pendingCheckpoints.length = 0;
    slot.assistant = undefined;
    slot.streaming = false;
    slot.queuedMessages = {
      steering: [...session.getSteeringMessages()],
      followUp: [...session.getFollowUpMessages()],
    };
    slot.bridge.selectSession(session.sessionId);
    const runs = slot.expert.loadSession(session.sessionId);
    slot.expertEnabled = this.store.sessionMode(slot.id) ?? (runs.length > 0 ||
      (!session.sessionFile || !existsSync(session.sessionFile)) && this.store.expertMode.defaultEnabled);
    if (slot.expertEnabled && slot.mode === "plan") slot.mode = slot.executionMode;
    if (session.sessionFile && existsSync(session.sessionFile)) this.store.setSessionMode(slot.id, slot.expertEnabled);
    this.subscribeSlot(slot, session);
    guardRequestSize(session.agent, bytes => {
      if (slot.invalidated || slot.runtime.session !== session) return;
      slot.requestStart = performance.now();
      slot.requestBytes = bytes;
      slot.firstDelta = undefined;
    });
    await session.bindExtensions({
      uiContext: this.options.createUi((text, level) => {
        const capture = this.commandOutput.getStore();
        if (capture) capture.lines.push(text);
        else this.notify(text, level);
      }),
      mode: "rpc",
      onError: ({ extensionPath, event, error }) => {
        const capture = this.commandOutput.getStore();
        if (capture && event === "command") capture.error = error;
        this.notify(extensionPath + " — " + error, "error");
      },
      shutdownHandler: () => setImmediate(() => this.options.quit()),
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (options) => this.change(async () => {
          const result = await this.replaceInSlot(slot, (runtime) => runtime.newSession(options));
          if (this.isForeground(slot)) await this.publishState();
          return result;
        }),
        fork: (entryId, options) => this.change(async () => {
          const inherited = slot.expertEnabled;
          const result = await this.replaceInSlot(slot, (runtime) => runtime.fork(entryId, options));
          slot.expertEnabled = inherited;
          this.store.setSessionMode(slot.id, inherited);
          if (this.isForeground(slot)) await this.publishState();
          return result;
        }),
        navigateTree: (entryId, options) => this.change(async () => {
          const result = await session.navigateTree(entryId, options);
          if (this.isForeground(slot)) await this.publishState();
          return result;
        }),
        switchSession: (file, options) => this.change(async () => {
          const target = await this.requireSession(file);
          const result = await this.replaceInSlot(slot, (runtime) => runtime.switchSession(target.path, { ...options, cwdOverride: target.cwd }));
          if (!result.cancelled && this.isForeground(slot)) this.store.selectWorkspace(slot.runtime.cwd);
          if (this.isForeground(slot)) await this.publishState();
          return result;
        }),
        reload: async () => { await this.reloadPiResources(); },
      },
    });
    const runtime = slot.runtime;
    for (const diagnostic of runtime.takeUnreportedDiagnostics()) this.notify(diagnostic.message, diagnostic.type);
    if (runtime.modelFallbackMessage) this.notify(runtime.modelFallbackMessage, "warning");
    if (this.hasFleet(slot)) {
      // Sync subagent timelines asynchronously so switching sessions never stalls on disk reads
      void slot.bridge.syncFromExtension().catch(() => undefined);
    }
  }

  private subscribeSlot(slot: SessionSlot, session: AgentSession): void {
    installImageReadCache(session);
    slot.unsubscribe?.();
    slot.unsubscribe = session.subscribe((event) => {
      if (slot.runtime.session === session && !slot.invalidated) this.onSessionEvent(slot, session, event);
    });
  }

  private focusSlot(slot: SessionSlot): void {
    this.activeSlot = slot;
    slot.hasUnreadDone = false;
    slot.lastActiveAt = Date.now();
    this.store.selectWorkspace(slot.cwd);
    // Warm up workspace file-stat cache and one standby runtime bundle in background
    void this.checkpoints.warm(slot.cwd, slot.id).catch(() => undefined);
    this.scheduleStandbyPrewarm(slot.cwd);
  }

  private findSlot(sessionId?: string, filePath?: string): SessionSlot | undefined {
    if (sessionId) {
      const direct = this.slots.get(sessionId);
      if (direct && !direct.invalidated) return direct;
    }
    if (filePath) {
      for (const slot of this.slots.values()) {
        if (!slot.invalidated && slot.runtime.session.sessionFile && samePath(slot.runtime.session.sessionFile, filePath)) {
          return slot;
        }
      }
    }
    return undefined;
  }

  private async disposeSlot(slot: SessionSlot, abortRunning = false): Promise<void> {
    if (slot.expert.hasActiveRunningRun()) {
      const stops = await Promise.all(slot.expert.getRuns().filter(r=>r.status === "running").map(r=>slot.expert.cancelRun(r.runId,this.closing)));
      const error = stops.find(r=>!r.ok);
      if (error) throw new Error(error.error);
    }
    if (this.slots.get(slot.id) === slot) this.slots.delete(slot.id);
    if (this.activeSlot === slot) this.activeSlot = undefined;
    slot.invalidated = true;
    try {
      if (abortRunning) {
        slot.runtime.session.clearQueue();
        const abort = slot.runtime.session.abort();
        slot.approvals.cancelPending();
        slot.questions.cancelPending();
        await abort.catch(() => undefined);
      } else {
        slot.approvals.cancelPending();
        slot.questions.cancelPending();
      }
      slot.plans.reset();
      await slot.runtime.session.settingsManager.flush().catch(() => undefined);
      await slot.runtime.dispose().catch(() => undefined);
    } finally {
      slot.unsubscribe?.();
      slot.unsubscribe = undefined;
      slot.bridge.dispose();
      slot.bus.clear();
    }
  }

  private async evictIdleSlots(): Promise<void> {
    const emptyIdle: SessionSlot[] = [];
    const warmIdle: SessionSlot[] = [];
    for (const slot of this.slots.values()) {
      if (slot === this.activeSlot) continue;
      if (this.isSlotBusy(slot)) continue;
      if (this.isSlotEmpty(slot)) {
        emptyIdle.push(slot);
      } else if (!slot.hasUnreadDone) {
        warmIdle.push(slot);
      }
    }
    for (const slot of emptyIdle) {
      await this.disposeSlot(slot, false);
    }
    if (warmIdle.length > maxWarmIdleSlots) {
      warmIdle.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
      const toEvict = warmIdle.slice(0, warmIdle.length - maxWarmIdleSlots);
      for (const slot of toEvict) {
        await this.disposeSlot(slot, false);
      }
    }
  }

  private async replaceInSlot<T>(slot: SessionSlot, operation: (runtime: AgentSessionRuntime) => Promise<T>): Promise<T> {
    if (slot.expert.hasActiveRunningRun()) throw new Error("当前任务执行中，请新开会话或先停止任务。");
    const runtime = slot.runtime;
    const previous = { cwd: runtime.cwd, file: runtime.session.sessionFile };
    try { return await operation(runtime); }
    catch (error) {
      if (slot.invalidated) {
        await this.disposeSlot(slot, false);
        const recovered = await this.openSlot(previous.cwd, previous.file && existsSync(previous.file) ? previous.file : undefined);
        if (!this.activeSlot) this.focusSlot(recovered);
      }
      throw error;
    }
  }

  private async initialize(): Promise<void> {
    if (this.activeSlot && !this.activeSlot.invalidated) return;
    const cwd = this.store.activeWorkspace;
    const recent = (await this.listSessionInfos()).find((item) => samePath(item.cwd, cwd));
    const slot = await this.openSlot(cwd, recent?.path);
    this.focusSlot(slot);
    this.scheduleMemoryStartup(6_000);
  }

  private scheduleMemoryStartup(delayMs = 5_000): void {
    if (this.closing) return;
    const cfg = this.memoryStore.getConfig();
    if (!cfg.enabled || !cfg.generateMemories) return;
    if (this.memoryStartupTimer) clearTimeout(this.memoryStartupTimer);
    this.memoryStartupTimer = setTimeout(() => {
      this.memoryStartupTimer = undefined;
      if (this.closing || !this.activeSlot || this.activeSlot.invalidated) return;
      void this.triggerMemoryPipeline(false).catch(() => undefined);
    }, delayMs);
  }

  private buildMemoryLlmInvoker(): MemoryLlmInvoker {
    return async ({ systemPrompt, userPrompt, reasoning, disableReasoning, maxTokens, signal }) => {
      const slot = this.activeSlot;
      if (!slot || slot.invalidated) {
        throw new Error("当前没有可用的活跃会话运行时来执行记忆整理。");
      }
      const { session, services } = slot.runtime;
      const cfg = this.memoryStore.getConfig();
      let model = session.model;
      if (cfg.modelSpec) {
        const slashIdx = cfg.modelSpec.indexOf("/");
        if (slashIdx > 0) {
          const provider = cfg.modelSpec.slice(0, slashIdx);
          const id = cfg.modelSpec.slice(slashIdx + 1);
          const configured = services.modelRuntime.getModel(provider, id);
          if (configured) model = configured;
        }
      }
      if (!model) {
        model = services.modelRuntime.getAvailableSnapshot()[0];
      }
      if (!model) {
        throw new Error("未找到可用的记忆整理模型，请在设置中配置模型或先在当前会话选择模型。");
      }

      const cleanSystem = sanitizeUnicodeText(systemPrompt);
      const cleanUser = sanitizeUnicodeText(userPrompt);
      const modelCap = model.maxTokens && model.maxTokens > 0 ? model.maxTokens : 16_384;
      const effectiveMaxTokens = maxTokens ? Math.min(modelCap, Math.max(2_048, maxTokens)) : Math.min(modelCap, 12_000);

      const invokeOnce = async (withReasoning: boolean) => {
        const context = this.options.loaded.piAi.normalizeContext({
          systemPrompt: cleanSystem,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: cleanUser }],
              timestamp: Date.now(),
            },
          ],
        });
        const stream = await session.agent.streamFunction(
          model,
          context,
          {
            cacheRetention: "none",
            ...(withReasoning && model.reasoning ? { reasoning } : {}),
            maxTokens: effectiveMaxTokens,
            signal,
          },
        );
        const result = await stream.result();
        if (result.stopReason === "error") {
          throw new Error(result.errorMessage || "记忆整理模型调用失败。");
        }
        const text = result.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n")
          .trim();
        return { text, stopReason: result.stopReason };
      };

      const wantReasoning = Boolean(model.reasoning && !disableReasoning);
      const first = await invokeOnce(wantReasoning);
      // Reasoning models (GPT-5/6, Gemini Thinking, Claude Thinking) can consume the entire
      // maxTokens budget in hidden thinking blocks and return empty text -> retry once without reasoning.
      if (!first.text && wantReasoning && !signal?.aborted) {
        const fallback = await invokeOnce(false);
        return fallback.text;
      }
      return first.text;
    };
  }

  private async triggerMemoryPipeline(manual: boolean) {
    const excludeThreadIds = new Set<string>();
    for (const slot of this.slots.values()) {
      if (slot.invalidated) continue;
      if (!manual || slot.expert.hasActiveRunningRun() || slot.streaming || slot.runtime.session.isStreaming || slot.runtime.session.isCompacting) {
        excludeThreadIds.add(slot.id);
      }
    }
    return this.memoryPipeline.run({
      listCandidates: async () => {
        const all = await this.scanAllSessionInfos();
        return all.map((info) => ({
          id: info.id,
          filePath: info.path,
          cwd: info.cwd || dirname(info.path),
          modifiedAt: info.modified.getTime(),
          messageCount: info.messageCount,
        }));
      },
      excludeThreadIds,
      invokeLlm: this.buildMemoryLlmInvoker(),
      manual,
    });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.clearStandbyBundle();
    if (this.memoryStartupTimer) {
      clearTimeout(this.memoryStartupTimer);
      this.memoryStartupTimer = undefined;
    }
    this.memoryPipeline.cancel();
    if (this.sessionsStatusTimer) {
      clearTimeout(this.sessionsStatusTimer);
      this.sessionsStatusTimer = undefined;
    }
    const allSlots = [...this.slots.values()];
    for (const slot of allSlots) {
      slot.approvals.cancelPending();
      slot.questions.cancelPending();
      void slot.runtime.session.abort().catch(() => undefined);
    }
    await this.lifecycle;
    await Promise.allSettled(allSlots.map((slot) => this.disposeSlot(slot, true)));
    await this.checkpoints.flush().catch(() => undefined);
  }

  private onSessionEvent(slot: SessionSlot, session: AgentSession, event: AgentSessionEvent): void {
    const costLookup = this.estimateReferenceCostFor(slot);
    switch (event.type) {
      case "agent_start":
        this.store.setSessionMode(slot.id, slot.expertEnabled);
        this.setSlotStreaming(slot, true);
        break;
      case "auto_retry_start":
        slot.retries = (slot.retries ?? 0) + 1;
        break;
      case "compaction_start":
        slot.compactionStart = performance.now();
        this.setSlotStreaming(slot, true);
        break;
      case "queue_update":
        slot.queuedMessages = {
          steering: [...event.steering],
          followUp: [...event.followUp],
        };
        if (this.isForeground(slot)) {
          this.push({ type: "queue_updated", queuedMessages: structuredClone(slot.queuedMessages) });
        }
        break;
      case "message_start":
        if (event.message.role === "assistant") {
          const id = randomUUID();
          slot.assistant = { ...assistantMessage(event.message, id, slot.liveTools, costLookup, this.liveThinking), isFinalReport: false, isStreaming: true };
          if (this.isForeground(slot)) {
            this.push({ type: "messages_replace", messages: this.messages(slot) });
          }
        }
        break;
      case "message_update": {
        const part = event.assistantMessageEvent;
        if (slot.requestStart !== undefined && slot.firstDelta === undefined &&
          (part.type === "text_delta" || part.type === "thinking_delta" || part.type === "toolcall_delta") && part.delta) {
          slot.firstDelta = Math.round(performance.now() - slot.requestStart);
        }
        const messageId = slot.assistant?.id;
        if (!messageId) break;
        if (part.type === "thinking_start") {
          const blockId = messageId + "-" + part.contentIndex;
          const now = Date.now();
          if (!this.liveThinking.has(blockId)) this.liveThinking.set(blockId, { startedAt: now });
          const blocks = slot.assistant?.blocks;
          if (blocks && !blocks.some((candidate) => candidate.kind === "thinking" && candidate.id === blockId)) {
            blocks.push({ kind: "thinking", id: blockId, text: "", startedAt: now, isStreaming: true });
          }
          break;
        }
        if (part.type === "thinking_end") {
          const blockId = messageId + "-" + part.contentIndex;
          const now = Date.now();
          const blocks = slot.assistant?.blocks;
          const block = blocks?.find((candidate) => candidate.kind === "thinking" && candidate.id === blockId);
          if (block && block.kind === "thinking") {
            block.isStreaming = false;
            block.endedAt = now;
            const prev = this.liveThinking.get(blockId);
            this.liveThinking.set(blockId, { startedAt: prev?.startedAt ?? block.startedAt, endedAt: now });
            if (this.isForeground(slot)) {
              this.push({ type: "chat_thinking_end", messageId, blockId, endedAt: now });
            }
          }
          break;
        }
        if (part.type === "text_start" || part.type === "toolcall_start") {
          this.finalizeOpenThinkingBlocks(slot);
          break;
        }
        if (part.type === "text_delta" || part.type === "thinking_delta") {
          const blockKind = part.type === "text_delta" ? "text" : "thinking";
          if (blockKind === "text") this.finalizeOpenThinkingBlocks(slot);
          const blockId = messageId + "-" + part.contentIndex;
          const blocks = slot.assistant?.blocks;
          let block = blocks?.find((candidate): candidate is Exclude<ChatContentBlock, ChatToolCallBlock> => candidate.kind !== "tool" && candidate.id === blockId);
          if (!block) {
            const now = Date.now();
            if (blockKind === "thinking" && !this.liveThinking.has(blockId)) {
              this.liveThinking.set(blockId, { startedAt: now });
            }
            block = blockKind === "text" ? { kind: "text", id: blockId, text: "" }
              : { kind: "thinking", id: blockId, text: "", startedAt: this.liveThinking.get(blockId)?.startedAt ?? now, isStreaming: true };
            blocks?.push(block);
          }
          block.text += part.delta;
          if (this.isForeground(slot)) {
            this.push({ type: "chat_delta", messageId, blockId, blockKind, delta: part.delta });
          }
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message.role !== "user" && message.role !== "assistant") break;
        if (message.role === "assistant") this.finalizeOpenThinkingBlocks(slot);
        const id = message.role === "assistant" ? slot.assistant?.id ?? randomUUID() : randomUUID();
        const chat = message.role === "user"
          ? userMessage(message, id)
          : assistantMessage(message, id, slot.liveTools, costLookup, this.liveThinking, undefined, this.memoryStore.memoryRoot);
        if (message.role === "assistant") {
          if (slot.requestBytes !== undefined) {
            chat.requestStats = {bytes:slot.requestBytes, ttftMs:slot.firstDelta, compactionMs:slot.compactionMs, retries:slot.retries ?? 0};
            slot.stats?.set(id,chat.requestStats);
            if (slot.stats && slot.stats.size > 1024) slot.stats.delete(slot.stats.keys().next().value!);
          }
          slot.requestBytes = slot.firstDelta = slot.compactionMs = slot.requestStart = slot.retries = undefined;
          slot.assistant = chat;
          if (chat.memoryCitation) {
            void this.memoryStore
              .recordCitationUsage(
                chat.memoryCitation.rolloutIds,
                chat.memoryCitation.entries.map((e) => e.path),
              )
              .catch(() => undefined);
          }
        }
        // Pi emits message_end before appending the entry, so resolve the entry ID after the synchronous append.
        queueMicrotask(() => {
          if (slot.runtime.session !== session || slot.invalidated) return;
          const entry = session.sessionManager.getLeafEntry();
          if (entry?.type === "message" && entry.message.role === message.role && entry.message.timestamp === message.timestamp) {
            slot.liveIds.set(entry.id, id);
            chat.entryId = entry.id;
            if (message.role === "assistant" && chat.blocks) {
              let recorded = false;
              chat.blocks.forEach((blk, idx) => {
                if (blk.kind === "thinking" && blk.endedAt) {
                  this.liveThinking.set(`${entry.id}-${idx}`, { startedAt: blk.startedAt, endedAt: blk.endedAt });
                  recorded = true;
                }
              });
              if (recorded) this.saveThinkingTimings();
            }
            if (message.role === "user" && slot.pendingCheckpoints.length > 0) {
              const token = slot.pendingCheckpoints.shift();
              if (token && !token.cancelled) {
                if (token.resolved) {
                  this.checkpoints.bindEntry(session.sessionId, entry.id, token.resolved);
                } else {
                  this.checkpoints.bindEntryAsync(
                    session.sessionId,
                    entry.id,
                    token.promise,
                    () => token.cancelled,
                  );
                }
              }
            }
          }
          if (this.isForeground(slot)) {
            this.push({ type: "chat_message_end", message: chat });
          }
        });
        break;
      }
      case "tool_execution_start": {
        this.finalizeOpenThinkingBlocks(slot);
        const messageId = slot.assistant?.id;
        if (!messageId || event.parentToolCallId) break;
        const { toolCallId: callId, toolName, args } = event;
        slot.toolOwners.set(callId, messageId);
        slot.liveTools.set(callId, { kind: "tool", callId, toolName, args, output: "", isError: false, status: "running", startedAt: Date.now() });
        if (this.isForeground(slot)) {
          this.push({ type: "chat_tool_start", messageId, callId, toolName, args });
        }
        break;
      }
      case "tool_execution_update": {
        const { toolCallId: callId } = event;
        const messageId = slot.toolOwners.get(callId);
        const tool = slot.liveTools.get(callId);
        if (!messageId || !tool) break;
        tool.output = outputText(event.partialResult);
        if (this.isForeground(slot)) {
          this.push({ type: "chat_tool_update", messageId, callId, output: tool.output });
        }
        break;
      }
      case "tool_execution_end": {
        const { toolCallId: callId, toolName, isError } = event;
        const messageId = slot.toolOwners.get(callId);
        const tool = slot.liveTools.get(callId);
        if (!messageId || !tool) break;
        const output = outputText(event.result);
        const ids = subagentIds(toolName, event.result);
        const images = outputImages(event.result, tool.args);
        Object.assign(tool, { output, isError, status: isError ? "error" : "done", endedAt: Date.now(), subagentIds: ids, ...(images ? { images } : {}) });
        if (this.isForeground(slot)) {
          this.push({ type: "chat_tool_end", messageId, callId, toolName, output, isError, subagentIds: ids, ...(images ? { images } : {}) });
        }
        break;
      }
      case "turn_end":
        if (this.isForeground(slot)) this.pushContext(slot);
        break;
      case "agent_settled":
        slot.expertDeliveryTurn = false;
        slot.expertReplyTurn = false;
        slot.assistant = undefined;
        slot.queuedMessages = {
          steering: [...session.getSteeringMessages()],
          followUp: [...session.getFollowUpMessages()],
        };
        this.setSlotStreaming(slot, session.isCompacting);
        if (this.isForeground(slot)) {
          this.push({ type: "queue_updated", queuedMessages: structuredClone(slot.queuedMessages) });
          this.push({ type: "messages_replace", messages: this.messages(slot) });
          this.pushContext(slot);
          void this.listSessions().then((sessions) => {
            if (this.isForeground(slot)) {
              this.push({ type: "session_state", state: { sessions, activeSessionFile: session.sessionFile ?? null } });
            }
          }).catch((error: unknown) => this.notify(messageOf(error), "error"));
        } else {
          slot.hasUnreadDone = true;
          this.scheduleSessionsStatusPush();
        }
        break;
      case "compaction_end":
        if (slot.compactionStart !== undefined) {
          slot.compactionMs = Math.round(performance.now()-slot.compactionStart);
          slot.compactionStart = undefined;
        }
        this.setSlotStreaming(slot, session.isStreaming);
        if (this.isForeground(slot)) {
          this.push({ type: "messages_replace", messages: this.messages(slot) });
          this.pushContext(slot);
        }
        break;
      case "thinking_level_changed":
        if (this.isForeground(slot)) {
          this.push({ type: "session_state", state: { thinkingLevel: event.level } });
        }
        break;
    }
  }

  private setSlotStreaming(slot: SessionSlot, isStreaming: boolean): void {
    if (slot.streaming === isStreaming) return;
    slot.streaming = isStreaming;
    if (this.isForeground(slot)) {
      this.push({ type: "streaming_changed", isStreaming });
    }
    this.scheduleSessionsStatusPush();
  }

  private messages(slot = this.currentSlot): ChatMessage[] {
    const { session } = slot.runtime;
    const messages = projectChat(
      session.sessionManager.getBranch(),
      slot.liveIds,
      slot.liveTools,
      this.estimateReferenceCostFor(slot),
      this.liveThinking,
      session.sessionFile,
      this.memoryStore.memoryRoot,
    );
    const pins = this.store.imagePins(slot.id);
    for (const msg of messages) {
      if (msg.role === "assistant") msg.requestStats = slot.stats?.get(msg.id);
      if (msg.role !== "user" || !msg.entryId || !msg.attachments?.length) continue;
      let ordinal = 0;
      for (const attachment of msg.attachments) {
        if (!attachment.isImage) continue;
        const ref = msg.entryId + ":" + ++ordinal;
        attachment.reference = {sessionId:slot.id, ref, pinned:pins.includes(ref)};
      }
    }
    projectLocalDelivery(messages, slot.id, slot.expert.deliveryReports());
    if (slot.assistant?.isStreaming) messages.push(structuredClone(slot.assistant));
    return messages;
  }

  computeContextWindow(slot = this.currentSlot): ContextWindowSnapshot {
    const { session } = slot.runtime;
    let usage: ReturnType<AgentSession["getContextUsage"]> | undefined;
    try {
      usage = session.getContextUsage();
    } catch {
      usage = undefined;
    }
    const fallback = this.store.defaultContextWindow;
    const knownWindow = usage?.contextWindow ?? session.model?.contextWindow;
    const contextWindow = knownWindow && Number.isFinite(knownWindow) && knownWindow > 0 ? knownWindow : fallback;
    const effectiveLimit = fallback === defaultContextWindow ? Math.min(contextWindow, fallback) : contextWindow;
    const usedTokens = usage?.tokens ?? null;
    const instructionsAndToolsTokens = Math.ceil(((session.systemPrompt?.length ?? 0) + JSON.stringify(session.agent?.state?.tools ?? []).length) / 4);
    let statsTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let totalCostUsd = 0;
    try {
      const stats = session.getSessionStats();
      statsTokens = {
        input: Number(stats.tokens?.input) || 0,
        output: Number(stats.tokens?.output) || 0,
        cacheRead: Number(stats.tokens?.cacheRead) || 0,
        cacheWrite: Number(stats.tokens?.cacheWrite) || 0,
        total: Number(stats.tokens?.total) || 0,
      };
      totalCostUsd = Number(stats.cost) || 0;
    } catch {
      // Upstream AgentSession.getSessionStats() crashes if any assistant entry lacks a `usage` object
      // (e.g., interrupted/imported/custom JSONL records). Compute totals defensively across all entries.
      const addSafe = (u: unknown) => {
        if (!u || typeof u !== "object") return;
        const rec = u as Record<string, unknown>;
        const inp = Number(rec.input) || 0;
        const out = Number(rec.output) || 0;
        const cr = Number(rec.cacheRead) || 0;
        const cw = Number(rec.cacheWrite) || 0;
        const costObj = rec.cost as Record<string, unknown> | undefined;
        statsTokens.input += inp;
        statsTokens.output += out;
        statsTokens.cacheRead += cr;
        statsTokens.cacheWrite += cw;
        statsTokens.total += inp + out + cr + cw;
        totalCostUsd += Number(costObj?.total) || 0;
      };
      for (const entry of session.sessionManager.getEntries()) {
        const anyEntry = entry as unknown as Record<string, unknown>;
        if (entry.type === "branch_summary" || entry.type === "compaction" || anyEntry.type === "usage") {
          addSafe(anyEntry.usage);
        } else if (entry.type === "message") {
          const msg = entry.message as unknown as Record<string, unknown>;
          if (msg && (msg.role === "assistant" || msg.role === "toolResult")) {
            addSafe(msg.usage);
          }
        }
      }
    }
    let isEstimatedCost = false;
    const costLookup = this.estimateReferenceCostFor(slot);
    if (totalCostUsd === 0 && statsTokens.total > 0) {
      let estSum = 0;
      for (const entry of session.sessionManager.getBranch()) {
        if (entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
          const u = entry.message.usage;
          const res = costLookup(entry.message.model, {
            input: Number(u.input) || 0,
            output: Number(u.output) || 0,
            cacheRead: Number(u.cacheRead) || 0,
            cacheWrite: Number(u.cacheWrite) || 0,
            totalTokens: Number(u.totalTokens) || 0,
            reportedCost: Number(u.cost?.total) || 0,
          });
          estSum += res.costUsd;
          if (res.isEstimatedCost) isEstimatedCost = true;
        }
      }
      totalCostUsd = estSum;
    }
    return {
      usedTokens, contextWindow, effectiveLimit,
      percent: usedTokens === null ? null : Math.min(100, Math.round((usedTokens / effectiveLimit) * 1000) / 10),
      instructionsAndToolsTokens,
      conversationTokens: usedTokens === null ? 0 : Math.max(0, usedTokens - instructionsAndToolsTokens),
      freeTokens: usedTokens === null ? effectiveLimit : Math.max(0, effectiveLimit - usedTokens),
      sessionUsage: { inputTokens: statsTokens.input, outputTokens: statsTokens.output, cacheReadTokens: statsTokens.cacheRead,
        cacheWriteTokens: statsTokens.cacheWrite, totalTokens: statsTokens.total, costUsd: totalCostUsd, isEstimatedCost },
      subagentUsage: slot.bridge.usage(),
    };
  }

  private pushContext(slot = this.activeSlot): void {
    if (slot && this.isForeground(slot)) {
      this.push({ type: "context_updated", contextWindow: this.computeContextWindow(slot) });
    }
  }

  private async getSessionInfoCached(filePath: string): Promise<SessionInfo | null> {
    const absPath = resolve(filePath);
    const key = absPath.toLowerCase();
    const st = await stat(absPath).catch(() => undefined);
    if (!st || !st.isFile()) {
      this.sessionInfoCache.delete(key);
      return null;
    }
    const cached = this.sessionInfoCache.get(key);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.info;
    }
    const info = await readSessionInfoFast(absPath, st);
    if (!info) {
      this.sessionInfoCache.delete(key);
      return null;
    }
    this.sessionInfoCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, info });
    return info;
  }

  private async scanAllSessionInfos(): Promise<SessionInfo[]> {
    const sessionsRoot = join(this.options.loaded.agentDir, "sessions");
    if (!existsSync(sessionsRoot)) {
      this.sessionInfoCache.clear();
      return [];
    }
    const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
    const candidateFiles: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subDir = join(sessionsRoot, entry.name);
        const files = await readdir(subDir).catch(() => []);
        for (const f of files) {
          if (f.endsWith(".jsonl")) candidateFiles.push(join(subDir, f));
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        candidateFiles.push(join(sessionsRoot, entry.name));
      }
    }

    const seenKeys = new Set(candidateFiles.map((p) => resolve(p).toLowerCase()));
    for (const key of this.sessionInfoCache.keys()) {
      if (!seenKeys.has(key)) this.sessionInfoCache.delete(key);
    }

    const results: SessionInfo[] = [];
    const concurrency = 16;
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidateFiles.length) {
        const filePath = candidateFiles[cursor++];
        const info = await this.getSessionInfoCached(filePath);
        if (info) results.push(info);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, candidateFiles.length) }, () => worker()));
    results.sort((a, b) => b.modified.getTime() - a.modified.getTime());
    return results;
  }

  private async getGitStatusCached(cwd: string): Promise<Awaited<ReturnType<typeof getGitStatus>>> {
    const key = resolve(cwd).toLowerCase();
    const cached = this.gitStatusCache.get(key);
    if (cached && Date.now() - cached.at < gitStatusCacheTtlMs) {
      return cached.status;
    }
    const status = await getGitStatus(cwd);
    this.gitStatusCache.set(key, { at: Date.now(), status });
    return status;
  }

  private async listSessionInfos(workspaces = this.store.workspaces): Promise<SessionInfo[]> {
    const sessions = await this.scanAllSessionInfos();
    const known = new Map(workspaces.map(({ path }) => [resolve(path).toLowerCase(), path]));
    const defaultDirectories = new Map(workspaces.map(({ path }) => [
      join(this.options.loaded.agentDir, "sessions", "--" + path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--").toLowerCase(),
      path,
    ]));
    return sessions.flatMap((info) => {
      const cwd = info.cwd ? known.get(resolve(info.cwd).toLowerCase()) : defaultDirectories.get(dirname(info.path).toLowerCase());
      return cwd ? [{ ...info, cwd }] : [];
    });
  }

  private async listSessions(): Promise<SessionSummary[]> {
    const infos = await this.listSessionInfos();
    const orderCache = new Map<string, Map<string, number>>();
    const getOrderIndex = (cwd: string, sessionId: string): number | undefined => {
      const key = resolve(cwd).toLowerCase();
      let map = orderCache.get(key);
      if (!map) {
        map = new Map(this.store.getSessionOrder(cwd).map((id, idx) => [id, idx]));
        orderCache.set(key, map);
      }
      return map.get(sessionId);
    };

    const byId = new Map<string, SessionSummary>();
    for (const info of infos) {
      const slot = this.slots.get(info.id);
      const isRunning = slot
        ? slot.expert.hasActiveRunningRun() || slot.streaming || slot.runtime.session.isStreaming || slot.runtime.session.isCompacting
        : false;
      const runningSubagents = slot ? slot.bridge.runningCount() : 0;
      const pendingApprovals = slot ? slot.approvals.requests().length : 0;
      const pendingQuestions = slot ? slot.questions.requests().length : 0;
      const hasPendingPlan = slot ? Boolean(slot.plans.getPending()) : false;
      const hasUnreadDone = slot ? slot.hasUnreadDone : false;
      const liveName = slot?.runtime.session.sessionManager.getSessionName()?.trim();
      byId.set(info.id, {
        id: info.id,
        filePath: info.path,
        cwd: info.cwd,
        name: liveName || info.name?.trim() || info.firstMessage.replace(/\s+/g, " ").trim().slice(0, 80) || "新会话",
        firstMessage: info.firstMessage,
        messageCount: info.messageCount,
        createdAt: info.created.getTime(),
        modifiedAt: info.modified.getTime(),
        pinned: this.store.isSessionPinned(info.id),
        orderIndex: getOrderIndex(info.cwd, info.id),
        isRunning,
        runningSubagents,
        hasUnreadDone,
        pendingApprovals,
        pendingQuestions,
        hasPendingPlan,
      });
    }

    // Ensure any busy or unread in-memory slot is visible in the sidebar even before disk flush
    for (const slot of this.slots.values()) {
      if (slot.invalidated || byId.has(slot.id)) continue;
      const busy = this.isSlotBusy(slot);
      if (!busy && !slot.hasUnreadDone) continue;
      const session = slot.runtime.session;
      const filePath = session.sessionFile;
      if (!filePath) continue;
      const firstUser = session.sessionManager.getBranch().find(
        (entry) => entry.type === "message" && entry.message.role === "user",
      );
      const firstText = firstUser && firstUser.type === "message" && "content" in firstUser.message
        ? outputText(firstUser.message.content).replace(/\s+/g, " ").trim()
        : "";
      const liveName = session.sessionManager.getSessionName()?.trim();
      byId.set(slot.id, {
        id: slot.id,
        filePath,
        cwd: slot.cwd,
        name: liveName || firstText.slice(0, 80) || "运行中会话",
        firstMessage: firstText,
        messageCount: session.sessionManager.getBranch().filter((e) => e.type === "message").length,
        createdAt: slot.lastActiveAt,
        modifiedAt: Date.now(),
        pinned: this.store.isSessionPinned(slot.id),
        orderIndex: getOrderIndex(slot.cwd, slot.id),
        isRunning: slot.expert.hasActiveRunningRun() || slot.streaming || session.isStreaming || session.isCompacting,
        runningSubagents: slot.bridge.runningCount(),
        hasUnreadDone: slot.hasUnreadDone,
        pendingApprovals: slot.approvals.requests().length,
        pendingQuestions: slot.questions.requests().length,
        hasPendingPlan: Boolean(slot.plans.getPending()),
      });
    }

    return [...byId.values()].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const ao = a.orderIndex;
      const bo = b.orderIndex;
      if (ao !== undefined && bo !== undefined && ao !== bo) return ao - bo;
      if (ao === undefined && bo !== undefined) return -1;
      if (ao !== undefined && bo === undefined) return 1;
      return b.modifiedAt - a.modifiedAt;
    });
  }

  private async requireSession(file: string): Promise<SessionInfo> {
    if (!isAbsolute(file)) throw new Error("An absolute session file path is required.");
    const root = join(this.options.loaded.agentDir, "sessions");
    const resolvedFile = resolve(file);
    if (!isPathWithin(physicalPath(root), physicalPath(resolvedFile))) {
      throw new Error("The session is unavailable in the saved workspaces.");
    }
    const rawInfo = await this.getSessionInfoCached(resolvedFile);
    if (!rawInfo) throw new Error("The session is unavailable in the saved workspaces.");
    const workspaces = this.store.workspaces;
    const known = new Map(workspaces.map(({ path }) => [resolve(path).toLowerCase(), path]));
    const defaultDirectories = new Map(workspaces.map(({ path }) => [
      join(this.options.loaded.agentDir, "sessions", "--" + path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--").toLowerCase(),
      path,
    ]));
    const cwd = rawInfo.cwd
      ? known.get(resolve(rawInfo.cwd).toLowerCase())
      : defaultDirectories.get(dirname(rawInfo.path).toLowerCase());
    if (!cwd) throw new Error("The session is unavailable in the saved workspaces.");
    return { ...rawInfo, cwd };
  }

  private activeModel(): AppBootstrapState["activeModel"] {
    const model = this.current.session.model;
    return model ? { provider: model.provider, id: model.id } : null;
  }

  private models(): ModelItem[] {
    const { session, services } = this.current;
    const modelRuntime = services.modelRuntime;
    const available = new Set(modelRuntime.getAvailableSnapshot().map((item) => item.provider + "/" + item.id));
    return modelRuntime.getModels().map((model) => {
      const active = model.id === session.model?.id && model.provider === session.model.provider;
      const supported: ThinkingLevel[] = active
        ? session.getAvailableThinkingLevels()
        : model.reasoning
          ? thinkingLevels.filter((level) => {
              const mapped = model.thinkingLevelMap?.[level];
              if (mapped === null) return false;
              if (level === "xhigh" || level === "max") return mapped !== undefined;
              return true;
            })
          : ["off"];
      const subscribed = isOfficialSubscription(model) && modelRuntime.isUsingSubscription(model.provider);
      return { provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow,
        ...(subscribed ? {codexSubscription: true, codexFast: hasFast(model) ? this.store.fastFor(model.provider) : undefined} : {}),
        maxTokens: model.maxTokens, reasoning: model.reasoning, supportsImages: Array.isArray(model.input) ? model.input.includes("image") : false,
        available: available.has(model.provider + "/" + model.id), thinkingLevels: supported,
        cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    });
  }

  private commands(session: AgentSession): SlashCommandItem[] {
    const commands = new Map<string, SlashCommandItem>();
    for (const item of builtins) commands.set(item.name, { ...item, source: "builtin" });
    for (const item of session.extensionRunner.getRegisteredCommands()) {
      if (!commands.has(item.invocationName)) commands.set(item.invocationName, { name: item.invocationName, description: item.description ?? "", source: "extension" });
    }
    for (const template of session.promptTemplates) {
      if (!commands.has(template.name)) commands.set(template.name, { name: template.name, description: template.description, source: "prompt" });
    }
    for (const skill of session.resourceLoader.getSkills().skills) {
      commands.set("skill:" + skill.name, { name: "skill:" + skill.name, description: skill.description, source: "skill" });
    }
    return [...commands.values()];
  }

  private async snapshot(): Promise<AppBootstrapState> {
    const slot = this.currentSlot;
    const { session, cwd } = slot.runtime;
    const [sessions, git] = await Promise.all([this.listSessions(), this.getGitStatusCached(cwd)]);
    return {
      activeWorkspace: cwd, workspaces: this.store.workspaces.map((entry) => samePath(entry.path, cwd) ? { ...entry, gitBranch: git.branch || undefined } : entry),
      sessions, activeSessionId: session.sessionId, activeSessionFile: session.sessionFile ?? null, messages: this.messages(slot),
      models: this.models(), activeModel: this.activeModel(), thinkingLevel: session.thinkingLevel,
      permissionMode: slot.mode, planReturnMode: slot.executionMode,
      defaultStreamingBehavior: this.store.defaultStreamingBehavior, theme: this.store.theme,
      isStreaming: slot.streaming || session.isStreaming || session.isCompacting,
      queuedMessages: {
        steering: [...session.getSteeringMessages()],
        followUp: [...session.getFollowUpMessages()],
      },
      contextWindow: this.computeContextWindow(slot),
      skills: session.resourceLoader.getSkills().skills.map((skill) => ({
        name: skill.name, description: skill.description, filePath: skill.filePath, source: skill.sourceInfo.scope,
      })),
      commands: this.commands(session), subagents: slot.bridge.snapshot(),
      pendingApprovals: slot.approvals.requests(),
      pendingQuestions: slot.questions.requests(),
      pendingPlan: slot.plans.getPending(),
      expertMode: this.store.expertMode,
      expertEnabled: slot.expertEnabled,
      expertRuns: slot.expert.getRuns(),
      piVersion: this.options.loaded.version,
      onboardingCompleted: this.store.onboardingCompleted,
    };
  }

  private async publishState(): Promise<AppBootstrapState> {
    const state = await this.snapshot();
    this.push({ type: "session_state", state });
    this.push({ type: "messages_replace", messages: state.messages });
    this.push({ type: "queue_updated", queuedMessages: state.queuedMessages });
    this.push({ type: "expert_runs_replace", sessionId: state.activeSessionId, runs: state.expertRuns });
    this.push({ type: "subagent_event", event: { type: "snapshot", agents: state.subagents } });
    return state;
  }

  bootstrap(): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      return this.snapshot();
    });
  }

  private async moveWorkspace(input: string, resume: boolean): Promise<void> {
    if (!isAbsolute(input) || !(await stat(input).catch(() => undefined))?.isDirectory()) throw new Error("Select an available workspace directory.");
    const cwd = resolve(input);
    const active = this.currentSlot;

    if (!resume) {
      // Creating a new session: reuse if active is already a brand-new empty idle session in the same workspace
      if (samePath(active.cwd, cwd) && this.isSlotEmpty(active)) {
        this.focusSlot(active);
        return;
      }
      // Open a brand-new slot WITHOUT aborting or disposing the previous running/warm session!
      const fresh = await this.openSlot(cwd);
      this.focusSlot(fresh);
      void this.evictIdleSlots().catch(() => undefined);
      return;
    }

    if (samePath(active.cwd, cwd)) {
      this.store.selectWorkspace(cwd);
      return;
    }

    // Prefer a running/warm slot in the target workspace if one already exists
    const inTarget = [...this.slots.values()]
      .filter((slot) => !slot.invalidated && samePath(slot.cwd, cwd))
      .sort((a, b) => {
        const ab = this.isSlotBusy(a) ? 1 : 0;
        const bb = this.isSlotBusy(b) ? 1 : 0;
        if (ab !== bb) return bb - ab;
        return b.lastActiveAt - a.lastActiveAt;
      });
    if (inTarget[0]) {
      this.focusSlot(inTarget[0]);
      void this.evictIdleSlots().catch(() => undefined);
      return;
    }

    const candidate = { path: cwd, name: basename(cwd), lastOpenedAt: 0 };
    const recent = (await this.listSessionInfos([...this.store.workspaces, candidate])).find((item) => samePath(item.cwd, cwd));
    const slot = await this.openSlot(cwd, recent?.path);
    this.focusSlot(slot);
    void this.evictIdleSlots().catch(() => undefined);
  }

  async addWorkspace(): ReturnType<EulerApi["addWorkspace"]> {
    const path = await this.options.pickWorkspace();
    if (!path) return null;
    const state = await this.selectWorkspace(path);
    return { workspaces: state.workspaces, activeWorkspace: state.activeWorkspace };
  }

  selectWorkspace(path: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      await this.moveWorkspace(path, true);
      return this.snapshot();
    });
  }

  removeWorkspace(path: string) {
    return this.change(async () => {
      await this.initialize();
      if (samePath(path, this.workspace)) {
        const next = this.store.workspaces.find((item) => !samePath(item.path, path) && existsSync(item.path));
        if (!next) throw new Error("Add another workspace before removing the active workspace.");
        await this.moveWorkspace(next.path, true);
      }
      const remaining = this.store.removeWorkspace(path);
      await this.publishState();
      return remaining;
    });
  }

  async newSession(path?: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      await this.moveWorkspace(path ?? this.workspace, false);
      this.scheduleMemoryStartup(5_000);
      return this.snapshot();
    });
  }

  switchSession(file: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      if (
        this.activeSlot &&
        !this.activeSlot.invalidated &&
        this.activeSlot.runtime.session.sessionFile &&
        samePath(this.activeSlot.runtime.session.sessionFile, file)
      ) {
        return this.snapshot();
      }
      const target = await this.requireSession(file);
      const existing = this.findSlot(target.id, target.path);
      if (existing) {
        this.focusSlot(existing);
        void this.evictIdleSlots().catch(() => undefined);
        return this.snapshot();
      }
      // Keep the previously active session alive in the background pool!
      const slot = await this.openSlot(target.cwd, target.path);
      this.focusSlot(slot);
      void this.evictIdleSlots().catch(() => undefined);
      return this.snapshot();
    });
  }

  renameSession(file: string, input: string) {
    return this.change(async () => {
      const target = await this.requireSession(file);
      const name = input.trim();
      if (!name) throw new Error("请输入会话名称。");
      const liveSlot = this.findSlot(target.id, target.path);
      if (liveSlot) liveSlot.runtime.session.setSessionName(name);
      else this.pi.SessionManager.open(target.path, undefined, target.cwd).appendSessionInfo(name);
      const sessions = await this.listSessions();
      this.push({ type: "sessions_status", sessions });
      return sessions;
    });
  }

  deleteSession(file: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      const target = await this.requireSession(file);
      const liveSlot = this.findSlot(target.id, target.path);
      const wasActive = liveSlot !== undefined && liveSlot === this.activeSlot;
      if (liveSlot) {
        await this.disposeSlot(liveSlot, true);
      }
      await rm(target.path, { force: true });
      this.checkpoints.forgetSession(target.id);
      this.store.removeSessionMetadata(target.id);
      if (wasActive || !this.activeSlot || this.activeSlot.invalidated) {
        const remainingInWs = (await this.listSessionInfos()).find((item) => samePath(item.cwd, target.cwd));
        const existingOther = remainingInWs ? this.findSlot(remainingInWs.id, remainingInWs.path) : undefined;
        const nextSlot = existingOther ?? await this.openSlot(target.cwd, remainingInWs?.path);
        this.focusSlot(nextSlot);
      }
      return this.publishState();
    });
  }

  togglePinSession(sessionId: string): Promise<SessionSummary[]> {
    return this.change(async () => {
      this.store.togglePinSession(sessionId);
      const sessions = await this.listSessions();
      this.push({ type: "sessions_status", sessions });
      return sessions;
    });
  }

  reorderSessions(workspacePath: string, orderedSessionIds: string[]): Promise<SessionSummary[]> {
    return this.change(async () => {
      this.store.setSessionOrder(workspacePath, orderedSessionIds);
      const sessions = await this.listSessions();
      this.push({ type: "sessions_status", sessions });
      return sessions;
    });
  }

  forkSessionFile(file: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      const target = await this.requireSession(file);
      const sourceMgr = this.pi.SessionManager.open(target.path, undefined, target.cwd);
      const leafId = sourceMgr.getLeafId();
      const baseName = target.name?.trim() || target.firstMessage.replace(/\s+/g, " ").trim().slice(0, 60) || "新会话";
      const forkName = baseName.endsWith("(分支)") ? baseName : `${baseName} (分支)`;
      let nextSlot: SessionSlot;
      if (leafId) {
        const branchedFile = sourceMgr.createBranchedSession(leafId);
        if (!branchedFile) throw new Error("创建分支会话失败。");
        this.pi.SessionManager.open(branchedFile, undefined, target.cwd).appendSessionInfo(forkName);
        nextSlot = await this.openSlot(target.cwd, branchedFile);
      } else {
        nextSlot = await this.openSlot(target.cwd);
        nextSlot.runtime.session.setSessionName(forkName);
      }
      nextSlot.expertEnabled = this.store.sessionMode(target.id) ?? nextSlot.expert.hasHistory(target.id);
      this.store.setSessionMode(nextSlot.id, nextSlot.expertEnabled);
      this.focusSlot(nextSlot);
      await this.evictIdleSlots();
      return this.publishState();
    });
  }

  moveSessionToWorkspace(
    file: string,
    targetWorkspacePath: string,
    insertBeforeSessionId?: string,
  ): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.initialize();
      if (!isAbsolute(targetWorkspacePath) || !(await stat(targetWorkspacePath).catch(() => undefined))?.isDirectory()) {
        throw new Error("目标项目目录不存在或不可访问。");
      }
      const targetCwd = resolve(targetWorkspacePath);
      const target = await this.requireSession(file);
      if (samePath(target.cwd, targetCwd)) {
        if (insertBeforeSessionId) {
          this.store.moveSessionOrder(target.id, target.cwd, targetCwd, insertBeforeSessionId);
        }
        return this.publishState();
      }
      const liveSlot = this.findSlot(target.id, target.path);
      if (liveSlot && this.isSlotBusy(liveSlot)) {
        throw new Error("该会话正在运行中，请先等待完成或停止后再移动到其他项目。");
      }
      const wasActive = liveSlot !== undefined && liveSlot === this.activeSlot;
      if (liveSlot) {
        await this.disposeSlot(liveSlot, false);
      }

      const rawText = await readFile(target.path, "utf8");
      const newlineIdx = rawText.indexOf("\n");
      const firstLine = newlineIdx >= 0 ? rawText.slice(0, newlineIdx) : rawText;
      const remainder = newlineIdx >= 0 ? rawText.slice(newlineIdx) : "";
      let header: Record<string, unknown>;
      try {
        header = JSON.parse(firstLine.replace(/^\ufeff/, "")) as Record<string, unknown>;
      } catch {
        throw new Error("无法解析会话文件头，移动取消。");
      }
      if (!header || header.type !== "session") {
        throw new Error("无效的会话文件格式，无法移动。");
      }
      header.cwd = targetCwd;
      const updatedContent = JSON.stringify(header) + remainder;

      const targetDir = join(
        this.options.loaded.agentDir,
        "sessions",
        "--" + targetCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--",
      );
      await mkdir(targetDir, { recursive: true });
      let destPath = join(targetDir, basename(target.path));
      if (existsSync(destPath) && !samePath(destPath, target.path)) {
        const ext = extname(destPath) || ".jsonl";
        const stem = basename(destPath, ext);
        destPath = join(targetDir, `${stem}-${randomUUID().slice(0, 8)}${ext}`);
      }
      const tempDest = `${destPath}.${randomUUID()}.tmp`;
      await writeFile(tempDest, updatedContent, { encoding: "utf8", mode: 0o600 });
      await rename(tempDest, destPath);
      if (!samePath(destPath, target.path)) {
        await rm(target.path, { force: true });
      }

      this.store.moveSessionOrder(target.id, target.cwd, targetCwd, insertBeforeSessionId);
      if (wasActive || !this.activeSlot || this.activeSlot.invalidated) {
        const movedSlot = await this.openSlot(targetCwd, destPath);
        this.focusSlot(movedSlot);
      }
      return this.publishState();
    });
  }

  private normalizeSkillReferences(text: string, session: AgentSession): string {
    const skills = new Map(
      session.resourceLoader.getSkills().skills.map((skill) => [skill.name.toLowerCase(), skill.name]),
    );
    // Normalize explicit `/skill:<name>` invocations into `$<name>` so Pi SDK does not eagerly expand
    // the full SKILL.md into the user message; skill-disclosure-extension provides progressive disclosure instead.
    const slashSkill = /^\/skill:([\w-]+)(?=\s|$)/.exec(text);
    if (slashSkill) {
      const canonical = skills.get(slashSkill[1].toLowerCase());
      if (canonical) {
        const rest = text.slice(slashSkill[0].length).trimStart();
        return rest ? `$${canonical} ${rest}` : `$${canonical}`;
      }
    }
    return text;
  }

  async sendPrompt(payload: PromptPayload): Promise<{ ok: boolean; error?: string; queued?: StreamingBehavior; handled?: boolean }> {
    try {
      await this.lifecycle;
      const slot = this.currentSlot;
      const { session } = slot.runtime;
      const streamingBehavior: StreamingBehavior =
        payload.streamingBehavior === "followUp" || payload.streamingBehavior === "steer"
          ? payload.streamingBehavior
          : this.store.defaultStreamingBehavior;
      if (payload.sessionId && payload.sessionId !== slot.id) throw new Error("会话已切换，请重试。");
      let text = this.normalizeSkillReferences(payload.text.trim(), session);
      if (!payload.revisionRunId && !payload.attachments.length && /^(继续|继续执行|继续验收)[。！!]?$/u.test(text)) {
        const runs = slot.expert.getRuns().filter(r=>r.schemaVersion === 3 && ["paused","failed","running"].includes(r.status));
        if (runs.length === 1) {
          const recovered = await slot.expert.recoverSharedDependency(runs[0].runId);
          if (recovered) return {...recovered,handled:true};
        }
        const choices = runs.flatMap(r=>[...r.tasks,r.finalTask].flatMap(t=>t?.pause ? [{r,t,p:t.pause}] : []));
        if (choices.length === 1 && choices[0].p.action !== "answer") {
          const {r,t,p} = choices[0];
          return {...await slot.expert.resumeExpertRun({sessionId:slot.id,runId:r.runId,taskId:t.id,pauseId:p.id,action:p.action}),handled:true};
        }
        if (choices.length) this.push({type:"expert_resume_choices",sessionId:slot.id,runIds:[...new Set(choices.map(c=>c.r.runId))]});
        else if (runs.some(r=>r.status === "running")) this.notify("原计划正在执行中。","info");
        if (runs.length) return {ok:true,handled:true};
      }
      if (payload.revisionRunId) {
        const run = slot.expert.getRun(payload.revisionRunId);
        if (!slot.expertEnabled || run?.status !== "pending_approval") throw new Error("此计划已失效或专家模式已关闭");
        text = `请根据以下意见修订待确认计划「${run.title}」（${run.runId}），重新提交完整计划。\n原计划：${run.markdown}\n修改意见：${text}`;
      }
      const planMatch = /^\/plan(?:\s+([\s\S]*))?$/i.exec(text);
      if (planMatch) {
        this.enterPlanMode(slot);
        const planTask = (planMatch[1] ?? "").trim();
        if (!planTask && payload.attachments.length === 0) {
          this.notify(
            `已进入 Plan 规划模式（只读 + 联网搜索 + 可提问），确认执行后将自动恢复「${permissionModeLabel(slot.executionMode)}」模式。`,
            "info",
          );
          return { ok: true, handled: true };
        }
        text = planTask ? `/plan ${planTask}` : "/plan";
      }
      const images: PiImage[] = [];
      const pinned = this.store.imagePins(slot.id);
      const originals = pinned.length ? branchImages(session.sessionManager.getBranch()).byRef : undefined;
      const encodedImages = new Set(pinned.map(ref=>originals?.get(ref)?.data ?? ""));
      let imageBytes = uniqueImageBytes(encodedImages);
      const files: string[] = [];
      for (const attachment of payload.attachments) {
        if (attachment.isImage) {
          const data = /^data:([^;,]+);base64,([\s\S]+)$/.exec(attachment.dataUrl ?? "");
          const encoded = data?.[2] ?? (await readFile(attachment.path)).toString("base64");
          if (!encodedImages.has(encoded)) {
            encodedImages.add(encoded);
            imageBytes += encoded.length;
          }
          if (imageBytes > MAX_IMAGE_BYTES) return {ok:false,error:"图片编码后合计超过 24 MiB，请分批发送、缩小图片或取消固定。"};
          images.push({ type: "image", data: encoded, mimeType: data?.[1] ?? attachment.mimeType });
        } else {
          const path = resolve(slot.cwd, attachment.path);
          files.push("@file " + JSON.stringify(path));
        }
      }
      if (slot !== this.activeSlot || slot.invalidated) throw new Error("准备附件期间会话已切换，请重新发送。");
      if (files.length) {
        const block = [attachmentHeading, ...files].join("\n");
        text = text.startsWith("/") ? text.replace(/^(\/\S+)\s*/, "$1 ") + "\n\n" + block : block + "\n\n" + text;
      }
      if (!text && !images.length) return { ok: false, error: "请输入内容或添加附件。" };
      if (!payload.attachments.length && /^\/(?:new|clear|compact|reload|tree)(?:\s|$)/.test(text)) return this.runSlashCommand(text);

      let preCheckpointToken: PendingCheckpointToken | undefined;
      if (!session.isStreaming && !session.isCompacting) {
        const token: PendingCheckpointToken = {
          promise: Promise.resolve(undefined),
          cancelled: false,
        };
        token.promise = this.checkpoints
          .capture(slot.cwd, session.sessionId)
          .then((cp) => {
            token.resolved = cp;
            return cp;
          })
          .catch(() => undefined);
        preCheckpointToken = token;
        slot.pendingCheckpoints.push(token);
        // Wait briefly (up to 120ms) so fast workspaces finish capture before dispatch,
        // without ever blocking prompt delivery on multi-gigabyte directories.
        await Promise.race([
          token.promise,
          new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 120)),
        ]);
      }

      slot.expert.noteUserInput();
      const result = await this.dispatchPrompt(slot, session, text, images, streamingBehavior);
      if ((!result.ok || result.queued || result.handled) && preCheckpointToken) {
        preCheckpointToken.cancelled = true;
        const idx = slot.pendingCheckpoints.indexOf(preCheckpointToken);
        if (idx >= 0) slot.pendingCheckpoints.splice(idx, 1);
      }
      return result;
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  private dispatchPrompt(
    slot: SessionSlot,
    session: AgentSession,
    text: string,
    images: PiImage[] = [],
    streamingBehavior: StreamingBehavior = this.store.defaultStreamingBehavior,
  ): Promise<{ ok: boolean; error?: string; queued?: StreamingBehavior; handled?: boolean }> {
    return new Promise((resolvePrompt) => {
      let settled = false;
      const done = (result: { ok: boolean; error?: string; queued?: StreamingBehavior; handled?: boolean }) => {
        if (settled) return;
        settled = true;
        resolvePrompt(result);
      };
      void session.prompt(text.replace(/^(\/\S+)\s+/, "$1 "), {
        images,
        streamingBehavior,
        preflightResult: (disposition) => {
          if (disposition === "queued") {
            done({ ok: true, queued: streamingBehavior });
          } else if (disposition === "handled") {
            done({ ok: true, handled: true });
          } else {
            done({ ok: true });
          }
        },
      }).then(() => done({ ok: true }), (error: unknown) => {
        const message = messageOf(error);
        if (settled) {
          const title = slot.runtime.session.sessionManager.getSessionName()?.trim() || basename(slot.cwd);
          this.notify(this.isForeground(slot) ? message : `后台会话「${title}」出错：${message}`, "error");
        } else {
          done({ ok: false, error: message });
        }
      });
    });
  }

  async clearMessageQueue(): Promise<void> {
    const slot = this.activeSlot;
    if (!slot || slot.invalidated) return;
    slot.runtime.session.clearQueue();
    slot.queuedMessages = { steering: [], followUp: [] };
    this.push({ type: "queue_updated", queuedMessages: { steering: [], followUp: [] } });
  }

  async abortTurn(): Promise<void> {
    const slot = this.activeSlot;
    if (!slot || slot.invalidated) return;
    const session = slot.runtime.session;
    session.clearQueue();
    slot.queuedMessages = { steering: [], followUp: [] };
    this.push({ type: "queue_updated", queuedMessages: { steering: [], followUp: [] } });
    const abort = session.abort();
    slot.approvals.cancelPending();
    slot.questions.cancelPending();
    await abort;
  }

  async runSlashCommand(input: string): Promise<ChatResult> {
    const command = input.trim();
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(command);
    if (!match) return { ok: false, error: "Enter a slash command." };
    const [, name, args] = match;
    try {
      switch (name) {
        case "plan": {
          await this.lifecycle;
          const slot = this.currentSlot;
          this.enterPlanMode(slot);
          const task = args?.trim();
          if (!task) {
            return {
              ok: true,
              output: `已进入 Plan 规划模式（只读 + 联网搜索 + 可提问），确认执行后将恢复「${permissionModeLabel(slot.executionMode)}」模式。`,
            };
          }
          return this.sendPrompt({ text: `/plan ${task}`, attachments: [] });
        }
        case "memory": {
          const sub = (args ?? "").trim();
          if (/^(?:sync|run|consolidate)$/i.test(sub)) {
            const res = await this.runMemoryPipelineNow();
            return { ok: res.ok, output: res.message, error: res.error };
          }
          const rememberMatch = /^remember\s+([\s\S]+)$/i.exec(sub);
          if (rememberMatch) {
            const content = rememberMatch[1].trim();
            const res = await this.addMemoryNote(content.slice(0, 28), content);
            if (!res.ok) return { ok: false, error: res.error };
            this.scheduleMemoryStartup(2_000);
            return { ok: true, output: "已记录记忆笔记，正在后台归并到长期记忆摘要。" };
          }
          const dash = await this.getMemoryState();
          const sizeKb = (dash.summaryBytes / 1024).toFixed(1);
          return {
            ok: true,
            output: `记忆系统：${dash.config.enabled ? "已启用" : "已停用"} · ${dash.rolloutSummaries.length} 条会话摘要 · ${dash.adHocNotes.length} 条手动笔记 · 热摘要 ${sizeKb} KB（输入 /memory sync 可立即整理）`,
          };
        }
        case "new":
        case "clear": await this.newSession(); return { ok: true };
        case "compact": return await this.compactNow(args);
        case "reload": await this.reloadPiResources(); return { ok: true };
        case "tree": return { ok: true, output: "请直接将鼠标悬停在对话气泡上点击「撤回」，即可无损回退对话与文件更改。" };
      }
      await this.lifecycle;
      const slot = this.currentSlot;
      const { session } = slot.runtime;
      const item = this.commands(session).find((entry) => entry.name === name);
      if (!item) return { ok: false, error: "Unknown slash command /" + name + "." };
      if (item.source === "skill") return this.dispatchPrompt(slot, session, this.normalizeSkillReferences(command, session));
      if (item.source !== "extension") return this.dispatchPrompt(slot, session, command);
      const capture: { lines: string[]; error?: string } = { lines: [] };
      await this.commandOutput.run(capture, () => session.prompt("/" + name + (args ? " " + args : "")));
      return capture.error ? { ok: false, error: capture.error } : { ok: true, output: capture.lines.join("\n") || undefined };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  pickAttachments() { return this.options.pickAttachments(); }

  attachPaths(paths: string[]) { return this.options.attachPaths(paths); }

  async previewRevertToTurn(entryId: string): Promise<TurnRevertPreview> {
    try {
      await this.lifecycle;
      await this.initialize();
      const slot = this.currentSlot;
      const { session } = slot.runtime;
      return await this.checkpoints.previewRestore(session.sessionId, entryId, slot.cwd);
    } catch {
      return { hasCheckpoint: false, toRestore: [], toDelete: [], skippedLarge: [], truncated: false };
    }
  }

  async revertToTurn(entryId: string): Promise<TurnRevertResult> {
    try {
      return await this.change(async () => {
        await this.initialize();
        const slot = this.currentSlot;
        const { session } = slot.runtime;
        if (session.isStreaming) {
          await this.abortTurn();
        }
        const entry = session.sessionManager.getEntry(entryId);
        if (!entry || entry.type !== "message" || entry.message.role !== "user") {
          return { ok: false, error: "未找到对应的用户对话记录，无法撤回。" };
        }
        const extracted = userMessage(entry.message, entry.id);
        const nav = await session.navigateTree(entryId, { summarize: false });
        if (nav.cancelled) {
          return { ok: false, error: "撤回操作已取消。" };
        }
        const fileRollback = await this.checkpoints.restore(session.sessionId, entryId, slot.cwd);
        slot.questions.cancelPending();
        slot.plans.reset();
        slot.liveIds.clear();
        slot.liveTools.clear();
        slot.toolOwners.clear();
        slot.assistant = undefined;
        const state = await this.publishState();
        return {
          ok: true,
          state,
          restoredText: extracted.text ?? nav.editorText ?? "",
          restoredAttachments: extracted.attachments ?? [],
          fileRollback,
        };
      });
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  setModel(provider: string, id: string) {
    return this.change(async () => {
      const { session, services } = this.current;
      const model = services.modelRuntime.getModel(provider, id);
      if (!model) throw new Error("Unknown model " + provider + "/" + id + ".");
      await session.setModel(model);
      const state = {
        activeModel: this.activeModel(),
        models: this.models(),
        contextWindow: this.computeContextWindow(),
        thinkingLevel: session.thinkingLevel,
      };
      this.push({ type: "session_state", state });
      return { activeModel: state.activeModel, contextWindow: state.contextWindow };
    });
  }

  setThinkingLevel(level: ThinkingLevel): Promise<ThinkingLevel> {
    return this.change(async () => {
      if (!thinkingLevels.includes(level)) throw new Error("Invalid thinking level.");
      const { session } = this.current;
      session.setThinkingLevel(level);
      return session.thinkingLevel;
    });
  }

  async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
    if (!["plan", "regular", "full"].includes(mode)) throw new Error("Invalid permission mode.");
    const slot = this.currentSlot;
    if (mode === "plan") {
      this.enterPlanMode(slot);
      return "plan";
    }
    if (slot.mode !== mode) slot.approvals.cancelPending();
    slot.mode = mode;
    slot.executionMode = mode;
    slot.plans.updateTargetExecutionMode(mode);
    this.push({
      type: "session_state",
      state: { permissionMode: mode, planReturnMode: mode },
    });
    return mode;
  }

  async resolveApproval(id: string, decision: PermissionDecision): Promise<void> {
    this.activeSlot?.approvals.resolve(id, decision);
  }

  async resolveQuestion(id: string, submission: UserQuestionSubmission): Promise<void> {
    this.activeSlot?.questions.resolve(id, submission);
  }

  async executePlan(planId: string): Promise<{ ok: boolean; error?: string; permissionMode?: PermissionMode }> {
    try {
      await this.lifecycle;
      const slot = this.currentSlot;
      const approved = slot.plans.approve(planId);
      if (!approved) {
        return { ok: false, error: "未找到待确认的实施计划，或该计划已被处理。" };
      }
      const targetMode = slot.executionMode;
      slot.mode = targetMode;
      slot.approvals.cancelPending();
      if (this.isForeground(slot)) {
        this.push({
          type: "session_state",
          state: { permissionMode: targetMode, planReturnMode: targetMode, pendingPlan: null },
        });
      }
      this.scheduleSessionsStatusPush();
      const prompt = `已确认实施计划「${approved.title}」（计划文档：${approved.filePath}）。当前已切换回「${permissionModeLabel(targetMode)}」执行模式，请严格按照该计划逐步落地实施并完成验证。`;
      const sendRes = await this.sendPrompt({ text: prompt, attachments: [] });
      if (!sendRes.ok) {
        return { ok: false, error: sendRes.error || "触发计划执行失败。", permissionMode: targetMode };
      }
      return { ok: true, permissionMode: targetMode };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async dismissPlan(planId: string, exitPlanMode = false): Promise<{ ok: boolean; permissionMode?: PermissionMode }> {
    await this.lifecycle;
    const slot = this.currentSlot;
    slot.plans.dismiss(planId);
    if (exitPlanMode && slot.mode === "plan") {
      slot.mode = slot.executionMode;
      slot.approvals.cancelPending();
      if (this.isForeground(slot)) {
        this.push({
          type: "session_state",
          state: { permissionMode: slot.mode, planReturnMode: slot.executionMode, pendingPlan: null },
        });
      }
    }
    this.scheduleSessionsStatusPush();
    return { ok: true, permissionMode: slot.mode };
  }

  async setImagePin(sessionId: string, ref: string, enabled: boolean) {
    await this.lifecycle;
    const slot = this.findSlot(sessionId);
    if (!slot || !this.isForeground(slot) || typeof enabled !== "boolean") throw Error("当前会话已切换。");
    const branch = slot.runtime.session.sessionManager.getBranch();
    const {byRef} = branchImages(branch.filter(e=>e.type==="message" && e.message.role==="user"));
    if (!byRef.has(ref)) throw Error("当前分支中找不到图片。");
    const pins = new Set(this.store.imagePins(sessionId).filter(k=>byRef.has(k)));
    if (enabled) pins.add(ref);
    else pins.delete(ref);
    if (uniqueImageBytes([...pins].map(k=>byRef.get(k)!.data))>MAX_IMAGE_BYTES) throw Error("固定图片合计超过 24 MiB，请先取消部分固定。");
    this.store.saveImagePins(sessionId, [...pins]);
    this.push({type:"messages_replace",messages:this.messages(slot)});
  }

  async setSessionExpertMode(sessionId: string, enabled: boolean): Promise<void> {
    await this.lifecycle;
    const slot = this.findSlot(sessionId);
    if (!slot || typeof enabled !== "boolean") throw new Error("会话已失效");
    if (enabled && slot.plans.getPending()) throw new Error("请先处理当前规划方案");
    this.store.setSessionMode(sessionId, enabled);
    slot.expertEnabled = enabled;
    if (enabled && slot.mode === "plan") slot.mode = slot.executionMode;
    this.push({ type: "expert_mode_changed", sessionId, enabled });
    if (this.isForeground(slot)) this.push({ type: "session_state", state: {
      expertEnabled: enabled, permissionMode: slot.mode, planReturnMode: slot.executionMode,
    }});
  }

  async updateExpertModeConfig(patch: Partial<ExpertModeConfig>): Promise<ExpertModeConfig> {
    await this.lifecycle;
    const config = this.store.updateExpertModeConfig(patch);
    if (this.activeSlot && this.isForeground(this.activeSlot)) {
      this.push({ type: "session_state", state: { expertMode: config } });
    }
    return config;
  }

  async updateExpertPlanPathTier(
    runId: string,
    pathId: string,
    tier: ExpertTier,
  ): Promise<{ ok: boolean; run?: ExpertRunState; error?: string }> {
    await this.lifecycle;
    return this.currentSlot.expert.updatePathTier(runId, pathId, tier);
  }

  async executeExpertRun(runId: string): Promise<{ ok: boolean; error?: string }> {
    await this.lifecycle;
    return this.currentSlot.expert.executeRun(runId);
  }

  async cancelExpertRun(runId: string): Promise<{ ok: boolean; error?: string }> {
    await this.lifecycle;
    return this.currentSlot.expert.cancelRun(runId);
  }

  async expertEvidence(req: Parameters<ExpertOrchestrator["readEvidence"]>[0]) {
    await this.lifecycle;
    const slot=this.currentSlot;
    if (slot.invalidated || slot.id!==req.sessionId) return {error:"会话已切换"};
    return slot.expert.readEvidence(req);
  }

  async resumeExpertRun(req: import("@shared/ipc").ResumeExpertRequest) {
    await this.lifecycle;
    const slot = this.currentSlot;
    if (slot.id !== req.sessionId || slot.invalidated) return {ok:false,error:"会话已切换"};
    return slot.expert.resumeExpertRun(req);
  }

  async retryExpertTask(
    runId: string,
    taskId: string,
    escalateToExpert?: boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    await this.lifecycle;
    return this.currentSlot.expert.retryTask(runId, taskId, Boolean(escalateToExpert));
  }

  async dismissExpertRun(runId: string): Promise<{ ok: boolean }> {
    await this.lifecycle;
    return this.currentSlot.expert.dismissRun(runId);
  }

  async refreshContext(): Promise<ContextWindowSnapshot> {
    await this.lifecycle;
    return this.computeContextWindow();
  }

  async compactNow(args?: string): Promise<ChatResult> {
    try {
      await this.lifecycle;
      const slot = this.currentSlot;
      await slot.runtime.session.compact(args);
      if (this.isForeground(slot)) {
        this.push({ type: "messages_replace", messages: this.messages(slot) });
        this.pushContext(slot);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async getSessionTree() {
    await this.lifecycle;
    const manager = this.current.session.sessionManager;
    const active = new Set(manager.getBranch().map(({ id }) => id));
    return { nodes: manager.getTree().map((node) => treeNode(node, active)), leafId: manager.getLeafId() };
  }

  navigateTree(targetId: string, summarize?: boolean): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.current.session.navigateTree(targetId, { summarize });
      return this.publishState();
    });
  }

  forkAtEntry(entryId: string): Promise<AppBootstrapState> {
    return this.change(async () => {
      const slot = this.currentSlot;
      const inherited = slot.expertEnabled;
      await this.replaceInSlot(slot, (runtime) => runtime.fork(entryId, { position: "at" }));
      slot.expertEnabled = inherited;
      this.store.setSessionMode(slot.id, inherited);
      return this.publishState();
    });
  }

  listSubagents() {
    const slot = this.currentSlot;
    return this.hasFleet(slot) ? slot.bridge.listSubagents() : Promise.resolve(slot.bridge.snapshot());
  }
  listHistoricalSubagents(cwd?: string) {
    const slot = this.currentSlot;
    return this.hasFleet(slot) ? slot.bridge.listHistoricalSubagents(cwd ?? slot.cwd) : Promise.resolve([]);
  }
  adoptHistoricalSubagent(agentId: string, sessionTag?: string) {
    const slot = this.currentSlot;
    return this.hasFleet(slot)
      ? slot.bridge.adoptHistoricalSubagent(agentId, sessionTag)
      : Promise.resolve({ ok: false, error: "子代理扩展未加载。" });
  }
  stopSubagent(agentId: string, cleanup?: boolean) { return this.currentSlot.bridge.stopSubagent(agentId, cleanup); }
  sendToSubagent(agentId: string, message: string, delivery?: "steer" | "followUp", attachments?: AttachmentItem[]) {
    return this.currentSlot.bridge.sendToSubagent(agentId, message, delivery, attachments);
  }
  inspectSubagent(agentId: string, mode: "artifact" | "diff" | "files") {
    return this.currentSlot.bridge.inspectSubagent(agentId, mode);
  }
  listSubagentRoles() {
    const slot = this.currentSlot;
    return this.hasFleet(slot) ? slot.bridge.listSubagentRoles(slot.cwd) : Promise.resolve([]);
  }
  getSubagentBudget() {
    const slot = this.currentSlot;
    return this.hasFleet(slot) ? slot.bridge.getSubagentBudget() : Promise.resolve(null);
  }
  updateSubagentBudget(update: Parameters<EulerApi["updateSubagentBudget"]>[0]) {
    return this.currentSlot.bridge.updateSubagentBudget(update);
  }

  private collectSessionTouchedFiles(session: AgentSession, cwd: string): Map<string, { absPath: string; hint: "added" | "modified"; editAdds: number; editDels: number }> {
    const map = new Map<string, { absPath: string; hint: "added" | "modified"; editAdds: number; editDels: number }>();
    const touch = (rawPath: unknown, hint: "added" | "modified", editAdds = 0, editDels = 0) => {
      if (typeof rawPath !== "string" || !rawPath.trim()) return;
      const cleaned = rawPath.trim().replace(/^@/, "");
      const absPath = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);
      const key = absPath.toLowerCase();
      const prev = map.get(key);
      if (prev) {
        prev.editAdds += editAdds;
        prev.editDels += editDels;
      } else {
        map.set(key, { absPath, hint, editAdds, editDels });
      }
    };
    const countStrLines = (v: unknown) => typeof v === "string" && v.length > 0 ? v.split(/\r?\n/).length : 0;

    const recordToolCall = (name: string, args: unknown) => {
      const a = object(args);
      if (!a) return;
      const lower = name.toLowerCase();
      if (lower === "write") {
        touch(a.path ?? a.file_path, "added", countStrLines(a.content), 0);
      } else if (lower === "edit" || lower === "notebook_edit" || lower === "notebookedit") {
        const oldStr = typeof (a.oldText ?? a.old_string) === "string" ? String(a.oldText ?? a.old_string) : "";
        const newStr = typeof (a.newText ?? a.new_string) === "string" ? String(a.newText ?? a.new_string) : "";
        const oldLines = oldStr ? oldStr.split(/\r?\n/) : [];
        const newLines = newStr ? newStr.split(/\r?\n/) : [];
        let prefix = 0;
        while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
        let suffix = 0;
        while (
          suffix < oldLines.length - prefix &&
          suffix < newLines.length - prefix &&
          oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
        ) {
          suffix++;
        }
        const adds = Math.max(0, newLines.length - prefix - suffix);
        const dels = Math.max(0, oldLines.length - prefix - suffix);
        touch(a.path ?? a.file_path ?? a.notebook_path, "modified", adds, dels);
      } else if (lower === "multiedit") {
        touch(a.path ?? a.file_path, "modified");
      } else if (lower === "filechange" || lower === "apply_patch") {
        if (Array.isArray(a.paths)) for (const p of a.paths) touch(p, "modified");
        if (Array.isArray(a.changes)) {
          for (const ch of a.changes) {
            const c = object(ch);
            if (c) touch(c.path, "modified");
          }
        }
      }
    };

    for (const entry of session.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.role === "assistant") {
        for (const part of entry.message.content) {
          if (part.type === "toolCall") {
            recordToolCall(part.name, part.arguments);
          }
        }
      } else if (entry.type === "compaction") {
        const details = object(entry.details);
        for (const file of extractStringList(details?.modifiedFiles) ?? []) {
          touch(file, "modified");
        }
      }
    }
    for (const tool of this.currentSlot.liveTools.values()) {
      recordToolCall(tool.toolName, tool.args);
    }
    return map;
  }

  private async countLinesSafe(absPath: string): Promise<number> {
    try {
      const info = await stat(absPath);
      if (!info.isFile() || info.size === 0 || info.size > 4 * 1024 * 1024) return 0;
      const text = await readFile(absPath, "utf8");
      if (!text) return 0;
      const lines = text.split(/\r?\n/);
      return lines[lines.length - 1] === "" ? Math.max(1, lines.length - 1) : lines.length;
    } catch {
      return 0;
    }
  }

  async listMainArtifacts(): Promise<SubagentFileArtifact[]> {
    await this.lifecycle;
    const { session, cwd } = this.current;
    const touched = this.collectSessionTouchedFiles(session, cwd);
    const [gitInfo, cpDiff] = await Promise.all([
      getGitNumstatMap(cwd),
      this.checkpoints.diffSinceBaseline(session.sessionId, cwd).catch(() => ({
        hasBaseline: false,
        added: [] as Array<{ absPath: string; relPath: string }>,
        modified: [] as Array<{ absPath: string; relPath: string; baselineSha: string }>,
        deleted: [] as Array<{ absPath: string; relPath: string; baselineSha: string }>,
      })),
    ]);

    const cpStatus = new Map<string, { status: "added" | "modified" | "deleted"; absPath: string; baselineSha?: string }>();
    for (const item of cpDiff.added) cpStatus.set(item.absPath.toLowerCase(), { status: "added", absPath: item.absPath });
    for (const item of cpDiff.modified) cpStatus.set(item.absPath.toLowerCase(), { status: "modified", absPath: item.absPath, baselineSha: item.baselineSha });
    for (const item of cpDiff.deleted) cpStatus.set(item.absPath.toLowerCase(), { status: "deleted", absPath: item.absPath, baselineSha: item.baselineSha });

    const candidateKeys = new Map<string, string>();
    for (const [k, v] of touched.entries()) candidateKeys.set(k, v.absPath);
    for (const [k, v] of cpStatus.entries()) candidateKeys.set(k, v.absPath);

    const items: SubagentFileArtifact[] = await Promise.all(
      [...candidateKeys.entries()].map(async ([key, absPath]): Promise<SubagentFileArtifact> => {
        const cp = cpStatus.get(key);
        const t = touched.get(key);
        const gitSt = gitInfo.statuses.get(key);
        const gitNs = gitInfo.stats.get(key);
        const existsNow = existsSync(absPath);

        const status: "added" | "modified" | "deleted" =
          cp?.status ?? gitSt ?? (!existsNow ? "deleted" : (t?.hint ?? "modified"));

        const relRaw = relative(cwd, absPath).replaceAll("\\", "/");
        const relativePath = relRaw && !relRaw.startsWith("..") ? relRaw : absPath.replaceAll("\\", "/");
        const fileName = basename(absPath);
        const directory = dirname(absPath).replaceAll("\\", "/");
        const extension = extname(fileName).replace(/^\./, "").toLowerCase() || "file";

        let additions = gitNs?.additions ?? 0;
        let deletions = gitNs?.deletions ?? 0;

        if (additions === 0 && deletions === 0) {
          if (status === "added" && existsNow) {
            additions = await this.countLinesSafe(absPath);
          } else if (status === "deleted" && cp?.baselineSha) {
            const blob = this.checkpoints.getBlobPath(cp.baselineSha);
            if (blob) deletions = await this.countLinesSafe(blob);
          } else if (status === "modified" && cp?.baselineSha && existsNow && !gitInfo.isRepo) {
            const blob = this.checkpoints.getBlobPath(cp.baselineSha);
            if (blob) {
              const res = await diffFilesNoIndex(cwd, blob, absPath, relativePath);
              additions = res.additions;
              deletions = res.deletions;
            }
          } else if (t) {
            additions = t.editAdds;
            deletions = t.editDels;
          }
        }

        return {
          path: absPath,
          relativePath,
          directory,
          fileName,
          extension,
          status,
          additions,
          deletions,
        };
      }),
    );

    return items.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }

  async getMainArtifactDiff(filePath: string): Promise<string> {
    await this.lifecycle;
    const { session, cwd } = this.current;
    const absPath = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
    const relRaw = relative(cwd, absPath).replaceAll("\\", "/");
    const displayRel = relRaw && !relRaw.startsWith("..") ? relRaw : absPath.replaceAll("\\", "/");

    // 1. Prefer Git diff if inside a Git repo and Git has a diff for this file
    try {
      const gitDiff = await getGitDiff(cwd, absPath);
      if (gitDiff.trim()) return gitDiff;
    } catch {
      // Non-Git workspace or path outside Git root — fall through to checkpoint diff!
    }

    // 2. Non-Git (or baseline-tracked) diff via session turn checkpoint blobs!
    const baseline = this.checkpoints.getSessionBaseline(session.sessionId);
    const existsNow = existsSync(absPath);
    const baselineDigest = baseline?.files[displayRel];
    const beforeBlob = baselineDigest ? this.checkpoints.getBlobPath(baselineDigest.sha256) : undefined;
    if (beforeBlob || existsNow) {
      const res = await diffFilesNoIndex(cwd, beforeBlob, existsNow ? absPath : undefined, displayRel);
      if (res.diff.trim()) return res.diff;
    }
    return "";
  }

  private hasFleet(slot = this.activeSlot): boolean {
    return !!slot && !slot.invalidated && slot.runtime.session.getAllTools().some((tool) => tool.name === "list_agents");
  }

  async getSettings() {
    await this.lifecycle;
    return this.store.snapshot(this.workspace);
  }

  updateSettings(patch: SettingsPatch) {
    return this.change(async () => {
      const { session } = this.current;
      if (patch.defaultContextWindow !== undefined && patch.defaultContextWindow !== this.store.defaultContextWindow) this.requireIdle();
      await session.settingsManager.flush();
      const { modelsChanged } = this.store.update(patch);
      await session.settingsManager.reload();
      if (patch.defaultPermissionMode !== undefined) await this.setPermissionMode(patch.defaultPermissionMode);
      if (modelsChanged) await this.refreshModelsAndResources();
      this.push({
        type: "session_state",
        state: {
          theme: this.store.theme,
          defaultStreamingBehavior: this.store.defaultStreamingBehavior,
          models: this.models(),
          activeModel: this.activeModel(),
        },
      });
      this.pushContext();
      return this.store.snapshot(this.workspace);
    });
  }

  async saveModelsJson(raw: string): ReturnType<EulerApi["saveModelsJson"]> {
    try {
      const models = await this.change(async () => {
        this.requireIdle();
        this.store.saveModelsJson(raw);
        await this.refreshModelsAndResources();
        return (await this.publishState()).models;
      });
      return { ok: true, models };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  private pushAuthEvent(event: AuthLoginPushEvent): void {
    this.push({ type: "auth_login_event", event });
  }

  private async buildProviderAccounts(): Promise<ProviderAccountItem[]> {
    const modelsRuntime = this.current.services.modelRuntime;
    const creds = await modelsRuntime.listCredentials().catch(() => []);
    const credByProvider = new Map(creds.map((c) => [c.providerId, c.type]));
    return modelsRuntime.getProviders().map((provider) => {
      const st = modelsRuntime.getProviderAuthStatus(provider.id);
      const oauthCfg = provider.auth?.oauth;
      const apiKeyCfg = provider.auth?.apiKey;
      const storedType = credByProvider.get(provider.id);
      const authType: ProviderAccountItem["authType"] =
        storedType ?? (st.configured && st.source && st.source !== "stored" ? "api_key" : undefined);
      return {
        id: provider.id,
        name: provider.name || provider.id,
        supportsOAuth: Boolean(oauthCfg),
        supportsApiKey: Boolean(apiKeyCfg),
        isSubscription: Boolean(oauthCfg?.isSubscription),
        loginLabel: oauthCfg?.loginLabel,
        signedInLabel: oauthCfg?.signedInLabel,
        configured: Boolean(st.configured),
        authSource: st.source,
        authType,
        statusLabel: st.label,
        modelCount: modelsRuntime.getModels(provider.id).length,
      };
    });
  }

  async getCodexSubscription(force?: boolean, provider = codexProvider): Promise<import("@shared/ipc").CodexSubscription> {
    await this.lifecycle;
    await this.initialize();
    const runtime = this.current.services.modelRuntime;
    if (!isSubscriptionProvider(provider)) return {connected:false, fast:false};
    const info = provider === publicProvider ? this.publicLimits.read() : await this.codexLimits.read(runtime, force === true);
    if (this.closing || this.current.services.modelRuntime !== runtime || !runtime.isUsingSubscription(provider))
      return {connected:false, fast:false};
    return {connected:true, fast:this.store.fastFor(provider), ...info};
  }

  async setCodexFast(enabled: boolean, provider = codexProvider): Promise<boolean> {
    await this.lifecycle;
    if (!isSubscriptionProvider(provider) || typeof enabled !== "boolean" || !this.current.services.modelRuntime.isUsingSubscription(provider))
      throw Error("请先登录对应的 ChatGPT 订阅。");
    this.store.setCodexFast(enabled, provider);
    this.push({type:"session_state",state:{models:this.models()}});
    return this.store.fastFor(provider);
  }

  private resetCodexPreferences(providerId: string) {
    if (!isSubscriptionProvider(providerId)) return;
    if (providerId === publicProvider) this.publicLimits.clear();
    else this.codexLimits.clear();
    this.store.setCodexFast(false, providerId);
  }

  async listProviderAccounts(): Promise<ProviderAccountItem[]> {
    await this.lifecycle;
    await this.initialize();
    return this.buildProviderAccounts();
  }

  async startProviderLogin(
    providerId: string,
    authType: "oauth" | "api_key" = "oauth",
  ): Promise<{ ok: boolean; flowId?: string; error?: string }> {
    try {
      await this.lifecycle;
      await this.initialize();
      const modelsRuntime = this.current.services.modelRuntime;
      const provider = modelsRuntime.getProvider(providerId);
      if (!provider) return { ok: false, error: `未知服务商：${providerId}` };
      if (authType === "oauth" && !provider.auth?.oauth) {
        return { ok: false, error: `${provider.name || providerId} 不支持第三方 OAuth 登录，请使用 API Key 接入。` };
      }

      // Cancel any prior in-flight login flow
      if (this.activeLogin) {
        await this.cancelProviderLogin(this.activeLogin.flowId);
      }

      const flowId = randomUUID();
      const controller = new AbortController();
      const pendingPrompts = new Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>();
      this.activeLogin = { flowId, controller, pendingPrompts };

      const providerName = provider.name || provider.id;
      this.pushAuthEvent({ kind: "started", flowId, providerId, providerName, authType });

      const interaction = {
        signal: controller.signal,
        notify: (event: {
          type: string;
          url?: string;
          instructions?: string;
          userCode?: string;
          verificationUri?: string;
          openBrowserOnConfirm?: boolean;
          message?: string;
          links?: readonly { url: string; label?: string }[];
        }) => {
          if (event.type === "auth_url" && event.url) {
            this.pushAuthEvent({ kind: "auth_url", flowId, url: event.url, instructions: event.instructions });
            if (/^https?:\/\//i.test(event.url)) {
              void shell.openExternal(event.url).catch(() => undefined);
            }
          } else if (event.type === "device_code" && event.userCode && event.verificationUri) {
            this.pushAuthEvent({
              kind: "device_code",
              flowId,
              userCode: event.userCode,
              verificationUri: event.verificationUri,
            });
            if (event.openBrowserOnConfirm !== false && /^https?:\/\//i.test(event.verificationUri)) {
              void shell.openExternal(event.verificationUri).catch(() => undefined);
            }
          } else if (event.type === "info" && event.message) {
            this.pushAuthEvent({
              kind: "info",
              flowId,
              message: event.message,
              links: event.links ? event.links.map((l) => ({ url: l.url, label: l.label })) : undefined,
            });
          } else if (event.type === "progress" && event.message) {
            this.pushAuthEvent({ kind: "progress", flowId, message: event.message });
          }
        },
        prompt: (prompt: {
          type: "text" | "secret" | "select" | "manual_code";
          message: string;
          placeholder?: string;
          options?: readonly { id: string; label: string; description?: string }[];
          signal?: AbortSignal;
        }): Promise<string> => {
          return new Promise<string>((resolvePrompt, rejectPrompt) => {
            const promptId = randomUUID();
            const cleanup = () => {
              pendingPrompts.delete(promptId);
              controller.signal.removeEventListener("abort", onAbort);
              prompt.signal?.removeEventListener("abort", onPromptAbort);
            };
            const onAbort = () => {
              cleanup();
              rejectPrompt(new Error("Login cancelled"));
            };
            const onPromptAbort = () => {
              cleanup();
              this.pushAuthEvent({ kind: "prompt_dismissed", flowId, promptId });
              rejectPrompt(new Error("Prompt aborted"));
            };
            if (controller.signal.aborted) {
              rejectPrompt(new Error("Login cancelled"));
              return;
            }
            if (prompt.signal?.aborted) {
              rejectPrompt(new Error("Prompt aborted"));
              return;
            }
            controller.signal.addEventListener("abort", onAbort, { once: true });
            prompt.signal?.addEventListener("abort", onPromptAbort, { once: true });
            pendingPrompts.set(promptId, {
              resolve: (val: string) => {
                cleanup();
                resolvePrompt(val);
              },
              reject: (err: Error) => {
                cleanup();
                rejectPrompt(err);
              },
            });
            this.pushAuthEvent({
              kind: "prompt",
              flowId,
              promptId,
              promptType: prompt.type,
              message: prompt.message,
              placeholder: prompt.placeholder,
              options: prompt.options ? prompt.options.map((o) => ({ id: o.id, label: o.label, description: o.description })) : undefined,
            });
          });
        },
      };

      void (async () => {
        try {
          await modelsRuntime.login(providerId, authType, interaction, { agentName: "Euler" });
          this.resetCodexPreferences(providerId);
          try {
            await modelsRuntime.refresh({
              providers: [providerId],
              allowNetwork: true,
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            });
          } catch {
            // Non-fatal if network catalog refresh fails right after login
          }
          await this.publishState();
          const signedInLabel = provider.auth?.oauth?.signedInLabel || `已成功登录 ${providerName}`;
          this.pushAuthEvent({ kind: "succeeded", flowId, providerId, message: signedInLabel });
        } catch (error) {
          const msg = messageOf(error);
          const cancelled = controller.signal.aborted || msg === "Login cancelled";
          this.pushAuthEvent({
            kind: "failed",
            flowId,
            providerId,
            error: cancelled ? "已取消登录。" : msg,
            cancelled,
          });
        } finally {
          if (this.activeLogin?.flowId === flowId) {
            this.activeLogin = undefined;
          }
        }
      })();

      return { ok: true, flowId };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async submitProviderLoginPrompt(flowId: string, promptId: string, value: string): Promise<void> {
    if (!this.activeLogin || this.activeLogin.flowId !== flowId) return;
    const pending = this.activeLogin.pendingPrompts.get(promptId);
    pending?.resolve(value);
  }

  async cancelProviderLogin(flowId?: string): Promise<void> {
    if (!this.activeLogin) return;
    if (flowId && this.activeLogin.flowId !== flowId) return;
    const current = this.activeLogin;
    this.activeLogin = undefined;
    current.controller.abort();
    for (const pending of current.pendingPrompts.values()) {
      pending.reject(new Error("Login cancelled"));
    }
    current.pendingPrompts.clear();
  }

  async saveProviderApiKey(
    providerId: string,
    apiKey: string,
  ): Promise<{ ok: boolean; error?: string; providers?: ProviderAccountItem[] }> {
    const trimmed = apiKey.trim();
    if (!trimmed) return { ok: false, error: "请输入有效的 API Key。" };
    try {
      const providers = await this.change(async () => {
        await this.initialize();
        const modelsRuntime = this.current.services.modelRuntime;
        const provider = modelsRuntime.getProvider(providerId);
        if (!provider) throw new Error(`未知服务商：${providerId}`);

        if (provider.auth?.apiKey?.login) {
          let supplied = false;
          await modelsRuntime.login(providerId, "api_key", {
            notify: () => {},
            prompt: async (p) => {
              if (p.type === "select" && p.options.length > 0) {
                return p.options[0].id;
              }
              if (!supplied) {
                supplied = true;
                return trimmed;
              }
              throw new Error(`${provider.name || providerId} 需要多项额外参数，请使用交互式登录或编辑配置文件。`);
            },
          });
        } else {
          const authPath = join(this.options.loaded.agentDir, "auth.json");
          let existing: Record<string, unknown> = {};
          if (existsSync(authPath)) {
            try {
              const parsed = JSON.parse(readFileSync(authPath, "utf8").replace(/^\ufeff/, ""));
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                existing = parsed as Record<string, unknown>;
              }
            } catch {
              existing = {};
            }
          }
          const prev = existing[providerId];
          const prevObj = prev && typeof prev === "object" && !Array.isArray(prev) && (prev as { type?: string }).type === "api_key"
            ? (prev as Record<string, unknown>)
            : {};
          existing[providerId] = { ...prevObj, type: "api_key", key: trimmed };
          writeFileSync(authPath, `${JSON.stringify(existing, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        }

        this.resetCodexPreferences(providerId);
        await modelsRuntime.refresh({ providers: [providerId], allowNetwork: false });
        if (this.current.session.isIdle) {
          await this.reloadResources();
        }
        await this.publishState();
        return this.buildProviderAccounts();
      });
      return { ok: true, providers };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async logoutProvider(providerId: string): Promise<{ ok: boolean; error?: string; providers?: ProviderAccountItem[] }> {
    try {
      const providers = await this.change(async () => {
        await this.initialize();
        const modelsRuntime = this.current.services.modelRuntime;
        await modelsRuntime.logout(providerId);
        this.resetCodexPreferences(providerId);
        await modelsRuntime.refresh({ providers: [providerId], allowNetwork: false }).catch(() => undefined);
        await this.publishState();
        return this.buildProviderAccounts();
      });
      return { ok: true, providers };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async listCustomProviders(): Promise<CustomRelayProviderDto[]> {
    await this.lifecycle;
    return this.store.listCustomProviders();
  }

  async upsertCustomProvider(
    provider: CustomRelayProviderDto,
  ): Promise<{ ok: boolean; error?: string; providers?: CustomRelayProviderDto[] }> {
    try {
      const providers = await this.change(async () => {
        this.requireIdle();
        const list = this.store.upsertCustomProvider(provider);
        await this.refreshModelsAndResources();
        await this.publishState();
        return list;
      });
      return { ok: true, providers };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async deleteCustomProvider(
    providerId: string,
  ): Promise<{ ok: boolean; error?: string; providers?: CustomRelayProviderDto[] }> {
    try {
      const providers = await this.change(async () => {
        this.requireIdle();
        const list = this.store.deleteCustomProvider(providerId);
        await this.refreshModelsAndResources();
        await this.publishState();
        return list;
      });
      return { ok: true, providers };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async fetchRemoteModels(input: {
    baseUrl: string;
    apiKey?: string;
    api: string;
  }): Promise<{ ok: boolean; models: RemoteModelCandidate[]; error?: string }> {
    return fetchRemoteModels({
      ...input,
      fetchImpl: (url, init) => net.fetch(url as string, init as Parameters<typeof net.fetch>[1]),
    });
  }

  async completeOnboarding(): Promise<void> {
    this.store.markOnboardingCompleted(true);
    this.push({ type: "session_state", state: { onboardingCompleted: true } });
  }

  async detectMigrationSources(
    overrides?: Partial<Record<MigrationSourceId, string>>,
  ): Promise<DetectedMigrationSource[]> {
    return detectMigrationSources(overrides);
  }

  async scanMigrationItems(
    sources: Array<{ id: MigrationSourceId; rootPath: string }>,
  ): Promise<MigrationScanResult> {
    const existingMcpNames = new Set(
      this.store
        .listMcpServers(this.store.activeWorkspace)
        .filter((s) => s.scope === "global")
        .map((s) => s.name.toLowerCase()),
    );
    return scanMigrationSources(sources, this.store.agentDir, this.store.activeWorkspace, existingMcpNames).scanResult;
  }

  async executeMigration(req: MigrationExecuteRequest): Promise<MigrationExecuteResult> {
    const result = executeProgrammaticMigration(req, this.store);
    if (
      result.importedSessions > 0 ||
      result.importedSkills > 0 ||
      result.importedMcp > 0 ||
      result.registeredWorkspaces.length > 0
    ) {
      await this.change(async () => {
        if (result.importedSkills > 0 || result.importedMcp > 0) {
          await this.refreshModelsAndResources();
        }
        await this.publishState();
      });
    }
    return result;
  }

  async openExternalUrl(url: string): Promise<void> {
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  }

  async changePackage(source: string, install: boolean): ReturnType<EulerApi["installPackage"]> {
    try {
      const packages = await this.change(async () => {
        this.requireIdle();
        const result = await this.store.changePackage(this.pi, this.workspace, this.current.session.settingsManager, source, install);
        await this.reloadResources();
        await this.publishState();
        return result;
      });
      return { ok: true, packages };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async changeMcpServer(change: (store: SettingsStore, cwd: string) => ReturnType<SettingsStore["listMcpServers"]>): ReturnType<EulerApi["upsertMcpServer"]> {
    try {
      const servers = await this.change(async () => {
        this.requireIdle();
        const updated = change(this.store, this.workspace);
        await this.reloadResources();
        await this.publishState();
        return updated;
      });
      return { ok: true, servers };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  private requireIdle(): void {
    if (!this.current.session.isIdle) throw new Error("Wait for the current Pi operation to finish.");
  }

  private async refreshModelsAndResources(): Promise<void> {
    const models = this.current.services.modelRuntime;
    await models.refresh({ allowNetwork: false });
    const error = models.getError();
    if (error) throw new Error(error);
    await this.reloadResources();
  }

  private async reloadResources(): Promise<void> {
    this.requireIdle();
    this.clearStandbyBundle();
    const slot = this.currentSlot;
    const { session } = slot.runtime;
    // The SDK transfers the UI and command bindings to the replacement runner during reload.
    await session.reload({ beforeSessionStart: () => {
      slot.bridge.retireSession();
      slot.bridge.selectSession(session.sessionId);
      this.subscribeSlot(slot, session);
    } });
    if (this.hasFleet(slot)) {
      void slot.bridge.syncFromExtension().catch(() => undefined);
    }
    // Dispose idle background slots so they pick up fresh resources when next opened; refresh busy ones non-destructively
    for (const other of [...this.slots.values()]) {
      if (other === slot) continue;
      if (this.isSlotBusy(other)) {
        void other.runtime.services.modelRuntime.refresh({ allowNetwork: false }).catch(() => undefined);
      } else {
        await this.disposeSlot(other, false);
      }
    }
    this.scheduleStandbyPrewarm(slot.cwd);
  }

  reloadPiResources(): Promise<AppBootstrapState> {
    return this.change(async () => {
      await this.refreshModelsAndResources();
      return this.publishState();
    });
  }

  // =========================================================================
  // Memory System Management (Codex V2 architecture)
  // =========================================================================

  async getMemoryState(): Promise<MemoryDashboardState> {
    await this.memoryStore.ensureLayout().catch(() => undefined);
    const status = this.memoryPipeline.getStatus();
    return this.memoryStore.getDashboardState(status.running, status.stage);
  }

  async updateMemoryConfig(patch: Partial<MemoryConfigDto>): Promise<MemoryDashboardState> {
    await this.memoryStore.updateConfig(patch);
    return this.getMemoryState();
  }

  async saveMemorySummary(markdown: string): Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }> {
    try {
      await this.memoryStore.writeSummaryMarkdown(markdown);
      await this.memoryStore.commitBaseline().catch(() => undefined);
      return { ok: true, state: await this.getMemoryState() };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async addMemoryNote(title: string, content: string): Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }> {
    try {
      await this.memoryStore.ensureLayout();
      await this.memoryStore.addAdHocNote(title, content);
      return { ok: true, state: await this.getMemoryState() };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async deleteMemoryNote(fileName: string): Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }> {
    try {
      const ok = await this.memoryStore.deleteAdHocNote(fileName);
      if (!ok) return { ok: false, error: "未找到指定的记忆笔记。" };
      return { ok: true, state: await this.getMemoryState() };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async deleteMemorySummaryEntry(threadId: string): Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }> {
    try {
      const ok = await this.memoryStore.deleteStage1Output(threadId);
      if (!ok) return { ok: false, error: "未找到对应的会话记忆摘要。" };
      return { ok: true, state: await this.getMemoryState() };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async toggleSessionMemoryExcluded(sessionId: string, excluded: boolean): Promise<MemoryDashboardState> {
    await this.memoryStore.setSessionExcluded(sessionId, excluded);
    return this.getMemoryState();
  }

  async runMemoryPipelineNow(): Promise<{ ok: boolean; error?: string; message?: string; state?: MemoryDashboardState }> {
    try {
      await this.lifecycle;
      const res = await this.triggerMemoryPipeline(true);
      const state = await this.getMemoryState();
      return { ok: res.ok, message: res.message, ...(res.ok ? {} : { error: res.message }), state };
    } catch (error) {
      return { ok: false, error: messageOf(error), state: await this.getMemoryState() };
    }
  }

  async dismissMemoryError(): Promise<MemoryDashboardState> {
    await this.memoryStore.clearLastError();
    if (!this.closing) {
      this.push({ type: "memory_status_updated", status: this.memoryPipeline.getStatus() });
    }
    return this.getMemoryState();
  }

  async resetAllMemories(): Promise<{ ok: boolean; error?: string; state?: MemoryDashboardState }> {
    try {
      this.memoryPipeline.cancel();
      await this.memoryStore.resetAll();
      return { ok: true, state: await this.getMemoryState() };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }
}
