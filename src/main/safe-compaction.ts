import type { InlineExtension, SessionEntry } from "./pi-loader";

export interface SafeCompactionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface SafeCompactionFileOps {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

export interface SafeCompactionPreparation {
  firstKeptEntryId: string;
  messagesToSummarize: unknown[];
  turnPrefixMessages: unknown[];
  isSplitTurn: boolean;
  tokensBefore: number;
  previousSummary?: string;
  fileOps?: SafeCompactionFileOps;
}

export interface SafeCompactionLlmResult {
  text: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: SafeCompactionUsage;
}

export type SafeCompactionLlmInvoker = (params: {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  disableReasoning: boolean;
  signal?: AbortSignal;
}) => Promise<SafeCompactionLlmResult>;

export interface SafeCompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: SafeCompactionUsage;
  details: {
    readFiles: string[];
    modifiedFiles: string[];
    chunkedCompaction: boolean;
    chunkCount: number;
    rebalancedTail: boolean;
  };
}

export interface SafeCompactionExtensionOptions {
  getSessionRuntime: () =>
    | {
        model:
          | {
              provider: string;
              id: string;
              contextWindow?: number;
              maxTokens?: number;
              reasoning?: boolean;
            }
          | undefined;
        contextWindowFallback: number;
        invokeSummaryLlm: SafeCompactionLlmInvoker;
        onProgress?: (message: string) => void;
      }
    | undefined;
}

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. Do NOT call any tools. ONLY output the structured summary.`;

const INITIAL_SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARY_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all important existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- Deduplicate and keep the summary concise (target under 1,800 words) so it stays compact across long sessions

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const BASE64_BLOB_RE = /data:[^;\s]+;base64,[A-Za-z0-9+/=]{120,}/g;
const LONG_BASE64_RUN_RE = /[A-Za-z0-9+/=]{1600,}/g;

const MAX_USER_TEXT_CHARS = 6_000;
const MAX_ASSISTANT_TEXT_CHARS = 6_000;
const MAX_TOOL_CALL_ARG_CHARS = 600;
const MAX_TOOL_CALLS_PER_MESSAGE = 24;
const MAX_TOOL_RESULT_CHARS = 1_200;
const MAX_TOOL_ERROR_CHARS = 1_800;
const MAX_BASH_CMD_CHARS = 400;
const MAX_BASH_OUT_CHARS = 1_200;
const MAX_PREVIOUS_SUMMARY_CHARS = 24_000;
const MIN_RETRY_CHUNK_CHARS = 12_000;
const MAX_SPLIT_DEPTH = 4;

/**
 * Strip lone UTF-16 surrogates and invalid C0 control characters that frequently
 * cause upstream LLM APIs and relays to reject payloads with "Invalid input received."
 */
export function sanitizeUnicodeText(input: string): string {
  if (!input) return "";
  let out = "";
  let dirty = false;
  let lastClean = 0;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);

    // Control characters except \t (9), \n (10), \r (13)
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    ) {
      if (!dirty) dirty = true;
      if (i > lastClean) out += input.slice(lastClean, i);
      lastClean = i + 1;
      continue;
    }

    // High surrogate (0xD800 - 0xDBFF)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Valid surrogate pair: skip both code units
        i++;
        continue;
      }
      // Unpaired high surrogate
      if (!dirty) dirty = true;
      if (i > lastClean) out += input.slice(lastClean, i);
      lastClean = i + 1;
      continue;
    }

    // Unpaired low surrogate (0xDC00 - 0xDFFF)
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (!dirty) dirty = true;
      if (i > lastClean) out += input.slice(lastClean, i);
      lastClean = i + 1;
    }
  }

  if (!dirty) return input;
  if (lastClean < input.length) out += input.slice(lastClean);
  return out;
}

/**
 * Slice a string to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (which would otherwise create an invalid lone high surrogate).
 */
export function safeSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function scrubBinaryAndTruncate(raw: string, maxChars: number): string {
  const cleaned = sanitizeUnicodeText(raw)
    .replace(BASE64_BLOB_RE, "[base64 media omitted]")
    .replace(LONG_BASE64_RUN_RE, "[long encoded payload omitted]");
  if (cleaned.length <= maxChars) return cleaned;
  const omitted = cleaned.length - maxChars;
  return `${safeSlice(cleaned, maxChars)}\n[... ${omitted} chars truncated]`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    const obj = asRecord(block);
    if (!obj) continue;
    if (obj.type === "text" && typeof obj.text === "string") {
      parts.push(obj.text);
    } else if (obj.type === "image") {
      parts.push("[Image attachment]");
    }
  }
  return parts.join("\n");
}

function formatToolCallCompact(name: string, args: unknown): string {
  const safeName = sanitizeUnicodeText(name || "tool");
  const rec = asRecord(args);
  if (!rec) {
    const raw = args === undefined ? "" : scrubBinaryAndTruncate(String(args), MAX_TOOL_CALL_ARG_CHARS);
    return raw ? `${safeName}(${raw})` : `${safeName}()`;
  }
  const pairs: string[] = [];
  let used = 0;
  for (const [k, v] of Object.entries(rec)) {
    let serialized: string;
    try {
      serialized = typeof v === "string" ? JSON.stringify(scrubBinaryAndTruncate(v, 220)) : JSON.stringify(v);
    } catch {
      serialized = '"[unserializable]"';
    }
    if (!serialized) continue;
    if (serialized.length > 260) {
      serialized = `${safeSlice(serialized, 240)}..."`;
    }
    const entry = `${sanitizeUnicodeText(k)}=${sanitizeUnicodeText(serialized)}`;
    if (used + entry.length > MAX_TOOL_CALL_ARG_CHARS && pairs.length > 0) {
      pairs.push("...");
      break;
    }
    pairs.push(entry);
    used += entry.length + 2;
  }
  return `${safeName}(${pairs.join(", ")})`;
}

