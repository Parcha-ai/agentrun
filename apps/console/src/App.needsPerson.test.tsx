import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ANALYTICS } from "@/components/AgentAnalytics.sample";
import { stateWords } from "@/lib/runState";
import type { Run } from "@/lib/v2";

// Mission Control's Needs you lists what GET /v2/runs?scope=needs_person says needs a person: read by its cursor, five
// pages at most, a hundred listed rows at most. A server of an earlier build refuses the scope, and the three lists by
// status are read instead.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); location.hash = ""; });
vi.setConfig({ testTimeout: 40_000 });

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** A run that started `started` ms ago and, when it has ended, ended a minute later. */
const run = (id: string, started: number, extra: object): Run => ({ run_id: id, agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", title: `Run ${id}`, status: "completed", state: "idle", created_at: ago(started), ended_at: ago(started - 60_000), result: null, error: null, cost: null, archived_at: null, ...extra }) as unknown as Run;
const missed = (id: string, started: number) => run(id, started, { wake_missed: { at: ago(started - HOUR / 2), reason: "wakes_off" } });
const failure = (id: string, started: number) => run(id, started, { status: "failed", error: { code: "run_failed", message: `boom ${id}`, retryable: false } });
const failures = (n: number, started: number, prefix: string) => Array.from({ length: n }, (_, i) => failure(`${prefix}${i}`, started + i * 1000));
const question = (id: string, started: number) => run(id, started, { status: "input_required", state: "waiting", ended_at: null, pending: { kind: "question", question: `Which city, ${id}?`, asked_at: ago(started) } });

type Page = { runs: Run[]; next_cursor: string | null; wake_unreadable?: string[] };
type Server = {
  runs: Run[];
  /** An earlier build: it refuses the scope. */
  older?: boolean;
  /** It knows `failed_since`: the scope leaves out the failed runs that ended before it. Otherwise it reads past it. */
  knowsFailedSince?: boolean;
  version?: string;
  /** The read of the runs that ask, by status, fails. */
  questionsFail?: boolean;
  /** The answer to the scope read at `cursor`, in place of the one made of `runs`. */
  scope?: (cursor: string | null) => Page | Response;
  asked: URLSearchParams[];
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const STATS = {
  agents: 1, runs: { total: 700, active: 0, needs_input: 0, failed: 0, status_unknown: 0, needs_review: 0 },
  per_agent: [{ agent_id: "calc", name: "Calculator", runs: 700 }], cost: { usd: null, basis: null, unknown_runs: 700 }, archived: { agents: 0, runs: 0 }, analytics: ANALYTICS,
};
const newestFirst = (runs: Run[]) => [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
const paged = (runs: Run[], cursor: string | null, limit: number): Page => {
  const at = Number(cursor ?? 0);
  return { runs: runs.slice(at, at + limit), next_cursor: at + limit < runs.length ? String(at + limit) : null };
};
/** What the server's scope holds: not a run a wake still opens, nor one a person stopped, nor a completed one with
 *  nothing missed and nothing to review. */
const inScope = (r: Run) => {
  const x = r as Run & { wake?: unknown; wake_missed?: unknown };
  if (x.wake || (x.pending?.kind === "stopped" && !x.pending.broke_off && !x.pending.reason)) return false;
  return x.status === "completed" ? !!(x.wake_missed || x.review) : ["failed", "paused", "input_required"].includes(x.status);
};
/** A failed run that ended before `since`. */
const endedBefore = (r: Run, since: string | null) => since !== null && r.status === "failed" && Date.parse(r.ended_at ?? r.created_at) < Date.parse(since);

function serve(server: Server) {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(url, "http://serve.test");
    if (u.pathname === "/v2/auth/session") return json(200, { password_set: true, signed_in: true });
    if (u.pathname === "/v2/capabilities") return json(200, { server: { name: "serve", version: server.version ?? "1.0.0" }, models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
    if (u.pathname === "/v2/health") return json(200, { status: "ok" });
    if (u.pathname === "/v2/stats") return json(200, STATS);
    if (u.pathname === "/v2/agents") return json(200, { agents: [], next_cursor: null });
    if (u.pathname === "/v2/runs") {
      server.asked.push(u.searchParams);
      const scope = u.searchParams.get("scope"), status = u.searchParams.get("status");
      const cursor = u.searchParams.get("cursor"), limit = Number(u.searchParams.get("limit"));
      if (scope) {
        if (server.older) return json(400, { error: { code: "bad_request", message: "scope is active or review", retryable: false } });
        const answer = server.scope?.(cursor) ?? paged(newestFirst(server.runs.filter((r) => inScope(r) && !(server.knowsFailedSince && endedBefore(r, u.searchParams.get("failed_since"))))), cursor, limit);
        return answer instanceof Response ? answer : json(200, { ...answer, scope, observed_at: ago(0) });
      }
      if (server.questionsFail && status === "input_required") return json(500, { error: { code: "internal", message: "The store could not be read.", retryable: false } });
      return json(200, paged(newestFirst(server.runs.filter((r) => !status || r.status === status)), cursor, limit));
    }
    return json(404, { error: { code: "not_found", message: `no route ${u.pathname}`, retryable: false } });
  });
}
function open(server: Server) {
  serve(server);
  location.hash = "#/";
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(App)));
  return host;
}
const wait = async (ok: () => boolean, what: string, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(ok(), what).toBe(true);
};
/** `ms` of the page's clock, for its 10 s between rounds. */
const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) await act(async () => { await vi.advanceTimersByTimeAsync(100); }); };
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });

const strip = (host: HTMLElement) => host.querySelector<HTMLElement>('section[aria-label="Needs you"]');
const heading = (host: HTMLElement) => strip(host)?.querySelector("h2")?.textContent;
const cards = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-asking] > li")].map((li) => li.dataset.run);
const failedHead = (host: HTMLElement) => [...(strip(host)?.querySelectorAll("p > span:first-child") ?? [])].find((s) => /^Failed/.test(s.textContent ?? ""))?.textContent;
const tileOf = (host: HTMLElement, label: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("p")?.textContent === label);
const tile = (host: HTMLElement, label: string) => tileOf(host, label)?.querySelectorAll("p")[1]?.textContent;
const lineOf = (host: HTMLElement, start: string) => [...(strip(host)?.querySelectorAll("p") ?? [])].find((p) => p.textContent?.startsWith(start));
/** A run that would be listed was left out. */
const moreLine = (host: HTMLElement) => lineOf(host, "More runs need you than are listed here.");
/** The server has more than was read, and nothing read was left out. */
const olderLine = (host: HTMLElement) => lineOf(host, "Older runs may need you too. They weren't checked.");
const scopeAsks = (server: Server) => server.asked.filter((q) => q.has("scope"));
const statusAsks = (server: Server, status: string) => server.asked.filter((q) => q.get("status") === status);

