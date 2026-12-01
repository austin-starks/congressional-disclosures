import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_USER_AGENT, fetchWithRetry, readResponseBuffer } from "../sources/http";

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
    let capturedHeaders: Record<string, string> | undefined;
    globalThis.fetch = jest.fn(async (_url, init) => {
      capturedHeaders = init?.headers as Record<string, string> | undefined;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      await fetchWithRetry("https://example.test/ua", {}, { retries: 0 });
      expect(capturedHeaders?.["User-Agent"]).toBe(`congressional-disclosures/${pkg.version}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("stops reading a response after the configured byte limit", async () => {
    const response = new Response("four", { headers: { "content-length": "4" } });
    await expect(readResponseBuffer(response, 3)).rejects.toThrow("Response exceeded 3 bytes");
  });
});
