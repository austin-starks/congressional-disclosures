import type { CompletionClient, CompletionUsage } from "../extraction";
import { LocalCache, requestHash } from "../runtime/cache";
import { assertValidRetries, computeRetryDelayMs, isRetryableHttpStatus, parseRetryAfterMs } from "../sources/http";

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
    const key = request.idempotencyKey ?? requestHash(this.endpoint, JSON.stringify(request.body));
    const cached = await this.config.cache?.readJson(key);
    if (cached && !Array.isArray(cached) && (cached.error === undefined || cached.error === null || cached.error === false)) {
      return { payload: cached, usage: usageOf(cached) };
    }
    const retryDelayMs = this.config.retryDelayMs ?? 500;
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? 240_000;
    let body = "";
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(this.endpoint, {
          method: "POST",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Type": "application/json",
            "X-OpenRouter-Cache": "true",
            "X-OpenRouter-Title": "congressional-disclosures",
            ...this.config.headers,
          },
          body: JSON.stringify(request.body),
        });
        body = await response.text();
      } catch (error) {
        lastError = error;
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt)));
        }
        continue;
      }
      if (response.ok) {
        lastError = null;
        break;
      }
      const retryAfterMs = response.status === 429 || response.status === 503
        ? parseRetryAfterMs(response.headers.get("retry-after"))
        : null;
      const httpError = new Error(`Completion API ${response.status}: ${body.slice(0, 500)}`);
      if (!isRetryableHttpStatus(response.status)) throw httpError;
      lastError = httpError;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt, retryAfterMs)));
      }
    }
    if (lastError !== null) throw lastError instanceof Error ? lastError : new Error(String(lastError));
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Completion API returned a non-object response");
    }
    const payload = parsed as Record<string, unknown>;
    if (payload.error !== undefined && payload.error !== null && payload.error !== false) {
      const detail = typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error);
      throw new Error(`Completion API returned an error payload: ${detail.slice(0, 500)}`);
    }
    await this.config.cache?.writeJson(key, payload);
    return { payload, usage: usageOf(payload) };
  }
}
