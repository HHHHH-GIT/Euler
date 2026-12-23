import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type SandboxMode = "read-only" | "workspace-write";
export type ContextMode = "fresh" | "fork";
export type RunnerKind = "in-process" | "codex-cli" | "claude-cli";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export type ChildStatus =
	| "queued"
	| "running"
	| "idle"
	| "completed"
	| "budget_paused"
	| "failed"
	| "aborted";

export type ResidencyState = "hot" | "evicted" | "external";

export interface RoleProfile {
	name: string;
	description: string;
	sandbox: SandboxMode;
	context: ContextMode;
	runner: RunnerKind;
	tools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	maxTurns: number;
	systemPrompt: string;
	sourcePath: string;
	sourceScope: "builtin" | "user" | "project";
}

export interface BudgetConfig {
	maxSpawnsPerSession: number;
	maxConcurrent: number;
	maxResident: number;
	idleEvictMs: number;
	/** Default per-run weighted effective token budget for each subagent dispatch/resume (resets to 0 on resume). */
	perRunWeightedTokens: number;
	/** Session-wide fleet weighted effective token cap across all subagents (0 = unlimited). */
	maxTotalTokens: number;
	/** Max times the parent agent may automatically renew a budget_paused subagent before human/parent takeover. */
	maxAutoRenewals: number;
	inlineOutputMaxBytes: number;
	defaultWaitTimeoutMs: number;
	minWaitTimeoutMs: number;
}

export interface HybridSubagentsConfig {
	budget: BudgetConfig;
	sessionsDir: string;
	artifactsDir: string;
	worktreesDir: string;
	watchdogEnabled: boolean;
}

export interface UsageTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	weightedTokens?: number;
	costUsd: number;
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

/**
 * Weighted effective token formula:
 * uncachedInput * 1 + cacheWrite * 1 + cacheRead * 0.1 + output * 4
 */
export function computeWeightedTokens(usage: Partial<UsageTotals>): number {
	const input = Math.max(0, usage.inputTokens ?? 0);
	const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
	const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
	const output = Math.max(0, usage.outputTokens ?? 0);
	return Math.round(input + cacheWrite + cacheRead * 0.1 + output * 4);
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

export interface SubagentAttachmentMeta {
	name: string;
	path: string;
	isImage: boolean;
}

export interface WatchdogReport {
	clean: boolean;
	changedFiles: string[];
	diffStat: string;
	warnings: string[];
}

export interface SupervisorNote {
	category?: "technical" | "contract" | "dependency" | "stage" | "decision" | "permission";
	ownerTaskId?: string; checkId?: string; location?: string; evidence?: string;
	timestamp: string;
	kind: "question" | "blocker" | "progress";
	message: string;
}

export interface AgentRecord {
	id: string;
	name: string;
	role: string;
	runner: RunnerKind;
	sandbox: SandboxMode;
	contextMode: ContextMode;
	status: ChildStatus;
	residency: ResidencyState;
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
	usage: UsageTotals;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	lastSummary: string;
	resultRef?: string;
  resultDigest?:string;contextLimit?:number;
	executionId?: string;
	managedByHpd?: boolean;
	lastError?: string;
	watchdog?: WatchdogReport;
	fileArtifacts?: SubagentFileArtifact[];
	runBudget?: SubagentRunBudgetState;
	restoredFromHistory?: boolean;
	originSessionTag?: string;
	supervisorNotes: SupervisorNote[];
}

export interface SubagentToolImage {
	mimeType: string;
	dataUrl: string;
	path?: string;
}

export type PersistedTimelineBlock = {executionId?:string} & (
	| {
		kind: "user_message";
		id: string;
		text: string;
		sender: "parent" | "user" | "scheduler";
		delivery?: "initial" | "steer" | "followUp";
		attachments?: SubagentAttachmentMeta[];
		timestamp: number;
	}
	| {
		kind: "thinking";
		id: string;
		text: string;
		isStreaming: boolean;
		startedAt: number;
		endedAt?: number;
	}
	| {
		kind: "tool";
		callId: string;
		toolName: string;
		args: unknown;
		output: string;
		isError: boolean;
		status: "running" | "done" | "error";
		startedAt: number;
		endedAt?: number;
		images?: SubagentToolImage[];
	}
	| {
		kind: "text";
		id: string;
		text: string;
	});

export interface HistoricalSubagentEntry {
	record: AgentRecord;
	parentSessionTag: string;
	parentSessionId?: string;
	modelSpec?: string;
	thinking?: ThinkingLevel;
	maxTurns?: number;
	resolvedTools?: string[];
	toolTrace?: string[];
	touchedFiles?: string[];
	autoRenewals?: number;
}

export function isPathInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Resolve existing links, including the nearest parent of a file yet to be created. */
export function physicalPath(target: string): string {
	try {
		fs.lstatSync(target);
	} catch (error) {
		const parent = path.dirname(target);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === target) throw error;
		return path.join(physicalPath(parent), path.basename(target));
	}
	return fs.realpathSync.native(target);
}

