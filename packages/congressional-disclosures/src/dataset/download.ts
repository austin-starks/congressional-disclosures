import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, statfs, unlink, writeFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";

import { assertValidRetries, computeRetryDelayMs, isRetryableHttpStatus, parseRetryAfterMs } from "../sources/http";

export const PUBLIC_CONGRESSIONAL_DATASET = "austin-starks/congressional-stock-trades";
const DEFAULT_REVISION = "main";
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_DOWNLOAD_RETRIES = 4;
const DEFAULT_DOWNLOAD_RETRY_DELAY_MS = 500;

export interface DatasetFile {
  publicPath: string;
  size: number;
  sha256: string;
}

export interface DatasetTable {
  rows: number;
  years: number[];
  manifests: Array<{ year: number; files: DatasetFile[] }>;
}

export interface CongressionalDatasetSnapshot {
  schemaVersion: number;
  dataset: string;
  generatedAt: string;
  totals: Record<string, number>;
  tables: Record<string, DatasetTable>;
}

export interface DatasetDownloadPlan {
  destination: string;
  files: number;
  requiredBytes: number;
  availableBytes: number;
  enoughSpace: boolean;
}

export interface DatasetDownloadResult {
  dataset: string;
  destination: string;
  generatedAt: string;
  downloadedFiles: number;
  reusedFiles: number;
  bytes: number;
  snapshot: CongressionalDatasetSnapshot;
}

interface DownloadResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface DownloadCongressionalDatasetOptions {
  destination: string;
  table?: string;
  year?: number;
  revision?: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  fetcher?: (url: string, init?: { signal?: AbortSignal }) => Promise<DownloadResponse>;
  onSnapshot?: (snapshot: CongressionalDatasetSnapshot) => void | Promise<void>;
  onPlan?: (plan: DatasetDownloadPlan) => void;
  onProgress?: (message: string) => void;
}

function datasetUrl(dataset: string, revision: string, path: string): string {
  const datasetParts = dataset.split("/").map(encodeURIComponent).join("/");
  const pathParts = path.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/datasets/${datasetParts}/resolve/${encodeURIComponent(revision)}/${pathParts}`;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function safePublicPath(value: unknown, label: string): string {
  const path = string(value, label);
  const normalized = posix.normalize(path);
  if (path !== normalized || path.startsWith("/") || !path.startsWith("data/") || path.includes("\\")) {
    throw new Error(`${label} is not a safe dataset path`);
  }
  return path;
}

export function parseCongressionalDatasetSnapshot(value: unknown): CongressionalDatasetSnapshot {
  const root = object(value, "snapshot");
  const rawTables = object(root.tables, "snapshot.tables");
  const tables: Record<string, DatasetTable> = {};
  for (const [tableName, rawTable] of Object.entries(rawTables)) {
    const table = object(rawTable, `snapshot.tables.${tableName}`);
    if (!Array.isArray(table.years) || !Array.isArray(table.manifests)) {
      throw new Error(`snapshot.tables.${tableName} is missing years or manifests`);
    }
    const years = table.years.map((year, index) => nonNegativeInteger(year, `${tableName}.years[${index}]`));
    const manifests = table.manifests.map((rawManifest, manifestIndex) => {
      const manifest = object(rawManifest, `${tableName}.manifests[${manifestIndex}]`);
      const year = nonNegativeInteger(manifest.year, `${tableName}.manifests[${manifestIndex}].year`);
      if (!Array.isArray(manifest.files)) throw new Error(`${tableName}.manifests[${manifestIndex}].files must be an array`);
      const files = manifest.files.map((rawFile, fileIndex) => {
        const file = object(rawFile, `${tableName}.${year}.files[${fileIndex}]`);
        const sha256 = string(file.sha256, `${tableName}.${year}.files[${fileIndex}].sha256`);
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`${tableName}.${year}.files[${fileIndex}].sha256 is invalid`);
        return {
          publicPath: safePublicPath(file.publicPath, `${tableName}.${year}.files[${fileIndex}].publicPath`),
          size: nonNegativeInteger(file.size, `${tableName}.${year}.files[${fileIndex}].size`),
          sha256,
        };
      });
      return { year, files };
    });
    tables[tableName] = {
      rows: nonNegativeInteger(table.rows, `snapshot.tables.${tableName}.rows`),
      years,
      manifests,
    };
  }
  const rawTotals = object(root.totals, "snapshot.totals");
  const totals = Object.fromEntries(Object.entries(rawTotals).map(([name, total]) => [
    name,
    nonNegativeInteger(total, `snapshot.totals.${name}`),
  ]));
  return {
    schemaVersion: nonNegativeInteger(root.schemaVersion, "snapshot.schemaVersion"),
    dataset: string(root.dataset, "snapshot.dataset"),
    generatedAt: string(root.generatedAt, "snapshot.generatedAt"),
    totals,
    tables,
  };
}

async function writeAtomicFile(target: string, content: string | Uint8Array): Promise<void> {
  const partial = `${target}.partial-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(partial, content);
    await rename(partial, target);
  } catch (error) {
    await unlink(partial).catch(() => undefined);
    throw error;
  }
}

