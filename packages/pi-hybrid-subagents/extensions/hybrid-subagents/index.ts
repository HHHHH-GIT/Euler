import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getExternalCliPaths } from "./external-cli.ts";
import { HybridSubagentManager, type SpawnRequest } from "./manager.ts";
import {
	resolveStoragePath, SUBAGENT_CONTROL_EVENT, THINKING_LEVELS,
	type AgentRecord, type RoleProfile, type SubagentControlRequest,
} from "./types.ts";
import { getGitVersion } from "./worktree.ts";

const agentKey = (description = "Agent ID or name.") => Type.String({ minLength: 1, description });
const optionalAgentKey = (description = "Agent ID or name.") => Type.String({ description });
// Pi's schema carries a pi-schema static type. Preserve it in TypeBox's inference
// while retaining a plain string enum for providers that require it.
const enumParam = <const T extends readonly string[]>(values: T, description: string) =>
	Type.Unsafe<T[number]>(StringEnum(values, { description }));
const spawnTask = Type.Object({
	role: Type.String({ minLength: 1, description: "Role name from list_agents." }),
	task: Type.String({ minLength: 1, description: "Assignment and expected result." }),
	name: Type.Optional(Type.String({ description: "Optional friendly name. Leave empty or omit for auto-generated ID." })),
	async: Type.Optional(Type.Boolean({ description: "Return a dispatch receipt immediately. Defaults to true." })),
	context: Type.Optional(enumParam(["fresh", "fork"], "Defaults to the role's context mode.")),
	sandbox: Type.Optional(enumParam(["read-only", "workspace-write"], "Defaults to the role's sandbox. Can restrict the role further.")),
	worktree: Type.Optional(Type.Boolean({ description: "Create an isolated Git worktree and branch on F:." })),
	model: Type.Optional(Type.String({ description: "Optional model ID or provider/model-id. Leave empty or omit to inherit role/parent model." })),
	thinking: Type.Optional(enumParam(THINKING_LEVELS, "Model reasoning level.")),
	cwd: Type.Optional(Type.String({ description: "Optional absolute or parent-relative working directory. Leave empty or omit for parent cwd." })),
	maxTurns: Type.Optional(Type.Integer({ minimum: 0, description: "Optional per-run turn cap. Omit or pass 0 for no turn limit (controlled solely by weighted token budget)." })),
	tokenBudget: Type.Optional(Type.Integer({ minimum: 0, description: "Optional per-run weighted token budget override. Omit or pass 0 for configured default (1M)." })),
});

const MODEL_INHERIT_PLACEHOLDERS = new Set(["", "default", "inherit", "auto", "none", "null"]);

function normalizeSpawnFields(raw: Partial<SpawnRequest> & Record<string, unknown>): Partial<SpawnRequest> {
	const out: Partial<SpawnRequest> = {};
	const role = typeof raw.role === "string" ? raw.role.trim() : "";
	const task = typeof raw.task === "string" ? raw.task.trim() : "";
	if (role) out.role = role;
	if (task) out.task = task;
	if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim();
	if (typeof raw.async === "boolean") out.async = raw.async;
	if (raw.context === "fresh" || raw.context === "fork") out.context = raw.context;
	if (raw.sandbox === "read-only" || raw.sandbox === "workspace-write") out.sandbox = raw.sandbox;
	if (typeof raw.worktree === "boolean") out.worktree = raw.worktree;
	if (typeof raw.model === "string") {
		const trimmed = raw.model.trim();
		if (trimmed && !MODEL_INHERIT_PLACEHOLDERS.has(trimmed.toLowerCase())) {
			out.model = trimmed;
		}
	}
	if (typeof raw.thinking === "string" && (THINKING_LEVELS as readonly string[]).includes(raw.thinking)) {
		out.thinking = raw.thinking as SpawnRequest["thinking"];
	}
	if (typeof raw.cwd === "string" && raw.cwd.trim()) out.cwd = raw.cwd.trim();
	if (typeof raw.maxTurns === "number" && Number.isSafeInteger(raw.maxTurns) && raw.maxTurns >= 1) {
		out.maxTurns = raw.maxTurns;
	}
	// Treat 0 as "use configured default" when coming from strict-schema tool calls;
	// explicit positive integers override the default per-run budget.
	if (typeof raw.tokenBudget === "number" && Number.isSafeInteger(raw.tokenBudget) && raw.tokenBudget > 0) {
		out.tokenBudget = raw.tokenBudget;
	}
	return out;
}

