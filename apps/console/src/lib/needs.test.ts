import { afterEach, describe, expect, it, vi } from "vitest";
import { ago, choicesOf, failureGroups, hasOwnRun, mergeNeeded, mergeNeeds, type Needs, type NeedsPage, needsPerson, pollSettled, readNeeded, rerunBody } from "./needs";
import type { Run } from "./v2";

const run = (id: string, over: Partial<Run> = {}): Run => ({ sha: null, updated_at: "2026-11-04T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: id, agent_id: "calc", agent_version: 1, revision: "r1", kind: "agentic", status: "failed", state: "idle", title: id,
  created_at: "2026-11-03T16:08:00Z", ended_at: "2026-11-03T16:08:30Z", result: null, error: null, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null, ...over,
});
const failed = (id: string, message: string, over: Partial<Run> = {}) => run(id, { error: { code: "run_failed", message, retryable: false }, ...over });

describe("needsPerson", () => {
  it("takes an open run that asks or that nothing wakes, and leaves one that rests", () => {
    const wake = { trigger_id: "t", why: "look again", at: "2099-01-01T09:00:00Z" };
    const open = (pending: object | null, over: object = {}) => needsPerson(run("r", { status: "input_required", state: "idle", error: null, pending, ...over } as unknown as Partial<Run>));
    expect(open({ kind: "question", question: "Which?", asked_at: "2026-11-03T16:08:00Z" }, { state: "waiting" })).toBe(true);
    expect(open({ kind: "stopped", broke_off: true })).toBe(true);
    expect(open({ kind: "stopped", reason: "plan_limit_reached" })).toBe(true);
    expect(open({ kind: "stopped", broke_off: true }, { wake })).toBe(false);
    expect(open({ kind: "stopped" })).toBe(false);
    expect(open({ kind: "stopped", by_team: true })).toBe(false);
    expect(open(null, { status: "paused", kind: "workflow" })).toBe(true);
    expect(open(null, { status: "queued", state: "working" })).toBe(false);
  });
});

// Which of the two the strip says where not all is listed: a run it would list was left out, or older ones weren't read.
describe("readNeeded and mergeNeeded, where not all is listed", () => {
  const now = Date.parse("2026-11-03T17:00:00Z");
  const many = (n: number) => Array.from({ length: n }, (_, i) => failed(`f${i}`, "boom"));
  /** A scope whose pages are `pages`, then empty ones for as long as they are asked; `ends` says the last is the last. */
  const scope = (pages: Run[][], ends: boolean) => async (cursor: string | null): Promise<NeedsPage> => {
    const at = Number(cursor ?? 0);
    return { scope: "needs_person", runs: pages[at] ?? [], next_cursor: ends && at >= pages.length - 1 ? null : String(at + 1) };
  };

  it("tells a listed run left out from older runs not read, and says the first where both hold", async () => {
    expect((await readNeeded(scope([many(101)], true), now))!.more).toBe("left_out");
    expect((await readNeeded(scope([many(100)], false), now))!.more).toBe("older");
    expect((await readNeeded(scope([many(101)], false), now))!.more).toBe("left_out");
    expect((await readNeeded(scope([many(100)], true), now))!.more).toBeUndefined();
  });

  it("says a run was left out where the questions take a listed run's place", async () => {
    const needed = (await readNeeded(scope([many(100)], false), now))!;
    const question = run("q", { status: "input_required", state: "waiting", ended_at: null, pending: { kind: "question", question: "Which?", asked_at: "2026-11-03T16:08:00Z" } } as unknown as Partial<Run>);
    const none: PromiseSettledResult<Run[]> = { status: "fulfilled", value: [] };
    const { needs } = mergeNeeded(null, { status: "fulfilled", value: needed }, { status: "fulfilled", value: [question] }, none, now);
    expect(needs.asking.map((r) => r.run_id)).toEqual(["q"]);
    expect(needs.failed).toHaveLength(99);
    expect(needs.more).toBe("left_out");
  });
});

