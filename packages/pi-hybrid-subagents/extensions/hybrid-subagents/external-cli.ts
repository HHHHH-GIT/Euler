import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { computeWeightedTokens, emptyUsage, resolveNonCStorageBase, resolveStoragePath, type SandboxMode, type UsageTotals } from "./types.ts";

export type ExternalRunner = "codex-cli" | "claude-cli";

export interface ExternalRunResult {
	exitCode: number;
	message: string;
	sessionId?: string;
	model?: string;
	error?: string;
	usage?: UsageTotals;
}

export type ExternalStreamChunk =
	| { type: "session_meta"; sessionId?: string; model?: string; provider?: string }
	| { type: "thinking_delta"; itemId: string; delta: string }
	| { type: "text_delta"; itemId: string; delta: string }
	| { type: "tool_start"; callId: string; toolName: string; args: unknown }
	| { type: "tool_output_delta"; callId: string; delta: string }
	| { type: "tool_end"; callId: string; toolName: string; result: string; isError: boolean }
	| { type: "usage"; usage: UsageTotals }
	| { type: "error"; error: string };

export function getExternalCliPaths(runner: ExternalRunner) {
	const codex = runner === "codex-cli";
	const name = codex ? "codex" : "claude";
	const scriptName = `invoke_${name}.ps1`;
	const pyName = codex ? "codex_app_client.py" : "claude_runner.py";
	const piScriptsDir = path.join(resolveNonCStorageBase(), "skills", name, "scripts");
	const legacyScriptsDir = path.join(os.homedir(), ".gemini", "config", "skills", name, "scripts");
	const resolveFile = (fileName: string) => {
		const piCandidate = path.join(piScriptsDir, fileName);
		if (fs.statSync(piCandidate, { throwIfNoEntry: false })?.isFile()) return piCandidate;
		return path.join(legacyScriptsDir, fileName);
	};
	const desktopHome = process.env.EULER_HOME?.trim() || process.env.PI_DESKTOP_HOME?.trim();
	const defaultTemp = desktopHome
		? path.join(desktopHome, "data", "external-cli", `pi-${name}`)
		: path.join(os.tmpdir(), `pi-subagents-${name}`);
	return {
		script: (codex ? process.env.PI_SUBAGENTS_CODEX_SCRIPT : process.env.PI_SUBAGENTS_CLAUDE_SCRIPT) ??
			resolveFile(scriptName),
		pythonRunner: (codex ? process.env.PI_SUBAGENTS_CODEX_PY : process.env.PI_SUBAGENTS_CLAUDE_PY) ??
			resolveFile(pyName),
		temp: defaultTemp,
		state: codex
			? process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
			: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
	};
}

function parseUsageFromSummary(runner: ExternalRunner, summary: Record<string, unknown>): UsageTotals | undefined {
	if (runner === "codex-cli") {
		const tu = summary.token_usage as Record<string, unknown> | undefined;
		if (!tu || typeof tu !== "object") return undefined;
		const usage = emptyUsage();
		const cached = Number(tu.cachedInputTokens ?? tu.cached_input_tokens ?? 0) || 0;
		const totalInput = Number(tu.inputTokens ?? tu.input_tokens ?? 0) || 0;
		const out = Number(tu.outputTokens ?? tu.output_tokens ?? 0) || 0;
		const lastCtx = Number(tu.last_context_tokens ?? totalInput) || totalInput;
		usage.cacheReadTokens = cached;
		usage.inputTokens = Math.max(0, totalInput - cached);
		usage.outputTokens = out;
		usage.totalTokens = Number(tu.totalTokens ?? tu.total_tokens ?? (totalInput + out)) || (usage.inputTokens + usage.cacheReadTokens + usage.outputTokens);
		usage.weightedTokens = computeWeightedTokens(usage);
		usage.lastContextTokens = lastCtx;
		return usage;
	}
	const u = summary.usage as Record<string, unknown> | undefined;
	const costUsd = Number(summary.cost_usd ?? 0) || 0;
	if (!u && !costUsd) return undefined;
	const usage = emptyUsage();
	usage.inputTokens = Number(u?.input_tokens ?? 0) || 0;
	usage.cacheReadTokens = Number(u?.cache_read_input_tokens ?? 0) || 0;
	usage.cacheWriteTokens = Number(u?.cache_creation_input_tokens ?? 0) || 0;
	usage.outputTokens = Number(u?.output_tokens ?? 0) || 0;
	usage.totalTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
	usage.weightedTokens = computeWeightedTokens(usage);
	usage.lastContextTokens = Number(u?.last_context_tokens ?? (usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)) || 0;
	usage.costUsd = costUsd;
	return usage;
}

