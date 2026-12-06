import { readFileSync } from "node:fs";
import { join } from "node:path";

const FALLBACK_PACKAGE_VERSION = "2.2.6";

function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : FALLBACK_PACKAGE_VERSION;
  } catch {
    return FALLBACK_PACKAGE_VERSION;
  }
}

export const DEFAULT_USER_AGENT = `congressional-disclosures/${packageVersion()}`;

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60_000;

export interface HttpOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  headers?: HeadersInit | Readonly<Record<string, string>>;
  acceptedStatuses?: readonly number[];
  maxBytes?: number;
}

class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response exceeded ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

export function assertValidRetries(retries: number, label = "HTTP request"): number {
  if (!Number.isSafeInteger(retries) || retries < 0) {
    throw new Error(`${label} retries must be a non-negative integer`);
  }
  return retries;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function parseRetryAfterMs(header: string | null | undefined, maxMs = MAX_RETRY_AFTER_MS): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxMs, Math.round(seconds * 1000));
    }
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.min(maxMs, Math.max(0, timestamp - Date.now()));
  }
  return null;
}

export function computeRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
  retryAfterMs: number | null = null,
  maxDelayMs = MAX_RETRY_DELAY_MS,
): number {
  if (retryAfterMs !== null) return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.max(1, Math.min(maxDelayMs, Math.round(exponential * (0.75 + Math.random() * 0.5))));
}

function mergeHeaders(
  optionHeaders: HeadersInit | Readonly<Record<string, string>> | undefined,
  initHeaders: HeadersInit | undefined,
): Headers {
  const merged = new Headers({ "User-Agent": DEFAULT_USER_AGENT });
  if (optionHeaders) {
    new Headers(optionHeaders as HeadersInit).forEach((value, key) => merged.set(key, value));
  }
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => merged.set(key, value));
  }
  return merged;
}

async function requestWithRetry<T>(
  url: string,
  init: RequestInit,
  options: HttpOptions,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const retries = assertValidRetries(options.retries ?? 4, "HTTP request");
  const retryDelayMs = options.retryDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const headers = mergeHeaders(options.headers, init.headers);
  let last: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal, headers });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      last = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt)));
      }
      continue;
    }

    if (response.ok || options.acceptedStatuses?.includes(response.status)) {
      try {
        return await consume(response);
      } catch (error) {
        if (init.signal?.aborted || error instanceof ResponseTooLargeError) throw error;
        last = error;
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt)));
        }
        continue;
      }
    }
    const retryAfterMs = response.status === 429 || response.status === 503
      ? parseRetryAfterMs(response.headers.get("retry-after"))
      : null;
    await response.body?.cancel().catch(() => undefined);
    const httpError = new Error(`${response.status} ${response.statusText} from ${url}`);
    if (!isRetryableHttpStatus(response.status)) throw httpError;
    last = httpError;
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt, retryAfterMs)));
    }
  }
  throw last instanceof Error ? last : new Error(`Request failed: ${url}`);
}

export async function fetchWithRetry(url: string, init: RequestInit = {}, options: HttpOptions = {}): Promise<Response> {
  return requestWithRetry(url, init, options, async (response) => response);
}

export async function fetchBuffer(url: string, options: HttpOptions = {}): Promise<Buffer> {
  return requestWithRetry(url, {}, options, (response) => readResponseBuffer(response, options.maxBytes));
}

export async function readResponseBuffer(response: Response, maxBytes?: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError(maxBytes);
  }
  if (maxBytes === undefined) return Buffer.from(await response.arrayBuffer());
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new ResponseTooLargeError(maxBytes);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, received);
}
