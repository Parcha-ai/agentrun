import assert from "node:assert/strict";
import { test } from "node:test";
import { follow } from "./support.mjs";

test("follow waits for an async done even after the timeline is final", async () => {
  const final = { status: "completed", final: true, drop: [], next_after: 1 };
  const pages = [
    { ...final, rows: [{ id: "answer", seq: 1 }] },
    { ...final, rows: [], unchanged: true },
  ];
  const api = async () => ({ status: 200, body: pages.shift() });
  let checks = 0;
  const result = await follow(api, "run-1", ["completed"], { done: async () => ++checks === 2 });
  assert.equal(checks, 2);
  assert.equal(result.last.unchanged, true);
  assert.deepEqual(result.rows, [{ id: "answer", seq: 1 }]);
});
