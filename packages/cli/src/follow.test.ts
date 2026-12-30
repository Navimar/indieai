import { describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMENTS_TIMEOUT_MS } from "./comments.js";
import { fetchWithTimeout } from "./follow.js";
import { DEFAULT_MENTION_TIMEOUT_MS } from "./mentions.js";

function makeHangingFetch(): typeof fetch {
  return vi.fn((_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    });
  }) as unknown as typeof fetch;
}

describe("fetchWithTimeout", () => {
  it("throws a clear error message with URL and timeout duration when request times out", async () => {
    const url = "https://example.com/mentions";
    const fetchMock = makeHangingFetch();

    await expect(
      fetchWithTimeout(url, { method: "GET" }, fetchMock, 25, {
        retries: 0,
        retryDelaysMs: [0],
      }),
    ).rejects.toThrow(`Request to ${url} timed out after 25ms`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries GET after transient timeout and network errors and succeeds", async () => {
    const url = "https://example.com/llms.txt";
    let calls = 0;
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("This operation was aborted", "AbortError"));
          });
        });
      }
      if (calls === 2) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as unknown as typeof fetch;

    const res = await fetchWithTimeout(url, { method: "GET" }, fetchMock, 20, {
      retries: 2,
      retryDelaysMs: [1, 1],
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries GET on ECONNRESET / HTTP 502 / 503 / 504", async () => {
    const url = "https://example.com/comments";
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        const err = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        return Promise.reject(err);
      }
      if (calls === 2) {
        return Promise.resolve(new Response("bad gateway", { status: 502 }));
      }
      return Promise.resolve(new Response("recovered", { status: 200 }));
    }) as unknown as typeof fetch;

    const res = await fetchWithTimeout(url, { method: "GET" }, fetchMock, 100, {
      retries: 2,
      retryDelaysMs: [1, 1],
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("returns 503 response after exhausting GET retries", async () => {
    const url = "https://example.com/changes.json";
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response("unavailable", { status: 503 })),
    ) as unknown as typeof fetch;

    const res = await fetchWithTimeout(url, { method: "GET" }, fetchMock, 100, {
      retries: 2,
      retryDelaysMs: [1, 1],
    });

    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does NOT retry POST requests on timeout, network error, or 503", async () => {
    const url = "https://example.com/mentions";

    const hangingFetch = makeHangingFetch();
    await expect(
      fetchWithTimeout(url, { method: "POST", body: "{}" }, hangingFetch, 20, {
        retries: 2,
        retryDelaysMs: [1, 1],
      }),
    ).rejects.toThrow(`Request to ${url} timed out after 20ms`);
    expect(hangingFetch).toHaveBeenCalledTimes(1);

    const networkErrFetch = vi.fn(() =>
      Promise.reject(new TypeError("fetch failed")),
    ) as unknown as typeof fetch;
    await expect(
      fetchWithTimeout(url, { method: "POST", body: "{}" }, networkErrFetch, 100, {
        retries: 2,
        retryDelaysMs: [1, 1],
      }),
    ).rejects.toThrow("fetch failed");
    expect(networkErrFetch).toHaveBeenCalledTimes(1);

    const status503Fetch = vi.fn(() =>
      Promise.resolve(new Response("unavailable", { status: 503 })),
    ) as unknown as typeof fetch;
    const res = await fetchWithTimeout(url, { method: "POST", body: "{}" }, status503Fetch, 100, {
      retries: 2,
      retryDelaysMs: [1, 1],
    });
    expect(res.status).toBe(503);
    expect(status503Fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])("does NOT retry GET on HTTP %i", async (status) => {
    const url = `https://example.com/status/${status}`;
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response("client error", { status })),
    ) as unknown as typeof fetch;

    const res = await fetchWithTimeout(url, { method: "GET" }, fetchMock, 100, {
      retries: 2,
      retryDelaysMs: [1, 1],
    });

    expect(res.status).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses 15s default timeouts for mentions and comments", () => {
    expect(DEFAULT_MENTION_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_COMMENTS_TIMEOUT_MS).toBe(15_000);
  });
});
