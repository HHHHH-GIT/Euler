type ProgressGuard = {
  policy?: number;
  scope?:string[];
  observe?:(name:string,args:unknown,result:string)=>void;
  guidance?:()=>string|null;
};
import { guardRequestSize, imageContextExtension, installImageReadCache, SESSION_IMAGE_TOOL } from "./image-context.ts";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { readAgentArtifactSlice, truncateInlineOutput, writeAgentArtifact } from "./artifacts.ts";
import { BudgetLedger, buildTransientBudgetNudge } from "./budget.ts";
import { closeAllExternalWorkers, closeExternalWorker, runExternalCliSubagent } from "./external-cli.ts";
import {
	findHistoricalSubagent,
	listAllHistoricalSubagents,
	loadAgentTimeline,
	loadBudgetPreferences,
	loadSessionFleetState,
	saveAgentTimeline,
	saveBudgetPreferences,
	saveFleetState,
} from "./history.ts";
import { CHILD_MEMORY_READ_TOOLS, CONTACT_SUPERVISOR_TOOL, createChildGuardExtension, isChildMemoryReadEnabled, resolveChildTools } from "./policy.ts";
import { discoverRoles } from "./roles.ts";
import {
	computeWeightedTokens, createDefaultConfig, emptyUsage, isPathInside, physicalPath,
	resolveNonCStorageBase, resolveStoragePath, SUBAGENT_STREAM_EVENT,
	type AgentRecord, type ContextMode, type HistoricalSubagentEntry, type PersistedTimelineBlock,
	type RoleProfile, type SandboxMode, type SubagentAttachmentMeta, type SubagentControlRequest,
	type SubagentStreamEvent, type UsageTotals,
} from "./types.ts";
import {
	captureGitStatusSnapshot, collectSubagentFileArtifacts, createIsolatedWorktree,
	getGitDiffText, removeIsolatedWorktree, runPostWriteWatchdog, runReadOnlyDeltaWatchdog,
	type GitStatusFingerprint,
} from "./worktree.ts";

const SYSTEM_TOOLS = new Set(["spawn_agent", "send_agent", "wait_agent", "list_agents", "stop_agent", "inspect_agent", CONTACT_SUPERVISOR_TOOL]);
const MAILBOX = "subagent-mailbox";
export const UNLIMITED_BUDGET_SAFETY_TURN_CAP = 200;

export function resolveEffectiveTurnCap(options: {
	explicitMaxTurns?: number;
	roleMaxTurns: number;
	runBudgetLimit: number;
	sessionMaxTokens: number;
}): number {
	if (options.explicitMaxTurns !== undefined && Number.isSafeInteger(options.explicitMaxTurns) && options.explicitMaxTurns > 0) {
		return options.explicitMaxTurns;
	}
	if (Number.isSafeInteger(options.roleMaxTurns) && options.roleMaxTurns > 0) {
		return options.roleMaxTurns;
	}
	if (options.runBudgetLimit > 0 || options.sessionMaxTokens > 0) {
		return 0;
	}
	return UNLIMITED_BUDGET_SAFETY_TURN_CAP;
}

class BudgetPauseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BudgetPauseError";
	}
}

function formatCompactTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
	return String(Math.round(n));
}

type SessionModel = ExtensionContext["model"];
type Delivery = "followUp" | "steer";

interface ChildRun {
	checkRunBudget?: () => string | undefined;
	controller: AbortController;
	ready: Promise<void>;
	started: () => void;
	done: Promise<void>;
	background: boolean;
	waiters: number;
	runBudgetLimit: number;
	runWeightedUsed: number;
	runTurns: number;
	runMaxTurns: number;
	turnLimitReached: boolean;
	softHandoffTriggered: boolean;
	handoffTurnCompleted: boolean;
	budgetPaused: boolean;
	budgetPauseReason?: string;
	preRunGitSnapshot?: Map<string, GitStatusFingerprint>;
	lastAssistant?: AssistantMessage;
	hasAssistantText?: boolean;
	limitError?: string;
}

interface ManagedChild {
	waitingForReply?: boolean;
	record: AgentRecord;
	role: RoleProfile;
	session?: AgentSession;
	unsubscribe?: () => void;
	run?: ChildRun;
	stopping: boolean;
	toolTrace: string[];
	touchedFiles: Set<string>;
	timeline: PersistedTimelineBlock[];
	resolvedTools: string[];
	modelSpec?: string;
	parentModel: SessionModel;
	thinking?: ThinkingLevel;
	maxTurns: number;
	autoRenewals: number;
	silentMailbox?: boolean;
}

export interface SpawnRequest {
	role: string;
	task: string;
	name?: string;
	async?: boolean;
	context?: ContextMode;
	sandbox?: SandboxMode;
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

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const active = (child: ManagedChild) => child.run !== undefined;

function resolveModel(runtime: ModelRuntime, spec: string | undefined, fallback: SessionModel): SessionModel {
	if (!spec) return fallback;
	const requested = spec.trim();
	if (!requested || /^(?:default|inherit|auto|none|null)$/i.test(requested)) return fallback;
	const slash = requested.indexOf("/");
	const exact = slash >= 0 ? runtime.getModel(requested.slice(0, slash), requested.slice(slash + 1)) : undefined;
	if (exact) return exact;

	const query = requested.toLowerCase();
	const models = runtime.getModels();
	const exactMatches = models.filter((model) => [model.id, `${model.provider}/${model.id}`].some((id) => id.toLowerCase() === query));
	const matches = exactMatches.length > 0 ? exactMatches :
		models.filter((model) => `${model.provider}/${model.id}`.toLowerCase().includes(query));
	if (matches.length === 1) return matches[0];
	throw new Error(matches.length > 1 ? `Ambiguous model "${spec}". Use provider/model-id.` : `Unknown model "${spec}".`);
}

export class HybridSubagentManager {
	readonly config = createDefaultConfig();
	readonly budget = new BudgetLedger(this.config.budget);

	private readonly children = new Map<string, ManagedChild>();
	private readonly waitListeners = new Set<() => void>();
	private readonly modelInit = new AbortController();
	private modelRuntime?: Promise<ModelRuntime>;
	private parentCtx?: ExtensionContext;
	private parentSessionId = "";
	private parentSessionTag = "session";
	private evictTimer?: NodeJS.Timeout;
	private closing = false;

	constructor(private readonly pi: ExtensionAPI) {
		const saved = loadBudgetPreferences(resolveNonCStorageBase());
		if (Object.keys(saved).length > 0) {
			try {
				this.budget.updateLimits(saved);
			} catch {
				// Ignore corrupted saved budget values
			}
		}
	}

	updateBudgetLimits(partial: Parameters<BudgetLedger["updateLimits"]>[0]): void {
		this.budget.updateLimits(partial);
		saveBudgetPreferences(resolveNonCStorageBase(), this.budget.getConfig());
		this.refreshFleetWidget();
	}

	private syncRunBudget(child: ManagedChild, run = child.run): void {
		const cfg = this.budget.getConfig();
		const limit = run ? run.runBudgetLimit : (child.record.runBudget?.limit ?? cfg.perRunWeightedTokens);
		const used = run ? Math.max(0, Math.round(run.runWeightedUsed)) : (child.record.runBudget?.used ?? 0);
		const remainingPct = limit > 0
			? Math.max(0, Math.min(100, Math.round(((limit - used) / limit) * 100)))
			: 100;
		child.record.runBudget = {
			limit,
			used,
			remainingPct,
			softHandoffTriggered: run ? run.softHandoffTriggered : Boolean(child.record.runBudget?.softHandoffTriggered),
			paused: run ? run.budgetPaused : child.record.status === "budget_paused",
			autoRenewals: child.autoRenewals,
			maxAutoRenewals: cfg.maxAutoRenewals,
		};
	}

	private recordTimelineEvent(child: ManagedChild, event: SubagentStreamEvent): void {
		const blocks = child.timeline;
		const closeStreamingThinking = (ts: number) => {
			for (let i = blocks.length - 1; i >= 0; i--) {
				const b = blocks[i];
				if (b.kind === "thinking" && b.isStreaming) {
					b.isStreaming = false;
					b.endedAt = b.endedAt ?? ts;
				}
			}
		};
		switch (event.type) {
			case "user_message":
				closeStreamingThinking(event.timestamp);
				if (!blocks.some((b) => b.kind === "user_message" && b.id === event.itemId)) {
					blocks.push({
						kind: "user_message",
						id: event.itemId,
						text: event.text,
						sender: event.sender,
						delivery: event.delivery,
						attachments: event.attachments,
						timestamp: event.timestamp,
					});
				}
				break;
			case "thinking_delta": {
				const last = blocks.findLast((b) => b.kind === "thinking" && b.id === event.itemId);
				if (last && last.kind === "thinking") {
					last.text += event.delta;
				} else {
					blocks.push({
						kind: "thinking",
						id: event.itemId,
						text: event.delta,
						isStreaming: true,
						startedAt: event.timestamp,
					});
				}
				break;
			}
			case "text_delta": {
				closeStreamingThinking(event.timestamp);
				const last = blocks.findLast((b) => b.kind === "text" && b.id === event.itemId);
				if (last && last.kind === "text") {
					last.text += event.delta;
				} else {
					blocks.push({ kind: "text", id: event.itemId, text: event.delta });
				}
				break;
			}
			case "tool_start": {
				closeStreamingThinking(event.timestamp);
				const existing = blocks.findLast((b) => b.kind === "tool" && b.callId === event.callId);
				if (existing && existing.kind === "tool") {
					existing.toolName = event.toolName;
					existing.args = event.args;
				} else {
					blocks.push({
						kind: "tool",
						callId: event.callId,
						toolName: event.toolName,
						args: event.args,
						output: "",
						isError: false,
						status: "running",
						startedAt: event.timestamp,
					});
				}
				break;
			}
			case "tool_output_delta": {
				const existing = blocks.findLast((b) => b.kind === "tool" && b.callId === event.callId);
				if (existing && existing.kind === "tool") {
					let delta = event.delta;
					if (child.record.runner === "in-process" && delta.startsWith(existing.output)) {
						delta = delta.slice(existing.output.length);
					}
					existing.output = (existing.output + delta).slice(0, 8_000);
				}
				break;
			}
			case "tool_end": {
				const existing = blocks.findLast((b) => b.kind === "tool" && b.callId === event.callId);
				if (existing && existing.kind === "tool") {
					existing.output = (existing.output.startsWith(event.result) ? existing.output : event.result).slice(0, 8_000);
					existing.isError = event.isError;
					existing.status = event.isError ? "error" : "done";
					existing.endedAt = event.timestamp;
					if (event.images?.length) existing.images = event.images;
				}
				break;
			}
			case "run_end":
				closeStreamingThinking(event.timestamp);
				break;
		}
	}

