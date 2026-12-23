import { branchImages } from "../../packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context";
import type { InlineExtension, SessionEntry } from "./pi-loader";

interface IndexedEntry {
  entry: SessionEntry;
  turnIndex: number;
  archived: boolean;
  role: string;
  timestamp: string;
  text: string;
  toolName?: string;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractContentText(content: unknown, includeThinking = false, entryId?: string, canonical?: (ref: string) => string | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let imageIndex=0;
  for (const raw of content) {
    const item = asObject(raw);
    if (!item) continue;
    if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text);
    } else if (includeThinking && item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
      parts.push("[Thinking]\n" + item.thinking);
    } else if (item.type === "toolCall" && typeof item.name === "string") {
      let argsPreview = "";
      try {
        argsPreview = JSON.stringify(item.arguments ?? {});
        if (argsPreview.length > 260) argsPreview = argsPreview.slice(0, 260) + "…";
      } catch {
        argsPreview = "";
      }
      parts.push(`[ToolCall ${item.name}] ${argsPreview}`);
    } else if (item.type === "image") {
      const ref = entryId && entryId + ":" + ++imageIndex;
      parts.push(ref ? "[Image: read_session_image ref=" + (canonical?.(ref) ?? ref) + "]" : "[Image attachment]");
    }
  }
  return parts.join("\n");
}

function indexBranchEntries(branch: readonly SessionEntry[]): {
  indexed: IndexedEntry[];
  totalTurns: number;
  archivedTurns: number;
  compactionCount: number;
} {
  let latestCompactionIdx = -1;
  let compactionCount = 0;
  for (let i = 0; i < branch.length; i++) {
    if (branch[i].type === "compaction") {
      latestCompactionIdx = i;
      compactionCount++;
    }
  }

  let archiveCutoffIdx = -1;
  if (latestCompactionIdx >= 0) {
    const comp = branch[latestCompactionIdx];
    const firstKeptId = comp.type === "compaction" ? comp.firstKeptEntryId : null;
    if (firstKeptId) {
      const keptIdx = branch.findIndex((e) => e.id === firstKeptId);
      archiveCutoffIdx = keptIdx >= 0 ? keptIdx : latestCompactionIdx;
    } else {
      archiveCutoffIdx = latestCompactionIdx;
    }
  }

  const {canonical} = branchImages(branch);
  const indexed: IndexedEntry[] = [];
  let turnIndex = 0;
  let archivedTurns = 0;

  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    const archived = archiveCutoffIdx >= 0 && i < archiveCutoffIdx;
    if (entry.type === "message") {
      const msg = entry.message;
      if (msg.role === "user") {
        turnIndex++;
        if (archived) archivedTurns++;
        indexed.push({
          entry,
          turnIndex,
          archived,
          role: "user",
          timestamp: entry.timestamp,
          text: extractContentText(msg.content, false, entry.id, canonical),
        });
      } else if (msg.role === "assistant") {
        indexed.push({
          entry,
          turnIndex,
          archived,
          role: "assistant",
          timestamp: entry.timestamp,
          text: extractContentText(msg.content, true),
        });
      } else if (msg.role === "toolResult") {
        indexed.push({
          entry,
          turnIndex,
          archived,
          role: "toolResult",
          timestamp: entry.timestamp,
          toolName: msg.toolName,
          text: extractContentText(msg.content, false, entry.id, canonical),
        });
      } else if (msg.role === "bashExecution") {
        indexed.push({
          entry,
          turnIndex,
          archived,
          role: "bashExecution",
          timestamp: entry.timestamp,
          text: `$ ${msg.command}\n${msg.output ?? ""}`,
        });
      }
    } else if (entry.type === "compaction") {
      indexed.push({
        entry,
        turnIndex,
        archived,
        role: "compaction",
        timestamp: entry.timestamp,
        text: entry.summary,
      });
    } else if (entry.type === "branch_summary") {
      indexed.push({
        entry,
        turnIndex,
        archived,
        role: "branch_summary",
        timestamp: entry.timestamp,
        text: entry.summary,
      });
    }
  }

  return { indexed, totalTurns: turnIndex, archivedTurns, compactionCount };
}

