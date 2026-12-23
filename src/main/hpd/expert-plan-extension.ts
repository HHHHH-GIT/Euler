const testPolicySchema = {
  type:"object", required:["format"], properties:{
    format:{type:"string",enum:["node","tap","json"]}, minimum:{type:"integer",minimum:1},
    report:{type:"string",description:"JSON 报告相对工作区的路径"},
  },
};
const acceptanceSchema = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    required: ["id", "description", "required", "evidence", "stage", "evidenceSource"],
    properties: {
      id: { type: "string" },
      description: { type: "string" },
      required: { type: "boolean" },
      evidence: { type: "string" },
      stage: { type: "string", enum: ["node", "integration", "final"] },
      evidenceTaskId: { type: "string" },
      evidenceSource: { type: "string", enum: ["command", "review", "both"] },
    },
  },
};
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
    "   - 将公共工程骨架、依赖配置与共享接口契约（如 `package.json`、`tsconfig.json`、`shared/`）放进上游前置节点，将跨模块入口接线（如 `App.tsx` 路由注册）放进业务汇聚节点，完整交付验收放进 finalItems；",
    "   - 切勿省略并行任务的 `ownedPaths`（未声明写入范围的任务会被防冲突调度器保守错峰，降低并发度）。",
  ].join("\n");
}

