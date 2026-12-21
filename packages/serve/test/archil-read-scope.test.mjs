// A run whose launch named no disk reads its files from its agent's current disk row. When that row carries another
// agent's scope, the server must refuse it on every read route, as the launch does, and never open the other agent's
// disk: GET the run, its files, one file, a recording and the export.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { runKey } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const ARCHIL_NAMES = ["ARCHIL_API_KEY", "ARCHIL_API_KEY_AWS_US_WEST_2", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT"];
const EAST = "aws-us-east-1";
const WEST = "aws-us-west-2";
/** Agent `other`'s disk, in the west account. */
const OTHER_DISK = "dsk-3e2d0e1e000000d0";
/** Fake account keys for the default and the west accounts. */
const EAST_KEY = "fake-east-account-0001";
const WEST_KEY = "fake-west-account-0001";

test("a run with no launch disk never opens a disk whose settings row names another agent's scope", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ARCHIL_API_KEY: EAST_KEY, ARCHIL_API_KEY_AWS_US_WEST_2: WEST_KEY }, ARCHIL_NAMES);
  const control = archilControlFetch({ region: EAST, disks: [] });
  const opened = [];
  const disk = new FakeArchilDisk();
  const server = await serve(t, { archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: (given) => { opened.push([given.disk, given.region]); return disk; } } });
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", agent("notes"))).status, 201);
  // Its first run, before the agent had a disk row: its launch names no disk.
  const run = await api("POST", "/agents/notes/runs", { input: { content: "Write the report." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  await follow(api, runId, ["completed"]);

  // The other agent's disk holds a folder under notes's run paths, so a wrong open would answer from it.
  await disk.putObject(`${runKey("notes", runId)}/report.md`, Buffer.from("other agent's bytes"));
  await disk.putObject(`${runKey("notes", runId)}/../recordings/screen.webm`, Buffer.from("other agent's video"));
  await saveArchilSettings(store, { region: EAST, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  // notes's row now holds agent `other`'s disk, region and scope.
  await store.settings.put("archil.agent.notes", { diskId: OTHER_DISK, region: WEST, scope: { kind: "agent", id: "other" } });

  for (const path of [`/runs/${runId}`, `/runs/${runId}/files`, `/runs/${runId}/files/report.md`, `/runs/${runId}/files/recordings/screen.webm`, `/runs/${runId}/export`]) {
    const reply = await api("GET", path);
    assert.ok(!JSON.stringify(reply.body ?? "").includes("other agent's"), `${path} answered from the other agent's disk: ${reply.status}`);
    if (path.includes("/files")) assert.notEqual(reply.status, 200, `${path} must not read through another agent's disk row`);
  }
  assert.deepEqual(opened.filter(([id]) => id === OTHER_DISK), [], "the other agent's disk was never opened");
});
