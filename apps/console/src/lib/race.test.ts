import { describe, expect, it } from "vitest";
import { defaultPlaceOf, toolOffers } from "./agentForm";
import type { Places } from "./place";
import { LANE_WAIT_MS, laneKit, laneStart, lanesOf, laneStats, MAX_LANES, newRaceLabel, RACE_RUNS, raceFilter, readRace } from "./race";
import type { ComputerKindView, Run, TimelineRow } from "./v2";

const run = (id: string, labels: Record<string, string>, created_at = "2026-11-23T10:00:00Z"): Run => ({
  sha: null, updated_at: created_at, poll_after_ms: 0, place: { mode: "runner" }, run_id: id, agent_id: `a-${id}`, agent_version: 1, revision: `rv-${id}`,
  kind: "agentic", status: "working", state: "working", title: "Fix the failing test", created_at, ended_at: null, result: null, error: null,
  cost: { usd: 0.01, basis: "estimate", charge_state: null, cap_usd: 1 }, archived_at: null, labels,
} as Run);
const row = (over: Partial<TimelineRow> & Pick<TimelineRow, "id" | "seq" | "kind">): TimelineRow => ({ timestamp: "2026-11-23T10:00:01Z", summary: "", ...over } as TimelineRow);

describe("a race: the runs one race:<label> label groups", () => {
  it("is filtered by its label, as GET /runs takes one", () => {
    expect(raceFilter("bench-1")).toBe("race:bench-1");
  });

  it("orders its lanes by their lane label (a number as a number), never by start order, and keeps at most four", () => {
    const runs = [run("r3", { race: "x", lane: "10" }, "2026-11-23T10:00:00Z"), run("r1", { race: "x", lane: "2" }, "2026-11-23T10:00:09Z"), run("r2", { race: "x", lane: "1" }, "2026-11-23T10:00:05Z"),
      run("r9", { race: "x", lane: "3" }), run("r7", { race: "x", lane: "4" })];
    expect(MAX_LANES).toBe(4);
    expect(lanesOf(runs).map((r) => r.run_id)).toEqual(["r2", "r1", "r9", "r7"]);
    // With no lane label, the run id breaks the tie: still never the start time.
    expect(lanesOf([run("b", { race: "x" }, "2026-11-23T09:00:00Z"), run("a", { race: "x" }, "2026-11-23T11:00:00Z")]).map((r) => r.run_id)).toEqual(["a", "b"]);
  });

  it("reads its runs with the label filter and says how many past four it leaves out", async () => {
    const asked: unknown[] = [];
    const runs = ["1", "2", "3", "4", "5"].map((n) => run(`r${n}`, { race: "x", lane: n }));
    const v2 = { listRuns: async (...args: unknown[]) => { asked.push(args); return { runs, next_cursor: null }; } };
    const read = await readRace(v2 as never, "x");
    expect(asked).toEqual([[50, null, { label: "race:x" }]]);
    expect(read.lanes.map((r) => r.run_id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(read.more).toBe(1);
    expect(read.atLeast).toBe(false);
  });

  it("reads the next pages before it picks the lanes: an older run with a lower lane still makes the first four", async () => {
    const asked: unknown[] = [];
    // 51 runs, newest first: lane 1 is the oldest, alone on the second page.
    const pages: Record<string, { runs: Run[]; next_cursor: string | null }> = {
      first: { runs: Array.from({ length: 50 }, (_, i) => run(`r${51 - i}`, { race: "x", lane: String(51 - i) })), next_cursor: "p2" },
      p2: { runs: [run("r1", { race: "x", lane: "1" })], next_cursor: null },
    };
    const v2 = { listRuns: async (...args: unknown[]) => { asked.push(args[1]); return pages[(args[1] as string | null) ?? "first"]!; } };
    const read = await readRace(v2 as never, "x");
    expect(asked).toEqual([null, "p2"]);
    expect(read.lanes.map((r) => r.run_id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(read.more).toBe(47);
    expect(read.atLeast).toBe(false);
  });

  it("counts a run once when a run started between page reads shifts the next page onto one already read", async () => {
    // Pages by offset, newest first: a run started after the first read pushes r3 onto the second page too.
    const pages: Record<string, { runs: Run[]; next_cursor: string | null }> = {
      first: { runs: Array.from({ length: 50 }, (_, i) => run(`r${52 - i}`, { race: "x", lane: String(52 - i) })), next_cursor: "p2" },
      p2: { runs: [run("r3", { race: "x", lane: "3" }), run("r2", { race: "x", lane: "2" }), run("r1", { race: "x", lane: "1" })], next_cursor: null },
    };
    const v2 = { listRuns: async (...args: unknown[]) => pages[(args[1] as string | null) ?? "first"]! };
    const read = await readRace(v2 as never, "x");
    expect(read.lanes.map((r) => r.run_id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(read.more).toBe(52 - 4);
  });

  it("reads on past pages the server cut short or left empty, however many they are", async () => {
    // Six lanes, one or none a page: more pages than a full read of RACE_RUNS takes.
    const lanes = ["6", "", "5", "4", "3", "2", "1"];
    const v2 = { listRuns: async (_limit: number, cursor: string | null) => {
      const at = Number(cursor ?? 0);
      return { runs: lanes[at] ? [run(`r${lanes[at]}`, { race: "x", lane: lanes[at]! })] : [], next_cursor: at + 1 < lanes.length ? String(at + 1) : null };
    } };
    const read = await readRace(v2 as never, "x");
    expect(read.lanes.map((r) => r.run_id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect([read.more, read.atLeast]).toEqual([2, false]);
  });

  it("stops at RACE_RUNS runs, and then says there may be more than it counted", async () => {
    let reads = 0;
    const v2 = { listRuns: async () => { reads++; return { runs: Array.from({ length: 50 }, (_, i) => run(`p${reads}-${i}`, { race: "x", lane: String(i + 1) })), next_cursor: "more" }; } };
    const read = await readRace(v2 as never, "x");
    expect(reads).toBe(RACE_RUNS / 50);
    expect(read.more).toBe(RACE_RUNS - 4);
    expect(read.atLeast).toBe(true);
  });

  it("a run with no lane label comes after every numbered lane", () => {
    const runs = [run("a-hand", { race: "x" }), run("r2", { race: "x", lane: "2" }), run("r1", { race: "x", lane: "1" })];
    expect(lanesOf(runs).map((r) => r.run_id)).toEqual(["r1", "r2", "a-hand"]);
  });

  it("follows each lane with a short wait, so four lanes leave the browser's six connections room", () => {
    expect(LANE_WAIT_MS).toBeGreaterThanOrEqual(2_000);
    expect(LANE_WAIT_MS).toBeLessThanOrEqual(5_000);
  });
});

describe("a lane's stats, from its run and its followed timeline", () => {
  it("counts each tool call once (call and result fold), its failures, the newest page's cost and tokens, and the wall clock", () => {
    const rows = [
      row({ id: "u1", seq: 1, kind: "tool_use", tool_name: "bash", tool_use_id: "t1" }),
      row({ id: "x1", seq: 2, kind: "tool_result", tool_name: "bash", tool_use_id: "t1", tool_status: "success" }),
      row({ id: "u2", seq: 3, kind: "tool_use", tool_name: "edit", tool_use_id: "t2" }),
      row({ id: "x2", seq: 4, kind: "tool_result", tool_name: "edit", tool_use_id: "t2", tool_status: "failed" }),
      row({ id: "t", seq: 5, kind: "text_block", text: "Done." }),
    ];
    const cost = { usd: 0.25, basis: "estimate", charge_state: null, cap_usd: 1, tokens: { input: 12_000, output: 800, cache_read: 9_000, cache_write: 0, requests: 3 } } as Run["cost"];
    const stats = laneStats(run("r1", { race: "x" }, "2026-11-23T10:00:00Z"), rows, cost, Date.parse("2026-11-23T10:01:05Z"));
    expect(stats.toolCalls).toBe(2);
    expect(stats.failed).toBe(1);
    expect(stats.cost?.usd).toBe(0.25);
    expect(stats.tokens).toContain("cache read");
    expect(stats.seconds).toBe(65);
  });
  it("counts only the calls that failed as failed: not one stopped, denied by a person or refused by a rule", () => {
    const ended = (id: string, over: Partial<TimelineRow>) => row({ id, seq: Number(id), kind: "tool_result", tool_name: "bash", tool_use_id: `t${id}`, tool_status: "failed", ...over });
    const rows = [ended("1", {}), ended("2", { interrupted: true }), ended("3", { refused: true, tool_status: null }), ended("4", { refused: true })];
    const stats = laneStats(run("r1", { race: "x" }, "2026-11-23T10:00:00Z"), rows, null, Date.parse("2026-11-23T10:01:05Z"));
    expect([stats.toolCalls, stats.failed]).toEqual([4, 1]);
  });

  it("an ended run's clock stops at its end, and its own cost wins over a page's", () => {
    const ended = { ...run("r1", { race: "x" }, "2026-11-23T10:00:00Z"), status: "completed", state: "idle", ended_at: "2026-11-23T10:00:30Z", cost: { usd: 0.5, basis: "estimate", charge_state: null, cap_usd: 1 } } as Run;
    const stats = laneStats(ended, [], { usd: 0.2, basis: "estimate", charge_state: null, cap_usd: 1 } as Run["cost"], Date.parse("2026-11-23T12:00:00Z"));
    expect(stats.seconds).toBe(30);
    expect(stats.cost?.usd).toBe(0.5);
  });
});

describe("starting a race: an agent and a run of it per lane", () => {
  it("a lane is an agent of the console's own (POST /agents, its id race-<label>-<n>-<pick>), and a run of it with the race's task and cap and the labels the race view reads", () => {
    const start = laneStart("bench-1", 2, { harness: "pi", model: "anthropic/claude-sonnet-5-5" }, "Fix the failing test", 1.5, { tools: ["read", "write", "bash"] }, 3);
    expect(start).toEqual({
      // An agent like any the console makes, so it is edited, archived and deleted like one: no `external`, which would
      // make it another system's and read-only here. Its id is the lane's and the pick's: sent again after a lost answer,
      // the server's 409 agent_exists says it was made. It names its tools and no place: the server puts it where it puts
      // a new agent with these tools (its defaultPlaceOf: a shell tool in its default box, else the runner).
      agent: { id: "race-bench-1-2-3", version: 1, name: "Race bench-1, lane 2", instructions: "Do the task you are given.", harness: "pi", model: "anthropic/claude-sonnet-5-5", tools: ["read", "write", "bash"], skills: [] },
      run: { input: { content: "Fix the failing test" }, max_cost_usd: 1.5, labels: { race: "bench-1", lane: "2", harness: "pi", model: "anthropic/claude-sonnet-5-5" } },
    });
    expect(start.agent).not.toHaveProperty("external");
    // The race view orders and names it from those labels.
    expect(lanesOf([run("r2", start.run.labels), run("r1", laneStart("bench-1", 1, { harness: "pi", model: "anthropic/claude-sonnet-5-5" }, "x", 1, { tools: [] }, 1).run.labels)]).map((r) => r.run_id)).toEqual(["r1", "r2"]);
  });

  it("a lane's tools are a new agent's on this server, and it names no place: the server puts it where it puts that agent, so an adapter harness with no shell stays on the runner", () => {
    // As a server offers them: the shell is pi's alone (an adapter harness gets the host tools only).
    const offers = toolOffers([
      { name: "read", available: true, harnesses: ["pi", "codex", "claude-agent"] },
      { name: "write", available: true, harnesses: ["pi", "codex", "claude-agent"] },
      { name: "web_search", available: false, reason: "No key.", harnesses: ["pi"] },
      { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] },
      { name: "browser", available: true, harnesses: ["pi"] },
    ]);
    // Places not read: the runner's tools, no shell.
    expect(laneKit("pi", offers, null, null)).toEqual({ tools: ["read", "write", "browser"] });
    // A box by default: pi gets the shell and the browser beside it, so the server runs it in the box.
    const boxed: Places = { modes: ["runner", "sandbox"], boxes: [{ id: "daytona", available: true }], defaultPlace: { mode: "sandbox", box: "daytona" } };
    expect(laneKit("pi", offers, boxed, null)).toEqual({ tools: ["read", "write", "bash", "browser"] });
    expect(defaultPlaceOf(false, laneKit("pi", offers, boxed, null).tools, boxed)).toEqual({ mode: "sandbox", box: "daytona" });
    // An adapter harness gets no shell, so it runs on the runner as a new agent of it does: no box started for it, and
    // Claude Code's login (the runner's alone) still runs it.
    for (const harness of ["codex", "claude-agent"]) {
      expect(laneKit(harness, offers, boxed, null), harness).toEqual({ tools: ["read", "write"] });
      expect(defaultPlaceOf(false, laneKit(harness, offers, boxed, null).tools, boxed), harness).toEqual({ mode: "runner" });
    }
  });

  // GET /v2/computers serves the no-computer choice's shell: "local" in Mode 2 (Archil's serverless exec, which runs
  // bash), "none" in Mode 1. A pi lane on the runner keeps bash only where it is "local"; the background tools still need
  // a box. With the list not read, a lane on the runner gets no shell tool.
  it("a pi lane keeps bash on the runner where no computer's shell is \"local\" (Mode 2), and gets no shell tool where it is \"none\" (Mode 1) or unread", () => {
    const offers = toolOffers([
      { name: "read", available: true, harnesses: ["pi", "codex"] },
      { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] },
      { name: "bash_background", available: true, sandbox_only: true, harnesses: ["pi"] },
      { name: "browser", available: true, harnesses: ["pi"] },
    ]);
    const none = (shell: string) => [{ kind: "none", providers: [], shell }] as unknown as ComputerKindView[];
    const runner: Places = { modes: ["runner", "sandbox"], boxes: [{ id: "modal", available: true }], defaultPlace: { mode: "runner" } };
    expect(laneKit("pi", offers, runner, none("local"))).toEqual({ tools: ["read", "bash", "browser"] });
    expect(defaultPlaceOf(false, laneKit("pi", offers, runner, none("local")).tools, runner)).toEqual({ mode: "runner" });
    expect(laneKit("codex", offers, runner, none("local"))).toEqual({ tools: ["read"] });
    const unplaced: Places = { modes: ["runner", "sandbox"], boxes: [], defaultPlace: null };
    for (const kinds of [none("none"), null]) expect(laneKit("pi", offers, unplaced, kinds)).toEqual({ tools: ["read", "browser"] });
  });

  it("a new race's label is a label value the server takes, and two races get two labels", () => {
    const at = new Date("2026-11-23T10:04:00Z");
    const a = newRaceLabel(at, () => "1f2e3d4c-5b6a-4000-8000-000000000000");
    expect(a).toBe("20261123-1004-1f2e3d4c5b6a");
    expect(a).toMatch(/^[A-Za-z0-9-]{1,256}$/);
    // Two races opened in the same minute whose random parts share their first characters still get two labels: 48
    // random bits (a UUID's first 12 hex digits, before its version digit), so their runs never meet on one race page.
    expect(newRaceLabel(at, () => "1f2e9999-0000-4000-8000-000000000000")).not.toBe(newRaceLabel(at, () => "1f2e3d4c-0000-4000-8000-000000000000"));
    expect(newRaceLabel()).not.toBe(newRaceLabel());
  });
});
