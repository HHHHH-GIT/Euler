import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { MigrationSourceId } from "@shared/ipc";
import { safeSlice, sanitizeUnicodeText } from "../safe-compaction";

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type NormalizedMessage =
  | {
      role: "user";
      text: string;
      timestamp: number;
    }
  | {
      role: "assistant";
      text: string;
      thinking?: string;
      toolCalls?: NormalizedToolCall[];
      model?: string;
      provider?: string;
      usage?: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        totalTokens: number;
      };
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      text: string;
      isError?: boolean;
      timestamp: number;
    };

export interface NormalizedSession {
  source: MigrationSourceId;
  sourceId: string;
  filePath: string;
  title: string;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
  messages: NormalizedMessage[];
}

export interface ParsedSkillCandidate {
  source: MigrationSourceId;
  name: string;
  description: string;
  sourceDir: string;
  fileCount: number;
}

export interface ParsedMcpCandidate {
  source: MigrationSourceId;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

const MAX_TOOL_OUTPUT_CHARS = 16_000;
const MAX_JSONL_BYTES = 48 * 1024 * 1024;

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return t;
  }
  return fallback;
}

function cleanTitle(raw: string, fallback: string): string {
  const cleaned = sanitizeUnicodeText(raw)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 72 ? `${safeSlice(cleaned, 72)}…` : cleaned;
}

function truncateOutput(text: string): string {
  const clean = sanitizeUnicodeText(text);
  if (clean.length <= MAX_TOOL_OUTPUT_CHARS) return clean;
  return `${safeSlice(clean, MAX_TOOL_OUTPUT_CHARS)}\n… [已截断 ${clean.length - MAX_TOOL_OUTPUT_CHARS} 字符]`;
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const val = JSON.parse(raw) as unknown;
    return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const parsed = safeJsonParse(raw);
    if (parsed) return parsed;
    if (raw.trim()) return { input: raw };
  }
  return {};
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (typeof obj.text === "string") parts.push(obj.text);
      else if (typeof obj.content === "string") parts.push(obj.content);
    }
  }
  return parts.join("\n").trim();
}

function sanitizeCwd(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || !isAbsolute(trimmed)) return null;
  return resolve(trimmed);
}

// ---------------------------------------------------------------------------
// 1. Claude Code Session Parser (`projects/*/*.jsonl`)
// ---------------------------------------------------------------------------