function toolResult<T>(details: T, text = JSON.stringify(details, null, 2)) {
	return { content: [{ type: "text" as const, text }], details };
}

function agentState(record: AgentRecord) {
	return {
		id: record.id, name: record.name, role: record.role, runner: record.runner,
		status: record.status, residency: record.residency, sandbox: record.sandbox,
		context: record.contextMode, model: record.modelLabel, cwd: record.cwd, turns: record.turns,
		usage: record.usage, runBudget: record.runBudget,
		restoredFromHistory: record.restoredFromHistory,
		worktreePath: record.worktreePath, worktreeBranch: record.worktreeBranch,
		artifactPath: record.artifactPath, artifactAvailable: record.artifactAvailable,
		error: record.lastError,
	};
}

function agentResult(record: AgentRecord) {
	return {
		...agentState(record),
		summary: record.lastSummary,
		fileArtifacts: record.fileArtifacts,
		watchdog: record.watchdog,
		supervisorNotes: record.supervisorNotes,
	};
}

function roleState(role: RoleProfile) {
	return {
		name: role.name, description: role.description, runner: role.runner, sandbox: role.sandbox,
		context: role.context, tools: role.tools, maxTurns: role.maxTurns, model: role.model,
		thinking: role.thinking, source: role.sourceScope, sourcePath: role.sourcePath,
	};
}

function directoryCheck(label: string, candidate: string): { ok: boolean; text: string } {
	try {
		const resolved = resolveStoragePath(candidate);
		const stat = fs.statSync(resolved, { throwIfNoEntry: false });
		const status = !stat ? "created on use" : stat.isDirectory() ? "exists" : "expected a directory";
		return { ok: !stat || stat.isDirectory(), text: `${label} · ${resolved} · ${status}` };
	} catch (error) {
		return { ok: false, text: `${label} · ${error instanceof Error ? error.message : String(error)}` };
	}
}

