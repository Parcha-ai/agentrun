// A run whose codemode script writes big files to its own folder: the store grows by a few times what the run wrote,
// never by a multiple that grows with how many files it wrote. The live view's commit log (pi_commit_writes) keeps no
// copy of what a call wrote: it held each nested call's arguments again at every commit while the script ran, so n big
// writes were logged about n times each. pi on the faux model, one codemode call. No key, no network.
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";
import { raw } from "./store-target.mjs";

const FAUX_CALL = new URL("./fixtures/faux-call.mjs", import.meta.url).pathname;
const MIB = 1024 * 1024;
const COUNT = 16;
const SIZE_MIB = 1;

/** The store's files in the data directory: the database, its WAL and its shared memory. */
const storeSize = (data) => readdirSync(data).filter((name) => /^store\.sqlite(-wal|-shm)?$/.test(name)).reduce((sum, name) => sum + statSync(join(data, name)).size, 0);

/** Runs `script` in one codemode call of agent `id`, to its end; the run's id. */
async function ran(api, id, script) {
  const run = await api("POST", `/agents/${id}/runs`, { input: { content: `Call codemode with ${JSON.stringify({ script })}.` } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 2000));
  return run.body.run_id;
}

/** The slowest of three reads of a run, in milliseconds. */
async function readMs(api, runId) {
  let worst = 0;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    assert.equal((await api("GET", `/runs/${runId}`)).status, 200);
    worst = Math.max(worst, performance.now() - started);
  }
  return Math.round(worst);
}

test("a run that writes big files to its folder grows the store by a few times what it wrote, and its commit log keeps no copy of them", { timeout: 240_000 }, async (t) => {
  const server = await serve(t, { faux: FAUX_CALL });
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("writer", { harness: "pi", tools: ["read", "write"] }))).status, 201);
  const small = await ran(api, "writer", 'await tools.write({ path: "small.txt", content: "s" }); return 1');
  const before = storeSize(server.data);
  const big = await ran(api, "writer", `const s = "b".repeat(${SIZE_MIB} * 1024 * 1024); for (let i = 0; i < ${COUNT}; i++) await tools.write({ path: "big-" + i + ".txt", content: s }); return ${COUNT};`);
  const grown = storeSize(server.data) - before;
  const written = COUNT * SIZE_MIB * MIB;

  const db = await raw(join(server.data, "store.sqlite"), { readOnly: true, timeout: 15_000 });
  let logged;
  try {
    logged = Number((await db.get("SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS bytes FROM pi_commit_writes WHERE run_id = ?", big)).bytes);
  } finally {
    await db.close();
  }
  const smallMs = await readMs(api, small);
  const bigMs = await readMs(api, big);
  t.diagnostic(`${written / MIB} MiB written: the store grew ${(grown / MIB).toFixed(1)} MiB, the commit log holds ${(logged / MIB).toFixed(2)} MiB; a read took ${bigMs} ms (a small run's: ${smallMs} ms)`);

  // The commit log held 352 MiB here (each nested call's arguments again at every commit of the script, and each task
  // whole at each of its writes); now about 0.35 MiB: a call's task is logged with its long strings cut, pi.live not at all.
  assert.ok(logged < written / 4, `the run's commit log holds ${(logged / MIB).toFixed(1)} MiB for ${written / MIB} MiB written`);
  // The store keeps the run's writes in the call's task and in its start entry (about twice), with the pages they free
  // and a WAL cut back at its checkpoints: about 4 times (65 MiB). It grew 469 MiB, more with each write the script added.
  assert.ok(grown < 8 * written, `the store grew ${(grown / MIB).toFixed(1)} MiB for ${written / MIB} MiB written`);
});
