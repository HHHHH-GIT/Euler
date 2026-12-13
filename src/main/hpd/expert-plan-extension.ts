import type { ExecutionPermissionMode, ExpertModeConfig } from "@shared/ipc";
import type { InlineExtension } from "../pi-loader";
import type { ExpertOrchestrator } from "./orchestrator";
import type { RawExpertPlanInput } from "./dag-validator";
import { detectGitRepoRoot, getGitHeadSha, hasGitUncommittedChanges } from "./git-checkpoints";

const EXPERT_MODE_MARKER = "<expert_mode_instructions>";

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

function describeParallelIsolation(config: ExpertModeConfig, cwd?: string): string {
  if (!cwd) {
    return "并行路径会由 HPD 引擎自动并发执行（洁净 Git 仓库使用 Worktree 隔离，其他工作区使用路径分区防冲突并行）。";
  }
  const repoRoot = detectGitRepoRoot(cwd);
  const canWorktree =
    config.gitWorktreeIsolation &&
    Boolean(repoRoot) &&
    Boolean(repoRoot && getGitHeadSha(repoRoot)) &&
    Boolean(repoRoot && !hasGitUncommittedChanges(repoRoot));
  if (canWorktree) {
    return "当前工作区是洁净的 Git 仓库：多条并行路径会在**独立 Git Worktree** 中并发执行并按检查点自动合流。";
  }
  return [
    "当前工作区处于**路径分区并行模式**（无需手动 `git init` 或创建初始提交，非 Git 目录、空仓库或含未提交修改的目录均已直接支持多路径并发！）。",
    "   - **关键规划要求**：请务必在规划阶段仔细划分每条并行路径的职责边界，确保可同时执行的任务声明**明确且互不重叠的 `ownedPaths`**（例如 `server/` 与 `web/`、`src/features/a/` 与 `src/features/b/`）；",
    "   - 将公共工程骨架、依赖配置与共享接口契约（如 `package.json`、`tsconfig.json`、`shared/`）放进上游前置节点，将跨模块入口接线（如 `App.tsx` 路由注册）与全链路验收放进最终汇聚节点；",
    "   - 切勿省略并行任务的 `ownedPaths`（未声明写入范围的任务会被防冲突调度器保守错峰，降低并发度）。",
  ].join("\n");
}

function buildExpertModeInstructionBlock(config: ExpertModeConfig, cwd?: string): string {
  const lightHint = config.lightRoute ? `${config.lightRoute.provider}/${config.lightRoute.modelId}` : "默认轻量档";
  const expertHint = config.expertRoute ? `${config.expertRoute.provider}/${config.expertRoute.modelId}` : "当前会话专家模型";
  const parallelGuidance = describeParallelIsolation(config, cwd);
  return [
    "",
    EXPERT_MODE_MARKER,
    "当前会话已启用 **Euler Expert Mode（HPD 分层·并行·动态编排模式）**。",
    "在专家模式下，每次接到新任务时都遵循统一的只读调研规划流程，不区分单独的 Plan / 执行模式：",
    "1. **只读调研与思考**：你当前处于只读调研规划阶段，可以自由调用只读工具（`read`、`grep`、`find`、`ls`、`read_skill`、只读 Shell 命令、只读 `scout` 子代理、`web_search`、`web_fetch`），但**严禁直接修改/写入工作区文件或执行写入型命令**。",
    "2. **有歧义先提问（可选）**：若需求、架构取舍或边界不明确，请先调用 `ask_user_question` 向用户澄清，再产出方案。",
    "3. **纯问答直接回答**：如果用户只是提问、概念解释、代码分析或查阅资料（不涉及修改文件/多步开发任务），请直接给出高质量解答，**不要强行调用 `present_expert_plan`**。",
    "4. **工程/开发任务提交结构化计划**：凡涉及编写/修改代码、重构、修复 Bug 或多步工程落地，必须调用 `present_expert_plan` 提交结构化执行方案：",
    "   - 合理拆分任务节点 `tasks[]`（含清晰的 `id`、`title`、`description`、`deps`、`ownedPaths`、`acceptanceCommand` / `acceptanceCriteria`）；",
    "   - 合理编组执行路径 `paths[]`（无依赖且可并发的分支分成不同路径；强因果连续步骤放入同一串行路径以复用上下文；需要整合多分支时设立最终汇聚路径）；",
    `   - **并发策略**：${parallelGuidance}`,
    `   - 为**每一条路径**指定合适的模型档位 \`tier\`：\`"light"\`（轻量快速：${lightHint}，适合独立局部改造、样板编写、测试补充）或 \`"expert"\`（专家模型：${expertHint}，适合核心架构、复杂排错、汇聚集成）；`,
    "   - `acceptanceCommand` 在工作区根目录执行（Windows 下自动优先使用 Git Bash / 支持 `&&` 链式命令），请确保命令在任务完成后可确定性返回退出码 `0`。",
    "   - 系统会做确定性 DAG 无环与归属校验；若返回校验错误，请立刻修正后重新调用 `present_expert_plan`。",
    "5. **等待用户确认**：`present_expert_plan` 成功后，简要总结路径分工与要点并立即停止，等待用户在卡片中确认后由 HPD 引擎并发执行、独立验收与动态恢复。",
    "</expert_mode_instructions>",
  ].join("\n");
}

