// What a park does with the run's computer (computer-kept.ts parkKeepOf, the one writer of ParkKeep), over every park
// cause and every answer of its steps: a money park (the cap's, a paid call's refusal) ends the computer, whatever else
// holds; any other park holds the keep first, and keeps the computer only when that hold is held and its row and line
// landed. No computer to keep: nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

const { parkKeepOf, MONEY_PARKS } = await import("../dist/workspace/computer-kept.js");

const CAUSES = ["approval", "answer", "cap", "refusal", "workflow"];
/** Each step's answers: a pass with a computer to keep or none; the keep's hold held, refused, or thrown; its row and
 *  line landed, failed, or thrown. */
const KEEPS = [true, false];
const HOLDS = ["held", "refused", "throws"];
const ROWS = ["landed", "failed", "throws"];

function expected(cause, keeps, hold, row) {
  if (!keeps) return "nothing";
  if (cause === "cap" || cause === "refusal") return "ended-money";
  if (hold !== "held") return "ended-unheld";
  return row === "landed" ? "kept" : "nothing";
}

test("money parks are the cap's and a refusal's", () => {
  assert.deepEqual([...MONEY_PARKS].sort(), ["cap", "refusal"]);
});

test("every cause by every answer: what the park does with the computer, and which steps it asks", async () => {
  let rows = 0;
  for (const cause of CAUSES) {
    for (const keeps of KEEPS) {
      for (const hold of HOLDS) {
        for (const row of ROWS) {
          const asked = [];
          const dropped = [];
          const decided = await parkKeepOf(cause, {
            keeps,
            hold: async () => {
              asked.push("hold");
              if (hold === "throws") throw new Error("no ledger");
              return hold === "held" ? { held: true, drop: async () => void dropped.push("hold") } : { held: false };
            },
            keep: async () => {
              asked.push("keep");
              if (row === "throws") throw new Error("fenced");
              return row === "landed";
            },
          });
          const want = expected(cause, keeps, hold, row);
          const what = `${cause}, ${keeps ? "a computer" : "none"}, hold ${hold}, row ${row}`;
          assert.equal(decided, want, what);
          // A money park and a park with nothing to keep hold nothing and write nothing.
          if (want === "ended-money" || !keeps) assert.deepEqual(asked, [], `${what}: no step asked`);
          // A hold not held writes no row.
          if (want === "ended-unheld") assert.deepEqual(asked, ["hold"], `${what}: no row`);
          // A hold held and a keep that did not land gives the hold back; a keep that landed keeps it.
          if (keeps && want !== "ended-money" && hold === "held") assert.deepEqual(dropped, want === "kept" ? [] : ["hold"], `${what}: its hold`);
          rows++;
        }
      }
    }
  }
  assert.equal(rows, CAUSES.length * KEEPS.length * HOLDS.length * ROWS.length);
});
