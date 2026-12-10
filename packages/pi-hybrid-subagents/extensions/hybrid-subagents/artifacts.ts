import * as fs from "node:fs";
import * as path from "node:path";
import { resolveStoragePath, type AgentRecord } from "./types.ts";

export function truncateInlineOutput(text: string, maxBytes: number): { text: string; truncated: boolean; totalBytes: number } {
	const raw = text || "";
	const buf = Buffer.from(raw, "utf8");
	if (buf.byteLength <= maxBytes) {
		return { text: raw, truncated: false, totalBytes: buf.byteLength };
	}
	const notice = `\n\n... [output truncated: ${buf.byteLength} bytes total; full output saved to artifact file — use inspect_agent] ...\n\n`;
	const excerptBudget = Math.max(0, maxBytes - Buffer.byteLength(notice));
	let headEnd = Math.floor(excerptBudget * 0.7);
	let tailStart = buf.byteLength - (excerptBudget - headEnd);
	while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd--;
	while (tailStart < buf.byteLength && (buf[tailStart] & 0xc0) === 0x80) tailStart++;
	const omitted = excerptBudget > 0 ? notice : "...".slice(0, maxBytes);
	return {
		text: buf.subarray(0, headEnd).toString("utf8") + omitted + buf.subarray(tailStart).toString("utf8"),
		truncated: true,
		totalBytes: buf.byteLength,
	};
}

export function writeAgentArtifact(options: {
	record: AgentRecord;
	fullText: string;
	toolTrace: string[];
	artifactsDir: string;
}): string {
	const { record, fullText, toolTrace } = options;
	const artifactPath = resolveStoragePath(record.artifactPath, options.artifactsDir);
	const dir = path.dirname(artifactPath);
	fs.mkdirSync(dir, { recursive: true });

	const sections: string[] = [
		`# Subagent Artifact: ${record.name} (${record.id})`,
		"",
		`- **Role**: \`${record.role}\` (\`${record.runner}\`, sandbox=\`${record.sandbox}\`, context=\`${record.contextMode}\`)`,
		`- **Status**: \`${record.status}\` | **Residency**: \`${record.residency}\``,
		`- **Model**: \`${record.modelLabel}\``,
		`- **Workdir**: \`${record.cwd}\``,
	];

	if (record.worktreeBranch) {
		sections.push(`- **Worktree Branch**: \`${record.worktreeBranch}\` (\`${record.worktreePath}\`)`);
	}
	if (record.sessionFile) {
		sections.push(`- **Session File**: \`${record.sessionFile}\``);
	}
	if (record.externalSessionId) {
		sections.push(`- **External Session ID**: \`${record.externalSessionId}\``);
	}
	sections.push(
		`- **Turns**: ${record.turns} | **Tokens**: in=${record.usage.inputTokens}, cacheRead=${record.usage.cacheReadTokens}, out=${record.usage.outputTokens}, total=${record.usage.totalTokens} | **Cost**: $${record.usage.costUsd.toFixed(4)}`,
		`- **Updated**: ${new Date(record.updatedAt).toISOString()}`,
		"",
		"## Assigned Task",
		"",
		record.task,
		"",
	);

	if (record.supervisorNotes.length > 0) {
		sections.push("## Supervisor Notes", "");
		for (const n of record.supervisorNotes) {
			sections.push(`- [${n.timestamp}] **${n.kind}**: ${n.message}`);
		}
		sections.push("");
	}

	if (record.watchdog) {
		sections.push("## Watchdog Report", "");
		sections.push(`- **Clean**: ${record.watchdog.clean}`);
		if (record.watchdog.warnings.length > 0) {
			sections.push("- **Warnings**:");
			for (const w of record.watchdog.warnings) {
				sections.push(`  - ⚠️ ${w}`);
			}
		}
		if (record.watchdog.changedFiles.length > 0) {
			sections.push("- **Changed Files**:");
			for (const f of record.watchdog.changedFiles) {
				sections.push(`  - \`${f}\``);
			}
		}
		if (record.watchdog.diffStat) {
			sections.push("", "```text", record.watchdog.diffStat, "```");
		}
		sections.push("");
	}

	if (toolTrace.length > 0) {
		sections.push("## Tool Execution Trace", "");
		for (const line of toolTrace.slice(-80)) {
			sections.push(`- ${line}`);
		}
		sections.push("");
	}

	if (record.lastError) {
		sections.push("## Error", "", "```text", record.lastError, "```", "");
	}

	sections.push("## Final Output", "", fullText || "(empty output)", "");

	fs.writeFileSync(artifactPath, sections.join("\n"), "utf8");
	return artifactPath;
}

export function readAgentArtifactSlice(artifactPath: string, startLine = 1, maxLines = 160): string {
	if (!fs.existsSync(artifactPath)) {
		return `Artifact file not found: ${artifactPath}`;
	}
	const lines = fs.readFileSync(artifactPath, "utf8").split(/\r?\n/);
	if (lines[lines.length - 1] === "") lines.pop();
	const from = Math.max(0, startLine - 1);
	if (from >= lines.length) return `[Artifact ${artifactPath} — no lines at ${startLine}; ${lines.length} lines total]`;
	const to = Math.min(lines.length, from + Math.max(1, maxLines));
	const body = lines
		.slice(from, to)
		.map((l, idx) => `${from + idx + 1}: ${l}`)
		.join("\n");
	const header = `[Artifact ${artifactPath} — lines ${from + 1}-${to} of ${lines.length}]`;
	return `${header}\n${body}`;
}
