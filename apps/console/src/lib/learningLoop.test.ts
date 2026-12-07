import { describe, expect, it } from "vitest";
import { compileAfterOf, kindOf, markersOf, proofOf, proven, replayLine, serveAfterOf, standingOf, stoppedOf, storyOf, withheldWords } from "./learningLoop";
import { timesOf } from "./costPerRun";
import { EMPTY_BILL } from "./learningBill.fixture";
import type { CostRun, LearningCost, LearningLoop, Promotion } from "./v2";

// The loop's arithmetic for the Learning tab, on an invented invoice-sorter agent: promotion records on the run axis,
// standings, the check line, and the story.

const at = (h: number) => new Date(Date.UTC(2026, 10, 1) + h * 3_600_000).toISOString();
const run = (n: number, path: CostRun["path"], tookOver = false): CostRun => ({ n, run_id: `r${n}`, started_at: at(n), path, workflow: path === "agent" ? null : "sort-invoice", digest: path === "agent" ? null : "a".repeat(16), took_over: tookOver, audited: false, cost_usd: 0.1, cost_upper_bound: false, learning_usd: 0, total_usd: 0.1 });
const record = (over: Partial<Promotion>): Promotion => ({ workflow: "sort-invoice", digest: "a".repeat(16), at: at(3), decided: "promote", check: CHECK, reason: "as good as the agent", ...over } as Promotion);
// The one check a promotion record keeps: n inputs of the agent's own runs, how many it answered alone and how many of those
// said what the agent said, against the bar (agree_min, alone_min).
const outcomes = (handedBack: number) => ({ answered: 20 - handedBack, handed_back: handedBack, failed: 0, skipped_write: 0 });
const CHECK = { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1 as const, n: 20, agreed: 17, alone: 18, of: [] as string[], outcomes: outcomes(2) };

describe("markers on the run axis", () => {
  const runs = [1, 2, 3, 4, 5, 6].map((n) => run(n, n < 4 ? "agent" : "workflow", n === 4));
  it("puts each record on the first run started at or after it, by its kind; a promotion on the run the server says its revision took over at", () => {
    const records = [
      record({ decided: "replaying", at: at(1.5) }),
      record({ decided: "promote", at: at(3) }),
      record({ decided: "hold", at: at(5.5) }),
      record({ decided: "hold", at: at(9) }),
    ];
    expect(markersOf(runs, records).map((m) => [m.kind, m.n])).toEqual([["revision", 2], ["promote", 4], ["hold", 6]]);
  });
  it("keeps two records of one kind on one run, each its own marker", () => {
    const records = [
      record({ decided: "hold", workflow: "sort-invoice", at: at(2.2) }),
      record({ decided: "hold", workflow: "tag-vendor", digest: "c".repeat(16), at: at(2.6) }),
    ];
    expect(markersOf(runs, records).map((m) => [m.kind, m.n, m.workflow])).toEqual([["hold", 3, "sort-invoice"], ["hold", 3, "tag-vendor"]]);
  });
  it("one numbering: a promotion written while its first served run started stands on that run (the takeover's), and a replay is never a marker's run", () => {
    // Jobs 1-3 by the agent, two replays (no number), then job 4, the first the workflow served: its promotion was written
    // as job 4 was claimed, after it started. A hold written between the replays stands on the next job.
    const replay = (h: number, id: string): CostRun => ({ ...run(0, "replay"), n: null, run_id: id, started_at: at(h) });
    const series = [run(1, "agent"), run(2, "agent"), run(3, "agent"), replay(3.2, "p1"), replay(3.4, "p2"), run(4, "workflow", true), run(5, "workflow")];
    const records = [record({ decided: "hold", at: at(3.3) }), record({ decided: "promote", at: at(4.1) })];
    expect(markersOf(series, records).map((m) => [m.kind, m.n])).toEqual([["hold", 4], ["promote", 4]]);
  });
  it("a promotion stands on the run the server says its revision took over at (took_over), never found by time: jobs queued before the promoting claim never move it", () => {
    // Jobs 4 and 5 were both queued (started_at) before job 4 was claimed and promoted the revision: the record's `at` is
    // after both starts. The takeover and the bill say job 4, and so does the flag.
    const queued = [run(1, "agent"), run(2, "agent"), run(3, "agent"), run(4, "workflow", true), run(5, "workflow"), run(6, "workflow")];
    expect(markersOf(queued, [record({ decided: "promote", at: at(5.5) })]).map((m) => [m.kind, m.n])).toEqual([["promote", 4]]);
    // A second revision promoted later stands on its own first served run.
    const next = [...queued, { ...run(7, "workflow", true), digest: "b".repeat(16) }, { ...run(8, "workflow"), digest: "b".repeat(16) }];
    expect(markersOf(next, [record({ decided: "promote", at: at(5.5) }), record({ decided: "promote", digest: "b".repeat(16), at: at(8.5) })]).map((m) => [m.kind, m.n])).toEqual([["promote", 4], ["promote", 7]]);
    // Its took-over run older than the runs read (a limited read): no flag, never the first of its runs that was read.
    expect(markersOf(queued.slice(4), [record({ decided: "promote", at: at(5.5) })])).toEqual([]);
  });
  it("leaves out a record older than the runs read, and draws nothing without runs", () => {
    expect(markersOf(runs, [record({ decided: "hold", at: at(-5) })])).toEqual([]);
    expect(markersOf([], [record({})])).toEqual([]);
  });
  it("names a kind from its record", () => {
    expect([kindOf(record({ decided: "replaying" })), kindOf(record({ decided: "promote" })), kindOf(record({ decided: "hold" }))]).toEqual(["revision", "promote", "hold"]);
  });
});

