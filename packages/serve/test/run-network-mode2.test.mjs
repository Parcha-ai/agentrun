// A Mode 2 run's shell under its launch's network (RunCreate `network`, the operator's: run-launch.ts), both ways a
// runner runs a claim: in its own process, and each run in a process of its own (run-child.ts), which reaches its folder
// on the disk through the runner's Workspace across the run channel, its exec's options with it. With no computer, each
// bash command runs on Archil's serverless exec (run-tools.ts): under none with its egress denied, and it still runs;
// under open with Archil's default. The server's runner is apart (--no-runner) and one runner of its own runs on the same
// data (support.mjs startInProcessRunner, its Archil disk the fake). The model is faux (fixtures/faux-call.mjs: it calls
// bash once). No key is real, nothing leaves this machine.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, client, follow, startInProcessRunner, startServe, whenFree, withEnv, writableTree } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { launchUnderFloor } = await import("../dist/run-launch.js");

const CALL = new URL("./fixtures/faux-call.mjs", import.meta.url).pathname;
const REGION = "aws-us-east-1";
const FAKE_ARCHIL = "fake-test-key-archil-network-0001";
const KEYS = { ARCHIL_API_KEY: FAKE_ARCHIL };
const UNSET = ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_SEAL_KEY", "AGENTRUN_BOX_ALLOW", "AGENTRUN_API_ONLY", "AGENTRUN_WORKSPACE_TOKENS"];
const COMMAND = "printf offline > ran.txt";

for (const apart of [false, true]) {
  const where = apart ? "each run in a process of its own" : "in the runner's own process";
  test(`Mode 2 with no computer: a run launched with network none runs each bash command on Archil's exec with its egress denied, and it runs; one launched open keeps Archil's default: ${where}`, { timeout: 180_000 }, async (t) => {
    withEnv(t, KEYS, [...Object.keys(KEYS), ...UNSET]);
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-network-mode2-"));
    const data = join(dir, "agents");
    const server = await startServe({ data, port: 0, faux: CALL, runnerApart: true, mcpLoopback: true, drainTimeout: "5s" });
    const store = await openSqliteStore({ dataDir: data, role: "runner" });
    let runner;
    t.after(async () => {
      await runner?.();
      await store.close().catch(() => {});
      await server.close();
      await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
    });
    await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    const disk = new FakeArchilDisk();
    const control = archilControlFetch({ region: REGION });
    const lines = [];
    const log = (line) => void lines.push(line);
    runner = await startInProcessRunner(data, {
      faux: CALL,
      mcpOwn: server.own,
      log,
      ...(apart ? { childRuns: { log } } : {}),
      archil: { makeDisk: () => disk, control: { baseUrl: control.baseUrl, fetch: control.fetch } },
    });
    const api = client(server.baseUrl, server.token);
    const saved = await whenFree(() => api("POST", "/agents", agent("shell", { tools: ["read", "write", "bash"], tool_settings: { bash: { permission: "allow" } } })));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const sent = [];
    for (const network of ["none", "open"]) {
      const started = await whenFree(() => api("POST", "/agents/shell/runs", { input: { content: `Call bash with ${JSON.stringify({ command: COMMAND })}.` }, network }));
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const runId = started.body.run_id;
      await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
      const run = (await api("GET", `/runs/${runId}`)).body;
      assert.equal(run.status, "completed", `${JSON.stringify(run)}\n${lines.join("\n")}`);
      const ran = [...disk.files.keys()].find((key) => key.includes(runId) && key.endsWith("/ran.txt"));
      assert.ok(ran, `the command ran in the run's folder: ${[...disk.files.keys()].filter((key) => key.includes(runId)).join(", ")}`);
      assert.equal(new TextDecoder().decode(disk.files.get(ran)), "offline");
      const execs = disk.calls.filter((call) => call.op === "exec" && call.command.includes("printf offline"));
      sent.push(execs.at(-1)?.network);
    }
    assert.deepEqual(sent, [{ egress: { default: "deny" } }, undefined], "none's exec is sent with its egress denied, open's with Archil's default");
    assert.deepEqual(lines.filter((line) => /asked the store for|may not call the store/.test(line)), [], "nothing the run's process asked of the store was refused");
  });
}

