import { describe, expect, it, vi } from "vitest";
import { faceCells } from "@/components/Face";
import { inOrder, keepPlace, mayLead, readTeam, plainWords, startsOf, STATE_WORDS, stepsOf, handedIn, taskOf, tasksOf, teamCostWords, teamState, teamWaits, tileSize, withStarts, workersCount } from "./team";
import { madeRow, madeRun, madeStart, madeTeam } from "./team.fixture";
import type { Run } from "./v2";

const cost = (usd: number | null): Run["cost"] => ({ usd, basis: "reported", charge_state: null, cap_usd: null }) as Run["cost"];

describe("a run's team", () => {
  it("says each worker's state, and puts the one that needs a person first", () => {
    const t = madeTeam();
    const all = [t.done, t.asleep, t.working, t.failed, t.asks];
    expect(all.map(teamState)).toEqual(["done", "asleep", "working", "failed", "needs_you"]);
    expect(inOrder(all).map((r) => r.run_id)).toEqual(["run-refund-copy", "run-tax-rounding", "run-cart-totals", "run-currency-switch", "run-address-form"]);
  });
  it("counts a worker whose turn broke off or failed as asleep while a wake of its own opens it again", () => {
    const { asleep, failed } = madeTeam();
    expect(teamState({ ...failed, wake: asleep.wake })).toBe("asleep");
    expect(teamState({ ...asleep, status: "input_required", pending: { kind: "stopped", broke_off: true } } as typeof asleep)).toBe("asleep");
  });
  it("puts a worker that no wake opens any more among those that need somebody", () => {
    const { asleep } = madeTeam(), wake_missed = { at: "2026-11-18T06:02:03Z", reason: "The run failed: no wake goes on with it." };
    expect(teamState({ ...asleep, wake_missed })).toBe("asleep");
    expect(STATE_WORDS[teamState({ ...asleep, wake: undefined, wake_missed })]).toBe("Needs you");
  });
  it("counts the workers that wait for their person only while no other is at work, starting or asleep", () => {
    const t = madeTeam();
    const waits = (pending: object) => ({ ...t.done, status: "input_required", pending }) as unknown as typeof t.done;
    const all = [{ kind: "approval", id: "a", tool: "bash" }, { kind: "browser" }, { kind: "computer" }, { kind: "budget" }, { kind: "model_key_spent" }, { kind: "stopped", reason: "plan_limit_reached" }].map(waits);
    expect(teamWaits([t.done, t.failed, ...all])).toBe(6);
    expect(teamWaits([t.done, waits({ kind: "question", question: "Which?" }), waits({ kind: "stopped" }), waits({ kind: "stopped", by_team: true })])).toBe(0);
    for (const busy of [t.working, t.asleep]) expect(teamWaits([...all, busy])).toBe(0);
    const start = { id: "s", name: "two", agent_id: "a", why: null };
    expect(teamWaits(all, [{ ...start, state: "starting" }])).toBe(0);
    expect(teamWaits(all, [{ ...start, state: "not_started" }])).toBe(6);
  });
  it("leaves the open worker in its place when the others move", () => {
    expect(keepPlace(["c", "a", "b"], ["a", "b", "c"], ["b"])).toEqual(["c", "b", "a"]);
    expect(keepPlace(["new", "a", "b"], ["a", "b"], ["a"])).toEqual(["a", "new", "b"]);
    expect(keepPlace(["b", "a"], ["a", "b"], ["gone"])).toEqual(["b", "a"]);
    expect(keepPlace(["b", "a"], ["a", "b"], ["a", "a"]), "open and written to at once").toEqual(["a", "b"]);
  });
  it("changes the tiles' size at 5 and at 13 workers", () => {
    expect([1, 4, 5, 12, 13].map(tileSize)).toEqual(["large", "large", "middle", "middle", "small"]);
  });
  it("adds up the lead and its workers, and says at least when one's cost is unknown", () => {
    expect(teamCostWords([madeRun("a", { cost: cost(1) }), madeRun("b", { cost: cost(0.23) })])).toBe("$1.23");
    expect(teamCostWords([madeRun("a", { cost: cost(1.23) }), madeRun("b", { cost: cost(null) })])).toBe("at least $1.23");
    expect(teamCostWords([madeRun("a", { cost: cost(null) })])).toBe("Cost unknown");
  });
  it("reads every page, or the archived workers, and only runs the server says are this lead's", async () => {
    const w = (id: string, lead = "lead") => madeRun(id, { team: { lead, name: id } } as Partial<Run>);
    const labelled = madeRun("labels-only", { labels: { started_by: "lead", worker: "one" } });
    const listRuns = vi.fn(async (_n: number, cursor: string | null, f: { archived?: boolean } = {}) =>
      f.archived ? { runs: [w("old")], next_cursor: null } : cursor ? { runs: [w("two"), w("other", "someone"), labelled], next_cursor: null } : { runs: [w("one")], next_cursor: "p2" });
    expect((await readTeam({ listRuns } as never, "lead", false)).map((r) => r.run_id)).toEqual(["one", "two"]);
    expect((await readTeam({ listRuns } as never, "lead", true)).map((r) => r.run_id)).toEqual(["old"]);
    expect(listRuns.mock.calls.every(([, , f]) => (f as { label?: string }).label === "started_by:lead")).toBe(true);
  });
  it("takes a run for a lead by the server's count or by its use of the tool, and never a worker", () => {
    const run = madeRun("r"), used = [madeRow("tool_use", "Started a worker", { tool_name: "team" })];
    expect(mayLead(run, [])).toBe(false);
    expect(mayLead(run, used)).toBe(true);
    expect(mayLead({ ...run, team: { workers: 2 } } as Run, [])).toBe(true);
    expect(mayLead({ ...run, team: { lead: "x", name: "y" } } as Run, used)).toBe(false);
    expect(mayLead({ ...run, team: { workers: 1, lead: "x", name: "y" } } as Run, [])).toBe(true);
    expect(workersCount(run)).toBe(0);
  });
  it("finds the starts that never became a run, with what refused each, and none that did start", () => {
    const rows = [madeStart("refused", "No computer was free."), madeStart("soon", null), madeStart("ran", null, { last_run_id: "run-ran" }),
      madeStart("again", "Busy.", { next_at: "2026-11-18T10:41:00Z" }), madeStart("removed", null, { disabled: { reason: "team_stopped" } }), madeStart("theirs", "No.", { target: { kind: "start_run", team: { lead: "other", name: "theirs" } } })];
    expect(startsOf(rows, "lead").map((s) => [s.name, s.state, s.why])).toEqual([
      ["refused", "not_started", "No computer was free."], ["soon", "starting", null], ["again", "starting", null], ["removed", "not_started", "It was stopped before it started."]]);
    const t = madeTeam(), states = new Map([t.failed, t.working].map((r) => [r.run_id, teamState(r)]));
    expect(withStarts([...states.keys()], states, startsOf(rows.slice(0, 2), "lead"))).toEqual(["run-tax-rounding", "start-refused", "run-cart-totals", "start-soon"]);
  });
  it.each([
    [{ reason: "agent_archived", detail: "The agent is archived." }, "Its agent was archived before it could start."],
    [{ reason: "turned_off_by_person" }, "A person stopped it before it started."],
  ] as const)("keeps the earlier reason $reason when the team stops", (before, why) => {
    const disabled = { at: "2026-11-18T10:01:00Z", reason: "team_stopped", detail: "Its lead stopped it.", before: { at: "2026-11-18T10:00:00Z", ...before } };
    // The stop skips a firing that is still due, in its own words.
    const skipped = { status: "skipped", reason: "Its lead stopped it, or was stopped.", error: null };
    const rows = [madeStart("stock", null, { disabled }), madeStart("due", null, { disabled, last_firing: skipped }), madeStart("sales", "No computer was free.", { disabled })];
    expect(startsOf(rows, "lead").map((s) => s.why)).toEqual([why, why, "No computer was free."]);
  });
  it("says a worker's task in the words its lead gave it, not the title its start gave the run", () => {
    const run = madeRun("r", { title: "Schedule worker 9b74", team: { lead: "lead", name: "slug" } } as Partial<Run>);
    const row = madeStart("slug", null, { target: { kind: "start_run", input: { content: " Mend the slugs. " }, team: { lead: "lead", name: "slug" } } });
    expect(taskOf(run, tasksOf([row], "lead"))).toBe("Mend the slugs.");
    expect(taskOf(run, tasksOf([row], "another"))).toBe("Schedule worker 9b74");
  });
  it("reads an agent's Markdown as plain words", () => {
    expect(plainWords("## Done\n- **Changed:** `split` gives *all* cents, see [the notes](https://example.com/x).\n```sh\nrun it\n```")).toBe("Done\n• Changed: split gives all cents, see the notes.\nrun it");
    expect(plainWords("Two are ready.\n\n| Fault | Result |\n|---|:--:|\n| slugs | `done` |\n\na | b")).toBe("Two are ready.\n\nFault · Result\nslugs · done\n\na | b");
    expect(plainWords("snake_case_name and 2 * 3 * 4")).toBe("snake_case_name and 2 * 3 * 4");
  });
  it("cleans no more of an answer than a tile can show, so odd text of any length costs nothing", () => {
    for (const odd of ["[".repeat(200_000), `x${"\n".repeat(200_000)}y`, "\n".repeat(200_000), "*a ".repeat(70_000), "|".repeat(200_000), "`".repeat(200_000)]) {
      const from = performance.now();
      expect(plainWords(odd).length).toBeLessThanOrEqual(2_001);
      expect(performance.now() - from).toBeLessThan(100);
    }
  });
  it("shows what a worker did and said, and none of the machinery around it", () => {
    const rows = [madeRow("phase", "Starting a sandbox"), madeRow("tool_use", "Read a.ts"), madeRow("text_block", "Found it", { text: "Found it" }), madeRow("usage", "Cost so far: $0.10")];
    expect(stepsOf(rows).map(({ row }) => row.summary)).toEqual(["Read a.ts", "Found it"]);
  });
  it("names the files a worker made, never the ones it was given", () => {
    const f = (path: string) => ({ path, size_bytes: 1 }) as never;
    expect(handedIn([f("inputs/message.md"), f("shop/a.ts"), f("out/change.patch"), f(".git/x")])).toEqual(["out/change.patch"]);
    expect(handedIn([f("inputs/message.md"), f("shop/a.ts"), f("shop/README.md")]), "a repository it read").toEqual([]);
    expect(handedIn([f("inputs/message.md"), f("report.md")])).toEqual(["report.md"]);
  });
  it("draws the same mirrored face for the same name, and another for another", () => {
    const cells = faceCells("cart-totals").map(String);
    expect(faceCells("cart-totals").map(String)).toEqual(cells);
    expect(faceCells("tax-rounding").map(String)).not.toEqual(cells);
    expect(faceCells("cart-totals").every(([x, y]) => cells.includes(String([6 - x, y])))).toBe(true);
  });
});
