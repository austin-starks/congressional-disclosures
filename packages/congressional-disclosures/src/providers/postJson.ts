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
  /\b(?:invalid_request(?:_error)?|invalid_api_key|authentication(?:_error)?|unauthorized|forbidden|permission(?:_error)?|not_found(?:_error)?|bad_request|billing|insufficient_quota|context_length_exceeded|content_policy(?:_violation)?|model_not_found)\b/i;

const RETRYABLE_ERROR_TEXT_RE =
  /\b(?:rate[_ -]?limit(?:ed|_exceeded)?|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|upstream|timeout|timed out|internal[_ -]?server|server[_ -]?error|try again|capacity)\b/i;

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
    if (PERMANENT_ERROR_CODE_RE.test(errorValue)) return { retryable: false, status: null };
    return { retryable: RETRYABLE_ERROR_TEXT_RE.test(errorValue), status: null };
  }
  if (isRecord(errorValue)) {
    const status = statusFromErrorObject(errorValue);
    if (status !== null) {
      return { retryable: isRetryableHttpStatus(status), status };
    }
    const codeText = typeof errorValue.code === "string" ? errorValue.code : "";
    const typeText = typeof errorValue.type === "string" ? errorValue.type : "";
    const messageText = typeof errorValue.message === "string" ? errorValue.message : "";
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
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response: Response;
    let text = "";
    try {
      response = await fetch(options.endpoint, {
        method: "POST",
        signal: AbortSignal.timeout(options.timeoutMs),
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
      const retryAfterMs = classification.status === 429 || classification.status === 503
        ? parseRetryAfterMs(response.headers.get("retry-after"))
        : null;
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