for (const apart of [false, true]) {
  const where = apart ? "each run in a process of its own" : "in the runner's own process";
  test(`Mode 2 with no computer, a launch written before its server stamped a network (it names none), claimed by a runner under the closed floor: its shell's Archil exec runs with its egress denied; one that names open keeps Archil's default: ${where}`, { timeout: 180_000 }, async (t) => {
    withEnv(t, KEYS, [...Object.keys(KEYS), ...UNSET]);
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-network-floor-"));
    const data = join(dir, "agents");
    // A server of its own stamps nothing on a launch that names no network, as one before the floor did.
    const server = await startServe({ data, port: 0, faux: CALL, runnerApart: true, mcpLoopback: true, drainTimeout: "5s" });
    const store = await openSqliteStore({ dataDir: data, role: "runner" });
    let runner;
    t.after(async () => {
      await runner?.();
      await store.close().catch(() => {});
      await server.close();
      await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
    });
    await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    const disk = new FakeArchilDisk();
    const control = archilControlFetch({ region: REGION });
    const lines = [];
    const log = (line) => void lines.push(line);
    // The runner, upgraded, behind a backend (AGENTRUN_API_ONLY): its closed floor (box-settings.ts closedFloorIn).
    runner = await startInProcessRunner(data, {
      faux: CALL,
      mcpOwn: server.own,
      log,
      envWith: { AGENTRUN_API_ONLY: "1" },
      ...(apart ? { childRuns: { log } } : {}),
      archil: { makeDisk: () => disk, control: { baseUrl: control.baseUrl, fetch: control.fetch } },
    });
    const api = client(server.baseUrl, server.token);
    const saved = await whenFree(() => api("POST", "/agents", agent("shell", { tools: ["read", "write", "bash"], tool_settings: { bash: { permission: "allow" } } })));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const sent = [];
    for (const named of [{}, { network: "open" }]) {
      const started = await whenFree(() => api("POST", "/agents/shell/runs", { input: { content: `Call bash with ${JSON.stringify({ command: COMMAND })}.` }, ...named }));
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const runId = started.body.run_id;
      const launch = (await store.runs.launch(runId)).body;
      assert.equal(launch.network, named.network, "the launch names what the request named, and nothing else");
      await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
      const run = (await api("GET", `/runs/${runId}`)).body;
      assert.equal(run.status, "completed", `${JSON.stringify(run)}\n${lines.join("\n")}`);
      const ran = [...disk.files.keys()].find((key) => key.includes(runId) && key.endsWith("/ran.txt"));
      assert.ok(ran, `the command ran in the run's folder: ${[...disk.files.keys()].filter((key) => key.includes(runId)).join(", ")}`);
      sent.push(disk.calls.filter((call) => call.op === "exec" && call.command.includes("printf offline")).at(-1)?.network);
    }
    assert.deepEqual(sent, [{ egress: { default: "deny" } }, undefined], "the unstamped launch's exec is sent with its egress denied, open's with Archil's default");
  });
}

test("launchUnderFloor: under the floor a launch that names no network runs under none and one that names no browser stealth gets none; what a launch names is kept; with no floor, the launch as it is", () => {
  const launch = { place: { kind: "server" } };
  assert.deepEqual(launchUnderFloor(launch, true), { ...launch, network: "none", browserStealth: false });
  assert.deepEqual(launchUnderFloor({ ...launch, network: "open" }, true), { ...launch, network: "open", browserStealth: false });
  assert.deepEqual(launchUnderFloor({ ...launch, browserStealth: true }, true), { ...launch, network: "none", browserStealth: true });
  const named = { ...launch, network: "open", browserStealth: true };
  assert.equal(launchUnderFloor(named, true), named);
  assert.equal(launchUnderFloor(launch, false), launch);
});
