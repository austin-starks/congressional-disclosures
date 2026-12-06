import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MistralOcrClient } from "../providers/mistralOcr";
import { OpenAiCompatibleCompletionClient } from "../providers/openaiCompatible";
import { LocalCache, requestHash } from "../runtime/cache";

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

  test("OpenAiCompatibleCompletionClient does not cache HTTP 200 error objects or array payloads", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-openai-poison-"));
    try {
      const cache = new LocalCache(temp);
      let calls = 0;
      globalThis.fetch = jest.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code: 502, message: "upstream failure" } }), { status: 200 });
        }
        if (calls === 2) {
          return new Response(JSON.stringify([{ unexpected: true }]), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "{\"ok\":true}" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }), { status: 200 });
      }) as typeof fetch;

      const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", cache, retries: 0 });
      await expect(client.complete({ model: "test-model", body: { messages: [] }, idempotencyKey: "k1" }))
        .rejects.toThrow(/error payload/);
      await expect(client.complete({ model: "test-model", body: { messages: [] }, idempotencyKey: "k1" }))
        .rejects.toThrow(/non-object/);

      // Because neither invalid payload was cached, the third call fetches and succeeds.
      const recovered = await client.complete({ model: "test-model", body: { messages: [] }, idempotencyKey: "k1" });
      expect(recovered.usage.totalTokens).toBe(5);
      expect(calls).toBe(3);

      // Now cached valid response is reused without hitting fetch again.
      const cached = await client.complete({ model: "test-model", body: { messages: [] }, idempotencyKey: "k1" });
      expect(cached.usage.totalTokens).toBe(5);
      expect(calls).toBe(3);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("MistralOcrClient validates pagesOf(payload) and expected page count before caching, and recovers from poisoned cache", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-mistral-poison-"));
    try {
      const cache = new LocalCache(temp);
      let calls = 0;
      globalThis.fetch = jest.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ error: "overloaded" }), { status: 200 });
        if (calls === 2) return new Response(JSON.stringify({ unexpected: true }), { status: 200 });
        if (calls === 3) return new Response(JSON.stringify([{ markdown: "array" }]), { status: 200 });
        if (calls === 4) return new Response(JSON.stringify({ pages: [] }), { status: 200 });
        if (calls === 5) {
          return new Response(JSON.stringify({ pages: [{ markdown: "p1" }, { markdown: "p2" }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ pages: [{ markdown: "valid markdown" }] }), { status: 200 });
      }) as typeof fetch;

      const client = new MistralOcrClient({ apiKey: "test-key", cache, retries: 0 });
      await expect(client.readImage(PNG_HEADER, "poison-page")).rejects.toThrow(/error payload/);
      await expect(client.readImage(PNG_HEADER, "poison-page")).rejects.toThrow(/no pages array/);
      await expect(client.readImage(PNG_HEADER, "poison-page")).rejects.toThrow(/non-object/);
      await expect(client.readImage(PNG_HEADER, "poison-page")).rejects.toThrow(/returned 0 pages/);
      await expect(client.readImage(PNG_HEADER, "poison-page")).rejects.toThrow(/returned 2 pages/);

      const recovered = await client.readImage(PNG_HEADER, "poison-page");
      expect(recovered.markdown).toBe("valid markdown");
      expect(calls).toBe(6);

      const cached = await client.readImage(PNG_HEADER, "poison-page");
      expect(cached.markdown).toBe("valid markdown");
      expect(calls).toBe(6);

      // Pre-existing poisoned cache entry (e.g., written by an older version) must be treated as a cache miss.
      const prePoisonKey = `mistral-ocr-${requestHash("mistral-ocr-latest", "pre-poisoned", PNG_HEADER)}`;
      await cache.writeJson(prePoisonKey, { pages: [] });
      const healed = await client.readImage(PNG_HEADER, "pre-poisoned");
      expect(healed.markdown).toBe("valid markdown");
      expect(calls).toBe(7);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("provider clients reject invalid retry budgets before issuing requests", async () => {
    const mockFetch = jest.fn(async () => { throw new Error("unexpected fetch"); });
    globalThis.fetch = mockFetch as typeof fetch;

    for (const badRetries of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const openai = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: badRetries });
      await expect(openai.complete({ model: "test-model", body: { messages: [] } }))
        .rejects.toThrow(/non-negative integer/);

      const mistral = new MistralOcrClient({ apiKey: "test-key", retries: badRetries });
      await expect(mistral.readImage(PNG_HEADER, "bad-retries"))
        .rejects.toThrow(/non-negative integer/);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("OpenAiCompatibleCompletionClient retries HTTP 200 truncated/invalid JSON and succeeds on next attempt", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('{"choices":[{"message":{"content":"trun', { status: 200 });
      if (calls === 2) return new Response("<html>502 Bad Gateway</html>", { status: 200 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
    const result = await client.complete({ model: "test-model", body: { messages: [] } });
    expect(result.usage).toEqual({ promptTokens: 7, completionTokens: 3, totalTokens: 10 });
    expect(calls).toBe(3);
  });

  test("MistralOcrClient retries HTTP 200 truncated/invalid JSON and succeeds on next attempt", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('{"pages":[{"markdown":"cut', { status: 200 });
      return new Response(JSON.stringify({ pages: [{ markdown: "complete" }] }), { status: 200 });
    }) as typeof fetch;

    const client = new MistralOcrClient({ apiKey: "test-key", retries: 2, retryDelayMs: 1 });
    const result = await client.readImage(PNG_HEADER, "truncated-json");
    expect(result.markdown).toBe("complete");
    expect(calls).toBe(2);
  });

  test("OpenAiCompatibleCompletionClient retries HTTP 200 retryable error payloads (429/502/503/529) and succeeds", async () => {
    const errors = [
      { error: { code: 429, message: "Rate limit exceeded" } },
      { error: { code: 502, message: "Provider returned error" } },
      { error: { code: 529, message: "Overloaded" } },
    ];
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      const errorBody = errors[calls];
      calls += 1;
      if (errorBody) {
        return new Response(JSON.stringify(errorBody), { status: 200, headers: { "retry-after": "0" } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"recovered":true}' } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 4, retryDelayMs: 1 });
    const result = await client.complete({ model: "test-model", body: { messages: [] } });
    expect(result.usage.totalTokens).toBe(10);
    expect(calls).toBe(4);
  });

  test("MistralOcrClient retries HTTP 200 retryable error payloads (503/429) and succeeds", async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ error: { code: 503, message: "Service unavailable" } }), { status: 200 });
      if (calls === 2) return new Response(JSON.stringify({ error: { status: 429, message: "Too many requests" } }), { status: 200 });
      return new Response(JSON.stringify({ pages: [{ markdown: "ocr ok" }] }), { status: 200 });
    }) as typeof fetch;

    const client = new MistralOcrClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
    const result = await client.readImage(PNG_HEADER, "http200-retryable-error");
    expect(result.markdown).toBe("ocr ok");
    expect(calls).toBe(3);
  });

  test("provider clients fail immediately without retrying on HTTP 200 permanent 4xx error payloads", async () => {
    const permanentPayloads: readonly Record<string, unknown>[] = [
      { error: { code: 400, message: "Invalid request" } },
      { error: { code: 401, message: "Unauthorized" } },
      { error: { code: 403, message: "Forbidden" } },
      { error: { code: 404, message: "Model not found" } },
      { error: { type: "invalid_request_error", message: "The timeout parameter must be positive" } },
    ];

    for (const payload of permanentPayloads) {
      const openaiFetch = jest.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
      globalThis.fetch = openaiFetch as typeof fetch;
      const openai = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
      await expect(openai.complete({ model: "test-model", body: { messages: [] } }))
        .rejects.toThrow(/error payload/);
      expect(openaiFetch).toHaveBeenCalledTimes(1);

      const mistralFetch = jest.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
      globalThis.fetch = mistralFetch as typeof fetch;
      const mistral = new MistralOcrClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
      await expect(mistral.readImage(PNG_HEADER, "perm-error"))
        .rejects.toThrow(/error payload/);
      expect(mistralFetch).toHaveBeenCalledTimes(1);
    }
  });

  test("OpenAiCompatibleCompletionClient forwards maxCompletionTokens into serialized body and default cache key without mutating input", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-openai-max-tokens-"));
    try {
      const cache = new LocalCache(temp);
      const sentBodies: Record<string, unknown>[] = [];
      globalThis.fetch = jest.fn(async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({
          choices: [{ message: { content: "{}" } }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }), { status: 200 });
      }) as typeof fetch;

      const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", cache, retries: 0 });
      const originalBody: Record<string, unknown> = {
        model: "test-model",
        temperature: 0,
        messages: [{ role: "user", content: "hi" }],
      };

      await client.complete({
        model: "test-model",
        body: originalBody,
        maxCompletionTokens: 4096,
      });

      expect(originalBody).not.toHaveProperty("max_completion_tokens");
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).toEqual({
        model: "test-model",
        temperature: 0,
        messages: [{ role: "user", content: "hi" }],
        max_completion_tokens: 4096,
      });

      // Different maxCompletionTokens must not collide with the cached 4096 entry when idempotencyKey is omitted.
      await client.complete({
        model: "test-model",
        body: originalBody,
        maxCompletionTokens: 8192,
      });
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1]).toMatchObject({ max_completion_tokens: 8192 });

      // Omitting maxCompletionTokens leaves the body without max_completion_tokens.
      await client.complete({
        model: "test-model",
        body: originalBody,
      });
      expect(sentBodies).toHaveLength(3);
      expect(sentBodies[2]).not.toHaveProperty("max_completion_tokens");

      // Legacy max_tokens is stripped when maxCompletionTokens is provided without mutating input.
      const legacyBody: Record<string, unknown> = {
        model: "test-model",
        max_tokens: 1024,
        messages: [{ role: "user", content: "legacy" }],
      };
      await client.complete({
        model: "test-model",
        body: legacyBody,
        maxCompletionTokens: 2048,
      });
      expect(legacyBody).toHaveProperty("max_tokens", 1024);
      expect(legacyBody).not.toHaveProperty("max_completion_tokens");
      expect(sentBodies[3]).toEqual({
        model: "test-model",
        messages: [{ role: "user", content: "legacy" }],
        max_completion_tokens: 2048,
      });
      expect(sentBodies[3]).not.toHaveProperty("max_tokens");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("classifyPayloadError and providers handle snake_case retryable and permanent error codes", async () => {
    const retryableCodes = [
      "internal_server_error",
      "rate_limit_error",
      "rate_limit_exceeded",
      "overloaded_error",
      "service_unavailable",
      "bad_gateway",
      "gateway_timeout",
      "request_timeout",
      "too_many_requests",
      "upstream_error",
    ];

    for (const code of retryableCodes) {
      let calls = 0;
      globalThis.fetch = jest.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code, message: "transient failure" } }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "{}" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200 });
      }) as typeof fetch;

      const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 2, retryDelayMs: 1 });
      const result = await client.complete({ model: "test-model", body: { messages: [] } });
      expect(result.usage.totalTokens).toBe(2);
      expect(calls).toBe(2);
    }

    const permanentSnakeCasePayloads: readonly Record<string, unknown>[] = [
      { error: { code: "bad_request_error", message: "The timeout parameter must be positive" } },
      { error: { code: "permission_denied", message: "Upstream key rejected" } },
      { error: { type: "authentication_error", message: "Try again with valid token" } },
    ];

    for (const payload of permanentSnakeCasePayloads) {
      const mockFetch = jest.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
      globalThis.fetch = mockFetch as typeof fetch;
      const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });
      await expect(client.complete({ model: "test-model", body: { messages: [] } }))
        .rejects.toThrow(/error payload/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  });

  test("HTTP 200 retryable payload errors honor Retry-After for 529 and non-numeric codes", async () => {
    const retryablePayloads: readonly Record<string, unknown>[] = [
      { error: { code: 529, message: "Overloaded" } },
      { error: { code: "rate_limit_exceeded", message: "Too many requests" } },
    ];

    for (const errorPayload of retryablePayloads) {
      let calls = 0;
      globalThis.fetch = jest.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify(errorPayload), {
            status: 200,
            headers: { "retry-after": "0" },
          });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "{}" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200 });
      }) as typeof fetch;

      // Large retryDelayMs would stall for ~10s if Retry-After: 0 were ignored.
      const started = Date.now();
      const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 2, retryDelayMs: 10_000 });
      const result = await client.complete({ model: "test-model", body: { messages: [] } });
      expect(result.usage.totalTokens).toBe(2);
      expect(calls).toBe(2);
      expect(Date.now() - started).toBeLessThan(2_000);
    }
  });

  test("OpenAiCompatibleCompletionClient rejects invalid maxCompletionTokens before cache or HTTP", async () => {
    const mockFetch = jest.fn(async () => { throw new Error("unexpected fetch"); });
    globalThis.fetch = mockFetch as typeof fetch;
    const client = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 1 });

    for (const badCap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(client.complete({
        model: "test-model",
        body: { messages: [] },
        maxCompletionTokens: badCap,
      })).rejects.toThrow(/maxCompletionTokens must be a positive integer/);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("provider clients reject invalid timeoutMs immediately without retrying or issuing requests", async () => {
    const mockFetch = jest.fn(async () => { throw new Error("unexpected fetch"); });
    globalThis.fetch = mockFetch as typeof fetch;

    for (const badTimeout of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const openai = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 10_000 });
      await expect(openai.complete({
        model: "test-model",
        body: { messages: [] },
        timeoutMs: badTimeout,
      })).rejects.toThrow(/timeoutMs must be a positive finite number/);

      const mistral = new MistralOcrClient({
        apiKey: "test-key",
        retries: 3,
        retryDelayMs: 10_000,
        timeoutMs: badTimeout,
      });
      await expect(mistral.readImage(PNG_HEADER, "bad-timeout"))
        .rejects.toThrow(/timeoutMs must be a positive finite number/);
    }

    // Out-of-range finite timeoutMs that AbortSignal.timeout rejects must also fail immediately without retrying.
    const started = Date.now();
    const openai = new OpenAiCompatibleCompletionClient({ apiKey: "test-key", retries: 3, retryDelayMs: 10_000 });
    await expect(openai.complete({
      model: "test-model",
      body: { messages: [] },
      timeoutMs: 1e20,
    })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
