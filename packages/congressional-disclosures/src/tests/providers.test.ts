import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MistralOcrClient } from "../providers/mistralOcr";
import { OpenAiCompatibleCompletionClient } from "../providers/openaiCompatible";
import { LocalCache } from "../runtime/cache";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

describe("provider HTTP retry behavior", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("MistralOcrClient retries 429 and 503 responses and caches the successful result", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-mistral-"));
    try {
      const cache = new LocalCache(temp);
      let calls = 0;
      globalThis.fetch = jest.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response("rate limit", { status: 429, headers: { "retry-after": "0" } });
        if (calls === 2) return new Response("upstream error", { status: 503 });
        return new Response(JSON.stringify({ pages: [{ markdown: "| A | B |" }] }), { status: 200 });
      }) as typeof fetch;

      const client = new MistralOcrClient({ apiKey: "test-key", cache, retries: 3, retryDelayMs: 1 });
      const first = await client.readImage(PNG_HEADER, "page-1");
      expect(first.markdown).toBe("| A | B |");
      expect(calls).toBe(3);

      const second = await client.readImage(PNG_HEADER, "page-1");
      expect(second.markdown).toBe("| A | B |");
      expect(calls).toBe(3);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("MistralOcrClient fails immediately on non-retryable 400 errors", async () => {
    const mockFetch = jest.fn(async () => new Response("bad request", { status: 400 }));
    globalThis.fetch = mockFetch as typeof fetch;
    const client = new MistralOcrClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
    await expect(client.readImage(PNG_HEADER, "page-1")).rejects.toThrow(/Mistral OCR 400/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("OpenAiCompatibleCompletionClient retries 429 and 502 responses and does not retry 401", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      if (calls === 2) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: "{}" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
    const result = await client.complete({ model: "test-model", body: { messages: [] } });
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    expect(calls).toBe(3);

    const authFailFetch = jest.fn(async () => new Response("unauthorized", { status: 401 }));
    globalThis.fetch = authFailFetch as typeof fetch;
    await expect(client.complete({ model: "test-model", body: { messages: [] } })).rejects.toThrow(/Completion API 401/);
    expect(authFailFetch).toHaveBeenCalledTimes(1);
  });

  test("MistralOcrClient retries when reading the response body fails mid-transfer", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => {
            throw new Error("socket hang up during body read");
          },
        } as unknown as Response;
      }
      return new Response(JSON.stringify({ pages: [{ markdown: "recovered" }] }), { status: 200 });
    }) as typeof fetch;

    const client = new MistralOcrClient({ apiKey: "test-key", retries: 2, retryDelayMs: 1 });
    const result = await client.readImage(PNG_HEADER, "page-body-retry");
    expect(result.markdown).toBe("recovered");
    expect(calls).toBe(2);
  });

  test("OpenAiCompatibleCompletionClient retries when reading the response body fails mid-transfer", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => {
            throw new Error("aborted mid-body");
          },
        } as unknown as Response;
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "{\"ok\":true}" } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 2, retryDelayMs: 1 });
    const result = await client.complete({ model: "test-model", body: { messages: [] } });
    expect(result.usage).toEqual({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
    expect(calls).toBe(2);
  });
});
