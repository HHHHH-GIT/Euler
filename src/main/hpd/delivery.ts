import type { ChatMessage, ExpertRunState } from "@shared/ipc";

export const deliveryHeader = (runId: string) => `[Euler 任务报告 ${runId}]`;

// The delivery turn only rewrites an already persisted report. A failed rewrite
// must not hide a successful run or initiate a new model request on replay.
export function projectLocalDelivery(
  messages: ChatMessage[],
  sessionId: string,
  runs: Pick<ExpertRunState, "schemaVersion" | "sessionId" | "runId" | "status" | "finalSummary" | "completedAt" | "messageId" | "autonomy">[],
) {
  const reports = runs.filter(
    (r) => r.schemaVersion === 3 && r.sessionId === sessionId && r.status === "completed" && r.finalSummary,
  );
  for (const r of reports) {
    if (!r.autonomy || !r.completedAt) continue;
    const id = "delivery-" + r.runId;
    if (messages.some(m => m.id === id)) continue;
    const origin = messages.findIndex(m => m.id === r.messageId || m.entryId === r.messageId);
    if (r.messageId && origin === -1) continue;
    const next = messages.findIndex((m,i) => i > origin && m.timestamp > r.completedAt!);
    messages.splice(next < 0 ? messages.length : next, 0, {
      id, role: "assistant", timestamp: r.completedAt, isFinalReport: true,
      blocks: [{ kind: "text", id: id + "-body", text: r.finalSummary! }],
    });
  }
  for (let i = 1; i < messages.length; i++) {
    const assistant = messages[i];
    const prompt = messages[i - 1];
    if (assistant.role !== "assistant" || assistant.stopReason !== "error" || prompt.role !== "user") continue;
    const matching = reports.filter((r) =>
      prompt.text?.startsWith(`${deliveryHeader(r.runId)}\n${r.finalSummary}\n\n`) ||
      prompt.text?.startsWith(`[Euler Expert Mode 编排汇总]\n${r.finalSummary}\n\n按上述记录逐项披露`),
    );
    if (matching.length !== 1) continue;
    const run = matching[0];
    messages[i - 1] = { ...prompt, role: "system", text: "任务交付" };
    messages[i] = {
      ...assistant,
      isFinalReport: true,
      errorMessage: undefined,
      blocks: [
        ...(assistant.blocks ?? []).filter((b) => b.kind !== "text"),
        {
          kind: "text",
          id: `${assistant.id}-delivery-${run.runId}`,
          text: `模型未能生成总结，以下为已保存的交付报告。\n\n${run.finalSummary}`,
        },
      ],
    };
  }
}
