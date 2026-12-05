import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  datasetDownloadPlan,
  downloadCongressionalDataset,
  parseCongressionalDatasetSnapshot,
} from "../dataset";

function snapshotFor(content: Buffer, path = "data/political_trade_events/2026.parquet"): Record<string, unknown> {
  return {
    schemaVersion: 1,
    dataset: "austin-starks/congressional-stock-trades",
    generatedAt: "2026-09-20T00:00:00.000Z",
    totals: { filings: 1, trades: 1, events: 1, failedFilings: 0 },
    tables: {
      political_trade_events: {
        rows: 1,
        years: [2026],
        manifests: [{
          year: 2026,
          files: [{
            publicPath: path,
            size: content.length,
            sha256: createHash("sha256").update(content).digest("hex"),
          }],
        }],
      },
    },
  };
}

describe("public dataset download", () => {
  test("downloads, verifies, and reuses a published file", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-"));
    const content = Buffer.from("parquet fixture");
    const snapshot = snapshotFor(content);
    const fetcher = jest.fn(async (url: string) => {
      if (url.endsWith("snapshot.json")) return new Response(JSON.stringify(snapshot));
      return new Response(content);
    });

    const first = await downloadCongressionalDataset({ destination, fetcher });
    expect(first.downloadedFiles).toBe(1);
    expect(await readFile(join(destination, "data/political_trade_events/2026.parquet"))).toEqual(content);
    expect(JSON.parse(await readFile(join(destination, "snapshot.json"), "utf8"))).toEqual(snapshot);

    const second = await downloadCongressionalDataset({ destination, fetcher });
    expect(second.downloadedFiles).toBe(0);
    expect(second.reusedFiles).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("rejects a checksum mismatch without publishing the snapshot", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-"));
    const expected = Buffer.from("expected");
    const snapshot = snapshotFor(expected);
    const fetcher = async (url: string): Promise<Response> => url.endsWith("snapshot.json")
      ? new Response(JSON.stringify(snapshot))
      : new Response("corrupt!");

    await expect(downloadCongressionalDataset({ destination, fetcher })).rejects.toThrow(/checksum mismatch/);
    await expect(readFile(join(destination, "snapshot.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects unsafe paths from a remote manifest", () => {
    expect(() => parseCongressionalDatasetSnapshot(snapshotFor(Buffer.from("x"), "../outside.parquet")))
      .toThrow(/safe dataset path/);
  });

  test("reports whether the destination has enough space", () => {
    const files = [{ publicPath: "data/a.parquet", size: 100, sha256: "a".repeat(64) }];
    expect(datasetDownloadPlan("/tmp/data", files, 99).enoughSpace).toBe(false);
    expect(datasetDownloadPlan("/tmp/data", files, 100).enoughSpace).toBe(true);
  });

  test("retries transient 429/503 responses and leaves no partial temp files", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-retry-"));
    const content = Buffer.from("parquet fixture");
    const snapshot = snapshotFor(content);
    let fileAttempts = 0;
    const fetcher = jest.fn(async (url: string) => {
      if (url.endsWith("snapshot.json")) return new Response(JSON.stringify(snapshot));
      fileAttempts += 1;
      if (fileAttempts === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      if (fileAttempts === 2) return new Response("unavailable", { status: 503 });
      return new Response(content);
    });

    const result = await downloadCongressionalDataset({ destination, fetcher, retryDelayMs: 1 });
    expect(result.downloadedFiles).toBe(1);
    expect(fileAttempts).toBe(3);
    const rootEntries = await readdir(destination);
    expect(rootEntries.some((entry) => entry.includes(".partial-"))).toBe(false);
    const dataEntries = await readdir(join(destination, "data/political_trade_events"));
    expect(dataEntries).toEqual(["2026.parquet"]);
  });

  test("fails immediately without retrying on 404 responses", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-404-"));
    const fetcher = jest.fn(async () => new Response("missing", { status: 404, statusText: "Not Found" }));
    await expect(downloadCongressionalDataset({ destination, fetcher, retries: 3, retryDelayMs: 1 }))
      .rejects.toThrow(/404/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("aborts the underlying signal and retries a stalled response stream after the inactivity timeout", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-stall-"));
    const content = Buffer.from("recovered parquet");
    const snapshot = snapshotFor(content);
    let fileAttempts = 0;
    const stalledSignals: AbortSignal[] = [];
    const fetcher = jest.fn(async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.endsWith("snapshot.json")) return new Response(JSON.stringify(snapshot));
      fileAttempts += 1;
      if (fileAttempts === 1) {
        if (init?.signal) stalledSignals.push(init.signal);
        const stalledStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
        });
        return new Response(stalledStream, { status: 200 });
      }
      return new Response(content);
    });

    const result = await downloadCongressionalDataset({
      destination,
      fetcher,
      timeoutMs: 30,
      retries: 2,
      retryDelayMs: 1,
    });
    expect(result.downloadedFiles).toBe(1);
    expect(fileAttempts).toBe(2);
    expect(stalledSignals).toHaveLength(1);
    expect(stalledSignals[0]?.aborted).toBe(true);
    expect(await readFile(join(destination, "data/political_trade_events/2026.parquet"))).toEqual(content);
  });

  test("allows a steadily progressing stream whose total wall time exceeds timeoutMs to finish", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-slow-stream-"));
    const chunks = [
      Buffer.from("chunk-1-"),
      Buffer.from("chunk-2-"),
      Buffer.from("chunk-3-"),
      Buffer.from("chunk-4-"),
      Buffer.from("chunk-5"),
    ];
    const content = Buffer.concat(chunks);
    const snapshot = snapshotFor(content);
    let fileSignal: AbortSignal | undefined;
    const fetcher = jest.fn(async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.endsWith("snapshot.json")) return new Response(JSON.stringify(snapshot));
      fileSignal = init?.signal;
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          if (init?.signal?.aborted) {
            streamController.error(new Error("aborted"));
            return;
          }
          if (index >= chunks.length) {
            streamController.close();
            return;
          }
          await new Promise<void>((resolveDelay, rejectDelay) => {
            const onAbort = () => {
              clearTimeout(timer);
              rejectDelay(new Error("aborted"));
            };
            const timer = setTimeout(() => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolveDelay();
            }, 20);
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
          streamController.enqueue(new Uint8Array(chunks[index]!));
          index += 1;
        },
      });
      return new Response(body, { status: 200 });
    });

    // 5 chunks * 20ms (~100ms total wall time) > 45ms inactivity timeout.
    const result = await downloadCongressionalDataset({
      destination,
      fetcher,
      timeoutMs: 45,
      retries: 0,
      retryDelayMs: 1,
    });
    expect(result.downloadedFiles).toBe(1);
    expect(fileSignal?.aborted).toBe(false);
    expect(await readFile(join(destination, "data/political_trade_events/2026.parquet"))).toEqual(content);
  });

  test("rejects invalid retry budgets before fetching", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-bad-retries-"));
    const fetcher = jest.fn(async () => { throw new Error("unexpected fetch"); });
    for (const badRetries of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(downloadCongressionalDataset({ destination, fetcher, retries: badRetries }))
        .rejects.toThrow(/non-negative integer/);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("rejects Object.prototype property names as unknown tables", async () => {
    const destination = await mkdtemp(join(tmpdir(), "congressional-dataset-proto-"));
    const content = Buffer.from("parquet fixture");
    const snapshot = snapshotFor(content);
    const fetcher = jest.fn(async () => new Response(JSON.stringify(snapshot)));
    for (const table of ["toString", "constructor", "valueOf", "__proto__"]) {
      await expect(downloadCongressionalDataset({ destination, fetcher, table }))
        .rejects.toThrow(new RegExp(`Unknown table ${table}`));
    }
  });
});
