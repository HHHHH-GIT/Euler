import type { InlineExtension } from "./pi-loader";
import type { MemoryStore } from "./memory-store";

const MEMORY_CONTEXT_MARKER = "<pi_memory_context>";

function buildReadPathV2Prompt(memorySummary: string): string {
  return [
    MEMORY_CONTEXT_MARKER,
    "## Memory",
    "",
    "Use the injected MEMORY_SUMMARY as historical context: apply the user's actual preferences, corrections, decisions, and supported project scope. Its rollout and project pointers can guide useful work without unnecessary rediscovery.",
    "",
    "Decision boundary:",
    "- Skip memory ONLY for clearly self-contained queries (current time/date, simple translation, arithmetic, one-line formatting/rewrites) that need no prior context.",
    "- Autonomously use MEMORY_SUMMARY and call `memory_search` / `memory_read` / `memory_list` whenever a task involves workspaces, projects, prior decisions, user preferences, or repeated errors—and read a matching file under `rollout_summaries/` or `extensions/ad_hoc/notes/` when its additional evidence, wording, or chronology could change your answer.",
    "- Keep retrieval lightweight (typically 1-4 targeted calls); do not scan all summaries speculatively.",
    "",
    "Verification & hygiene:",
    "- Memory is historical context, NOT proof of current code or runtime state. Verify drift-prone claims against live files when cheap, and acknowledge uncertainty if relying on unverified memory.",
    "- Update memories ONLY when the user explicitly asks to remember, forget, or correct something: call `memory_note` to record a concise note. Never edit generated memory files directly; background consolidation applies notes.",
    "",
    "Memory citations:",
    "- ONLY when a retrieved file under `rollout_summaries/` or `extensions/ad_hoc/notes/` informed your reply, append exactly ONE citation block at the very end of your final response (outside code fences). Do NOT cite `memory_summary.md`.",
    "<oai-mem-citation>",
    "<citation_entries>",
    "rollout_summaries/example.md:8-14|note=[简短说明参考内容]",
    "</citation_entries>",
    "<rollout_ids>",
    "01a25f00-0000-0000-0000-000000000000",
    "</rollout_ids>",
    "</oai-mem-citation>",
    "- Use real relative paths and line ranges from `memory_search`/`memory_read`, and include unique matching `thread_id` values in `<rollout_ids>` (leave empty if unavailable). Never make extra tool calls solely to build citations.",
    "",
    "========= MEMORY_SUMMARY BEGINS =========",
    memorySummary.trim(),
    "========= MEMORY_SUMMARY ENDS =========",
    "</pi_memory_context>",
  ].join("\n");
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((p) => {
      if (p && typeof p === "object" && "type" in p && (p as { type?: unknown }).type === "text") {
        const t = (p as { text?: unknown }).text;
        return typeof t === "string" ? [t] : [];
      }
      return [];
    })
    .join("\n");
}

interface MemoryExtensionOptions {
  store: MemoryStore;
  getSessionId: () => string;
  onNoteAdded?: () => void;
}

/**
 * Codex V2-inspired desktop memory extension for main-agent sessions:
 * - Injects `< 10KB` `memory_summary.md` once onto the first user message (100% KV prefix-cache stable).
 * - Exposes 4 dedicated memory tools: `memory_list`, `memory_search`, `memory_read`, `memory_note`.
 */
