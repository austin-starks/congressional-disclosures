import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fetchHouseIndexZip, fetchHousePtrPdf, HOUSE_INDEX_ZIP_MAX_BYTES, HOUSE_PTR_PDF_MAX_BYTES } from "../sources/house";
import {
  computeRetryDelayMs,
  DEFAULT_USER_AGENT,
  fetchBuffer,
  fetchWithRetry,
  parseRetryAfterMs,
  readResponseBuffer,
} from "../sources/http";

describe("official-source HTTP client", () => {
  test("accepts an explicitly allowed redirect status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => new Response(null, {
      status: 302,
      headers: { location: "/search/" },
    })) as typeof fetch;
    try {
      const response = await fetchWithRetry("https://example.test/agreement", {
        method: "POST",
        redirect: "manual",
      }, { acceptedStatuses: [302], retries: 0 });
      expect(response.status).toBe(302);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("still rejects an unapproved redirect status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => new Response(null, { status: 302 })) as typeof fetch;
    try {
      await expect(fetchWithRetry("https://example.test/agreement", {
        method: "POST",
        redirect: "manual",
      }, { retries: 0 })).rejects.toThrow(/302/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("fails immediately without retrying on 404 and other non-retryable 4xx responses", async () => {
    const originalFetch = globalThis.fetch;
    for (const status of [400, 403, 404]) {
      const mockFetch = jest.fn(async () => new Response("nope", { status, statusText: "Client Error" }));
      globalThis.fetch = mockFetch as typeof fetch;
      try {
        await expect(
          fetchWithRetry(`https://example.test/${status}`, {}, { retries: 4, retryDelayMs: 1 })
        ).rejects.toThrow(new RegExp(`^${status} `));
        expect(mockFetch).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  });

  test("retries transient 408, 429, and 5xx responses", async () => {
    const originalFetch = globalThis.fetch;
    const statuses = [408, 429, 503];
    let attempt = 0;
    const mockFetch = jest.fn(async () => {
      const status = statuses[attempt++];
      return status !== undefined
        ? new Response("retry", { status, statusText: "Transient" })
        : new Response("ok", { status: 200 });
    });
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      const response = await fetchWithRetry("https://example.test/transient", {}, { retries: 4, retryDelayMs: 1 });
      expect(response.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(4);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("sends a User-Agent matching the current package version", async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version: string };
    expect(DEFAULT_USER_AGENT).toBe(`congressional-disclosures/${pkg.version}`);

    const originalFetch = globalThis.fetch;
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = jest.fn(async (_url, init) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      await fetchWithRetry("https://example.test/ua", {}, { retries: 0 });
      expect(capturedHeaders?.get("User-Agent")).toBe(`congressional-disclosures/${pkg.version}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("merges Headers instances from options.headers and init.headers properly", async () => {
    const originalFetch = globalThis.fetch;
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = jest.fn(async (_url, init) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      await fetchWithRetry(
        "https://example.test/headers",
        { headers: new Headers({ "X-Init": "from-init", "X-Shared": "init-wins" }) },
        { retries: 0, headers: new Headers({ "X-Option": "from-option", "X-Shared": "option-loses" }) },
      );
      expect(capturedHeaders?.get("User-Agent")).toBe(DEFAULT_USER_AGENT);
      expect(capturedHeaders?.get("X-Option")).toBe("from-option");
      expect(capturedHeaders?.get("X-Init")).toBe("from-init");
      expect(capturedHeaders?.get("X-Shared")).toBe("init-wins");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("caps exponential retry backoff delay and rejects invalid retry budgets", async () => {
    expect(computeRetryDelayMs(500, 30)).toBeLessThanOrEqual(60_000);
    expect(computeRetryDelayMs(500, 1000)).toBeLessThanOrEqual(60_000);
    expect(computeRetryDelayMs(500, 0, 999_999)).toBe(60_000);

    const originalFetch = globalThis.fetch;
    const mockFetch = jest.fn(async () => { throw new Error("unexpected fetch"); });
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      for (const badRetries of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(fetchWithRetry("https://example.test/bad", {}, { retries: badRetries }))
          .rejects.toThrow(/non-negative integer/);
        await expect(fetchBuffer("https://example.test/bad", { retries: badRetries }))
          .rejects.toThrow(/non-negative integer/);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("fetchBuffer retries mid-body resets while failing immediately on oversized responses", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        const failingStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.error(new Error("ECONNRESET mid-body"));
          },
        });
        return new Response(failingStream, { status: 200 });
      }
      return new Response("recovered-payload", { status: 200 });
    }) as typeof fetch;
    try {
      const buffer = await fetchBuffer("https://example.test/body-reset", { retries: 2, retryDelayMs: 1 });
      expect(buffer.toString("utf8")).toBe("recovered-payload");
      expect(calls).toBe(2);

      const oversizedFetch = jest.fn(async () => new Response("too-big", {
        status: 200,
        headers: { "content-length": "100" },
      }));
      globalThis.fetch = oversizedFetch as typeof fetch;
      await expect(fetchBuffer("https://example.test/oversized", { retries: 3, retryDelayMs: 1, maxBytes: 10 }))
        .rejects.toThrow("Response exceeded 10 bytes");
      expect(oversizedFetch).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("stops reading a response after the configured byte limit", async () => {
    const response = new Response("four", { headers: { "content-length": "4" } });
    await expect(readResponseBuffer(response, 3)).rejects.toThrow("Response exceeded 3 bytes");
  });

  test("preserves and respects caller AbortSignal without retrying", async () => {
    const originalFetch = globalThis.fetch;
    const controller = new AbortController();
    const mockFetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return new Response("ok", { status: 200 });
    });
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      controller.abort();
      await expect(
        fetchWithRetry("https://example.test/aborted", { signal: controller.signal }, { retries: 3, retryDelayMs: 1 })
      ).rejects.toThrow(/Aborted/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("parses Retry-After seconds and HTTP-date values and caps excessive delays", () => {
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("999999", 60_000)).toBe(60_000);
    expect(parseRetryAfterMs(new Date(Date.now() + 5_000).toUTCString())).toBeGreaterThan(0);
    expect(parseRetryAfterMs("not-a-date")).toBeNull();
  });

  test("enforces size caps on House index ZIP and PTR PDF downloads", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: unknown) => {
      const limit = String(url).endsWith(".zip") ? HOUSE_INDEX_ZIP_MAX_BYTES : HOUSE_PTR_PDF_MAX_BYTES;
      return new Response("x", {
        status: 200,
        headers: { "content-length": String(limit + 1) },
      });
    }) as typeof fetch;
    try {
      await expect(fetchHouseIndexZip(2026)).rejects.toThrow(`Response exceeded ${HOUSE_INDEX_ZIP_MAX_BYTES} bytes`);
      await expect(fetchHousePtrPdf(2026, "20018253")).rejects.toThrow(`Response exceeded ${HOUSE_PTR_PDF_MAX_BYTES} bytes`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
