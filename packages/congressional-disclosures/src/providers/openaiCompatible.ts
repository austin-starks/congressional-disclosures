import type { CompletionClient, CompletionUsage } from "../extraction";
import { LocalCache, requestHash } from "../runtime/cache";
import { assertValidRetries } from "../sources/http";
import { assertValidTimeoutMs, hasPayloadError, postJsonWithRetry } from "./postJson";

export interface OpenAiCompatibleConfig {
  apiKey: string;
  baseUrl?: string;
  headers?: Readonly<Record<string, string>>;
  cache?: LocalCache;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

function usageOf(payload: Record<string, unknown>): CompletionUsage {
  const raw = payload.usage && typeof payload.usage === "object" ? payload.usage as Record<string, unknown> : {};
  const promptTokens = Number(raw.prompt_tokens ?? raw.promptTokens ?? 0);
  const completionTokens = Number(raw.completion_tokens ?? raw.completionTokens ?? 0);
  return { promptTokens, completionTokens, totalTokens: Number(raw.total_tokens ?? raw.totalTokens ?? promptTokens + completionTokens) };
}

/** Fetch-based adapter for OpenRouter and other OpenAI-compatible chat-completion APIs. */
export class OpenAiCompatibleCompletionClient implements CompletionClient {
  private readonly endpoint: string;
  constructor(private readonly config: OpenAiCompatibleConfig) {
    this.endpoint = `${(config.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "")}/chat/completions`;
  }

  async complete(request: { model: string; body: Record<string, unknown>; idempotencyKey?: string; timeoutMs?: number; maxCompletionTokens?: number }): Promise<{ payload: Record<string, unknown>; usage: CompletionUsage }> {
    const retries = assertValidRetries(this.config.retries ?? 3, "Completion API");
    const timeoutMs = assertValidTimeoutMs(request.timeoutMs ?? this.config.timeoutMs ?? 240_000, "Completion API");
    if (
      request.maxCompletionTokens !== undefined &&
      (!Number.isSafeInteger(request.maxCompletionTokens) || request.maxCompletionTokens <= 0)
    ) {
      throw new Error("Completion API maxCompletionTokens must be a positive integer");
    }
    let requestBody: Record<string, unknown>;
    if (request.maxCompletionTokens !== undefined) {
      const { max_tokens: _legacyMaxTokens, ...rest } = request.body;
      void _legacyMaxTokens;
      requestBody = { ...rest, max_completion_tokens: request.maxCompletionTokens };
    } else {
      requestBody = request.body;
    }
    const serializedBody = JSON.stringify(requestBody);
    const key = request.idempotencyKey ?? requestHash(this.endpoint, serializedBody);
    const cached = await this.config.cache?.readJson(key);
    if (cached && !Array.isArray(cached) && !hasPayloadError(cached)) {
      return { payload: cached, usage: usageOf(cached) };
    }
    const payload = await postJsonWithRetry({
      endpoint: this.endpoint,
      label: "Completion API",
      retries,
      retryDelayMs: this.config.retryDelayMs ?? 500,
      timeoutMs,
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
        "X-OpenRouter-Cache": "true",
        "X-OpenRouter-Title": "congressional-disclosures",
        ...this.config.headers,
      },
      body: serializedBody,
    });
    await this.config.cache?.writeJson(key, payload);
    return { payload, usage: usageOf(payload) };
  }
}
