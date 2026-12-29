import { describe, expect, it, vi } from "vitest";
import { faceCells } from "@/components/Face";
import { inOrder, keepPlace, mayLead, readTeam, startsOf, teamCostWords, teamState, tileSize, withStarts, workersCount } from "./team";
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
  it("leaves the open worker in its place when the others move", () => {
    expect(keepPlace(["c", "a", "b"], ["a", "b", "c"], ["b"])).toEqual(["c", "b", "a"]);
    expect(keepPlace(["new", "a", "b"], ["a", "b"], ["a"])).toEqual(["a", "new", "b"]);
    expect(keepPlace(["b", "a"], ["a", "b"], ["gone"])).toEqual(["b", "a"]);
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
  it("draws the same mirrored face for the same name, and another for another", () => {
    const cells = faceCells("cart-totals").map(String);
    expect(faceCells("cart-totals").map(String)).toEqual(cells);
    expect(faceCells("tax-rounding").map(String)).not.toEqual(cells);
    expect(faceCells("cart-totals").every(([x, y]) => cells.includes(String([6 - x, y])))).toBe(true);
  });
});
