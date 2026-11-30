import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { scryfallGet, scryfallPost, ScryfallBusyError, CACHE_LIMIT, REQUEST_TIMEOUT_MS } from "../scryfallClient";

const ok = (body: unknown = {}) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body }) as Response;

const tooMany = (retryAfter?: string) => ({
  ok: false, status: 429, headers: new Headers(retryAfter ? { "Retry-After": retryAfter } : {}), json: async () => ({}),
}) as Response;

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => ok());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Times (ms since the test started) at which each fetch call was made. */
function recordSendTimes(): number[] {
  const start = Date.now();
  const times: number[] = [];
  fetchMock.mockImplementation(async () => { times.push(Date.now() - start); return ok(); });
  return times;
}

describe("pacing", () => {
  it("spaces /cards/collection requests from different callers 500ms apart", async () => {
    const times = recordSendTimes();
    const a = scryfallPost("/cards/collection", { identifiers: [] });
    const b = scryfallPost("/cards/collection", { identifiers: [] });
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([a, b]);
    expect(times).toEqual([0, 500]);
  });

  it("spaces autocomplete requests 100ms apart", async () => {
    const times = recordSendTimes();
    const a = scryfallGet("/cards/autocomplete?q=sol");
    const b = scryfallGet("/cards/autocomplete?q=ring");
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([a, b]);
    expect(times).toEqual([0, 100]);
  });

  it("doesn't hold an autocomplete request behind a queued collection request", async () => {
    const times = recordSendTimes();
    const a = scryfallPost("/cards/collection", { identifiers: [] });
    const b = scryfallPost("/cards/collection", { identifiers: [] });
    const c = scryfallGet("/cards/autocomplete?q=sol");
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([a, b, c]);
    expect(times).toEqual([0, 0, 500]);
  });
});

describe("HTTP 429", () => {
  /** Answers each call with the next response in the list, recording when it was sent. */
  function respondWith(...responses: Response[]): number[] {
    const start = Date.now();
    const times: number[] = [];
    fetchMock.mockImplementation(async () => { times.push(Date.now() - start); return responses.shift() ?? ok(); });
    return times;
  }

  it("waits 30 seconds and retries once", async () => {
    const times = respondWith(tooMany(), ok({ data: 1 }));
    const res = scryfallPost("/cards/collection", { identifiers: [] });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await res).toMatchObject({ ok: true, body: { data: 1 } });
    expect(times).toEqual([0, 30_000]);
  });

  it("waits for Retry-After when it is longer than 30 seconds", async () => {
    const times = respondWith(tooMany("45"), ok());
    const res = scryfallGet("/cards/autocomplete?q=sol");
    await vi.advanceTimersByTimeAsync(45_000);
    await res;
    expect(times).toEqual([0, 45_000]);
  });

  it("gives up with a busy error when the retry is also refused", async () => {
    respondWith(tooMany(), tooMany());
    const res = scryfallPost("/cards/collection", { identifiers: [] });
    const settled = expect(res).rejects.toThrow(ScryfallBusyError);
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
    await expect(res).rejects.toThrow("Scryfall is busy, try again shortly");
  });

  it("holds the rest of the group until the pause is over", async () => {
    const times = respondWith(tooMany(), ok(), ok());
    const a = scryfallPost("/cards/collection", { identifiers: [] });
    const b = scryfallGet("/cards/named?fuzzy=sol");
    await vi.advanceTimersByTimeAsync(31_000);
    await Promise.all([a, b]);
    expect(times).toEqual([0, 30_000, 30_500]);
  });
});