function resolveExternalTimeoutSeconds(): number {
	const envOverride = process.env.PI_SUBAGENTS_EXTERNAL_TIMEOUT_SEC;
	if (envOverride !== undefined && envOverride.trim() !== "") {
		const parsed = Number(envOverride);
		if (Number.isFinite(parsed)) return Math.max(0, parsed);
	}
	if (process.env.EULER_GUI === "1" || process.env.PI_DESKTOP_GUI === "1") return 0;
	return 300;
}

function resolvePythonExecutable(): string {
	return process.env.PI_SUBAGENTS_PYTHON || (process.platform === "win32" ? "python" : "python3");
}

function hardKillTree(child: ChildProcess): void {
	if (child.exitCode !== null) return;
	if (process.platform === "win32" && child.pid) {
		const kill = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		kill.once("error", () => child.kill());
		kill.once("exit", (code) => { if (code !== 0) child.kill(); });
	} else {
		child.kill("SIGKILL");
	}
}

function dispatchStreamEvent(
	runner: ExternalRunner,
	se: Record<string, unknown>,
	onStreamEvent?: (chunk: ExternalStreamChunk) => void,
	onFallbackText?: (delta: string) => void,
): void {
	const t = String(se.type ?? "");
	if (t === "usage") {
		const parsedUsage = parseUsageFromSummary(runner, se);
		if (parsedUsage) onStreamEvent?.({ type: "usage", usage: parsedUsage });
	} else if (t === "session_meta") {
		onStreamEvent?.({
			type: "session_meta",
			sessionId: typeof se.sessionId === "string" ? se.sessionId : undefined,
			model: typeof se.model === "string" ? se.model : undefined,
			provider: typeof se.provider === "string" ? se.provider : undefined,
		});
	} else if (t === "thinking_delta" && typeof se.delta === "string") {
		onStreamEvent?.({ type: "thinking_delta", itemId: String(se.itemId ?? "thinking"), delta: se.delta });
	} else if (t === "text_delta" && typeof se.delta === "string") {
		onFallbackText?.(se.delta);
		onStreamEvent?.({ type: "text_delta", itemId: String(se.itemId ?? "text"), delta: se.delta });
	} else if (t === "tool_start") {
		onStreamEvent?.({
			type: "tool_start",
			callId: String(se.callId ?? ""),
			toolName: String(se.toolName ?? "tool"),
			args: se.args ?? {},
		});
	} else if (t === "tool_output_delta" && typeof se.delta === "string") {
		onStreamEvent?.({ type: "tool_output_delta", callId: String(se.callId ?? ""), delta: se.delta });
	} else if (t === "tool_end") {
		onStreamEvent?.({
			type: "tool_end",
			callId: String(se.callId ?? ""),
			toolName: String(se.toolName ?? "tool"),
			result: String(se.result ?? ""),
			isError: Boolean(se.isError),
		});
	} else if (t === "error") {
		onStreamEvent?.({ type: "error", error: String(se.error ?? "") });
	}
}

interface ActiveTurnHandlers {
	outFile: string;
	promptFile: string;
	fallbackMessage: string;
	onStreamEvent?: (chunk: ExternalStreamChunk) => void;
	signal?: AbortSignal;
	onAbort: () => void;
	resolve: (result: ExternalRunResult) => void;
}

class WarmCodexWorker {
	private stdoutRemainder = "";
	private stderr = "";
	private closed = false;
	private activeTurn?: ActiveTurnHandlers;
	private idleTimer?: NodeJS.Timeout;
	private readonly idleMs = 5 * 60 * 1000;