export function parseClaudeSession(filePath: string): NormalizedSession | null {
  let stat;
  try {
    stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JSONL_BYTES) return null;
  } catch {
    return null;
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8").replace(/^\ufeff/, "");
  } catch {
    return null;
  }

  const lines = rawText.split(/\r?\n/);
  const sourceId = basename(filePath, ".jsonl");
  const messages: NormalizedMessage[] = [];
  const toolNameById = new Map<string, string>();
  let cwd: string | null = null;
  let createdAt = Number.POSITIVE_INFINITY;
  let updatedAt = 0;

  let lastAssistantMsgId: string | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const obj = safeJsonParse(line);
    if (!obj) continue;
    if (obj.isSidechain === true || obj.isMeta === true) continue;

    const entryType = String(obj.type ?? "");
    if (entryType !== "user" && entryType !== "assistant") continue;

    const ts = parseTimestamp(obj.timestamp, stat.mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    if (!cwd) {
      cwd = sanitizeCwd(obj.cwd);
    }

    const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null;
    if (!msg) continue;

    if (entryType === "user") {
      lastAssistantMsgId = null;
      const content = msg.content;
      if (typeof content === "string") {
        const cleaned = content.trim();
        if (cleaned) messages.push({ role: "user", text: cleaned, timestamp: ts });
      } else if (Array.isArray(content)) {
        const userTextParts: string[] = [];
        for (const part of content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if (p.type === "tool_result") {
            const callId = typeof p.tool_use_id === "string" ? p.tool_use_id : `claude_call_${messages.length}`;
            const outText = truncateOutput(extractTextFromContent(p.content));
            messages.push({
              role: "toolResult",
              toolCallId: callId,
              toolName: toolNameById.get(callId) ?? "tool",
              text: outText || "(ok)",
              isError: Boolean(p.is_error),
              timestamp: ts,
            });
          } else if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
            userTextParts.push(p.text.trim());
          }
        }
        if (userTextParts.length > 0) {
          messages.push({ role: "user", text: userTextParts.join("\n\n"), timestamp: ts });
        }
      }
      continue;
    }

    if (entryType === "assistant") {
      const msgId = typeof msg.id === "string" && msg.id ? msg.id : null;
      const model = typeof msg.model === "string" ? msg.model : undefined;
      const rawUsage = msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
      const usage = rawUsage
        ? {
            input: Number(rawUsage.input_tokens ?? 0) || 0,
            output: Number(rawUsage.output_tokens ?? 0) || 0,
            cacheRead: Number(rawUsage.cache_read_input_tokens ?? 0) || 0,
            cacheWrite: Number(rawUsage.cache_creation_input_tokens ?? 0) || 0,
            totalTokens:
              (Number(rawUsage.input_tokens ?? 0) || 0) +
              (Number(rawUsage.output_tokens ?? 0) || 0) +
              (Number(rawUsage.cache_read_input_tokens ?? 0) || 0) +
              (Number(rawUsage.cache_creation_input_tokens ?? 0) || 0),
          }
        : undefined;

      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: NormalizedToolCall[] = [];
      const content = msg.content;
      if (typeof content === "string" && content.trim()) {
        textParts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
            textParts.push(p.text);
          } else if (p.type === "thinking" && typeof p.thinking === "string" && p.thinking.trim()) {
            thinkingParts.push(p.thinking.trim());
          } else if (p.type === "tool_use") {
            const id = typeof p.id === "string" && p.id ? p.id : `claude_tc_${messages.length}_${toolCalls.length}`;
            const name = typeof p.name === "string" && p.name ? p.name : "tool";
            toolNameById.set(id, name);
            toolCalls.push({ id, name, arguments: normalizeToolArgs(p.input) });
          }
        }
      }

      if (textParts.length === 0 && thinkingParts.length === 0 && toolCalls.length === 0) {
        continue;
      }

      const prev = messages[messages.length - 1];
      if (msgId && msgId === lastAssistantMsgId && prev && prev.role === "assistant") {
        if (textParts.length > 0) prev.text = [prev.text, ...textParts].filter(Boolean).join("\n\n");
        if (thinkingParts.length > 0) prev.thinking = [prev.thinking, ...thinkingParts].filter(Boolean).join("\n\n");
        if (toolCalls.length > 0) prev.toolCalls = [...(prev.toolCalls ?? []), ...toolCalls];
        if (usage && usage.totalTokens > (prev.usage?.totalTokens ?? 0)) prev.usage = usage;
      } else {
        messages.push({
          role: "assistant",
          text: textParts.join("\n\n"),
          ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join("\n\n") } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(model ? { model, provider: "anthropic" } : {}),
          ...(usage ? { usage } : {}),
          timestamp: ts,
        });
        lastAssistantMsgId = msgId;
      }
    }
  }

  const firstUser = messages.find((m) => m.role === "user" && m.text.trim().length > 0);
  if (!firstUser && !messages.some((m) => m.role === "assistant")) return null;

  return {
    source: "claude",
    sourceId,
    filePath,
    title: cleanTitle(firstUser && firstUser.role === "user" ? firstUser.text : "", `Claude 会话 ${sourceId.slice(0, 8)}`),
    cwd,
    createdAt: Number.isFinite(createdAt) ? createdAt : Math.round(stat.birthtimeMs || stat.mtimeMs),
    updatedAt: updatedAt > 0 ? updatedAt : Math.round(stat.mtimeMs),
    messages,
  };
}

// ---------------------------------------------------------------------------
// 2. Codex Session Parser (`sessions/**/rollout-*.jsonl`, `archived_sessions/*.jsonl`)
// ---------------------------------------------------------------------------

const CODEX_BOILERPLATE_PREFIXES = [
  "<environment_context>",
  "<app-context>",
  "<instructions>",
  "<permissions instructions>",
  "<collaboration_mode>",
  "<skills_instructions>",
  "# agents.md instructions",
  "<turn_aborted>",
];

