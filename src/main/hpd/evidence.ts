import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import type { ExpertRunState } from "@shared/ipc";
import type { VerificationResult } from "./verifier";

// Bounded, task-local snapshots include new files and uncommitted edits.
export function snapshotFiles(cwd: string, paths: string[]) {
  const files = new Map<string, string>();
  const root = realpathSync(cwd);
  let remaining = 512;
  function visit(path: string) {
    if (--remaining < 0) return;
    try {
      const name = relative(root, realpathSync(path));
      if (/(^|[\\/])(?:\.env(?:\.|$)|\.npmrc|auth\.json|\.ssh|credentials)|\.(?:key|pfx|pem)$/i.test(name)) return;
      if (name.startsWith("..") || isAbsolute(name)) return;
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        for (const child of readdirSync(path)) {
          if (remaining < 0) break;
          if (!["node_modules", ".git", "dist", "out"].includes(child)) visit(resolve(path, child));
        }
      } else if (stat.isFile()) {
        const content = stat.size > 128000 ? null : readFileSync(path);
        files.set(
          name,
          content && !content.includes(0) ? content.toString() : `${stat.size} bytes @${stat.mtimeMs}`,
        );
      }
    } catch {
      /* absent paths may be created during the task */
    }
  }
  for (const path of paths) visit(resolve(root, path));
  return files;
}

export function changeEvidence(before: Map<string, string>, after: Map<string, string>) {
  let result = "";
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(key) === after.get(key)) continue;
    const a = (before.get(key) ?? "").split("\n"),
      b = (after.get(key) ?? "").split("\n");
    let first = 0;
    while (first < a.length && a[first] === b[first]) first++;
    result += `\n${key}:${first + 1}\n- ${a
      .slice(first, first + 30)
      .join("\n")
      .slice(0, 1500)}\n+ ${b
      .slice(first, first + 40)
      .join("\n")
      .slice(0, 2500)}`;
    if (result.length > 20000) return result + "\n[仅显示部分变更]";
  }
  return result;
}

export function recordIssues(run: ExpertRunState, taskId: string, verdict: VerificationResult) {
  const list = (run.issues ??= []);
  for (const issue of list) {
    if ((taskId === "@final" || issue.taskId === taskId) && verdict.resolved?.includes(issue.id)) {
      issue.resolved = true;
      issue.resolution = verdict.summary;
    }
  }
  for (const issue of verdict.issues ?? []) {
    const prior = list.find(
      (i) =>
        (i.taskId === taskId || taskId === "@final") &&
        (i.id === issue.id ||
          (i.taskId === taskId &&
            i.checkId === issue.checkId &&
            i.location === issue.location &&
            (i.location || i.description === issue.description))),
    );
    if (prior) {
      // A later review may move a finding or refine its wording. Only an explicit
      // resolution can clear an outstanding blocker, not a less severe label.
      const severity = !prior.resolved && prior.severity === "blocker" ? "blocker" : issue.severity;
      Object.assign(prior, issue, { taskId: prior.taskId, id: prior.id, severity, resolved: false, resolution: undefined });
    } else list.push({ ...issue, taskId, id: `${taskId}/${list.length + 1}`, resolved: false });
  }
}
