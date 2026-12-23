import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { commandDecision, planMatches, resolveAnswers, reviewProposal } from "./expert-live-policy.mjs";
import { importTs, REPO_ROOT } from "./helpers.mjs";
import { join } from "node:path";

const cwd = "scratch";
const command = 'node -e "const fs=require(\'node:fs\'); if (!fs.statSync(\'README.md\').size) process.exit(1)"';
const proposed = {
  runId: "r", sessionId: "s", workspace: cwd, status: "pending_approval", executionMode: "full",
  tasks: [{ id: "docs", acceptanceCommand: command, ownedPaths: ["README.md"] }],
  finalCommand: "npm run verify", exclusions: ["customer data"],
};
const running = { ...proposed, executionMode: "regular", status: "running", approval: { at: 1 } };
const req = { detail: command, toolName: "验收命令" };

test("restored regular session answers the reviewed inline check through the real permission queue", async () => {
  const { PermissionApprovals } = await importTs(join(REPO_ROOT, "src/main/permissions.ts"));
  const bytes = Buffer.from(JSON.stringify(proposed));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const pinned = reviewProposal(bytes, hash);
  assert.throws(() => reviewProposal(Buffer.concat([bytes, Buffer.from(" ")]), hash), /changed/);
  const answers = [];
  const approvals = new PermissionApprovals((event) => {
    if (event.type !== "approval_requested") return;
    const decision = commandDecision(pinned, running, cwd, event.request);
    answers.push(decision);
    approvals.resolve(event.request.requestId, decision);
  });
  for (const detail of [command, command, proposed.finalCommand, command + " && echo other"]) {
    await approvals.request("expert:" + detail, { ...req, detail }, AbortSignal.timeout(1000));
  }
  assert.deepEqual(answers, ["allow-once", "allow-once", "allow-once", "deny"]);
  assert.deepEqual(approvals.requests(), []);
});

test("permission replies never cover another run, altered contract, workspace or generic shell request", () => {
  for (const patch of [
    { sessionId: "other" }, { runId: "other" }, { workspace: "elsewhere" },
    { exclusions: [] }, { tasks: [] }, { finalCommand: "npm run different" },
  ]) {
    const changed = { ...running, ...patch };
    assert.equal(planMatches(proposed, changed, cwd), false);
    assert.equal(commandDecision(proposed, changed, cwd, req), "deny");
  }
  assert.equal(commandDecision(null, running, cwd, req), "deny");
  assert.equal(commandDecision(proposed, proposed, cwd, req), "deny");
  assert.equal(commandDecision(proposed, { ...running, status: "completed" }, cwd, req), "deny");
  assert.equal(commandDecision(proposed, running, cwd, { ...req, toolName: "bash" }), "deny");
});

test("operator answers cover every pending question and respect custom and multiple choice settings", () => {
  const request = { questions: [
    { id: "a", question: "one", options: [{ label: "demo" }] },
    { id: "b", question: "two", options: [], allowCustom: true },
    { id: "c", question: "many", options: [{ label: "x" }, { label: "y" }], multiSelect: true },
  ] };
  const input = { a: "demo", b: "test only", c: ["x", "y"] };
  const answers = resolveAnswers(request, input);
  assert.equal(answers[1].customText, "test only");
  assert.deepEqual(answers[2].selected, ["x", "y"]);
  assert.throws(() => resolveAnswers(request, { ...input, a: "other" }));
  assert.throws(() => resolveAnswers(request, { a: "demo" }));
});
