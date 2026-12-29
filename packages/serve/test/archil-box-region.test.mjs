// A pane's Archil box runs in its workspace disk's region. Each disk carries its own region.
// A disk without exec cannot use an Archil box, even on a server with an AWS default.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { paneCodex, regionalAgent } from "./fixtures/archil-codex.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const { archilProviderSettings, archilRegionsEnabled, withArchilRegion, noExecRegionOf, runDiskKey } = await import("../dist/archil-settings.js");

const SRC = new URL("../src/", import.meta.url).pathname;
const sources = (dir = SRC) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []));

test("(a) where the region runs exec, the Archil provider is handed exactly the disk's Archil region, over any region given", () => {
  for (const region of ["aws-us-east-1", "aws-us-west-2", "aws-eu-west-1"]) {
    assert.equal(noExecRegionOf({ region }), undefined, `${region} runs exec`);
    assert.deepEqual(archilProviderSettings({ region }), { archilRegion: region });
    assert.deepEqual(withArchilRegion({ archilRegion: "aws-eu-west-1", other: "kept" }, { region }), { archilRegion: region, other: "kept" }, "the disk's region wins over a region given beside it");
  }
});

test("(b) where the region runs no exec, the Archil provider is handed no region, and with none it is not set up", () => {
  const region = "gcp-us-central1";
  assert.equal(noExecRegionOf({ region }), region);
  assert.deepEqual(archilProviderSettings({ region }), {});
  const given = { archilRegion: "aws-us-east-1", other: "kept" };
  assert.deepEqual(withArchilRegion(given, { region }, {}), given, "single-account claims keep the server's existing settings");
  assert.deepEqual(withArchilRegion(given, { region }, { AGENTRUN_ARCHIL_PLACEMENT: "workspace=gcp-us-central1" }), { other: "kept" });
  assert.deepEqual(archilProviderSettings(undefined), {}, "Mode 1: none");
  const setting = PROVIDERS.find((one) => one.id === "archil")?.settings?.find((one) => one.option === "region");
  assert.equal(setting?.name, "archilRegion");
  assert.equal(setting?.required, true, "a provider with no region is not set up: no Archil box in another region");
});