function isCodexBoilerplateUserText(text: string): boolean {
  const lower = text.trimStart().toLowerCase();
  return CODEX_BOILERPLATE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// Read a stable prefix of the file. Screenshot-heavy rollouts can be hundreds
// of MiB, but the importer only needs one event at a time, never all image bytes.
function* codexRecords(path: string, bytes: number): Generator<Record<string, unknown>> {
  const fd = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const maxRecord = 128 * 1024 * 1024;
  let pending: Buffer[] = [];
  let size = 0;
  const finish = () => {
    // A pathological record must not hide all the other turns in the same file.
    if (size > maxRecord) {
      pending = [];
      size = 0;
      return {type:"oversize_record"};
    }
    const raw = pending.length === 1 ? pending[0].toString("utf8") : Buffer.concat(pending, size).toString("utf8");
    pending = [];
    size = 0;
    if (!raw.trim()) return null;
    return safeJsonParse(raw.replace(/^\ufeff/, ""));
  };
  try {
    while (bytes > 0) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, bytes), null);
      if (!count) break;
      bytes -= count;
      let start = 0;
      const data = chunk.subarray(0, count);
      while (start < count) {
        const newline = data.indexOf(10, start);
        const end = newline < 0 ? count : newline;
        const part = data.subarray(start, end);
        size += part.length;
        if (newline < 0) {
          if (size <= maxRecord) pending.push(Buffer.from(part));
          else pending = [];
          break;
        }
        pending.push(part);
        const record = finish();
        if (record) yield record;
        start = end + 1;
      }
    }
    if (size) {
      const last = finish();
      if (last) yield last;
    }
  } finally {
    closeSync(fd);
  }
}

export function parseCodexSession(filePath: string): NormalizedSession | null {
  try {
    return readCodexSession(filePath);
  } catch {
    // A file may have been moved, truncated, or become unreadable during a scan.
    return null;
  }
}