export default function (pi: ExtensionAPI) {
	// Redirect child process temp files into PI_SUBAGENTS_TEMP_DIR / EULER_HOME when configured.
	const eulerHome = process.env.EULER_HOME?.trim() || process.env.PI_DESKTOP_HOME?.trim();
	const configuredTmp = process.env.PI_SUBAGENTS_TEMP_DIR?.trim()
		|| (eulerHome ? path.join(eulerHome, "data", "tmp") : "");
	if (configuredTmp) {
		try {
			fs.mkdirSync(configuredTmp, { recursive: true });
			process.env.TEMP = configuredTmp;
			process.env.TMP = configuredTmp;
			process.env.TMPDIR = configuredTmp;
		} catch {
			// Fall back to existing OS temp if target directory is unavailable
		}
	}
	const manager = new HybridSubagentManager(pi);
	const offControl = pi.events.on(SUBAGENT_CONTROL_EVENT, (payload) => {
		if (payload && typeof payload === "object" && "action" in payload && "reply" in payload) {
			void manager.handleControl(payload as SubagentControlRequest);
		}
	});
	pi.on("session_start", (_event, ctx) => { manager.attachParentContext(ctx); });
	pi.on("session_shutdown", async () => {
		offControl();
		await manager.shutdownAll();
	});

	pi.registerTool({
		name: "spawn_agent",
		label: "Spawn Agent",
		description: "Dispatch one role-based subagent or a parallel batch. Omit async or set it true for a receipt, then use wait_agent.",
		promptSnippet: "spawn_agent dispatches focused child tasks individually or in parallel.",
		parameters: Type.Object({
			...Type.Partial(spawnTask).properties,
			tasks: Type.Optional(Type.Array(spawnTask, { minItems: 0, description: "Optional parallel assignments. For a single subagent, omit tasks or pass []." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { tasks, ...rawSingle } = params;
			const cleanSingle = normalizeSpawnFields(rawSingle as Record<string, unknown>);
			const cleanTasks: SpawnRequest[] = Array.isArray(tasks)
				? tasks
					.map((item) => normalizeSpawnFields(item as unknown as Record<string, unknown>))
					.filter((item): item is SpawnRequest => Boolean(item.role && item.task))
				: [];

			if (cleanTasks.length > 1) {
				const results = await Promise.allSettled(cleanTasks.map((task) => manager.spawn(task, ctx)));
				return toolResult({
					results: results.map((item, index) => item.status === "fulfilled"
						? { index, status: "fulfilled", agent: agentResult(item.value) }
						: { index, status: "rejected", error: item.reason instanceof Error ? item.reason.message : String(item.reason) }),
					budget: manager.budget.snapshot(),
				});
			}

			// Gracefully handle both normal single-task calls AND strict-schema OpenAI Responses relays
			// that force-populate both top-level single fields and a 1-element tasks array simultaneously.
			if (cleanTasks.length === 1) {
				const chosen = cleanTasks[0];
				if (!cleanSingle.role && !cleanSingle.task) {
					const results = await Promise.allSettled([manager.spawn(chosen, ctx)]);
					return toolResult({
						results: results.map((item, index) => item.status === "fulfilled"
							? { index, status: "fulfilled", agent: agentResult(item.value) }
							: { index, status: "rejected", error: item.reason instanceof Error ? item.reason.message : String(item.reason) }),
						budget: manager.budget.snapshot(),
					});
				}
				return toolResult(agentResult(await manager.spawn(chosen, ctx)));
			}

			if (!cleanSingle.role || !cleanSingle.task) throw new Error("Specify role and task, or provide tasks.");
			const assignment: SpawnRequest = { ...cleanSingle, role: cleanSingle.role, task: cleanSingle.task };
			return toolResult(agentResult(await manager.spawn(assignment, ctx)));
		},
	});

	pi.registerTool({
		name: "send_agent",
		label: "Send Agent Message",
		description: "Queue a steer/follow-up message for a running in-process agent, resume a completed/budget_paused/turn-limited/evicted agent (resets both per-run turn counter and weighted token budget to 0), or directly wake a historical subagent from a previous session by ID/name.",
		promptSnippet: "send_agent steers a running agent or resumes a saved/paused/historical subagent with fresh per-run turn and token budgets.",
		parameters: Type.Object({
			agent: agentKey("Agent ID or name (also supports historical subagents from earlier sessions)."),
			message: Type.String({ minLength: 1, description: "Instructions or an answer to the agent's question." }),
			delivery: Type.Optional(enumParam(["followUp", "steer"], "Defaults to followUp.")),
			tokenBudget: Type.Optional(Type.Integer({ minimum: 0, description: "Optional per-run weighted token budget override for this resumed run (omit or 0 for default)." })),
			maxTurns: Type.Optional(Type.Integer({ minimum: 0, description: "Optional per-run turn cap override for this resumed run (omit or 0 for no turn limit; controlled by weighted token budget)." })),
			async: Type.Optional(Type.Boolean({ description: "Return immediately after delivery. Defaults to true." })),
		}),
		async execute(_id, params) {
			const tokenBudget = typeof params.tokenBudget === "number" && params.tokenBudget > 0 ? params.tokenBudget : undefined;
			const maxTurns = typeof params.maxTurns === "number" && params.maxTurns >= 1 ? params.maxTurns : undefined;
			return toolResult(agentResult(await manager.send({ agent: params.agent, message: params.message, delivery: params.delivery, async: params.async, tokenBudget, maxTurns, sender: "parent" })));
		},
	});

	pi.registerTool({
		name: "wait_agent",
		label: "Wait for Agents",
		description: "Wait for selected agents, or all currently active agents. Returns summaries, artifact paths, watchdog findings and shared budget.",
		promptSnippet: "wait_agent collects completed results and reports agents still running.",
		parameters: Type.Object({
			agents: Type.Optional(Type.Array(optionalAgentKey(), { minItems: 0, description: "Omit or pass [] to watch all currently active agents." })),
			wait_all: Type.Optional(Type.Boolean({ description: "Wait for every selected agent. Defaults to true." })),
			timeout_ms: Type.Optional(Type.Integer({ minimum: 1500, maximum: 300000, description: "Wait timeout in milliseconds. Defaults to 60000." })),
		}),
		async execute(_id, params, signal) {
			const filteredAgents = Array.isArray(params.agents)
				? params.agents.map((a) => a.trim()).filter(Boolean)
				: undefined;
			const outcome = await manager.wait(
				{ agents: filteredAgents && filteredAgents.length > 0 ? filteredAgents : undefined, waitAll: params.wait_all, timeoutMs: params.timeout_ms },
				signal,
			);
			return toolResult({ ...outcome, completed: outcome.completed.map(agentResult), stillRunning: outcome.stillRunning.map(agentState) });
		},
	});

	pi.registerTool({
		name: "list_agents",
		label: "List Agents",
		description: "List current session's subagents (including those restored after restart) with state, residency, weighted token budget and usage. Optionally include role profiles or historical subagents from earlier sessions.",
		promptSnippet: "list_agents shows fleet status, restored subagents, shared weighted-token budget, roles, and optional cross-session history.",
		parameters: Type.Object({
			include_roles: Type.Optional(Type.Boolean({ description: "Include available roles and their defaults." })),
			include_history: Type.Optional(Type.Boolean({ description: "Include historical subagents from other past sessions in this workspace so they can be woken with send_agent." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return toolResult({
				agents: manager.listAgents().map(agentState),
				budget: manager.budget.snapshot(),
				roles: params.include_roles ? [...manager.getRoles(ctx.cwd).values()].map(roleState) : undefined,
				historicalAgents: params.include_history
					? manager.listHistoricalAgents({ cwd: ctx.cwd, limit: 30 }).map((h) => ({
						...agentState(h.record),
						parentSessionTag: h.parentSessionTag,
						updatedAt: h.record.updatedAt,
					}))
					: undefined,
			});
		},
	});

	pi.registerTool({
		name: "stop_agent",
		label: "Stop Agents",
		description: "Stop one agent or the entire fleet. Explicit cleanup removes the managed worktree, its local changes and branch.",
		promptSnippet: "stop_agent cancels runs and can clean up their managed worktrees.",
		parameters: Type.Object({
			agent: Type.Optional(optionalAgentKey("Agent ID or name. Leave empty when all is true.")),
			all: Type.Optional(Type.Boolean({ description: "Stop all agents." })),
			cleanup_worktree: Type.Optional(Type.Boolean({ description: "Delete the managed worktree and branch, including unmerged changes." })),
		}),
		async execute(_id, params) {
			const cleanAgent = typeof params.agent === "string" ? params.agent.trim() : "";
			const stopAll = Boolean(params.all && (!cleanAgent || cleanAgent.toLowerCase() === "all"));
			const targetAgent = stopAll ? undefined : (cleanAgent || undefined);
			return toolResult({ stopped: await manager.stop({ agent: targetAgent, all: stopAll, cleanupWorktree: params.cleanup_worktree }) });
		},
	});

	pi.registerTool({
		name: "inspect_agent",
		label: "Inspect Agent",
		description: "Read a line range from the full artifact, or get the agent workspace's staged and unstaged Git diff.",
		promptSnippet: "inspect_agent reads artifact pages or the agent workspace diff.",
		parameters: Type.Object({
			agent: agentKey(),
			mode: Type.Optional(enumParam(["artifact", "diff"], "Defaults to artifact.")),
			start_line: Type.Optional(Type.Integer({ minimum: 1, description: "First artifact line, numbered from 1." })),
			max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Number of artifact lines to read. Defaults to 160." })),
		}),
		async execute(_id, params) {
			const mode = params.mode ?? "artifact";
			const text = manager.inspectAgent(params.agent, mode, params.start_line, params.max_lines);
			return toolResult({ agent: params.agent, mode }, text);
		},
	});

	pi.registerCommand("agents", {
		description: "Show roles, subagents and their shared budget.",
		async handler(_args, ctx) {
			const roles = [...manager.getRoles(ctx.cwd).values()].map((role) =>
				`${role.name} · ${role.sandbox}/${role.runner} · ${role.description}`);
			const agents = manager.listAgents().map((agent) =>
				`${agent.name} (${agent.id}) · ${agent.status}/${agent.residency} · ${agent.turns} turns · ${agent.usage.totalTokens} tokens`);
			ctx.ui.notify(["Roles", ...roles, "", "Fleet", ...(agents.length ? agents : ["No agents yet."]), "", manager.budget.formatShort()].join("\n"), "info");
		},
	});

	pi.registerCommand("agent-inspect", {
		description: "Read an agent artifact summary or diff. Usage /agent-inspect <idOrName> [diff]",
		async handler(args, ctx) {
			const [agent, mode, extra] = args.trim().split(/\s+/);
			if (!agent || (mode && mode !== "diff") || extra) throw new Error("Usage /agent-inspect <idOrName> [diff]");
			ctx.ui.notify(manager.inspectAgent(agent, mode === "diff" ? mode : "artifact", 1, 45), "info");
		},
	});

	pi.registerCommand("agent-stop", {
		description: "Stop agents. Usage /agent-stop <idOrName|all> [--cleanup-worktree]",
		async handler(args, ctx) {
			const [agent, flag, extra] = args.trim().split(/\s+/);
			if (!agent || (flag && flag !== "--cleanup-worktree") || extra) throw new Error("Usage /agent-stop <idOrName|all> [--cleanup-worktree]");
			const notes = await manager.stop({ agent, all: agent.toLowerCase() === "all", cleanupWorktree: Boolean(flag) });
			ctx.ui.notify(notes.join("\n") || "No agents to stop.", "info");
		},
	});

	pi.registerCommand("agent-budget", {
		description: "Show or adjust weighted token budgets. Usage /agent-budget [perRunWeightedTokens] [maxSessionWeightedTokens]",
		async handler(args, ctx) {
			const values = args.trim().split(/\s+/).filter(Boolean);
			if (values.length > 2) throw new Error("Usage /agent-budget [perRunWeightedTokens] [maxSessionWeightedTokens]");
			if (values.length > 0) {
				const update: Parameters<typeof manager.budget.updateLimits>[0] = { perRunWeightedTokens: Number(values[0]) };
				if (values.length > 1) update.maxTotalTokens = Number(values[1]);
				manager.updateBudgetLimits(update);
			}
			ctx.ui.notify(manager.budget.formatShort(), "info");
		},
	});

	pi.registerCommand("agent-doctor", {
		description: "Check storage paths, roles, Git and external CLI helper configuration.",
		async handler(_args, ctx) {
			const { sessionsDir, artifactsDir, worktreesDir } = manager.config;
			const checks = [
				directoryCheck("Sessions", sessionsDir), directoryCheck("Artifacts", artifactsDir),
				directoryCheck("Worktrees", worktreesDir), directoryCheck("Process temp", os.tmpdir()),
			];
			const roles = [...manager.getRoles(ctx.cwd).values()].map((role) => `${role.name} (${role.sourceScope})`);
			const git = getGitVersion(ctx.cwd);
			for (const runner of ["codex-cli", "claude-cli"] as const) {
				const { script, temp, state } = getExternalCliPaths(runner);
				const present = path.isAbsolute(script) && Boolean(fs.statSync(script, { throwIfNoEntry: false })?.isFile());
				checks.push({ ok: present, text: `${runner} helper · ${present ? "present (read-only script)" : "missing"} · ${script}` });
				checks.push(directoryCheck(`${runner} temp`, temp), directoryCheck(`${runner} state`, state));
			}
			ctx.ui.notify([
				...checks.map((check) => `${check.ok ? "OK" : "CHECK"} · ${check.text}`),
				`${git ? "OK" : "CHECK"} · Git · ${git ?? "unavailable"}`,
				`Roles (${roles.length}) · ${roles.join(", ") || "none"}`,
			].join("\n"), checks.every((check) => check.ok) && git && roles.length ? "info" : "warning");
		},
	});
}