function buildExpertModeInstructionBlock(config: ExpertModeConfig, cwd?: string): string {
  const lightHint = config.lightRoute ? `${config.lightRoute.provider}/${config.lightRoute.modelId}` : "默认轻量档";
  const expertHint = config.expertRoute
    ? `${config.expertRoute.provider}/${config.expertRoute.modelId}`
    : "当前会话专家模型";
  const parallelGuidance = describeParallelIsolation(config, cwd);
  return [
    "",
    EXPERT_MODE_MARKER,
    "当前会话已启用 **Euler Expert Mode（HPD 分层·并行·动态编排模式）**。",
    "在专家模式下，每次接到新任务时都遵循统一的只读调研规划流程，不区分单独的 Plan / 执行模式：",
    "1. **只读调研与思考**：你当前处于只读调研规划阶段，可以自由调用只读工具（`read`、`grep`、`find`、`ls`、`read_skill`、只读 Shell 命令、只读 `scout` 子代理、`web_search`、`web_fetch`），但**严禁直接修改/写入工作区文件或执行写入型命令**。",
    "2. **有歧义先提问（可选）**：技术选型与可逆业务细节自主决定并在计划列出。仅当有重大需求冲突、不可逆操作、额外付费或超出授权范围时，调用 `ask_user_question` 向用户澄清，再产出方案。",
    "3. **纯问答直接回答**：如果用户只是提问、概念解释、代码分析或查阅资料（不涉及修改文件/多步开发任务），请直接给出高质量解答，**不要强行调用 `present_expert_plan`**。",
    "4. **工程/开发任务提交结构化计划**：凡涉及编写/修改代码、重构、修复 Bug 或多步工程落地，必须调用 `present_expert_plan` 提交结构化执行方案：",
    "   - 合理拆分任务节点 `tasks[]`（含清晰的 `id`、`title`、`description`、`deps`、`ownedPaths`、`acceptanceCommand` / `acceptanceCriteria`）；",
    "   - 合理编组执行路径 `paths[]`（无依赖且可并发的分支分成不同路径；强因果连续步骤放入同一串行路径以复用上下文；必须安排汇聚责任，主干可在依赖到齐后继续。先确定任务、证据、依赖、范围及档位。只为可重叠工作、隔离、换档或上下文负担新开路径，必须隔离时设 separate=true）；",
    `   - **并发策略**：${parallelGuidance}`,
    `   - 为**每一条路径**指定合适的模型档位 \`tier\`：\`"light"\`（轻量快速：${lightHint}，适合独立局部改造、样板编写、测试补充）或 \`"expert"\`（专家模型：${expertHint}，适合核心架构、复杂排错、汇聚集成）；`,
    "   - `acceptanceCommand` 在工作区根目录执行（Windows 下自动优先使用 Git Bash / 支持 `&&` 链式命令），请确保命令在任务完成后可确定性返回退出码 `0`。",
    "   - 共享模块的验收项应逐一列明全部下游要用的接口、数据类型、角色与状态等约定。根清单应注册各步骤及最终命令。脚本节点只验收脚本自身，不提前要求尚未完成的联调结果。",
    "   - 若页面和浏览器测试分开开发，先约定关键控件的角色与可访问名称，汇聚时用实际页面核对脚本定位方式。不得将跨端交互提前列为页面或脚本节点的必要证据。",
    "   - 交付文档说明验证命令和产物路径，实际结果以最新生成的验证记录为准。避免在静态文档里写死产物尚未生成或提前宣称通过。",
    "   - 把必要项写成可单独核实的结果，写清失败边界和所需证据。分别列出脚本必须断言的行为和只读审查要核对的内容。保留用户明确的功能、测试和权限要求，将额外覆盖、实现偏好和文档润色列为可选项。",
    "   - 系统会做确定性 DAG 无环与归属校验；若返回校验错误，请立刻修正后重新调用 `present_expert_plan`。",
    `验收方式 ${config.verificationMode}。每个必要检查必须指定 stage 和 evidenceSource (command/review/both)。node 只验证本地可证事实。跨模块接线或真实浏览器交互用 integration 并指定汇聚节点 evidenceTaskId，或放进 finalItems (stage=final)。命令来源必须有本阶段命令。只有审查时使用 review。只执行命令时使用 command。每个节点至少一个本地必要检查。批准前置要求仅写 preconditions。`,
    "用户或验收要求真实运行测试时必须声明 testPolicy（终验 finalTestPolicy），format 为 node、tap 或 json。json 需填写本轮新生成报告 report（相对路径，tests/pass/fail/skipped/todo）。minimum 为最低实际执行数。构建、类型检查和仅审查不要附加测试要求。",
    "每个任务提供 acceptanceItems，逐项列出稳定 id、description、required、evidence，至少一项必要检查。提供全局 finalItems 和允许执行的 finalCommand。exclusions 记录用户禁止的操作；禁止测试时不要生成测试命令。汇聚节点只负责业务集成，总验收由系统执行。",
    "5. **等待用户确认**：`present_expert_plan` 成功后，简要总结路径分工与要点并立即停止，等待用户在卡片中确认后由 HPD 引擎并发执行、独立验收与动态恢复。",
    "</expert_mode_instructions>",
  ].join("\n");
}

export interface ExpertPlanExtensionOptions {
  isExpertModeEnabled: () => boolean;
  isDeliveryTurn: () => boolean;
  isReplyTurn?: () => boolean;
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
  const {
    isExpertModeEnabled,
    isDeliveryTurn,
    getConfig,
    getExecutionMode,
    getSessionId,
    getWorkspaceCwd,
    orchestrator,
  } = options;

