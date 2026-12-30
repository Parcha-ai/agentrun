// GET /runs/{id}/recordings (run-recordings-read.ts): the run read's computer kind and recordings alone, cut and refused
// as the run read is, read afresh, and never from the run's journal.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { follow, runDir, serve, startRun } from "./support.mjs";

const { runRecordings } = await import("../dist/run-recordings-read.js");
const { runCutValues } = await import("../dist/run-cut.js");
const { purgedRun } = await import("../dist/purged-workflow.js");
const { openSqliteStore } = await import("../dist/store/index.js");

const TAG = "0327421a8b52a0f5badfd67a085ff054c7c3753b978d019a525a8413898f114c";
const box = (type, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
/** A finished file's trailer is its mfra box; one still being written has none. */
const video = (finished) => Buffer.concat([box("ftyp", Buffer.from("isom")), box("moov"), ...(finished ? [box("mfra")] : [])]);
const record = async (data, run, name, finished = true) => {
  // Where the runner records it (workspace/paths.ts recordingsFolder), its agent's folder name as runDir finds it.
  const folder = join(data, "recordings", basename(dirname(dirname(runDir(data, run)))), run);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), video(finished));
  return join(folder, name);
};
/** What the run read says of the same two fields. */
const ofRunRead = async (api, run) => {
  const { status, body } = await api("GET", `/runs/${run}`);
  assert.equal(status, 200);
  return { run_id: run, computer: body.computer ? { kind: body.computer.kind } : null, recordings: body.recordings };
};
const readOf = async (api, run) => {
  const { status, body } = await api("GET", `/runs/${run}/recordings`);
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};

test("it says what the run read says, a value the run holds cut from a path in both", async (t) => {
  const { api, data } = await serve(t);
  const secret = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
  const { run_id } = await startRun(api, "cut", `Use ${secret} for it.`);
  await follow(api, run_id, ["completed"]);
  assert.deepEqual(await readOf(api, run_id), { run_id, computer: null, recordings: [] });
  await record(data, run_id, `${TAG}.mp4`);
  await record(data, run_id, `desk-${secret}.mp4`);
  const read = await readOf(api, run_id);
  assert.equal(read.recordings.length, 2);
  assert.ok(!JSON.stringify(read).includes(secret), "the value is in no path and no computer");
  assert.deepEqual(read.recordings.map((one) => one.path).sort(), [`recordings/${TAG}.mp4`, "recordings/desk-[redacted].mp4"].sort());
  assert.deepEqual(read, await ofRunRead(api, run_id));
  assert.equal((await api("GET", "/capabilities")).body.features.runs.recordings, true);
});

test("a run whose sign-ins can't be read back lists none, and a deleted one is 410 right after a read that worked", async (t) => {
  const { api, data } = await serve(t);
  const { run_id } = await startRun(api, "held", "Hello.");
  await follow(api, run_id, ["completed"]);
  await record(data, run_id, `${TAG}.mp4`);
  assert.equal((await readOf(api, run_id)).recordings.length, 1);
  const db = await raw(join(data, "store.sqlite"), { timeout: 15_000 });
  const seal = async (bytes) => assert.equal((await db.get("SELECT count(*) AS n FROM run_launch WHERE run_id = ?", run_id)).n, 1) ?? db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", bytes, run_id);
  try {
    await seal(new Uint8Array(40).fill(7));
    assert.deepEqual(await readOf(api, run_id), { run_id, computer: null, recordings: [] }, "nothing kept from the read before");
    await seal(null);
  } finally {
    await db.close();
  }
  assert.equal((await readOf(api, run_id)).recordings.length, 1);
  assert.equal((await api("DELETE", `/runs/${run_id}`)).status, 204);
  const gone = await api("GET", `/runs/${run_id}/recordings`);
  assert.deepEqual([gone.status, gone.body.error.code], [410, "purged"]);
  const missing = await api("GET", "/runs/01a2aaaa-0000-7000-8000-000000000000/recordings");
  assert.deepEqual([missing.status, missing.body.error.code], [404, "not_found"]);
});

