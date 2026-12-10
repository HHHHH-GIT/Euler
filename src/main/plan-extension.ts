import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExecutionPermissionMode, PermissionMode, PlanProposal } from "@shared/ipc";
import type { InlineExtension } from "./pi-loader";

const PLAN_MODE_MARKER = "<plan_mode_instructions>";

function sanitizeSegment(raw: string, fallback: string, maxLen = 48): string {
  const cleaned = raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

function formatTimestampCompact(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function permissionModeLabel(mode: PermissionMode): string {
  if (mode === "plan") return "Plan";
  if (mode === "full") return "完全权限";
  return "常规";
}

export class PlanManager {
  private current: PlanProposal | null = null;

  constructor(
    private readonly plansRootDir: string,
    private readonly onUpdate: (plan: PlanProposal | null) => void,
  ) {}

  getPending(): PlanProposal | null {
    return this.current && this.current.status === "pending" ? this.current : null;
  }

  getCurrent(): PlanProposal | null {
    return this.current;
  }

  async createProposal(params: {
    sessionId: string;
    title: string;
    summary: string;
    markdown: string;
    fileName?: string;
    targetExecutionMode: ExecutionPermissionMode;
  }): Promise<PlanProposal> {
    const safeSession = sanitizeSegment(params.sessionId, "session", 64);
    const sessionDir = join(this.plansRootDir, safeSession);
    await mkdir(sessionDir, { recursive: true });

    const now = new Date();
    const baseName = params.fileName?.trim()
      ? sanitizeSegment(params.fileName, "plan", 56)
      : `${formatTimestampCompact(now)}-${sanitizeSegment(params.title, "implementation-plan", 36)}`;
    const fileName = `${baseName}.md`;
    const filePath = join(sessionDir, fileName);

    const trimmedMd = params.markdown.trim();
    const finalMarkdown = /^#\s/.test(trimmedMd)
      ? trimmedMd + "\n"
      : `# ${params.title.trim()}\n\n${trimmedMd}\n`;

    await writeFile(filePath, finalMarkdown, "utf8");

    const proposal: PlanProposal = {
      planId: randomUUID(),
      sessionId: params.sessionId,
      title: params.title.trim(),
      summary: params.summary.trim(),
      filePath,
      fileName,
      markdown: finalMarkdown,
      createdAt: now.getTime(),
      status: "pending",
      targetExecutionMode: params.targetExecutionMode,
    };

    this.current = proposal;
    this.onUpdate(proposal);
    return proposal;
  }

  approve(planId: string): PlanProposal | undefined {
    if (!this.current || this.current.planId !== planId || this.current.status !== "pending") {
      return undefined;
    }
    const approved: PlanProposal = { ...this.current, status: "approved" };
    this.current = approved;
    this.onUpdate(null);
    return approved;
  }

  dismiss(planId: string): boolean {
    if (!this.current || this.current.planId !== planId) return false;
    this.current = { ...this.current, status: "dismissed" };
    this.onUpdate(null);
    return true;
  }

  updateTargetExecutionMode(mode: ExecutionPermissionMode): void {
    if (!this.current || this.current.status !== "pending") return;
    if (this.current.targetExecutionMode === mode) return;
    this.current = { ...this.current, targetExecutionMode: mode };
    this.onUpdate(this.current);
  }

  reset(): void {
    const hadPending = Boolean(this.getPending());
    this.current = null;
    if (hadPending) this.onUpdate(null);
  }
}

function buildPlanModeInstructionBlock(returnMode: ExecutionPermissionMode): string {
  return [
    "",
    PLAN_MODE_MARKER,
    `You are currently in **Plan Mode（只读规划模式）**. After the user clicks「执行计划」, Pi Desktop will automatically switch back to the session's execution permission mode（「${permissionModeLabel(returnMode)}」）and begin implementation.`,
    "Follow these rules strictly while in Plan Mode:",
    "1. **Read-only research & web search**: You may inspect workspace files (`read`, `grep`, `find`, `ls`, `read_skill`, read-only shell commands, read-only subagents) and search the web (`web_search`, `web_fetch`).",
    "2. **Clarify uncertainties first**: Whenever requirements, architecture, or UX preferences are ambiguous, call `ask_user_question` to get clear answers from the user BEFORE finalizing the plan or spawning subagents (subagents cannot ask the user).",
    "3. **No workspace edits**: Do NOT directly edit/write workspace files or run mutating commands while in Plan Mode.",
    "4. **Deliver a Markdown plan via `present_plan`**: Once you have enough information, call `present_plan` with a clear, actionable, structured Markdown implementation plan (goals, architecture/file changes, step-by-step execution steps, risks/edge cases, and verification plan). `present_plan` saves the `.md` file and presents the confirmation card with an「执行计划」button.",
    "5. **Wait for confirmation**: After calling `present_plan`, write a concise summary of the key plan highlights and STOP to wait for the user to either click「执行计划」or request adjustments. If the user asks for revisions, refine the plan and call `present_plan` again.",
    "</plan_mode_instructions>",
  ].join("\n");
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (part && typeof part === "object" && "type" in part && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? [text] : [];
      }
      return [];
    })
    .join("\n");
}