describe("GET cache", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("answers a repeat GET from the cache without a request", async () => {
    fetchMock.mockResolvedValueOnce(ok({ data: ["Sol Ring"] }));
    await scryfallGet("/cards/autocomplete?q=sol");
    const again = await scryfallGet("/cards/autocomplete?q=sol");
    expect(again).toMatchObject({ ok: true, body: { data: ["Sol Ring"] } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks Scryfall again once the entry is a day old", async () => {
    await scryfallGet("/cards/autocomplete?q=sol");
    vi.advanceTimersByTime(DAY + 1);
    await scryfallGet("/cards/autocomplete?q=sol");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("doesn't cache a failed GET", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, headers: new Headers(), json: async () => ({}) } as Response);
    await scryfallGet("/cards/named?fuzzy=sol");
    await vi.advanceTimersByTimeAsync(500);
    await scryfallGet("/cards/named?fuzzy=sol");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("doesn't cache POSTs", async () => {
    const a = scryfallPost("/cards/collection", { identifiers: [] });
    await vi.advanceTimersByTimeAsync(500);
    await a;
    await scryfallPost("/cards/collection", { identifiers: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops the oldest entry once it holds CACHE_LIMIT entries", async () => {
    for (let i = 0; i <= CACHE_LIMIT; i++) {
      const p = scryfallGet(`/cards/autocomplete?q=card${i}`);
      await vi.advanceTimersByTimeAsync(100);
      await p;
    }
    fetchMock.mockClear();
    const newest = scryfallGet(`/cards/autocomplete?q=card${CACHE_LIMIT}`);
    const oldest = scryfallGet("/cards/autocomplete?q=card0");
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([newest, oldest]);
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(["https://api.scryfall.com/cards/autocomplete?q=card0"]);
  });
});

describe("abort", () => {
  it("drops a queued request that is aborted before its turn", async () => {
    const first = scryfallGet("/cards/autocomplete?q=sol");
    const ctrl = new AbortController();
    const second = scryfallGet("/cards/autocomplete?q=ring", { signal: ctrl.signal });
    const settled = expect(second).rejects.toMatchObject({ name: "AbortError" });
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(200);
    await first;
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a request in flight when its signal aborts", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const ctrl = new AbortController();
    const req = scryfallGet("/cards/autocomplete?q=sol", { signal: ctrl.signal });
    const settled = expect(req).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    ctrl.abort();
    await settled;
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
  });

  it("lets the next request go once an aborted one is dropped", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(scryfallGet("/cards/autocomplete?q=sol", { signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    await scryfallGet("/cards/autocomplete?q=ring");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("a stuck group", () => {
  it("keeps the group paused when the request waiting out a 429 is aborted", async () => {
    const start = Date.now();
    const times: number[] = [];
    const responses = [tooMany()];
    fetchMock.mockImplementation(async () => { times.push(Date.now() - start); return responses.shift() ?? ok(); });
    const ctrl = new AbortController();
    const first = scryfallGet("/cards/search?q=sol", { signal: ctrl.signal });
    const firstSettled = expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0); // the 429 lands; the pause starts
    const second = scryfallGet("/cards/named?fuzzy=sol");
    ctrl.abort();
    await firstSettled;
    await vi.advanceTimersByTimeAsync(31_000);
    await second;
    expect(times).toEqual([0, 30_000]);
  });

  it("gives up on a request that never answers, so the group moves on", async () => {
    const start = Date.now();
    const times: number[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      times.push(Date.now() - start);
      if (times.length > 1) return Promise.resolve(ok());
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    const hung = scryfallPost("/cards/collection", { identifiers: [] });
    const hungSettled = expect(hung).rejects.toMatchObject({ name: "TimeoutError" });
    const next = scryfallPost("/cards/collection", { identifiers: [] });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 500);
    await hungSettled;
    await next;
    expect(times).toEqual([0, REQUEST_TIMEOUT_MS]);
  });
});

describe("double 429 on a GET", () => {
  it("isn't cached", async () => {
    fetchMock.mockResolvedValueOnce(tooMany()).mockResolvedValueOnce(tooMany());
    const first = scryfallGet("/cards/autocomplete?q=sol");
    const settled = expect(first).rejects.toThrow(ScryfallBusyError);
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
    const again = scryfallGet("/cards/autocomplete?q=sol");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await again).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
