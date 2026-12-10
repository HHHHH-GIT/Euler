import { randomUUID } from "node:crypto";
import type {
  HostPushEvent,
  UserQuestionAnswer,
  UserQuestionItem,
  UserQuestionOption,
  UserQuestionRequest,
  UserQuestionSubmission,
} from "@shared/ipc";
import type { InlineExtension } from "./pi-loader";

export interface QuestionOutcome extends UserQuestionSubmission {
  aborted?: boolean;
}

export class UserQuestionQueue {
  private readonly pending = new Map<
    string,
    { request: UserQuestionRequest; finish: (outcome: QuestionOutcome) => void }
  >();

  constructor(private readonly push: (event: HostPushEvent) => void) {}

  requests(): UserQuestionRequest[] {
    return Array.from(this.pending.values(), ({ request }) => request);
  }

  resolve(requestId: string, submission: UserQuestionSubmission): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    entry.finish({
      cancelled: Boolean(submission.cancelled),
      answers: Array.isArray(submission.answers) ? submission.answers : [],
    });
  }

  cancelPending(): void {
    for (const item of this.pending.values()) {
      item.finish({ cancelled: true, aborted: true, answers: [] });
    }
  }

  reset(): void {
    this.cancelPending();
  }

  request(
    details: Omit<UserQuestionRequest, "requestId" | "createdAt">,
    signal?: AbortSignal,
  ): Promise<QuestionOutcome> {
    if (signal?.aborted) {
      return Promise.resolve({ cancelled: true, aborted: true, answers: [] });
    }
    const request: UserQuestionRequest = {
      ...details,
      requestId: randomUUID(),
      createdAt: Date.now(),
    };
    return new Promise((resolveRequest) => {
      const abort = () => finish({ cancelled: true, aborted: true, answers: [] });
      const finish = (outcome: QuestionOutcome) => {
        if (!this.pending.delete(request.requestId)) return;
        signal?.removeEventListener("abort", abort);
        resolveRequest(outcome);
        this.push({ type: "question_resolved", requestId: request.requestId });
      };
      this.pending.set(request.requestId, { request, finish });
      signal?.addEventListener("abort", abort, { once: true });
      this.push({ type: "question_requested", request });
    });
  }
}

const RECOMMENDED_RE = /\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*/gi;

function normalizeOption(raw: unknown): UserQuestionOption | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const recommended = RECOMMENDED_RE.test(trimmed);
    RECOMMENDED_RE.lastIndex = 0;
    const label = trimmed.replace(RECOMMENDED_RE, " ").replace(/\s+/g, " ").trim() || trimmed;
    return { label, ...(recommended ? { recommended: true } : {}) };
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawLabel = typeof obj.label === "string" ? obj.label.trim() : "";
  if (!rawLabel) return null;
  const hasTag = RECOMMENDED_RE.test(rawLabel);
  RECOMMENDED_RE.lastIndex = 0;
  const label = rawLabel.replace(RECOMMENDED_RE, " ").replace(/\s+/g, " ").trim() || rawLabel;
  const description = typeof obj.description === "string" && obj.description.trim()
    ? obj.description.trim()
    : undefined;
  const recommended = Boolean(obj.recommended) || hasTag;
  return {
    label,
    ...(description ? { description } : {}),
    ...(recommended ? { recommended: true } : {}),
  };
}

function normalizeQuestions(rawQuestions: unknown): UserQuestionItem[] {
  if (!Array.isArray(rawQuestions)) return [];
  const normalized: UserQuestionItem[] = [];
  for (let i = 0; i < rawQuestions.length && normalized.length < 6; i++) {
    const item = rawQuestions[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!question) continue;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options: UserQuestionOption[] = [];
    const seenLabels = new Set<string>();
    for (const rawOpt of rawOpts) {
      const opt = normalizeOption(rawOpt);
      if (!opt) continue;
      const key = opt.label.toLowerCase();
      if (seenLabels.has(key)) continue;
      seenLabels.add(key);
      options.push(opt);
      if (options.length >= 8) break;
    }
    if (options.length === 0) continue;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `q${normalized.length + 1}`;
    const header = typeof obj.header === "string" && obj.header.trim() ? obj.header.trim().slice(0, 18) : undefined;
    normalized.push({
      id,
      ...(header ? { header } : {}),
      question,
      multiSelect: Boolean(obj.multiSelect),
      allowCustom: obj.allowCustom !== false,
      options,
    });
  }
  return normalized;
}

function formatAnswersForModel(answers: UserQuestionAnswer[]): string {
  const lines = ["用户已完成交互提问作答：", ""];
  answers.forEach((ans, idx) => {
    lines.push(`${idx + 1}. ${ans.question}`);
    const selectedText = ans.selected.length > 0 ? ans.selected.join("、") : "";
    const customText = ans.customText?.trim() || "";
    if (selectedText && customText) {
      lines.push(`   - 已选：${selectedText}`);
      lines.push(`   - 自定义补充：${customText}`);
    } else if (selectedText) {
      lines.push(`   - 已选：${selectedText}`);
    } else if (customText) {
      lines.push(`   - 自定义输入：${customText}`);
    } else {
      lines.push("   - （未作答）");
    }
  });
  return lines.join("\n");
}

