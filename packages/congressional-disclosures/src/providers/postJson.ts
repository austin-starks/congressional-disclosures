import { assertValidRetries, computeRetryDelayMs, isRetryableHttpStatus, parseRetryAfterMs } from "../sources/http";

export interface PostJsonOptions {
  endpoint: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  label: string;
  retries: number;
  retryDelayMs: number;
  timeoutMs: number;
}

const PERMANENT_ERROR_CODE_RE =
  /\b(?:invalid request|invalid api key|authentication|unauthorized|forbidden|permission|not found|bad request|billing|insufficient quota|context length exceeded|content policy|model not found)\b/i;

const RETRYABLE_ERROR_TEXT_RE =
  /\b(?:rate limit(?:ed| exceeded| error)?|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|request timeout|upstream|timeout|timed out|internal server|server error|try again|capacity)\b/i;

function normalizeErrorText(text: string): string {
  return text.replace(/[_-]+/g, " ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numericStatusOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (parsed >= 100 && parsed <= 599) return parsed;
  }
  return null;
}

function statusFromErrorObject(errorObject: Record<string, unknown>): number | null {
  for (const key of ["code", "status", "statusCode", "status_code"]) {
    const status = numericStatusOf(errorObject[key]);
    if (status !== null) return status;
  }
  if (isRecord(errorObject.metadata)) {
    for (const key of ["code", "status", "statusCode", "status_code"]) {
      const status = numericStatusOf(errorObject.metadata[key]);
      if (status !== null) return status;
    }
  }
  return null;
}

export function assertValidTimeoutMs(timeoutMs: number, label: string): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${label} timeoutMs must be a positive finite number`);
  }
  return timeoutMs;
}

export function hasPayloadError(payload: Record<string, unknown>): boolean {
  return payload.error !== undefined && payload.error !== null && payload.error !== false;
}

export function classifyPayloadError(errorValue: unknown): { retryable: boolean; status: number | null } {
  if (typeof errorValue === "number") {
    const status = numericStatusOf(errorValue);
    return { retryable: status !== null && isRetryableHttpStatus(status), status };
  }
  if (typeof errorValue === "string") {
    const status = numericStatusOf(errorValue);
    if (status !== null) return { retryable: isRetryableHttpStatus(status), status };
    const normalized = normalizeErrorText(errorValue);
    if (PERMANENT_ERROR_CODE_RE.test(normalized)) return { retryable: false, status: null };
    return { retryable: RETRYABLE_ERROR_TEXT_RE.test(normalized), status: null };
  }
  if (isRecord(errorValue)) {
    const status = statusFromErrorObject(errorValue);
    if (status !== null) {
      return { retryable: isRetryableHttpStatus(status), status };
    }
    const codeText = typeof errorValue.code === "string" ? normalizeErrorText(errorValue.code) : "";
    const typeText = typeof errorValue.type === "string" ? normalizeErrorText(errorValue.type) : "";
    const messageText = typeof errorValue.message === "string" ? normalizeErrorText(errorValue.message) : "";
    if (PERMANENT_ERROR_CODE_RE.test(codeText) || PERMANENT_ERROR_CODE_RE.test(typeText)) {
      return { retryable: false, status: null };
    }
    const combined = `${codeText} ${typeText} ${messageText}`;
    if (RETRYABLE_ERROR_TEXT_RE.test(combined)) {
      return { retryable: true, status: null };
    }
    return { retryable: false, status: null };
  }
  return { retryable: false, status: null };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function postJsonWithRetry(options: PostJsonOptions): Promise<Record<string, unknown>> {
  const retries = assertValidRetries(options.retries, options.label);
  const timeoutMs = assertValidTimeoutMs(options.timeoutMs, options.label);
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let text = "";
    try {
      response = await fetch(options.endpoint, {
        method: "POST",
        signal,
        headers: options.headers,
        body: options.body,
      });
      text = await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(computeRetryDelayMs(options.retryDelayMs, attempt));
      }
      continue;
    }

    if (!response.ok) {
      const retryAfterMs = response.status === 429 || response.status === 503
        ? parseRetryAfterMs(response.headers.get("retry-after"))
        : null;
      const httpError = new Error(`${options.label} ${response.status}: ${text.slice(0, 500)}`);
      if (!isRetryableHttpStatus(response.status)) throw httpError;
      lastError = httpError;
      if (attempt < retries) {
        await sleep(computeRetryDelayMs(options.retryDelayMs, attempt, retryAfterMs));
      }
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      lastError = new Error(`${options.label} returned invalid JSON: ${reason}`);
      if (attempt < retries) {
        await sleep(computeRetryDelayMs(options.retryDelayMs, attempt));
      }
      continue;
    }

    if (!isRecord(parsed)) {
      throw new Error(`${options.label} returned a non-object response`);
    }

    if (hasPayloadError(parsed)) {
      const detail = typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error);
      const payloadError = new Error(`${options.label} returned an error payload: ${detail.slice(0, 500)}`);
      const classification = classifyPayloadError(parsed.error);
      if (!classification.retryable) throw payloadError;
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      lastError = payloadError;
      if (attempt < retries) {
        await sleep(computeRetryDelayMs(options.retryDelayMs, attempt, retryAfterMs));
      }
      continue;
    }

    return parsed;
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
