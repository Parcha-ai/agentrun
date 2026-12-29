import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const first = { pause_id: "one", turn_id: "turn-1" };
const second = { pause_id: "two", turn_id: "turn-1" };

async function controls(t) {
  const { store, file } = await storeOn(t);
  await queued(store, "example");
  await queued(store, "other");
  const tx = await raw(file);
  t.after(() => tx.close());
  await tx.exec("BEGIN");
  const write = (kind, body, taken = null, refused = null, run = "example") =>
    tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at, refused) VALUES (?, ?, ?, ?, ?, ?)",
      run, kind, JSON.stringify(body), 1, taken, refused);
  const { hasActiveBalanceStop } = await import("../dist/store/balance-stop.js");
  return { tx, write, active: () => hasActiveBalanceStop(tx, "example") };
}

test("an accepted balance stop blocks before and after application until its funded resume applies", async (t) => {
  const { tx, write, active } = await controls(t);
  await write("balance_pause", first, null, null, "other");
  await write("balance_pause", first, 2, "refused");
  await write("pause", first);
  assert.equal(await active(), false);
  await write("balance_pause", first);
  assert.equal(await active(), true);
  await tx.run("UPDATE commands SET taken_at = 2 WHERE kind = 'balance_pause'");
  await write("resume", first, 3);
  await write("raise", first, 3);
  await write("balance_resume", first, 3, "refused");
  await write("balance_resume", first, 3, null, "other");
  await write("balance_resume", first);
  assert.equal(await active(), true);
  await tx.run("UPDATE commands SET taken_at = 4 WHERE kind = 'balance_resume' AND taken_at IS NULL");
  assert.equal(await active(), false);
  await tx.exec("ROLLBACK");
  assert.equal(await active(), false);
});

test("a newer stop supersedes an older stop and matches both pause and turn", async (t) => {
  const { tx, write, active } = await controls(t);
  await write("balance_resume", second, 2);
  await write("balance_pause", first, 2);
  await write("balance_pause", second);
  await write("balance_resume", first, 3);
  await write("balance_resume", { ...second, turn_id: "turn-2" }, 4);
  assert.equal(await active(), true);
  await write("balance_resume", second, 5);
  await tx.exec("COMMIT");
  assert.equal(await active(), false);
});

test("unreadable balance controls cannot authorize a send", async (t) => {
  const { tx, write, active } = await controls(t);
  await write("balance_pause", { pause_id: "one" });
  await assert.rejects(active, /balance control/);
  await write("balance_pause", second);
  await write("balance_resume", { ...second, pause_id: "" }, 2);
  await assert.rejects(active, /balance control/);
  await tx.exec("ROLLBACK");
});