export function resolveStoragePath(target: string, root?: string): string {
	const windows = process.platform === "win32";
	const validAbs = (value: string) =>
		windows ? /^[a-zA-Z]:[\\/]/.test(value) && !value.slice(2).includes(":") : path.isAbsolute(value);
	if (!validAbs(target)) {
		throw new Error(`Storage requires an absolute path: ${target}`);
	}
	const absolute = path.resolve(target);
	const physical = physicalPath(absolute);
	if (!validAbs(physical) ||
		(root && (!isPathInside(root, absolute) || !isPathInside(physicalPath(root), physical)))) {
		throw new Error(`Storage path leaves its allowed location: ${target} → ${physical}`);
	}
	return physical;
}

export function resolveNonCStorageBase(): string {
	const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envAgentDir && path.isAbsolute(envAgentDir)) {
		return resolveStoragePath(envAgentDir);
	}
	const desktopHome = process.env.EULER_HOME?.trim() || process.env.PI_DESKTOP_HOME?.trim();
	if (desktopHome && path.isAbsolute(desktopHome)) {
		return resolveStoragePath(path.join(desktopHome, "data", "pi"));
	}
	return resolveStoragePath(getAgentDir());
}

export function resolveWorktreesBase(): string {
	const envDir = process.env.PI_SUBAGENTS_WORKTREES_DIR?.trim();
	if (envDir) return envDir;
	const desktopHome = process.env.EULER_HOME?.trim() || process.env.PI_DESKTOP_HOME?.trim();
	if (desktopHome && path.isAbsolute(desktopHome)) {
		return path.join(desktopHome, "data", "worktrees");
	}
	return path.join(resolveNonCStorageBase(), "worktrees");
}

export function createDefaultConfig(): HybridSubagentsConfig {
	const base = resolveNonCStorageBase();
	return {
		budget: {
			maxSpawnsPerSession: 48,
			maxConcurrent: 4,
			maxResident: 6,
			idleEvictMs: 5 * 60 * 1000,
			perRunWeightedTokens: 1_000_000,
			maxTotalTokens: 5_000_000,
			maxAutoRenewals: 2,
			inlineOutputMaxBytes: 8 * 1024,
			defaultWaitTimeoutMs: 60_000,
			minWaitTimeoutMs: 1_500,
		},
		sessionsDir: path.join(base, "subagent-sessions"),
		artifactsDir: path.join(base, "subagent-artifacts"),
		worktreesDir: resolveWorktreesBase(),
		watchdogEnabled: true,
	};
}

export const SUBAGENT_STREAM_EVENT = "hybrid-subagents:event";
export const SUBAGENT_CONTROL_EVENT = "hybrid-subagents:control";