/** A store of its own, and what a read of `run` reads there with the real cut: `journal` counts its journal reads. */
async function own(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-recordings-read-"));
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server" });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const seen = { journal: 0, asked: [] };
  const watched = new Proxy(store, { get: (from, name) => {
    if (name === "readJournal") seen.journal += 1;
    const value = from[name];
    return typeof value === "function" ? value.bind(from) : value;
  } });
  const files = [{ path: `recordings/${TAG}.mp4`, computer: TAG, seconds: 1, bytes: 9, finished: false }];
  const read = (id, over = {}) => runRecordings(watched, id, {
    recordings: async (...asked) => (seen.asked.push(asked), files),
    cut: (run) => runCutValues({ serverSecrets: () => [], sealKey: undefined }, watched, run), purged: purgedRun, ...over,
  });
  return { store, seen, read, files };
}
const launch = (more = {}) => ({ body: { input: { content: "Go." }, title: "t", place: { mode: "runner" }, ...more } });

test("the computer is the one the run started with, whatever its agent became, and its kind alone is said", async (t) => {
  const { store, read, seen } = await own(t);
  await store.agents.create({ id: "a1", name: "One" }, { id: "r1", kind: "agentic", body: { instructions: "Go.", tools: [], computer: { kind: "desktop", provider: "my-own-laptop", record: true } } });
  await store.runs.create({ id: "old", agentId: "a1", revisionId: "r1" }, launch());
  await store.agents.addRevision({ agentId: "a1", id: "r2", kind: "agentic", body: { instructions: "Go.", tools: [], computer: { kind: "browser", provider: "browserbase" } } });
  await store.runs.create({ id: "new", agentId: "a1", revisionId: "r2" }, launch());
  await store.agents.create({ id: "a2", name: "Two" }, { id: "r3", kind: "agentic", body: { instructions: "Go.", tools: [] } });
  await store.runs.create({ id: "placed", agentId: "a2", revisionId: "r3" }, launch({ place: { mode: "sandbox", box: "docker" } }));
  await store.runs.create({ id: "none", agentId: "a2", revisionId: "r3" }, launch());
  const kinds = {};
  for (const id of ["old", "new", "placed", "none"]) kinds[id] = (await read(id)).computer;
  assert.deepEqual(kinds, { old: { kind: "desktop" }, new: { kind: "browser" }, placed: { kind: "sandbox" }, none: null });
  assert.ok(!JSON.stringify(await read("old")).includes("my-own-laptop"), "never which computer it is");
  assert.equal(seen.journal, 0, "no read of a run's journal");
});

test("a run at work is read afresh and its files are not over; one deleted while it was read is 410, never its files", async (t) => {
  const { store, read, seen, files } = await own(t);
  await store.agents.create({ id: "a1", name: "One" }, { id: "r1", kind: "agentic", body: { instructions: "Go.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "a1", revisionId: "r1" }, launch());
  assert.deepEqual((await read("run")).recordings, files);
  files[0] = { ...files[0], bytes: 20 };
  assert.equal((await read("run")).recordings[0].bytes, 20);
  assert.deepEqual(seen.asked, [["a1", "run", null], ["a1", "run", null]], "asked each time, with no end");
  assert.equal(await read("nobody"), undefined);
  // The delete's row as the store reads it once the delete is written, from the moment the files are listed.
  let gone = false;
  const runs = new Proxy(store.runs, { get: (from, name) => name === "get" ? async (id) => ({ ...(await from.get(id)), ...(gone ? { purgedAt: 5 } : {}) }) : typeof from[name] === "function" ? from[name].bind(from) : from[name] });
  const deleting = new Proxy(store, { get: (from, name) => name === "runs" ? runs : typeof from[name] === "function" ? from[name].bind(from) : from[name] });
  await assert.rejects(runRecordings(deleting, "run", { recordings: async () => ((gone = true), files), cut: async () => ({ values: [] }), purged: purgedRun }), (error) => error.code === "purged");
});

test("a file still written reads unfinished while its run goes, and grows from one read to the next", async (t) => {
  const { api, data } = await serve(t, { runner: false });
  const { run_id } = await startRun(api, "going", "Hello.");
  const file = await record(data, run_id, `${TAG}.mp4`, false);
  const first = await readOf(api, run_id);
  assert.equal(first.recordings[0].finished, false);
  await appendFile(file, box("free", Buffer.alloc(100)));
  const second = await readOf(api, run_id);
  assert.equal(second.recordings[0].bytes, first.recordings[0].bytes + 108);
  assert.deepEqual(second, await ofRunRead(api, run_id));
});