test("account selection needs placement or a configured regional key, including a non-enumerable key", () => {
  const env = { ARCHIL_API_KEY: "fake-test-key", AGENTRUN_ARCHIL_PLACEMENT: "  ", ARCHIL_API_KEY_AWS_US_EAST_1: "" };
  assert.equal(archilRegionsEnabled(env), false);
  assert.equal(archilRegionsEnabled({ AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1" }), true);
  Object.defineProperty(env, "ARCHIL_API_KEY_AWS_US_WEST_2", { value: "fake-test-key" });
  assert.equal(archilRegionsEnabled(env), true);
});

test("two workspace disks on one server select different providers after a placement change", async () => {
  const { workspaceDiskOf, workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const rows = {
    [workspaceDiskKey("notes")]: { diskId: "dsk-aaaaaaaaaaaaaaaa", region: "aws-us-west-2", scope: { kind: "workspace", id: "notes" } },
    [workspaceDiskKey("photos")]: { diskId: "dsk-bbbbbbbbbbbbbbbb" },
  };
  const store = { settings: { get: async key => rows[key] } };
  const region = "gcp-us-central1";
  const env = { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1", AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-eu-west-1" };
  const notes = await workspaceDiskOf(store, "notes", region);
  const photos = await workspaceDiskOf(store, "photos", region);
  assert.deepEqual(archilProviderSettings(notes, env), { archilRegion: "aws-us-west-2" });
  assert.deepEqual(archilProviderSettings(photos, env), {});
  assert.equal(noExecRegionOf(notes), undefined);
  assert.equal(noExecRegionOf(photos), region);
});

test("archilProviderSettings is the one source of archilRegion in serve, and a pane uses the claimed disk to override the provider settings", () => {
  const naming = sources().filter((file) => /\barchilRegion\b/.test(readFileSync(file, "utf8")));
  assert.deepEqual(naming.map((file) => file.slice(SRC.length)), ["archil-settings.ts"]);
  const pane = readFileSync(join(SRC, "runner/pane-loop.ts"), "utf8");
  assert.match(pane, /settings: withArchilRegion\(host\.computerDeps\?\.settings, archil, claimArchilEnv\(host\.env\)\)/);
  assert.match(pane, /const noExec = noExecRegionOf\(archil\)/);
});

test("Mode 1 pane admission ignores workspace placement while Archil storage is off", async t => {
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" },
    ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "ARCHIL_API_KEY"]);
  const { api, store } = await serve(t, { runner: false, fauxDocker: true });
  const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "docker" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const launch = (await store.runs.launch(started.body.run_id)).body;
  assert.equal(launch.archil_disk, undefined);
  assert.equal(launch.pane_disk_region, undefined);
});

test("regional keys present only at boot govern pane admission, claim and cleanup without placement", () => {
  // The SQLite guard can import Serve before this file runs. Start a fresh process with
  // the accounts already set so the normal startup path takes them out of process.env.
  const homeKey = "fake-default-account", eastKey = "fake-east-account";
  const fixture = file => new URL(`./fixtures/${file}.mjs`, import.meta.url);
  const child = spawnSync(process.execPath, ["--import", fixture("sqlite-guard-register").href, fixture("archil-regional-boot").pathname], {
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ARCHIL_API_KEY: homeKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey },
    encoding: "utf8", timeout: 90_000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stdout + child.stderr);
});

test("with regional keys alone pane readiness and the launch use the workspace disk over the default agent disk", async t => {
  const key = "fake-east-account", region = "aws-us-east-1", diskId = "dsk-00000000000000ab";
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY_AWS_US_EAST_1: key },
    ["AGENTRUN_ARCHIL_PLACEMENT", "ARCHIL_API_KEY", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const { api, store } = await serve(t, { runner: false });
  const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "archil" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await store.settings.put("archil.agent.notes", { diskId: "dsk-00000000000000ac" });
  await store.settings.put("archil.workspace-disk", { diskId, region, scope: { kind: "workspace", id: null } });
  const start = await api("POST", "/agents/notes/runs", { input: { content: "Hi" }, pane: "codex" });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.deepEqual((await store.runs.launch(start.body.run_id)).body.archil_disk, { disk_id: diskId, kind: "workspace", region });
  const other = await api("POST", "/agents/notes/runs", { input: { content: "Hi" } });
  assert.equal(other.body.error?.code, "agent_not_runnable", "a headless run still needs the GCP agent disk");
});

test("a single-account pane keeps the original launch without a separate disk region", async t => {
  const eastKey = "fake-east-account";
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: eastKey },
    ["AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE",
      ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_"))]);
  const { api, store } = await serve(t, { runner: false });
  const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "archil" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const start = await api("POST", "/agents/notes/runs", { input: { content: "Hi" }, pane: "codex" });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const launch = (await store.runs.launch(start.body.run_id)).body;
  assert.equal(launch.archil_disk, undefined);
  assert.equal(launch.pane_disk_region, undefined);
});

for (const source of ["regional", "legacy", "absent"]) for (const same of [true, false]) {
  const from = source === "absent" ? "no agent disk" : `a ${source} agent disk`;
  const result = same ? "can host a pane in the checked region" : "cannot move a pane into an unchecked region";
  test(`a pending workspace disk ${result} after admission with ${from}`, { timeout: 60_000 }, async t => {
    // Both accounts can run the box. Only the agent's region passed the computer check.
    const east = "aws-us-east-1", west = "aws-us-west-2", eastKey = "fake-east-account", westKey = "fake-west-account";
    const pinned = source === "regional", region = same ? east : west;
    withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: pinned ? west : east,
      ARCHIL_API_KEY: pinned ? westKey : eastKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey, ARCHIL_API_KEY_AWS_US_WEST_2: westKey },
    ["AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
    const disk = new FakeArchilDisk();
    const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
    const definition = regionalAgent(t);
    const { api, data, store } = await serve(t, { runner: false, faux: undefined, archilControl: { fetch: control.fetch } });
    const made = await api("POST", "/agents", definition);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const agentDisk = "dsk-00000000000000ac";
    if (pinned) await store.settings.put("archil.agent.notes", { diskId: agentDisk, region: east, scope: { kind: "agent", id: "notes" } });
    if (source === "legacy") await store.settings.put("archil.agent.notes", { diskId: agentDisk });
    const workspace = { diskId: disk.id, region, scope: { kind: "workspace", id: null } };
    await store.settings.put("archil.workspace-disk", { ...workspace, pending: true });
    const start = await api("POST", "/agents/notes/runs", { input: { content: "Hi" }, pane: "codex" });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    const run = start.body.run_id;
    const launch = (await store.runs.launch(run)).body;
    assert.deepEqual(launch.archil_disk, source === "absent" ? undefined
      : { disk_id: agentDisk, kind: "agent", ...(pinned ? { region: east } : {}) });
    await store.settings.put("archil.workspace-disk", workspace);
    let boxRequested = false;
    const close = await startInProcessRunner(data, {
      paneCodex, archil: { makeDisk: () => disk, control: { fetch: control.fetch } },
      // A legacy disk used the east default at admission. The runner now defaults to west.
      ...(source === "legacy" ? { envWith: { AGENTRUN_ARCHIL_REGION: west, ARCHIL_API_KEY: westKey } } : {}),
      computerForClaim: async () => { boxRequested = true; throw new Error("The pane requested a box."); },
    });
    try {
      if (same) {
        const { last } = await follow(api, run, ["working", "failed"], {
          done: (_rows, page) => page.status === "failed" || (page.state === "idle" && disk.calls.length > 0),
        });
        assert.equal(last.status, "working", (await store.runs.get(run)).summary);
        assert.deepEqual(await store.settings.get(runDiskKey(run)), { diskId: disk.id, region: east, kind: "workspace" });
        assert.equal(launch.pane_disk_region, pinned ? undefined : east);
        return;
      }
      await follow(api, run, ["failed"]);
      const failed = await api("GET", `/runs/${run}`);
      assert.equal(failed.status, 200);
      assert.match(failed.body.error?.message ?? "", /workspace disk.*aws-us-west-2.*Start a new pane/);
      assert.equal(boxRequested, false);
      assert.equal(control.requests.length, 0);
      assert.equal(await store.settings.get(runDiskKey(run)), undefined);
    } finally {
      await close();
    }
  });
}

const noArchilExec = {
  field: "definition.computer", reason: "not_set_up_here",
  message: "Archil needs its archilRegion setting, and this server names none: pick another provider for this agent's computer in Settings → Computers.",
};

for (const [missing, panes, placement, regional] of [
  ["regional accounts", true, false, false],
  ["placement", true, false, true],
  ["panes", false, true, true],
  ["the workspace account key", true, true, false],
]) {
  test(`without ${missing} a workspace disk does not change the agent's computer blocker`, async t => {
    const key = "fake-default-account", eastKey = "fake-east-account";
    withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: panes ? "1" : "0",
      AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: key,
      ...(placement ? { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" } : {}),
      ...(regional ? { ARCHIL_API_KEY_AWS_US_EAST_1: eastKey } : {}) },
      ["AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE",
        ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_"))]);
    const { api, store } = await serve(t, { runner: false });
    const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "archil" } }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.warnings.filter(issue => issue.field === "definition.computer"), [noArchilExec]);
    await store.settings.put("archil.workspace-disk", { diskId: "dsk-00000000000000ab", region: "aws-us-east-1", scope: { kind: "workspace", id: null } });
    const read = await api("GET", "/agents/notes");
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.run_blockers?.fields, [noArchilExec]);
    const start = await api("POST", "/agents/notes/runs", { input: { content: "Answer." } });
    assert.equal(start.status, 409);
    assert.deepEqual(start.body.error.fields, read.body.run_blockers.fields);
    assert.equal(start.body.error.message, read.body.run_blockers.message);
  });
}

