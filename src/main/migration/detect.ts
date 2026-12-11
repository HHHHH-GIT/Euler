import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  DetectedMigrationSource,
  MigratableMcpItem,
  MigratableSessionItem,
  MigratableSkillItem,
  MigrationScanResult,
  MigrationSourceId,
} from "@shared/ipc";
import {
  parseAntigravitySession,
  parseClaudeSession,
  parseCodexMcpToml,
  parseCodexSession,
  parseJsonMcpFile,
  scanSkillsDirectory,
  type NormalizedSession,
  type ParsedMcpCandidate,
  type ParsedSkillCandidate,
} from "./parsers";

export interface DetectionEnvironment {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface FullScannedData {
  scanResult: MigrationScanResult;
  sessionsByUid: Map<string, NormalizedSession>;
  skillsByUid: Map<string, ParsedSkillCandidate>;
  mcpByUid: Map<string, ParsedMcpCandidate>;
}

const SOURCE_LABELS: Record<MigrationSourceId, string> = {
  claude: "Claude Code",
  antigravity: "Antigravity",
  codex: "Codex",
};

function isDir(p: string): boolean {
  try {
    return Boolean(statSync(p, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

function resolvePhysicalDir(candidate: string): { path: string; viaJunction: boolean } | null {
  try {
    if (!existsSync(candidate)) return null;
    const abs = resolve(candidate);
    const lst = lstatSync(abs);
    const real = realpathSync.native(abs);
    if (!isDir(real)) return null;
    // Compare against `join(realpath(dirname), basename)` so parent Windows 8.3 short paths
    // (such as C:\Users\RUNNER~1\... on CI) are never misclassified as directory junctions.
    const parentReal = realpathSync.native(dirname(abs));
    const expectedDirect = join(parentReal, basename(abs));
    const viaJunction = lst.isSymbolicLink() || real.toLowerCase() !== expectedDirect.toLowerCase();
    return { path: real, viaJunction };
  } catch {
    return null;
  }
}

function detectSingleSourcePath(
  id: MigrationSourceId,
  overridePath: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): { rootPath: string | null; resolvedVia: DetectedMigrationSource["resolvedVia"]; envVarName?: string } {
  if (overridePath?.trim() && isAbsolute(overridePath.trim())) {
    const resolved = resolvePhysicalDir(overridePath.trim());
    return resolved
      ? { rootPath: resolved.path, resolvedVia: "manual" }
      : { rootPath: null, resolvedVia: "none" };
  }

  if (id === "claude") {
    const envVal = env.CLAUDE_CONFIG_DIR?.trim();
    if (envVal) {
      const r = resolvePhysicalDir(envVal);
      if (r) return { rootPath: r.path, resolvedVia: "env", envVarName: "CLAUDE_CONFIG_DIR" };
    }
    const def = resolvePhysicalDir(join(home, ".claude"));
    if (def) return { rootPath: def.path, resolvedVia: def.viaJunction ? "junction" : "default" };
    return { rootPath: null, resolvedVia: "none", envVarName: "CLAUDE_CONFIG_DIR" };
  }

  if (id === "codex") {
    const envVal = env.CODEX_HOME?.trim();
    if (envVal) {
      const r = resolvePhysicalDir(envVal);
      if (r) return { rootPath: r.path, resolvedVia: "env", envVarName: "CODEX_HOME" };
    }
    const def = resolvePhysicalDir(join(home, ".codex"));
    if (def) return { rootPath: def.path, resolvedVia: def.viaJunction ? "junction" : "default" };
    return { rootPath: null, resolvedVia: "none", envVarName: "CODEX_HOME" };
  }

  // Antigravity
  const agyEnv = env.ANTIGRAVITY_HOME?.trim() || env.GEMINI_HOME?.trim();
  if (agyEnv) {
    const envVarName = env.ANTIGRAVITY_HOME?.trim() ? "ANTIGRAVITY_HOME" : "GEMINI_HOME";
    const direct = resolvePhysicalDir(agyEnv);
    if (direct) {
      // If user pointed to `.gemini`, drill into `.gemini/antigravity` when present
      const nested = resolvePhysicalDir(join(direct.path, "antigravity"));
      return { rootPath: nested ? nested.path : direct.path, resolvedVia: "env", envVarName };
    }
  }
  const def = resolvePhysicalDir(join(home, ".gemini", "antigravity"));
  if (def) return { rootPath: def.path, resolvedVia: def.viaJunction ? "junction" : "default" };
  return { rootPath: null, resolvedVia: "none", envVarName: "ANTIGRAVITY_HOME" };
}

function collectFilesRecursive(dir: string, filterFn: (name: string) => boolean, maxDepth = 5): string[] {
  if (!isDir(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && filterFn(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir, 0);
  return out;
}

function listClaudeSessionFiles(rootPath: string): string[] {
  return collectFilesRecursive(join(rootPath, "projects"), (n) => n.toLowerCase().endsWith(".jsonl"), 3);
}

function listCodexSessionFiles(rootPath: string): string[] {
  return [
    ...collectFilesRecursive(join(rootPath, "sessions"), (n) => n.toLowerCase().endsWith(".jsonl"), 5),
    ...collectFilesRecursive(join(rootPath, "archived_sessions"), (n) => n.toLowerCase().endsWith(".jsonl"), 2),
  ];
}

function listAgyTranscriptFiles(rootPath: string): string[] {
  const brainDir = join(rootPath, "brain");
  if (!isDir(brainDir)) return [];
  const files: string[] = [];
  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
      if (existsSync(candidate)) files.push(candidate);
    }
  } catch {
    // Ignore unreadable brain dir
  }
  return files;
}

function resolveAgyConfigRoot(agyRootPath: string, home: string): string {
  // Usually agyRootPath is `<home>/.gemini/antigravity` and sibling config is `<home>/.gemini/config`
  const sibling = join(dirname(agyRootPath), "config");
  if (isDir(sibling)) return sibling;
  const fallback = join(home, ".gemini", "config");
  if (isDir(fallback)) return fallback;
  return agyRootPath;
}

function scanSourceSkills(id: MigrationSourceId, rootPath: string, home: string): ParsedSkillCandidate[] {
  if (id === "claude") {
    return scanSkillsDirectory("claude", join(rootPath, "skills"));
  }
  if (id === "codex") {
    return scanSkillsDirectory("codex", join(rootPath, "skills"));
  }
  const cfgRoot = resolveAgyConfigRoot(rootPath, home);
  return scanSkillsDirectory("antigravity", join(cfgRoot, "skills"));
}

function scanSourceMcp(
  id: MigrationSourceId,
  rootPath: string,
  home: string,
): { servers: ParsedMcpCandidate[]; filteredInternalCount: number } {
  if (id === "codex") {
    return parseCodexMcpToml(join(rootPath, "config.toml"));
  }
  if (id === "antigravity") {
    const cfgRoot = resolveAgyConfigRoot(rootPath, home);
    return {
      servers: parseJsonMcpFile("antigravity", join(cfgRoot, "mcp_config.json")),
      filteredInternalCount: 0,
    };
  }
  // Claude Code: check both `<home>/.claude.json` and `<claudeRoot>/settings.json`
  const byName = new Map<string, ParsedMcpCandidate>();
  for (const candidateFile of [join(home, ".claude.json"), join(rootPath, "settings.json"), join(rootPath, "mcp.json")]) {
    for (const srv of parseJsonMcpFile("claude", candidateFile)) {
      byName.set(srv.name.toLowerCase(), srv);
    }
  }
  return { servers: [...byName.values()], filteredInternalCount: 0 };
}

/**
 * Collect previously imported `(source, sourceId)` pairs from existing Pi session files
 * so re-opening the migration wizard marks already-imported sessions cleanly.
 */
export function collectAlreadyImportedFingerprints(agentDir: string): Set<string> {
  const imported = new Set<string>();
  const sessionsRoot = join(agentDir, "sessions");
  if (!isDir(sessionsRoot)) return imported;

  const files = collectFilesRecursive(sessionsRoot, (n) => n.toLowerCase().endsWith(".jsonl"), 3);
  for (const file of files) {
    try {
      // Import marker is written in the first 6 lines of any migrated Pi session
      const head = readFileSync(file, "utf8").slice(0, 4096);
      if (!head.includes("euler-import") && !head.includes("pi-desktop-import")) continue;
      for (const line of head.split(/\r?\n/).slice(0, 8)) {
        if (!line.includes("euler-import") && !line.includes("pi-desktop-import")) continue;
        const parsed = JSON.parse(line) as { customType?: string; data?: { source?: string; sourceId?: string } };
        if (
          (parsed.customType === "euler-import" || parsed.customType === "pi-desktop-import") &&
          parsed.data?.source &&
          parsed.data?.sourceId
        ) {
          imported.add(`${parsed.data.source}:${parsed.data.sourceId}`);
        }
      }
    } catch {
      // Ignore malformed session headers
    }
  }
  return imported;
}

export function detectMigrationSources(
  overrides?: Partial<Record<MigrationSourceId, string>>,
  options?: DetectionEnvironment,
): DetectedMigrationSource[] {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? homedir();
  const order: MigrationSourceId[] = ["claude", "antigravity", "codex"];

  return order.map((id) => {
    const loc = detectSingleSourcePath(id, overrides?.[id], env, home);
    if (!loc.rootPath) {
      return {
        id,
        label: SOURCE_LABELS[id],
        detected: false,
        rootPath: null,
        resolvedVia: loc.resolvedVia,
        envVarName: loc.envVarName,
        sessionCount: 0,
        skillCount: 0,
        mcpCount: 0,
      };
    }

    try {
      const sessionFiles =
        id === "claude"
          ? listClaudeSessionFiles(loc.rootPath)
          : id === "codex"
            ? listCodexSessionFiles(loc.rootPath)
            : listAgyTranscriptFiles(loc.rootPath);
      const skills = scanSourceSkills(id, loc.rootPath, home);
      const mcp = scanSourceMcp(id, loc.rootPath, home);
      return {
        id,
        label: SOURCE_LABELS[id],
        detected: true,
        rootPath: loc.rootPath,
        resolvedVia: loc.resolvedVia,
        envVarName: loc.envVarName,
        sessionCount: sessionFiles.length,
        skillCount: skills.length,
        mcpCount: mcp.servers.length,
      };
    } catch (err) {
      return {
        id,
        label: SOURCE_LABELS[id],
        detected: true,
        rootPath: loc.rootPath,
        resolvedVia: loc.resolvedVia,
        envVarName: loc.envVarName,
        sessionCount: 0,
        skillCount: 0,
        mcpCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

export function scanMigrationSources(
  sources: Array<{ id: MigrationSourceId; rootPath: string }>,
  agentDir: string,
  defaultWorkspace: string,
  existingMcpNames: ReadonlySet<string>,
  options?: DetectionEnvironment,
): FullScannedData {
  const home = options?.homeDir ?? homedir();
  const alreadyImported = collectAlreadyImportedFingerprints(agentDir);
  const existingSkillNames = new Set<string>();
  const piSkillsDir = join(agentDir, "skills");
  if (isDir(piSkillsDir)) {
    try {
      for (const entry of readdirSync(piSkillsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) existingSkillNames.add(entry.name.toLowerCase());
      }
    } catch {
      // Ignore
    }
  }

  const sessions: MigratableSessionItem[] = [];
  const skills: MigratableSkillItem[] = [];
  const mcpServers: MigratableMcpItem[] = [];
  const sessionsByUid = new Map<string, NormalizedSession>();
  const skillsByUid = new Map<string, ParsedSkillCandidate>();
  const mcpByUid = new Map<string, ParsedMcpCandidate>();
  let filteredInternalMcpCount = 0;

  for (const src of sources) {
    if (!src.rootPath || !isDir(src.rootPath)) continue;

    // 1. Sessions
    const files =
      src.id === "claude"
        ? listClaudeSessionFiles(src.rootPath)
        : src.id === "codex"
          ? listCodexSessionFiles(src.rootPath)
          : listAgyTranscriptFiles(src.rootPath);

    for (const file of files) {
      const parsed =
        src.id === "claude"
          ? parseClaudeSession(file)
          : src.id === "codex"
            ? parseCodexSession(file)
            : parseAntigravitySession(file);
      if (!parsed) continue;
      const uid = `session:${parsed.source}:${parsed.sourceId}`;
      if (sessionsByUid.has(uid)) continue;
      sessionsByUid.set(uid, parsed);

      const cwdExists = Boolean(parsed.cwd && isDir(parsed.cwd));
      const targetWorkspace = cwdExists && parsed.cwd ? parsed.cwd : defaultWorkspace;
      sessions.push({
        uid,
        source: parsed.source,
        sourceId: parsed.sourceId,
        filePath: parsed.filePath,
        title: parsed.title,
        cwd: parsed.cwd,
        targetWorkspace,
        cwdExists,
        messageCount: parsed.messages.filter((m) => m.role === "user" || (m.role === "assistant" && m.text.trim())).length,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        alreadyImported: alreadyImported.has(`${parsed.source}:${parsed.sourceId}`),
      });
    }

    // 2. Skills
    for (const skill of scanSourceSkills(src.id, src.rootPath, home)) {
      const uid = `skill:${skill.source}:${skill.name.toLowerCase()}`;
      if (skillsByUid.has(uid)) continue;
      skillsByUid.set(uid, skill);
      skills.push({
        uid,
        source: skill.source,
        name: skill.name,
        description: skill.description,
        sourceDir: skill.sourceDir,
        fileCount: skill.fileCount,
        conflict: existingSkillNames.has(skill.name.toLowerCase()),
      });
    }

    // 3. MCP Servers
    const mcpRes = scanSourceMcp(src.id, src.rootPath, home);
    filteredInternalMcpCount += mcpRes.filteredInternalCount;
    for (const srv of mcpRes.servers) {
      const uid = `mcp:${srv.source}:${srv.name.toLowerCase()}`;
      if (mcpByUid.has(uid)) continue;
      mcpByUid.set(uid, srv);
      mcpServers.push({
        uid,
        source: srv.source,
        name: srv.name,
        transport: srv.transport,
        command: srv.command,
        args: srv.args,
        url: srv.url,
        env: srv.env,
        conflict: existingMcpNames.has(srv.name.toLowerCase()),
      });
    }
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  skills.sort((a, b) => a.name.localeCompare(b.name));
  mcpServers.sort((a, b) => a.name.localeCompare(b.name));

  return {
    scanResult: { sessions, skills, mcpServers, filteredInternalMcpCount },
    sessionsByUid,
    skillsByUid,
    mcpByUid,
  };
}