interface QuestionExtensionOptions {
  questions: UserQuestionQueue;
}

/**
 * Desktop-only interactive question tool (`ask_user_question`).
 * Injected exclusively into Pi Desktop main-agent sessions (never loaded by CLI TUI or subagents).
 */
export function createDesktopQuestionExtension({
  questions,
}: QuestionExtensionOptions): InlineExtension {
  return {
    name: "desktop-user-question",
    hidden: true,
    factory(pi) {
      pi.registerTool({
        name: "ask_user_question",
        label: "向用户提问",
        description:
          "Present 1-6 concise multiple-choice questions to the user in Pi Desktop with selectable options and automatic custom text input ('其他'). Use when facing genuine ambiguity, architectural tradeoffs, or missing preferences—including during Plan Mode. Always clarify open decisions with the user BEFORE dispatching subagents (subagents cannot ask the user directly).",
        promptSnippet:
          "ask_user_question displays an interactive option card in Pi Desktop so the user can pick options or enter custom text before you proceed.",
        promptGuidelines: [
          "When requirements are ambiguous, multiple reasonable approaches exist, or a decision affects UX/architecture/scope, call `ask_user_question` instead of guessing.",
          "Always finish clarifying open requirements with `ask_user_question` BEFORE spawning subagents—subagents do not have access to this tool and cannot ask the user directly.",
          "In Plan Mode, `ask_user_question` is fully supported and encouraged before finalizing the implementation plan.",
          "Do NOT use `ask_user_question` for trivial confirmations or facts you can verify directly by reading the codebase.",
          "Provide 2-5 crisp options per question, put the recommended option first with `recommended: true`, and do NOT manually add an 'Other / 其他' option (the UI automatically includes custom input).",
        ],
        annotations: {
          readOnlyHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          required: ["questions"],
          properties: {
            title: {
              type: "string",
              description: "Optional short title for the question card (e.g. '确认实现细节').",
            },
            questions: {
              type: "array",
              minItems: 1,
              maxItems: 6,
              description: "List of 1 to 6 questions to ask the user.",
              items: {
                type: "object",
                required: ["question", "options"],
                properties: {
                  id: {
                    type: "string",
                    description: "Optional stable identifier for the question (defaults to q1, q2...).",
                  },
                  header: {
                    type: "string",
                    description: "Optional short tab label (2-6 chars) shown when asking multiple questions.",
                  },
                  question: {
                    type: "string",
                    description: "Clear, specific question to ask the user.",
                  },
                  multiSelect: {
                    type: "boolean",
                    description: "Whether the user may pick multiple options (default false).",
                  },
                  allowCustom: {
                    type: "boolean",
                    description: "Whether to include the automatic custom free-text option (default true).",
                  },
                  options: {
                    type: "array",
                    minItems: 2,
                    maxItems: 8,
                    items: {
                      type: "object",
                      required: ["label"],
                      properties: {
                        label: { type: "string", description: "Concise option label." },
                        description: {
                          type: "string",
                          description: "Optional short explanation or tradeoff for this option.",
                        },
                        recommended: {
                          type: "boolean",
                          description: "Mark as the recommended default choice.",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        } as never,
        async execute(
          _toolCallId,
          rawParams,
          signal,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: {
            title?: string;
            cancelled: boolean;
            aborted?: boolean;
            answers: UserQuestionAnswer[];
          };
        }> {
          const params = (rawParams ?? {}) as { title?: unknown; questions?: unknown };
          const title = typeof params.title === "string" && params.title.trim() ? params.title.trim() : undefined;
          const normalized = normalizeQuestions(params.questions);
          if (normalized.length === 0) {
            return {
              content: [{ type: "text" as const, text: "参数错误：请至少提供一个包含选项的有效问题。" }],
              details: { cancelled: true, answers: [] },
            };
          }

          const outcome = await questions.request({ title, questions: normalized }, signal);
          if (outcome.aborted) {
            return {
              content: [{ type: "text" as const, text: "本次提问因当前任务中止而取消。" }],
              details: { title, cancelled: true, aborted: true, answers: [] },
            };
          }
          if (outcome.cancelled) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "用户取消了本次提问（未选择答案）。请基于当前上下文采用最稳妥的默认方案继续，或简明说明需用户补充的决策点。",
                },
              ],
              details: { title, cancelled: true, answers: [] },
            };
          }

          return {
            content: [{ type: "text" as const, text: formatAnswersForModel(outcome.answers) }],
            details: { title, cancelled: false, answers: outcome.answers },
          };
        },
      });
    },
  };
}