test("agent create and edit warnings agree with GET before the first pane's workspace disk exists", async t => {
  const defaultKey = "fake-default-account", eastKey = "fake-east-account";
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "gcp-us-central1",
    AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1", ARCHIL_API_KEY: defaultKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey },
  ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const { api } = await serve(t, { runner: false });
  const computer = { kind: "sandbox", provider: "archil" };
  const made = await api("POST", "/agents", agent("notes", { computer }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const edited = await api("PUT", "/agents/notes/definition", { definition: { instructions: "Answer briefly.", computer } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const read = await api("GET", "/agents/notes");
  assert.equal(read.status, 200);
  assert.equal(read.body.run_blockers, null);
  for (const saved of [made, edited]) {
    assert.deepEqual(saved.body.warnings.filter(issue => issue.field === "definition.computer" && issue.reason === "not_set_up_here"), []);
  }
});

test("agent readiness uses a pending workspace disk's recorded region even after a placement change", async t => {
  const key = "fake-east-account";
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "gcp-us-central1",
    AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-west-2", ARCHIL_API_KEY_AWS_US_EAST_1: key },
  ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "ARCHIL_API_KEY_AWS_US_WEST_2"]);
  const { api, store } = await serve(t, { runner: false });
  const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "archil" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await store.agents.adoptWorkspace("notes", "team");
  const disk = { diskId: "dsk-00000000000000ab", region: "aws-us-east-1", scope: { kind: "workspace", id: "team" } };
  await store.settings.put("archil.workspace-disk.team", { ...disk, pending: true });
  const before = await api("GET", "/agents/notes");
  assert.equal(before.status, 200);
  assert.equal(before.body.run_blockers, null, "a pending disk keeps the region that has the sandbox");
  const waiting = await api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(waiting.status, 409);
  assert.match(waiting.body.error.message, /ready workspace disk/);
  const headless = await api("POST", "/agents/notes/runs", { input: { content: "Answer." } });
  assert.equal(headless.status, 409);
  assert.equal(headless.body.error.fields[0].message, "Archil needs its key ARCHIL_API_KEY saved: add it in Settings → Computers.");
  await store.settings.put("archil.workspace-disk.team", disk);
  const read = await api("GET", "/agents/notes");
  assert.equal(read.status, 200);
  assert.equal(read.body.run_blockers, null);
  const start = await api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.equal((await store.runs.launch(start.body.run_id)).body.archil_disk.region, disk.region);
});

test("pane admission requires its placed workspace disk and checks the box against that account", async t => {
  const key = "fake-default-account";
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "gcp-us-central1",
    AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1", ARCHIL_API_KEY: key, ARCHIL_API_KEY_AWS_US_EAST_1: "fake-placement-key" },
  ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const fake = archilControlFetch({ region: "aws-us-east-1", strict: true });
  const { api, store } = await serve(t, { runner: false, archilControl: { fetch: fake.fetch, makeDisk: () => new FakeArchilDisk() } });
  const made = await api("POST", "/agents", agent("notes", { computer: { kind: "sandbox", provider: "archil" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const before = await api("GET", "/agents/notes");
  assert.equal(before.status, 200);
  assert.equal(before.body.run_blockers, null, "the first pane can use the configured workspace region before the disk is made");
  const ordinary = await api("POST", "/agents/notes/runs", { input: { content: "Answer." } });
  assert.equal(ordinary.status, 409);
  assert.deepEqual(ordinary.body.error.fields, [noArchilExec]);
  assert.equal(ordinary.body.error.message, noArchilExec.message);
  const start = () => api("POST", "/agents/notes/runs", { input: { content: "" }, pane: "codex" });
  const missing = await start();
  assert.equal(missing.status, 409);
  assert.match(missing.body.error?.message ?? "", /workspace disk.*POST .*workspace\/disk/, JSON.stringify(missing.body));
  assert.equal((await store.runs.list({})).length, 0);
  assert.equal(fake.requests.length, 0);
  const disk = await api("POST", "/workspace/disk");
  assert.equal(disk.status, 200, JSON.stringify(disk.body));
  const requests = fake.requests.length;
  const read = await api("GET", "/agents/notes");
  assert.equal(read.status, 200);
  assert.equal(read.body.run_blockers, null, "the Archil sandbox can run on the workspace disk");
  assert.equal(fake.requests.length, requests, "the agent read makes no control-plane request");
  const started = await start();
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const launch = await store.runs.launch(started.body.run_id);
  assert.deepEqual(launch.body.archil_disk, { disk_id: disk.body.workspace_disk.disk_id, kind: "workspace", region: "aws-us-east-1" });
  const headless = await api("POST", "/agents/notes/runs", { input: { content: "Answer." } });
  assert.equal(headless.status, 409);
  assert.equal(headless.body.error?.code, "agent_not_runnable", "a GCP headless run cannot start an AWS box");
  assert.deepEqual(headless.body.error.fields, [noArchilExec]);
  assert.equal(headless.body.error.message, ordinary.body.error.message);
  const named = await api("POST", "/agents/notes/runs", { input: { content: "Answer." },
    archil_disk: { disk_id: disk.body.workspace_disk.disk_id } });
  assert.equal(named.status, 202, JSON.stringify(named.body));
  assert.deepEqual((await store.runs.launch(named.body.run_id)).body.archil_disk,
    { disk_id: disk.body.workspace_disk.disk_id, kind: "launch", region: "aws-us-east-1" },
    "a headless run names the same regional disk explicitly");
});