// With more than is listed the questions are read by themselves too. Where that read fails, a question of the last round
// stays only while the scope says nothing newer of its run.
describe("mergeNeeded, where the read of the questions fails", () => {
  const now = Date.parse("2026-11-03T17:00:00Z");
  const asks = (id: string, question = "Which?", over: object = {}) =>
    run(id, { status: "input_required", state: "waiting", ended_at: null, pending: { kind: "question", question, asked_at: "2026-11-03T16:08:00Z" }, ...over } as unknown as Partial<Run>);
  const reviews = (id: string) => run(id, { status: "completed", kind: "workflow", review: { reason: "The totals don't add up." } } as unknown as Partial<Run>);
  const prev: Needs = { asking: [asks("q")], failed: [], live: [], paused: [] };
  const none: PromiseSettledResult<Run[]> = { status: "fulfilled", value: [] };
  const refused: PromiseRejectedResult = { status: "rejected", reason: new Error("The store could not be read.") };
  /** The round after `prev`: the scope holds `rows` and more behind them, and the read of the questions fails. */
  const round = async (rows: Run[]) => {
    const needed = (await readNeeded(async () => ({ scope: "needs_person", runs: rows, next_cursor: "on" }), now))!;
    const { needs, problem } = mergeNeeded(prev, { status: "fulfilled", value: needed }, refused, none, now);
    expect(problem).toBe("The runs asking a question could not be read: The store could not be read.");
    return needs;
  };
  const ids = (runs: Run[]) => runs.map((r) => r.run_id);

  it("takes the scope's row of a run it lists, in that row's section", async () => {
    const stopped = await round([failed("q", "boom")]);
    expect([ids(stopped.asking), ids(stopped.failed)]).toEqual([[], ["q"]]);
    // A run to review asks nothing: it keeps its place in the scope's order.
    const done = await round([asks("n"), reviews("q")]);
    expect(done.asking.map((r) => [r.run_id, r.status])).toEqual([["n", "input_required"], ["q", "completed"]]);
    // One that still asks is listed first, as the scope has it now.
    const still = await round([reviews("n"), asks("q", "Which one now?")]);
    expect(ids(still.asking)).toEqual(["q", "n"]);
    expect(still.asking[0]!.pending).toMatchObject({ question: "Which one now?" });
  });

  it("drops the question of a run the scope read as failed and didn't list", async () => {
    const needs = await round([failed("q", "boom", { ended_at: "2026-11-01T09:00:00Z" })]);
    expect([ids(needs.asking), ids(needs.failed)]).toEqual([[], []]);
  });

  it("drops the question of a run the scope read past the rows it lists", async () => {
    const needs = await round([...Array.from({ length: 100 }, (_, i) => failed(`f${i}`, "boom")), reviews("q")]);
    expect(ids(needs.asking)).toEqual([]);
    expect(needs.failed).toHaveLength(100);
  });

  it("keeps the question of a run the scope says nothing of", async () => {
    const needs = await round([failed("f", "boom")]);
    expect([ids(needs.asking), ids(needs.failed)]).toEqual([["q"], ["f"]]);
  });

  it("keeps everything where the read of the scope failed too", () => {
    const last: Needs = { asking: [asks("q")], failed: [failed("f", "boom")], live: [], paused: [run("p", { status: "paused", kind: "workflow" })] };
    const { needs, problem } = mergeNeeded(last, refused, refused, none, now);
    expect([ids(needs.asking), ids(needs.failed), ids(needs.paused)]).toEqual([["q"], ["f"], ["p"]]);
    expect(problem).toContain("The runs that need you could not be read");
    expect(problem).toContain("The runs asking a question could not be read");
  });
});

