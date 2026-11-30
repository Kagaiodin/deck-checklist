// The one way the app talks to api.scryfall.com. It follows Scryfall's rate-limit rules
// (https://scryfall.com/docs/api/rate-limits): requests are paced per endpoint group and shared
// across every caller, a 429 pauses the group and is retried once, a request that never answers
// is given up so its group moves on, and successful GETs are cached in memory for 24 hours, as
// Scryfall asks.

const BASE = "https://api.scryfall.com";

/** Endpoints Scryfall limits to 2 requests/second. Everything else allows 10/second. */
const LIMITED_PATHS = ["/cards/search", "/cards/named", "/cards/random", "/cards/collection"];
type RateGroup = "limited" | "general";
const GAP_MS: Record<RateGroup, number> = { limited: 500, general: 100 };
/** How long Scryfall locks a client out after an HTTP 429. */
const LOCKOUT_MS = 30_000;
/** A request still unanswered after this long is aborted with a TimeoutError. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Scryfall asks clients to keep data at least this long. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Most GET responses kept; the oldest is dropped first. */
export const CACHE_LIMIT = 500;

/** What the user is told when Scryfall stays busy. */
export const SCRYFALL_BUSY_MESSAGE = "Scryfall is busy, try again shortly";

/** Scryfall refused a request twice with HTTP 429. */
export class ScryfallBusyError extends Error {
  constructor() {
    super(SCRYFALL_BUSY_MESSAGE);
    this.name = "ScryfallBusyError";
  }
}

/**
 * A Scryfall response with its JSON body already read (null when the body isn't JSON).
 * `T` is the body the caller expects when `ok`; an error response has Scryfall's error shape.
 */
export interface ScryfallResponse<T = unknown> {
  ok: boolean;
  status: number;
  body: T | null;
}

interface Lane {
  /** Settles when the request ahead of this one in the lane is finished. */
  tail: Promise<void>;
  /** Earliest time the next request in this lane may be sent. */
  nextAt: number;
}

let lanes: Record<RateGroup, Lane> = freshLanes();
/** Successful GET responses by path, oldest first (Map keeps insertion order). */
const cache = new Map<string, { res: ScryfallResponse; at: number }>();

function freshLanes(): Record<RateGroup, Lane> {
  return {
    limited: { tail: Promise.resolve(), nextAt: 0 },
    general: { tail: Promise.resolve(), nextAt: 0 },
  };
}

function groupOf(path: string): RateGroup {
  return LIMITED_PATHS.some(p => path.startsWith(p)) ? "limited" : "general";
}

function abortError(): DOMException {
  return new DOMException("The request was aborted.", "AbortError");
}

/** Settles with `p`, or rejects with an AbortError as soon as `signal` aborts. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return untilAborted(ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve(), signal);
}

/** The pause a 429 asks for: Retry-After when it's longer than the 30-second lockout. */
function pauseAfter(res: Response): number {
  const retryAfter = Number(res.headers.get("Retry-After"));
  return Number.isFinite(retryAfter) ? Math.max(LOCKOUT_MS, retryAfter * 1000) : LOCKOUT_MS;
}

/**
 * One fetch, aborted when the caller's `signal` aborts or after REQUEST_TIMEOUT_MS, so a request
 * that never answers can't hold its lane forever.
 */
async function send(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException("Scryfall didn't answer in time.", "TimeoutError")),
    REQUEST_TIMEOUT_MS,
  );
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Runs one request in its group's lane: after the one before it, and no sooner than the gap.
 * A 429 pauses the whole lane (in `nextAt`, so the pause outlives an aborted request), then the
 * request is retried once; a second 429 is a ScryfallBusyError.
 */
async function inLane<T>(
  group: RateGroup,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<ScryfallResponse<T>> {
  const lane = lanes[group];
  const prev = lane.tail;
  let release!: () => void;
  lane.tail = new Promise(r => { release = r; });
  try {
    // An aborted request leaves the queue at once and is never sent; the next one still waits
    // for the request ahead of it, since `release` only runs after `prev` has settled.
    await untilAborted(prev, signal);
    await wait(lane.nextAt - Date.now(), signal);
    lane.nextAt = Date.now() + GAP_MS[group];
    let res = await send(url, init, signal);
    if (res.status === 429) {
      lane.nextAt = Date.now() + pauseAfter(res);
      await wait(lane.nextAt - Date.now(), signal);
      lane.nextAt = Date.now() + GAP_MS[group];
      res = await send(url, init, signal);
      if (res.status === 429) {
        lane.nextAt = Date.now() + pauseAfter(res);
        throw new ScryfallBusyError();
      }
    }
    return await toScryfallResponse<T>(res);
  } finally {
    void prev.then(release);
  }
}

async function toScryfallResponse<T>(res: Response): Promise<ScryfallResponse<T>> {
  let body: T | null = null;
  try { body = (await res.json()) as T; } catch { /* not JSON */ }
  return { ok: res.ok, status: res.status, body };
}

/**
 * GET a Scryfall path such as `/cards/named?fuzzy=sol`; `T` is the body expected when `ok`.
 * Aborting `signal` drops a queued request or cancels one in flight.
 */
export async function scryfallGet<T = unknown>(
  path: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<ScryfallResponse<T>> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.res as ScryfallResponse<T>;
  const res = await inLane<T>(groupOf(path), BASE + path, { headers: { Accept: "application/json" } }, signal);
  if (res.ok) remember(path, res);
  return res;
}

function remember(path: string, res: ScryfallResponse): void {
  cache.delete(path);
  cache.set(path, { res, at: Date.now() });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/** POST a JSON payload to a Scryfall path such as `/cards/collection`; `T` is the body expected when `ok`. */
export function scryfallPost<T = unknown>(path: string, payload: unknown): Promise<ScryfallResponse<T>> {
  return inLane<T>(groupOf(path), BASE + path, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/** Forgets lane timing and cached responses (tests). */
export function resetScryfallClient(): void {
  lanes = freshLanes();
  cache.clear();
}
