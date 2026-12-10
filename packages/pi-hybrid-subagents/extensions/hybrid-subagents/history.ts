import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	computeWeightedTokens,
	emptyUsage,
	resolveStoragePath,
	type AgentRecord,
	type BudgetConfig,
	type ChildStatus,
	type ContextMode,
	type HistoricalSubagentEntry,
	type PersistedTimelineBlock,
	type RunnerKind,
	type SandboxMode,
} from "./types.ts";

const BUDGET_FILE_NAME = "subagent-budget.json";
const FLEET_STATE_FILE_NAME = "fleet-state.json";
const MAX_TIMELINE_BLOCKS = 240;

type BudgetPrefKeys = Pick<BudgetConfig, "maxTotalTokens" | "perRunWeightedTokens" | "maxConcurrent" | "maxAutoRenewals">;

interface FleetStateFile {
	version: 1;
	parentSessionTag: string;
	parentSessionId: string;
	updatedAt: number;
	agents: HistoricalSubagentEntry[];
}

function atomicWriteJson(targetPath: string, payload: unknown): void {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
	try {
		fs.renameSync(tmpPath, targetPath);
	} catch {
		// Windows fallback if rename races with reader
		fs.copyFileSync(tmpPath, targetPath);
		try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
	}
}

export function loadBudgetPreferences(agentDir: string): Partial<BudgetPrefKeys> {
	try {
		const file = resolveStoragePath(path.join(agentDir, BUDGET_FILE_NAME), agentDir);
		if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return {};
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
		const out: Partial<BudgetPrefKeys> = {};
		if (typeof raw.perRunWeightedTokens === "number" && Number.isSafeInteger(raw.perRunWeightedTokens) && raw.perRunWeightedTokens >= 0) {
			out.perRunWeightedTokens = raw.perRunWeightedTokens;
		}
		if (typeof raw.maxTotalTokens === "number" && Number.isSafeInteger(raw.maxTotalTokens) && raw.maxTotalTokens >= 0) {
			out.maxTotalTokens = raw.maxTotalTokens;
		}
		if (typeof raw.maxConcurrent === "number" && Number.isSafeInteger(raw.maxConcurrent) && raw.maxConcurrent >= 1) {
			out.maxConcurrent = raw.maxConcurrent;
		}
		if (typeof raw.maxAutoRenewals === "number" && Number.isSafeInteger(raw.maxAutoRenewals) && raw.maxAutoRenewals >= 0 && raw.maxAutoRenewals <= 20) {
			out.maxAutoRenewals = raw.maxAutoRenewals;
		}
		return out;
	} catch {
		return {};
	}
}

export function saveBudgetPreferences(agentDir: string, cfg: BudgetPrefKeys): void {
	try {
		const file = resolveStoragePath(path.join(agentDir, BUDGET_FILE_NAME), agentDir);
		atomicWriteJson(file, {
			version: 1,
			updatedAt: Date.now(),
			perRunWeightedTokens: cfg.perRunWeightedTokens,
			maxTotalTokens: cfg.maxTotalTokens,
			maxConcurrent: cfg.maxConcurrent,
			maxAutoRenewals: cfg.maxAutoRenewals,
		});
	} catch {
		// Ignore non-fatal persistence errors
	}
}

function sanitizeRecordForRestore(record: AgentRecord, sessionTag: string): AgentRecord {
	const clone = structuredClone(record);
	if (clone.status === "running" || clone.status === "queued") {
		clone.status = "aborted";
		clone.completedAt ??= clone.updatedAt;
	}
	clone.residency = clone.runner === "in-process" ? "evicted" : "external";
	clone.usage = {
		...emptyUsage(),
		...clone.usage,
		weightedTokens: clone.usage?.weightedTokens ?? computeWeightedTokens(clone.usage ?? {}),
	};
	clone.restoredFromHistory = true;
	clone.originSessionTag ??= sessionTag;
	clone.fileArtifacts ??= [];
	clone.supervisorNotes ??= [];
	return clone;
}