	constructor(
		readonly agentId: string,
		readonly child: ChildProcess,
		private readonly onClosed: () => void,
	) {
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			const combined = this.stdoutRemainder + chunk;
			const lines = combined.split(/\r?\n/);
			this.stdoutRemainder = lines.pop() ?? "";
			for (const line of lines) this.handleLine(line);
		});
		child.stderr?.on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-8000);
		});
		child.once("close", (code) => {
			this.closed = true;
			if (this.idleTimer) clearTimeout(this.idleTimer);
			if (this.stdoutRemainder.trim()) this.handleLine(this.stdoutRemainder);
			if (this.activeTurn) {
				const turn = this.activeTurn;
				this.activeTurn = undefined;
				turn.signal?.removeEventListener("abort", turn.onAbort);
				this.cleanupFiles(turn.promptFile, turn.outFile);
				turn.resolve({
					exitCode: turn.signal?.aborted ? 1 : (code ?? 1),
					message: turn.fallbackMessage.trim(),
					error: this.stderr.trim() || `Warm codex worker closed unexpectedly (code=${code ?? 1}).`,
				});
			}
			this.onClosed();
		});
	}

	get isAlive(): boolean {
		return !this.closed && this.child.exitCode === null && Boolean(this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable);
	}

	private cleanupFiles(promptFile: string, outFile: string): void {
		try { fs.rmSync(promptFile, { force: true }); } catch { /* ignore */ }
		try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
	}

	private bumpIdleTimer(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => this.close(), this.idleMs);
		this.idleTimer.unref();
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		try {
			const obj = JSON.parse(trimmed) as Record<string, unknown>;
			if (obj && typeof obj === "object" && obj.stream_event && typeof obj.stream_event === "object") {
				dispatchStreamEvent("codex-cli", obj.stream_event as Record<string, unknown>, this.activeTurn?.onStreamEvent, (delta) => {
					if (this.activeTurn) this.activeTurn.fallbackMessage += delta;
				});
				return;
			}
			if (obj && typeof obj === "object" && obj.turn_result && typeof obj.turn_result === "object") {
				const summary = obj.turn_result as Record<string, unknown>;
				const turn = this.activeTurn;
				if (!turn) return;
				this.activeTurn = undefined;
				turn.signal?.removeEventListener("abort", turn.onAbort);
				let message = "";
				try {
					if (fs.existsSync(turn.outFile)) message = fs.readFileSync(turn.outFile, "utf8").trim();
				} catch { /* ignore */ }
				if (!message) message = turn.fallbackMessage.trim();
				this.cleanupFiles(turn.promptFile, turn.outFile);

				const summaryErrors = Array.isArray(summary.errors)
					? (summary.errors as unknown[]).map(String).filter(Boolean).join("\n")
					: undefined;
				const sessionId = typeof summary.thread_id === "string" && summary.thread_id ? summary.thread_id : undefined;
				const model = typeof summary.model === "string" && summary.model ? summary.model : undefined;
				const usage = parseUsageFromSummary("codex-cli", summary);
				const summaryExit = typeof summary.exit_code === "number" ? summary.exit_code : 0;
				const exitCode = turn.signal?.aborted ? 1 : summaryExit;

				this.bumpIdleTimer();
				turn.resolve({
					exitCode,
					message,
					sessionId,
					model,
					usage,
					error: exitCode !== 0 ? summaryErrors || this.stderr.trim() || `Exited with code ${exitCode}` : undefined,
				});
			}
		} catch {
			// Ignore stray stdout noise
		}
	}

	attachInitialTurn(promptFile: string, outFile: string, signal?: AbortSignal, onStreamEvent?: (chunk: ExternalStreamChunk) => void): Promise<ExternalRunResult> {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		return new Promise((resolve) => {
			let killTimer: NodeJS.Timeout | undefined;
			const onAbort = () => {
				try {
					if (this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable) {
						this.child.stdin.write(`${JSON.stringify({ cmd: "interrupt" })}\n`);
					}
				} catch { /* ignore */ }
				killTimer = setTimeout(() => hardKillTree(this.child), 2500);
				killTimer.unref();
			};
			this.activeTurn = {
				outFile,
				promptFile,
				fallbackMessage: "",
				onStreamEvent,
				signal,
				onAbort,
				resolve: (res) => {
					if (killTimer) clearTimeout(killTimer);
					resolve(res);
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
		});
	}

	runFollowUpTurn(promptFile: string, outFile: string, timeoutSeconds: number, signal?: AbortSignal, onStreamEvent?: (chunk: ExternalStreamChunk) => void): Promise<ExternalRunResult> {
		const promise = this.attachInitialTurn(promptFile, outFile, signal, onStreamEvent);
		try {
			this.child.stdin?.write(`${JSON.stringify({ cmd: "turn", prompt_file: promptFile, out_file: outFile, timeout: timeoutSeconds })}\n`);
		} catch (err) {
			this.close();
			return Promise.resolve({
				exitCode: 1,
				message: "",
				error: err instanceof Error ? err.message : String(err),
			});
		}
		return promise;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		try {
			if (this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable) {
				this.child.stdin.write(`${JSON.stringify({ cmd: "close" })}\n`);
				this.child.stdin.end();
			}
		} catch { /* ignore */ }
		const t = setTimeout(() => hardKillTree(this.child), 1200);
		t.unref();
	}
}

const warmCodexWorkers = new Map<string, WarmCodexWorker>();

export function closeExternalWorker(agentId: string): void {
	const worker = warmCodexWorkers.get(agentId);
	if (worker) {
		warmCodexWorkers.delete(agentId);
		worker.close();
	}
}

export function closeAllExternalWorkers(): void {
	for (const worker of warmCodexWorkers.values()) worker.close();
	warmCodexWorkers.clear();
}

/**
 * Cross-engine streaming bridge:
 * - For `codex-cli`: runs `--slim --persistent` in a warm resident worker per subagent so multi-turn
 *   follow-ups reuse the exact same `codex app-server` process & prompt-cache key (80%-98% cache hit).
 * - For `claude-cli`: runs `--slim` (`--disable-slash-commands --strict-mcp-config --exclude-dynamic-system-prompt-sections`)
 *   and passes role instructions via `--append-system-prompt-file` so system prefixes stay slim & cache-friendly.
 */
export function runExternalCliSubagent(options: {
	agentId?: string;
	runner: ExternalRunner;
	workdir: string;
	sandbox: SandboxMode;
	prompt: string;
	systemPrompt?: string;
	resumeSessionId?: string;
	model?: string;
	thinking?: ThinkingLevel;
	signal?: AbortSignal;
	timeoutSeconds?: number;
	onStreamEvent?: (chunk: ExternalStreamChunk) => void;
}): Promise<ExternalRunResult> {
	options.signal?.throwIfAborted();
	const paths = getExternalCliPaths(options.runner);
	const runnerPath = paths.pythonRunner;
	if (!path.isAbsolute(runnerPath) || !fs.statSync(runnerPath, { throwIfNoEntry: false })?.isFile()) {
		return Promise.resolve({
			exitCode: 127,
			message: "",
			error: `External Python runner not found: ${runnerPath}`,
		});
	}

	const temp = resolveStoragePath(paths.temp);
	const state = resolveStoragePath(paths.state);
	const promptDir = resolveStoragePath(path.join(temp, "prompts"), temp);
	const outDir = resolveStoragePath(path.join(temp, "outputs"), temp);
	const procTmp = resolveStoragePath(path.join(temp, "tmp"), temp);
	fs.mkdirSync(promptDir, { recursive: true });
	fs.mkdirSync(outDir, { recursive: true });
	fs.mkdirSync(procTmp, { recursive: true });

	const runToken = randomUUID();
	const promptFile = path.join(promptDir, `pi_subagent_${runToken}.txt`);
	const outFile = path.join(outDir, `pi_subagent_${runToken}.out.txt`);
	fs.writeFileSync(promptFile, options.prompt, { encoding: "utf8", flag: "wx" });
	const timeoutSec = options.timeoutSeconds ?? resolveExternalTimeoutSeconds();

	// Fast path: reuse warm persistent Codex worker if alive for this subagent!
	if (options.runner === "codex-cli" && options.agentId) {
		const existing = warmCodexWorkers.get(options.agentId);
		if (existing?.isAlive) {
			return existing.runFollowUpTurn(promptFile, outFile, timeoutSec, options.signal, options.onStreamEvent);
		}
		if (existing) warmCodexWorkers.delete(options.agentId);
	}

	let sysPromptFile: string | undefined;
	if (options.runner === "claude-cli" && options.systemPrompt?.trim()) {
		sysPromptFile = path.join(promptDir, `pi_subagent_${runToken}.sys.txt`);
		fs.writeFileSync(sysPromptFile, options.systemPrompt, { encoding: "utf8", flag: "wx" });
	}

	const usePersistentCodex = options.runner === "codex-cli" && Boolean(options.agentId);
	const pyArgs: string[] = [
		"-u",
		runnerPath,
		"--mode",
		options.resumeSessionId ? "resume" : "exec",
		"--workdir",
		options.workdir,
		"--prompt-file",
		promptFile,
		"--out-file",
		outFile,
		"--timeout",
		String(timeoutSec),
		"--stream-events",
		"--watch-stdin",
		"--slim",
	];
	if (usePersistentCodex) {
		pyArgs.push("--persistent");
	}
	if (options.resumeSessionId) {
		pyArgs.push("--session-id", options.resumeSessionId);
	}
	if (options.model) {
		pyArgs.push("--model", options.model);
	}
	if (options.runner === "codex-cli") {
		pyArgs.push("--sandbox", options.sandbox);
		if (options.thinking && !["off", "minimal"].includes(options.thinking)) {
			const effort = options.thinking === "max" ? "xhigh" : options.thinking;
			pyArgs.push("--effort", effort);
		}
	} else {
		pyArgs.push("--permission-mode", "bypassPermissions");
		if (options.sandbox === "read-only") pyArgs.push("--read-only");
		if (sysPromptFile) pyArgs.push("--append-system-prompt-file", sysPromptFile);
		if (options.thinking && !["off", "minimal"].includes(options.thinking)) {
			const effort = options.thinking === "xhigh" ? "high" : options.thinking;
			pyArgs.push("--effort", effort);
		}
	}

	const cleanTempFiles = () => {
		try { fs.rmSync(promptFile, { force: true }); } catch { /* ignore */ }
		try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
		if (sysPromptFile) {
			try { fs.rmSync(sysPromptFile, { force: true }); } catch { /* ignore */ }
		}
	};

	let child: ChildProcess;
	try {
		child = spawn(resolvePythonExecutable(), pyArgs, {
			cwd: options.workdir,
			env: {
				...process.env,
				PYTHONUTF8: "1",
				PYTHONUNBUFFERED: "1",
				TEMP: procTmp,
				TMP: procTmp,
				TMPDIR: procTmp,
				[options.runner === "codex-cli" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: state,
			},
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch (error) {
		cleanTempFiles();
		throw error;
	}

	if (usePersistentCodex && options.agentId) {
		const agentId = options.agentId;
		const worker = new WarmCodexWorker(agentId, child, () => {
			if (warmCodexWorkers.get(agentId) === worker) warmCodexWorkers.delete(agentId);
		});
		warmCodexWorkers.set(agentId, worker);
		return worker.attachInitialTurn(promptFile, outFile, options.signal, options.onStreamEvent);
	}

	return new Promise((resolve) => {
		let stdoutRemainder = "";
		let stderr = "";
		let finalSummary: Record<string, unknown> | undefined;
		let fallbackMessage = "";
		let killTimer: NodeJS.Timeout | undefined;

		const handleLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			try {
				const obj = JSON.parse(trimmed) as Record<string, unknown>;
				if (obj && typeof obj === "object" && obj.stream_event && typeof obj.stream_event === "object") {
					dispatchStreamEvent(options.runner, obj.stream_event as Record<string, unknown>, options.onStreamEvent, (delta) => {
						fallbackMessage += delta;
					});
					return;
				}
				if (obj && typeof obj === "object" && "exit_code" in obj && "out_file" in obj) {
					finalSummary = obj;
				}
			} catch {
				// Ignore stray non-JSON stdout noise
			}
		};

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			const combined = stdoutRemainder + chunk;
			const lines = combined.split(/\r?\n/);
			stdoutRemainder = lines.pop() ?? "";
			for (const line of lines) handleLine(line);
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});

		const onAbort = () => {
			try {
				if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
					child.stdin.write(`${JSON.stringify({ cmd: "interrupt" })}\n`);
					child.stdin.end();
				}
			} catch { /* ignore */ }
			killTimer = setTimeout(() => hardKillTree(child), 2000);
			killTimer.unref();
		};

		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) onAbort();

		let launchError: string | undefined;
		child.once("error", (err) => { launchError = err.message; });
		child.once("close", (code) => {
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			if (stdoutRemainder.trim()) handleLine(stdoutRemainder);

			let message = "";
			try {
				if (fs.existsSync(outFile)) message = fs.readFileSync(outFile, "utf8").trim();
			} catch { /* ignore */ }
			if (!message) message = fallbackMessage.trim();
			cleanTempFiles();

			const summaryErrors = Array.isArray(finalSummary?.errors)
				? (finalSummary.errors as unknown[]).map(String).filter(Boolean).join("\n")
				: undefined;
			const sessionId =
				(typeof finalSummary?.thread_id === "string" && finalSummary.thread_id) ||
				(typeof finalSummary?.session_id === "string" && finalSummary.session_id) ||
				undefined;
			const model =
				(typeof finalSummary?.model === "string" && finalSummary.model) ||
				(Array.isArray(finalSummary?.models) && finalSummary.models.length > 0 ? String(finalSummary.models[0]) : undefined);
			const usage = finalSummary ? parseUsageFromSummary(options.runner, finalSummary) : undefined;
			const summaryExit = typeof finalSummary?.exit_code === "number" ? finalSummary.exit_code : undefined;
			const exitCode = options.signal?.aborted ? 1 : (summaryExit ?? code ?? 1);

			resolve({
				exitCode,
				message,
				sessionId,
				model,
				usage,
				error: exitCode !== 0
					? launchError || summaryErrors || stderr.trim() || `Exited with code ${exitCode}`
					: undefined,
			});
		});
	});
}