interface PlanExtensionOptions {
  getMode: () => PermissionMode;
  getExecutionMode: () => ExecutionPermissionMode;
  getSessionId: () => string;
  plans: PlanManager;
}

/**
 * Desktop Plan Mode workflow extension:
 * - Injects transient Plan Mode guidelines on the latest user turn while active (preserves prefix cache).
 * - Exposes `present_plan` to write a managed `.md` plan file on F: drive and trigger the UI confirmation card.
 */
export function createDesktopPlanExtension({
  getMode,
  getExecutionMode,
  getSessionId,
  plans,
}: PlanExtensionOptions): InlineExtension {
  return {
    name: "desktop-plan-mode",
    hidden: true,
    factory(pi) {
      pi.on("context", (event) => {
        if (getMode() !== "plan") return;
        let lastUserIdx = -1;
        for (let i = event.messages.length - 1; i >= 0; i--) {
          if (event.messages[i].role === "user") {
            lastUserIdx = i;
            break;
          }
        }
        if (lastUserIdx < 0) return;
        const target = event.messages[lastUserIdx];
        if (target.role !== "user") return;
        if (extractTextFromContent(target.content).includes(PLAN_MODE_MARKER)) return;

        const suffix = buildPlanModeInstructionBlock(getExecutionMode());
        const updated =
          typeof target.content === "string"
            ? { ...target, content: target.content + suffix }
            : Array.isArray(target.content)
              ? { ...target, content: [...target.content, { type: "text" as const, text: suffix.trimStart() }] }
              : target;

        const nextMessages = [...event.messages];
        nextMessages[lastUserIdx] = updated;
        return { messages: nextMessages };
      });

      pi.registerTool({
        name: "present_plan",
        label: "生成实施计划",
        description:
          "Write a structured Markdown implementation plan to a managed `.md` file and present an interactive confirmation card to the user with an「执行计划」button. Use this as the final deliverable in Plan Mode before implementation begins.",
        promptSnippet:
          "present_plan saves your Markdown implementation plan as a `.md` file and waits for the user to confirm「执行计划」.",
        promptGuidelines: [
          "In Plan Mode, ALWAYS deliver your finalized implementation plan via `present_plan` (do not just dump a plan in chat without saving the `.md` plan card).",
          "Keep the Markdown plan thorough, concrete (exact file paths, steps, tradeoffs, verification), and easy to scan.",
        ],
        annotations: {
          readOnlyHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          required: ["title", "summary", "markdown"],
          properties: {
            title: {
              type: "string",
              minLength: 1,
              description: "Short, clear title for the implementation plan (e.g. '接入 OAuth2 登录与 Token 刷新').",
            },
            summary: {
              type: "string",
              minLength: 1,
              description: "1-3 sentence executive summary shown on the confirmation card.",
            },
            markdown: {
              type: "string",
              minLength: 1,
              description: "Full Markdown body of the implementation plan (goals, file changes, steps, risks, verification).",
            },
            fileName: {
              type: "string",
              description: "Optional short slug/filename for the `.md` file (e.g. 'oauth2-login-plan').",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: {
            ok: boolean;
            planId?: string;
            title?: string;
            summary?: string;
            filePath?: string;
            fileName?: string;
            targetExecutionMode?: ExecutionPermissionMode;
          };
        }> {
          const params = (rawParams ?? {}) as {
            title?: unknown;
            summary?: unknown;
            markdown?: unknown;
            fileName?: unknown;
          };
          const title = typeof params.title === "string" ? params.title.trim() : "";
          const summary = typeof params.summary === "string" ? params.summary.trim() : "";
          const markdown = typeof params.markdown === "string" ? params.markdown.trim() : "";
          const fileName = typeof params.fileName === "string" ? params.fileName.trim() : undefined;

          if (!title || !markdown) {
            return {
              content: [{ type: "text" as const, text: "参数错误：请提供有效的计划标题（title）与完整 Markdown 内容（markdown）。" }],
              details: { ok: false },
            };
          }

          const targetExecutionMode = getExecutionMode();
          const proposal = await plans.createProposal({
            sessionId: getSessionId(),
            title,
            summary: summary || title,
            markdown,
            fileName,
            targetExecutionMode,
          });

          const text = [
            "已生成 Markdown 实施计划文档并向用户展示确认卡片：",
            `- 计划标题：${proposal.title}`,
            `- 文档文件：${proposal.fileName}`,
            `- 文档路径：${proposal.filePath}`,
            `- 确认执行后切换权限：${permissionModeLabel(proposal.targetExecutionMode)}`,
            "",
            "请简明总结计划要点并停止等待用户点击「执行计划」或提出修改建议；在用户确认前请勿尝试修改工作区文件。",
          ].join("\n");

          return {
            content: [{ type: "text" as const, text }],
            details: {
              ok: true,
              planId: proposal.planId,
              title: proposal.title,
              summary: proposal.summary,
              filePath: proposal.filePath,
              fileName: proposal.fileName,
              targetExecutionMode: proposal.targetExecutionMode,
            },
          };
        },
      });
    },
  };
}