function sanitizeTimelineForSave(blocks: PersistedTimelineBlock[]): PersistedTimelineBlock[] {
	const sliced = blocks.length > MAX_TIMELINE_BLOCKS ? blocks.slice(-MAX_TIMELINE_BLOCKS) : blocks;
	const now = Date.now();
	return sliced.map((blk) => {
		if (blk.kind === "thinking") {
			return {
				...blk,
				isStreaming: false,
				endedAt: blk.endedAt ?? now,
				text: blk.text.length > 24_000 ? `${blk.text.slice(0, 24_000)}\n…[truncated]` : blk.text,
			};
		}
		if (blk.kind === "tool") {
			return {
				...blk,
				status: blk.status === "running" ? "error" : blk.status,
				isError: blk.status === "running" ? true : blk.isError,
				endedAt: blk.endedAt ?? now,
				output: blk.output.length > 8_000 ? blk.output.slice(0, 8_000) : blk.output,
			};
		}
		if (blk.kind === "text") {
			return {
				...blk,
				text: blk.text.length > 64_000 ? `${blk.text.slice(0, 64_000)}\n…[truncated]` : blk.text,
			};
		}
		return blk;
	});
}

export function saveAgentTimeline(
	artifactsDir: string,
	sessionTag: string,
	agentId: string,
	blocks: PersistedTimelineBlock[],
): void {
	try {
		const target = resolveStoragePath(path.join(artifactsDir, sessionTag, `${agentId}.timeline.json`), artifactsDir);
		atomicWriteJson(target, {
			version: 1,
			agentId,
			updatedAt: Date.now(),
			blocks: sanitizeTimelineForSave(blocks),
		});
	} catch {
		// Non-fatal timeline persistence failure
	}
}

export function loadAgentTimeline(
	artifactsDir: string,
	sessionTag: string,
	agentId: string,
	fallbackRecord?: AgentRecord,
): PersistedTimelineBlock[] {
	try {
		const target = resolveStoragePath(path.join(artifactsDir, sessionTag, `${agentId}.timeline.json`), artifactsDir);
		if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
			const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { blocks?: PersistedTimelineBlock[] };
			if (Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
				return sanitizeTimelineForSave(parsed.blocks);
			}
		}
	} catch {
		// Fall through to synthesized fallback
	}

	if (!fallbackRecord) return [];
	const fallback: PersistedTimelineBlock[] = [];
	if (fallbackRecord.task) {
		fallback.push({
			kind: "user_message",
			id: `restored-initial-${fallbackRecord.id}`,
			text: fallbackRecord.task,
			sender: "parent",
			delivery: "initial",
			timestamp: fallbackRecord.createdAt,
		});
	}
	if (fallbackRecord.lastSummary) {
		fallback.push({
			kind: "text",
			id: `restored-output-${fallbackRecord.id}`,
			text: fallbackRecord.lastSummary,
		});
	}
	return fallback;
}

export function saveFleetState(
	artifactsDir: string,
	parentSessionTag: string,
	parentSessionId: string,
	entries: HistoricalSubagentEntry[],
): void {
	try {
		const target = resolveStoragePath(path.join(artifactsDir, parentSessionTag, FLEET_STATE_FILE_NAME), artifactsDir);
		const payload: FleetStateFile = {
			version: 1,
			parentSessionTag,
			parentSessionId,
			updatedAt: Date.now(),
			agents: entries,
		};
		atomicWriteJson(target, payload);
	} catch {
		// Ignore non-fatal persistence errors
	}
}

