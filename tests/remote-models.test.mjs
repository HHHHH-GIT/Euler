import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { importTs, REPO_ROOT } from "./helpers.mjs";

const { fetchRemoteModels } = await importTs(join(REPO_ROOT, "src", "main", "remote-models.ts"));

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("fetchRemoteModels fetches OpenAI-compatible models with /v1 fallback and reasoning inference", async () => {
  const srv = await startMockServer((req, res) => {
    if (req.url === "/v1/models" && req.headers.authorization === "Bearer sk-test-123") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "gpt-5.2", owned_by: "openai" },
            { id: "gpt-4o-mini", owned_by: "openai" },
            { id: "gpt-5.2", owned_by: "openai" }, // duplicate should be deduped
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });

  try {
    // Base URL without `/v1` should fall back to `/v1/models`
    const result = await fetchRemoteModels({
      baseUrl: srv.url,
      apiKey: "sk-test-123",
      api: "openai-completions",
    });
    assert.equal(result.ok, true);
    assert.equal(result.models.length, 2);
    const gpt5 = result.models.find((m) => m.id === "gpt-5.2");
    const mini = result.models.find((m) => m.id === "gpt-4o-mini");
    assert.equal(gpt5?.reasoning, true);
    assert.equal(mini?.reasoning, false);
  } finally {
    await srv.close();
  }
});

test("fetchRemoteModels fetches Anthropic and Google Gemini protocol model lists", async () => {
  const srv = await startMockServer((req, res) => {
    if (req.url === "/v1/models" && req.headers["x-api-key"] === "ant-key") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }] }));
      return;
    }
    if (req.url === "/v1beta/models" && req.headers["x-goog-api-key"] === "gem-key") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/text-embedding-004",
              supportedGenerationMethods: ["embedContent"],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
  });

  try {
    const ant = await fetchRemoteModels({
      baseUrl: srv.url,
      apiKey: "ant-key",
      api: "anthropic-messages",
    });
    assert.equal(ant.ok, true);
    assert.equal(ant.models[0]?.id, "claude-sonnet-4-5");
    assert.equal(ant.models[0]?.reasoning, true);

    const gem = await fetchRemoteModels({
      baseUrl: srv.url,
      apiKey: "gem-key",
      api: "google-generative-ai",
    });
    assert.equal(gem.ok, true);
    assert.equal(gem.models.length, 1, "Embedding-only models should be excluded");
    assert.equal(gem.models[0]?.id, "gemini-2.5-pro");
    assert.equal(gem.models[0]?.contextWindow, 1048576);

    const bad = await fetchRemoteModels({
      baseUrl: srv.url,
      apiKey: "wrong",
      api: "openai-completions",
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.error?.includes("401"));
  } finally {
    await srv.close();
  }
});
