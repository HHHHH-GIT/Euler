import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ContextMode, RoleProfile, RunnerKind, SandboxMode } from "./types.ts";
import { resolveNonCStorageBase, THINKING_LEVELS } from "./types.ts";

const SANDBOXES = new Set<SandboxMode>(["read-only", "workspace-write"]);
const CONTEXTS = new Set<ContextMode>(["fresh", "fork"]);
const RUNNERS = new Set<RunnerKind>(["in-process", "codex-cli", "claude-cli"]);

function loadRoleFile(filePath: string, scope: RoleProfile["sourceScope"]): RoleProfile | null {
	try {
		const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
		const { frontmatter: meta, body } = parseFrontmatter(raw);
		const fallbackName = path.basename(filePath, path.extname(filePath));
		const name = String(meta.name ?? fallbackName).trim().toLowerCase();
		if (!name) return null;

		const sandbox = meta.sandbox as SandboxMode;
		const context = meta.context as ContextMode;
		const runner = meta.runner as RunnerKind;
		const tools = Array.isArray(meta.tools)
			? meta.tools.filter((tool): tool is string => typeof tool === "string")
			: typeof meta.tools === "string" ? meta.tools.split(/[,\s]+/) : undefined;
		const maxTurns = Number(meta.maxTurns);

		return {
			name,
			description: typeof meta.description === "string" ? meta.description : `Specialized ${name} subagent`,
			sandbox: SANDBOXES.has(sandbox) ? sandbox : "read-only",
			context: CONTEXTS.has(context) ? context : "fresh",
			runner: RUNNERS.has(runner) ? runner : "in-process",
			tools: tools?.map((tool) => tool.trim()).filter(Boolean),
			model: typeof meta.model === "string" ? meta.model.trim() || undefined : undefined,
			thinking: THINKING_LEVELS.find((level) => level === meta.thinking),
			maxTurns: Number.isSafeInteger(maxTurns) && maxTurns >= 0 ? maxTurns : 0,
			systemPrompt: body.trim() || `Complete the assigned ${name} task and report your evidence.`,
			sourcePath: filePath,
			sourceScope: scope,
		};
	} catch {
		return null;
	}
}

function loadRolesFromDir(dirPath: string, scope: RoleProfile["sourceScope"]): RoleProfile[] {
	if (!fs.existsSync(dirPath)) return [];
	const roles: RoleProfile[] = [];
	for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
		const role = loadRoleFile(path.join(dirPath, entry.name), scope);
		if (role) roles.push(role);
	}
	return roles;
}

export function getBuiltinAgentsDir(): string {
	return fileURLToPath(new URL("../../agents/", import.meta.url));
}

/** Override order: package agents, user agents, then trusted project agents. */
export function discoverRoles(cwd: string, includeProjectRoles = true): Map<string, RoleProfile> {
	const dirs: Array<[string, RoleProfile["sourceScope"]]> = [
		[getBuiltinAgentsDir(), "builtin"],
		[path.join(resolveNonCStorageBase(), "agents"), "user"],
	];
	if (includeProjectRoles) dirs.push([path.join(cwd, ".pi", "agents"), "project"]);

	const roles = new Map<string, RoleProfile>();
	for (const [dir, scope] of dirs) {
		for (const role of loadRolesFromDir(dir, scope)) roles.set(role.name, role);
	}
	return roles;
}
