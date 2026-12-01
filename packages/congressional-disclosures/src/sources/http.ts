import { readFileSync } from "node:fs";
import { join } from "node:path";

function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "2.2.4";
  } catch {
    return "2.2.4";
  }
}

export const DEFAULT_USER_AGENT = `congressional-disclosures/${packageVersion()}`;

const MAX_RETRY_AFTER_MS = 60_000;

export interface HttpOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  headers?: Readonly<Record<string, string>>;
  acceptedStatuses?: readonly number[];
  maxBytes?: number;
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

export function computeRetryDelayMs(baseDelayMs: number, attempt: number, retryAfterMs: number | null = null): number {
  if (retryAfterMs !== null) return retryAfterMs;
  const exponential = baseDelayMs * 2 ** attempt;
  return Math.max(1, Math.round(exponential * (0.75 + Math.random() * 0.5)));
}

export async function fetchWithRetry(url: string, init: RequestInit = {}, options: HttpOptions = {}): Promise<Response> {
  const retries = options.retries ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 120_000;
  let last: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal,
        headers: { "User-Agent": DEFAULT_USER_AGENT, ...options.headers, ...init.headers },
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      last = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(retryDelayMs, attempt)));
      }
      continue;
    }

    if (response.ok || options.acceptedStatuses?.includes(response.status)) return response;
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

export async function fetchBuffer(url: string, options: HttpOptions = {}): Promise<Buffer> {
  return readResponseBuffer(await fetchWithRetry(url, {}, options), options.maxBytes);
}

export async function readResponseBuffer(response: Response, maxBytes?: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(`Response exceeded ${maxBytes} bytes`);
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
      throw new Error(`Response exceeded ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, received);
}
