// A park's one decision about the run's computer (workspace/park-keep.ts parkKeep), over every cause and every answer the
// run's budgets give for the keep: a park for money keeps nothing and asks for no hold; any other park keeps the computer
// only where its hold fits, or where there is nothing to hold (no cap); a park with no computer it keeps keeps nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { keepsComputer, parkKeep } from "../dist/workspace/park-keep.js";

const KEEPS = { fits: "kept-held", short: "ended-short", unheld: "kept-unheld", nothing: "nothing" };
const MONEY = { fits: "ended-money", short: "ended-money", unheld: "ended-money", nothing: "nothing" };
const TABLE = { approval: KEEPS, answer: KEEPS, workflow: KEEPS, cap: MONEY, refusal: MONEY };

test("cause x (hold fits | hold short | no cap | nothing to keep) -> the park's keep, the hold asked only where the computer would be kept", async () => {
  for (const [cause, row] of Object.entries(TABLE)) {
    for (const [fit, expected] of Object.entries(row)) {
      let asked = 0;
      const keep = await parkKeep(cause, fit !== "nothing", async () => ((asked += 1), fit));
      assert.equal(keep, expected, `${cause} x ${fit}`);
      assert.equal(asked, expected === "nothing" || expected === "ended-money" ? 0 : 1, `${cause} x ${fit}: the hold asked ${asked} time(s)`);
    }
  }
});

test("only a kept decision keeps the computer", () => {
  assert.deepEqual(["kept-held", "kept-unheld", "ended-money", "ended-short", "nothing"].map(keepsComputer), [true, true, false, false, false]);
});
