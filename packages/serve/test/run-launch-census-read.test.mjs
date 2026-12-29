// The launch reads and the census (store.ts Runs.launch, launchWithCensus, launchWithCensusDigest), on SQLite and Postgres:
//   - the plain read's SQL result holds no census, whatever the launch's is;
//   - the digest read's SQL result holds the digest the readers compare (run-census.ts censusDigest), never the text;
//   - the text read holds the text;
//   - a cut read of a file answers by the census as it is: cut by it, withheld under a marker, withheld when it can't be
//     read, and never as a run with no census when the store didn't say.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { onPostgres, PG_URL, raw, schemaOf } from "./store-target.mjs";

const { CENSUS_UNSCANNED, Connection, PgConnection, SCHEMA_VERSION, storeOver } = await import("../dist/store/index.js");
const { censusDigest, censusOf } = await import("../dist/run-census.js");
const { runCutValues } = await import("../dist/run-cut.js");
const { readRunFile } = await import("../dist/run-reads-over-store.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const KEY = `not-a-secret-${"launch-read-key"}-51d0aa`;
const SEAL = Buffer.alloc(32, 5);
const SEALED = new Uint8Array([7, 7, 7, 1]);
/** A census as text, past ASCII so a digest of anything but its UTF-8 bytes differs. */
const CENSUS = JSON.stringify({ v: 1, files: { "ñandú → ✓ 𝄞": { mac: "aa", cut: [] } } });

/** A second store on `place` whose connection keeps each row its launch SELECTs answered (`rows`), as the database gave it. */
async function recorded(t, place) {
  const connection = onPostgres ? await PgConnection.open({ url: PG_URL, schema: schemaOf(place) }) : await Connection.open(place);
  const rows = [];
  const seen = new Proxy(connection, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
      return async (sql, ...params) => {
        const row = await target.get(sql, ...params);
        if (/\bFROM run_launch\b/.test(sql)) rows.push(row);
        return row;
      };
    },
  });
  t.after(() => connection.close());
  return { store: storeOver(seen, () => T0, SCHEMA_VERSION), rows };
}

/** A store with run "run-1", its launch's census set to `census`. */
async function launched(t, census) {
  const { store, file, dir } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Answer." } }, sealed: null });
  const setCensus = async (text) => {
    const db = await raw(file);
    try { await db.run("UPDATE run_launch SET census = ? WHERE run_id = ?", text, "run-1"); } finally { await db.close(); }
  };
  await setCensus(census);
  return { store, file, dir, setCensus };
}

test("the plain launch read's SQL result holds no census, and its row names none", async (t) => {
  const { file } = await launched(t, CENSUS);
  const { store, rows } = await recorded(t, file);
  const row = await store.runs.launch("run-1");
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["body", "created_at", "run_id", "sealed"], "the columns the database answered");
  assert.deepEqual(Object.keys(row).sort(), ["body", "createdAt", "runId", "sealed"], "no field of the row says anything of a census");
  assert.deepEqual(row.body, { input: { content: "Answer." } });
});

test("the digest read's SQL result holds the census's digest as the readers make it, null for none, and never the text", async (t) => {
  const { file, setCensus } = await launched(t, null);
  const { store, rows } = await recorded(t, file);
  assert.equal((await store.runs.launchWithCensusDigest("run-1")).censusDigest, null, "no census: null");
  for (const census of [CENSUS, CENSUS_UNSCANNED, JSON.stringify({ v: 1, files: {}, pad: "é".repeat(200_000) })]) {
    await setCensus(census);
    rows.length = 0;
    const row = await store.runs.launchWithCensusDigest("run-1");
    assert.equal(row.censusDigest, censusDigest(census));
    assert.deepEqual(Object.keys(rows[0]).sort(), ["body", "census_digest", "created_at", "run_id", "sealed"]);
    assert.ok(JSON.stringify(rows[0]).length < 1_000, "the text did not leave the database");
  }
  await assert.rejects(store.runs.launchWithCensusDigest("run-none"), (error) => error.name === "StoreLaunchMissing");
});

test("the census read gives the text as it was written, null for none", async (t) => {
  const { store, setCensus } = await launched(t, null);
  assert.equal((await store.runs.launchWithCensus("run-1")).census, null);
  await setCensus(CENSUS);
  assert.equal((await store.runs.launchWithCensus("run-1")).census, CENSUS);
  await assert.rejects(store.runs.launchWithCensus("run-none"), (error) => error.name === "StoreLaunchMissing");
});

const cutDeps = { serverSecrets: () => [], sealKey: SEAL };

/** `store` with its launch reads as `reads` makes each from the store's own ({name: (read) => (runId) => row}). */
const withReads = (store, reads) => ({
  ...store, commands: store.commands.bind(store),
  runs: { ...store.runs, ...Object.fromEntries(Object.entries(reads).map(([name, make]) => [name, make(store.runs[name])])) },
});

test("a launch read that says nothing of the census makes the run's cut unreadable, never the cut of a run with no census", async (t) => {
  const { store } = await launched(t, CENSUS);
  const silent = (read) => async (runId) => {
    const { census: _, censusDigest: __, ...row } = await read(runId);
    return row;
  };
  const names = ["launch", "launchWithCensusDigest"].filter((name) => store.runs[name]);
  const unread = withReads(store, Object.fromEntries(names.map((name) => [name, silent])));
  assert.equal(await runCutValues(cutDeps, unread, "run-1"), "unreadable", "not read is not \"no census\"");
  assert.deepEqual(await runCutValues(cutDeps, store, "run-1"), { values: [], censusDigest: censusDigest(CENSUS) }, "read: the census named");
});

/** What a cut read of the run's file `path` answers over `store`: its text, or its refusal's code. */
async function cutRead(store, workspace, path) {
  let body;
  const res = { destroyed: false, writeHead: () => undefined, end: (bytes) => { body = bytes; } };
  try {
    await readRunFile(store, "run-1", path, { method: "GET", headers: {} }, res, new URL("http://x/?cut=run"), {
      env: {}, runWorkspace: async () => workspace, runFacts: async () => undefined, withheld: async () => false, context: BACKGROUND_CONTEXT, sealKey: SEAL,
      cutValues: (from, runId) => runCutValues(cutDeps, from, runId),
    });
  } catch (error) {
    return error.code;
  }
  return Buffer.from(body).toString("utf8");
}

test("a cut read of a file answers by the census an end wrote: cut by it, withheld under a marker or when its text can't be read, cut of the values alone with none", async (t) => {
  const { store, file, dir, setCensus } = await launched(t, null);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "notes.txt"), `seen ${KEY} here\n`);
  const workspace = localWorkspace(work);
  const json = JSON.stringify(await censusOf(workspace, [KEY], SEAL));

  const db = await raw(file);
  try { await db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", SEALED, "run-1"); } finally { await db.close(); }
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 30_000 }), { state: "ended", summary: "Done.", census: { json, sealed: SEALED } });
  assert.equal(await cutRead(store, workspace, "notes.txt"), "seen [redacted] here\n", "cut by the census its end wrote");

  const failing = withReads(store, { launchWithCensus: () => async () => { throw new Error("the read failed"); } });
  assert.equal(await cutRead(failing, workspace, "notes.txt"), "forbidden", "its text not read: withheld");
  await setCensus(CENSUS_UNSCANNED);
  assert.equal(await cutRead(store, workspace, "notes.txt"), "forbidden", "a marker: withheld");
  await setCensus(null);
  assert.equal(await cutRead(store, workspace, "notes.txt"), `seen ${KEY} here\n`, "no census: the values alone cut it");
});