async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => undefined);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
  });
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readBufferWithInactivityTimeout(
  response: DownloadResponse,
  controller: AbortController,
  url: string,
  timeoutMs: number,
): Promise<Buffer> {
  if (!response.body) {
    return raceWithTimeout(
      response.arrayBuffer().then((buffer) => Buffer.from(buffer)),
      timeoutMs,
      () => {
        controller.abort();
        return new Error(`Dataset download timed out after ${timeoutMs}ms: ${url}`);
      },
    );
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectStall: ((error: Error) => void) | undefined;

  const stallPromise = new Promise<never>((_resolve, reject) => {
    rejectStall = reject;
  });
  stallPromise.catch(() => undefined);

  const armTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort();
      void reader.cancel().catch(() => undefined);
      rejectStall?.(new Error(`Dataset stream stalled for ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
  };

  const drain = async (): Promise<Buffer> => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, received);
      if (value && value.byteLength > 0) {
        armTimer();
        received += value.byteLength;
        chunks.push(Buffer.from(value));
      }
    }
  };

  armTimer();
  const draining = drain();
  draining.catch(() => undefined);
  try {
    return await Promise.race([draining, stallPromise]);
  } catch (error) {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}

async function fetchRequiredBytes(
  fetcher: (url: string, init?: { signal?: AbortSignal }) => Promise<DownloadResponse>,
  url: string,
  options: { timeoutMs: number; retries: number; retryDelayMs: number },
): Promise<Buffer> {
  const retries = assertValidRetries(options.retries, "Dataset download");
  let last: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    let response: DownloadResponse;
    try {
      response = await raceWithTimeout(
        fetcher(url, { signal: controller.signal }),
        options.timeoutMs,
        () => {
          controller.abort();
          return new Error(`Dataset request timed out after ${options.timeoutMs}ms: ${url}`);
        },
      );
    } catch (error) {
      controller.abort();
      last = error;
      if (attempt < options.retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(options.retryDelayMs, attempt)));
      }
      continue;
    }

    if (!response.ok) {
      const retryAfterMs = response.status === 429 || response.status === 503
        ? parseRetryAfterMs(response.headers?.get("retry-after"))
        : null;
      await response.body?.cancel().catch(() => undefined);
      const httpError = new Error(`Dataset request failed (${response.status} ${response.statusText}): ${url}`);
      if (!isRetryableHttpStatus(response.status)) throw httpError;
      last = httpError;
      if (attempt < options.retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(options.retryDelayMs, attempt, retryAfterMs)));
      }
      continue;
    }

    try {
      return await readBufferWithInactivityTimeout(response, controller, url, options.timeoutMs);
    } catch (error) {
      last = error;
      if (attempt < options.retries) {
        await new Promise((resolve) => setTimeout(resolve, computeRetryDelayMs(options.retryDelayMs, attempt)));
      }
    }
  }
  throw last instanceof Error ? last : new Error(`Dataset request failed: ${url}`);
}

async function sha256File(path: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function availableBytes(path: string): Promise<number> {
  const stats = await statfs(path, { bigint: true });
  const bytes = stats.bavail * stats.bsize;
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bytes);
}

export function datasetDownloadPlan(
  destination: string,
  files: readonly DatasetFile[],
  freeBytes: number,
): DatasetDownloadPlan {
  const requiredBytes = files.reduce((total, file) => total + file.size, 0);
  return {
    destination,
    files: files.length,
    requiredBytes,
    availableBytes: freeBytes,
    enoughSpace: freeBytes >= requiredBytes,
  };
}

function selectFiles(snapshot: CongressionalDatasetSnapshot, tableName?: string, year?: number): DatasetFile[] {
  if (tableName !== undefined && !Object.prototype.hasOwnProperty.call(snapshot.tables, tableName)) {
    throw new Error(`Unknown table ${tableName}. Available tables: ${Object.keys(snapshot.tables).join(", ")}`);
  }
  const entries = tableName === undefined
    ? Object.entries(snapshot.tables)
    : [[tableName, snapshot.tables[tableName]] as const];
  const selected: DatasetFile[] = [];
  for (const [name, table] of entries) {
    if (!table) throw new Error(`Dataset table ${name} is missing`);
    const manifests = year === undefined ? table.manifests : table.manifests.filter((manifest) => manifest.year === year);
    selected.push(...manifests.flatMap((manifest) => manifest.files));
  }
  if (selected.length === 0) throw new Error(`No dataset files matched${year === undefined ? "" : ` year ${year}`}`);
  return selected;
}

export async function downloadCongressionalDataset(
  options: DownloadCongressionalDatasetOptions,
): Promise<DatasetDownloadResult> {
  const destination = resolve(options.destination);
  const revision = options.revision ?? DEFAULT_REVISION;
  const fetcher = options.fetcher ?? ((url: string, init?: { signal?: AbortSignal }) => fetch(url, init));
  const retryOptions = {
    timeoutMs: options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    retries: assertValidRetries(options.retries ?? DEFAULT_DOWNLOAD_RETRIES, "Dataset download"),
    retryDelayMs: options.retryDelayMs ?? DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
  };
  await mkdir(destination, { recursive: true });

  const snapshotBytes = await fetchRequiredBytes(
    fetcher,
    datasetUrl(PUBLIC_CONGRESSIONAL_DATASET, revision, "snapshot.json"),
    retryOptions,
  );
  const snapshotText = snapshotBytes.toString("utf8");
  const snapshot = parseCongressionalDatasetSnapshot(JSON.parse(snapshotText) as unknown);
  if (snapshot.dataset !== PUBLIC_CONGRESSIONAL_DATASET) {
    throw new Error(`Unexpected dataset ${snapshot.dataset}; expected ${PUBLIC_CONGRESSIONAL_DATASET}`);
  }
  await options.onSnapshot?.(snapshot);
  const files = selectFiles(snapshot, options.table, options.year);
  const plan = datasetDownloadPlan(destination, files, await availableBytes(destination));
  options.onPlan?.(plan);
  if (!plan.enoughSpace) {
    const requiredGb = (plan.requiredBytes / 1_000_000_000).toFixed(4);
    const availableGb = (plan.availableBytes / 1_000_000_000).toFixed(4);
    throw new Error(`Insufficient disk space: ${requiredGb} GB required, ${availableGb} GB available`);
  }

  let downloadedFiles = 0;
  let reusedFiles = 0;
  let bytes = 0;
  for (const file of files) {
    const target = resolve(destination, ...file.publicPath.split("/"));
    await mkdir(dirname(target), { recursive: true });
    if (await sha256File(target) === file.sha256) {
      reusedFiles += 1;
      options.onProgress?.(`Verified ${file.publicPath}`);
      continue;
    }
    const content = await fetchRequiredBytes(
      fetcher,
      datasetUrl(PUBLIC_CONGRESSIONAL_DATASET, revision, file.publicPath),
      retryOptions,
    );
    if (content.length !== file.size) {
      throw new Error(`${file.publicPath} size mismatch: expected ${file.size}, received ${content.length}`);
    }
    const actualSha256 = createHash("sha256").update(content).digest("hex");
    if (actualSha256 !== file.sha256) {
      throw new Error(`${file.publicPath} checksum mismatch: expected ${file.sha256}, received ${actualSha256}`);
    }
    await writeAtomicFile(target, content);
    downloadedFiles += 1;
    bytes += content.length;
    options.onProgress?.(`Downloaded ${file.publicPath}`);
  }

  await writeAtomicFile(resolve(destination, "snapshot.json"), snapshotText);
  return {
    dataset: snapshot.dataset,
    destination,
    generatedAt: snapshot.generatedAt,
    downloadedFiles,
    reusedFiles,
    bytes,
    snapshot,
  };
}