  return {
    name: "euler-expert-mode",
    hidden: true,
    factory(pi) {
      pi.on("context", (event) => {
        if ((!isExpertModeEnabled() && !options.isReplyTurn?.()) || isDeliveryTurn()) return;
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

        const suffix = extractTextFromContent(target.content).includes("[Euler 待答问题]")
          ? "\n你只负责在原批准范围内回答当前技术问题。必须使用 reply_to_worker 并原样传入六个地址字段。不得授权额外操作或另起计划。"
          : buildExpertModeInstructionBlock(getConfig(), getWorkspaceCwd?.());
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

      const fields = ["sessionId", "runId", "taskId", "agentId", "attemptId", "questionId", "answer"];
      pi.registerTool({
        name: "reply_to_worker",
        label: "回复已批准任务的技术问题",
        description: "仅回复调度器发来的当前执行节点问题。不能授权、改变范围或唤醒历史代理。",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: fields,
          properties: Object.fromEntries(fields.map((k) => [k, { type: "string", minLength: 1 }])),
        } as never,
        async execute(_id, raw) {
          const args = raw as import("@shared/ipc").WorkerAddress & { answer: string };
          const result =
            args.sessionId === getSessionId()
              ? await orchestrator.replyToWorker(args, args.answer)
              : { ok: false, error: "会话已失效" };
          return {
            content: [
              {
                type: "text" as const,
                text: result.ok ? "已接收，调度器将在当前轮次结束后继续该节点。" : result.error!,
              },
            ],
            details: result,
          };
        },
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
            finalItems: acceptanceSchema,
            finalTestPolicy: testPolicySchema,
            finalCommand: { type: "string" },
            preconditions: { type: "array", items: { type: "string" } },
            exclusions: { type: "array", items: { type: "string" } },
            paths: {
              type: "array",
              minItems: 1,
              description:
                "执行路径列表。每条路径绑定一个模型档位（light 或 expert），路径内部严格串行，不同路径间无依赖时可并发执行。",
              items: {
                type: "object",
                required: ["id", "name", "tier"],
                properties: {
                  id: {
                    type: "string",
                    minLength: 1,
                    description: "唯一路径 ID（如 path-a, path-frontend, path-join）。",
                  },
                  name: {
                    type: "string",
                    minLength: 1,
                    description: "路径中文展示名（如「后端接口路径」「前端 UI 路径」「集成验收路径」）。",
                  },
                  tier: {
                    type: "string",
                    enum: ["light", "expert"],
                    description: "该路径绑定的模型档位：light（轻量）或 expert（专家）。",
                  },
                  separate: { type:"boolean" },
                  forkFromTaskId: { type: "string", description: "可选：从哪个前置任务检查点分叉出此路径。" },
                  isJoin: { type: "boolean", description: "可选：是否为汇总多条上游路径的集成路径。" },
                },
              },
            },
            tasks: {
              type: "array",
              minItems: 1,
              description:
                "任务 DAG 节点列表。每个任务恰好归属一条 pathId，可声明上游 deps、负责文件路径 ownedPaths 及独立验收方式。",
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
                  acceptanceItems: acceptanceSchema,
                  testPolicy: testPolicySchema,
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
          if (!isExpertModeEnabled() || isDeliveryTurn() || options.isReplyTurn?.())
            return { content: [{ type: "text", text: "当前回合不能创建计划" }], details: { ok: false } };
          const params = (rawParams ?? {}) as {
            title?: unknown;
            summary?: unknown;
            markdown?: unknown;
            fileName?: unknown;
            paths?: RawExpertPlanInput["paths"];
            finalItems?: RawExpertPlanInput["finalItems"];
            preconditions?: string[];
            exclusions?: string[];
            finalTestPolicy?: import("@shared/ipc").TestPolicy;
            finalCommand?: string;
            tasks?: RawExpertPlanInput["tasks"];
          };
          const title = typeof params.title === "string" ? params.title.trim() : "";
          const summary = typeof params.summary === "string" ? params.summary.trim() : "";
          const markdown = typeof params.markdown === "string" ? params.markdown.trim() : "";
          const fileName = typeof params.fileName === "string" ? params.fileName.trim() : undefined;

          if (!title || !markdown || !Array.isArray(params.tasks) || params.tasks.length === 0) {
            return {
              content: [
                { type: "text" as const, text: "参数错误：请提供 title、markdown 以及非空的 tasks 与 paths 列表。" },
              ],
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
              finalItems: params.finalItems,
              finalTestPolicy: params.finalTestPolicy,
              finalCommand: params.finalCommand,
              exclusions: params.exclusions,
              preconditions: params.preconditions,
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
          await orchestrator.preflight(run.runId);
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