export type SubagentStreamEvent = {executionId?:string} & (
	| { type: "agent_spawned"; agentId: string; timestamp: number; record: AgentRecord }
	| {
		type: "status";
		executionId?: string;
		agentId: string;
		timestamp: number;
		status: ChildStatus;
		residency: ResidencyState;
		turns: number;
		modelLabel?: string;
		externalSessionId?: string;
		worktreePath?: string;
		worktreeBranch?: string;
		runBudget?: SubagentRunBudgetState;
		error?: string;
	}
	| { type: "turn_start"; agentId: string; timestamp: number; turn: number }
	| {
		type: "user_message";
		agentId: string;
		timestamp: number;
		itemId: string;
		text: string;
		sender: "parent" | "user" | "scheduler";
		delivery?: "initial" | "steer" | "followUp";
		attachments?: SubagentAttachmentMeta[];
	}
	| { type: "thinking_delta"; agentId: string; timestamp: number; itemId: string; delta: string }
	| { type: "text_delta"; agentId: string; timestamp: number; itemId: string; delta: string }
	| { type: "tool_start"; agentId: string; timestamp: number; callId: string; toolName: string; args: unknown }
	| { type: "tool_output_delta"; agentId: string; timestamp: number; callId: string; delta: string }
	| { type: "tool_end"; agentId: string; timestamp: number; callId: string; toolName: string; result: string; isError: boolean; images?: SubagentToolImage[] }
	| { type: "usage"; agentId: string; timestamp: number; usage: UsageTotals }
	| { type: "supervisor_note"; executionId?: string; agentId: string; timestamp: number; note: SupervisorNote }
	| { type: "error"; agentId: string; timestamp: number; error: string }
	| { type: "run_end"; agentId: string; timestamp: number; record: AgentRecord });

export type SubagentControlRequest =
	| {
		action: "list";
		reply: (result: {
			ok: boolean;
			agents?: AgentRecord[];
			timelines?: Record<string, PersistedTimelineBlock[]>;
			budget?: ReturnType<any>;
			error?: string;
		}) => void;
	}
	| {
		action: "history";
		cwd?: string;
		limit?: number;
		reply: (result: {
			ok: boolean;
			agents?: HistoricalSubagentEntry[];
			error?: string;
		}) => void;
	}
	| {
		action: "adopt";
		agentId: string;
		sessionTag?: string;
		reply: (result: {
			ok: boolean;
			record?: AgentRecord;
			timeline?: PersistedTimelineBlock[];
			error?: string;
		}) => void;
	}
	| { action: "stop"; agentId?: string; all?: boolean; cleanupWorktree?: boolean; reply: (result: { ok: boolean; notes?: string[]; error?: string }) => void }
	| {
		action: "send";
		expectedExecutionId?: string;
		agentId: string;
		message: string;
		delivery?: "followUp" | "steer";
		sender?: "parent" | "user" | "scheduler";
		checkRunBudget?: () => string | undefined;
		tokenBudget?: number;
		maxTurns?: number;
		attachments?: SubagentAttachmentMeta[];
		reply: (result: { ok: boolean; record?: AgentRecord; error?: string }) => void;
	}
	| {
		action: "inspect";
		agentId: string;
		mode?: "artifact" | "diff" | "files";
		filePath?: string;
		startLine?: number;
		maxLines?: number;
		reply: (result: { ok: boolean; content?: string; fileArtifacts?: SubagentFileArtifact[]; error?: string }) => void;
	}
	| { action: "roles"; cwd?: string; reply: (result: { ok: boolean; roles?: RoleProfile[]; error?: string }) => void }
	| {
		action: "spawn";
		request: {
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
		};
		reply: (result: { ok: boolean; record?: AgentRecord; error?: string }) => void;
	}
	| {
		action: "budget";
		update?: {
			maxTotalTokens?: number;
			perRunWeightedTokens?: number;
			maxConcurrent?: number;
			maxAutoRenewals?: number;
		};
		reply: (result: { ok: boolean; budget?: unknown; expertProtocol?: number; error?: string }) => void;
	};

export function emptyUsage(): UsageTotals {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		weightedTokens: 0,
		costUsd: 0,
		lastContextTokens: 0,
	};
}
