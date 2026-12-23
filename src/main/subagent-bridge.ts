import type {
  AttachmentItem, ChatContentBlock, ChatThinkingBlock, ChatToolCallBlock, HistoricalSubagentItem,
  HostPushEvent, SubagentBudgetSnapshot, SubagentFileArtifact, SubagentPreviewState, SubagentRecord,
  SubagentRoleInfo, SubagentUsage, SubagentWireEvent, ThinkingLevel,
} from "@shared/ipc";
import type { EventBus } from "./pi-loader";

const streamChannel = "hybrid-subagents:event";
const controlChannel = "hybrid-subagents:control";
const deltaIntervalMs = 33;
const controlTimeoutMs = 15_000;

// The extension's TS protocol is mirrored here so its source never enters the Electron bundle.
type StreamEvent = (Exclude<SubagentWireEvent, { type: "snapshot" | "status" }> | {
  type: "status";
  executionId?: string;
  agentId: string;
  status: SubagentRecord["status"];
  residency: SubagentRecord["residency"];
  turns: number;
  modelLabel?: string;
  externalSessionId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  runBudget?: SubagentRecord["runBudget"];
  error?: string;
}) & { timestamp: number };

type DeltaEvent = Extract<SubagentWireEvent, { delta: string }>;
type BudgetUpdate = {
  maxTotalTokens?: number;
  perRunWeightedTokens?: number;
  maxConcurrent?: number;
  maxAutoRenewals?: number;
};
export interface BridgeSpawnRequest {
  role: string;
  task: string;
  name?: string;
  async?: boolean;
  context?: "fresh" | "fork";
  sandbox?: "read-only" | "workspace-write";
  worktree?: boolean;
  worktreeBaseRef?: string;
  model?: string;
  thinking?: ThinkingLevel;
  cwd?: string;
  maxTurns?: number;
  checkRunBudget?: () => string | undefined;
  tokenBudget?: number;
  silentMailbox?: boolean;
}

type ControlRequest =
  | { action: "list" }
  | { action: "history"; cwd?: string; limit?: number }
  | { action: "adopt"; agentId: string; sessionTag?: string }
  | { action: "stop"; agentId: string; cleanupWorktree?: boolean }
  | { action: "spawn"; request: BridgeSpawnRequest }
  | {
    action: "send"; expectedExecutionId?: string;
    agentId: string;
    message: string;
    delivery?: "steer" | "followUp";
    sender?: "parent" | "user" | "scheduler";
    checkRunBudget?: () => string | undefined;
    tokenBudget?: number;
    attachments?: Array<{ name: string; path: string; isImage: boolean }>;
  }
  | { action: "inspect"; agentId: string; mode: "artifact" | "diff" | "files" }
  | { action: "roles"; cwd: string }
  | { action: "budget"; update?: BudgetUpdate };
type CostEstimator = (modelLabel: string | undefined, usage: SubagentUsage) => SubagentUsage;
type ControlResult = {
  ok: boolean;
  error?: string;
  agents?: SubagentRecord[];
  timelines?: Record<string, ChatContentBlock[]>;
  timeline?: ChatContentBlock[];
  roles?: Array<SubagentRoleInfo & { systemPrompt?: string }>;
  notes?: string[];
  record?: SubagentRecord;
  content?: string;
  fileArtifacts?: SubagentFileArtifact[];
  budget?: unknown;
  expertProtocol?: number;
};

function latestLine(text: string): string {
  const last = text.trimEnd();
  return last.slice(last.lastIndexOf("\n") + 1).trim().slice(-180);
}

function finishThinking(state: SubagentPreviewState, now: number): void {
  const last = state.blocks.at(-1);
  if (last?.kind === "thinking" && last.isStreaming) {
    last.isStreaming = false;
    last.endedAt = now;
  }
}

export class SubagentBridge {
  private readonly sessions = new Map<string, Map<string, SubagentPreviewState>>();
  private agents = new Map<string, SubagentPreviewState>();
  private readonly deltas = new Map<string, DeltaEvent>();
  private readonly pending = new Set<(result: ControlResult) => void>();
  private readonly runEndWaiters = new Map<string, Set<(record: SubagentRecord) => void>>();
  private readonly onStream: () => void;
  private deltaTimer?: NodeJS.Timeout;

