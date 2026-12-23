import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// The opt-in headless harness has no Electron permission dialog. Bind a command
// response to the proposal inspected by the operator, not to a shell prefix.
export function reviewProposal(bytes, pinnedHash) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (pinnedHash && digest !== pinnedHash.toLowerCase()) throw Error("Proposal has changed");
  return JSON.parse(bytes.toString("utf8"));
}

export function planMatches(proposal, run, cwd) {
  if (!proposal || !run || !run.runId || !run.sessionId || run.workspace !== cwd) return false;
  const contract = (p) => ({
    run: p.runId, session: p.sessionId, workspace: p.workspace, exclusions: p.exclusions,
    preconditions: p.preconditions, finalItems: p.finalItems, finalCommand: p.finalCommand,
    tasks: p.tasks.map(({ id, pathId, description, deps, ownedPaths, acceptanceCommand, acceptanceItems, acceptanceCriteria }) =>
      ({ id, pathId, description, deps, ownedPaths, acceptanceCommand, acceptanceItems, acceptanceCriteria })),
  });
  return isDeepStrictEqual(contract(proposal), contract(run));
}

export function commandDecision(proposal, run, cwd, request) {
  if (!run?.approval || run.status !== "running" || request.toolName !== "验收命令" ||
      typeof request.detail !== "string" || !request.detail.trim() || !planMatches(proposal, run, cwd)) return "deny";
  const commands = [proposal.finalCommand, ...proposal.tasks.map((t) => t.acceptanceCommand)];
  return commands.includes(request.detail) ? "allow-once" : "deny";
}

export function resolveAnswers(request, responses) {
  return request.questions.map((q) => {
    const value = responses[q.id];
    const selected = Array.isArray(value) ? value : [value];
    if (selected.length && (q.multiSelect || selected.length === 1) &&
        selected.every((s) => q.options.some((o) => o.label === s))) {
      return { id: q.id, question: q.question, selected };
    }
    if (!q.allowCustom || typeof value !== "string" || !value.trim()) throw Error("Invalid response for " + q.id);
    return { id: q.id, question: q.question, selected: [], customText: value };
  });
}