function readCodexSession(filePath: string): NormalizedSession | null {
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size === 0) return null;
  const fallbackId = basename(filePath, ".jsonl");
  let sourceId = fallbackId;
  let cwd: string | null = null;
  let currentModel: string | undefined;
  let createdAt = Number.POSITIVE_INFINITY;
  let updatedAt = 0;

  const messages: NormalizedMessage[] = [];
  const toolNameById = new Map<string, string>();
  let pendingThinking: string[] = [];

  const flushPendingThinking = (): string | undefined => {
    if (pendingThinking.length === 0) return undefined;
    const joined = pendingThinking.join("\n\n").trim();
    pendingThinking = [];
    return joined || undefined;
  };

  for (const obj of codexRecords(filePath, stat.size)) {
    if (obj.type === "oversize_record") {
      messages.push({role:"assistant", timestamp:updatedAt || stat.mtimeMs, text:"[迁移提示] 一条原始记录超过 128 MiB，已跳过该条，请在源文件中查看。"});
      pendingThinking = [];
      continue;
    }
    const ts = parseTimestamp(obj.timestamp, stat.mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const entryType = String(obj.type ?? "");
    const payload = obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : null;
    if (!payload) continue;

    if (entryType === "session_meta") {
      if (typeof payload.id === "string" && payload.id.trim()) sourceId = payload.id.trim();
      else if (typeof payload.session_id === "string" && payload.session_id.trim()) sourceId = payload.session_id.trim();
      cwd ??= sanitizeCwd(payload.cwd);
      continue;
    }

    if (entryType === "turn_context") {
      cwd ??= sanitizeCwd(payload.cwd);
      if (typeof payload.model === "string" && payload.model.trim()) currentModel = payload.model.trim();
      continue;
    }

    if (entryType === "event_msg") {
      if (payload.type === "thread_settings_applied") {
        const settings = payload.thread_settings && typeof payload.thread_settings === "object"
          ? (payload.thread_settings as Record<string, unknown>)
          : null;
        if (typeof settings?.model === "string" && settings.model.trim()) currentModel = settings.model.trim();
      }
      continue;
    }

    if (entryType !== "response_item") continue;

    const itemType = String(payload.type ?? "");
    if (itemType === "reasoning") {
      const summary = Array.isArray(payload.summary) ? payload.summary : [];
      for (const s of summary) {
        if (s && typeof s === "object" && typeof (s as Record<string, unknown>).text === "string") {
          const t = ((s as Record<string, unknown>).text as string).trim();
          if (t) pendingThinking.push(t);
        }
      }
      continue;
    }

    if (itemType === "message") {
      const role = String(payload.role ?? "");
      if (role !== "user" && role !== "assistant") continue;
      const imageCount = Array.isArray(payload.content) ? payload.content.filter(c=>c?.type === "input_image").length : 0;
      const text = [extractTextFromContent(payload.content).trim(), imageCount ? "[原记录含 " + imageCount + " 张图片，迁移仅保留文字]" : ""].filter(Boolean).join("\n");
      if (!text) continue;

      if (role === "user") {
        if (isCodexBoilerplateUserText(text)) continue;
        pendingThinking = [];
        messages.push({ role: "user", text, timestamp: ts });
      } else {
        const thinking = flushPendingThinking();
        messages.push({
          role: "assistant",
          text,
          ...(thinking ? { thinking } : {}),
          ...(currentModel ? { model: currentModel, provider: "openai" } : {}),
          timestamp: ts,
        });
      }
      continue;
    }

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const callId = typeof payload.call_id === "string" && payload.call_id
        ? payload.call_id
        : `codex_call_${messages.length}`;
      const name = typeof payload.name === "string" && payload.name ? payload.name : "tool";
      const args = itemType === "function_call"
        ? normalizeToolArgs(payload.arguments)
        : normalizeToolArgs(payload.input);
      toolNameById.set(callId, name);
      const thinking = flushPendingThinking();

      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant" && !prev.text && Math.abs(prev.timestamp - ts) < 10_000) {
        prev.toolCalls = [...(prev.toolCalls ?? []), { id: callId, name, arguments: args }];
        if (thinking) prev.thinking = [prev.thinking, thinking].filter(Boolean).join("\n\n");
      } else {
        messages.push({
          role: "assistant",
          text: "",
          ...(thinking ? { thinking } : {}),
          toolCalls: [{ id: callId, name, arguments: args }],
          ...(currentModel ? { model: currentModel, provider: "openai" } : {}),
          timestamp: ts,
        });
      }
      continue;
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      const callId = typeof payload.call_id === "string" && payload.call_id
        ? payload.call_id
        : `codex_out_${messages.length}`;
      const outText = truncateOutput(extractTextFromContent(payload.output));
      messages.push({
        role: "toolResult",
        toolCallId: callId,
        toolName: toolNameById.get(callId) ?? "tool",
        text: outText || "(ok)",
        timestamp: ts,
      });
      continue;
    }

    if (itemType === "web_search_call") {
      const callId = typeof payload.id === "string" && payload.id ? payload.id : `codex_ws_${messages.length}`;
      const action = normalizeToolArgs(payload.action);
      const thinking = flushPendingThinking();
      messages.push({
        role: "assistant",
        text: "",
        ...(thinking ? { thinking } : {}),
        toolCalls: [{ id: callId, name: "web_search", arguments: action }],
        ...(currentModel ? { model: currentModel, provider: "openai" } : {}),
        timestamp: ts,
      });
      messages.push({
        role: "toolResult",
        toolCallId: callId,
        toolName: "web_search",
        text: typeof action.query === "string" ? `已检索：${action.query}` : "Web search completed",
        timestamp: ts,
      });
    }
  }

  const firstUser = messages.find((m) => m.role === "user" && m.text.trim().length > 0);
  if (!firstUser) return null;

  return {
    source: "codex",
    sourceId,
    filePath,
    title: cleanTitle(firstUser.text, `Codex 会话 ${sourceId.slice(0, 8)}`),
    cwd,
    createdAt: Number.isFinite(createdAt) ? createdAt : Math.round(stat.birthtimeMs || stat.mtimeMs),
    updatedAt: updatedAt > 0 ? updatedAt : Math.round(stat.mtimeMs),
    messages,
  };
}

// ---------------------------------------------------------------------------
// 3. Antigravity (AGY) Session Parser (`brain/<id>/.system_generated/logs/transcript.jsonl`)
// ---------------------------------------------------------------------------

function extractAgyUserRequest(raw: string): string {
  const m = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (m && m[1].trim()) return m[1].trim();
  const stripped = raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .trim();
  return stripped;
}