  constructor(
    private readonly bus: EventBus,
    private readonly push: (event: HostPushEvent) => void,
    private readonly estimateCost?: CostEstimator,
  ) {
    this.onStream = bus.on(streamChannel, (data) => this.consume(data as StreamEvent));
  }

  private enrichUsage(modelLabel: string | undefined, usage: SubagentUsage): SubagentUsage {
    return this.estimateCost ? this.estimateCost(modelLabel, usage) : usage;
  }

  selectSession(id: string): void {
    this.flush();
    const agents = this.sessions.get(id) ?? new Map<string, SubagentPreviewState>();
    this.sessions.set(id, agents);
    this.agents = agents;
    this.emit({ type: "snapshot", agents: this.snapshot() });
  }

  retireSession(): void {
    this.flush();
    for (const finish of this.pending) finish({ ok: false, error: "The Pi session changed." });
    const now = Date.now();
    for (const state of this.agents.values()) {
      finishThinking(state, now);
      if (state.record.status === "running" || state.record.status === "queued") {
        state.record.status = "aborted";
        state.record.updatedAt = now;
        state.lastActivity = "Session closed";
        for (const block of state.blocks) {
          if (block.kind === "tool" && block.status === "running") {
            Object.assign(block, { status: "error", isError: true, endedAt: now });
          }
        }
      }
    }
  }

  forgetSession(id: string): void {
    this.sessions.delete(id);
  }

  dispose(): void {
    this.onStream();
    this.retireSession();
    this.sessions.clear();
  }

  snapshot(): SubagentPreviewState[] {
    this.flush();
    return structuredClone([...this.agents.values()]);
  }

  runningCount(): number {
    let count = 0;
    for (const { record } of this.agents.values()) {
      if (record.status === "running" || record.status === "queued") count += 1;
    }
    return count;
  }

  usage(): Pick<SubagentUsage, "totalTokens" | "costUsd" | "isEstimatedCost"> {
    const total = { totalTokens: 0, costUsd: 0, isEstimatedCost: false };
    for (const { record } of this.agents.values()) {
      const u = this.enrichUsage(record.modelLabel, record.usage);
      total.totalTokens += u.totalTokens;
      total.costUsd += u.costUsd;
      if (u.isEstimatedCost) total.isEstimatedCost = true;
    }
    return total;
  }

  async listSubagents(): Promise<SubagentPreviewState[]> {
    const result = await this.control({ action: "list" });
    for (const record of result.agents ?? []) {
      this.updateRecord(record, result.timelines?.[record.id]);
    }
    return this.snapshot();
  }

  async syncFromExtension(): Promise<SubagentPreviewState[]> {
    const agents = await this.listSubagents();
    this.emit({ type: "snapshot", agents });
    return agents;
  }

  async listHistoricalSubagents(cwd?: string, limit = 50): Promise<HistoricalSubagentItem[]> {
    const result = await this.control({ action: "history", cwd, limit });
    const raw = (result as { agents?: unknown[] }).agents ?? [];
    return raw
      .filter((item): item is HistoricalSubagentItem => Boolean(item && typeof item === "object" && "record" in item))
      .map((item) => ({
        ...item,
        record: {
          ...structuredClone(item.record),
          usage: this.enrichUsage(item.record.modelLabel, item.record.usage),
        },
      }));
  }

  async adoptHistoricalSubagent(agentId: string, sessionTag?: string): Promise<{ ok: boolean; agent?: SubagentPreviewState; error?: string }> {
    const result = await this.control({ action: "adopt", agentId, sessionTag });
    if (!result.ok || !result.record) {
      return { ok: false, error: result.error || "无法唤起历史子代理。" };
    }
    const state = this.updateRecord(result.record, result.timeline);
    this.emit({ type: "snapshot", agents: this.snapshot() });
    return { ok: true, agent: structuredClone(state) };
  }

  async spawnSubagent(request: BridgeSpawnRequest): Promise<{ ok: boolean; record?: SubagentRecord; error?: string }> {
    const { ok, record, error } = await this.control({ action: "spawn", request: { ...request, async: true } });
    if (record) this.updateRecord(record);
    return { ok, record, error };
  }

