import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const server = "0a0b0c0d0e0f";
const other = "111111111111";
const run = { serverId: server, subject: "run", ownerId: "work", resourceId: "start:provider:a" };
const next = (key, state, note) => ({ key, state, deadlineMs: T0, record: { note } });
const written = (revision) => ({ kind: "written", revision });
const conflict = { kind: "conflict" };

function row({ key, state, deadlineMs, record }, revision) {
  return {
    server_id: key.serverId,
    subject: key.subject,
    owner_id: key.ownerId,
    resource_id: key.resourceId,
    revision,
    state,
    deadline_ms: deadlineMs,
    record: JSON.stringify(record),
  };
}

async function fixture(t) {
  const { store, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  const rows = async () => (await db.all("SELECT * FROM computer_leases ORDER BY server_id, subject, owner_id, resource_id")).map((r) => ({ ...r }));
  return { store, file, db, rows };
}

test("only the store assigns the revision, starting at one and advancing once per successful replacement", async (t) => {
  const { store, rows } = await fixture(t);
  const first = next(run, "kept", "initial");
  const second = next(run, "taking", "selected");
  const third = { ...next(run, "ending", "cleanup"), deadlineMs: null };
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: null }, { ...first, revision: 81 }), written(1));
  assert.deepEqual(await rows(), [row(first, 1)]);
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: 1 }, { ...second, revision: 99 }), written(2));
  assert.deepEqual(await rows(), [row(second, 2)]);
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: 2 }, { ...third, revision: 1 }), written(3));
  assert.deepEqual(await rows(), [row(third, 3)]);
});

test("two connections competing to create or replace one lease always observe one winner", async (t) => {
  const { store, rows, file } = await fixture(t);
  const { store: runner } = await storeOn(t, { file, role: "runner" });
  for (const revision of [null, 1]) {
    const expected = { key: run, revision };
    const state = revision === null ? "kept" : "taking";
    const proposals = [next(run, state, "one"), next(run, state, "two")];
    const results = await Promise.all([
      store.moveComputerLease(server, expected, proposals[0]),
      runner.moveComputerLease(server, expected, proposals[1]),
    ]);
    const winner = results.findIndex((result) => result.kind === "written");
    assert.notEqual(winner, -1);
    const number = revision === null ? 1 : 2;
    assert.deepEqual(results[winner], written(number));
    assert.deepEqual(results[1 - winner], conflict);
    const kept = [row(proposals[winner], number)];
    assert.deepEqual(await rows(), kept);
    for (const proposal of proposals) {
      assert.deepEqual(await runner.moveComputerLease(server, expected, proposal), conflict);
      assert.deepEqual(await rows(), kept);
    }
  }
});

test("a missing lease cannot be replaced and a stale revision stays stale when the original bytes return", async (t) => {
  const { store, rows } = await fixture(t);
  const proposal = next(run, "kept", "initial");
  const replace = (revision, value) => store.moveComputerLease(server, { key: run, revision }, value);
  assert.deepEqual(await replace(1, proposal), conflict);
  assert.deepEqual(await rows(), []);
  assert.deepEqual(await replace(null, proposal), written(1));
  assert.deepEqual(await replace(1, next(run, "taking", "first")), written(2));
  assert.deepEqual(await replace(2, proposal), written(3));
  for (const revision of [null, 0, -1, 1, 2, 3.5, 4, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(await replace(revision, next(run, "ending", "late")), conflict);
    assert.deepEqual(await rows(), [row(proposal, 3)]);
  }
});

test("different machines racing to be the selected keeper get a written revision and a conflict", async (t) => {
  const { store, file, rows } = await fixture(t);
  const { store: runner } = await storeOn(t, { file, role: "runner" });
  const second = { ...run, resourceId: "start:provider:b" };
  const a = next(run, "kept", "first");
  const b = next(second, "taking", "second");
  const result = await Promise.all([
    store.moveComputerLease(server, { key: run, revision: null }, a),
    runner.moveComputerLease(server, { key: second, revision: null }, b),
  ]);
  const won = result[0].kind === "written";
  assert.deepEqual(result, won ? [written(1), conflict] : [conflict, written(1)]);
  assert.deepEqual(await rows(), [row(won ? a : b, 1)]);
});

test("both keeper states conflict on insert and replacement without changing either machine", async (t) => {
  const { store, rows } = await fixture(t);
  const second = { ...run, resourceId: "start:provider:b" };
  const a = next(run, "kept", "selected");
  const b = next(second, "ending", "older");
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: null }, a), written(1));
  for (const revision of [null, 1]) {
    if (revision !== null) {
      assert.deepEqual(await store.moveComputerLease(server, { key: second, revision: null }, b), written(1));
    }
    const before = await rows();
    for (const state of ["kept", "taking"]) {
      const result = await store.moveComputerLease(server, { key: second, revision }, next(second, state, "contender"));
      assert.equal(JSON.stringify(result), '{"kind":"conflict"}');
      assert.deepEqual(await rows(), before);
    }
  }
  const ended = next(run, "ended", "finished");
  const chosen = next(second, "taking", "new selection");
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: 1 }, ended), written(2));
  assert.deepEqual(await store.moveComputerLease(server, { key: second, revision: 1 }, chosen), written(2));
  assert.deepEqual(await rows(), [row(ended, 2), row(chosen, 2)]);
});