	private serializeChild(child: ManagedChild): HistoricalSubagentEntry {
		return {
			record: this.snapshot(child),
			parentSessionTag: this.parentSessionTag,
			parentSessionId: this.parentSessionId || undefined,
			modelSpec: child.modelSpec,
			thinking: child.thinking,
			maxTurns: child.maxTurns,
			resolvedTools: [...child.resolvedTools],
			toolTrace: child.toolTrace.slice(-120),
			touchedFiles: [...child.touchedFiles],
			autoRenewals: child.autoRenewals,
		};
	}

	private persistFleet(): void {
		if (!this.parentSessionTag) return;
		const entries = [...this.children.values()].map((c) => this.serializeChild(c));
		saveFleetState(this.config.artifactsDir, this.parentSessionTag, this.parentSessionId, entries);
	}

	private persistChild(child: ManagedChild): void {
		saveAgentTimeline(this.config.artifactsDir, this.parentSessionTag, child.record.id, child.timeline);
		this.persistFleet();
	}

	private buildChildFromHistory(entry: HistoricalSubagentEntry, ctx?: ExtensionContext): ManagedChild {
		const record = structuredClone(entry.record);
		if (record.status === "running" || record.status === "queued") {
			record.status = "aborted";
			record.completedAt ??= record.updatedAt;
		}
		record.residency = record.runner === "in-process" ? "evicted" : "external";
		record.restoredFromHistory = true;
		record.originSessionTag ??= entry.parentSessionTag;
		record.usage = {
			...emptyUsage(),
			...record.usage,
			weightedTokens: record.usage?.weightedTokens ?? computeWeightedTokens(record.usage ?? {}),
		};

		const rolesCwd = fs.statSync(record.cwd, { throwIfNoEntry: false })?.isDirectory()
			? record.cwd
			: (ctx?.cwd ?? process.cwd());
		const roles = this.getRoles(rolesCwd);
		const matchedRole = roles.get(record.role.toLowerCase());
		const role: RoleProfile = matchedRole ?? {
			name: record.role,
			description: `Restored historical role (${record.role})`,
			sandbox: record.sandbox,
			context: record.contextMode,
			runner: record.runner,
			maxTurns: entry.maxTurns ?? 0,
			systemPrompt: "Continue the assigned task cleanly and report evidence to the parent.",
			sourcePath: record.artifactPath,
			sourceScope: "builtin",
		};

		const timeline = loadAgentTimeline(
			this.config.artifactsDir,
			entry.parentSessionTag || this.parentSessionTag,
			record.id,
			record,
		);
		const resolvedTools = entry.resolvedTools?.length
			? [...entry.resolvedTools]
			: resolveChildTools({
				sandbox: record.sandbox,
				roleTools: role.tools,
				parentActiveTools: this.pi.getActiveTools(),
			});

		const child: ManagedChild = {
			record,
			role,
			stopping: false,
			toolTrace: [...(entry.toolTrace ?? [])],
			touchedFiles: new Set(entry.touchedFiles ?? []),
			timeline,
			resolvedTools,
			modelSpec: entry.modelSpec ?? (record.modelLabel && record.modelLabel !== record.runner ? record.modelLabel : undefined),
			parentModel: ctx?.model ?? this.parentCtx?.model,
			thinking: entry.thinking ?? role.thinking,
			maxTurns: typeof entry.maxTurns === "number" && Number.isSafeInteger(entry.maxTurns) && entry.maxTurns >= 0 ? entry.maxTurns : role.maxTurns,
			autoRenewals: entry.autoRenewals ?? 0,
			silentMailbox: record.managedByHpd,
		};
		this.syncRunBudget(child);
		return child;
	}

	private restoreSessionHistory(ctx: ExtensionContext): void {
		const entries = loadSessionFleetState(this.config.artifactsDir, this.parentSessionTag, this.parentSessionId);
		for (const entry of entries) {
			if (this.children.has(entry.record.id)) continue;
			const child = this.buildChildFromHistory(entry, ctx);
			this.children.set(child.record.id, child);
		}
	}

	listHistoricalAgents(options?: { cwd?: string; limit?: number }): HistoricalSubagentEntry[] {
		const excludeIds = new Set(this.children.keys());
		return listAllHistoricalSubagents(this.config.artifactsDir, {
			excludeIds,
			cwd: options?.cwd,
			limit: options?.limit ?? 50,
		});
	}

	adoptHistoricalAgent(agentId: string, sessionTag?: string): { record: AgentRecord; timeline: PersistedTimelineBlock[] } {
		const existing = this.children.get(agentId);
		if (existing) {
			return { record: this.snapshot(existing), timeline: structuredClone(existing.timeline) };
		}
		const found = findHistoricalSubagent(this.config.artifactsDir, agentId, sessionTag);
		if (!found) throw new Error(`Historical subagent "${agentId}" not found.`);
		const child = this.buildChildFromHistory(found, this.parentCtx);
		this.children.set(child.record.id, child);
		this.persistChild(child);
		const snap = this.snapshot(child);
		this.emitStream({ type: "agent_spawned", agentId: snap.id, timestamp: Date.now(), record: snap });
		this.refreshFleetWidget();
		return { record: snap, timeline: structuredClone(child.timeline) };
	}

	private emitStream(event: SubagentStreamEvent): void {
		const child = this.children.get(event.agentId);
		if (child) {
      event.executionId ??= child.record.executionId;
      const index=child.timeline.length;
      this.recordTimelineEvent(child, event);
      for (let i=index;i<child.timeline.length;i++) child.timeline[i].executionId=event.executionId;
      if (event.type==="tool_end") {
        const tool=child.timeline.findLast(b=>b.kind==="tool" && b.callId===event.callId);
        (child.run?.checkRunBudget as ProgressGuard|undefined)?.observe?.(event.toolName,tool?.kind==="tool"?tool.args:null,event.result);
      }
    }
		if (this.closing) return;
		try {
			this.pi.events.emit(SUBAGENT_STREAM_EVENT, event);
		} catch {
			// Ignore listener errors so subagent execution is never disrupted.
		}
	}

	private emitStatus(child: ManagedChild): void {
		const r = child.record;
		this.emitStream({
			type: "status",
			executionId: r.executionId,
			agentId: r.id,
			timestamp: Date.now(),
			status: r.status,
			residency: r.residency,
			turns: r.turns,
			modelLabel: r.modelLabel,
			externalSessionId: r.externalSessionId,
			worktreePath: r.worktreePath,
			worktreeBranch: r.worktreeBranch,
			runBudget: r.runBudget ? { ...r.runBudget } : undefined,
			error: r.lastError,
		});
	}

