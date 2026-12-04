// A run's files read while its agent's purge runs (GREP-3P2, GREP-3J2). DELETE /v2/agents/{agent_id} of an archived agent
// made here (agent-delete.ts purgeAgent) marks the agent purging, deletes its Archil disk, and only then writes each of
// its runs' tombstones. A read of a run's files in between found the run live, asked Archil for its folder on a disk
// Archil no longer has, and answered 500 with a Sentry issue. It answers 410 purged, as every route of the run answers
// once its tombstone is written: what it asks for is going, and no fault is said. A disk gone with no purge begun is
// still Archil's failure (5xx), never a 410.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { runKey } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { raw } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const ARCHIL_NAMES = ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"];
const REGION = "aws-us-east-1";
/** What Archil's file API says of a disk it no longer has (the fake's `gone`). */
const GONE = { region: REGION, words: "disk not found" };

/** A server in Archil mode (Mode 2) whose every disk's file API is `disk` (as `wrap` reaches it), and an agent made here
 *  with one completed run whose folder on the agent's disk `disk.id` holds report.md: the agent's and the run's ids. */
async function agentOnDisk(t, control, disk, options = {}, wrap = (one) => one) {
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ARCHIL_NAMES);
  const server = await serve(t, { ...options, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => wrap(disk, server) } });
  const { api, store } = server;
  const agentId = "purged-reader";
  assert.equal((await api("POST", "/agents", agent(agentId))).status, 201);
  const run = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Write the report." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  const runId = run.body.run_id;
  // The run's folder on its agent's disk, as a runner in Mode 2 leaves it: its launch record names the agent's disk
  // (run-disk.ts, kind "agent"), which outlives the agent's disk row.
  await storeAgentDisk(store, agentId, { diskId: disk.id });
  await launchOnAgentDisk(server.data, runId, disk.id);
  await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  await disk.putObject(`${runKey(agentId, runId)}/report.md`, Buffer.from("# The report"));
  const read = await api("GET", `/runs/${runId}/files/report.md`);
  assert.equal(read.status, 200, `the run's file is read from its disk before the purge: ${JSON.stringify(read.body)}`);
  return { ...server, agentId, runId };
}

/** Run `runId`'s launch record naming its agent's disk `diskId`, and the run's disk with it, as a Mode 2 claim records
 *  them, written into the store's file. */
async function launchOnAgentDisk(data, runId, diskId) {
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    const changed = await db.run("UPDATE run_launch SET body = json_set(body, '$.archil_disk', json(?)) WHERE run_id = ?", JSON.stringify({ disk_id: diskId, kind: "agent" }), runId);
    assert.equal(changed.changes, 1, "the run's launch record names the disk");
    assert.equal((await db.run("UPDATE runs SET disk = ? WHERE id = ?", diskId, runId)).changes, 1, "and the run its disk");
  } finally {
    await db.close();
  }
}

/** The reads of a run's files a caller makes: its list, one file, one recording. */
const reads = (runId) => [`/runs/${runId}/files`, `/runs/${runId}/files/report.md`, `/runs/${runId}/files/recordings/screen.webm`];