// The answers a question offers, as one-tap choices: only when it plainly offers them.
describe("choicesOf", () => {
  it("reads the options after a colon, without their article", () => {
    expect(choicesOf("Contoso Freight isn't on the vendor list yet. Which approval limit applies: the $5,000 standard or the $25,000 preferred tier?"))
      .toEqual(["$5,000 standard", "$25,000 preferred tier"]);
  });
  it("reads an either-or request in the last sentence, without its trailing instead", () => {
    expect(choicesOf("The refund is $640, over the $500 policy limit. Approve an exception, or offer store credit instead?")).toEqual(["Approve an exception", "Offer store credit"]);
  });
  it("reads three options from a list, a bare token kept as written", () => {
    expect(choicesOf("Which region should I deploy to: us-east, eu-west, or ap-south?")).toEqual(["us-east", "eu-west", "ap-south"]);
  });
  it("offers none for an open question, a yes-or-no one, or options too long to be buttons", () => {
    expect(choicesOf("Which product or plan was charged twice?")).toEqual([]);
    expect(choicesOf("Should I use the staging database or production?")).toEqual([]);
    expect(choicesOf("What should the release be called?")).toEqual([]);
    expect(choicesOf(`Pick one: ${"a very long option that keeps going and going ".repeat(2)}or the other one?`)).toEqual([]);
  });
});

// Failures that need a person: the same error once, with every run it stopped behind it; imported history is not here.
describe("failureGroups", () => {
  it("groups failures by their error, the most recent group first, and leaves imported runs out", () => {
    const groups = failureGroups([
      failed("a", "529 overloaded: the provider is over capacity", { ended_at: "2026-11-03T16:09:00Z" }),
      failed("b", "the run hit its spend cap", { ended_at: "2026-11-03T16:10:00Z" }),
      failed("c", "529 overloaded: the provider is over capacity", { ended_at: "2026-11-03T16:08:00Z" }),
      failed("d", "API Error: overloaded", { imported_from: { source: "claude-code", session: "s1" } }),
    ]);
    expect(groups.map((g) => [g.message, g.runs.map((r) => r.run_id)])).toEqual([
      ["the run hit its spend cap", ["b"]],
      ["529 overloaded: the provider is over capacity", ["a", "c"]],
    ]);
  });
  it("names a failure with no error message by what happened", () => {
    expect(failureGroups([run("e")])[0]!.message).toBe("The run failed.");
  });
});

// Mission Control's first-run panel shows until a run of the owner's own exists: imported history is not one.
describe("hasOwnRun", () => {
  const live = (runs: number) => [{ source: "live", runs }];
  it("is false with no runs, or only imported ones", () => {
    expect(hasOwnRun([], [])).toBe(false);
    expect(hasOwnRun([run("i", { imported_from: { source: "codex", session: "s" } })], [{ source: "codex", runs: 1 }])).toBe(false);
  });
  it("is true once a run here exists, in the recent runs or in the analytics", () => {
    expect(hasOwnRun([run("r")], [])).toBe(true);
    expect(hasOwnRun([run("i", { imported_from: { source: "pi", session: "s" } })], live(3))).toBe(true);
  });
});