function parseLegacyArtifactMarkdown(filePath: string, parentSessionTag: string): HistoricalSubagentEntry | null {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const lines = raw.split(/\r?\n/);
		const headerMatch = /^#\s+Subagent Artifact:\s+(.+?)\s+\(([^)]+)\)\s*$/.exec(lines[0] ?? "");
		if (!headerMatch) return null;

		const name = headerMatch[1].trim();
		const id = headerMatch[2].trim();
		const roleLine = raw.match(/^- \*\*Role\*\*:\s+`([^`]+)`\s+\(`([^`]+)`,\s*sandbox=`([^`]+)`,\s*context=`([^`]+)`\)/m);
		const statusLine = raw.match(/^- \*\*Status\*\*:\s+`([^`]+)`/m);
		const modelLine = raw.match(/^- \*\*Model\*\*:\s+`([^`]+)`/m);
		const workdirLine = raw.match(/^- \*\*Workdir\*\*:\s+`([^`]+)`/m);
		const wtLine = raw.match(/^- \*\*Worktree Branch\*\*:\s+`([^`]+)`\s+\(`([^`]+)`\)/m);
		const sessionFileLine = raw.match(/^- \*\*Session File\*\*:\s+`([^`]+)`/m);
		const extSessionLine = raw.match(/^- \*\*External Session ID\*\*:\s+`([^`]+)`/m);
		const turnsLine = raw.match(
			/^- \*\*Turns\*\*:\s+(\d+)\s+\|\s+\*\*Tokens\*\*:\s+in=(\d+),\s*cacheRead=(\d+),\s*out=(\d+),\s*total=(\d+)(?:\s*\|\s*\*\*Cost\*\*:\s*\$([0-9.]+))?/m,
		);
		const updatedLine = raw.match(/^- \*\*Updated\*\*:\s+(.+)$/m);

		const role = roleLine?.[1] ?? "worker";
		const runnerRaw = roleLine?.[2] ?? "in-process";
		const runner: RunnerKind =
			runnerRaw === "codex-cli" || runnerRaw === "claude-cli" ? runnerRaw : "in-process";
		const sandbox: SandboxMode = roleLine?.[3] === "workspace-write" ? "workspace-write" : "read-only";
		const contextMode: ContextMode = roleLine?.[4] === "fork" ? "fork" : "fresh";
		const rawStatus = (statusLine?.[1] ?? "completed") as ChildStatus;
		const status: ChildStatus =
			rawStatus === "running" || rawStatus === "queued" ? "aborted" : rawStatus;
		const modelLabel = modelLine?.[1] ?? runner;
		const cwd = workdirLine?.[1] ?? "";
		if (!cwd) return null;

		const stat = fs.statSync(filePath);
		const updatedAt = updatedLine ? Date.parse(updatedLine[1].trim()) || stat.mtimeMs : stat.mtimeMs;
		const createdAt = Math.min(updatedAt, stat.birthtimeMs || updatedAt);

		const usage = emptyUsage();
		if (turnsLine) {
			usage.inputTokens = Number(turnsLine[2]) || 0;
			usage.cacheReadTokens = Number(turnsLine[3]) || 0;
			usage.outputTokens = Number(turnsLine[4]) || 0;
			usage.totalTokens = Number(turnsLine[5]) || 0;
			usage.costUsd = Number(turnsLine[6]) || 0;
			usage.weightedTokens = computeWeightedTokens(usage);
		}

		const extractSection = (heading: string): string => {
			const idx = raw.indexOf(`\n## ${heading}\n`);
			if (idx < 0) return "";
			const rest = raw.slice(idx + heading.length + 5);
			const nextHeading = rest.search(/\n## [^\n]+\n/);
			return (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest).trim();
		};

		const task = extractSection("Assigned Task");
		const finalOut = extractSection("Final Output");
		const lastSummary = finalOut === "(empty output)" ? "" : finalOut.slice(0, 8192);
		const traceSection = extractSection("Tool Execution Trace");
		const toolTrace = traceSection
			? traceSection.split(/\r?\n/).map((l) => l.replace(/^- /, "").trim()).filter(Boolean)
			: [];

		const record: AgentRecord = {
			id,
			name,
			role,
			runner,
			sandbox,
			contextMode,
			status,
			residency: runner === "in-process" ? "evicted" : "external",
			cwd,
			originCwd: cwd,
			worktreeBranch: wtLine?.[1],
			worktreePath: wtLine?.[2],
			sessionFile: sessionFileLine?.[1],
			externalSessionId: extSessionLine?.[1],
			artifactPath: filePath,
			artifactAvailable: true,
			modelLabel,
			task,
			turns: turnsLine ? Number(turnsLine[1]) || 0 : 0,
			usage,
			createdAt,
			updatedAt,
			completedAt: updatedAt,
			lastSummary,
			fileArtifacts: [],
			restoredFromHistory: true,
			originSessionTag: parentSessionTag,
			supervisorNotes: [],
		};

		return {
			record,
			parentSessionTag,
			modelSpec: modelLabel && modelLabel !== runner ? modelLabel : undefined,
			toolTrace,
			touchedFiles: [],
			autoRenewals: 0,
		};
	} catch {
		return null;
	}
}