function buildSnippet(text: string, matchIndex: number, matchLen: number, radius = 160): string {
  const start = Math.max(0, matchIndex - radius);
  const end = Math.min(text.length, matchIndex + matchLen + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return prefix + text.slice(start, end).replace(/\r\n/g, "\n").trim() + suffix;
}

const TRACE_MARKER = "<history_traceability>";

export function createHistoryTraceExtension(): InlineExtension {
  return {
    name: "desktop-history-trace",
    hidden: true,
    factory(pi) {
      // Inject a lightweight traceability breadcrumb whenever a compaction summary is active in LLM context.
      pi.on("context", (event, ctx) => {
        const messages = event.messages;
        const hasCompaction = messages.some((m) => m.role === "compactionSummary");
        if (!hasCompaction) return;

        // Keep the summary prefix stable as new turns arrive. Live counts come from the history tools.
        const sessionFile = ctx.sessionManager.getSessionFile();

        let changed = false;
        const nextMessages = messages.map((msg) => {
          if (msg.role !== "compactionSummary") return msg;
          if (typeof msg.summary === "string" && msg.summary.includes(TRACE_MARKER)) return msg;
          changed = true;
          const noteLines = [
            "",
            TRACE_MARKER,
            "The full history, including original attachments, is available through the session history tools.",
            ...(sessionFile ? [`Transcript path: ${sessionFile}`] : []),
            "If this summary omits exact error messages, code snippets, file paths, tool outputs, or earlier user requirements, call `search_session_history` (keyword/regex) or `read_session_history` (turn range / entryId) to trace back original history accurately instead of guessing or dumping the raw JSONL.",
            "</history_traceability>",
          ];
          return {
            ...msg,
            summary: `${msg.summary}\n${noteLines.join("\n")}`,
          };
        });

        if (changed) {
          return { messages: nextMessages };
        }
      });

      pi.registerTool({
        name: "search_session_history",
        label: "搜索会话历史",
        description:
          "Search the current session's full lossless history (including archived pre-compaction turns) by keyword or regex. Returns compact matched snippets with turn numbers and entry IDs.",
        promptSnippet:
          "search_session_history searches full pre-compaction and active session history by keyword or regex.",
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          required: ["query"],
          properties: {
            query: {
              type: "string",
              minLength: 1,
              description: "Keyword or regex pattern to search (case-insensitive).",
            },
            role: {
              type: "string",
              enum: ["all", "user", "assistant", "toolResult"],
              description: "Optional role filter. Defaults to 'all'.",
            },
            archivedOnly: {
              type: "boolean",
              description: "If true, only search entries archived before the latest compaction.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 30,
              description: "Maximum matches to return (default 12, max 30).",
            },
          },
        } as never,
        async execute(_id, rawParams, _signal, _onUpdate, ctx) {
          const params = (rawParams ?? {}) as {
            query?: string;
            role?: "all" | "user" | "assistant" | "toolResult";
            archivedOnly?: boolean;
            limit?: number;
          };
          const query = String(params.query ?? "").trim();
          if (!query) {
            return {
              content: [{ type: "text", text: "Error: query must not be empty." }],
              details: { matches: 0 },
            };
          }
          const roleFilter = params.role ?? "all";
          const archivedOnly = Boolean(params.archivedOnly);
          const limit = Math.max(1, Math.min(30, Number(params.limit) || 12));

          const branch = ctx.sessionManager.getBranch();
          const { indexed, totalTurns, archivedTurns } = indexBranchEntries(branch);

          let matcher: RegExp | null = null;
          try {
            matcher = new RegExp(query, "i");
          } catch {
            matcher = null;
          }
          const lowerQuery = query.toLowerCase();

          const matches: Array<{
            turnIndex: number;
            entryId: string;
            role: string;
            toolName?: string;
            archived: boolean;
            timestamp: string;
            snippet: string;
          }> = [];

          for (const item of indexed) {
            if (archivedOnly && !item.archived) continue;
            if (roleFilter !== "all" && item.role !== roleFilter) continue;
            if (!item.text) continue;

            let idx = -1;
            let len = query.length;
            if (matcher) {
              const m = matcher.exec(item.text);
              if (m) {
                idx = m.index;
                len = m[0].length || 1;
              }
            } else {
              idx = item.text.toLowerCase().indexOf(lowerQuery);
            }
            if (idx < 0) continue;

            matches.push({
              turnIndex: item.turnIndex,
              entryId: item.entry.id,
              role: item.role,
              toolName: item.toolName,
              archived: item.archived,
              timestamp: item.timestamp,
              snippet: buildSnippet(item.text, idx, len),
            });
            if (matches.length >= limit) break;
          }

          if (matches.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No matches found for "${query}" across ${totalTurns} turns (${archivedTurns} archived before compaction).`,
                },
              ],
              details: { query, matches: 0, totalTurns, archivedTurns },
            };
          }

          const lines = [
            `Found ${matches.length} match(es) for "${query}" (session has ${totalTurns} turns total, ${archivedTurns} archived before compaction):`,
            "",
            ...matches.map((m, i) => {
              const tag = m.archived ? "[archived]" : "[active]";
              const roleLabel = m.toolName ? `${m.role}:${m.toolName}` : m.role;
              return `${i + 1}. Turn #${m.turnIndex} ${tag} (${roleLabel}, entryId=${m.entryId}, ${m.timestamp})\n   ${m.snippet.replace(/\n/g, "\n   ")}`;
            }),
            "",
            "Use `read_session_history(entryId=...)` or `read_session_history(fromTurn=..., toTurn=...)` to inspect full turn details.",
          ];

          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: { query, matches: matches.length, totalTurns, archivedTurns },
          };
        },
      });

      pi.registerTool({
        name: "read_session_history",
        label: "回溯会话历史",
        description:
          "Read a bounded slice of original uncompressed conversation turns or a specific entry from the current session (including archived pre-compaction history). Omit parameters to get an index of all turns.",
        promptSnippet:
          "read_session_history reads bounded original turns or entries from archived/full session history.",
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          properties: {
            entryId: {
              type: "string",
              description: "Specific entryId returned by search_session_history to inspect.",
            },
            fromTurn: {
              type: "integer",
              minimum: 1,
              description: "1-based start turn number to read.",
            },
            toTurn: {
              type: "integer",
              minimum: 1,
              description: "1-based inclusive end turn number (defaults to fromTurn + 2).",
            },
            includeToolOutputs: {
              type: "boolean",
              description: "Include truncated tool outputs (up to 1500 chars each). Defaults to false.",
            },
            maxChars: {
              type: "integer",
              minimum: 500,
              maximum: 24000,
              description: "Maximum characters returned to protect context budget (default 10000).",
            },
          },
        } as never,
        async execute(_id, rawParams, _signal, _onUpdate, ctx) {
          const params = (rawParams ?? {}) as {
            entryId?: string;
            fromTurn?: number;
            toTurn?: number;
            includeToolOutputs?: boolean;
            maxChars?: number;
          };
          const includeToolOutputs = Boolean(params.includeToolOutputs);
          const maxChars = Math.max(500, Math.min(24000, Number(params.maxChars) || 10000));

          const branch = ctx.sessionManager.getBranch();
          const { indexed, totalTurns, archivedTurns } = indexBranchEntries(branch);

          // Specific entry lookup
          if (params.entryId) {
            const targetIdx = indexed.findIndex((item) => item.entry.id === params.entryId);
            if (targetIdx < 0) {
              return {
                content: [{ type: "text", text: `Entry "${params.entryId}" not found in current session branch.` }],
                details: { found: false },
              };
            }
            const item = indexed[targetIdx];
            const tag = item.archived ? "[archived]" : "[active]";
            const roleLabel = item.toolName ? `${item.role}:${item.toolName}` : item.role;
            let body = item.text || "(empty)";
            let truncated = false;
            if (body.length > maxChars) {
              body = body.slice(0, maxChars) + "\n…[truncated to maxChars]";
              truncated = true;
            }
            const header = `Turn #${item.turnIndex} ${tag} | ${roleLabel} | entryId=${item.entry.id} | ${item.timestamp}`;
            return {
              content: [{ type: "text", text: `${header}\n\n${body}` }],
              details: { found: true, turnIndex: item.turnIndex, archived: item.archived, truncated },
            };
          }

          // No turn range given -> return compact index of all turns
          if (!params.fromTurn) {
            const userTurns = indexed.filter((item) => item.role === "user");
            const lines = [
              `Session History Index: ${totalTurns} turn(s) total (${archivedTurns} archived before compaction).`,
              "",
              ...userTurns.map((u) => {
                const tag = u.archived ? "[archived]" : "[active]";
                const preview = u.text.replace(/\s+/g, " ").trim().slice(0, 140);
                return `- Turn #${u.turnIndex} ${tag} (entryId=${u.entry.id}, ${u.timestamp}): ${preview}`;
              }),
              "",
              "Call `read_session_history(fromTurn=N, toTurn=M)` to read original messages from specific turns.",
            ];
            let out = lines.join("\n");
            if (out.length > maxChars) out = out.slice(0, maxChars) + "\n…[index truncated]";
            return {
              content: [{ type: "text", text: out }],
              details: { totalTurns, archivedTurns },
            };
          }

          const fromTurn = Math.max(1, Number(params.fromTurn));
          const toTurn = Math.max(fromTurn, Number(params.toTurn) || fromTurn + 2);
          const slice = indexed.filter((item) => item.turnIndex >= fromTurn && item.turnIndex <= toTurn);

          if (slice.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No entries found in turns ${fromTurn}..${toTurn} (session has ${totalTurns} turns).`,
                },
              ],
              details: { fromTurn, toTurn, totalTurns },
            };
          }

          const chunks: string[] = [
            `Reading original session history: Turn #${fromTurn}..#${toTurn} (total turns: ${totalTurns}, archived: ${archivedTurns})`,
            "",
          ];
          let usedChars = chunks.join("\n").length;
          let truncated = false;
          let lastTurnIncluded = fromTurn;

          for (const item of slice) {
            if (item.role === "toolResult" && !includeToolOutputs) {
              const summaryLine = `[ToolResult ${item.toolName ?? ""} entryId=${item.entry.id}] (${item.text.length} chars omitted; pass includeToolOutputs=true to inspect)`;
              if (usedChars + summaryLine.length + 2 > maxChars) {
                truncated = true;
                break;
              }
              chunks.push(summaryLine);
              usedChars += summaryLine.length + 1;
              lastTurnIncluded = item.turnIndex;
              continue;
            }

            let content = item.text || "(empty)";
            if (item.role === "toolResult" && content.length > 1500) {
              content = content.slice(0, 1500) + `\n…[${content.length - 1500} chars truncated]`;
            }
            const tag = item.archived ? "[archived]" : "[active]";
            const roleLabel = item.toolName ? `${item.role}:${item.toolName}` : item.role;
            const block = `--- Turn #${item.turnIndex} ${tag} | ${roleLabel} (entryId=${item.entry.id}, ${item.timestamp}) ---\n${content}`;

            if (usedChars + block.length + 2 > maxChars) {
              const remaining = maxChars - usedChars - 80;
              if (remaining > 200) {
                chunks.push(block.slice(0, remaining) + "\n…[truncated at maxChars]");
              }
              truncated = true;
              break;
            }
            chunks.push(block);
            usedChars += block.length + 2;
            lastTurnIncluded = item.turnIndex;
          }

          if (truncated) {
            chunks.push(
              `\n[Output capped at ${maxChars} chars. Call read_session_history(fromTurn=${Math.min(totalTurns, lastTurnIncluded + 1)}) to continue.]`,
            );
          }

          return {
            content: [{ type: "text", text: chunks.join("\n\n") }],
            details: { fromTurn, toTurn, totalTurns, archivedTurns, truncated },
          };
        },
      });
    },
  };
}
