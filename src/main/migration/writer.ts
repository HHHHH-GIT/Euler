import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  McpServerConfigDto,
  MigrationExecuteRequest,
  MigrationExecuteResult,
  MigrationSourceId,
} from "@shared/ipc";
import type { SettingsStore } from "../settings-store";
import { scanMigrationSources, type DetectionEnvironment } from "./detect";
import type { NormalizedMessage, NormalizedSession, ParsedMcpCandidate, ParsedSkillCandidate } from "./parsers";

const SOURCE_BADGE: Record<MigrationSourceId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "AGY",
};

function shortEntryId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

export function encodePiSessionDir(agentDir: string, cwd: string): string {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolve(agentDir), "sessions", safePath);
}

function isExistingDir(p: string): boolean {
  try {
    return Boolean(statSync(p, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

/**
 * Normalize message stream so every `assistant` toolCall is immediately followed by
 * an exact matching `toolResult` (synthesizing a safe placeholder when source logs
 * omitted the result, and dropping orphan `toolResult`s). This guarantees seamless
 * follow-up chatting on strict OpenAI / Anthropic / Gemini endpoints.
 */
export function pairMessagesForPi(messages: NormalizedMessage[]): NormalizedMessage[] {
  const resultByCallId = new Map<string, Extract<NormalizedMessage, { role: "toolResult" }>>();
  for (const m of messages) {
    if (m.role === "toolResult" && m.toolCallId) {
      resultByCallId.set(m.toolCallId, m);
    }
  }

  const out: NormalizedMessage[] = [];
  const emittedResultIds = new Set<string>();

  for (const m of messages) {
    if (m.role === "toolResult") {
      // Emitted strictly right after its owning assistant message below
      continue;
    }

    if (m.role === "user") {
      if (!m.text.trim()) continue;
      out.push(m);
      continue;
    }

    // assistant
    const calls = m.toolCalls ?? [];
    if (!m.text.trim() && !m.thinking?.trim() && calls.length === 0) continue;
    out.push(m);

    for (const tc of calls) {
      if (emittedResultIds.has(tc.id)) continue;
      emittedResultIds.add(tc.id);
      const matched = resultByCallId.get(tc.id);
      if (matched) {
        out.push({
          ...matched,
          toolName: matched.toolName || tc.name,
        });
      } else {
        out.push({
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          text: "（导入记录中无工具输出）",
          isError: false,
          timestamp: m.timestamp,
        });
      }
    }
  }

  return out;
}

export function buildPiSessionJsonlLines(
  session: NormalizedSession,
  targetWorkspace: string,
): { sessionId: string; fileName: string; lines: string[] } {
  const sessionId = randomUUID();
  const createdIso = new Date(session.createdAt || Date.now()).toISOString();
  const safeStamp = createdIso.replace(/[:.]/g, "-");
  const fileName = `${safeStamp}_${sessionId}.jsonl`;

  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: createdIso,
      cwd: resolve(targetWorkspace),
    }),
  );

  let parentId: string | null = null;
  const pushEntry = (entry: Record<string, unknown>) => {
    const id = shortEntryId();
    lines.push(JSON.stringify({ ...entry, id, parentId }));
    parentId = id;
  };

  // Idempotent import fingerprint marker
  pushEntry({
    type: "custom",
    timestamp: new Date().toISOString(),
    customType: "pi-desktop-import",
    data: {
      source: session.source,
      sourceId: session.sourceId,
      sourceFile: session.filePath,
      originalCwd: session.cwd,
      importedAt: Date.now(),
    },
  });

  // Display title entry
  const badge = SOURCE_BADGE[session.source] ?? session.source;
  const displayName = `[${badge}] ${session.title}`.replace(/[\r\n]+/g, " ").trim();
  pushEntry({
    type: "session_info",
    timestamp: createdIso,
    name: displayName,
  });

  const paired = pairMessagesForPi(session.messages);
  for (const msg of paired) {
    const iso = new Date(msg.timestamp || session.createdAt || Date.now()).toISOString();
    if (msg.role === "user") {
      pushEntry({
        type: "message",
        timestamp: iso,
        message: {
          role: "user",
          content: [{ type: "text", text: msg.text }],
          timestamp: msg.timestamp,
        },
      });
    } else if (msg.role === "assistant") {
      const content: Array<Record<string, unknown>> = [];
      if (msg.thinking?.trim()) {
        content.push({ type: "thinking", thinking: msg.thinking.trim() });
      }
      if (msg.text.trim()) {
        content.push({ type: "text", text: msg.text });
      }
      for (const tc of msg.toolCalls ?? []) {
        content.push({
          type: "toolCall",
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
      if (content.length === 0) continue;

      const u = msg.usage;
      pushEntry({
        type: "message",
        timestamp: iso,
        message: {
          role: "assistant",
          content,
          api: "openai-completions",
          provider: msg.provider || session.source,
          model: msg.model || `${session.source}-imported`,
          usage: {
            input: u?.input ?? 0,
            output: u?.output ?? 0,
            cacheRead: u?.cacheRead ?? 0,
            cacheWrite: u?.cacheWrite ?? 0,
            totalTokens: u?.totalTokens ?? 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: (msg.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop",
          timestamp: msg.timestamp,
        },
      });
    } else if (msg.role === "toolResult") {
      pushEntry({
        type: "message",
        timestamp: iso,
        message: {
          role: "toolResult",
          toolCallId: msg.toolCallId,
          toolName: msg.toolName || "tool",
          content: [{ type: "text", text: msg.text }],
          isError: Boolean(msg.isError),
          timestamp: msg.timestamp,
        },
      });
    }
  }

  return { sessionId, fileName, lines };
}

export function writeMigratedSession(
  agentDir: string,
  session: NormalizedSession,
  targetWorkspace: string,
): string {
  const dir = encodePiSessionDir(agentDir, targetWorkspace);
  mkdirSync(dir, { recursive: true });
  const { fileName, lines } = buildPiSessionJsonlLines(session, targetWorkspace);
  const outPath = join(dir, fileName);
  writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
  try {
    const mtime = new Date(session.updatedAt || session.createdAt || Date.now());
    utimesSync(outPath, mtime, mtime);
  } catch {
    // Non-fatal
  }
  return outPath;
}

function sanitizeSkillFolderName(name: string): string {
  const safe = name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\.+$/, "");
  return safe || `skill-${randomUUID().slice(0, 6)}`;
}

export function copyMigratedSkill(
  agentDir: string,
  skill: ParsedSkillCandidate,
  overwrite: boolean,
): "imported" | "skipped" {
  const skillsRoot = join(agentDir, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  const targetDir = join(skillsRoot, sanitizeSkillFolderName(skill.name));

  // Prevent self-copy if user accidentally pointed migration source at Pi's own skills folder
  if (resolve(targetDir).toLowerCase() === resolve(skill.sourceDir).toLowerCase()) {
    return "skipped";
  }

  if (existsSync(targetDir)) {
    if (!overwrite) return "skipped";
    rmSync(targetDir, { recursive: true, force: true });
  }

  cpSync(skill.sourceDir, targetDir, {
    recursive: true,
    force: true,
    filter: (src) => {
      const lower = src.toLowerCase();
      return !lower.endsWith("\\.git") && !lower.endsWith("/.git") && !lower.includes("\\.git\\") && !lower.includes("/.git/");
    },
  });
  return "imported";
}

function writeMigratedMcp(
  store: SettingsStore,
  defaultWorkspace: string,
  mcp: ParsedMcpCandidate,
  existingNames: Set<string>,
  overwrite: boolean,
): "imported" | "skipped" {
  const key = mcp.name.toLowerCase();
  if (existingNames.has(key) && !overwrite) {
    return "skipped";
  }
  const safeName = mcp.name.replace(/[^a-z0-9_-]/gi, "_");
  if (!safeName) return "skipped";

  const dto: McpServerConfigDto = {
    name: safeName,
    scope: "global",
    ...(mcp.transport === "http" && mcp.url
      ? { url: mcp.url }
      : { command: mcp.command, args: mcp.args ?? [], env: mcp.env }),
    exposure: "search",
    enabled: true,
  };
  store.upsertMcpServer(defaultWorkspace, dto);
  existingNames.add(key);
  existingNames.add(safeName.toLowerCase());
  return "imported";
}

export function executeProgrammaticMigration(
  req: MigrationExecuteRequest,
  store: SettingsStore,
  options?: DetectionEnvironment,
): MigrationExecuteResult {
  const defaultWorkspace = store.activeWorkspace;
  const existingMcpList = store.listMcpServers(defaultWorkspace).filter((s) => s.scope === "global");
  const existingMcpNames = new Set(existingMcpList.map((s) => s.name.toLowerCase()));

  const scanned = scanMigrationSources(req.sources, store.agentDir, defaultWorkspace, existingMcpNames, options);
  const selectedSessions = new Set(req.sessionUids);
  const selectedSkills = new Set(req.skillUids);
  const selectedMcp = new Set(req.mcpUids);

  const alreadyImportedMap = new Map(scanned.scanResult.sessions.map((s) => [s.uid, s.alreadyImported]));
  let importedSessions = 0;
  let skippedSessions = 0;
  let importedSkills = 0;
  let skippedSkills = 0;
  let importedMcp = 0;
  let skippedMcp = 0;
  const registeredWorkspaces: string[] = [];
  const errors: string[] = [];

  // 1. Migrate selected sessions
  for (const uid of selectedSessions) {
    const session = scanned.sessionsByUid.get(uid);
    if (!session) continue;
    if (alreadyImportedMap.get(uid) && !req.overwriteConflicts) {
      skippedSessions += 1;
      continue;
    }
    try {
      const hasExistingCwd = Boolean(session.cwd && isExistingDir(session.cwd));
      const targetWs = hasExistingCwd && session.cwd ? session.cwd : defaultWorkspace;
      writeMigratedSession(store.agentDir, session, targetWs);
      importedSessions += 1;
      if (hasExistingCwd && session.cwd && store.ensureWorkspaceRegistered(session.cwd)) {
        registeredWorkspaces.push(session.cwd);
      }
    } catch (err) {
      errors.push(`会话「${session.title}」导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Migrate selected skills
  for (const uid of selectedSkills) {
    const skill = scanned.skillsByUid.get(uid);
    if (!skill) continue;
    try {
      const outcome = copyMigratedSkill(store.agentDir, skill, req.overwriteConflicts);
      if (outcome === "imported") importedSkills += 1;
      else skippedSkills += 1;
    } catch (err) {
      errors.push(`技能「${skill.name}」导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Migrate selected MCP servers
  for (const uid of selectedMcp) {
    const mcp = scanned.mcpByUid.get(uid);
    if (!mcp) continue;
    try {
      const outcome = writeMigratedMcp(store, defaultWorkspace, mcp, existingMcpNames, req.overwriteConflicts);
      if (outcome === "imported") importedMcp += 1;
      else skippedMcp += 1;
    } catch (err) {
      errors.push(`MCP「${mcp.name}」导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: errors.length === 0,
    importedSessions,
    skippedSessions,
    importedSkills,
    skippedSkills,
    importedMcp,
    skippedMcp,
    registeredWorkspaces,
    errors,
  };
}
