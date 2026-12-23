import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HostPushEvent, PermissionApprovalRequest, PermissionDecision, PermissionMode, SubagentRoleInfo } from "@shared/ipc";
import { evaluateReadOnlyShellCommand, type ShellPolicyDecision } from "@subagent-shell-policy";
import type { InlineExtension } from "./pi-loader";

const planReason =
  "当前处于 Plan（只读规划）模式，允许只读查看、联网搜索（web_search / web_fetch）和向用户提问（ask_user_question），禁止直接修改工作区文件或执行写入命令；请通过 present_plan 输出 Markdown 计划文档等待用户确认。";
const readTools = new Set([
  "read",
  "read_skill",
  "grep",
  "find",
  "ls",
  "list_agents",
  "inspect_agent",
  "wait_agent",
  "tool_search",
  "search_session_history",
  "read_session_history",
  "read_session_image",
  "ask_user_question",
  "present_plan",
  "web_search",
  "web_fetch",
  "memory_list",
  "memory_search",
  "memory_read",
  "memory_note",
]);
const controlTools = new Set(["spawn_agent", "send_agent", "stop_agent"]);
const shellTools = new Set(["bash", "powershell"]);

export { evaluateReadOnlyShellCommand, type ShellPolicyDecision };

export function evaluateReadOnlyShell(command: string, shell: string): string | undefined {
  const res = evaluateReadOnlyShellCommand(command, shell);
  return res.allowed ? (res.command ?? command) : undefined;
}

function simpleShellHeadWords(command: string): string[] {
  const match = command.trim().match(/^(?:"[^"]*"|'[^']*'|[^\s'"]+)(?:\s+(?:"[^"]*"|'[^']*'|[^\s'"]+))?/);
  if (!match) return [];
  return (match[0].match(/"[^"]*"|'[^']*'|[^\s'"]+/g) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
}

