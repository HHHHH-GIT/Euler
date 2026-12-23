import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { evaluateReadOnlyShellCommand, evaluateWorkspaceWriteShellCommand } from "./shell-policy.ts";
import { isPathInside, physicalPath, type SandboxMode, type SupervisorNote } from "./types.ts";

export const CONTACT_SUPERVISOR_TOOL = "contact_supervisor";
export const CHILD_MEMORY_READ_TOOLS = ["memory_list", "memory_search", "memory_read"] as const;
const MEMORY_HIDDEN_NAMES = new Set([".git", ".gitignore", "memory-state.json", "memory-config.json", "phase2_workspace_diff.md"]);

export function isChildMemoryReadEnabled(memoryRoot: string): boolean {
	try {
		if (!fs.statSync(memoryRoot, { throwIfNoEntry: false })?.isDirectory()) return false;
		const cfgPath = path.join(memoryRoot, "memory-config.json");
		if (fs.existsSync(cfgPath)) {
			const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { enabled?: boolean; subagentReadEnabled?: boolean };
			if (cfg.enabled === false || cfg.subagentReadEnabled === false) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function resolveChildMemoryPath(memoryRoot: string, relPath: string): { absPath: string; relPath: string } {
	const root = path.resolve(memoryRoot);
	const cleaned = relPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
	if (!cleaned || cleaned === ".") return { absPath: root, relPath: "" };
	const parts = cleaned.split("/").filter(Boolean);
	if (parts.some((p) => p === ".." || p === "." || MEMORY_HIDDEN_NAMES.has(p.toLowerCase()))) {
		throw new Error(`Disallowed memory path: ${relPath}`);
	}
	const absPath = path.resolve(root, cleaned);
	if (!isPathInside(root, absPath)) throw new Error(`Memory path outside root: ${relPath}`);
	return { absPath, relPath: path.relative(root, absPath).replaceAll("\\", "/") };
}
const READ_TOOLS = ["read", "grep", "find", "ls"];
const MUTATING_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SENSITIVE_PATH = /(?:^|[\\/])(?:\.git(?:[\\/]|$)|\.env(?:\.[^\\/]+)?$)|^c:[\\/](?:Windows|Program Files|ProgramData)[\\/]/i;

export function resolveChildTools(options: {
	sandbox: SandboxMode;
	roleTools?: string[];
	parentActiveTools: string[];
}): string[] {
	const ceiling = new Set([...READ_TOOLS, ...SHELL_TOOLS]);
	if (options.sandbox === "workspace-write") {
		for (const tool of MUTATING_TOOLS) ceiling.add(tool);
	}
	const defaults = options.sandbox === "workspace-write" ? [...ceiling] : [...READ_TOOLS, ...SHELL_TOOLS];
	const parent = new Set(options.parentActiveTools);
	const readSet = new Set(READ_TOOLS);
	// Pi's default parent session enables read/bash/edit/write (using bash instead of grep/find/ls).
	// Allow pure read-only inspection tools whenever the parent can read/inspect, while keeping
	// strict monotonic intersection for mutating and shell tools.
	const parentCanInspect = parent.has("read") || parent.has("bash") || parent.has("powershell");
	return [
		...new Set(
			(options.roleTools ?? defaults).filter(
				(tool) => ceiling.has(tool) && (parent.has(tool) || (readSet.has(tool) && parentCanInspect)),
			),
		),
	];
}

export function evaluateShellCommand(
	command: string,
	sandbox: SandboxMode,
	shell: string = "bash",
): { allowed: boolean; reason?: string; command?: string } {
	if (sandbox === "read-only") {
		return evaluateReadOnlyShellCommand(command, shell);
	}
	return evaluateWorkspaceWriteShellCommand(command);
}

export function evaluateMutationPath(
	filePath: string,
	workspaceRoot: string,
	sandbox: SandboxMode,
): { allowed: boolean; reason?: string; path?: string } {
	if (sandbox === "read-only") {
		return { allowed: false, reason: "Write blocked by the read-only policy." };
	}
	// Align @ and Unicode spaces with Pi's edit/write resolvers. Require conventional paths
	// so Pi and Node also agree on the drive and target.
	const target = filePath.replace(/^@/, "").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	const windows = process.platform === "win32";
	if (!target.trim() || /^(~(?:[/\\]|$)|file:)/i.test(target) || target.includes("\0") ||
		(windows && (/^[/\\]/.test(target) || /^[a-z]:(?![/\\])/i.test(target) ||
			target.replace(/^[a-z]:/i, "").includes(":") ||
			target.split(/[\\/]/).some((part) => /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
				(part !== "." && part !== ".." && /[ .]$/.test(part)))))) {
		return { allowed: false, reason: `Use an unambiguous workspace path: ${filePath}` };
	}

	const resolved = path.resolve(workspaceRoot, target);
	try {
		const root = physicalPath(workspaceRoot);
		const physical = physicalPath(resolved);
		if (!isPathInside(workspaceRoot, resolved) || !isPathInside(root, physical)) {
			return { allowed: false, reason: `Write blocked outside workspace "${workspaceRoot}": ${filePath}` };
		}
		if (SENSITIVE_PATH.test(resolved) || SENSITIVE_PATH.test(physical)) {
			return { allowed: false, reason: `Write blocked on protected path: ${filePath}` };
		}
		return { allowed: true, path: physical };
	} catch (error) {
		return { allowed: false, reason: `Cannot verify write path "${filePath}": ${String(error)}` };
	}
}

export function createChildGuardExtension(options: {
	agentId: string;
	workspaceRoot: string;
	sandbox: SandboxMode;
	memoryRoot?: string;
	onSupervisorNote: (note: SupervisorNote) => void;
	onBudgetCheck: () => { exceeded: boolean; reason?: string };
	getRunBudgetNudge?: () => string | null;
	isSoftHandoffActive?: () => boolean;
	isWaitingForReply?: () => boolean;
  writeScope?:()=>string[]|undefined;
}): InlineExtension {
	return {
		name: `hybrid-child-guard-${options.agentId}`,
		factory(pi) {
			// Transient tail budget injection (use-once-and-discard; never written to history so KV cache prefix stays intact).
			pi.on("context", (event) => {
				const nudge = options.getRunBudgetNudge?.();
				if (!nudge || event.messages.length === 0) return;

				const next = [...event.messages];
				const lastIdx = next.length - 1;
				const last = next[lastIdx];

				if (last.role === "user" || last.role === "toolResult" || last.role === "custom") {
					if (typeof last.content === "string") {
						next[lastIdx] = { ...last, content: `${last.content}\n\n${nudge}` };
					} else if (Array.isArray(last.content)) {
						next[lastIdx] = {
							...last,
							content: [...last.content, { type: "text" as const, text: `\n\n${nudge}` }],
						};
					} else {
						next.push({
							role: "user",
							content: [{ type: "text", text: nudge }],
							timestamp: Date.now(),
						});
					}
				} else {
					next.push({
						role: "user",
						content: [{ type: "text", text: nudge }],
						timestamp: Date.now(),
					});
				}
				return { messages: next };
			});

			pi.on("tool_call", (event) => {
				if (options.isWaitingForReply?.()) {
					return { block: true, reason: "问题已记录，当前步骤已暂停。请立即结束本轮，等待调度器明确回复。" };
				}
				const budget = options.onBudgetCheck();
				if (budget.exceeded) return { block: true, terminate: true, reason: budget.reason };

				if (options.isSoftHandoffActive?.() && event.toolName !== CONTACT_SUPERVISOR_TOOL) {
					return {
						block: true,
						reason: "本轮已进入软预算交接阶段，禁止继续调用读写/探索工具。请立即输出结构化进度与交接报告。",
					};
				}

				const { toolName } = event;
				const input = event.input as Record<string, unknown>;
				if (MUTATING_TOOLS.has(toolName)) {
					const check = evaluateMutationPath(String(input.path ?? ""), options.workspaceRoot, options.sandbox);
					if (!check.allowed) return { block: true, reason: check.reason };
					const scope=options.writeScope?.();
          if (scope?.length && check.path) {
            const rel=path.relative(physicalPath(options.workspaceRoot),check.path).replaceAll("\\","/");
            if (!scope.some(raw=>{
              const name=raw.replaceAll("\\","/").replace(/^\.\//,"").replace(/\/+$/,"");
              if (name===".") return true;
              if (/[*?[]/.test(name)) return path.matchesGlob(rel,name);
              return rel===name || rel.startsWith(name+"/");
            })) return {block:true,reason:"写入位置超出本次派发的文件范围。请向协调员说明缺口。"};
          }
          input.path = check.path;
				}
				if (SHELL_TOOLS.has(toolName)) {
					const check = evaluateShellCommand(String(input.command ?? ""), options.sandbox, toolName);
					if (!check.allowed) return { block: true, reason: check.reason };
					if (check.command) input.command = check.command;
				}
			});

			pi.registerTool({
				name: CONTACT_SUPERVISOR_TOOL,
				label: "Contact Supervisor",
				description: "Send a question, blocker, or milestone to the parent agent.",
				promptSnippet: "contact_supervisor sends a question, blocker, or milestone to the parent agent.",
				parameters: Type.Object({
					kind: Type.Unsafe<SupervisorNote["kind"]>(StringEnum(["question", "blocker", "progress"] as const)),
					message: Type.String({ minLength: 1 }),
					category: Type.Optional(Type.Unsafe<NonNullable<SupervisorNote["category"]>>(StringEnum(["technical", "contract", "dependency", "stage", "decision", "permission"] as const))),
					ownerTaskId: Type.Optional(Type.String({ maxLength: 120 })),
					checkId: Type.Optional(Type.String({ maxLength: 120 })),
					location: Type.Optional(Type.String({ maxLength: 500 })),
					evidence: Type.Optional(Type.String({ maxLength: 2000 })),
				}),
				async execute(_toolCallId, params) {
					const note: SupervisorNote = { timestamp: new Date().toISOString(), ...params };
					options.onSupervisorNote(note);
					return {
						content: [{ type: "text", text: "Message recorded. If blocked, report partial findings and finish the turn." }],
						details: note,
					};
				},
			});

			if (options.memoryRoot && isChildMemoryReadEnabled(options.memoryRoot)) {
				const memoryRoot = path.resolve(options.memoryRoot);
				pi.registerTool({
					name: "memory_list",
					label: "列出记忆",
					description: "List files inside the shared read-only Pi memory folder (e.g. memory_summary.md, rollout_summaries/, extensions/ad_hoc/notes/).",
					promptSnippet: "memory_list lists available read-only memory files.",
					annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
					parameters: Type.Object({
						path: Type.Optional(Type.String({ description: "Relative subdirectory inside memories root." })),
					}),
					async execute(_id, params) {
						try {
							const { absPath } = resolveChildMemoryPath(memoryRoot, params.path ?? "");
							const entries = fs.readdirSync(absPath, { withFileTypes: true })
								.filter((d) => !MEMORY_HIDDEN_NAMES.has(d.name.toLowerCase()) && !d.name.endsWith(".tmp") && !d.name.endsWith(".lock"))
								.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
							if (entries.length === 0) return { content: [{ type: "text", text: "（目录为空）" }], details: { count: 0 } };
							const lines = entries.map((d) => {
								const rel = path.relative(memoryRoot, path.join(absPath, d.name)).replaceAll("\\", "/");
								return d.isDirectory() ? `[DIR]  ${rel}/` : `[FILE] ${rel}`;
							});
							return { content: [{ type: "text", text: lines.join("\n") }], details: { count: entries.length } };
						} catch (error) {
							return { content: [{ type: "text", text: `列出记忆失败：${String(error)}` }], details: { count: 0 } };
						}
					},
				});

				pi.registerTool({
					name: "memory_search",
					label: "检索记忆",
					description: "Search across shared read-only Pi memory files (memory_summary.md, rollout_summaries/*.md, extensions/ad_hoc/notes/*.md) by keyword.",
					promptSnippet: "memory_search searches prior session memories and user preferences (read-only).",
					annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
					parameters: Type.Object({
						query: Type.String({ minLength: 1, description: "Search keyword or phrase." }),
						maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 40 })),
					}),
					async execute(_id, params) {
						const q = params.query.trim().toLowerCase();
						const limit = Math.max(1, Math.min(40, Math.round(params.maxResults ?? 15)));
						const files: string[] = [];
						const summaryPath = path.join(memoryRoot, "memory_summary.md");
						if (fs.existsSync(summaryPath)) files.push(summaryPath);
						for (const sub of ["rollout_summaries", path.join("extensions", "ad_hoc", "notes")]) {
							const dir = path.join(memoryRoot, sub);
							if (!fs.existsSync(dir)) continue;
							for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
								if (d.isFile() && d.name.toLowerCase().endsWith(".md")) files.push(path.join(dir, d.name));
							}
						}
						const hits: string[] = [];
						for (const file of files) {
							let text = "";
							try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
							const rel = path.relative(memoryRoot, file).replaceAll("\\", "/");
							const lines = text.split(/\r?\n/);
							for (let i = 0; i < lines.length; i++) {
								if (lines[i].toLowerCase().includes(q)) {
									hits.push(`${rel}:${i + 1} | ${lines[i].trim().slice(0, 220)}`);
									if (hits.length >= limit) break;
								}
							}
							if (hits.length >= limit) break;
						}
						return {
							content: [{ type: "text", text: hits.length ? `共命中 ${hits.length} 条：\n${hits.join("\n")}` : `未命中与「${params.query}」相关的记忆。` }],
							details: { count: hits.length },
						};
					},
				});

				pi.registerTool({
					name: "memory_read",
					label: "读取记忆",
					description: "Read a specific shared memory file with line numbers (read-only).",
					promptSnippet: "memory_read reads a file inside the Pi memory store (read-only).",
					annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
					parameters: Type.Object({
						path: Type.String({ minLength: 1, description: "Relative path inside memories root (e.g. memory_summary.md)." }),
						lineOffset: Type.Optional(Type.Number({ minimum: 1 })),
						maxLines: Type.Optional(Type.Number({ minimum: 1, maximum: 300 })),
					}),
					async execute(_id, params) {
						try {
							const { absPath, relPath } = resolveChildMemoryPath(memoryRoot, params.path);
							if (!relPath || !fs.statSync(absPath, { throwIfNoEntry: false })?.isFile()) {
								return { content: [{ type: "text", text: `未找到记忆文件：${params.path}` }], details: { ok: false } };
							}
							const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
							const start = Math.max(1, Math.min(lines.length, Math.round(params.lineOffset ?? 1)));
							const count = Math.max(1, Math.min(300, Math.round(params.maxLines ?? 140)));
							const end = Math.min(lines.length, start + count - 1);
							const body = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join("\n");
							return { content: [{ type: "text", text: `文件：${relPath}\n\n${body}` }], details: { ok: true, relPath } };
						} catch (error) {
							return { content: [{ type: "text", text: `读取记忆失败：${String(error)}` }], details: { ok: false } };
						}
					},
				});
			}
		},
	};
}