export function createDesktopMemoryExtension({
  store,
  getSessionId,
  onNoteAdded,
}: MemoryExtensionOptions): InlineExtension {
  // Pin the injected summary snapshot per session so multi-turn KV prefix cache never invalidates mid-conversation.
  const sessionSummarySnapshot = new Map<string, string>();

  return {
    name: "desktop-memories",
    hidden: true,
    factory(pi) {
      pi.on("context", (event) => {
        const cfg = store.getConfig();
        if (!cfg.enabled || !cfg.useMemories) return;
        const sid = getSessionId();
        if (sid && store.isSessionExcluded(sid)) return;

        let summary = sessionSummarySnapshot.get(sid);
        if (summary === undefined) {
          summary = store.readSummaryMarkdownSync().trim();
          if (sid) sessionSummarySnapshot.set(sid, summary);
        }
        if (!summary) return;

        const firstUserIdx = event.messages.findIndex((m) => m.role === "user");
        if (firstUserIdx < 0) return;
        const firstUser = event.messages[firstUserIdx];
        if (firstUser.role !== "user") return;
        if (extractText(firstUser.content).includes(MEMORY_CONTEXT_MARKER)) return;

        const block = buildReadPathV2Prompt(summary);
        const updated =
          typeof firstUser.content === "string"
            ? { ...firstUser, content: `${block}\n\n${firstUser.content}` }
            : Array.isArray(firstUser.content)
              ? { ...firstUser, content: [{ type: "text" as const, text: block }, ...firstUser.content] }
              : firstUser;

        const nextMessages = [...event.messages];
        nextMessages[firstUserIdx] = updated;
        return { messages: nextMessages };
      });

      pi.registerTool({
        name: "memory_list",
        label: "列出记忆",
        description:
          "List files and directories inside the local Pi memory store (e.g. root, `rollout_summaries`, or `extensions/ad_hoc/notes`). Strictly read-only.",
        promptSnippet: "memory_list lists available files inside the local memory repository.",
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Optional relative subdirectory path (e.g. 'rollout_summaries' or 'extensions/ad_hoc/notes'). Omit for memory root.",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { count: number; path: string } }> {
          const cfg = store.getConfig();
          if (!cfg.enabled) {
            return {
              content: [{ type: "text", text: "记忆系统当前已在设置中停用。" }],
              details: { count: 0, path: "" },
            };
          }
          const params = (rawParams ?? {}) as { path?: unknown };
          const subPath = typeof params.path === "string" ? params.path : "";
          try {
            const items = await store.listEntries(subPath);
            if (items.length === 0) {
              return {
                content: [{ type: "text", text: `目录 \`${subPath || "/"}\` 中暂无记忆文件。` }],
                details: { count: 0, path: subPath },
              };
            }
            const lines = items.map((item) =>
              item.isDirectory
                ? `[DIR]  ${item.path}/`
                : `[FILE] ${item.path} (${item.size ?? 0} B)`,
            );
            return {
              content: [{ type: "text", text: lines.join("\n") }],
              details: { count: items.length, path: subPath },
            };
          } catch (err) {
            return {
              content: [{ type: "text", text: `列出记忆失败：${err instanceof Error ? err.message : String(err)}` }],
              details: { count: 0, path: subPath },
            };
          }
        },
      });

      pi.registerTool({
        name: "memory_search",
        label: "检索记忆",
        description:
          "Search across local memory files (`memory_summary.md`, `rollout_summaries/*.md`, `extensions/ad_hoc/notes/*.md`) by keyword or phrase. Returns matching relative paths, line numbers, and snippets.",
        promptSnippet: "memory_search finds matching lines across stored session summaries and user memory notes.",
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        parameters: {
          type: "object",
          required: ["query"],
          properties: {
            query: {
              type: "string",
              minLength: 1,
              description: "Keywords or phrase to search for.",
            },
            maxResults: {
              type: "number",
              minimum: 1,
              maximum: 50,
              description: "Maximum matches to return (default 15).",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { query: string; count: number } }> {
          const cfg = store.getConfig();
          if (!cfg.enabled) {
            return {
              content: [{ type: "text", text: "记忆系统当前已在设置中停用。" }],
              details: { query: "", count: 0 },
            };
          }
          const params = (rawParams ?? {}) as { query?: unknown; maxResults?: unknown };
          const query = typeof params.query === "string" ? params.query.trim() : "";
          const maxResults = typeof params.maxResults === "number" ? params.maxResults : 15;
          if (!query) {
            return {
              content: [{ type: "text", text: "请提供非空的检索关键词。" }],
              details: { query: "", count: 0 },
            };
          }
          const matches = await store.searchEntries(query, maxResults);
          if (matches.length === 0) {
            return {
              content: [{ type: "text", text: `未在记忆库中找到与「${query}」匹配的记录。` }],
              details: { query, count: 0 },
            };
          }
          const lines = matches.map((m) => `${m.path}:${m.line} | ${m.snippet}`);
          return {
            content: [{ type: "text", text: `共命中 ${matches.length} 条：\n${lines.join("\n")}` }],
            details: { query, count: matches.length },
          };
        },
      });

      pi.registerTool({
        name: "memory_read",
        label: "读取记忆",
        description:
          "Read a specific file from the local memory store with line numbers (e.g. `rollout_summaries/<file>.md` or `extensions/ad_hoc/notes/<file>.md`).",
        promptSnippet: "memory_read reads line-numbered content from a specific memory file.",
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        parameters: {
          type: "object",
          required: ["path"],
          properties: {
            path: {
              type: "string",
              minLength: 1,
              description: "Relative path inside the memory folder (e.g. 'rollout_summaries/2026-12-10-xxx.md').",
            },
            lineOffset: {
              type: "number",
              minimum: 1,
              description: "1-based starting line number (default 1).",
            },
            maxLines: {
              type: "number",
              minimum: 1,
              maximum: 400,
              description: "Maximum lines to read (default 160).",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { path: string; ok: boolean } }> {
          const cfg = store.getConfig();
          if (!cfg.enabled) {
            return {
              content: [{ type: "text", text: "记忆系统当前已在设置中停用。" }],
              details: { path: "", ok: false },
            };
          }
          const params = (rawParams ?? {}) as { path?: unknown; lineOffset?: unknown; maxLines?: unknown };
          const relPath = typeof params.path === "string" ? params.path.trim() : "";
          const lineOffset = typeof params.lineOffset === "number" ? params.lineOffset : 1;
          const maxLines = typeof params.maxLines === "number" ? params.maxLines : 160;
          try {
            const res = await store.readEntry(relPath, lineOffset, maxLines);
            const footer = res.hasMore
              ? `\n\n（共 ${res.totalLines} 行，当前显示第 ${res.startLine}-${res.endLine} 行，可调整 lineOffset 继续读取）`
              : `\n\n（已读完，共 ${res.totalLines} 行）`;
            return {
              content: [{ type: "text", text: `文件：${res.path}\n\n${res.content}${footer}` }],
              details: { path: res.path, ok: true },
            };
          } catch (err) {
            return {
              content: [{ type: "text", text: `读取记忆失败：${err instanceof Error ? err.message : String(err)}` }],
              details: { path: relPath, ok: false },
            };
          }
        },
      });

      pi.registerTool({
        name: "memory_note",
        label: "记录记忆笔记",
        description:
          "Append one authoritative ad-hoc memory note ONLY when the user EXPLICITLY asks to remember, forget, or correct a preference/fact. Never call this speculatively without an explicit user request.",
        promptSnippet:
          "memory_note appends a small user-requested remember/forget/correction note (ONLY on explicit user request).",
        annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
        parameters: {
          type: "object",
          required: ["title", "content"],
          properties: {
            title: {
              type: "string",
              minLength: 1,
              description: "Short descriptive title/slug for the note (e.g. 'prefer-sqlite-over-json').",
            },
            content: {
              type: "string",
              minLength: 1,
              description: "Clear statement of what to remember, forget, or update, including scope/conditions.",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { ok: boolean; fileName?: string } }> {
          const cfg = store.getConfig();
          if (!cfg.enabled) {
            return {
              content: [{ type: "text", text: "记忆系统当前已在设置中停用，无法写入记忆笔记。" }],
              details: { ok: false },
            };
          }
          const params = (rawParams ?? {}) as { title?: unknown; content?: unknown };
          const title = typeof params.title === "string" ? params.title.trim() : "";
          const content = typeof params.content === "string" ? params.content.trim() : "";
          if (!title || !content) {
            return {
              content: [{ type: "text", text: "请提供有效的笔记标题（title）和内容（content）。" }],
              details: { ok: false },
            };
          }
          try {
            const note = await store.addAdHocNote(title, content);
            onNoteAdded?.();
            return {
              content: [
                {
                  type: "text",
                  text: `已记录权威记忆笔记：extensions/ad_hoc/notes/${note.fileName}\n将在下次记忆整理（或用户点击「立即整理记忆」）时自动并入长期摘要。`,
                },
              ],
              details: { ok: true, fileName: note.fileName },
            };
          } catch (err) {
            return {
              content: [{ type: "text", text: `写入记忆笔记失败：${err instanceof Error ? err.message : String(err)}` }],
              details: { ok: false },
            };
          }
        },
      });
    },
  };
}