describe("a revision's standing and numbers", () => {
  it("says serving, held, replaying or not decided", () => {
    expect([standingOf(record({}), { serving: "a".repeat(16) }).word, standingOf(record({})).word, standingOf(record({ decided: "hold" })).word, standingOf(record({ decided: "replaying" })).word, standingOf(undefined).word]).toEqual(["Serving", "Served", "Held", "Replaying", "Not decided"]);
  });
  // Review on #2654: the money rule (serve learning-cost.ts) stops a serving revision from running first without a
  // promotion record; the cost read says so (`needs_revision`), and the standing follows it.
  it("says Stopped for the champion the money rule stopped, from the cost read's needs_revision", () => {
    const cost = { workflows: [{ workflow: "sort-invoice", digest: "a".repeat(16), state: "needs_revision" }, { workflow: "file-invoice", digest: "c".repeat(16), state: "serving" }] } as unknown as LearningCost;
    expect(stoppedOf(cost, "sort-invoice")).toBe("a".repeat(16));
    expect([stoppedOf(cost, "file-invoice"), stoppedOf(null, "sort-invoice")]).toEqual([null, null]);
    expect(standingOf(record({}), { serving: "a".repeat(16), stopped: "a".repeat(16) })).toEqual({ word: "Stopped", tone: "warning", proof: "checked on 20 inputs · 18 alone", text: "Stopped · checked on 20 inputs · 18 alone" });
    expect(standingOf(record({ digest: "b".repeat(16) }), { serving: "b".repeat(16), stopped: "a".repeat(16) }).word).toBe("Serving");
  });
  it("puts the check's numbers in one line, or the reason when no input was checked", () => {
    expect(replayLine(record({}))).toBe("Checked on 20 inputs of the agent's own runs: 18 answered alone (90%, 70% needed), 17 of those said what the agent said (94%, 80% needed; compared the whole answer), 2 handed back");
    expect(replayLine(record({ decided: "hold", check: { ...CHECK, n: 0, agreed: 0, alone: 0, outcomes: undefined, stopped: true }, reason: "nothing to check it on: it stops" }))).toBe("nothing to check it on: it stops");
    expect(replayLine(record({ check: undefined, reason: "held on its served runs" }))).toBe("held on its served runs");
  });
  it("names the answer fields a check compared on (learning.agree_on), or says it compared the whole answer", () => {
    expect(replayLine(record({ check: { ...CHECK, agree_on: ["mcc", "riskTier"] } }))).toBe("Checked on 20 inputs of the agent's own runs: 18 answered alone (90%, 70% needed), 17 of those said what the agent said on mcc and riskTier (94%, 80% needed), 2 handed back");
    expect(replayLine(record({ check: { ...CHECK, agree_on: ["verdict.decision", "verdict.risk", "flagged"] } }))).toContain("said what the agent said on verdict.decision, verdict.risk and flagged (94%, 80% needed), 2");
    expect(replayLine(record({ check: { ...CHECK, agree_on: undefined } }))).toContain("17 of those said what the agent said (94%, 80% needed; compared the whole answer), 2 handed back");
  });
  it("says a check with no agree_on was compared by the fast model when its grader ran (check.grader)", () => {
    expect(replayLine(record({ check: { ...CHECK, agree_on: undefined, grader: "claude-haiku-5-5" } }))).toContain("17 of those said what the agent said (94%, 80% needed; compared by the fast model), 2 handed back");
  });
  it("leaves an unread comparison out of the share and names it (check.unread)", () => {
    expect(replayLine(record({ check: { ...CHECK, agree_on: undefined, grader: "claude-haiku-5-5", agreed: 15, unread: 2 } }))).toContain("15 of the 16 compared said what the agent said (94%, 80% needed; compared by the fast model; 2 unread, counted neither way), 2 handed back");
  });
  it("says what a promotion was decided on: checked on n inputs and how many alone, nothing for a check that ran on none; only a checked one is proven", () => {
    const checked = record({ check: { ...CHECK, n: 18, alone: 9 } });
    const none = record({ decided: "hold", check: { ...CHECK, n: 0, agreed: 0, alone: 0, stopped: true }, reason: "nothing to check it on: it stops" });
    const unchecked = record({ check: undefined, reason: "approved by its owner" });
    expect([checked, none, record({ decided: "replaying", check: undefined }), record({ decided: "hold", check: undefined })].map(proofOf)).toEqual(["checked on 18 inputs · 9 alone", null, null, null]);
    expect(proofOf(record({ check: { ...CHECK, n: 1, alone: 1 } }))).toBe("checked on 1 input · 1 alone");
    // One that handed back every input it checked (held: it would never answer alone) says so beside its count.
    expect(standingOf(record({ decided: "hold", check: { ...CHECK, alone: 0, agreed: 0 } }))).toEqual({ word: "Held", tone: "warning", proof: "checked on 20 inputs · 0 alone", text: "Held · checked on 20 inputs · 0 alone" });
    expect([checked, none, unchecked].map(proven)).toEqual([true, false, false]);
    expect(standingOf(checked, { serving: "a".repeat(16) })).toEqual({ word: "Serving", tone: "success", proof: "checked on 18 inputs · 9 alone", text: "Serving · checked on 18 inputs · 9 alone" });
    expect(standingOf(none)).toEqual({ word: "Held", tone: "warning", text: "Held" });
    expect(standingOf(unchecked, { serving: "a".repeat(16) })).toEqual({ word: "Serving", tone: "plain", text: "Serving" });
  });
});