  getSubagentRecord(agentId: string): SubagentRecord | undefined {
    const state = this.agents.get(agentId);
    return state ? structuredClone(state.record) : undefined;
  }

  waitForSubagentRunEnd(agentId: string, signal?: AbortSignal): Promise<SubagentRecord> {
    const existing = this.agents.get(agentId)?.record;
    if (existing && existing.status !== "running" && existing.status !== "queued") {
      return Promise.resolve(structuredClone(existing));
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        const set = this.runEndWaiters.get(agentId);
        if (set) {
          set.delete(onEnd);
          if (set.size === 0) this.runEndWaiters.delete(agentId);
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const onEnd = (record: SubagentRecord) => {
        cleanup();
        resolve(structuredClone(record));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Aborted while waiting for subagent."));
      };
      let set = this.runEndWaiters.get(agentId);
      if (!set) {
        set = new Set();
        this.runEndWaiters.set(agentId, set);
      }
      set.add(onEnd);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  async stopSubagent(agentId: string, cleanupWorktree?: boolean) {
    const { ok, notes, error } = await this.control({ action: "stop", agentId, cleanupWorktree });
    return { ok, notes, error };
  }

  async sendToSubagent(
    agentId: string,
    message: string,
    delivery?: "steer" | "followUp",
    attachments?: AttachmentItem[],
    expectedExecutionId?: string,
    checkRunBudget?: () => string | undefined,
  ) {
    const cleanAttachments = attachments?.map((a) => ({ name: a.name, path: a.path, isImage: a.isImage }));
    const { ok, record, error } = await this.control({
      action: "send", expectedExecutionId,
      agentId,
      message,
      delivery,
      sender: expectedExecutionId ? "scheduler" : "user",
      checkRunBudget,
      attachments: cleanAttachments,
    });
    if (record) {
      const current = this.agents.get(agentId)?.record;
      // A status/delta can precede the control acknowledgement. The successful
      // compare-and-send, not the preview's activity timestamp, owns this transition.
      if (current && current.executionId === expectedExecutionId && record.executionId !== expectedExecutionId) {
        current.executionId = record.executionId;
        current.status = record.status;
        current.resultRef = undefined;
      }
      const ended = current && !["running", "queued"].includes(current.status);
      if (!current || (current.executionId === record.executionId && !(ended && ["running", "queued"].includes(record.status)))) this.updateRecord(record);
    }
    return { ok, error, executionId: record?.executionId };
  }

  async inspectSubagent(agentId: string, mode: "artifact" | "diff" | "files") {
    const { ok, content, fileArtifacts, error } = await this.control({ action: "inspect", agentId, mode });
    if (ok && fileArtifacts) {
      const state = this.agents.get(agentId);
      if (state) state.record.fileArtifacts = structuredClone(fileArtifacts);
    }
    return { ok, content, fileArtifacts, error };
  }

  async listSubagentRoles(cwd: string): Promise<SubagentRoleInfo[]> {
    const { roles } = await this.control({ action: "roles", cwd });
    return (roles ?? []).map(({ systemPrompt: _systemPrompt, ...role }) => role);
  }

  async getSubagentBudget(): Promise<SubagentBudgetSnapshot | null> {
    const { ok, budget } = await this.control({ action: "budget" });
    return ok && budget && typeof budget === "object" ? (budget as SubagentBudgetSnapshot) : null;
  }

  async checkExpertSupport(version = 3): Promise<void> {
    // The read-only budget query is answered even by older extensions.
    const result = await this.control({ action: "budget" });
    if (!result.ok) throw Error("子代理扩展未就绪，请检查扩展加载状态并重启 Euler。");
    if (!result.expertProtocol || result.expertProtocol < version) {
      throw Error("子代理扩展版本不匹配，无法保存独立审查原文。请使用与当前 Euler 同版本的扩展，重启后继续原计划。");
    }
  }

  async updateSubagentBudget(update: BudgetUpdate) {
    const { ok, budget, error } = await this.control({ action: "budget", update });
    return { ok, budget: budget as SubagentBudgetSnapshot | undefined, error };
  }

  private control(request: ControlRequest): Promise<ControlResult> {
    return new Promise((resolve) => {
      const finish = (result: ControlResult) => {
        if (!this.pending.delete(finish)) return;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, error: "The subagent extension did not respond within 15 seconds." }), controlTimeoutMs);
      this.pending.add(finish);
      try {
        this.bus.emit(controlChannel, { ...request, reply: finish });
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  private updateRecord(record: SubagentRecord, restoredTimeline?: ChatContentBlock[]): SubagentPreviewState {
    const enriched: SubagentRecord = {
      ...structuredClone(record),
      usage: this.enrichUsage(record.modelLabel, record.usage),
    };
    const state = this.agents.get(record.id);
    if (state) {
      if (enriched.updatedAt >= state.record.updatedAt ||
          (enriched.executionId && enriched.executionId === state.record.executionId &&
           ["running", "queued"].includes(state.record.status) && !["running", "queued"].includes(enriched.status))) state.record = enriched;
      if (state.blocks.length === 0 && restoredTimeline && restoredTimeline.length > 0) {
        state.blocks = structuredClone(restoredTimeline);
      }
      return state;
    }
    const added: SubagentPreviewState = {
      record: enriched,
      blocks: restoredTimeline ? structuredClone(restoredTimeline) : [],
      lastActivity: enriched.lastSummary || enriched.status,
    };
    this.agents.set(record.id, added);
    return added;
  }

  private emit(event: SubagentWireEvent): void {
    this.push({ type: "subagent_event", event });
  }

  private flush(): void {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    const batch = [...this.deltas.values()];
    this.deltas.clear();
    for (const event of batch) this.emit(event);
  }

  private enqueue(event: DeltaEvent): void {
    if (!event.delta) return;
    const id = "itemId" in event ? event.itemId : event.callId;
    const key = JSON.stringify([event.type, event.agentId, id]);
    const pending = this.deltas.get(key);
    if (pending) pending.delta += event.delta;
    else this.deltas.set(key, { ...event });
    this.deltaTimer ??= setTimeout(() => this.flush(), deltaIntervalMs);
  }

  private consume(event: StreamEvent): void {
    if (!event || typeof event.agentId !== "string") return;
    const { timestamp, ...wire } = event;
    const known = this.agents.get(wire.agentId)?.record;
    // Never release a waiter for the new round with a previous round's result.
    if (wire.type === "status" && wire.executionId && known?.executionId && wire.executionId !== known.executionId &&
        (wire.status !== "queued" || timestamp < known.updatedAt)) return;
    if (known?.executionId && wire.type === "run_end" && wire.record.executionId !== known.executionId) return;
    if (wire.type!=="status" && wire.type!=="agent_spawned" && wire.executionId && known?.executionId &&
        known.executionId!==wire.executionId) return;
    if (wire.type === "agent_spawned" || wire.type === "run_end") {
      this.flush();
      const state = this.updateRecord(wire.record);
      if (wire.type === "run_end") {
        finishThinking(state, timestamp);
        state.lastActivity = wire.record.lastError || latestLine(wire.record.lastSummary) || wire.record.status;
        const waiters = this.runEndWaiters.get(wire.agentId);
        if (waiters) {
          this.runEndWaiters.delete(wire.agentId);
          for (const done of waiters) done(state.record);
        }
      }
      this.emit({ ...wire, record: structuredClone(state.record) });
      return;
    }
    const state = this.agents.get(wire.agentId);
    if (!state) return;

    const { record, blocks } = state;
    record.updatedAt = timestamp;
    if (wire.type === "thinking_delta" || wire.type === "text_delta") {
      if (wire.type === "text_delta") finishThinking(state, timestamp);
      const kind = wire.type === "thinking_delta" ? "thinking" : "text";
      let block = blocks.findLast((entry) => entry.kind === kind && entry.id === wire.itemId);
      if (!block) {
        block = kind === "thinking"
          ? { kind, id: wire.itemId, text: "", isStreaming: true, startedAt: timestamp } satisfies ChatThinkingBlock
          : { kind, id: wire.itemId, text: "" };
        Object.assign(block,{executionId:wire.executionId});
        blocks.push(block);
      }
      if (block.kind !== "tool") {
        block.text += wire.delta;
        state.lastActivity = latestLine(block.text) || state.lastActivity;
      }
      this.enqueue(wire);
      return;
    }
    if (wire.type === "tool_output_delta") {
      const block = blocks.findLast((entry): entry is ChatToolCallBlock => entry.kind === "tool" && entry.callId === wire.callId);
      if (block) {
        // Pi's in-process tools send partial results, which can contain all output so far.
        if (record.runner === "in-process" && wire.delta.startsWith(block.output)) wire.delta = wire.delta.slice(block.output.length);
        block.output += wire.delta;
        state.lastActivity = latestLine(block.output) || state.lastActivity;
      }
      this.enqueue(wire);
      return;
    }

    this.flush();
    switch (wire.type) {
      case "status": {
        const patch: Partial<SubagentRecord> = {
          executionId: wire.executionId ?? record.executionId, status: wire.status, residency: wire.residency, turns: wire.turns, updatedAt: timestamp,
          modelLabel: wire.modelLabel ?? record.modelLabel, externalSessionId: wire.externalSessionId ?? record.externalSessionId,
          worktreePath: wire.worktreePath ?? record.worktreePath, worktreeBranch: wire.worktreeBranch ?? record.worktreeBranch,
          runBudget: wire.runBudget ?? record.runBudget,
          lastError: wire.error,
        };
        Object.assign(record, patch);
        if (record.status !== "running") finishThinking(state, timestamp);
        state.lastActivity = wire.error || (record.status === "running" ? state.lastActivity : record.status);
        this.emit({ type: "status", agentId: wire.agentId, patch, lastActivity: state.lastActivity });
        return;
      }
      case "turn_start":
        finishThinking(state, timestamp);
        record.turns = wire.turn;
        state.lastActivity = `Turn ${wire.turn}`;
        break;
      case "user_message":
        finishThinking(state, timestamp);
        if (!blocks.some((b) => b.kind === "user_message" && b.id === wire.itemId)) {
          blocks.push({
            kind: "user_message", executionId:wire.executionId,
            id: wire.itemId,
            text: wire.text,
            sender: wire.sender,
            delivery: wire.delivery,
            attachments: wire.attachments,
            timestamp,
          });
        }
        state.lastActivity = latestLine(wire.text) || "已发送消息";
        this.emit({ ...wire, timestamp });
        return;
      case "tool_start": {
        finishThinking(state, timestamp);
        const existing = blocks.findLast((entry): entry is ChatToolCallBlock => entry.kind === "tool" && entry.callId === wire.callId);
        if (existing) {
          existing.toolName = wire.toolName;
          existing.args = wire.args;
        } else {
          blocks.push({ executionId:wire.executionId,kind: "tool", callId: wire.callId, toolName: wire.toolName, args: wire.args, output: "", isError: false, status: "running", startedAt: timestamp });
        }
        state.lastActivity = wire.toolName;
        break;
      }
      case "tool_end": {
        const block = blocks.findLast((entry): entry is ChatToolCallBlock => entry.kind === "tool" && entry.callId === wire.callId);
        if (block) {
          wire.result = block.output.startsWith(wire.result) ? block.output : wire.result;
          Object.assign(block, {
            output: wire.result,
            status: wire.isError ? "error" : "done",
            isError: wire.isError,
            endedAt: timestamp,
            ...(wire.images?.length ? { images: wire.images } : {}),
          });
        }
        state.lastActivity = latestLine(wire.result) || wire.toolName;
        break;
      }
      case "usage": {
        const enriched = this.enrichUsage(record.modelLabel, structuredClone(wire.usage));
        record.usage = enriched;
        this.emit({ type: "usage", agentId: wire.agentId, usage: enriched });
        return;
      }
      case "supervisor_note":
        record.supervisorNotes.push(wire.note);
        state.lastActivity = latestLine(wire.note.message);
        break;
      case "error":
        record.lastError = wire.error;
        state.lastActivity = wire.error;
        break;
    }
    this.emit(wire);
  }
}