test("a run's files read while its agent's purge runs, after its disk was deleted and before its tombstone, answer 410 purged, not 500; once the purge ends, 410 still", { timeout: 120_000 }, async (t) => {
  const own = "dsk-3e2d0e1e00000001";
  const control = archilControlFetch({ region: REGION, strict: true, disks: [{ id: own, name: "its-own-disk" }] });
  const disk = new FakeArchilDisk();
  disk.id = own;
  const gate = { runId: undefined, held: undefined, reach: undefined };
  const { api, agentId, runId } = await agentOnDisk(t, control, disk, {
    agentDeleteAt: async (at, id) => {
      // Held once the run's things are gone and before its tombstone is written: the window the reads fell in.
      if (at !== "run_forgotten" || id !== gate.runId || !gate.held) return;
      gate.reach();
      await gate.held;
    },
  });
  gate.runId = runId;
  assert.equal((await api("POST", `/agents/${agentId}/archive`)).status, 200);

  let release;
  gate.held = new Promise((resolve) => (release = resolve));
  const reached = new Promise((resolve) => (gate.reach = resolve));
  const deleting = api("DELETE", `/agents/${agentId}`);
  await reached;
  assert.equal(control.disks.has(own), false, "the agent's disk is deleted at Archil");
  // Archil's file API answers for the deleted disk as for one it no longer has.
  disk.gone = GONE;
  assert.equal((await api("GET", `/runs/${runId}`)).status, 200, "the run is not a tombstone yet");
  for (const path of reads(runId)) {
    const answer = await api("GET", path);
    assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], `GET ${path} while the purge runs: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.error.details?.run_id, runId, "its details name the run");
  }
  release();
  assert.equal((await deleting).status, 204);
  for (const path of reads(runId)) {
    const answer = await api("GET", path);
    assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], `GET ${path} after the purge: ${JSON.stringify(answer.body)}`);
  }
});

test("a run's file read whose agent's purge began after the read found the run live (the disk gone under the read) answers 410 purged; the disk gone with no purge begun is still 5xx", { timeout: 120_000 }, async (t) => {
  const own = "dsk-3e2d0e1e00000002";
  const control = archilControlFetch({ region: REGION, strict: true, disks: [{ id: own, name: "its-own-disk" }] });
  const disk = new FakeArchilDisk();
  disk.id = own;
  const race = racing();
  const { api, agentId, runId } = await agentOnDisk(t, control, disk, {}, race.wrap);
  race.agentId = agentId;

  // Archil down with no purge: its failure, said as one (and a fault), never a 410.
  race.when = () => true;
  const down = await api("GET", `/runs/${runId}/files/report.md`);
  assert.ok(down.status >= 500, `a disk gone with no purge begun is Archil's failure: ${down.status} ${JSON.stringify(down.body)}`);
  disk.gone = undefined;

  race.when = () => true;
  race.purge = true;
  const answer = await api("GET", `/runs/${runId}/files/report.md`);
  assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], JSON.stringify(answer.body));
  assert.equal(answer.body.error.details?.run_id, runId);
});

test("a run's export whose agent's purge begins after its files were listed, before their folder is opened again to read them, answers 410 purged, not 500", { timeout: 120_000 }, async (t) => {
  const own = "dsk-3e2d0e1e00000003";
  const control = archilControlFetch({ region: REGION, strict: true, disks: [{ id: own, name: "its-own-disk" }] });
  const disk = new FakeArchilDisk();
  disk.id = own;
  const race = racing();
  const { api, agentId, runId } = await agentOnDisk(t, control, disk, {}, race.wrap);
  race.agentId = agentId;
  assert.equal((await api("GET", `/runs/${runId}/export`)).status, 200, "the run exports before the purge");

  // Each open of the run's folder asks the disk for its folder's key itself (a listing of exactly runKey); its files'
  // listing asks under it. The second open is the one the export makes to read the files it listed.
  const folder = runKey(agentId, runId);
  let opens = 0;
  race.when = (name, [prefix]) => name === "listPage" && prefix === folder && ++opens === 2;
  race.purge = true;
  const answer = await api("GET", `/runs/${runId}/export`);
  assert.equal(opens, 2, "the purge began at the export's second open");
  assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], JSON.stringify(answer.body));
  assert.equal(answer.body.error.details?.run_id, runId);
});

/** A disk wrapper (agentOnDisk's `wrap`) for a race: the first disk call `when(name, args)` holds first lets the agent's
 *  purge begin (its mark, as purgeAgent writes it) when `purge` is set, then answers as a disk Archil no longer has. */
function racing() {
  const race = { when: undefined, purge: false, agentId: undefined };
  race.wrap = (one, server) => new Proxy(one, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return async (...args) => {
        if (race.when?.(name, args)) {
          race.when = undefined;
          if (race.purge) await server.store.settings.put(`agent.purging.${race.agentId}`, true);
          target.gone = GONE;
        }
        return value.apply(target, args);
      };
    },
  });
  return race;
}