	async handleControl(req: SubagentControlRequest): Promise<void> {
		try {
			switch (req.action) {
				case "list": {
					const timelines: Record<string, PersistedTimelineBlock[]> = {};
					for (const [id, child] of this.children.entries()) {
						timelines[id] = structuredClone(child.timeline);
					}
					req.reply({ ok: true, agents: this.listAgents(), timelines, budget: this.budget.snapshot() });
					return;
				}
				case "history": {
					const agents = this.listHistoricalAgents({ cwd: req.cwd, limit: req.limit });
					req.reply({ ok: true, agents });
					return;
				}
				case "adopt": {
					const adopted = this.adoptHistoricalAgent(req.agentId, req.sessionTag);
					req.reply({ ok: true, record: adopted.record, timeline: adopted.timeline });
					return;
				}
				case "stop": {
					const notes = await this.stop({ agent: req.agentId, all: req.all, cleanupWorktree: req.cleanupWorktree });
					req.reply({ ok: true, notes });
					return;
				}
				case "send": {
					const record = await this.send({
						expectedExecutionId: req.expectedExecutionId,
						agent: req.agentId,
						message: req.message,
						delivery: req.delivery,
						sender: req.sender ?? "user",
						checkRunBudget: req.checkRunBudget,
						tokenBudget: req.tokenBudget,
						maxTurns: req.maxTurns,
						attachments: req.attachments,
						async: true,
					});
					req.reply({ ok: true, record });
					return;
				}
				case "inspect": {
					if (req.mode === "files") {
						const child = this.findChild(req.agentId);
						const artifacts = collectSubagentFileArtifacts(
							child.record.cwd,
							child.touchedFiles,
							Boolean(child.record.worktreePath),
						);
						child.record.fileArtifacts = artifacts;
						req.reply({ ok: true, fileArtifacts: artifacts });
						return;
					}
					const content = this.inspectAgent(req.agentId, req.mode === "diff" ? "diff" : "artifact", req.startLine ?? 1, req.maxLines ?? 400);
					req.reply({ ok: true, content });
					return;
				}
				case "roles": {
					const roles = [...this.getRoles(req.cwd).values()];
					req.reply({ ok: true, roles });
					return;
				}
				case "spawn": {
					if (!this.parentCtx) {
						throw new Error("Parent session context is not ready yet.");
					}
					const record = await this.spawn(
						{
							...req.request,
							async: req.request.async !== false,
						},
						this.parentCtx,
					);
					req.reply({ ok: true, record });
					return;
				}
				case "budget": {
					if (req.update) {
						this.updateBudgetLimits(req.update);
					}
					req.reply({ ok: true, budget: this.budget.snapshot(), expertProtocol: 5 });
					return;
				}
			}
		} catch (error) {
			req.reply({ ok: false, error: errorMessage(error) });
		}
	}

	attachParentContext(ctx: ExtensionContext): void {
		if (this.closing) return;
		const nextSessionId = ctx.sessionManager.getSessionId();
		const nextTag = nextSessionId.replace(/[^a-z0-9_-]/gi, "_").slice(0, 12) || "session";
		const switched = Boolean(this.parentSessionId && this.parentSessionId !== nextSessionId);
		this.parentCtx = ctx;
		this.parentSessionId = nextSessionId;
		this.parentSessionTag = nextTag;
		if (switched) {
			this.children.clear();
		}
		this.restoreSessionHistory(ctx);
		if (!this.evictTimer) {
			this.evictTimer = setInterval(() => this.evictIdleResidents(), 30_000);
			this.evictTimer.unref();
		}
		this.refreshFleetWidget();
	}

	getRoles(cwd = this.parentCtx?.cwd ?? process.cwd()): Map<string, RoleProfile> {
		const ctx = this.parentCtx;
		return discoverRoles(cwd, Boolean(ctx?.isProjectTrusted() && isPathInside(physicalPath(ctx.cwd), physicalPath(cwd))));
	}

	private getModelRuntime(agentDir: string): Promise<ModelRuntime> {
		this.modelRuntime ??= ModelRuntime.create({
			authPath: resolveStoragePath(path.join(agentDir, "auth.json"), agentDir),
			modelsPath: resolveStoragePath(path.join(agentDir, "models.json"), agentDir),
			modelsStorePath: resolveStoragePath(path.join(agentDir, "models-store.json"), agentDir),
			signal: this.modelInit.signal,
		}).catch((error: unknown) => {
			this.modelRuntime = undefined;
			throw error;
		});
		return this.modelRuntime;
	}

	private findChild(idOrName: string): ManagedChild {
		const key = idOrName.trim().toLowerCase();
		if (!key) throw new Error("An agent ID or name is required.");
		const children = [...this.children.values()];
		const exact = children.find(({ record }) => record.id === key || record.name === key);
		if (exact) return exact;
		const matches = children.filter(({ record }) => record.id.startsWith(key));
		if (matches.length === 1) return matches[0];
		throw new Error(matches.length > 1 ? `Ambiguous agent ID prefix "${key}".` : `Unknown agent "${idOrName}".`);
	}

	private createForkedSession(cwd: string, sessionsDir: string, ctx: ExtensionContext): string | undefined {
		const branch = ctx.sessionManager.getBranch();
		if (branch.length === 0) return undefined;
		const { entries } = buildSessionProjection(branch);
		const messages = entries.flatMap((entry) => entry.messages);
		const results = new Set(messages.flatMap((message) =>
			message.role === "toolResult" && !SYSTEM_TOOLS.has(message.toolName) ? [message.toolCallId] : []));
		const calls = new Set<string>();
		const kept: SessionEntry[] = [];
		let parentId: string | null = null;
		for (const { sourceEntry, messages: projected } of entries) {
			const message = projected[0];
			let entry: SessionEntry;
			switch (sourceEntry.type) {
				case "message": {
					if (!message || message.role === "system") continue;
					if (message.role === "assistant") {
						const content = message.content.filter((part) => {
							if (part.type !== "toolCall") return true;
							if (SYSTEM_TOOLS.has(part.name) || !results.has(part.id)) return false;
							calls.add(part.id);
							return true;
						});
						if (content.length === 0) continue;
						entry = { ...sourceEntry, message: { ...message, content } };
					} else {
						if (message.role === "toolResult" && !calls.has(message.toolCallId)) continue;
						entry = { ...sourceEntry, message };
					}
					break;
				}
				case "custom_message":
					if (!message || message.role !== "custom" || /^(subagent-|hybrid-subagent)/.test(sourceEntry.customType)) continue;
					entry = { ...sourceEntry, content: message.content };
					break;
				case "compaction":
					if (!message) continue;
					// Pi projects the checkpoint first and then the retained messages.
					// In the linearized fork the retained messages already follow it.
					entry = { ...sourceEntry, firstKeptEntryId: sourceEntry.id, systemMessage: undefined };
					break;
				case "branch_summary":
					if (!message) continue;
					entry = sourceEntry;
					break;
				default:
					continue;
			}
			kept.push({ ...entry, parentId });
			parentId = entry.id;
		}
		if (kept.length === 0) return undefined;

		const destination = SessionManager.create(cwd, sessionsDir, { parentSession: ctx.sessionManager.getSessionFile() });
		const filename = destination.getSessionFile();
		const header = destination.getHeader();
		if (!filename || !header) throw new Error("Pi did not allocate a fork session file.");
		const target = resolveStoragePath(filename, sessionsDir);
		fs.writeFileSync(target, [header, ...kept].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { encoding: "utf8", flag: "wx" });
		return target;
	}

