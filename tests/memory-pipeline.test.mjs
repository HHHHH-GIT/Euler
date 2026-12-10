import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const {
  parseStageOneJson,
  normalizePhase2Summary,
  MemoryPipeline,
} = await importTs(join(REPO_ROOT, "src", "main", "memory-pipeline.ts"));
const { MemoryStore } = await importTs(join(REPO_ROOT, "src", "main", "memory-store.ts"));

test("parseStageOneJson repairs unescaped Windows paths, raw newlines, trailing commas, and camelCase keys", () => {
  const brokenWindowsJson = `\`\`\`json
{
  "rollout_summary": "## 任务记录
- 修改了 G:\\造梦西游\\src\\app_state.gd 和 F:\\PiDesktop\\data\\pi
- 验证通过",
  "rollout_slug": "zaomeng-fix",
}
\`\`\``;
  const parsed = parseStageOneJson(brokenWindowsJson);
  assert.ok(parsed.rolloutSummary.includes("G:\\造梦西游\\src\\app_state.gd"));
  assert.ok(parsed.rolloutSummary.includes("F:\\PiDesktop\\data\\pi"));
  assert.equal(parsed.rolloutSlug, "zaomeng-fix");

  const camel = parseStageOneJson('{"rolloutSummary":"测试摘要","rolloutSlug":"camel-case"}');
  assert.equal(camel.rolloutSummary, "测试摘要");
  assert.equal(camel.rolloutSlug, "camel-case");
});

test("parseStageOneJson recovers truncated JSON and plain structured Markdown fallback", () => {
  const truncated = '{"rollout_summary": "## 核心进展\\n- 已完成 F:\\PiDesktop 打包与测试';
  const recovered = parseStageOneJson(truncated);
  assert.ok(recovered.rolloutSummary.includes("核心进展"));
  assert.ok(recovered.rolloutSlug.length > 0);

  const rawMarkdown = "## 造梦西游反编译排查\n- 修复 SpiderMonkey 解码脚本 tools/decode_jsc.py\n- 全部 812 条校验通过";
  const mdParsed = parseStageOneJson(rawMarkdown);
  assert.ok(mdParsed.rolloutSummary.includes("decode_jsc.py"));
  assert.ok(mdParsed.rolloutSlug.length > 0);
});

test("normalizePhase2Summary unwraps prose + fences and prepends v1 when omitted", () => {
  const withPreamble = [
    "Here is the updated memory_summary.md:",
    "",
    "```markdown",
    "## User Profile",
    "- 使用简体中文交流，主力开发目录为 F:\\Projects\\pi-desktop。",
    "",
    "## What's in Memory",
    "### F:\\Projects\\pi-desktop",
    "```",
  ].join("\n");

  const normalized = normalizePhase2Summary(withPreamble);
  assert.ok(normalized.startsWith("v1\n\n## User Profile"));
  assert.ok(!normalized.includes("Here is the updated"));
  assert.ok(!normalized.includes("```"));
});

test("MemoryPipeline retries Phase 1 & Phase 2 with disableReasoning when attempt 1 returns invalid/empty output, and clearLastError persists", async () => {
  const tmp = makeTempDir("memory-pipeline");
  try {
    const memoryRoot = join(tmp.dir, "memories");
    const sessionFile = join(tmp.dir, "session-1.jsonl");
    const ts = Date.now() - 10 * 3600 * 1000;
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "sess-mem-1", timestamp: new Date(ts).toISOString(), cwd: tmp.dir }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: new Date(ts + 100).toISOString(), message: { role: "user", content: "帮我优化 G:\\造梦西游 的启动逻辑", timestamp: ts + 100 } }),
        JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: new Date(ts + 200).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "已完成 G:\\造梦西游 启动脚本优化。" }], timestamp: ts + 200 } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new MemoryStore(memoryRoot);
    await store.ensureLayout();
    const pipeline = new MemoryPipeline(store);

    let p1Calls = 0;
    let p2Calls = 0;
    const result = await pipeline.run({
      manual: true,
      listCandidates: async () => [
        { id: "sess-mem-1", filePath: sessionFile, cwd: tmp.dir, modifiedAt: ts + 200, messageCount: 2 },
      ],
      invokeLlm: async ({ systemPrompt, disableReasoning }) => {
        if (systemPrompt.includes("Phase 1")) {
          p1Calls += 1;
          if (p1Calls === 1) {
            // Simulate broken unparseable noise on attempt 1
            return "oops";
          }
          assert.equal(disableReasoning, true);
          return '{"rollout_summary":"## 造梦西游优化\\n- 修改 G:\\造梦西游 启动流程","rollout_slug":"zaomeng-boot"}';
        }
        p2Calls += 1;
        if (p2Calls === 1) {
          // Simulate reasoning model returning empty text due to thinking token starvation
          return "";
        }
        assert.equal(disableReasoning, true);
        return "## User Profile\n- 正在维护 G:\\造梦西游。\n\n## What's in Memory\n- rollout_summaries/test.md — 优化启动流程; thread_id=sess-mem-1";
      },
    });

    assert.equal(result.ok, true);
    assert.equal(p1Calls, 2);
    assert.equal(p2Calls, 2);
    assert.equal(result.status.phase1Succeeded, 1);
    assert.equal(result.status.phase2Status, "consolidated");
    assert.equal(result.status.lastError, undefined);

    const summary = await store.readSummaryMarkdown();
    assert.ok(summary.startsWith("v1\n\n## User Profile"));

    // Verify persistent error dismissal
    await store.updateLastRunStats({ lastError: "模拟历史异常提示" });
    assert.equal(store.getLastRunStats().lastError, "模拟历史异常提示");
    await store.clearLastError();
    assert.equal(store.getLastRunStats().lastError, undefined);

    // Reload from disk to prove dismissal persisted across restart
    const reloaded = new MemoryStore(memoryRoot);
    assert.equal(reloaded.getLastRunStats().lastError, undefined);
  } finally {
    tmp.cleanup();
  }
});