describe("Mission Control's Needs you, from the server's needs_person scope", () => {
  it("lists a completed run whose wake was missed, and one to review, in the words their pages use", async () => {
    const lost = missed("lost", 3 * DAY);
    const reviewed = run("reviewed", 2 * DAY, { kind: "workflow", review: { reason: "The totals don't add up." } });
    const server: Server = { runs: [lost, reviewed], asked: [] };
    const host = open(server);
    await wait(() => cards(host).length === 2, "both completed runs");
    expect(cards(host)).toEqual(["reviewed", "lost"]);
    const card = host.querySelector('[data-run="lost"]')!;
    expect(card.textContent).toContain(stateWords(lost));
    expect(card.textContent).toContain("It couldn't be woken at");
    expect(host.querySelector('[data-run="reviewed"]')!.textContent).toContain("The totals don't add up.");
    expect(heading(host)).toBe("Needs you · 2");
    expect(strip(host)!.textContent).not.toContain("Failed");
    expect(tile(host, "Needs input")).toBe("2");
    // No list by status holds them.
    expect(tileOf(host, "Needs input")!.querySelector("a")).toBeNull();
    // One read decides: no list by status beside it.
    for (const status of ["input_required", "failed", "paused"]) expect(statusAsks(server, status), status).toHaveLength(0);
    const asked = scopeAsks(server)[0]!;
    expect(asked.toString()).toBe(`scope=needs_person&limit=100&${new URLSearchParams({ failed_since: asked.get("failed_since") ?? "" })}`);
  });

  it("sends every page of a round the same failed_since, 24 hours before the round began, and the next round a later one", async () => {
    fakeTimers();
    const began = Date.parse("2026-11-03T16:20:00.250Z");
    let clock = began;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    // The clock moves on with each page read, and with nothing else.
    const server: Server = { runs: [], asked: [], scope: (cursor) => { clock += 1000; return { runs: [], next_cursor: cursor === null ? "a" : cursor === "a" ? "b" : null }; } };
    open(server);
    for (let i = 0; i < 300 && scopeAsks(server).length < 6; i++) await tick(100);
    const asks = scopeAsks(server).slice(0, 6);
    expect(asks.map((q) => q.get("cursor"))).toEqual([null, "a", "b", null, "a", "b"]);
    const first = "2026-11-02T16:20:00.250Z", next = "2026-11-02T16:20:03.250Z";
    expect(asks.map((q) => q.get("failed_since"))).toEqual([first, first, first, next, next, next]);
  });

  it("reads one page from a server that leaves last week's failures out, and claims every count", async () => {
    const server: Server = { runs: [...failures(600, 7 * DAY, "old"), question("q", 9 * DAY)], knowsFailedSince: true, asked: [] };
    const host = open(server);
    await wait(() => cards(host).includes("q"), "the question behind last week's failures");
    expect(scopeAsks(server).map((q) => q.get("cursor"))).toEqual([null]);
    expect(olderLine(host)).toBeUndefined();
    expect(moreLine(host)).toBeUndefined();
    expect(heading(host)).toBe("Needs you · 1");
    expect(tile(host, "Needs input")).toBe("1");
    expect(tile(host, "Failed · last 24 h")).toBe("0");
  });

  it("leaves failures past a day out itself, from a server that reads past failed_since", async () => {
    const server: Server = { runs: [...failures(2, HOUR, "f"), ...failures(3, 2 * DAY, "old"), question("q", 3 * DAY)], asked: [] };
    const host = open(server);
    await wait(() => cards(host).includes("q") && !!failedHead(host), "the question and today's failures");
    expect(failedHead(host)).toBe("Failed in the last 24 h · 2");
    expect(heading(host)).toBe("Needs you · 3");
    expect(strip(host)!.textContent).not.toContain("Run old");
    expect(strip(host)!.querySelector('[role="alert"]')).toBeNull();
  });

  it("lists neither a run asleep with a wake to come nor one its person stopped", async () => {
    const asleep = run("asleep", HOUR, { wake: { trigger_id: "t", why: "look again", at: "2099-01-01T09:00:00Z" } });
    const stopped = run("stopped", HOUR, { status: "input_required", ended_at: null, pending: { kind: "stopped" } });
    const lost = missed("lost", 2 * HOUR);
    const host = open({ runs: [], scope: () => ({ runs: [asleep, stopped, lost], next_cursor: null }), asked: [] });
    await wait(() => cards(host).includes("lost"), "the run whose wake was missed");
    expect(cards(host)).toEqual(["lost"]);
    expect(heading(host)).toBe("Needs you · 1");
  });

  it("follows the cursor of an empty page", async () => {
    const lost = missed("lost", HOUR);
    const server: Server = { runs: [], scope: (cursor) => (cursor ? { runs: [lost], next_cursor: null } : { runs: [], next_cursor: "next" }), asked: [] };
    const host = open(server);
    await wait(() => cards(host).includes("lost"), "the run on the second page");
    expect(scopeAsks(server).map((q) => q.get("cursor"))).toEqual([null, "next"]);
    expect(moreLine(host)).toBeUndefined();
    expect(heading(host)).toBe("Needs you · 1");
  });

  it("reads past 150 failures of last week to a completed run whose wake was missed", async () => {
    const server: Server = { runs: [...failures(150, 7 * DAY, "old"), missed("lost", 8 * DAY)], asked: [] };
    const host = open(server);
    await wait(() => cards(host).includes("lost"), "the run behind last week's failures");
    expect(heading(host)).toBe("Needs you · 1");
    expect(failedHead(host)).toBeUndefined();
    expect(tile(host, "Failed · last 24 h")).toBe("0");
    expect(moreLine(host)).toBeUndefined();
    expect(scopeAsks(server)).toHaveLength(2);
  });

  it("lists a question first though 100 failures of today are newer", async () => {
    const server: Server = { runs: [...failures(100, HOUR, "f"), question("q", 3 * DAY)], asked: [] };
    const host = open(server);
    await wait(() => cards(host).includes("q") && heading(host) === "Needs you · 100+", "the question, with 100 rows in all");
    expect(cards(host)).toEqual(["q"]);
    expect(failedHead(host)).toBe("Failed in the last 24 h · 99+");
    expect(statusAsks(server, "input_required").length).toBeGreaterThan(0);
    // The question stands above the failures.
    const card = host.querySelector('[data-run="q"]')!, failed = host.querySelector("[data-failed-group]")!;
    expect(card.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(moreLine(host)).toBeDefined();
  });

  it("says there is more once 100 rows are listed, and claims no count is complete", async () => {
    const server: Server = { runs: failures(101, HOUR, "f"), asked: [] };
    const host = open(server);
    await wait(() => !!moreLine(host), "the line saying there is more");
    expect(moreLine(host)!.querySelector("a")!.getAttribute("href")).toBe("#/runs");
    expect(olderLine(host)).toBeUndefined();
    expect(failedHead(host)).toBe("Failed in the last 24 h · 100+");
    expect(heading(host)).toBe("Needs you · 100+");
    expect(tile(host, "Failed · last 24 h")).toBe("100+");
    // Nothing waits among the listed rows, and nobody knows of the rest.
    expect(tile(host, "Needs input")).toBe("–");
  });

  it("counts only listed rows towards the 100: imported runs and failures past a day don't", async () => {
    const imported = failures(5, HOUR / 2, "imp").map((r) => ({ ...r, imported_from: { source: "claude-code", session: "s" } }) as Run);
    const server: Server = { runs: [], asked: [], scope: (cursor) => paged([...imported, ...failures(100, HOUR, "f"), ...failures(60, 2 * DAY, "old")], cursor, 100) };
    const host = open(server);
    await wait(() => failedHead(host) === "Failed in the last 24 h · 100", "100 failures of today");
    expect(moreLine(host)).toBeUndefined();
    expect(heading(host)).toBe("Needs you · 100");
    expect(tile(host, "Failed · last 24 h")).toBe("100");
  });

  it("reads five pages a round at most, says older runs weren't checked, and still lists a question behind them", async () => {
    const server: Server = { runs: [...failures(600, 7 * DAY, "old"), question("q", 9 * DAY)], asked: [] };
    const host = open(server);
    await wait(() => !!olderLine(host) && cards(host).includes("q"), "the line and the question");
    expect(olderLine(host)!.querySelector("a")!.getAttribute("href")).toBe("#/runs");
    expect(moreLine(host)).toBeUndefined();
    expect(statusAsks(server, "input_required").length).toBeGreaterThan(0);
    expect(scopeAsks(server).map((q) => q.get("cursor"))).toEqual([null, "100", "200", "300", "400"]);
    expect(tile(host, "Needs input")).toBe("1+");
    expect(tile(host, "Failed · last 24 h")).toBe("–");
  });

  it("says a run was left out, not that older ones weren't checked, where both hold", async () => {
    const server: Server = { runs: [...failures(100, HOUR, "f"), ...failures(500, 7 * DAY, "old"), question("q", 9 * DAY)], asked: [] };
    const host = open(server);
    // The question takes its place among the 100 rows, so one of today's failures is left out.
    await wait(() => cards(host).includes("q") && !!moreLine(host), "the question and the line");
    expect(olderLine(host)).toBeUndefined();
    expect(failedHead(host)).toBe("Failed in the last 24 h · 99+");
  });

  it("keeps the last sentence when a later read fails", async () => {
    fakeTimers();
    let broken = false;
    const lost = missed("lost", HOUR);
    const server: Server = { runs: [], asked: [], scope: (cursor) => (broken ? json(500, { error: { code: "internal", message: "The store could not be read.", retryable: false } }) : { runs: cursor ? [] : [lost], next_cursor: "on" }) };
    const host = open(server);
    await wait(() => cards(host).includes("lost") && !!olderLine(host), "the run and the line");
    broken = true;
    await tick(11_000);
    expect(strip(host)!.querySelector('[role="alert"]')).not.toBeNull();
    expect(olderLine(host)).toBeDefined();
    expect(moreLine(host)).toBeUndefined();
  });

  it("takes away the answer box of a run that failed since, though the read of the questions fails", async () => {
    fakeTimers();
    let row = question("q", HOUR);
    // The server has older runs than are read, so the questions are read by themselves each round.
    const server: Server = { runs: [row], asked: [], scope: (cursor) => ({ runs: cursor ? [] : [row], next_cursor: "on" }) };
    const host = open(server);
    const box = () => host.querySelector('input[aria-label^="Answer "]');
    await wait(() => cards(host).includes("q") && !!box(), "the question with its answer box");
    row = failure("q", HOUR);
    server.runs = [row];
    server.questionsFail = true;
    await tick(11_000);
    expect(strip(host)!.querySelector('[role="alert"]')!.textContent).toBe("The runs asking a question could not be read: The store could not be read.");
    expect(cards(host)).toEqual([]);
    expect(box()).toBeNull();
    expect(failedHead(host)).toMatch(/^Failed in the last 24 h · 1/);
    expect(host.querySelector("[data-failed-group]")!.textContent).toContain("Run q");
  });

  it("keeps a run listed while the server can't check it", async () => {
    fakeTimers();
    const lost = missed("lost", HOUR);
    let unreadable = false;
    const server: Server = { runs: [], asked: [], scope: () => (unreadable ? { runs: [], next_cursor: null, wake_unreadable: ["lost"] } : { runs: [lost], next_cursor: null }) };
    const host = open(server);
    await wait(() => cards(host).includes("lost"), "the run");
    unreadable = true;
    await tick(11_000);
    expect(scopeAsks(server).length).toBeGreaterThan(1);
    expect(cards(host)).toEqual(["lost"]);
    expect(tile(host, "Needs input")).toBe("1");
  });

  it("keeps a run it can't check among the 100 rows, though newer ones would fill them", async () => {
    fakeTimers();
    const lost = missed("lost", 3 * HOUR);
    let flood = false;
    const newer = failures(100, HOUR, "f");
    const server: Server = { runs: [], asked: [], scope: () => (flood ? { runs: newer, next_cursor: null, wake_unreadable: ["lost"] } : { runs: [lost], next_cursor: null }) };
    const host = open(server);
    await wait(() => cards(host).includes("lost"), "the run");
    flood = true;
    await tick(11_000);
    expect(cards(host)).toEqual(["lost"]);
    expect(failedHead(host)).toBe("Failed in the last 24 h · 99+");
    expect(moreLine(host)).toBeDefined();
  });

  it("claims no count while a run it never listed can't be checked", async () => {
    const host = open({ runs: [], scope: () => ({ runs: [], next_cursor: null, wake_unreadable: ["unseen"] }), asked: [] });
    await wait(() => tile(host, "Needs input") === "–" && tile(host, "Failed · last 24 h") === "–", "neither tile says 0");
    expect(host.textContent).toContain("Recent runs");
  });

  it("keeps the last answer and says so when a later read fails", async () => {
    fakeTimers();
    let broken = false;
    const lost = missed("lost", HOUR);
    const server: Server = { runs: [], asked: [], scope: () => (broken ? json(500, { error: { code: "internal", message: "The store could not be read.", retryable: false } }) : { runs: [lost], next_cursor: null }) };
    const host = open(server);
    await wait(() => cards(host).includes("lost"), "the run");
    broken = true;
    await tick(11_000);
    expect(strip(host)!.querySelector('[role="alert"]')!.textContent).toBe("The runs that need you could not be read: The store could not be read.");
    expect(cards(host)).toEqual(["lost"]);
  });

  it("reads the three lists from a server of an earlier build, asking for the scope once until its version changes", async () => {
    fakeTimers();
    const server: Server = { runs: [question("q", HOUR), failure("f", HOUR), run("p", HOUR, { kind: "workflow", status: "paused", ended_at: null }), missed("lost", HOUR)], older: true, asked: [] };
    const host = open(server);
    await wait(() => cards(host).length === 2 && !!failedHead(host), "the question, the paused run and the failure");
    expect(cards(host)).toEqual(["q", "p"]);
    expect(failedHead(host)).toBe("Failed in the last 24 h · 1");
    expect(strip(host)!.querySelector('[role="alert"]')).toBeNull();
    await tick(32_000);
    expect(statusAsks(server, "input_required").length).toBeGreaterThan(2);
    expect(scopeAsks(server)).toHaveLength(1);
    expect(strip(host)!.querySelector('[role="alert"]')).toBeNull();
    // The server is replaced by a newer one: the page learns its version when it comes back into view.
    server.older = false;
    server.version = "1.1.0";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await tick(11_000);
    await wait(() => cards(host).includes("lost"), "the newer server's list");
    expect(scopeAsks(server).length).toBeGreaterThan(1);
  });
});