	private publish(content: string): void {
		if (this.closing) return;
		try {
			this.pi.sendMessage({ customType: MAILBOX, content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		} catch {
			// Session replacement can invalidate the parent extension context.
		}
	}

	refreshFleetWidget(): void {
		const ctx = this.parentCtx;
		if (ctx?.mode !== "tui") return;
		const children = [...this.children.values()];
		const running = children.filter(active).length;
		try {
			if (this.closing || children.length === 0) {
				ctx.ui.setWidget("hybrid-subagents", undefined);
				ctx.ui.setStatus("hybrid-subagents", undefined);
				return;
			}
			const records = children.sort((a, b) => Number(active(b)) - Number(active(a)) || b.record.updatedAt - a.record.updatedAt);
			ctx.ui.setWidget("hybrid-subagents", [
				`Subagents ${running}/${children.length} active · ${this.budget.formatShort()}`,
				...records.slice(0, 5).map(({ record }) =>
					`${record.name} · ${record.role} · ${record.status}/${record.residency} · ${record.turns} turns${record.watchdog?.clean === false ? " · watchdog warning" : ""}`),
			], { placement: "belowEditor" });
			ctx.ui.setStatus("hybrid-subagents", `agents ${running}/${children.length}`);
		} catch {
			// The TUI can already be detached while a background run settles.
		}
	}

	private addUsage(child: ManagedChild, delta: UsageTotals): void {
		const totals = child.record.usage;
		totals.inputTokens += delta.inputTokens;
		totals.outputTokens += delta.outputTokens;
		totals.cacheReadTokens += delta.cacheReadTokens;
		totals.cacheWriteTokens += delta.cacheWriteTokens;
		totals.totalTokens += delta.totalTokens;
		const weightedDelta = delta.weightedTokens ?? computeWeightedTokens(delta);
		totals.weightedTokens = (totals.weightedTokens ?? 0) + weightedDelta;
		totals.costUsd += delta.costUsd;
		if (delta.lastContextTokens !== undefined && delta.lastContextTokens > 0) {
			totals.lastContextTokens = delta.lastContextTokens;
		}
		this.budget.addUsageDelta({ ...delta, weightedTokens: weightedDelta });
	}

	private recordTouchedFiles(child: ManagedChild, toolName: string, args: unknown): void {
		if (!args || typeof args !== "object") return;
		const lower = toolName.toLowerCase();
		const a = args as Record<string, unknown>;
		const add = (raw: unknown) => {
			if (typeof raw !== "string" || !raw.trim()) return;
			const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(child.record.cwd, raw);
			child.touchedFiles.add(resolved);
		};
		if (lower === "write" || lower === "edit" || lower === "notebookedit" || lower === "multiedit") {
			add(a.path);
			add(a.file_path);
			add(a.notebook_path);
		} else if (lower === "filechange" || lower === "apply_patch") {
			if (Array.isArray(a.paths)) for (const p of a.paths) add(p);
			if (Array.isArray(a.changes)) {
				for (const ch of a.changes) {
					if (ch && typeof ch === "object") add((ch as Record<string, unknown>).path);
				}
			}
		}
	}

	private limitReason(_child: ManagedChild): string | undefined {
		// Per-run turn limits are reset to 0 on every fresh/resumed run inside ChildRun,
		// so lifetime record.turns no longer blocks resuming a subagent.
		return this.budget.checkUsageBudget().reason;
	}

	private async hydrate(child: ManagedChild, signal: AbortSignal): Promise<AgentSession> {
		if (child.session) return child.session;

		const sessionsDir = resolveStoragePath(this.config.sessionsDir);
		const agentDir = path.dirname(sessionsDir);
		const cwd = child.record.cwd;
		const runtime = await this.getModelRuntime(agentDir);
		signal.throwIfAborted();
		resolveStoragePath(path.join(agentDir, "settings.json"), agentDir);
		const globalSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
		const settingsManager = SettingsManager.inMemory({ ...globalSettings, ...(child.silentMailbox ? {retry:{enabled:false}} : {}), packages: [], shellCommandPrefix: undefined }, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [imageContextExtension(), {
				name: "euler-codex-speed", hidden: true,
				factory: (pi: ExtensionAPI) => {
					pi.on("before_provider_request", (event, ctx) => {
						const { model } = ctx;
						const base = model?.baseUrl?.replace(/\/+$/, "");
						const official = (model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
							base === "https://chatgpt.com/backend-api") ||
							(model?.provider === "openai" && model.api === "openai-responses" && base === "https://api.openai.com/v1");
						if (!model || !official || !runtime.isUsingSubscription(model.provider)) return;
						const body = event.payload as {model?: string; service_tier?: string};
						if (body?.model !== model.id || body.service_tier != null) return;
						let fast = false;
						this.pi.events.emit("euler:codex-fast", { provider: model.provider, modelId: model.id, enable: () => { fast = true; } });
						if (fast) return { ...body, service_tier: "priority" };
					});
				},
			}, createChildGuardExtension({
				agentId: child.record.id,
				workspaceRoot: cwd,
				sandbox: child.record.sandbox,
				memoryRoot: process.env.PI_MEMORY_DIR || path.join(agentDir, "memories"),
				onBudgetCheck: () => {
					const global = this.budget.checkUsageBudget();
					if (global.exceeded) {
						if (child.run) {
							child.run.budgetPaused = true;
							child.run.budgetPauseReason = global.reason;
							this.syncRunBudget(child, child.run);
						}
						return global;
					}
					const r = child.run;
					if (r && r.handoffTurnCompleted) {
						r.budgetPaused = true;
						r.budgetPauseReason ??= `本轮软上限交接回合已完成（已用 ${formatCompactTokens(r.runWeightedUsed)} / ${formatCompactTokens(r.runBudgetLimit)} 加权 Token）。`;
						this.syncRunBudget(child, r);
						return { exceeded: true, reason: r.budgetPauseReason };
					}
					if (r && !r.softHandoffTriggered && r.runBudgetLimit > 0 && r.runWeightedUsed >= r.runBudgetLimit) {
						r.budgetPaused = true;
						r.budgetPauseReason = `单次子代理加权预算已达上限（${formatCompactTokens(r.runWeightedUsed)} / ${formatCompactTokens(r.runBudgetLimit)} 等效 Token），已自动暂停等待续跑或主代理接管。`;
						this.syncRunBudget(child, r);
						return { exceeded: true, reason: r.budgetPauseReason };
					}
					return { exceeded: false };
				},
				getRunBudgetNudge: () => {
					const r = child.run;
					const guard=r?.checkRunBudget as ProgressGuard|undefined;
          if (guard?.policy===5) return guard.guidance?.()??null;
          if (!r || r.runBudgetLimit <= 0) return null;
					return buildTransientBudgetNudge(r.runWeightedUsed, r.runBudgetLimit, r.softHandoffTriggered);
				},
				isSoftHandoffActive: () => Boolean(child.run?.softHandoffTriggered),
				isWaitingForReply: () => Boolean(child.waitingForReply),
        writeScope:()=> (child.run?.checkRunBudget as ProgressGuard|undefined)?.scope,
				onSupervisorNote: (note) => {
					if (child.silentMailbox && child.record.sandbox === "workspace-write" && note.kind !== "progress") child.waitingForReply = true;
					Object.assign(note,{executionId:child.record.executionId,eventId:randomUUID()});
					child.record.supervisorNotes.push(note);
					child.record.updatedAt = Date.now();
					this.emitStream({ type: "supervisor_note", executionId: child.record.executionId, agentId: child.record.id, timestamp: Date.now(), note });
					if (!child.silentMailbox && child.run?.background && note.kind !== "progress") {
						this.publish(`Subagent ${child.record.name} (${child.record.id}) ${note.kind}: ${note.message}\nReply with send_agent.`);
					}
				},
			})],
			appendSystemPrompt: [this.rolePrompt(child)],
		});
		await resourceLoader.reload();
		signal.throwIfAborted();

		const guardErrors = resourceLoader.getExtensions().errors;
		if (guardErrors.length > 0) throw new Error(`Child guard could not load: ${guardErrors.map((item) => item.error).join("; ")}`);
		const filename = child.record.sessionFile;
		let sessionManager: SessionManager;
		if (filename) {
			const file = resolveStoragePath(filename, sessionsDir);
			if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Saved session is missing: ${file}`);
			sessionManager = SessionManager.open(file, sessionsDir);
			if (!sessionManager.getHeader() || path.relative(cwd, sessionManager.getCwd()) !== "") {
				throw new Error(`Saved session cwd does not match the assigned workspace: ${file}`);
			}
		} else {
			sessionManager = SessionManager.create(cwd, sessionsDir);
		}

		let model: SessionModel;
		try {
			model = resolveModel(runtime, child.modelSpec, child.parentModel ?? this.parentCtx?.model);
		} catch (error) {
			if (child.record.restoredFromHistory && (child.parentModel ?? this.parentCtx?.model)) {
				model = child.parentModel ?? this.parentCtx?.model;
			} else {
				throw error;
			}
		}
		const memoryRoot = process.env.PI_MEMORY_DIR || path.join(agentDir, "memories");
		const memoryReadTools = isChildMemoryReadEnabled(memoryRoot) ? [...CHILD_MEMORY_READ_TOOLS] : [];
		const tools = [...child.resolvedTools, CONTACT_SUPERVISOR_TOOL, SESSION_IMAGE_TOOL, ...memoryReadTools];
		const { session } = await createAgentSession({
			cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: child.thinking,
			tools, resourceLoader, sessionManager, settingsManager,
		});
		if (signal.aborted) {
			session.dispose();
			signal.throwIfAborted();
		}
		this.enforceResidentCap();
		installImageReadCache(session);
		guardRequestSize(session.agent);
		child.session = session;
		child.record.residency = "hot";
		if (session.model) child.record.contextLimit=session.model.contextWindow;
		if (session.model) child.record.modelLabel = `${session.model.provider}/${session.model.id}`;
		session.setActiveToolsByName(tools);

		// Extension event errors are reported and swallowed by Pi. The agent's request
		// hook propagates a limit or budget-pause error before a provider call, including after rehydration.
		const prepareRequest = session.agent.prepareRequest;
		session.agent.prepareRequest = (request, requestSignal) => {
			requestSignal?.throwIfAborted();
			child.run?.controller.signal.throwIfAborted();
			const run = child.run;
			if (run) {
				const reason = run.checkRunBudget?.();
				if (reason) {
					run.budgetPaused = true;
					run.budgetPauseReason = reason;
					throw new BudgetPauseError(reason);
				}
				if (run.handoffTurnCompleted) {
					run.budgetPaused = true;
					run.budgetPauseReason ??= `本轮软上限交接已完成（已用 ${formatCompactTokens(run.runWeightedUsed)} / ${formatCompactTokens(run.runBudgetLimit)} 加权 Token）。`;
					this.syncRunBudget(child, run);
					throw new BudgetPauseError(run.budgetPauseReason);
				}
				if (run.runBudgetLimit > 0 && run.runWeightedUsed >= run.runBudgetLimit) {
					run.budgetPaused = true;
					run.budgetPauseReason = `单次子代理加权预算已达硬上限（${formatCompactTokens(run.runWeightedUsed)} / ${formatCompactTokens(run.runBudgetLimit)} 等效 Token），已自动暂停。`;
					this.syncRunBudget(child, run);
					throw new BudgetPauseError(run.budgetPauseReason);
				}
				const globalBudget = this.budget.checkUsageBudget();
				if (globalBudget.exceeded) {
					run.budgetPaused = true;
					run.budgetPauseReason = globalBudget.reason;
					this.syncRunBudget(child, run);
					throw new BudgetPauseError(globalBudget.reason || "全会话子代理总加权预算已达上限。");
				}
				if ((run.checkRunBudget as ProgressGuard|undefined)?.policy!==5 && !run.softHandoffTriggered && run.runBudgetLimit > 0 && run.runWeightedUsed >= run.runBudgetLimit * 0.85) {
					run.softHandoffTriggered = true;
					session.setActiveToolsByName([CONTACT_SUPERVISOR_TOOL]);
					this.syncRunBudget(child, run);
					this.emitStatus(child);
				}
			}
			const runTurnCap = run?.runMaxTurns ?? child.maxTurns;
			const runTurns = run?.runTurns ?? 0;
			if (runTurnCap > 0 && runTurns >= runTurnCap) {
				const reason = `Agent turn limit reached (${runTurnCap} turns in this run; ${child.record.turns} total).`;
				if (run) {
					run.turnLimitReached = true;
					run.limitError = reason;
				}
				throw new Error(reason);
			}
			if (run) run.runTurns++;
			child.record.turns++;
			return prepareRequest?.(request, requestSignal);
		};

		let msgSeq = 0;
		child.unsubscribe = session.subscribe((event) => {
			const run = child.run;
			if (!run) return;
			const now = Date.now();
			child.record.updatedAt = now;
			const agentId = child.record.id;
			if (event.type === "agent_start") {
				run.started();
			} else if (event.type === "turn_start") {
				msgSeq += 1;
				this.emitStream({ type: "turn_start", agentId, timestamp: now, turn: child.record.turns });
			} else if (event.type === "message_update") {
				const ame = event.assistantMessageEvent;
					if (ame.type === "thinking_delta" && ame.delta) {
						this.emitStream({
							type: "thinking_delta",
							agentId,
							timestamp: now,
							itemId: `t${child.record.turns}-thinking-${msgSeq}-${ame.contentIndex}`,
							delta: ame.delta,
						});
					} else if (ame.type === "text_delta" && ame.delta) {
						this.emitStream({
							type: "text_delta",
							agentId,
							timestamp: now,
							itemId: `t${child.record.turns}-text-${msgSeq}-${ame.contentIndex}`,
							delta: ame.delta,
						});
					}
			} else if (event.type === "tool_execution_start") {
				child.toolTrace.push(`[tool] ${event.toolName}`);
				this.recordTouchedFiles(child, event.toolName, event.args);
				this.emitStream({
					type: "tool_start",
					agentId,
					timestamp: now,
					callId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
				});
			} else if (event.type === "tool_execution_update") {
				const textParts = (event.partialResult?.content ?? [])
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("");
				if (textParts) {
					this.emitStream({
						type: "tool_output_delta",
						agentId,
						timestamp: now,
						callId: event.toolCallId,
						delta: textParts,
					});
				}
			} else if (event.type === "tool_execution_end") {
				const resContent = (event.result as { content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }> } | undefined)?.content;
				const textOut = Array.isArray(resContent)
					? resContent.filter((c) => c.type === "text" && c.text).map((c) => c.text).join("\n")
					: typeof event.result === "string"
						? event.result
						: JSON.stringify(event.result ?? "");
				const images = Array.isArray(resContent)
					? resContent
						.filter((c) => c.type === "image" && typeof c.data === "string" && c.data.length > 0 && typeof c.mimeType === "string")
						.slice(0, 6)
						.map((c) => ({
							mimeType: c.mimeType!,
							dataUrl: `data:${c.mimeType};base64,${c.data}`,
						}))
					: [];
				this.emitStream({
					type: "tool_end",
					agentId,
					timestamp: now,
					callId: event.toolCallId,
					toolName: event.toolName,
					result: textOut.slice(0, 8000),
					isError: Boolean(event.isError),
					...(images.length > 0 ? { images } : {}),
				});
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const message = event.message;
				run.lastAssistant = message;
				run.hasAssistantText ||= message.content.some((part) => part.type === "text" && part.text.trim().length > 0);
				const u = message.usage;
				if (u) {
					const weightedDelta = computeWeightedTokens({
						inputTokens: u.input,
						outputTokens: u.output,
						cacheReadTokens: u.cacheRead,
						cacheWriteTokens: u.cacheWrite,
					});
					run.runWeightedUsed += weightedDelta;
					this.addUsage(child, {
						inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite,
						totalTokens: u.totalTokens, weightedTokens: weightedDelta, costUsd: u.cost.total,
						lastContextTokens: u.input + u.cacheRead + u.cacheWrite,
					});
				}
				if (run.softHandoffTriggered) {
					run.handoffTurnCompleted = true;
					run.budgetPaused = true;
					run.budgetPauseReason ??= `本轮加权预算已触及 85% 软上限并完成收尾交接（${formatCompactTokens(run.runWeightedUsed)} / ${formatCompactTokens(run.runBudgetLimit)} 等效 Token）。`;
				}
				this.syncRunBudget(child, run);
				if (u) {
					this.emitStream({ type: "usage", agentId, timestamp: now, usage: structuredClone(child.record.usage) });
				}
				this.emitStatus(child);
				this.refreshFleetWidget();
			}
		});
		return session;
	}

	private rolePrompt(child: ManagedChild): string {
		return [
			`## Role: ${child.role.name}`,
			child.role.systemPrompt,
			"",
			`Assigned workspace: ${child.record.cwd}`,
			`Access policy: ${child.record.sandbox}`,
			"Stay within the assigned task and workspace. Report evidence and unresolved findings to the parent.",
		].join("\n");
	}

	private evict(child: ManagedChild): void {
		if (!child.session) return;
		child.unsubscribe?.();
		child.unsubscribe = undefined;
		try { child.session.dispose(); } finally {
			child.session = undefined;
			child.record.residency = "evicted";
		}
	}

	private enforceResidentCap(): void {
		const hot = [...this.children.values()].filter((child) => child.session);
		const idle = hot.filter((child) => !active(child)).sort((a, b) => a.record.updatedAt - b.record.updatedAt);
		const evictions = Math.max(0, hot.length - this.config.budget.maxResident + 1);
		for (const child of idle.slice(0, evictions)) this.evict(child);
	}

	private evictIdleResidents(): void {
		const cutoff = Date.now() - this.config.budget.idleEvictMs;
		for (const child of this.children.values()) {
			if (child.session && !active(child) && child.record.updatedAt <= cutoff) this.evict(child);
		}
		this.refreshFleetWidget();
	}

	private notifyWaiters(): void {
		for (const notify of this.waitListeners) notify();
	}

	private finish(child: ManagedChild, run: ChildRun, output: string, failure?: string): void {
		const record = child.record;
		this.syncRunBudget(child, run);
		record.status = run.budgetPaused ? "budget_paused" : run.controller.signal.aborted ? "aborted" : failure ? "failed" : "completed";
		record.lastError = run.budgetPaused ? undefined : failure;
		const effectiveOutput = output.trim()
			? output
			: (run.budgetPaused && run.budgetPauseReason ? run.budgetPauseReason : output);
		record.lastSummary = truncateInlineOutput(effectiveOutput, this.config.budget.inlineOutputMaxBytes).text;
		record.updatedAt = record.completedAt = Date.now();
		if (record.runBudget) {
			record.runBudget.paused = record.status === "budget_paused";
		}
		if (record.status === "completed" && !run.budgetPaused && !run.turnLimitReached) {
			child.autoRenewals = 0;
		}
		const suppressMailbox = run.waiters > 0 || Boolean(child.silentMailbox);
		try {
			if (this.config.watchdogEnabled) {
				if (record.sandbox === "workspace-write") {
					record.watchdog = runPostWriteWatchdog(record.cwd);
				} else if (record.sandbox === "read-only") {
					record.watchdog = runReadOnlyDeltaWatchdog(record.cwd, run.preRunGitSnapshot);
				}
			}
			record.fileArtifacts = collectSubagentFileArtifacts(
				record.cwd,
				child.touchedFiles,
				Boolean(record.worktreePath),
			);
			if (child.silentMailbox && record.sandbox === "read-only" && record.status === "completed") {
				const dir = path.join(this.config.artifactsDir, "review-results");
				fs.mkdirSync(dir, {recursive:true});
				const file = path.join(dir, `${record.executionId}.json`);
				try {
					fs.writeFileSync(file + ".tmp", effectiveOutput, {encoding:"utf8", flush:true});
					fs.renameSync(file + ".tmp", file);
				} finally {
					fs.rmSync(file + ".tmp", {force:true});
				}
				record.resultRef = file;
        record.resultDigest = createHash("sha256").update(effectiveOutput).digest("hex");
			}
			writeAgentArtifact({ record, fullText: effectiveOutput, toolTrace: child.toolTrace, artifactsDir: this.config.artifactsDir });
			record.artifactAvailable = true;
		} catch (error) {
			record.lastError = [record.lastError, `Could not save artifact: ${errorMessage(error)}`].filter(Boolean).join("\n");
			if (record.status === "completed") record.status = "failed";
		} finally {
			child.run = undefined;
			this.budget.recordRunEnd();
			this.notifyWaiters();
			this.refreshFleetWidget();
			this.emitStream({ type: "run_end", agentId: record.id, timestamp: Date.now(), record: this.snapshot(child) });
			this.persistChild(child);
		}

		if (run.background && !suppressMailbox) {
			const weightedInfo = record.runBudget && record.runBudget.limit > 0
				? ` · run weighted ${formatCompactTokens(record.runBudget.used)}/${formatCompactTokens(record.runBudget.limit)}`
				: "";
			const pauseHint = record.status === "budget_paused"
				? [
					run.budgetPauseReason,
					record.watchdog?.diffStat ? `Workspace changes:\n${record.watchdog.diffStat}` : undefined,
					record.fileArtifacts?.length
						? `Changed files (${record.fileArtifacts.length}): ${record.fileArtifacts.map((f) => f.relativePath).join(", ")}`
						: undefined,
					`Auto-renewals used: ${child.autoRenewals}/${this.budget.getConfig().maxAutoRenewals}. Use send_agent to resume (resets per-run budget to 0) or take over directly.`,
				].filter(Boolean).join("\n")
				: undefined;
			const messages = [
				`Subagent ${record.name} (${record.id}) ${record.status} · ${record.turns} turns · ${record.usage.totalTokens} tokens${weightedInfo}`,
				pauseHint,
				record.lastError,
				record.lastSummary,
				record.watchdog?.warnings.length ? record.watchdog.warnings.join("\n") : undefined,
				record.artifactAvailable ? `Artifact: ${record.artifactPath}` : undefined,
				this.budget.takeNotice(),
			];
			this.publish(messages.filter(Boolean).join("\n\n"));
		}
	}

	private startRun(
		child: ManagedChild,
		prompt: string,
		background: boolean,
		tokenBudgetOverride?: number,
		maxTurnsOverride?: number,
		checkRunBudget?: () => string | undefined,
	): ChildRun {
		const { promise: ready, resolve: started } = Promise.withResolvers<void>();
		const controller = new AbortController();
		const { record } = child;
		const runBudgetLimit = tokenBudgetOverride !== undefined
			? Math.max(0, Math.round(tokenBudgetOverride))
			: this.budget.getConfig().perRunWeightedTokens;
		const runMaxTurns = resolveEffectiveTurnCap({
			explicitMaxTurns: maxTurnsOverride,
			roleMaxTurns: child.maxTurns,
			runBudgetLimit,
			sessionMaxTokens: this.budget.getConfig().maxTotalTokens,
		});
		const preRunGitSnapshot = this.config.watchdogEnabled && record.sandbox === "read-only"
			? captureGitStatusSnapshot(record.cwd)
			: undefined;

		record.status = "queued";
		record.updatedAt = Date.now();
		record.lastError = record.completedAt = record.watchdog = undefined;
		record.lastSummary = "";
		child.waitingForReply = false;
		record.executionId = randomUUID();
		record.resultRef = undefined;
    record.resultDigest = undefined;
		record.artifactAvailable = false;

		const done = Promise.resolve().then(async () => {
			const run = child.run!;
			let output = "";
			let failure: string | undefined;
			const signal = controller.signal;
			try {
				signal.throwIfAborted();
				this.syncRunBudget(child, run);
				if (record.runner === "in-process") {
					const session = await this.hydrate(child, signal);
					signal.throwIfAborted();
					// Always restore the child's full active toolset when starting/resuming a fresh run!
					const agentDir = path.dirname(resolveStoragePath(this.config.sessionsDir));
					const memoryRoot = process.env.PI_MEMORY_DIR || path.join(agentDir, "memories");
					const memoryReadTools = isChildMemoryReadEnabled(memoryRoot) ? [...CHILD_MEMORY_READ_TOOLS] : [];
					session.setActiveToolsByName([...child.resolvedTools, CONTACT_SUPERVISOR_TOOL, SESSION_IMAGE_TOOL, ...memoryReadTools]);
					record.status = "running";
					this.emitStatus(child);
					this.refreshFleetWidget();
					await session.prompt(prompt, { expandPromptTemplates: false, source: "extension" });
					if (run.lastAssistant) {
						const last = run.lastAssistant;
						output = run.hasAssistantText || last.stopReason === "stop" ? session.getLastAssistantText() ?? "" : "";
						if (!run.budgetPaused) {
							if (last.stopReason === "error" || last.stopReason === "aborted") failure = last.errorMessage || `Pi response ${last.stopReason}.`;
							if (last.stopReason === "toolUse") failure ??= this.budget.checkUsageBudget().reason;
						}
					}
					if (!run.budgetPaused) {
						failure = run.limitError ?? failure;
					}
				} else {
					const globalCheck = this.budget.checkUsageBudget();
					if (globalCheck.exceeded) {
						run.budgetPaused = true;
						run.budgetPauseReason = globalCheck.reason;
						throw new BudgetPauseError(globalCheck.reason || "全会话子代理总加权预算已达上限。");
					}
					if (run.runMaxTurns > 0 && run.runTurns >= run.runMaxTurns) {
						run.turnLimitReached = true;
						throw new Error(`Agent turn limit reached (${run.runMaxTurns} turns in this run; ${child.record.turns} total).`);
					}
					record.status = "running";
					run.runTurns++;
					record.turns++;
					this.syncRunBudget(child, run);
					this.emitStatus(child);
					this.emitStream({ type: "turn_start", agentId: record.id, timestamp: Date.now(), turn: record.turns });
					this.refreshFleetWidget();
					const isFirstExternalTurn = !record.externalSessionId;
					const turnTag = `t${record.turns}`;
					const budgetTail = (run.checkRunBudget as ProgressGuard|undefined)?.policy!==5 && runBudgetLimit > 0
						? `\n\n[Run Budget: ~${formatCompactTokens(runBudgetLimit)} weighted tokens for this run (cacheRead 0.1x, output 4x). If approaching the limit, stop opening new exploration branches and output a concise structured handoff summary of completed work, modified files, and remaining items.]`
						: "";
					const externalPrompt =
						(record.runner === "codex-cli" && isFirstExternalTurn
							? `${this.rolePrompt(child)}\n\n## Task\n${prompt}`
							: prompt) + budgetTail;

					let lastStreamUsage: UsageTotals | undefined;
					const fleetWeightedBase = this.budget.snapshot().usage.weightedTokens ?? 0;
					const sessionWeightedCap = this.budget.getConfig().maxTotalTokens;

					const result = await runExternalCliSubagent({
						agentId: record.id,
						runner: record.runner,
						workdir: record.cwd,
						sandbox: record.sandbox,
						prompt: externalPrompt,
						systemPrompt: record.runner === "claude-cli" ? this.rolePrompt(child) : undefined,
						resumeSessionId: record.externalSessionId,
						model: child.modelSpec,
						thinking: child.thinking,
						signal,
						onStreamEvent: (chunk) => {
							const ts = Date.now();
							record.updatedAt = ts;
							if (chunk.type === "session_meta") {
								if (chunk.sessionId) record.externalSessionId = chunk.sessionId;
								if (chunk.model) record.modelLabel = chunk.model;
								this.emitStatus(child);
							} else if (chunk.type === "thinking_delta") {
								this.emitStream({ type: "thinking_delta", agentId: record.id, timestamp: ts, itemId: `${turnTag}-${chunk.itemId}`, delta: chunk.delta });
							} else if (chunk.type === "text_delta") {
								this.emitStream({ type: "text_delta", agentId: record.id, timestamp: ts, itemId: `${turnTag}-${chunk.itemId}`, delta: chunk.delta });
							} else if (chunk.type === "tool_start") {
								child.toolTrace.push(`[tool] ${chunk.toolName}`);
								this.recordTouchedFiles(child, chunk.toolName, chunk.args);
								this.emitStream({ type: "tool_start", agentId: record.id, timestamp: ts, callId: chunk.callId, toolName: chunk.toolName, args: chunk.args });
							} else if (chunk.type === "tool_output_delta") {
								this.emitStream({ type: "tool_output_delta", agentId: record.id, timestamp: ts, callId: chunk.callId, delta: chunk.delta });
							} else if (chunk.type === "tool_end") {
								this.emitStream({ type: "tool_end", agentId: record.id, timestamp: ts, callId: chunk.callId, toolName: chunk.toolName, result: chunk.result, isError: chunk.isError });
							} else if (chunk.type === "usage") {
								lastStreamUsage = chunk.usage;
								const chunkWeighted = chunk.usage.weightedTokens ?? computeWeightedTokens(chunk.usage);
								run.runWeightedUsed = Math.max(run.runWeightedUsed, chunkWeighted);
								const merged: UsageTotals = {
									inputTokens: record.usage.inputTokens + chunk.usage.inputTokens,
									outputTokens: record.usage.outputTokens + chunk.usage.outputTokens,
									cacheReadTokens: record.usage.cacheReadTokens + chunk.usage.cacheReadTokens,
									cacheWriteTokens: record.usage.cacheWriteTokens + chunk.usage.cacheWriteTokens,
									totalTokens: record.usage.totalTokens + chunk.usage.totalTokens,
									weightedTokens: (record.usage.weightedTokens ?? computeWeightedTokens(record.usage)) + chunkWeighted,
									costUsd: record.usage.costUsd + chunk.usage.costUsd,
									lastContextTokens: chunk.usage.lastContextTokens ?? record.usage.lastContextTokens,
								};
								this.syncRunBudget(child, run);
								this.emitStream({ type: "usage", agentId: record.id, timestamp: ts, usage: merged });
								this.emitStatus(child);

								const hitRunCap = run.runBudgetLimit > 0 && run.runWeightedUsed >= run.runBudgetLimit;
								const hitSessionCap = sessionWeightedCap > 0 && (fleetWeightedBase + run.runWeightedUsed) >= sessionWeightedCap;
								if ((hitRunCap || hitSessionCap) && !run.budgetPaused && !run.controller.signal.aborted) {
									run.budgetPaused = true;
									run.budgetPauseReason = hitRunCap
										? `外部子代理单次加权预算已达上限（${formatCompactTokens(run.runWeightedUsed)} / ${formatCompactTokens(run.runBudgetLimit)} 等效 Token），已发送中断并暂停等待续跑或主代理接管。`
										: `全会话子代理总加权预算已达上限（${formatCompactTokens(fleetWeightedBase + run.runWeightedUsed)} / ${formatCompactTokens(sessionWeightedCap)} 等效 Token），已自动暂停。`;
									this.syncRunBudget(child, run);
									this.emitStatus(child);
									run.controller.abort(new BudgetPauseError(run.budgetPauseReason));
								}
							} else if (chunk.type === "error") {
								this.emitStream({ type: "error", agentId: record.id, timestamp: ts, error: chunk.error });
							}
						},
					});
					record.externalSessionId = result.sessionId ?? record.externalSessionId;
					record.modelLabel = result.model ?? record.modelLabel;
					const finalUsage = result.usage ?? lastStreamUsage;
					if (finalUsage) {
						const fw = finalUsage.weightedTokens ?? computeWeightedTokens(finalUsage);
						run.runWeightedUsed = Math.max(run.runWeightedUsed, fw);
						this.addUsage(child, { ...finalUsage, weightedTokens: fw });
						this.syncRunBudget(child, run);
						this.emitStream({ type: "usage", agentId: record.id, timestamp: Date.now(), usage: structuredClone(record.usage) });
					}
					output = result.message;
					if (!run.budgetPaused && result.exitCode !== 0) {
						failure = result.error || `External agent exited with code ${result.exitCode}.`;
					}
				}
				if (!run.budgetPaused) {
					signal.throwIfAborted();
				}
			} catch (error) {
				if (error instanceof BudgetPauseError || run.budgetPaused) {
					run.budgetPaused = true;
					run.budgetPauseReason ??= errorMessage(error);
					failure = undefined;
				} else {
					failure = run.limitError ?? errorMessage(error);
				}
			} finally {
				const file = child.session?.sessionFile;
				if (file && fs.existsSync(file)) record.sessionFile = file;
				started();
				this.finish(child, run, output, failure);
			}
		});
		const run: ChildRun = {
			checkRunBudget,
			controller,
			ready,
			started,
			done,
			background,
			waiters: 0,
			runBudgetLimit,
			runWeightedUsed: 0,
			runTurns: 0,
			runMaxTurns,
			turnLimitReached: false,
			softHandoffTriggered: false,
			handoffTurnCompleted: false,
			budgetPaused: false,
			preRunGitSnapshot,
		};
		child.run = run;
		this.syncRunBudget(child, run);
		this.emitStatus(child);
		this.refreshFleetWidget();
		return run;
	}

	async spawn(req: SpawnRequest, ctx: ExtensionContext): Promise<AgentRecord> {
		if (this.closing) throw new Error("The subagent manager is shutting down.");
		if (!this.parentCtx) this.attachParentContext(ctx);
		const admission = this.budget.canAdmitSpawn();
		if (!admission.ok) throw new Error(admission.reason);
		if (!req.task.trim()) throw new Error("An agent task is required.");

		if (process.platform === "win32" && /^[a-z]:(?![/\\])/i.test(req.cwd ?? "")) {
			throw new Error("Use an absolute drive path or a path relative to the parent workspace.");
		}
		const requestedCwd = path.resolve(ctx.cwd, req.cwd ?? ctx.cwd);
		const originCwd = fs.realpathSync.native(requestedCwd);
		if (!fs.statSync(originCwd).isDirectory()) throw new Error(`Not a working directory: ${requestedCwd}`);
		const roles = this.getRoles(originCwd);
		const role = roles.get(req.role.trim().toLowerCase());
		if (!role) throw new Error(`Unknown role "${req.role}". Available roles: ${[...roles.keys()].sort().join(", ")}`);
		if (role.sandbox === "read-only" && req.sandbox === "workspace-write") {
			throw new Error(`Role "${role.name}" requires read-only access.`);
		}
		const sandbox = req.sandbox ?? role.sandbox;
		if (sandbox === "workspace-write") {
			const normCwd = originCwd.replace(/[\\/]+$/, "").toLowerCase();
			const normHome = fs.realpathSync.native(os.homedir()).replace(/[\\/]+$/, "").toLowerCase();
			const isDriveRoot = /^[a-z]:$/.test(normCwd) || normCwd === "";
			const isBroadSystemDir =
				isDriveRoot ||
				normCwd === normHome ||
				normCwd === "c:\\users" ||
				normCwd === "c:\\windows" ||
				normCwd === "c:\\program files";
			if (isBroadSystemDir) {
				throw new Error(
					`Refusing workspace-write in broad system/home directory (${originCwd}). ` +
					`On Windows this triggers recursive sandbox ACL scans across hundreds of thousands of files and hangs. ` +
					`Run inside a dedicated project folder or pass sandbox: "read-only".`,
				);
			}
		}
		const contextMode = req.context ?? role.context;
		if (contextMode === "fork" && role.runner !== "in-process") throw new Error("Fork context requires an in-process role.");
		const maxTurns = req.maxTurns ?? role.maxTurns;
		if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) throw new Error("maxTurns must be a non-negative integer (0 for unlimited).");

		const id = `${role.name.replace(/[^a-z0-9_-]/g, "").slice(0, 16) || "agent"}-${randomUUID().slice(0, 12)}`;
		const requestedName = req.name?.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
		const occupied = [...this.children.values()].some(({ record }) => record.name === requestedName || record.id === requestedName);
		const name = requestedName && requestedName !== "all" && !occupied ? requestedName : id;
		const artifactPath = resolveStoragePath(path.join(this.config.artifactsDir, this.parentSessionTag, `${id}.md`), this.config.artifactsDir);
		const sessionsDir = resolveStoragePath(this.config.sessionsDir);
		if (role.runner === "in-process") fs.mkdirSync(sessionsDir, { recursive: true });

		let cwd = originCwd;
		let worktree: ReturnType<typeof createIsolatedWorktree> | undefined;
		let sessionFile: string | undefined;
		try {
			if (req.worktree) {
				worktree = createIsolatedWorktree({
					repoCwd: originCwd,
					worktreesBaseDir: this.config.worktreesDir,
					agentId: id,
					baseRef: req.worktreeBaseRef,
				});
				cwd = path.join(worktree.worktreePath, path.relative(physicalPath(worktree.repoRoot), originCwd));
				if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Working directory is absent in the worktree: ${cwd}`);
			}
			if (contextMode === "fork") sessionFile = this.createForkedSession(cwd, sessionsDir, ctx);
		} catch (error) {
			if (worktree) {
				const cleanup = removeIsolatedWorktree(originCwd, worktree.worktreePath, this.config.worktreesDir, worktree.branch);
				if (!cleanup.ok) throw new Error(`${errorMessage(error)}\n${cleanup.note}`);
			}
			throw error;
		}

		const modelSpec = req.model?.trim() || role.model;
		const parentModel = ctx.model;
		const modelLabel = modelSpec || (role.runner === "in-process" && parentModel ? `${parentModel.provider}/${parentModel.id}` : role.runner);
		const record: AgentRecord = {
			id, name, role: role.name, runner: role.runner, sandbox, contextMode,
			status: "queued", residency: role.runner === "in-process" ? "evicted" : "external",
			cwd, originCwd, worktreePath: worktree?.worktreePath, worktreeBranch: worktree?.branch, sessionFile,
			artifactPath, artifactAvailable: false, modelLabel, task: req.task, turns: 0, usage: emptyUsage(),
			createdAt: Date.now(), updatedAt: Date.now(), lastSummary: "", fileArtifacts: [],
			originSessionTag: this.parentSessionTag, supervisorNotes: [], managedByHpd: req.silentMailbox,
		};
		const child: ManagedChild = {
			record, role, modelSpec, parentModel, maxTurns, stopping: false,
			toolTrace: [], touchedFiles: new Set(), timeline: [], autoRenewals: 0,
			silentMailbox: req.silentMailbox,
			thinking: req.thinking ?? role.thinking ?? (role.runner === "in-process" ? ctx.thinkingLevel : undefined),
			resolvedTools: resolveChildTools({ sandbox, roleTools: role.tools, parentActiveTools: this.pi.getActiveTools() }),
		};
		// Admission and reservation complete in the same tick, even for a parallel batch.
		this.children.set(id, child);
		this.budget.recordSpawnStart();
		this.syncRunBudget(child);
		const run = this.startRun(child, req.task, req.async !== false, req.tokenBudget, undefined, req.checkRunBudget);
		this.emitStream({ type: "agent_spawned", agentId: id, timestamp: Date.now(), record: this.snapshot(child) });
		this.emitStream({
			type: "user_message",
			agentId: id,
			timestamp: Date.now(),
			itemId: `user-initial-${randomUUID().slice(0, 8)}`,
			text: req.task,
			sender: req.silentMailbox ? "scheduler" : "parent",
			delivery: "initial",
		});
		this.persistChild(child);
		if (req.async === false) await run.done;
		return this.snapshot(child);
	}

	async send(options: {
		expectedExecutionId?: string;
		agent: string;
		message: string;
		delivery?: Delivery;
		sender?: "parent" | "user" | "scheduler";
		checkRunBudget?: () => string | undefined;
		tokenBudget?: number;
		maxTurns?: number;
		attachments?: SubagentAttachmentMeta[];
		async?: boolean;
	}): Promise<AgentRecord> {
		if (this.closing) throw new Error("The subagent manager is shutting down.");
		const hasAttachments = Boolean(options.attachments && options.attachments.length > 0);
		if (!options.message.trim() && !hasAttachments) throw new Error("A message or attachment is required.");

		let child: ManagedChild;
		try {
			child = this.findChild(options.agent);
		} catch {
			if (options.expectedExecutionId) throw new Error("HPD agent not found");
			// Seamless cold-resume: allow waking historical subagents from previous sessions directly by ID or name!
			const historical = findHistoricalSubagent(this.config.artifactsDir, options.agent, this.parentSessionTag);
			if (!historical) throw new Error(`Unknown agent "${options.agent}".`);
			this.adoptHistoricalAgent(historical.record.id, historical.parentSessionTag);
			child = this.findChild(historical.record.id);
		}

		if (child.stopping) throw new Error(`Agent "${child.record.name}" is stopping.`);
		if (options.expectedExecutionId && child.run) throw new Error("HPD execution busy");
		if (options.expectedExecutionId && (options.expectedExecutionId !== child.record.executionId || child.record.originSessionTag !== this.parentSessionTag)) throw new Error("HPD execution mismatch");
		if (options.expectedExecutionId) child.silentMailbox = child.record.managedByHpd = true;
		if (child.silentMailbox && !options.expectedExecutionId) {
			throw new Error("HPD execution expired or busy");
		}
		const sender = options.sender ?? "parent";
		const fileLines = (options.attachments ?? [])
			.filter((att) => Boolean(att.path))
			.map((att) => `@file ${JSON.stringify(att.path)}`);
		const outboundMessage = fileLines.length > 0
			? `Attached files (use read tool on these paths):\n${fileLines.join("\n")}\n\n${options.message.trim()}`.trim()
			: options.message.trim();

		if (child.run) {
			const run = child.run;
			if (child.record.runner !== "in-process") throw new Error("Wait for the external CLI run to finish before sending a message.");
			await run.ready;
			if (child.run === run && child.session?.isStreaming && !run.controller.signal.aborted) {
				const delivery = options.delivery ?? "followUp";
				await child.session[delivery](outboundMessage, undefined, { source: "extension" });
				child.toolTrace.push(`[${sender}:${delivery}] ${options.message.slice(0, 120)}`);
				this.emitStream({
					type: "user_message",
					agentId: child.record.id,
					timestamp: Date.now(),
					itemId: `user-${randomUUID().slice(0, 8)}`,
					text: options.message.trim(),
					sender,
					delivery,
					attachments: options.attachments,
				});
				if (options.async === false) await run.done;
				return this.snapshot(child);
			}
			await run.done;
			if (this.closing || child.stopping) throw new Error("The agent is stopping.");
			if (child.run) throw new Error("Agent started another run. Send the message again.");
		}

		// Parent auto-renewal lock vs human manual reset (per-run turn & weighted-token budgets both reset to 0 on resume!)
		const hitTurnLimit = Boolean(child.record.lastError?.includes("Agent turn limit reached"));
		if (sender === "user") {
			child.autoRenewals = 0;
		} else if (child.record.status === "budget_paused" || hitTurnLimit) {
			const maxRenew = this.budget.getConfig().maxAutoRenewals;
			if (child.autoRenewals >= maxRenew) {
				throw new Error(
					`子代理 "${child.record.name}" 已达到主代理最大自动续期上限 (${child.autoRenewals}/${maxRenew})。请由主代理直接接管剩余工作，或由用户在右侧面板手动追问续跑。`,
				);
			}
			child.autoRenewals += 1;
		}

		const admission = this.budget.canAdmitRun();
		const reason = admission.reason ?? this.limitReason(child);
		if (!admission.ok || reason) throw new Error(reason);
		if (!fs.statSync(child.record.cwd, { throwIfNoEntry: false })?.isDirectory()) {
			throw new Error(`Agent workspace is no longer available: ${child.record.cwd}`);
		}

		this.budget.recordRunStart();
		const run = this.startRun(child, outboundMessage, options.async !== false, options.tokenBudget, options.maxTurns, options.checkRunBudget);
		child.record.restoredFromHistory = false;
		child.toolTrace.push(`[${sender}:resume] ${options.message.slice(0, 120)}`);
		this.emitStream({
			type: "user_message",
			agentId: child.record.id,
			timestamp: Date.now(),
			itemId: `user-${randomUUID().slice(0, 8)}`,
			text: options.message.trim(),
			sender,
			delivery: options.delivery ?? "followUp",
			attachments: options.attachments,
		});
		this.persistChild(child);
		if (options.async === false) await run.done;
		return this.snapshot(child);
	}

	async wait(options: { agents?: string[]; waitAll?: boolean; timeoutMs?: number }, signal?: AbortSignal) {
		const targets = options.agents?.length ? [...new Set(options.agents.map((key) => this.findChild(key)))] :
			[...this.children.values()].filter(active);
		const all = options.waitAll !== false;
		const done = () => targets.length === 0 || (all ? targets.every((child) => !active(child)) : targets.some((child) => !active(child)));
		const timeoutMs = Math.max(this.config.budget.minWaitTimeoutMs, Math.min(300_000, options.timeoutMs ?? this.config.budget.defaultWaitTimeoutMs));
		const watchedRuns: ChildRun[] = [];
		if (!done()) {
			for (const child of targets) {
				if (child.run) {
					child.run.waiters += 1;
					watchedRuns.push(child.run);
				}
			}
		}
		const outcome = done() ? "completed" : await new Promise<"completed" | "timeout" | "aborted">((resolve) => {
			const finish = (result: "completed" | "timeout" | "aborted") => {
				clearTimeout(timer);
				this.waitListeners.delete(check);
				signal?.removeEventListener("abort", cancel);
				for (const r of watchedRuns) r.waiters = Math.max(0, r.waiters - 1);
				resolve(result);
			};
			const cancel = () => finish("aborted");
			const check = () => { if (this.closing) cancel(); else if (done()) finish("completed"); };
			const timer = setTimeout(() => finish("timeout"), timeoutMs);
			this.waitListeners.add(check);
			signal?.addEventListener("abort", cancel, { once: true });
			if (signal?.aborted || this.closing) cancel();
		});
		return {
			timedOut: outcome === "timeout",
			aborted: outcome === "aborted",
			completed: targets.filter((child) => !active(child)).map((child) => this.snapshot(child)),
			stillRunning: targets.filter(active).map((child) => this.snapshot(child)),
			budget: this.budget.snapshot(),
			budgetLine: this.budget.formatShort(),
		};
	}

	private async abortRun(child: ManagedChild): Promise<void> {
		const run = child.run;
		if (!run) return;
		run.controller.abort(new Error("Stopped by the parent session."));
		try {
			await child.session?.abort();
		} finally {
			await run.done;
		}
	}

	async stop(options: { agent?: string; all?: boolean; cleanupWorktree?: boolean }): Promise<string[]> {
		if (!options.all && !options.agent) throw new Error("Specify an agent or all: true.");
		const targets = options.all ? [...this.children.values()] : [this.findChild(options.agent!)];
		return Promise.all(targets.map(async (child) => {
			const record = child.record;
			if (child.stopping) return `${record.name} is already stopping.`;
			child.stopping = true;
			try {
				await this.abortRun(child);
				closeExternalWorker(record.id);
				this.evict(child);
				let note = `Stopped ${record.name} (${record.id})`;
				if (options.cleanupWorktree && record.worktreePath && record.worktreeBranch) {
					const result = removeIsolatedWorktree(record.originCwd, record.worktreePath, this.config.worktreesDir, record.worktreeBranch);
					note += ` | ${result.note}`;
					if (result.ok) record.worktreePath = record.worktreeBranch = undefined;
				}
				return note;
			} catch (error) {
				return `${record.name} stop/cleanup failed: ${errorMessage(error)}`;
			} finally {
				child.stopping = false;
				this.persistChild(child);
				this.refreshFleetWidget();
			}
		}));
	}

	private snapshot(child: ManagedChild): AgentRecord {
		return structuredClone(child.record);
	}

	listAgents(): AgentRecord[] {
		return [...this.children.values()].map((child) => this.snapshot(child));
	}

	inspectAgent(agent: string, mode: "artifact" | "diff" = "artifact", startLine = 1, maxLines = 160): string {
		const { record } = this.findChild(agent);
		if (mode === "diff") return getGitDiffText(record.cwd);
		const target = resolveStoragePath(record.artifactPath, this.config.artifactsDir);
		return readAgentArtifactSlice(target, startLine, maxLines);
	}

	async shutdownAll(): Promise<void> {
		this.closing = true;
		this.modelInit.abort();
		clearInterval(this.evictTimer);
		this.evictTimer = undefined;
		this.notifyWaiters();
		this.refreshFleetWidget();
		this.parentCtx = undefined;
		closeAllExternalWorkers();
		await Promise.allSettled([...this.children.values()].map(async (child) => {
			try { await this.abortRun(child); } finally { this.evict(child); }
		}));
		for (const child of this.children.values()) {
			saveAgentTimeline(this.config.artifactsDir, this.parentSessionTag, child.record.id, child.timeline);
		}
		this.persistFleet();
		this.children.clear();
		this.waitListeners.clear();
	}
}
