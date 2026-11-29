import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientError, createClient, follow } from "./client";
import type { TimelinePage } from "./v2";

// A server restarting (or a gateway in front of it) answers 503 with `details.reason` `server_unavailable` and a
// Retry-After until it is back, which takes a minute or more. A read, follow()'s too, rides that out by time, up to about
// two minutes from the first such answer, never under the server's Retry-After; a write with an Idempotency-Key does too,
// and one without is sent once. Played on fake timers, so the 90 s restart takes no time.
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const RESTARTING = { error: { code: "unavailable", message: "The server cannot answer right now. Try again shortly.", retryable: true, details: { reason: "server_unavailable" } } };
const RUN = { run_id: "r1", status: "completed" };
const DONE = { run_id: "r1", status: "completed", state: "idle", reset: true, rows: [], drop: [], next_after: 1, unchanged: false, has_more: false, final: true } as unknown as TimelinePage;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A server that answers every request 503 `server_unavailable` with Retry-After 5 for `downMs` from its first request,
 *  then with `answer(url)`. `asked` lists each request: its method, URL, Idempotency-Key and when it came. */
function restarting(downMs: number, answer: (url: string) => Response, down: unknown = RESTARTING) {
  const asked: { method: string; url: string; key: string | null; at: number }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ method: init?.method ?? "GET", url: String(input), key: new Headers(init?.headers).get("idempotency-key"), at: Date.now() });
    return Date.now() - asked[0].at < downMs ? json(503, down, { "retry-after": "5" }) : answer(String(input));
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}
const gaps = (asked: { at: number }[]) => asked.slice(1).map((a, i) => a.at - asked[i].at);
/** `promise` settled once every timer it waits on has run. */
async function settled<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const out = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  return out;
}

describe("a server restarting", () => {
  it("a GET rides it out for 90 s: sent again by time, never under its Retry-After", async () => {
    const server = restarting(90_000, () => json(200, RUN));
    const got = await settled(createClient({ fetch: server.fetch }).getRun("r1"));
    expect(got.value).toEqual(RUN);
    expect(server.asked.length).toBeGreaterThan(10);
    expect(gaps(server.asked).every((gap) => gap >= 5_000)).toBe(true);
  });

  it("follow() reads through it, then follows the run to its end", async () => {
    const server = restarting(90_000, () => json(200, DONE));
    const got = await settled(follow(createClient({ fetch: server.fetch }), "r1", { onPage: () => {}, waitMs: 1, minDelayMs: 0 }));
    expect(got.value?.status).toBe("completed");
    expect(server.asked.at(-1)!.at - server.asked[0].at).toBeGreaterThanOrEqual(90_000);
    expect(gaps(server.asked).every((gap) => gap >= 5_000)).toBe(true);
  });

  it("a start with an Idempotency-Key rides it out under its key; a write without one is sent once and fails", async () => {
    const server = restarting(90_000, () => json(202, RUN));
    const v2 = createClient({ fetch: server.fetch });
    const once = await settled(v2.cancel("r1"));
    expect(once.error).toBeInstanceOf(ClientError);
    expect(once.error).toMatchObject({ status: 503, details: { reason: "server_unavailable" } });
    expect(server.asked.length).toBe(1);
    const started = await settled(v2.startRun("a1", { input: {} }, "k1"));
    expect(started.value?.run).toEqual(RUN);
    expect(server.asked.length).toBeGreaterThan(10);
    expect(server.asked.slice(1).every((a) => a.method === "POST" && a.key === "k1")).toBe(true);
  });

  it("past about two minutes, a GET fails with the server's 503", async () => {
    const server = restarting(600_000, () => json(200, RUN));
    const began = Date.now();
    const got = await settled(createClient({ fetch: server.fetch }).getRun("r1"));
    expect(got.error).toMatchObject({ status: 503, details: { reason: "server_unavailable" } });
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(110_000);
    expect(took).toBeLessThanOrEqual(130_000);
  });

  it("any other 503 is still the read's answer at once", async () => {
    const server = restarting(90_000, () => json(200, RUN), { error: { code: "unavailable", message: "Busy.", retryable: true } });
    const got = await settled(createClient({ fetch: server.fetch }).getRun("r1"));
    expect(got.error).toMatchObject({ status: 503 });
    expect(server.asked.length).toBe(1);
  });

  it("a wait that ends past the two minutes (the tab was suspended) sends nothing more: the server's 503 is the outcome", async () => {
    const server = restarting(600_000, () => json(200, RUN));
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      // The tab sleeps through the first wait: the clock is 200 s on when the wait ends.
      if (server.asked.length === 0) setTimeout(() => vi.setSystemTime(Date.now() + 200_000), 1);
      return server.fetch(input, init);
    }) as typeof globalThis.fetch;
    const got = await settled(createClient({ fetch }).getRun("r1"));
    expect(got.error).toMatchObject({ status: 503, details: { reason: "server_unavailable" } });
    expect(server.asked.length).toBe(1);
  });
});