export function isPathWithin(root: string, target: string): boolean {
  const difference = relative(root, target);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

export function physicalPath(target: string): string {
  let ancestor = resolve(target);
  const missing: string[] = [];
  for (;;) {
    if (lstatSync(ancestor, { throwIfNoEntry: false })) {
      return join(realpathSync.native(ancestor), ...missing.reverse());
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error(`Could not resolve ${target}.`);
    missing.push(relative(parent, ancestor));
    ancestor = parent;
  }
}

function isSensitivePath(target: string): boolean {
  return /(?:^|[\\/])(?:\.git|\.env[^\\/]*)(?:[\\/]|$)/i.test(target) ||
    /^c:[\\/](?:windows|program files(?: \(x86\))?)(?:[\\/]|$)/i.test(target);
}

export function evaluateMutationPath(inputPath: string, cwd: string): string | undefined {
  let value = inputPath.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (value === "~" || /^~[\\/]/.test(value)) value = join(homedir(), value.slice(2));
  if (process.platform === "win32") {
    value = value.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, "$1:/");
    if (/^[\\/]{2}[?.][\\/]|^[a-z]:(?![\\/])/i.test(value) || value.replace(/^[a-z]:/i, "").includes(":")) return;
    if (value.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) return;
  }
  if (!value || value.includes("\0")) return;
  try {
    const root = physicalPath(cwd);
    const target = resolve(cwd, value);
    if (!isPathWithin(cwd, target) || isSensitivePath(target)) return;
    const physical = physicalPath(target);
    if (!relative(root, physical) || !isPathWithin(root, physical) || isSensitivePath(physical)) return;
    if ((statSync(physical, { throwIfNoEntry: false })?.nlink ?? 1) > 1) return;
    return target;
  } catch {
    return undefined;
  }
}

type ApprovalOutcome = PermissionDecision | "aborted";

export class PermissionApprovals {
  private readonly grants = new Set<string>();
  private readonly pending = new Map<string, { request: PermissionApprovalRequest; finish: (outcome: ApprovalOutcome) => void }>();

  constructor(private readonly push: (event: HostPushEvent) => void) {}

  requests(): PermissionApprovalRequest[] {
    return Array.from(this.pending.values(), ({ request }) => request);
  }

  resolve(requestId: string, decision: PermissionDecision): void {
    if (decision === "allow-once" || decision === "allow-session" || decision === "deny") {
      this.pending.get(requestId)?.finish(decision);
    }
  }

  cancelPending(): void {
    for (const approval of this.pending.values()) approval.finish("aborted");
  }

  reset(): void {
    this.cancelPending();
    this.grants.clear();
  }

  async request(key: string, details: Omit<PermissionApprovalRequest, "requestId" | "createdAt">, signal?: AbortSignal, onDecision?: () => void): Promise<ApprovalOutcome> {
    if (signal?.aborted) return "aborted";
    if (this.grants.has(key)) return "allow-session";
    const request = { ...details, requestId: randomUUID(), createdAt: Date.now() };
    return new Promise((resolveRequest) => {
      const abort = () => finish("aborted");
      const finish = (outcome: ApprovalOutcome) => {
        if (!this.pending.delete(request.requestId)) return;
        signal?.removeEventListener("abort", abort);
        if (outcome === "allow-session") this.grants.add(key);
        resolveRequest(outcome);
        if (outcome !== "aborted") onDecision?.();
        this.push({ type: "approval_resolved", requestId: request.requestId });
      };
      this.pending.set(request.requestId, { request, finish });
      signal?.addEventListener("abort", abort, { once: true });
      this.push({ type: "approval_requested", request });
    });
  }
}

function approvalCommandKey(command: string): string {
  const words = simpleShellHeadWords(command);
  if (words.length >= 2 && /^(?:git|npm|pnpm|pip|winget)$/i.test(words[0]) && /^[a-z][a-z-]*$/i.test(words[1] ?? "")) {
    return words.slice(0, 2).join(" ").toLowerCase();
  }
  return command.trim();
}

interface PermissionOptions {
  canReplyToWorker?: () => boolean;
  getMode: () => PermissionMode;
  approvals: PermissionApprovals;
  getRoles: (cwd: string) => Promise<SubagentRoleInfo[]>;
}

export function createDesktopPermissionsExtension({ getMode, approvals, getRoles, canReplyToWorker }: PermissionOptions): InlineExtension {
  return {
    name: "desktop-permissions",
    hidden: true,
    factory(pi) {
      pi.on("tool_call", async (event, ctx) => {
        const mode = getMode();
        if (event.toolName === "reply_to_worker") {
          if (canReplyToWorker?.()) return;
          return {block:true, reason:"仅可回复当前专家计划的待答问题"};
        }
        if (mode === "full") return;
        const { toolName } = event;
        const input = event.input as Record<string, unknown>;
        const tool = pi.getAllTools().find((item) => item.name === toolName);
        const shell = shellTools.has(toolName);
        const mutation = toolName === "edit" || toolName === "write";
        const command = typeof input.command === "string" ? input.command : "";
        const target = typeof input.path === "string" ? input.path : "";

        if (readTools.has(toolName)) return;
        if (!shell && !mutation && !controlTools.has(toolName) && tool?.annotations?.readOnlyHint === true) return;
        let shellCheck: ShellPolicyDecision | undefined;
        if (shell) {
          shellCheck = evaluateReadOnlyShellCommand(command, toolName);
          if (shellCheck.allowed) {
            if (shellCheck.command) input.command = shellCheck.command;
            return;
          }
        }
        if (mode === "plan") {
          if (toolName === "spawn_agent") {
            const tasks: unknown[] = Array.isArray(input.tasks) ? input.tasks : [input];
            let roles: SubagentRoleInfo[] | undefined;
            for (const task of tasks) {
              if (!task || typeof task !== "object") return { block: true, reason: planReason };
              const { sandbox, role, worktree } = task as Record<string, unknown>;
              if (worktree || sandbox === "workspace-write") return { block: true, reason: planReason };
              if (sandbox === "read-only") continue;
              roles ??= await getRoles(ctx.cwd);
              if (!roles.some((item) => item.name === role && item.sandbox === "read-only")) return { block: true, reason: planReason };
            }
            if (ctx.signal?.aborted) return { block: true, reason: "Turn aborted." };
            return;
          }
          return { block: true, reason: shell && shellCheck?.reason ? `${shellCheck.reason} ${planReason}` : planReason };
        }
        if (controlTools.has(toolName) || (mutation && evaluateMutationPath(target, ctx.cwd))) return;

        const detail = shell ? command : mutation ? target : JSON.stringify(input, null, 2);
        const scope = shell ? approvalCommandKey(command) : mutation && target ? resolve(ctx.cwd, target) : toolName;
        const decision = await approvals.request(`${toolName}:${scope}`, {
          toolName,
          summary: (detail.replace(/\s+/g, " ").trim() || toolName).slice(0, 160),
          detail,
          reason: shell ? (shellCheck?.reason ?? "该命令可能会修改文件或系统状态，需要手动确认后执行。")
            : mutation ? "目标路径位于工作区之外或属于受保护路径。"
              : "该工具可能会修改本地或远程状态。",
          riskLevel: shell || mutation || tool?.annotations?.destructiveHint ? "high" : "medium",
        }, ctx.signal);
        if (decision === "aborted") return { block: true, reason: "本轮对话已中止。" };
        if (decision === "deny") return { block: true, reason: "用户拒绝了该操作。" };
      });
    },
  };
}
