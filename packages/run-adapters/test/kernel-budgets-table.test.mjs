// A run's budgets, state by event. A run with `limits` has a budget per allowance (one provider's), a time budget and an
// other budget; a step charged by a provider with an allowance draws on it first, the rest spills to the step's general
// budget (time for a computer's or a browser's step, other for the rest). Each row below is a state of the step's budgets
// (its allowance absent, or under, at or over its limit; its time budget under, at or over), and each column an event:
// a judged hold, an owed hold, the hold booked at its hold, an owed book, the hold released, the time budget raised. The
// figures are written out by hand: nothing here recomputes them the way the book does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetBook, CapRefused } from "../dist/kernel/cap/index.js";

const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** Daytona's $2 allowance, a $1 time budget and a $1 other budget. */
const LIMITS = { allowance: 2, time: 1, other: 1 };
/** What each budget has spent in each state. */
const SPENT = { allowance: { under: 1.8, at: 2, over: 2.5 }, time: { under: 0.5, at: 1, over: 1.5 } };
/** A computer's step, charged by Daytona. */
const STEP = { tool: "compute", chargedBy: "daytona" };
const DAYTONA = { allowance: "daytona" };
/** A $0.40 stretch of its time. */
const stretch = (id) => ({ kind: "tool", id, name: "daytona's computer time", holdUsd: 0.4, basis: "its next 300 s" });

function bookAt(allowance, time) {
  const lines = [
    ...(allowance === "absent" ? [] : [{ budget: DAYTONA, limitUsd: LIMITS.allowance, spentUsd: SPENT.allowance[allowance], heldUsd: 0 }]),
    { budget: "time", limitUsd: LIMITS.time, spentUsd: SPENT.time[time], heldUsd: 0 },
    { budget: "other", limitUsd: LIMITS.other, spentUsd: 0.25, heldUsd: 0 },
  ];
  return new BudgetBook(lines);
}
const lineOf = (book, budget) => book.lines().find((line) => JSON.stringify(line.budget) === JSON.stringify(budget));
/** Each budget's spent and held, by name, after an event: { allowance: [spent, held], time: [...], other: [...] }. */
const figures = (book) => Object.fromEntries([["allowance", DAYTONA], ["time", "time"], ["other", "other"]].flatMap(([name, budget]) => {
  const line = lineOf(book, budget);
  return line ? [[name, [line.spentUsd, line.heldUsd]]] : [];
}));
const drawsOf = (draws) => Object.fromEntries(draws.map((draw) => [typeof draw.budget === "string" ? draw.budget : "allowance", draw.usd]));
function expectFigures(book, expected, what) {
  const got = figures(book);
  for (const [name, [spent, held]] of Object.entries(expected)) {
    near(got[name][0], spent, `${what}: ${name} spent`);
    near(got[name][1], held, `${what}: ${name} held`);
  }
  assert.deepEqual(Object.keys(got).sort(), Object.keys(expected).sort(), `${what}: the budgets it has`);
}
function expectDraws(draws, expected, what) {
  const got = drawsOf(draws);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(expected).sort(), `${what}: the budgets drawn on (${JSON.stringify(draws)})`);
  for (const [name, usd] of Object.entries(expected)) near(got[name], usd, `${what}: drawn on ${name}`);
}

// hold: the judged hold of a $0.40 stretch (refused: the budgets it can't fit, named). owedHold: the same stretch held
// owed (never refused). booked: the owed hold booked at its hold. owedBook: $0.30 booked owed, with no hold. The draws
// are allowance first, the rest on time; past both, an owed figure goes over time.
const TABLE = [
  { allowance: "absent", time: "under", hold: { time: 0.4 }, owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "under", owed: "under" } },
  { allowance: "absent", time: "at", hold: "time", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "at", owed: "over" } },
  { allowance: "absent", time: "over", hold: "time", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "over", owed: "over" } },
  { allowance: "under", time: "under", hold: { allowance: 0.2, time: 0.2 }, owedHold: { allowance: 0.2, time: 0.2 }, owedBook: { allowance: 0.2, time: 0.1 }, states: { hold: "under", owed: "under" } },
  { allowance: "under", time: "at", hold: "both", owedHold: { allowance: 0.2, time: 0.2 }, owedBook: { allowance: 0.2, time: 0.1 }, states: { hold: "at", owed: "over" } },
  { allowance: "under", time: "over", hold: "both", owedHold: { allowance: 0.2, time: 0.2 }, owedBook: { allowance: 0.2, time: 0.1 }, states: { hold: "over", owed: "over" } },
  { allowance: "at", time: "under", hold: { time: 0.4 }, owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "under", owed: "under" } },
  { allowance: "at", time: "at", hold: "both", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "at", owed: "over" } },
  { allowance: "at", time: "over", hold: "both", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "over", owed: "over" } },
  { allowance: "over", time: "under", hold: { time: 0.4 }, owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "under", owed: "under" } },
  { allowance: "over", time: "at", hold: "both", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "at", owed: "over" } },
  { allowance: "over", time: "over", hold: "both", owedHold: { time: 0.4 }, owedBook: { time: 0.3 }, states: { hold: "over", owed: "over" } },
];