describe("the story", () => {
  const cost = (over: Partial<LearningCost["summary"]>, runs: CostRun[] = []): LearningCost => ({ agent: "a", runs, total_runs: runs.length, unknown_cost_runs: 0, unknown_path_runs: 0, summary: { takeover: null, before: null, after: null, after_state: over.after ? "priced" : "no_served_runs", times_cheaper: null, hand_backs: null, withheld: null, replay: null, ...over }, workflows: [], bill: EMPTY_BILL });
  const base = { corrections: 0, runs: 0, workflows: [], cost: null, promotions: [], serving: [], loop: null };
  it("champion/challenger: while a revision replays, or after its replay held it, the one promoted before keeps serving and the story says both", () => {
    const champion = record({});
    const replaying = record({ digest: "b".repeat(16), at: at(5), decided: "replaying", check: undefined, reason: "replaying" });
    const held = record({ digest: "b".repeat(16), at: at(6), decided: "hold", check: { ...CHECK, alone: 10, agreed: 7 } });
    const took = { corrections: 3, runs: 4, workflows: [{ name: "sort-invoice", status: "serving" }], cost: cost({ takeover: { n: 2, run_id: "r2" } }) };
    const one = storyOf({ ...base, ...took, promotions: [champion, replaying], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: "b".repeat(16), state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect([one.value, one.detail, one.state]).toEqual(["Run 2", "revision aaaaaaa serves; revision bbbbbbb is checked on the inputs of its agent's own runs before it serves", "done"]);
    const two = storyOf({ ...base, ...took, promotions: [champion, replaying, held], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: null, state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect([two.detail, two.state]).toEqual(["revision aaaaaaa serves; revision bbbbbbb was held: Checked on 20 inputs of the agent's own runs: 10 answered alone (50%, 70% needed), 7 of those said what the agent said (70%, 80% needed; compared the whole answer), 2 handed back", "done"]);
    // Before any run of it in the cost series: the stage says it serves.
    const three = storyOf({ ...base, corrections: 3, promotions: [champion, replaying], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: "b".repeat(16), state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect([three.value, three.state]).toEqual(["Serving", "done"]);
    // No champion: a held revision warns, and the agent takes the runs.
    const four = storyOf({ ...base, ...took, promotions: [held], serving: [{ workflow: "sort-invoice", digest: null, replaying: null, state: "held", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect(four.state).toBe("warn");
  });
  it("the unsure stage's rate is the summary's, over every run since the takeover, not the runs the read listed", () => {
    const runs = [run(1, "workflow"), run(2, "workflow")];
    const stages = storyOf({ ...base, runs: 2, cost: cost({ takeover: { n: 1, run_id: "r1" }, after: { runs: 2, mean_usd: 0.1 }, hand_backs: { ran: 40, back: 30, cut: 0 } }, runs) });
    expect(stages.find((s) => s.key === "unsure")?.value).toBe("75% handed back");
  });
  it("the unsure stage reads the workflow's own hand-backs: a run a restart cut mid-call is said apart, never unsure", () => {
    const runs = [run(1, "workflow"), run(2, "handed_back")];
    const unsure = (hand_backs: { ran: number; back: number; cut: number }) => storyOf({ ...base, runs: 2, cost: cost({ takeover: { n: 1, run_id: "r1" }, after: { runs: 2, mean_usd: 0.1 }, hand_backs }, runs) }).find((s) => s.key === "unsure")!;
    expect([unsure({ ran: 10, back: 1, cut: 2 }).value, unsure({ ran: 10, back: 1, cut: 2 }).detail, unsure({ ran: 10, back: 1, cut: 2 }).state]).toEqual(["10% handed back", "of 10 runs it ran first; 2 cut by a restart", "watch"]);
    expect(unsure({ ran: 4, back: 0, cut: 4 })).toMatchObject({ value: "0% handed back", detail: "of 4 runs it ran first; 4 cut by a restart", state: "watch" });
    expect(unsure({ ran: 10, back: 1, cut: 0 }).detail).toBe("of 10 runs it ran first");
  });
  it("with nothing yet, says what happens next at each stage", () => {
    const stages = storyOf(base);
    expect(stages.map((s) => [s.key, s.state])).toEqual([["corrections", "now"], ["compiled", "later"], ["took_over", "later"], ["cheaper", "later"]]);
    expect(stages[1]!.detail).toBe("0 of 20 completed runs: a workflow compiles at 20, then is checked once on those runs' inputs against the agent's own answers");
  });
  it("the compile stage counts to the definition's compile_after: corrections alone never bring it closer", () => {
    const stages = storyOf({ ...base, corrections: 7, runs: 3, compileAfter: compileAfterOf({ compile_after: 5 }) });
    expect([stages[1]!.state, stages[1]!.detail]).toEqual(["now", "3 of 5 completed runs: a workflow compiles at 5, then is checked once on those runs' inputs against the agent's own answers"]);
    expect([compileAfterOf(true), compileAfterOf({ agree_min: 0.9 })]).toEqual([20, 20]);
  });
  it("the compile stage counts to serve_after (compile_after its old name), or to an opt-in draft_after under it, and says when that draft is checked", () => {
    expect([compileAfterOf({ serve_after: 5 }), compileAfterOf({ serve_after: 5, compile_after: 9 }), compileAfterOf({ draft_after: 3, serve_after: 6 }), compileAfterOf({ draft_after: 6, serve_after: 6 })]).toEqual([5, 5, 3, 6]);
    expect([serveAfterOf({ draft_after: 3, serve_after: 6 }), serveAfterOf({ compile_after: 9 }), serveAfterOf(true)]).toEqual([6, 9, 20]);
    const early = storyOf({ ...base, runs: 2, compileAfter: 3, checkAfter: 6 });
    expect(early[1]!.detail).toBe("2 of 3 completed runs: a draft compiles at 3 and is offered to the agent as a tool; it is checked once the agent has 6 runs of its own");
    const same = storyOf({ ...base, runs: 2, compileAfter: 5, checkAfter: 5 });
    expect(same[1]!.detail).toBe("2 of 5 completed runs: a workflow compiles at 5, then is checked once on those runs' inputs against the agent's own answers");
  });
  it("the corrections stage counts the owner's lines, and says how one is given when there is none", () => {
    expect(storyOf({ ...base, corrections: 1 })[0]).toMatchObject({ key: "corrections", value: "1 correction", detail: "yours, given whole to every later run", state: "done" });
    expect(storyOf(base)[0]).toMatchObject({ value: "0 corrections", detail: "none yet: grade a run with a correction, or write one here", state: "now" });
  });
  it("a CLI connection reports owner corrections without promising workflow compilation or takeover", () => {
    const stages = storyOf({ ...base, corrections: 2, runs: 30, execution: "cli" });
    expect(stages.map(s => s.key)).toEqual(["corrections", "compiled"]);
    expect(stages[1]!.detail).toContain("approved tool connection");
    expect(stages.some(s => /compiles at|Took over|Cheaper/.test(s.detail + s.title))).toBe(false);
  });
  it("a native agent's story keeps to corrections: no compile, takeover or cheaper runs promised", () => {
    const stages = storyOf({ ...base, corrections: 4, runs: 9, execution: "native" });
    expect(stages.map((s) => [s.key, s.value, s.state])).toEqual([["corrections", "4 corrections", "done"], ["compiled", "Corrections", "later"]]);
    expect(stages.some((s) => /compiles at/.test(s.detail))).toBe(false);
  });
  it("a champion the money rule stopped: the takeover stage says it no longer runs first", () => {
    const took = { corrections: 3,runs: 4, workflows: [{ name: "sort-invoice", status: "serving" }] };
    const stopped = { ...cost({ takeover: { n: 2, run_id: "r2" } }), workflows: [{ workflow: "sort-invoice", digest: "a".repeat(16), state: "needs_revision", reason: "over_line", served: null, by_hand: null, unknown_cost_runs: 0 }] } as LearningCost;
    const stage = storyOf({ ...base, ...took, cost: stopped, promotions: [record({})], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: null, state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect([stage.value, stage.detail, stage.state]).toEqual(["Run 2", "revision aaaaaaa no longer runs first: it cost as much as the agent by hand; the agent takes its runs", "warn"]);
    const unpriced = { ...stopped, workflows: [{ ...stopped.workflows[0]!, reason: "no_by_hand_cost" as const }] };
    const said = storyOf({ ...base, ...took, cost: unpriced, promotions: [record({})], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: null, state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect(said.detail).toBe("revision aaaaaaa no longer runs first: no run by hand has a known cost to hold it to; the agent takes its runs");
    const before = storyOf({ ...base, corrections: 3, cost: { ...stopped, summary: cost({}).summary }, promotions: [record({})], serving: [{ workflow: "sort-invoice", digest: "a".repeat(16), replaying: null, state: "serving", check: null, audit: null, audits_off: null, not_auditable: 0, champion: null }] }).find((s) => s.key === "took_over")!;
    expect([before.value, before.state]).toEqual(["Stopped", "warn"]);
  });
  it("once it took over and got cheaper, tells it whole, with how often it handed back", () => {
    const runs = [run(1, "agent"), run(2, "workflow"), run(3, "handed_back"), run(4, "workflow")];
    const loop = { agent: "a", completed_runs: 0, compiles: [{ run_id: "r1", round: 1, at: at(1), workflow: "sort-invoice", attempts: [{ ok: true, errors: [] }], digest: "a".repeat(16), promoted: true, draft_errors: [], withheld: false }], } as LearningLoop;
    const stages = storyOf({ ...base, corrections: 3,runs: 4, workflows: [{ name: "sort-invoice", status: "serving" }], loop, promotions: [record({})],
      cost: cost({ takeover: { n: 2, run_id: "r2" }, before: { runs: 1, mean_usd: 0.89 }, after: { runs: 25, mean_usd: 0.127 }, times_cheaper: 7, hand_backs: { ran: 3, back: 1, cut: 0 } }, runs) });
    expect(stages.map((s) => [s.key, s.value, s.state])).toEqual([
      ["corrections", "3 corrections", "done"], ["compiled", "sort-invoice", "done"], ["took_over", "Run 2", "done"], ["cheaper", "7.0x cheaper", "done"], ["unsure", "33% handed back", "warn"],
    ]);
    expect(stages[4]!.detail).toBe("of 3 runs it ran first");
  });
  // A cleared check says what happened (it passed the agreement check: N of M agreed, against its bar), never "at the
  // same accuracy" (#3064 review: an 80% bar is no equal accuracy); else the ratio alone and why agreement is not claimed.
  // A ratio whose runs' cost isn't all known is no ratio: the sentence says why.
  const took = { takeover: { n: 2, run_id: "r2" }, before: { runs: 18, mean_usd: 0.89 }, after: { runs: 59, mean_usd: 0.127 }, hand_backs: { ran: 59, back: 3, cut: 0 } };
  const cheaper = (over: Partial<LearningCost["summary"]>) => storyOf({ ...base, corrections: 3, runs: 80, cost: cost({ ...took, ...over }) }).find((s) => s.key === "cheaper")!;
  const passed = (agreed: number, alone: number, n = alone) => ({ n, workflow_pct: Math.round((agreed / alone) * 1000) / 10, agent_pct: 100, cleared: true, agreed, alone, agree_min: 0.8 });
  it("with a cleared check: N times cheaper, the agreement check it passed (N of M agreed, its bar) and what it served under it, never the same accuracy", () => {
    const stage = cheaper({ times_cheaper: 7, replay: passed(32, 40) });
    expect([stage.value, stage.detail, stage.state]).toEqual(["7.0x cheaper", "Passed the agreement check: 32 of 40 agreed (bar 80%) · served 59 runs, handed back 3", "done"]);
    expect(`${stage.value} ${stage.detail}`).not.toMatch(/same accuracy|as accurate/);
    expect(cheaper({ times_cheaper: 6.6, replay: passed(17, 20), hand_backs: { ran: 1, back: 0, cut: 0 } })).toMatchObject({ value: "6.6x cheaper", detail: "Passed the agreement check: 17 of 20 agreed (bar 80%) · served 1 run, handed back 0" });
    expect(cheaper({ times_cheaper: 6.6, replay: passed(17, 20), hand_backs: { ran: 59, back: 3, cut: 2 } }).detail).toBe("Passed the agreement check: 17 of 20 agreed (bar 80%) · served 59 runs, handed back 3; 2 cut by a restart");
    expect(cheaper({ times_cheaper: 1.3, replay: { ...passed(9, 10, 12), agree_min: 0.9 } })).toMatchObject({ value: "1.3x cheaper", detail: "Passed the agreement check: 9 of 10 agreed (bar 90%) · served 59 runs, handed back 3" });
  });
  it("one ratio: the strip says the server's times_cheaper as the cost chart does (timesOf), never rounded to a whole 'about'", () => {
    expect(cheaper({ times_cheaper: 1.6, replay: passed(32, 40) }).value).toBe(`${timesOf(1.6)} cheaper`);
    expect(cheaper({ times_cheaper: 1.6 }).value).toBe("1.6x cheaper");
  });
  it("without a cleared check: the ratio alone, and why agreement is not claimed", () => {
    const none = cheaper({ times_cheaper: 7 });
    expect([none.value, none.detail, none.state]).toEqual(["7.0x cheaper", "agreement not claimed: no check yet", "done"]);
    const below = cheaper({ times_cheaper: 7, replay: { n: 40, workflow_pct: 70, agent_pct: 82, cleared: false, agreed: 28, alone: 40, agree_min: 0.8 } });
    expect([below.value, below.detail]).toEqual(["7.0x cheaper", "agreement not claimed: its check was below the bar (workflow 70% vs agent 82% on 40 inputs)"]);
  });
  it("a held revision: the ratio, that it was held, and its own check's agreement, never 'no check yet'", () => {
    const check = { n: 20, alone: 17, agreed: 15, alone_min: 0.7, agree_min: 0.8, attempt: 1 };
    const promotions = [
      { workflow: "w", digest: "d1", at: "2026-11-01T00:00:00Z", decided: "promote", reason: "promoted", check },
      { workflow: "w", digest: "d1", at: "2026-11-02T00:00:00Z", decided: "hold", reason: "held by its audits" },
    ] as unknown as Promotion[];
    const stage = storyOf({ ...base, corrections: 3, runs: 80, promotions, cost: cost({ ...took, times_cheaper: 7 }) }).find((s) => s.key === "cheaper")!;
    expect([stage.value, stage.detail]).toEqual(["7.0x cheaper", "agreement not claimed: it was held. Its check: 15 of 17 agreed (bar 80%)"]);
  });
  // #3681 review: a revision held by its own first check (never promoted) has that check on its hold record.
  it("a revision held by its own check: that check's agreement, never 'no check yet'", () => {
    const check = { n: 20, alone: 16, agreed: 11, alone_min: 0.7, agree_min: 0.8, attempt: 1 };
    const promotions = [
      { workflow: "w", digest: "d1", at: "2026-11-01T00:00:00Z", decided: "promote", reason: "promoted", check: { ...check, agreed: 15, alone: 17 } },
      { workflow: "w", digest: "d1", at: "2026-11-02T00:00:00Z", decided: "hold", reason: "held by its audits" },
      { workflow: "w", digest: "d2", at: "2026-11-03T00:00:00Z", decided: "hold", reason: "below its bar", check },
    ] as unknown as Promotion[];
    const stage = storyOf({ ...base, corrections: 3, runs: 80, promotions, cost: cost({ ...took, times_cheaper: 7 }) }).find((s) => s.key === "cheaper")!;
    expect([stage.value, stage.detail]).toEqual(["7.0x cheaper", "agreement not claimed: it was held. Its check: 11 of 16 agreed (bar 80%)"]);
  });
  // The after side is served runs only (never a replay): its count said with its level, and no figure when none is priced.
  it("says the after side's served runs, and in words when none is served or priced", () => {
    const few = cheaper({ after: { runs: 5, mean_usd: 0.127 }, times_cheaper: null });
    expect([few.value, few.detail]).toEqual(["5 served runs so far", "$0.890 a run by the agent, $0.127 all-in over the 5 runs it served since; how many times cheaper shows after 20 runs"]);
    const unpriced = cheaper({ after: null, after_state: "cost_unknown", times_cheaper: null });
    expect([unpriced.value, unpriced.detail, unpriced.state]).toEqual(["No cost yet", "no served run's cost is known yet", "now"]);
    // Served runs exist but no priced agent run came before the takeover: never "no served runs yet".
    const noBase = cheaper({ before: null, after: { runs: 5, mean_usd: 0.127 }, times_cheaper: null });
    expect([noBase.value, noBase.state]).toEqual(["5 served runs so far", "now"]);
    expect(noBase.detail).toBe("$0.127 all-in over the 5 runs it served; no priced agent runs before takeover to compare with");
    expect(noBase.detail).not.toContain("no served runs");
    const none = storyOf({ ...base, corrections: 3, runs: 80, cost: cost({ before: { runs: 18, mean_usd: 0.89 } }) }).find((s) => s.key === "cheaper")!;
    expect([none.value, none.state]).toEqual(["Not yet", "later"]);
    expect(none.detail).toContain("no served runs yet");
  });
  it.each([
    [{ unknown: 3, at_most: 1 }, "3 runs' cost unknown, 1 known only as at most"],
    [{ unknown: 1, at_most: 0 }, "1 run's cost unknown"],
    [{ unknown: 0, at_most: 2 }, "2 runs' cost known only as at most"],
  ])("withheld %o: no ratio, and the sentence says why", (withheld, why) => {
    const stage = cheaper({ times_cheaper: null, withheld, replay: passed(32, 40) });
    expect([stage.value, stage.detail, stage.state]).toEqual(["No ratio yet", `${why}: how many times cheaper shows once every run's cost is known`, "now"]);
    expect(withheldWords(withheld)).toBe(why);
  });
  it("withheld with no known run before the takeover still says why, never 'not yet'", () => {
    const stage = cheaper({ before: null, times_cheaper: null, withheld: { unknown: 18, at_most: 0 } });
    expect(stage.value).toBe("No ratio yet");
  });
  // A workflow that costs as much as the agent, or more, is not a cheaper run: never "0.5x cheaper", never Done.
  it.each([[0.5, "Not cheaper yet: 2.0x the cost", "now"], [1, "Same cost", "now"]])("a times_cheaper of %s does not read as cheaper", (ratio, value, state) => {
    const stage = storyOf({ ...base, corrections: 3, runs: 4, cost: cost({ takeover: { n: 2, run_id: "r2" }, before: { runs: 1, mean_usd: 0.1 }, after: { runs: 25, mean_usd: 0.1 / ratio }, times_cheaper: ratio }) }).find((s) => s.key === "cheaper")!;
    expect([stage.value, stage.state]).toEqual([value, state]);
  });
  // The server rounds times_cheaper to one decimal: $0.01 -> $0.30 comes back as 0, never "Infinityx the cost".
  it.each([[0.01, 0.3, "Not cheaper yet: 30x the cost"], [0, 0.3, "Not cheaper yet"]])("from $%s to $%s a run reads %s", (before, after, value) => {
    const stage = storyOf({ ...base, corrections: 3, runs: 4, cost: cost({ takeover: { n: 2, run_id: "r2" }, before: { runs: 1, mean_usd: before }, after: { runs: 25, mean_usd: after }, times_cheaper: 0 }) }).find((s) => s.key === "cheaper")!;
    expect([stage.value, stage.state]).toEqual([value, "now"]);
  });
});