// Run again starts the same task again from the run's read: its input, whole, its files, its effort and its spend cap, or
// a refusal that says why it can't be.
describe("rerunBody", () => {
  const base = run("x", { status: "failed", cost: { usd: 0.4, basis: "estimate", charge_state: null, cap_usd: 0.5 }, effort: "high", input: { content: "Check invoice INV-2299." }, file_ids: [] });
  it("carries the input, the effort and the spend cap", () => {
    expect(rerunBody(base)).toEqual({ body: { input: { content: "Check invoice INV-2299." }, effort: "high", max_cost_usd: 0.5 } });
    expect(rerunBody({ ...base, effort: undefined, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, input: { content: "Go." } })).toEqual({ body: { input: { content: "Go." } } });
  });
  it("sends a message longer than the timeline keeps (2,000 characters) whole, typed fields and all", () => {
    const content = `${"Check every line of invoice INV-2299. ".repeat(60)}End.`;
    expect(content.length).toBeGreaterThan(2000);
    const input = { content, company: "Acme", limit: 5, tags: ["a ``` b"] };
    expect(rerunBody({ ...base, input })).toEqual({ body: { input, effort: "high", max_cost_usd: 0.5 } });
  });
  it("keeps a run's egress \"none\", so it starts again with no network, and sends no open one", () => {
    expect(rerunBody({ ...base, egress: "none" })).toEqual({ body: { input: { content: "Check invoice INV-2299." }, effort: "high", max_cost_usd: 0.5, egress: "none" } });
    expect(rerunBody({ ...base, egress: "open" })).toEqual({ body: { input: { content: "Check invoice INV-2299." }, effort: "high", max_cost_usd: 0.5 } });
  });
  it("refuses a workflow run, and a run whose read serves no input, never sending an altered one", () => {
    expect(rerunBody({ ...base, kind: "workflow" })).toEqual({ refusal: `"x" is a workflow run: start it again from its agent's page` });
    const refusal = `"x": its input can't be read back exactly as it was given; start it again from its agent's page`;
    expect(rerunBody({ ...base, input: null })).toEqual({ refusal });
    expect(rerunBody({ ...base, input: undefined })).toEqual({ refusal });
  });
});

// The strip's three reads land apart: one that fails keeps what that section showed, and says so.
describe("mergeNeeds", () => {
  const ok = <T,>(value: T) => ({ status: "fulfilled" as const, value });
  const no = (message: string) => ({ status: "rejected" as const, reason: new Error(message) });
  it("takes each read that landed, keeps the last answer of one that failed, and names what could not be read", () => {
    const prev = { asking: [run("q")], failed: [run("f")], live: [run("w")], paused: [run("p")] };
    const next = mergeNeeds(prev, [ok([run("q2")]), no("Failed to fetch"), ok([]), no("Failed to fetch")]);
    expect(next.needs.asking.map((r) => r.run_id)).toEqual(["q2"]);
    expect(next.needs.failed.map((r) => r.run_id)).toEqual(["f"]);
    expect(next.needs.live).toEqual([]);
    expect(next.needs.paused.map((r) => r.run_id)).toEqual(["p"]);
    expect(next.problem).toBe("The failed runs could not be read: Failed to fetch · The paused runs could not be read: Failed to fetch");
    expect(mergeNeeds(null, [ok([]), ok([]), ok([]), ok([])]).problem).toBeNull();
  });
});

// A run given files has their ids on its read: a run started again is given the same files.
describe("rerunBody, a run that was given files", () => {
  it("sends its files' ids with its input", () => {
    const r = run("r1", { title: "Summarize the report", input: { content: "Summarize the report." }, file_ids: ["file_a", "file_b"] });
    expect(rerunBody(r)).toEqual({ body: { input: { content: "Summarize the report." }, file_ids: ["file_a", "file_b"] } });
  });
});

// The strip reads every 10 s, but never two reads at once: the next starts only once the last has settled, so an older
// read can't land after a newer one and put back what it said.
describe("pollSettled", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("starts the next read only after the last has settled, then waits the interval; stop stops it", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let release: (() => void) | undefined;
    const read = () => { calls++; return new Promise<void>((r) => { release = r; }); };
    const stop = pollSettled(read, 10_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(calls).toBe(1);
    release!(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    stop(); release!(); await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
  });
  it("goes on after a read that failed", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const stop = pollSettled(() => { calls++; return Promise.reject(new Error("offline")); }, 10_000);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(calls).toBe(2);
    stop();
  });
});

describe("ago", () => {
  const now = Date.parse("2026-11-04T12:00:00Z");
  const at = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  it("reads 1 day for 24 hours and 2 days for 48 hours", () => {
    expect(ago(at(24), now)).toBe("1 day");
    expect(ago(at(48), now)).toBe("2 days");
  });
});
