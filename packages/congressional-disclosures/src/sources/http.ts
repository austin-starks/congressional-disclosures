import { readFileSync } from "node:fs";
import { join } from "node:path";

function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "2.2.3";
  } catch {
    return "2.2.3";
  }
}

export const DEFAULT_USER_AGENT = `congressional-disclosures/${packageVersion()}`;

export interface HttpOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  headers?: Readonly<Record<string, string>>;
  acceptedStatuses?: readonly number[];
  maxBytes?: number;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export async function fetchWithRetry(url: string, init: RequestInit = {}, options: HttpOptions = {}): Promise<Response> {
  const retries = options.retries ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 500;
  let last: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
        headers: { "User-Agent": DEFAULT_USER_AGENT, ...options.headers, ...init.headers },
      });
    } catch (error) {
      last = error;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** attempt));
      continue;
    }

    if (response.ok || options.acceptedStatuses?.includes(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const httpError = new Error(`${response.status} ${response.statusText} from ${url}`);
    if (!isRetryableStatus(response.status)) throw httpError;
    last = httpError;
    if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** attempt));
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