test("an agent, two disks, two runs and the same run on another server advance independently", async (t) => {
  const { store, rows } = await fixture(t);
  const leases = [
    next({ ...run, subject: "agent", resourceId: "" }, "held", "agent"),
    next({ ...run, subject: "mount", resourceId: "a" }, "owed", "first disk"),
    next({ ...run, subject: "mount", resourceId: "b" }, "owed", "second disk"),
    next({ ...run, ownerId: "another" }, "kept", "other run"),
    next(run, "kept", "first server"),
    next({ ...run, serverId: other }, "kept", "second server"),
  ];
  for (const value of leases) {
    const { key } = value;
    assert.deepEqual(await store.moveComputerLease(key.serverId, { key, revision: null }, value), written(1));
  }
  const updated = next(leases[2].key, "revoking", "only this disk");
  assert.deepEqual(await store.moveComputerLease(server, { key: updated.key, revision: 1 }, updated), written(2));
  assert.deepEqual(await rows(), leases.map((value, i) => i === 2 ? row(updated, 2) : row(value, 1)));
});

// A BEFORE trigger exposes even an attempted write. An AFTER trigger fails after the row changed.
// SQLite FAIL leaves that change in the transaction, so the rollback must actually run.
async function failWrites(db, when) {
  if (db.kind === "sqlite") {
    for (const verb of ["INSERT", "UPDATE"]) {
      await db.exec(`CREATE TRIGGER refuse_${verb} ${when} ${verb} ON computer_leases
        BEGIN SELECT RAISE(FAIL, 'lease write injected failure'); END`);
    }
  } else {
    await db.exec(`CREATE FUNCTION refuse_lease() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'lease write injected failure'; END $$;
      CREATE TRIGGER refuse_lease ${when} INSERT OR UPDATE ON computer_leases FOR EACH ROW EXECUTE FUNCTION refuse_lease()`);
  }
}

test("a different server or a mismatched key is refused before either write", async (t) => {
  const { store, db, rows } = await fixture(t);
  const a = next(run, "kept", "original");
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: null }, a), written(1));
  await failWrites(db, "BEFORE");
  for (const revision of [null, 1]) {
    const expected = { key: run, revision };
    assert.deepEqual(await store.moveComputerLease(other, expected, a), { kind: "wrong_server" });
    for (const change of [{ serverId: other }, { ownerId: "another" }, { subject: "mount" }, { resourceId: "other" }]) {
      const key = { ...run, ...change };
      assert.deepEqual(await store.moveComputerLease(server, expected, next(key, "ending", "wrong")), { kind: "wrong_key" });
    }
    assert.deepEqual(await rows(), [row(a, 1)]);
  }
});

test("a failure after a matching write rolls the transaction back, including the revision", async (t) => {
  const { store, db, rows } = await fixture(t);
  const first = next(run, "kept", "first");
  const second = next({ ...run, resourceId: "old" }, "ending", "second");
  for (const value of [first, second]) {
    assert.deepEqual(await store.moveComputerLease(server, { key: value.key, revision: null }, value), written(1));
  }
  const before = await rows();
  await failWrites(db, "AFTER");
  const fresh = { ...run, resourceId: "new" };
  for (const expected of [{ key: run, revision: 1 }, { key: fresh, revision: null }]) {
    const value = next(expected.key, "ending", "fail after write");
    await assert.rejects(store.moveComputerLease(server, expected, value), /lease write injected failure/);
    assert.deepEqual(await rows(), before);
  }
});

test("a key that cannot round-trip through the store cannot overwrite its normalized spelling", async (t) => {
  const { store, rows } = await fixture(t);
  const key = { ...run, ownerId: "name\ufffd" };
  const initial = next(key, "kept", "original");
  assert.deepEqual(await store.moveComputerLease(server, { key, revision: null }, initial), written(1));
  for (const ownerId of ["name\u0000", "name\ud800"]) {
    const alias = { ...key, ownerId };
    const change = next(alias, "ending", "different name");
    assert.deepEqual(await store.moveComputerLease(server, { key: alias, revision: 1 }, change), { kind: "wrong_key" });
  }
  assert.deepEqual(await rows(), [row(initial, 1)]);
});

test("a unique constraint outside the keeper index is still a store error", async (t) => {
  const { store, db, rows } = await fixture(t);
  await db.exec("CREATE UNIQUE INDEX test_one_record ON computer_leases (record)");
  const a = next(run, "ending", "same record");
  const b = { ...a, key: { ...run, resourceId: "other" } };
  assert.deepEqual(await store.moveComputerLease(server, { key: run, revision: null }, a), written(1));
  await assert.rejects(store.moveComputerLease(server, { key: b.key, revision: null }, b), { name: "StoreConstraint", rule: "unique" });
  assert.deepEqual(await rows(), [row(a, 1)]);
});

test("a read-only store snapshot cannot create a lease", async (t) => {
  const { store, rows } = await fixture(t);
  await store.snapshot(async (snapshot) => {
    await assert.rejects(snapshot.moveComputerLease(server, { key: run, revision: null }, next(run, "kept", "snapshot")), /only reads/);
  });
  assert.deepEqual(await rows(), []);
});

test("the internal lease writer stays out of every published serve declaration", async () => {
  // ServeOptions.openStore reaches Store even though the package does not export Store by name.
  const { reachableDeclarations } = await import("../scripts/prune-types.mjs");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const declarations = reachableDeclarations(root);
  assert.ok(declarations.size > 0);
  for (const file of declarations) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /\b(?:moveComputerLease|LeaseStore|computerLeaseWriter)\b/, file);
  }
});
