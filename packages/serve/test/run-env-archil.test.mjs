// A run's process picks its folder's mode the way its runner does: from the server's Archil settings
// (archil-settings.ts loadArchilSettings, read in adapter-run-spec.ts, cli-run-spec.ts, workflow-spec.ts and pane-loop.ts),
// in its environment or in the store's row. With the settings in the environment, the run's process gets them only if
// run-env.ts' list passes them (run-child-host.ts childEnv, forRun). A run under a user of its own, started with that
// list, that loses AGENTRUN_ARCHIL_REGION, _S3_URL and _IMAGE opens its local folder (Mode 1) while its runner holds the
// folder on Archil (Mode 2). The first computer it attaches then holds a synced folder, and the attach is refused.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const { forRun } = await import("../dist/runner/run-env.js");
const { ARCHIL_SETTINGS_ENV, loadArchilSettings } = await import("../dist/archil-settings.js");
const { localWorkspace } = await import("../dist/workspace/index.js");

/** A store with no saved Archil row: the server's settings are its environment's alone. */
const NO_ROW = { settings: { get: async () => undefined } };
/** A server started in Mode 2 by its environment. Every value is fake. */
const SERVER = {
  PATH: "/usr/bin:/bin",
  AGENTRUN_ARCHIL_REGION: "aws-us-east-1",
  AGENTRUN_ARCHIL_S3_URL: "https://s3.example.invalid",
  AGENTRUN_ARCHIL_IMAGE: `example/exec@sha256:${"a".repeat(64)}`,
};
/** `env` as a run's process is started with it: run-env.ts' list alone. */
const forTheRun = (env) => Object.fromEntries(Object.entries(env).filter(([name, value]) => forRun(name, value)));

test("a run started with run-env.ts' list picks the folder mode its runner holds: the server's Archil settings reach it", async () => {
  const runner = await loadArchilSettings(NO_ROW, SERVER);
  assert.deepEqual(runner, { region: SERVER.AGENTRUN_ARCHIL_REGION, s3Url: SERVER.AGENTRUN_ARCHIL_S3_URL, image: SERVER.AGENTRUN_ARCHIL_IMAGE }, "the runner is in Mode 2");
  assert.deepEqual(await loadArchilSettings(NO_ROW, forTheRun(SERVER)), runner, "the run's process holds the same settings, so it opens the folder its runner holds (Mode 2), not its local one");
  for (const name of Object.values(ARCHIL_SETTINGS_ENV)) assert.equal(forRun(name, SERVER[name]), true, `${name} reaches the run's process`);
});

test("a run receives the placement rule without the account keys", () => {
  const placement = { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" };
  const defaultKey = "fake-default", extraKey = "fake-extra";
  assert.deepEqual(forTheRun({ ...placement, ARCHIL_API_KEY: defaultKey, ARCHIL_API_KEY_AWS_US_EAST_1: extraKey }), placement);
});

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

test("what a run in the wrong mode meets: its local folder refuses the synced folder its runner's computer holds", async () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-run-env-archil-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const computer = fakeComputer(root, { readBack: { kind: "sync", epoch: 1 } });
  await assert.rejects(localWorkspace(root).attach(computer, { readBackOf, epoch: 1, sync: true }), (error) => {
    assert.equal(error.code, "REFUSED", error.message);
    assert.match(error.message, /it mounts a synced folder under epoch 1, not a bind of /);
    return true;
  });
});