function inferCwdFromAgyText(text: string): string | null {
  const patterns = [
    /Command Working Directory:\s*([A-Za-z]:[\\/][^\r\n<>"]+|\/[^\r\n<>"]+)/i,
    /Active Workspaces:\s*\r?\n\s*-\s*([A-Za-z]:[\\/][^\r\n<>"]+|\/[^\r\n<>"]+)/i,
    /workspaceUris["']?\s*:\s*\[\s*["']file:\/\/\/([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m?.[1]) continue;
    let candidate = decodeURIComponent(m[1]).trim();
    if (/^[A-Za-z]:/.test(candidate)) {
      candidate = candidate.replace(/\//g, "\\");
    }
    const clean = sanitizeCwd(candidate);
    if (clean) return clean;
  }
  return null;
}

export function parseAntigravitySession(transcriptPath: string): NormalizedSession | null {
  let stat;
  try {
    stat = statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JSONL_BYTES) return null;
  } catch {
    return null;
  }

  let rawText: string;
  try {
    rawText = readFileSync(transcriptPath, "utf8").replace(/^\ufeff/, "");
  } catch {
    return null;
  }

  // Extract conversation ID from `.../brain/<convId>/.system_generated/logs/transcript.jsonl`
  const logsDir = dirname(transcriptPath);
  const sysDir = dirname(logsDir);
  const brainEntryDir = dirname(sysDir);
  const sourceId = basename(brainEntryDir) || basename(transcriptPath, ".jsonl");

  // Lazily load `transcript_full.jsonl` lines only if compact transcript has `truncated_fields`
  const fullPath = join(logsDir, "transcript_full.jsonl");
  let fullLines: string[] | null = null;
  const getFullObj = (lineIndex: number): Record<string, unknown> | null => {
    if (fullLines === null) {
      try {
        const fullStat = statSync(fullPath, { throwIfNoEntry: false });
        if (fullStat?.isFile() && fullStat.size <= MAX_JSONL_BYTES) {
          fullLines = readFileSync(fullPath, "utf8").replace(/^\ufeff/, "").split(/\r?\n/);
        } else {
          fullLines = [];
        }
      } catch {
        fullLines = [];
      }
    }
    const line = fullLines[lineIndex];
    return line ? safeJsonParse(line) : null;
  };

  const lines = rawText.split(/\r?\n/);
  const messages: NormalizedMessage[] = [];
  let cwd: string | null = null;
  let createdAt = Number.POSITIVE_INFINITY;
  let updatedAt = 0;
  let pendingToolCalls: Array<{ id: string; name: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let obj = safeJsonParse(line);
    if (!obj) continue;

    if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) {
      const fullObj = getFullObj(i);
      if (fullObj) obj = fullObj;
    }

    const ts = parseTimestamp(obj.created_at ?? obj.timestamp, stat.mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const stepType = String(obj.type ?? "");
    const contentStr = typeof obj.content === "string" ? obj.content : "";

    if (!cwd && contentStr) {
      cwd = inferCwdFromAgyText(contentStr);
    }

    if (stepType === "USER_INPUT") {
      // Skip subagent/system-only internal triggers
      if (obj.source === "SYSTEM") continue;
      const userText = extractAgyUserRequest(contentStr);
      if (!userText) continue;
      pendingToolCalls = [];
      messages.push({ role: "user", text: userText, timestamp: ts });
      continue;
    }

    if (stepType === "PLANNER_RESPONSE") {
      const thinking = typeof obj.thinking === "string" && obj.thinking.trim() ? obj.thinking.trim() : undefined;
      const text = contentStr.trim();
      const model = typeof obj.model === "string" ? obj.model : undefined;
      const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const toolCalls: NormalizedToolCall[] = [];

      for (let t = 0; t < rawToolCalls.length; t++) {
        const tc = rawToolCalls[t];
        if (!tc || typeof tc !== "object") continue;
        const tcObj = tc as Record<string, unknown>;
        const id = typeof tcObj.id === "string" && tcObj.id
          ? tcObj.id
          : `agy_tc_${obj.step_index ?? i}_${t}`;
        const name = typeof tcObj.name === "string" && tcObj.name
          ? tcObj.name
          : typeof tcObj.tool_name === "string" && tcObj.tool_name
            ? tcObj.tool_name
            : "tool";
        const args = normalizeToolArgs(tcObj.arguments ?? tcObj.args ?? tcObj.input);
        toolCalls.push({ id, name, arguments: args });
      }

      if (!text && !thinking && toolCalls.length === 0) continue;

      const inputTokens = Number(obj.input_tokens ?? 0) || 0;
      const cacheRead = Number(obj.cache_read_tokens ?? 0) || 0;
      const outputTokens = Number(obj.output_tokens ?? 0) || 0;
      const usage = inputTokens + cacheRead + outputTokens > 0
        ? {
            input: inputTokens,
            output: outputTokens,
            cacheRead,
            cacheWrite: 0,
            totalTokens: inputTokens + cacheRead + outputTokens,
          }
        : undefined;

      messages.push({
        role: "assistant",
        text,
        ...(thinking ? { thinking } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(model ? { model, provider: "google" } : {}),
        ...(usage ? { usage } : {}),
        timestamp: ts,
      });

      if (toolCalls.length > 0) {
        pendingToolCalls = toolCalls.map((c) => ({ id: c.id, name: c.name }));
      }
      continue;
    }

    if (stepType === "GENERIC" && pendingToolCalls.length > 0) {
      const nextCall = pendingToolCalls.shift()!;
      messages.push({
        role: "toolResult",
        toolCallId: nextCall.id,
        toolName: nextCall.name,
        text: truncateOutput(contentStr.trim() || "(ok)"),
        timestamp: ts,
      });
    }
  }

  // Only include actual user conversations (skip subagent-only brain directories without user messages)
  const firstUser = messages.find((m) => m.role === "user" && m.text.trim().length > 0);
  if (!firstUser) return null;

  return {
    source: "antigravity",
    sourceId,
    filePath: transcriptPath,
    title: cleanTitle(firstUser.text, `Antigravity 会话 ${sourceId.slice(0, 8)}`),
    cwd,
    createdAt: Number.isFinite(createdAt) ? createdAt : Math.round(stat.birthtimeMs || stat.mtimeMs),
    updatedAt: updatedAt > 0 ? updatedAt : Math.round(stat.mtimeMs),
    messages,
  };
}

// ---------------------------------------------------------------------------
// 4. Shared SKILL.md Scanner
// ---------------------------------------------------------------------------

const SKIP_SKILL_DIRS = new Set([".system", "builtin", "node_modules", ".git", ".cache"]);

function parseSkillFrontmatter(markdown: string): { name?: string; description?: string } {
  const clean = markdown.replace(/^\ufeff/, "");
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const yaml = m[1];
  const out: { name?: string; description?: string } = {};
  const nameMatch = yaml.match(/^name:\s*(.+)$/m);
  if (nameMatch) out.name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
  const descMatch = yaml.match(/^description:\s*(.+)$/m);
  if (descMatch) out.description = descMatch[1].trim().replace(/^["']|["']$/g, "");
  return out;
}

function countDirFiles(dir: string): number {
  let count = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) count += countDirFiles(full);
      else if (entry.isFile()) count += 1;
    }
  } catch {
    // Ignore unreadable dirs
  }
  return count;
}

export function scanSkillsDirectory(source: MigrationSourceId, skillsRoot: string): ParsedSkillCandidate[] {
  if (!existsSync(skillsRoot)) return [];
  const results: ParsedSkillCandidate[] = [];
  const seenNames = new Set<string>();

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const skillMd = entries.find((e) => e.isFile() && e.name.toLowerCase() === "skill.md");
    if (skillMd) {
      try {
        const raw = readFileSync(join(dir, skillMd.name), "utf8");
        const meta = parseSkillFrontmatter(raw);
        const name = (meta.name || basename(dir)).trim();
        if (name && !seenNames.has(name.toLowerCase())) {
          seenNames.add(name.toLowerCase());
          results.push({
            source,
            name,
            description: meta.description || "",
            sourceDir: dir,
            fileCount: countDirFiles(dir),
          });
        }
      } catch {
        // Skip unreadable SKILL.md
      }
      return; // Don't recurse inside an already discovered skill folder
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_SKILL_DIRS.has(entry.name.toLowerCase())) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  };

  walk(skillsRoot, 0);
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// 5. MCP Parsers (JSON for Claude & AGY; Lightweight TOML for Codex + Internal Filter)
// ---------------------------------------------------------------------------

function parseMcpServersObject(source: MigrationSourceId, serversObj: unknown): ParsedMcpCandidate[] {
  if (!serversObj || typeof serversObj !== "object" || Array.isArray(serversObj)) return [];
  const out: ParsedMcpCandidate[] = [];
  for (const [name, value] of Object.entries(serversObj as Record<string, unknown>)) {
    if (!name.trim() || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const cfg = value as Record<string, unknown>;
    const command = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command.trim() : undefined;
    const url = typeof cfg.url === "string" && cfg.url.trim()
      ? cfg.url.trim()
      : typeof cfg.serverUrl === "string" && cfg.serverUrl.trim()
        ? cfg.serverUrl.trim()
        : undefined;
    if (!command && !url) continue;

    const args = Array.isArray(cfg.args)
      ? cfg.args.filter((a): a is string => typeof a === "string")
      : undefined;
    const envObj: Record<string, string> | undefined =
      cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
        ? Object.fromEntries(
            Object.entries(cfg.env as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : undefined;

    out.push({
      source,
      name: name.trim(),
      transport: url && !command ? "http" : "stdio",
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(url ? { url } : {}),
      ...(envObj && Object.keys(envObj).length > 0 ? { env: envObj } : {}),
    });
  }
  return out;
}

export function parseJsonMcpFile(source: MigrationSourceId, filePath: string): ParsedMcpCandidate[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\ufeff/, "");
    const parsed = safeJsonParse(raw);
    if (!parsed) return [];
    return parseMcpServersObject(source, parsed.mcpServers);
  } catch {
    return [];
  }
}

function unquoteTomlString(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\" && quote === '"') {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      if (cur.trim()) items.push(unquoteTomlString(cur));
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(unquoteTomlString(cur));
  return items;
}

export function isCodexInternalMcp(name: string, command?: string): boolean {
  const lowerName = name.toLowerCase();
  if (
    lowerName === "node_repl" ||
    lowerName.startsWith("cua_") ||
    lowerName.startsWith("codex_internal") ||
    lowerName === "codex_apps"
  ) {
    return true;
  }
  if (command && /openai[\\/]codex[\\/]runtimes[\\/]/i.test(command)) {
    return true;
  }
  return false;
}

export function parseCodexMcpToml(tomlPath: string): { servers: ParsedMcpCandidate[]; filteredInternalCount: number } {
  if (!existsSync(tomlPath)) return { servers: [], filteredInternalCount: 0 };
  let raw: string;
  try {
    raw = readFileSync(tomlPath, "utf8").replace(/^\ufeff/, "");
  } catch {
    return { servers: [], filteredInternalCount: 0 };
  }

  const map = new Map<string, { command?: string; args?: string[]; url?: string; env: Record<string, string> }>();
  let currentSection: { name: string; isEnv: boolean } | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      const header = line.slice(1, -1).trim();
      const envMatch = header.match(/^mcp_servers\.([^.\s]+|"[^"]+"|'[^']+')\.env$/);
      const srvMatch = header.match(/^mcp_servers\.([^.\s]+|"[^"]+"|'[^']+')$/);
      if (envMatch) {
        const name = unquoteTomlString(envMatch[1]);
        currentSection = { name, isEnv: true };
        if (!map.has(name)) map.set(name, { env: {} });
      } else if (srvMatch) {
        const name = unquoteTomlString(srvMatch[1]);
        currentSection = { name, isEnv: false };
        if (!map.has(name)) map.set(name, { env: {} });
      } else {
        currentSection = null;
      }
      continue;
    }

    if (!currentSection) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = unquoteTomlString(line.slice(0, eq).trim());
    const valRaw = line.slice(eq + 1).trim();
    const entry = map.get(currentSection.name)!;

    if (currentSection.isEnv) {
      entry.env[key] = unquoteTomlString(valRaw);
    } else if (key === "command") {
      entry.command = unquoteTomlString(valRaw);
    } else if (key === "url") {
      entry.url = unquoteTomlString(valRaw);
    } else if (key === "args") {
      entry.args = parseTomlStringArray(valRaw);
    }
  }

  const servers: ParsedMcpCandidate[] = [];
  let filteredInternalCount = 0;

  for (const [name, cfg] of map.entries()) {
    if (!cfg.command && !cfg.url) continue;
    if (isCodexInternalMcp(name, cfg.command)) {
      filteredInternalCount += 1;
      continue;
    }
    servers.push({
      source: "codex",
      name,
      transport: cfg.url && !cfg.command ? "http" : "stdio",
      ...(cfg.command ? { command: cfg.command } : {}),
      ...(cfg.args ? { args: cfg.args } : {}),
      ...(cfg.url ? { url: cfg.url } : {}),
      ...(Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
    });
  }

  return { servers, filteredInternalCount };
}
