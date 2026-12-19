// Started by archil-box-region.test.mjs with the accounts already set before Serve loads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { paneCodex, regionalAgent } from "./archil-codex.mjs";
import { follow, serve, startInProcessRunner, withEnv } from "../support.mjs";
import { archilControlFetch } from "../archil-control-fake.mjs";
import { FakeArchilDisk } from "./archil-fake.mjs";
import { archilRegionsEnabled, keepPaneDisk } from "../../dist/archil-settings.js";
import { runEnv } from "../../dist/runner/run-env.js";

const east = "aws-us-east-1", key = "fake-east-account";

async function boot(t, region = "gcp-us-central1") {
  assert.equal(Object.hasOwn(process.env, "ARCHIL_API_KEY_AWS_US_EAST_1"), false);
  assert.equal(archilRegionsEnabled(runEnv()), true, "the runner sees the account held at startup");
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: region },
    ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const disk = new FakeArchilDisk();
  const control = archilControlFetch({ region: east, strict: true, disks: [{ id: disk.id }] });
  const opened = [];
  const makeDisk = options => { opened.push([options.disk, options.region]); return disk; };
  const definition = regionalAgent(t);
  const server = await serve(t, { runner: false, faux: undefined, archilControl: { fetch: control.fetch, makeDisk } });
  const made = await server.api("POST", "/agents", definition);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const workspace = { diskId: disk.id, region: east, scope: { kind: "workspace", id: null } };
  return { ...server, workspace, disk, opened, archil: { makeDisk, control: { fetch: control.fetch } } };
}

for (const region of ["gcp-us-central1", "aws-us-west-2"]) {
  test(`a regional account held at boot puts an unnamed pane on its workspace disk with a ${region} default`, { timeout: 60_000 }, async t => {
    const { api, store, data, workspace, disk, opened, archil } = await boot(t, region);
    await store.settings.put("archil.workspace-disk", workspace);
    const start = await api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    const run = start.body.run_id;
    assert.deepEqual((await store.runs.launch(run)).body.archil_disk, { disk_id: disk.id, kind: "workspace", region: east });
    // The in-process test runner takes its own explicit environment instead of runEnv.
    const close = await startInProcessRunner(data, { paneCodex, envWith: { ARCHIL_API_KEY_AWS_US_EAST_1: key }, archil });
    try {
      const { last } = await follow(api, run, ["working", "failed"], {
        done: (_rows, page) => page.status === "failed" || (page.state === "idle" && disk.calls.length > 0),
      });
      assert.equal(last.status, "working", (await store.runs.get(run)).summary);
      assert.deepEqual(opened, [[disk.id, east]]);
    } finally {
      await close();
    }
  });
}

test("a regional account held at boot keeps an agent disk's region on a headless launch", async t => {
  const { api, store, disk } = await boot(t);
  await store.settings.put("archil.agent.notes", { diskId: disk.id, region: east, scope: { kind: "agent", id: "notes" } });
  const start = await api("POST", "/agents/notes/runs", { input: { content: "Answer." } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.deepEqual((await store.runs.launch(start.body.run_id)).body.archil_disk, { disk_id: disk.id, kind: "agent", region: east });
});

test("a regional account held at boot keeps the checked region and uses the later workspace pin at purge", async t => {
  const { api, store, workspace, disk, opened } = await boot(t, east);
  await store.settings.put("archil.agent.notes", { diskId: "dsk-00000000000000ac" });
  const start = await api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const run = start.body.run_id;
  const launch = (await store.runs.launch(run)).body;
  assert.equal(launch.pane_disk_region, east);
  assert.equal(launch.archil_disk.kind, "agent");
  await store.settings.put("archil.workspace-disk", workspace);
  const claim = await store.claim(run, "runner-test", { leaseMs: 60_000 });
  await keepPaneDisk(store.settings, claim, workspace);
  await store.runs.update(claim, { state: "ended" });
  const gone = await api("DELETE", `/runs/${run}`);
  assert.equal(gone.status, 204, JSON.stringify(gone.body));
  assert.deepEqual(opened, [[disk.id, east]]);
});