const base = (row) => ({
  ...(row.allowance === "absent" ? {} : { allowance: [SPENT.allowance[row.allowance], 0] }),
  time: [SPENT.time[row.time], 0],
  other: [0.25, 0],
});
/** `base` with draws added to each budget's spent (index 0) or held (index 1). */
const plus = (figures, draws, at) => {
  const out = structuredClone(figures);
  for (const [name, usd] of Object.entries(draws)) out[name][at] += usd;
  return out;
};

for (const row of TABLE) {
  const name = `allowance ${row.allowance}, time ${row.time}`;

  test(`${name}: the states read as the row says`, () => {
    const book = bookAt(row.allowance, row.time);
    if (row.allowance !== "absent") assert.equal(book.stateOf(DAYTONA), row.allowance);
    assert.equal(book.stateOf("time"), row.time);
    assert.equal(book.stateOf("other"), "under");
  });

  test(`${name}: hold`, () => {
    const book = bookAt(row.allowance, row.time);
    if (typeof row.hold === "string") {
      const refused = (() => {
        try {
          book.hold("h", stretch("h"), STEP);
        } catch (error) {
          return error;
        }
      })();
      assert.ok(refused instanceof CapRefused, `refused: ${refused ?? "held"}`);
      assert.equal(refused.forGood, false, "for room: a raise sends it");
      assert.match(refused.message, /^spend_cap_reached: Not sent: /, refused.message);
      assert.match(refused.message, /time budget/, `it names the time budget: ${refused.message}`);
      if (row.hold === "both") assert.match(refused.message, /Daytona's \$2\.00 allowance and the \$1\.00 time budget/, `it names both: ${refused.message}`);
      else assert.doesNotMatch(refused.message, /allowance/, `no allowance to name: ${refused.message}`);
      assert.match(refused.message, /Raise the time budget to at least \$\d+\.\d\d to continue\./, refused.message);
      assert.deepEqual(refused.figures.budgets.map((line) => line.budget), row.hold === "both" ? [DAYTONA, "time"] : ["time"], "its figures carry the budgets it named");
      expectFigures(book, base(row), "a refusal changes nothing");
      return;
    }
    const held = book.hold("h", stretch("h"), STEP);
    near(held.heldUsd, 0.4, "held whole");
    expectDraws(held.draws, row.hold, "its draws");
    expectFigures(book, plus(base(row), row.hold, 1), "held");
    assert.equal(book.stateOf("time"), row.states.hold, "time's state once held");
  });

  test(`${name}: owed hold`, () => {
    const book = bookAt(row.allowance, row.time);
    const draws = book.holdOwed("h", STEP, 0.4);
    expectDraws(draws, row.owedHold, "its draws");
    expectFigures(book, plus(base(row), row.owedHold, 1), "held owed");
    assert.equal(book.stateOf("time"), row.states.owed, "time's state once held owed");
  });

  test(`${name}: book at its hold`, () => {
    const book = bookAt(row.allowance, row.time);
    book.holdOwed("h", STEP, 0.4);
    const draws = book.book("h", null);
    expectDraws(draws, row.owedHold, "booked where it was held");
    expectFigures(book, plus(base(row), row.owedHold, 0), "booked: spent, nothing held");
    assert.throws(() => book.book("h", 0.1), /holds no step h/, "booked once");
  });

  test(`${name}: book below its hold`, () => {
    const book = bookAt(row.allowance, row.time);
    book.holdOwed("h", STEP, 0.4);
    const draws = book.book("h", 0.3);
    expectDraws(draws, row.owedBook, "its charge drawn allowance first, once its hold is let go");
    expectFigures(book, plus(base(row), row.owedBook, 0), "booked at its charge");
  });

  test(`${name}: owed book`, () => {
    const book = bookAt(row.allowance, row.time);
    const draws = book.owed(STEP, 0.3);
    expectDraws(draws, row.owedBook, "its draws");
    expectFigures(book, plus(base(row), row.owedBook, 0), "booked owed");
  });

  test(`${name}: release`, () => {
    const book = bookAt(row.allowance, row.time);
    book.holdOwed("h", STEP, 0.4);
    book.release("h");
    expectFigures(book, base(row), "released: as before the hold");
    assert.throws(() => book.release("h"), /holds no step h/, "released once");
  });

  test(`${name}: raise`, () => {
    const book = bookAt(row.allowance, row.time);
    assert.deepEqual(book.raise("time", 0.5), { refused: "A budget is only raised: name more than the time budget's $1.00." });
    assert.deepEqual(book.raise("time", 1), { refused: "A budget is only raised: name more than the time budget's $1.00." });
    assert.deepEqual(book.raise("time", 3), { raised: true });
    near(lineOf(book, "time").limitUsd, 3, "time's new limit");
    assert.equal(book.stateOf("time"), "under");
    expectFigures(book, base(row), "a raise books and holds nothing");
    // Raised, the hold that was refused fits.
    const held = book.hold("h", stretch("h"), STEP);
    near(held.heldUsd, 0.4, "held once raised");
  });
}

test("a budget the run does not have is not raised, and a raise is a number", () => {
  const book = bookAt("under", "under");
  assert.deepEqual(book.raise({ allowance: "e2b" }, 5), { refused: "This run has no E2b allowance to raise." });
  assert.deepEqual(book.raise("time", Number.NaN), { refused: "A raise is a number of dollars." });
});

test("a step of another kind, or charged by another provider, never touches the allowance", () => {
  const book = bookAt("under", "under");
  expectDraws(book.owed({ chargedBy: "anthropic" }, 0.1), { other: 0.1 }, "a model step charged by a provider with no allowance");
  expectDraws(book.owed({ tool: "browser", chargedBy: "browserbase" }, 0.1), { time: 0.1 }, "a browser step charged by another provider");
  expectFigures(book, { allowance: [1.8, 0], time: [0.6, 0], other: [0.35, 0] }, "Daytona's allowance untouched");
});

test("an allowance pays every step its provider charges, whatever its kind: the rest spills to that step's own budget", () => {
  const book = new BudgetBook([
    { budget: { allowance: "anthropic" }, limitUsd: 0.5, spentUsd: 0, heldUsd: 0 },
    { budget: "time", limitUsd: 1, spentUsd: 0, heldUsd: 0 },
    { budget: "other", limitUsd: 1, spentUsd: 0, heldUsd: 0 },
  ]);
  expectDraws(book.owed({ chargedBy: "anthropic" }, 0.3), { allowance: 0.3 }, "a model step on it");
  expectDraws(book.owed({ chargedBy: "anthropic", tool: "web_search" }, 0.3), { allowance: 0.2, other: 0.1 }, "a paid tool it charges, past it: to other");
});

test("an unknown charge makes the budgets the step draws on unknown, never $0, and their next step is refused for good", () => {
  const book = bookAt("under", "under");
  book.owed(STEP, Number.NaN);
  assert.equal(lineOf(book, DAYTONA).spentUsd, null);
  assert.equal(lineOf(book, "time").spentUsd, null);
  near(lineOf(book, "other").spentUsd, 0.25, "other is not the step's: still known");
  assert.throws(() => book.hold("h", stretch("h"), STEP), (error) => error instanceof CapRefused && error.forGood === true);
  near(book.hold("m", { kind: "tool", id: "m", name: "a search", holdUsd: 0.1, basis: "its quote" }, { chargedBy: "parallel" }).heldUsd, 0.1, "a step on other still fits");
});

test("a hold under an id already held is refused, nothing held", () => {
  const book = bookAt("under", "under");
  book.holdOwed("h", STEP, 0.1);
  assert.throws(() => book.holdOwed("h", STEP, 0.1), /already holds a step h/);
  assert.throws(() => book.hold("h", stretch("h"), STEP), /already holds a step h/);
  expectFigures(book, { allowance: [1.8, 0.1], time: [0.5, 0], other: [0.25, 0] }, "the first hold alone");
});
