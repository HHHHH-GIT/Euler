import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { importTs, REPO_ROOT } from "./helpers.mjs";

const {
  sanitizeUnicodeText,
  safeSlice,
  serializeMessageForSafeCompaction,
  rebalanceKeptTail,
  runChunkedRollingCompaction,
} = await importTs(join(REPO_ROOT, "src", "main", "safe-compaction.ts"));

function hasLoneSurrogateOrControl(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

test("sanitizeUnicodeText & safeSlice remove lone surrogates/control bytes while keeping valid emoji & CJK", () => {
  const broken = `你好世界🚀\uD83D中间\uDE80测试\u0000\x07\x1B\n第二行\t缩进`;
  const cleaned = sanitizeUnicodeText(broken);
  assert.equal(hasLoneSurrogateOrControl(cleaned), false);
  assert.ok(cleaned.includes("你好世界🚀"));
  assert.ok(cleaned.includes("中间测试"));
  assert.ok(cleaned.includes("\n第二行\t缩进"));

  // Slicing right into the middle of a surrogate pair must not emit a dangling high surrogate
  const withEmoji = "abc🚀def";
  const sliced = safeSlice(withEmoji, 4); // index 3 is high surrogate of 🚀
  assert.equal(sliced, "abc");
  assert.equal(hasLoneSurrogateOrControl(sliced), false);
});

test("serializeMessageForSafeCompaction bounds oversized tool args, base64 payloads, and broken surrogates", () => {
  const hugeContent = "A".repeat(120_000) + "\uD83D";
  const serialized = serializeMessageForSafeCompaction({
    role: "assistant",
    content: [
      { type: "text", text: "准备写入文件 data:image/png;base64," + "B".repeat(500) },
      { type: "toolCall", id: "c1", name: "write", arguments: { path: "big.txt", content: hugeContent } },
    ],
  });
  assert.ok(serialized);
  assert.ok(serialized.length < 4_000, `expected compact serialization, got ${serialized.length}`);
  assert.ok(serialized.includes("[base64 media omitted]"));
  assert.equal(hasLoneSurrogateOrControl(serialized), false);
});

test("runChunkedRollingCompaction handles a 2M-token imported session under a strict per-call limit and lone-surrogate check", async () => {
  const totalTurns = 220;
  const branchEntries = [];
  const messagesToSummarize = [];

  for (let i = 0; i < totalTurns; i++) {
    const userMsg = {
      role: "user",
      content: `第 ${i + 1} 轮需求：请重构模块 module_${i}.ts 并检查边界条件\uD83D` + "测试内容。".repeat(350),
      timestamp: 1_700_000_000_000 + i * 2000,
    };
    const asstMsg = {
      role: "assistant",
      content: [
        { type: "text", text: `已完成第 ${i + 1} 轮分析：` + "实现说明。".repeat(450) },
        {
          type: "toolCall",
          id: `call-${i}`,
          name: "edit",
          arguments: { path: `src/module_${i}.ts`, oldText: "x".repeat(5_000), newText: "y".repeat(5_000) },
        },
      ],
      timestamp: 1_700_000_000_500 + i * 2000,
    };
    const toolMsg = {
      role: "toolResult",
      toolCallId: `call-${i}`,
      toolName: "edit",
      content: [{ type: "text", text: `Edited src/module_${i}.ts\n` + "log line\n".repeat(400) }],
      isError: false,
      timestamp: 1_700_000_001_000 + i * 2000,
    };

    branchEntries.push(
      { type: "message", id: `u-${i}`, parentId: i === 0 ? null : `t-${i - 1}`, timestamp: new Date().toISOString(), message: userMsg },
      { type: "message", id: `a-${i}`, parentId: `u-${i}`, timestamp: new Date().toISOString(), message: asstMsg },
      { type: "message", id: `t-${i}`, parentId: `a-${i}`, timestamp: new Date().toISOString(), message: toolMsg },
    );
    if (i < totalTurns - 5) {
      messagesToSummarize.push(userMsg, asstMsg, toolMsg);
    }
  }

  const calls = [];
  const result = await runChunkedRollingCompaction({
    modelContextWindow: 128_000,
    modelMaxTokens: 16_384,
    branchEntries,
    preparation: {
      firstKeptEntryId: `u-${totalTurns - 5}`,
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 1_806_224,
      fileOps: {
        read: new Set(["README.md"]),
        written: new Set(),
        edited: new Set(["src/module_0.ts", "src/module_214.ts"]),
      },
    },
    invokeSummaryLlm: async ({ userPrompt, maxTokens, disableReasoning }) => {
      // Simulate strict relay validation matching BOTH user-reported fatal errors
      assert.equal(disableReasoning, true);
      assert.ok(maxTokens >= 2048, `maxTokens should be generous, got ${maxTokens}`);
      assert.equal(hasLoneSurrogateOrControl(userPrompt), false, "Invalid input received: lone surrogate or control char leaked");
      assert.ok(userPrompt.length < 130_000, `400 context overflow: prompt len ${userPrompt.length}`);

      calls.push({ len: userPrompt.length, hadPrev: userPrompt.includes("<previous-summary>") });
      return {
        text: `## Goal\nRefactor modules (segment ${calls.length})\n\n## Progress\n### Done\n- [x] Processed segment ${calls.length}`,
        stopReason: "stop",
        usage: {
          input: Math.ceil(userPrompt.length / 3),
          output: 120,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: Math.ceil(userPrompt.length / 3) + 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
    },
  });

  assert.ok(calls.length >= 4, `expected multi-chunk rolling compaction, got ${calls.length} call(s)`);
  assert.equal(calls[0].hadPrev, false);
  assert.equal(calls[1].hadPrev, true);
  assert.equal(result.details.chunkedCompaction, true);
  assert.equal(result.details.chunkCount, calls.length);
  assert.ok(result.summary.includes("<read-files>\nREADME.md\n</read-files>"));
  assert.ok(result.summary.includes("src/module_214.ts"));
});

test("runChunkedRollingCompaction adaptively splits a chunk in half when a relay returns 400 / Invalid input", async () => {
  const messagesToSummarize = Array.from({ length: 12 }, (_, idx) => ({
    role: "user",
    content: `段落 ${idx + 1}: ` + "详细日志内容".repeat(700),
    timestamp: Date.now() + idx,
  }));

  const branchEntries = [
    ...messagesToSummarize.map((m, idx) => ({
      type: "message",
      id: `m-${idx}`,
      parentId: idx === 0 ? null : `m-${idx - 1}`,
      timestamp: new Date().toISOString(),
      message: m,
    })),
    {
      type: "message",
      id: "kept-last",
      parentId: "m-11",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "最后一轮", timestamp: Date.now() + 99 },
    },
  ];

  let attempts = 0;
  const result = await runChunkedRollingCompaction({
    modelContextWindow: 128_000,
    modelMaxTokens: 8_192,
    maxChunkCharsOverride: 60_000,
    branchEntries,
    preparation: {
      firstKeptEntryId: "kept-last",
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 90_000,
    },
    invokeSummaryLlm: async ({ userPrompt }) => {
      attempts += 1;
      // Simulate quirky relay rejecting any prompt > 28,000 chars
      if (userPrompt.length > 28_000) {
        return {
          text: "",
          stopReason: "error",
          errorMessage: "400 Invalid input received.",
        };
      }
      return {
        text: `## Goal\nAdaptive split ok (#${attempts})`,
        stopReason: "stop",
      };
    },
  });

  assert.ok(attempts >= 3, `expected adaptive split retries, got ${attempts} attempts`);
  assert.ok(result.details.chunkCount >= 2);
  assert.ok(result.summary.includes("Adaptive split ok"));
});

test("rebalanceKeptTail advances firstKeptEntryId when kept tail exceeds context window budget", () => {
  const hugeTurnText = "长文本输出".repeat(30_000); // ~150K chars => ~60K tokens each
  const branchEntries = [
    { type: "message", id: "u-0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: hugeTurnText, timestamp: 1 } },
    { type: "message", id: "a-0", parentId: "u-0", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: hugeTurnText }], timestamp: 2 } },
    { type: "message", id: "u-1", parentId: "a-0", timestamp: new Date().toISOString(), message: { role: "user", content: "短提问", timestamp: 3 } },
    { type: "message", id: "a-1", parentId: "u-1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "短回答" }], timestamp: 4 } },
  ];

  const adjusted = rebalanceKeptTail(branchEntries, "u-0", 128_000);
  assert.equal(adjusted.rebalanced, true);
  assert.equal(adjusted.firstKeptEntryId, "u-1");
  assert.equal(adjusted.extraMessages.length, 2);
});