function extractFileOpsFromRawMessage(msg: unknown, fileOps: SafeCompactionFileOps): void {
  const rec = asRecord(msg);
  if (!rec) return;
  const addOp = (toolName: unknown, args: unknown) => {
    const argsRec = asRecord(args);
    const p = typeof argsRec?.path === "string" ? argsRec.path : undefined;
    if (!p) return;
    if (toolName === "read") fileOps.read.add(p);
    else if (toolName === "write") fileOps.written.add(p);
    else if (toolName === "edit") fileOps.edited.add(p);
  };
  if (rec.role === "toolResult") {
    const nested = asRecord(rec.nestedCalls);
    if (Array.isArray(nested?.calls)) {
      for (const call of nested.calls) {
        const callRec = asRecord(call);
        if (callRec) addOp(callRec.name, callRec.arguments);
      }
    }
    return;
  }
  if (rec.role !== "assistant" || !Array.isArray(rec.content)) return;
  for (const block of rec.content) {
    const b = asRecord(block);
    if (b?.type === "toolCall") {
      addOp(b.name, b.arguments);
    }
  }
}

export function serializeMessageForSafeCompaction(message: unknown): string | null {
  const msg = asRecord(message);
  if (!msg || typeof msg.role !== "string") return null;

  switch (msg.role) {
    case "user": {
      const text = scrubBinaryAndTruncate(extractTextBlocks(msg.content).trim(), MAX_USER_TEXT_CHARS);
      return text ? `[User]: ${text}` : null;
    }
    case "assistant": {
      const parts: string[] = [];
      const content = Array.isArray(msg.content) ? msg.content : [];
      const textPieces: string[] = [];
      const toolCalls: string[] = [];

      for (const item of content) {
        const block = asRecord(item);
        if (!block) continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          textPieces.push(block.text);
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          if (toolCalls.length < MAX_TOOL_CALLS_PER_MESSAGE) {
            toolCalls.push(formatToolCallCompact(block.name, block.arguments));
          }
        }
      }

      const combinedText = scrubBinaryAndTruncate(textPieces.join("\n").trim(), MAX_ASSISTANT_TEXT_CHARS);
      if (combinedText) {
        parts.push(`[Assistant]: ${combinedText}`);
      }
      if (toolCalls.length > 0) {
        const extraCount =
          content.filter((c) => asRecord(c)?.type === "toolCall").length - toolCalls.length;
        const suffix = extraCount > 0 ? `; ... (+${extraCount} more calls)` : "";
        parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}${suffix}`);
      }
      if (parts.length === 0 && msg.stopReason === "error" && typeof msg.errorMessage === "string") {
        parts.push(`[Assistant error]: ${scrubBinaryAndTruncate(msg.errorMessage, 400)}`);
      }
      return parts.length > 0 ? parts.join("\n") : null;
    }
    case "toolResult": {
      const limit = msg.isError === true ? MAX_TOOL_ERROR_CHARS : MAX_TOOL_RESULT_CHARS;
      const raw = extractTextBlocks(msg.content).trim();
      if (!raw) return null;
      const toolName = typeof msg.toolName === "string" ? sanitizeUnicodeText(msg.toolName) : "tool";
      const label = msg.isError === true ? `[Tool error · ${toolName}]` : `[Tool result · ${toolName}]`;
      return `${label}: ${scrubBinaryAndTruncate(raw, limit)}`;
    }
    case "bashExecution": {
      if (msg.excludeFromContext === true) return null;
      const cmd = scrubBinaryAndTruncate(String(msg.command ?? ""), MAX_BASH_CMD_CHARS);
      const out = scrubBinaryAndTruncate(String(msg.output ?? ""), MAX_BASH_OUT_CHARS);
      return `[User bash]: $ ${cmd}${out ? `\n${out}` : ""}`;
    }
    case "custom": {
      const customType = typeof msg.customType === "string" ? sanitizeUnicodeText(msg.customType) : "note";
      const text = scrubBinaryAndTruncate(extractTextBlocks(msg.content).trim(), MAX_TOOL_RESULT_CHARS);
      return text ? `[Note · ${customType}]: ${text}` : null;
    }
    case "branchSummary":
    case "compactionSummary": {
      const summary = typeof msg.summary === "string" ? scrubBinaryAndTruncate(msg.summary.trim(), MAX_USER_TEXT_CHARS) : "";
      return summary ? `[Prior summary]: ${summary}` : null;
    }
    default:
      return null;
  }
}

/** Conservative token estimator (CJK-aware: ~2.2 chars/token) for budgeting. */
export function estimateConservativeTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 2.2);
}

function estimateRawEntryTokens(entry: SessionEntry): number {
  if (entry.type === "message") {
    const msg = entry.message as unknown as Record<string, unknown>;
    if (!msg) return 0;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      let chars = 0;
      for (const b of msg.content) {
        const rec = asRecord(b);
        if (!rec) continue;
        if (rec.type === "text" && typeof rec.text === "string") chars += rec.text.length;
        else if (rec.type === "thinking" && typeof rec.thinking === "string") chars += rec.thinking.length;
        else if (rec.type === "toolCall") {
          chars += String(rec.name ?? "").length;
          try {
            chars += JSON.stringify(rec.arguments ?? {}).length;
          } catch {
            chars += 256;
          }
        }
      }
      return Math.ceil(chars / 2.5);
    }
    const text = extractTextBlocks(msg.content);
    return Math.ceil(text.length / 2.5);
  }
  if (entry.type === "custom_message") {
    return Math.ceil(extractTextBlocks(entry.content).length / 2.5);
  }
  if (entry.type === "branch_summary") {
    return Math.ceil(String(entry.summary ?? "").length / 2.5);
  }
  return 0;
}

function isValidCutPointEntry(entry: SessionEntry): boolean {
  if (entry.type === "message") {
    const role = entry.message.role;
    return role === "user" || role === "assistant" || role === "bashExecution";
  }
  if (entry.type === "custom_message" || entry.type === "branch_summary") {
    return true;
  }
  return false;
}

function extractEntryMessage(entry: SessionEntry): unknown | null {
  if (entry.type === "message") return entry.message;
  if (entry.type === "custom_message") {
    return {
      role: "custom",
      customType: entry.customType,
      content: entry.content,
    };
  }
  if (entry.type === "branch_summary") {
    return {
      role: "branchSummary",
      summary: entry.summary,
    };
  }
  return null;
}

/**
 * Ensure the kept tail starting at `firstKeptEntryId` fits comfortably inside
 * the active model's context window. If the tail is oversized (e.g., an imported
 * session with huge trailing tool outputs or switching to a smaller-window model),
 * advance `firstKeptEntryId` to a later valid cut point and return the newly
 * absorbed messages so they are included in the summary rather than dropped.
 */
export function rebalanceKeptTail(
  branchEntries: SessionEntry[],
  firstKeptEntryId: string,
  contextWindow: number,
): {
  firstKeptEntryId: string;
  extraMessages: unknown[];
  rebalanced: boolean;
} {
  const startIdx = branchEntries.findIndex((e) => e.id === firstKeptEntryId);
  if (startIdx < 0) {
    return { firstKeptEntryId, extraMessages: [], rebalanced: false };
  }

  const maxKeptTailTokens = Math.max(
    8_000,
    Math.min(28_000, Math.floor(contextWindow * 0.28)),
  );

  // Suffix token sums from index i to end
  const suffixTokens = new Array<number>(branchEntries.length + 1).fill(0);
  for (let i = branchEntries.length - 1; i >= startIdx; i--) {
    suffixTokens[i] = suffixTokens[i + 1] + estimateRawEntryTokens(branchEntries[i]);
  }

  if (suffixTokens[startIdx] <= maxKeptTailTokens) {
    return { firstKeptEntryId, extraMessages: [], rebalanced: false };
  }

  // Find the earliest valid cut point after startIdx whose remaining tail fits,
  // or fall back to the last valid cut point to minimize kept tail size.
  let chosenIdx = startIdx;
  let lastValidIdx = startIdx;
  for (let i = startIdx + 1; i < branchEntries.length; i++) {
    if (!isValidCutPointEntry(branchEntries[i])) continue;
    lastValidIdx = i;
    if (suffixTokens[i] <= maxKeptTailTokens) {
      chosenIdx = i;
      break;
    }
  }
  if (chosenIdx === startIdx && lastValidIdx > startIdx) {
    chosenIdx = lastValidIdx;
  }

  if (chosenIdx === startIdx) {
    return { firstKeptEntryId, extraMessages: [], rebalanced: false };
  }

  const extraMessages: unknown[] = [];
  for (let i = startIdx; i < chosenIdx; i++) {
    const msg = extractEntryMessage(branchEntries[i]);
    if (msg) extraMessages.push(msg);
  }
  return {
    firstKeptEntryId: branchEntries[chosenIdx].id,
    extraMessages,
    rebalanced: true,
  };
}

/**
 * Split serialized conversation blocks into bounded chunks so every chunk
 * fits comfortably within a single LLM summarization call with headroom for
 * the previous summary, prompt template, and completion tokens.
 */
export function splitSerializedBlocksIntoChunks(
  blocks: string[],
  maxChunkChars: number,
): string[] {
  const limit = Math.max(4_000, maxChunkChars);
  const chunks: string[] = [];
  let currentParts: string[] = [];
  let currentLen = 0;

  const flush = () => {
    if (currentParts.length > 0) {
      chunks.push(currentParts.join("\n\n"));
      currentParts = [];
      currentLen = 0;
    }
  };

  for (const rawBlock of blocks) {
    const block = sanitizeUnicodeText(rawBlock).trim();
    if (!block) continue;

    if (block.length > limit) {
      flush();
      // Slice oversized single block cleanly on line boundaries where possible
      let offset = 0;
      while (offset < block.length) {
        const remaining = block.length - offset;
        if (remaining <= limit) {
          chunks.push(block.slice(offset).trim());
          break;
        }
        const slice = safeSlice(block.slice(offset), limit);
        const lastNewline = slice.lastIndexOf("\n");
        const step = lastNewline > Math.floor(limit * 0.5) ? lastNewline : slice.length;
        const piece = block.slice(offset, offset + step).trim();
        if (piece) chunks.push(piece);
        offset += Math.max(1, step);
      }
      continue;
    }

    const addedLen = currentParts.length > 0 ? block.length + 2 : block.length;
    if (currentLen + addedLen > limit && currentParts.length > 0) {
      flush();
    }
    currentParts.push(block);
    currentLen += currentParts.length > 1 ? block.length + 2 : block.length;
  }

  flush();
  return chunks;
}

function splitChunkInHalf(chunk: string): [string, string] | null {
  if (chunk.length < MIN_RETRY_CHUNK_CHARS) return null;
  const mid = Math.floor(chunk.length / 2);
  let cut = chunk.lastIndexOf("\n\n", mid);
  if (cut < Math.floor(chunk.length * 0.25)) {
    cut = chunk.lastIndexOf("\n", mid);
  }
  if (cut < Math.floor(chunk.length * 0.2)) {
    cut = mid;
    const code = chunk.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  const left = chunk.slice(0, cut).trim();
  const right = chunk.slice(cut).trim();
  if (!left || !right) return null;
  return [left, right];
}

function combineUsage(
  a: SafeCompactionUsage | undefined,
  b: SafeCompactionUsage | undefined,
): SafeCompactionUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

function computeFileListsFromOps(fileOps: SafeCompactionFileOps): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set<string>([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((f) => !modified.has(f)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

function formatFileOperationsSection(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) {
    sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  }
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message))) {
    return true;
  }
  return false;
}

// Only shrinking the prompt can fix a size rejection. Never fan out service failures.
export function canSplitForCompaction(error: unknown, depth: number): boolean {
  const e = error as {status?: number; statusCode?: number; code?: string; message?: string} | undefined;
  const reason = [e?.status ?? e?.statusCode, e?.code, e?.message ?? String(error)].join(" ").trim();
  if (/\b(?:401|402|403|408|429|5\d\d)\b|rate.?limit|quota|unauthori[sz]ed|authentication|timed? ?out|ECONN|network|fetch failed|限流|余额不足|鉴权|超时/i.test(reason)) return false;
  if (/\b413\b|context[_ -]?(?:length[_ -]?exceeded|overflow|window exceeded)|maximum context length|too many (?:input )?tokens|(?:request|input|body|payload|prompt|context).{0,35}(?:too (?:large|long)|exceeds? (?:the )?(?:maximum|limit))|上下文.{0,8}(?:超限|过长|溢出)|请求体过大|Summarization generation hit the token cap/i.test(reason)) return true;
  // One diagnostic split for relays that mask an oversized request behind this exact error.
  return depth === 0 && /^400 Invalid input received\.?$/i.test(reason);
}

function buildChunkPrompt(params: {
  chunkText: string;
  previousSummary?: string;
  customInstructions?: string;
  chunkLabel?: string;
  conciseRetry?: boolean;
}): string {
  const { chunkText, previousSummary, customInstructions, chunkLabel, conciseRetry } = params;
  let basePrompt = previousSummary ? UPDATE_SUMMARY_PROMPT : INITIAL_SUMMARY_PROMPT;
  if (customInstructions?.trim()) {
    basePrompt += `\n\nAdditional focus: ${sanitizeUnicodeText(customInstructions.trim())}`;
  }
  if (conciseRetry) {
    basePrompt += "\n\nIMPORTANT: Keep the summary brief and under 900 words so it fits well within the output limit.";
  }

  let prompt = "";
  if (chunkLabel) {
    prompt += `${chunkLabel}\n\n`;
  }
  prompt += `<conversation>\n${chunkText}\n</conversation>\n\n`;
  if (previousSummary) {
    const boundedPrev =
      previousSummary.length > MAX_PREVIOUS_SUMMARY_CHARS
        ? `${safeSlice(previousSummary, MAX_PREVIOUS_SUMMARY_CHARS)}\n[... earlier summary trimmed]`
        : previousSummary;
    prompt += `<previous-summary>\n${sanitizeUnicodeText(boundedPrev)}\n</previous-summary>\n\n`;
  }
  prompt += basePrompt;
  return prompt;
}

export interface RunChunkedRollingCompactionParams {
  modelContextWindow: number;
  modelMaxTokens?: number;
  preparation: SafeCompactionPreparation;
  branchEntries: SessionEntry[];
  customInstructions?: string;
  signal?: AbortSignal;
  invokeSummaryLlm: SafeCompactionLlmInvoker;
  onProgress?: (message: string) => void;
  /** Optional override for unit tests. */
  maxChunkCharsOverride?: number;
}

/**
 * Safe chunked rolling compaction that handles arbitrarily large sessions
 * (including 1M–5M+ token imported conversations) without overflowing model
 * context limits or triggering "Invalid input received." on relays.
 */
export async function runChunkedRollingCompaction(
  params: RunChunkedRollingCompactionParams,
): Promise<SafeCompactionResult> {
  const {
    modelContextWindow,
    modelMaxTokens,
    preparation,
    branchEntries,
    customInstructions,
    signal,
    invokeSummaryLlm,
    onProgress,
    maxChunkCharsOverride,
  } = params;

  const effectiveWindow =
    Number.isFinite(modelContextWindow) && modelContextWindow > 0
      ? modelContextWindow
      : 128_000;

  // 1. Rebalance kept tail if trailing entries alone would blow past context budget
  const tailAdjustment = rebalanceKeptTail(
    branchEntries,
    preparation.firstKeptEntryId,
    effectiveWindow,
  );
  const finalFirstKeptEntryId = tailAdjustment.firstKeptEntryId;

  // 2. Collect all messages to summarize in chronological order
  const allMessages: unknown[] = [...preparation.messagesToSummarize];
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    allMessages.push(...preparation.turnPrefixMessages);
  }
  if (tailAdjustment.extraMessages.length > 0) {
    allMessages.push(...tailAdjustment.extraMessages);
  }

  // Merge file operations (preserve from preparation + any absorbed tail messages)
  const fileOps: SafeCompactionFileOps = {
    read: new Set(preparation.fileOps?.read ?? []),
    written: new Set(preparation.fileOps?.written ?? []),
    edited: new Set(preparation.fileOps?.edited ?? []),
  };
  for (const msg of tailAdjustment.extraMessages) {
    extractFileOpsFromRawMessage(msg, fileOps);
  }

  // 3. Serialize & sanitize every message with bounded per-block caps
  const serializedBlocks: string[] = [];
  for (const msg of allMessages) {
    const block = serializeMessageForSafeCompaction(msg);
    if (block) serializedBlocks.push(block);
  }

  if (serializedBlocks.length === 0) {
    const fallbackSummary =
      preparation.previousSummary?.trim() ||
      "## Goal\nContinue the active session.\n\n## Progress\n### Done\n- [x] Earlier context compacted.\n\n## Critical Context\n- (none)";
    const { readFiles, modifiedFiles } = computeFileListsFromOps(fileOps);
    return {
      summary: `${fallbackSummary}${formatFileOperationsSection(readFiles, modifiedFiles)}`,
      firstKeptEntryId: finalFirstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      details: {
        readFiles,
        modifiedFiles,
        chunkedCompaction: false,
        chunkCount: 0,
        rebalancedTail: tailAdjustment.rebalanced,
      },
    };
  }

  // 4. Compute safe per-chunk char budget (CJK-conservative: ~2.2 chars/token)
  // Reserve headroom for system prompt, previousSummary (~11K tokens), and completion (~8K tokens).
  const safeInputTokensPerChunk = Math.max(
    12_000,
    Math.min(48_000, Math.floor(effectiveWindow * 0.32)),
  );
  const defaultMaxChunkChars = Math.floor(safeInputTokensPerChunk * 2.2);
  const maxChunkChars = maxChunkCharsOverride ?? defaultMaxChunkChars;

  const initialChunks = splitSerializedBlocksIntoChunks(serializedBlocks, maxChunkChars);
  const queue: Array<{ text: string; depth: number }> = initialChunks.map((text) => ({
    text,
    depth: 0,
  }));

  const safeCompletionMaxTokens = Math.max(
    2_048,
    Math.min(8_192, modelMaxTokens && modelMaxTokens > 0 ? Math.floor(modelMaxTokens * 0.5) : 6_144),
  );

  let rollingSummary = preparation.previousSummary
    ? sanitizeUnicodeText(preparation.previousSummary).trim()
    : undefined;
  let totalUsage: SafeCompactionUsage | undefined;
  let completedChunks = 0;

  while (queue.length > 0) {
    if (signal?.aborted) {
      throw new Error("Compaction cancelled");
    }

    const item = queue.shift()!;
    const estimatedTotal = completedChunks + queue.length + 1;
    if (estimatedTotal > 1) {
      onProgress?.(`正在分段压缩上下文（第 ${completedChunks + 1}/${estimatedTotal} 段）…`);
    }

    const chunkLabel =
      estimatedTotal > 1
        ? `[Compaction segment ${completedChunks + 1} of ${estimatedTotal} — merge chronologically into the checkpoint summary]`
        : undefined;

    const runAttempt = async (
      text: string,
      maxTokens: number,
      conciseRetry: boolean,
    ): Promise<SafeCompactionLlmResult> => {
      signal?.throwIfAborted();
      const userPrompt = buildChunkPrompt({
        chunkText: text,
        previousSummary: rollingSummary,
        customInstructions,
        chunkLabel,
        conciseRetry,
      });
      return invokeSummaryLlm({
        systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
        userPrompt,
        maxTokens,
        disableReasoning: true,
        signal,
      });
    };

    let response: SafeCompactionLlmResult | undefined;
    let lastError: unknown;

    try {
      response = await runAttempt(item.text, safeCompletionMaxTokens, false);
      if (response.stopReason === "length") {
        // Retry once with explicit brevity constraint so summary completes cleanly
        response = await runAttempt(item.text, Math.min(safeCompletionMaxTokens + 2048, 10_240), true);
      }
      if (response.stopReason === "aborted" || signal?.aborted) throw new DOMException("Compaction aborted", "AbortError");
      if (response.stopReason === "error") {
        throw new Error(response.errorMessage || "Summarization request failed");
      }
      if (response.stopReason === "length") {
        throw new Error("Summarization generation hit the token cap");
      }
      if (!response.text.trim()) {
        throw new Error("Summarization returned empty content");
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      lastError = err;
      response = undefined;
    }

    if (!response) {
      // Adaptive recovery: split failing chunk in half and process sequentially
      if (item.depth < MAX_SPLIT_DEPTH && canSplitForCompaction(lastError, item.depth)) {
        const halved = splitChunkInHalf(item.text);
        if (halved) {
          queue.unshift(
            { text: halved[0], depth: item.depth + 1 },
            { text: halved[1], depth: item.depth + 1 },
          );
          continue;
        }
      }
      const reason = lastError instanceof Error ? lastError.message : String(lastError ?? "Unknown error");
      throw new Error(`Summarization failed: ${reason}`);
    }

    rollingSummary = sanitizeUnicodeText(response.text).trim();
    totalUsage = combineUsage(totalUsage, response.usage);
    completedChunks += 1;
  }

  const { readFiles, modifiedFiles } = computeFileListsFromOps(fileOps);
  const finalSummary = `${rollingSummary || "Earlier conversation compacted."}${formatFileOperationsSection(readFiles, modifiedFiles)}`;

  return {
    summary: finalSummary,
    firstKeptEntryId: finalFirstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: totalUsage,
    details: {
      readFiles,
      modifiedFiles,
      chunkedCompaction: completedChunks > 1,
      chunkCount: completedChunks,
      rebalancedTail: tailAdjustment.rebalanced,
    },
  };
}

/**
 * Euler extension that intercepts `session_before_compact` for BOTH manual
 * `/compact` and automatic overflow/threshold compaction, ensuring arbitrarily
 * long sessions (including multi-million-token imported histories) always compact
 * cleanly via chunked rolling summarization.
 */
export function createSafeCompactionExtension(
  options: SafeCompactionExtensionOptions,
): InlineExtension {
  return (pi) => {
    pi.on("session_before_compact", async (event) => {
      const runtime = options.getSessionRuntime();
      if (!runtime?.model) return;

      const contextWindow =
        runtime.model.contextWindow && runtime.model.contextWindow > 0
          ? runtime.model.contextWindow
          : runtime.contextWindowFallback;

      // Pi ignores thrown extension errors and would make another default summary request.
      const compaction = await runChunkedRollingCompaction({
        modelContextWindow: contextWindow,
        modelMaxTokens: runtime.model.maxTokens,
        preparation: event.preparation as unknown as SafeCompactionPreparation,
        branchEntries: event.branchEntries,
        customInstructions: event.customInstructions,
        signal: event.signal,
        invokeSummaryLlm: runtime.invokeSummaryLlm,
        onProgress: runtime.onProgress,
      }).catch((error: unknown) => {
        if (!isAbortError(error, event.signal)) {
          const reason = error instanceof Error ? error.message : String(error);
          runtime.onProgress?.("上下文压缩失败，已保留原始记录。" + reason.slice(0, 180));
        }
        return undefined;
      });

      return compaction ? { compaction } : { cancel: true };
    });
  };
}
