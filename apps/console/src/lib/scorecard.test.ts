import { describe, expect, it } from "vitest";
import fixture from "./scorecard.fixture.json";
import { fromDecisions, fromEvaluation, ordered, shareOf } from "./scorecard";

// The fixture is two real judges' outputs on one four-lane race, cut short: the quick judge's (Jev's sift and pick) and
// the deep judge's (an agent's evaluation). Lane C answered from memory, which both judges marked down.

describe("fromDecisions: a Jev sift + pick workflow's output", () => {
  const card = fromDecisions(fixture.decisions)!;

  it("reads every entry's expected score on every rubric line, on the legend's scale", () => {
    expect(card.criteria).toEqual([{ id: "correct", min: 0, max: 2 }, { id: "grounded", min: 0, max: 2 }, { id: "complete", min: 0, max: 2 }]);
    expect(card.entries.map((e) => e.id)).toEqual(["A", "B", "C", "D"]);
    const c = card.entries.find((e) => e.id === "C")!;
    expect(c.scores.correct).toBe(1.24);
    expect(c.scores.grounded).toBe(0.54);
    expect(c.confidence?.grounded).toBe(0.31);
  });

  it("reads the pick's winner and every entry's chance of being best", () => {
    expect(card.winner).toEqual({ id: "D", probability: 0.43 });
    expect(card.entries.map((e) => e.win)).toEqual([0.26, 0.29, 0.02, 0.43]);
  });

  it("is null for an output of another shape", () => {
    expect(fromDecisions(null)).toBeNull();
    expect(fromDecisions({ scores: { items: [{ id: "A" }], answers: [] } })).toBeNull();
    expect(fromDecisions(fixture.evaluation)).toBeNull();
  });
});

describe("fromEvaluation: a judge agent's evaluation", () => {
  const card = fromEvaluation(fixture.evaluation)!;

  it("reads scores on the 1 to 5 scale, the ranking, the winner and the findings", () => {
    expect(card.criteria.map((c) => c.id)).toEqual(["correct", "grounded", "complete", "efficient"]);
    expect(card.criteria.every((c) => c.min === 1 && c.max === 5)).toBe(true);
    expect(card.winner).toEqual({ id: "B" });
    expect(card.ranking).toEqual(["B", "A", "D", "C"]);
    const b = card.entries.find((e) => e.id === "B")!;
    expect(b.scores).toEqual({ correct: 5, grounded: 4, complete: 5, efficient: 5 });
    expect(b.issues?.[0]).toMatchObject({ severity: "low" });
    expect(b.issues?.[0].evidence).toMatch(/^1:\d+/);
    expect(card.summary).toMatch(/Winner: Lane B/);
  });

  it("is null for an output of another shape", () => {
    expect(fromEvaluation({ entries: [{ id: "A" }] })).toBeNull();
    expect(fromEvaluation("B wins")).toBeNull();
  });
});

describe("ordered", () => {
  it("puts the winner first, then the judge's ranking", () => {
    expect(ordered(fromEvaluation(fixture.evaluation)!).map((e) => e.id)).toEqual(["B", "A", "D", "C"]);
  });

  it("with no ranking, puts the winner first, then the best mean share of scores", () => {
    expect(ordered(fromDecisions(fixture.decisions)!).map((e) => e.id)[0]).toBe("D");
    expect(ordered(fromDecisions(fixture.decisions)!).map((e) => e.id).at(-1)).toBe("C");
  });

  it("shareOf places a score on its criterion's scale", () => {
    expect(shareOf(1, { id: "x", min: 0, max: 2 })).toBe(0.5);
    expect(shareOf(5, { id: "x", min: 1, max: 5 })).toBe(1);
    expect(shareOf(9, { id: "x", min: 1, max: 5 })).toBe(1);
  });
});