export interface ExpertPlanExtensionOptions {
  isExpertModeEnabled: () => boolean;
  isDeliveryTurn: () => boolean;
  getConfig: () => ExpertModeConfig;
  getExecutionMode: () => ExecutionPermissionMode;
  getSessionId: () => string;
  getWorkspaceCwd?: () => string;
  orchestrator: ExpertOrchestrator;
}

/**
 * Euler Expert Mode extension:
 * - Injects transient Expert Mode planning instructions on the latest user turn (preserves KV prefix cache).
 * - Exposes `present_expert_plan` which deterministically validates the DAG via HPD Core before rendering the interactive DAG card.
 */
export function createExpertPlanExtension(options: ExpertPlanExtensionOptions): InlineExtension {
  const { isExpertModeEnabled, isDeliveryTurn, getConfig, getExecutionMode, getSessionId, getWorkspaceCwd, orchestrator } = options;

  return {
    name: "euler-expert-mode",
    hidden: true,
    factory(pi) {
      pi.on("context", (event) => {
        if (!isExpertModeEnabled() || isDeliveryTurn()) return;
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
        if (extractTextFromContent(target.content).includes(EXPERT_MODE_MARKER)) return;

        const suffix = buildExpertModeInstructionBlock(getConfig(), getWorkspaceCwd?.());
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
        name: "present_expert_plan",
        label: "生成专家编排计划",
        description:
          "Submit a structured Expert Mode execution plan (DAG with parallel paths or simple serial path, each path assigned a 'light' or 'expert' model tier, plus per-task acceptance checks) for user approval and HPD concurrent execution.",
        promptSnippet:
          "present_expert_plan validates your task DAG & path model routing and displays an interactive DAG plan card for user confirmation.",
        promptGuidelines: [
          "In Expert Mode, ALWAYS use `present_expert_plan` (not plain text or `present_plan`) whenever proposing code/file changes.",
          "Skip `present_expert_plan` for pure Q&A, explanations, or read-only inspection requests—just answer directly.",
          "Group strongly sequential dependent tasks into the same path (reuses context) and split independent branches into parallel paths with non-overlapping ownedPaths when possible.",
          "Assign `tier: 'light'` to straightforward/localized paths and `tier: 'expert'` to complex architecture, hard debugging, or final integration/join paths.",
        ],
        annotations: {
          readOnlyHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          required: ["title", "summary", "markdown", "paths", "tasks"],
          properties: {
            title: {
              type: "string",
              minLength: 1,
              description: "简明计划标题（如「用户模块重构与单测补全」）。",
            },
            summary: {
              type: "string",
              minLength: 1,
              description: "1-2 句核心方案摘要。",
            },
            markdown: {
              type: "string",
              minLength: 1,
              description: "完整 Markdown 实施文档（背景、架构方案、风险点、验证方式）。",
            },
            fileName: {
              type: "string",
              description: "可选短英文文件名 slug（不含 .md）。",
            },
            paths: {
              type: "array",
              minItems: 1,
              description: "执行路径列表。每条路径绑定一个模型档位（light 或 expert），路径内部严格串行，不同路径间无依赖时可并发执行。",
              items: {
                type: "object",
                required: ["id", "name", "tier"],
                properties: {
                  id: { type: "string", minLength: 1, description: "唯一路径 ID（如 path-a, path-frontend, path-join）。" },
                  name: { type: "string", minLength: 1, description: "路径中文展示名（如「后端接口路径」「前端 UI 路径」「集成验收路径」）。" },
                  tier: { type: "string", enum: ["light", "expert"], description: "该路径绑定的模型档位：light（轻量）或 expert（专家）。" },
                  forkFromTaskId: { type: "string", description: "可选：从哪个前置任务检查点分叉出此路径。" },
                  isJoin: { type: "boolean", description: "可选：是否为汇总多条上游路径的集成路径。" },
                },
              },
            },
            tasks: {
              type: "array",
              minItems: 1,
              description: "任务 DAG 节点列表。每个任务恰好归属一条 pathId，可声明上游 deps、负责文件路径 ownedPaths 及独立验收方式。",
              items: {
                type: "object",
                required: ["id", "title", "description", "pathId"],
                properties: {
                  id: { type: "string", minLength: 1, description: "唯一任务 ID（如 t1, t2）。" },
                  title: { type: "string", minLength: 1, description: "简短任务标题。" },
                  description: { type: "string", minLength: 1, description: "具体可执行要求与实现细节。" },
                  pathId: { type: "string", minLength: 1, description: "归属路径 ID（必须存在于 paths 中）。" },
                  deps: {
                    type: "array",
                    items: { type: "string" },
                    description: "前置依赖任务 ID 列表（可为空数组）。",
                  },
                  ownedPaths: {
                    type: "array",
                    items: { type: "string" },
                    description: "该任务预期修改的文件或目录相对路径。",
                  },
                  acceptanceCommand: {
                    type: "string",
                    description: "可选：完成后自动运行的客观验证命令（如 `npm run typecheck` 或 `npm test`）。",
                  },
                  acceptanceCriteria: {
                    type: "string",
                    description: "可选：供独立只读审查员校验的验收标准说明。",
                  },
                },
              },
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: Record<string, unknown>;
        }> {
          const params = (rawParams ?? {}) as {
            title?: unknown;
            summary?: unknown;
            markdown?: unknown;
            fileName?: unknown;
            paths?: RawExpertPlanInput["paths"];
            tasks?: RawExpertPlanInput["tasks"];
          };
          const title = typeof params.title === "string" ? params.title.trim() : "";
          const summary = typeof params.summary === "string" ? params.summary.trim() : "";
          const markdown = typeof params.markdown === "string" ? params.markdown.trim() : "";
          const fileName = typeof params.fileName === "string" ? params.fileName.trim() : undefined;

          if (!title || !markdown || !Array.isArray(params.tasks) || params.tasks.length === 0) {
            return {
              content: [{ type: "text" as const, text: "参数错误：请提供 title、markdown 以及非空的 tasks 与 paths 列表。" }],
              details: { ok: false },
            };
          }

          const created = orchestrator.createPendingPlan({
            sessionId: getSessionId(),
            title,
            summary: summary || title,
            markdown,
            fileName,
            executionMode: getExecutionMode(),
            dag: {
              paths: Array.isArray(params.paths) ? params.paths : undefined,
              tasks: params.tasks,
            },
          });

          if (!created.ok) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `DAG 静态校验未通过，请修正以下问题后重新调用 present_expert_plan：\n${created.errors.map((e) => `- ${e}`).join("\n")}`,
                },
              ],
              details: { ok: false, errors: created.errors },
            };
          }

          const { run, warnings } = created;
          const pathSummary = run.paths
            .map((p) => {
              const count = run.tasks.filter((t) => t.pathId === p.id).length;
              return `- 路径「${p.name}」（${p.tier === "expert" ? "专家模型" : "轻量模型"} · ${p.resolvedModelLabel || p.tier}，${count} 个步骤）`;
            })
            .join("\n");

          const text = [
            "已通过 HPD 确定性 DAG 校验并在对话区展示「复杂任务计划」确认卡片：",
            `- 计划标题：${run.title}`,
            `- 任务总数：${run.tasks.length} 个步骤，共 ${run.paths.length} 条路径`,
            `- 执行模式：${
              run.isolationMode === "git_worktree"
                ? "Git Worktree 并行隔离"
                : run.isolationMode === "shared_parallel"
                  ? `路径分区并行（${run.fallbackReason || "按 ownedPaths 防冲突并发"}）`
                  : "单路串行执行"
            }`,
            pathSummary,
            warnings.length > 0 ? `\n注意：\n${warnings.map((w) => `- ${w}`).join("\n")}` : "",
            "",
            "请简明总结方案要点并立刻停止，等待用户在卡片中确认并启动执行（用户确认前切勿修改工作区文件）。",
          ]
            .filter(Boolean)
            .join("\n");

          return {
            content: [{ type: "text" as const, text }],
            details: {
              ok: true,
              runId: run.runId,
              title: run.title,
              taskCount: run.tasks.length,
              pathCount: run.paths.length,
              isolationMode: run.isolationMode,
            },
          };
        },
      });
    },
  };
}