export function loadSessionFleetState(
	artifactsDir: string,
	parentSessionTag: string,
	parentSessionId?: string,
): HistoricalSubagentEntry[] {
	const sessionDir = resolveStoragePath(path.join(artifactsDir, parentSessionTag), artifactsDir);
	if (!fs.statSync(sessionDir, { throwIfNoEntry: false })?.isDirectory()) return [];

	const byId = new Map<string, HistoricalSubagentEntry>();

	// 1. Load structured fleet-state.json if available
	const stateFile = path.join(sessionDir, FLEET_STATE_FILE_NAME);
	if (fs.statSync(stateFile, { throwIfNoEntry: false })?.isFile()) {
		try {
			const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as FleetStateFile;
			const idMatches = !parentSessionId || !parsed.parentSessionId || parsed.parentSessionId === parentSessionId;
			if (idMatches && Array.isArray(parsed.agents)) {
				for (const item of parsed.agents) {
					if (!item?.record?.id) continue;
					byId.set(item.record.id, {
						...item,
						parentSessionTag: item.parentSessionTag || parentSessionTag,
						parentSessionId: item.parentSessionId || parsed.parentSessionId,
						record: sanitizeRecordForRestore(item.record, item.parentSessionTag || parentSessionTag),
					});
				}
			}
		} catch {
			// Fall back to markdown scan
		}
	}

	// 2. Merge legacy .md artifacts from the same session folder (covers pre-upgrade sessions!)
	try {
		for (const name of fs.readdirSync(sessionDir)) {
			if (!name.endsWith(".md")) continue;
			const mdPath = path.join(sessionDir, name);
			const parsed = parseLegacyArtifactMarkdown(mdPath, parentSessionTag);
			if (parsed && !byId.has(parsed.record.id)) {
				byId.set(parsed.record.id, parsed);
			}
		}
	} catch {
		// Ignore scan errors
	}

	return [...byId.values()].sort((a, b) => a.record.createdAt - b.record.createdAt);
}

function sameDir(a: string, b: string): boolean {
	const norm = (v: string) => path.resolve(v).replace(/[\\/]+$/, "").toLowerCase();
	return norm(a) === norm(b);
}

export function listAllHistoricalSubagents(
	artifactsDir: string,
	options?: {
		excludeSessionTag?: string;
		excludeIds?: Set<string>;
		cwd?: string;
		limit?: number;
	},
): HistoricalSubagentEntry[] {
	const root = resolveStoragePath(artifactsDir);
	if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];

	const byId = new Map<string, HistoricalSubagentEntry>();
	let dirs: fs.Dirent[] = [];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
	} catch {
		return [];
	}

	for (const d of dirs) {
		if (options?.excludeSessionTag && d.name === options.excludeSessionTag) continue;
		const entries = loadSessionFleetState(root, d.name);
		for (const entry of entries) {
			const id = entry.record.id;
			if (options?.excludeIds?.has(id)) continue;
			if (options?.cwd && !sameDir(entry.record.originCwd || entry.record.cwd, options.cwd)) continue;
			const prev = byId.get(id);
			if (!prev || entry.record.updatedAt > prev.record.updatedAt) {
				byId.set(id, entry);
			}
		}
	}

	const sorted = [...byId.values()].sort((a, b) => b.record.updatedAt - a.record.updatedAt);
	const limit = options?.limit ?? 60;
	return limit > 0 ? sorted.slice(0, limit) : sorted;
}

export function findHistoricalSubagent(
	artifactsDir: string,
	idOrName: string,
	preferredSessionTag?: string,
): HistoricalSubagentEntry | undefined {
	const key = idOrName.trim().toLowerCase();
	if (!key) return undefined;

	if (preferredSessionTag) {
		const local = loadSessionFleetState(artifactsDir, preferredSessionTag);
		const exactLocal = local.find(({ record }) => record.id.toLowerCase() === key || record.name.toLowerCase() === key);
		if (exactLocal) return exactLocal;
	}

	const all = listAllHistoricalSubagents(artifactsDir, { limit: 0 });
	const exact = all.find(({ record }) => record.id.toLowerCase() === key || record.name.toLowerCase() === key);
	if (exact) return exact;
	const prefixed = all.filter(({ record }) => record.id.toLowerCase().startsWith(key));
	if (prefixed.length === 1) return prefixed[0];
	return undefined;
}
