// The server's read-only view of a run's folder (workspace/server-run-workspace.ts): serverRunWorkspace(store, runId)
// gives the run's Workspace with no runner claim, so the server answers a run's file routes from it. Mode 1: the run's
// local folder. Mode 2: the run's folder on the server's Archil disk, its key opened from the store's sealed keys with the
// server's seal key. Read, list, stat and grep work. Every write, exec, background call, mount and attach is refused in
// plain words. A link is never followed. null when there is no such run, or its folder is not there yet. Over a real
// store on a temp file, a temp folder, and the Archil fake; nothing leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { putSealedKey } from "../dist/server-keys.js";
import { ARCHIL_API_KEY_ROW, recordingsKey, runFolder, runKey, serverRecordingsWorkspace, serverRunWorkspace } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const WORDS = /the server reads a run's files; only its runner writes them/;

/** Every call that changes the folder, runs something, or puts it in a computer: each refused, nothing changed. */
async function everyWriteRefused(workspace) {
  const refused = (promise, what) => assert.rejects(promise, (error) => error.code === "REFUSED" && WORDS.test(error.message), what);
  await refused(workspace.write("new.txt", "x"), "write");
  await refused(workspace.append("notes.md", "x"), "append");
  await refused(workspace.mkdir("made"), "mkdir");
  await refused(workspace.remove("notes.md"), "remove");
  await refused(workspace.remove("", { recursive: true, force: true }), "remove the root");
  await refused(workspace.exec(["true"], { env: {} }), "exec");
  for (const call of ["start", "read", "write", "signal", "wait", "list"]) await refused(workspace.process[call]({}), `process.${call}`);
  await refused(workspace.mountSpec(), "mountSpec");
  await refused(workspace.attach({}, {}), "attach");
  assert.equal(await workspace.stat("new.txt"), undefined, "nothing was written");
  assert.equal(await workspace.stat("made"), undefined, "nothing was made");
  assert.deepEqual(Buffer.from(await workspace.read("notes.md")).toString(), "line one\nneedle here\n", "nothing changed");
}

async function reads(workspace) {
  assert.equal(Buffer.from(await workspace.read("notes.md")).toString(), "line one\nneedle here\n");
  assert.equal(Buffer.from(await workspace.read("notes.md", { offset: 5, length: 3 })).toString(), "one");
  assert.deepEqual((await workspace.list("")).filter((one) => one.name !== "out").map((one) => [one.name, one.kind]), [["docs", "dir"], ["notes.md", "file"]]);
  assert.deepEqual((await workspace.list("docs")).map((one) => one.name), ["a.txt"]);
  assert.equal((await workspace.stat("notes.md")).kind, "file");
  assert.equal(await workspace.stat("missing.txt"), undefined);
  assert.deepEqual((await workspace.grep("needle")).matches.map((one) => [one.path, one.line]), [["notes.md", 2]]);
}

test("Mode 1: the run's local folder, read-only; a link is not followed; null for an unknown run or one with no folder yet", async (t) => {
  const { store, dir } = await storeOn(t);
  await queued(store, "run-1");
  await queued(store, "run-2");
  const folder = runFolder(dir, "agent-1", "run-1");
  mkdirSync(join(folder, "docs"), { recursive: true });
  writeFileSync(join(folder, "notes.md"), "line one\nneedle here\n");
  writeFileSync(join(folder, "docs", "a.txt"), "a");
  writeFileSync(join(dir, "outside-secret"), "not the run's");
  symlinkSync(join(dir, "outside-secret"), join(folder, "out"));
  const options = { data: dir, sealKey: undefined };
  const workspace = await serverRunWorkspace(store, "run-1", options);
  await reads(workspace);
  assert.equal((await workspace.stat("out")).kind, "link");
  await assert.rejects(workspace.read("out"), (error) => error.code === "ESCAPE", "a link is not followed");
  await everyWriteRefused(workspace);
  assert.equal(await serverRunWorkspace(store, "run-404", options), null, "no such run");
  assert.equal(await serverRunWorkspace(store, "run-2", options), null, "a run whose folder is not there yet");
});

const SETTINGS = { region: "aws-us-east-1", s3Url: "https://s3.archil.example" };
/** The disk agent-1's runs keep their folders on: its own, made by an earlier run. */
const DISK = "dsk-0000000000000fa0";

async function mode2(t, { saveKey = true } = {}) {
  const { store, dir } = await storeOn(t);
  await queued(store, "run-1");
  await queued(store, "run-2");
  await saveArchilSettings(store, SETTINGS);
  await storeAgentDisk(store, "agent-1", { diskId: DISK });
  const sealKey = randomBytes(32);
  if (saveKey) await putSealedKey(store, sealKey, ARCHIL_API_KEY_ROW, "fake-archil-account-key");
  const disk = new FakeArchilDisk();
  const made = [];
  const root = runKey("agent-1", "run-1");
  disk.files.set(`${root}/notes.md`, Buffer.from("line one\nneedle here\n"));
  disk.files.set(`${root}/docs/a.txt`, Buffer.from("a"));
  for (const one of [root, `${root}/docs`]) disk.dirs.add(one);
  disk.files.set("outside/secret", Buffer.from("not the run's"));
  disk.links.set(`${root}/out`, "../../../../../outside/secret");
  const options = { data: dir, sealKey, makeDisk: (given) => { made.push(given); return disk; } };
  return { store, disk, made, options };
}

test("Mode 2: the run's folder on its agent's Archil disk, its key opened from the sealed keys, read-only; a link is not followed", async (t) => {
  const { store, disk, made, options } = await mode2(t);
  const workspace = await serverRunWorkspace(store, "run-1", options);
  await reads(workspace);
  assert.deepEqual(made.map((one) => [one.disk, one.region, one.s3BaseUrl, one.key()]), [[DISK, SETTINGS.region, SETTINGS.s3Url, "fake-archil-account-key"]], "the agent's disk, with the sealed key");
  // Archil's file API can't tell a link from a file (archil.ts's named limit): it lists as a file, and its read fails.
  assert.equal((await workspace.stat("out")).kind, "file");
  await assert.rejects(workspace.read("out"), (error) => error.code === "ESCAPE" && !error.message.includes("not the run's"), "a link is not followed");
  const writes = disk.calls.length;
  await everyWriteRefused(workspace);
  assert.deepEqual(disk.calls.slice(writes).filter((call) => !["getRange", "listPage", "grep", "head", "stat"].includes(call.op)).map((call) => call.op), [], "no call that changes the disk was made");
  assert.equal(disk.calls.some((call) => call.op === "exec"), false, "no exec");
  assert.equal(await serverRunWorkspace(store, "run-404", options), null, "no such run");
  assert.equal(await serverRunWorkspace(store, "run-2", options), null, "a run whose folder is not there yet");
  disk.dirs.add(runKey("agent-1", "run-2"));
  assert.deepEqual(await (await serverRunWorkspace(store, "run-2", options)).list(""), [], "an empty folder that is there is a folder");
});

test("without placement run files and recordings use the current agent disk when the launch named none", async t => {
  const { store, made, options } = await mode2(t);
  // A run pinned its first claim for a later retry. Its agent has since replaced that disk.
  await store.settings.put("archil.run.run-1", { diskId: "dsk-0000000000000fab" });
  const local = { ...options, env: {} };
  await reads(await serverRunWorkspace(store, "run-1", local));
  await serverRecordingsWorkspace(store, "run-1", local);
  assert.deepEqual(made.map(one => one.disk), [DISK, DISK]);
});

test("with placement run files and recordings use the stored account of the first claim", async t => {
  const { store, made, options } = await mode2(t);
  const diskId = "dsk-0000000000000fab", region = "gcp-us-central1", key = "fake-first-claim";
  await store.settings.put("archil.run.run-1", { diskId, region });
  const env = { AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1", ARCHIL_API_KEY_GCP_US_CENTRAL1: key };
  await reads(await serverRunWorkspace(store, "run-1", { ...options, env }));
  await serverRecordingsWorkspace(store, "run-1", { ...options, env });
  assert.deepEqual(made.map(one => [one.disk, one.region, one.key()]), [[diskId, region, key], [diskId, region, key]]);
});

test("a pane's file reads follow a later workspace pin only with regional accounts enabled", async t => {
  const { store, made, options } = await mode2(t);
  const diskId = "dsk-0000000000000fab", region = "aws-us-west-2", key = "fake-workspace-account";
  const body = { input: {}, title: "Test", place: { mode: "runner" }, pane: "codex", archil_disk: { kind: "agent", disk_id: DISK } };
  const pane = { ...store, runs: { ...store.runs, launch: async () => ({ body }) } };
  await store.settings.put("archil.run.run-1", { diskId, region, kind: "workspace" });
  await reads(await serverRunWorkspace(pane, "run-1", { ...options, env: {} }));
  assert.equal(made.at(-1).disk, DISK);
  // Placement was removed after admission. Its account key still opens the disk the pane mounted.
  const env = { ARCHIL_API_KEY_AWS_US_WEST_2: key };
  await reads(await serverRunWorkspace(pane, "run-1", { ...options, env }));
  await serverRecordingsWorkspace(pane, "run-1", { ...options, env });
  assert.deepEqual(made.slice(1).map(one => [one.disk, one.region, one.key()]), [[diskId, region, key], [diskId, region, key]]);
});

test("the server reads run files and recordings with the agent disk's saved region after placement changes", async (t) => {
  const { store, made, options } = await mode2(t);
  await storeAgentDisk(store, "agent-1", { diskId: DISK, region: "gcp-us-central1" }, true);
  const env = { ARCHIL_API_KEY_GCP_US_CENTRAL1: "fake-regional-account", AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1" };
  await reads(await serverRunWorkspace(store, "run-1", { ...options, env }));
  await serverRecordingsWorkspace(store, "run-1", { ...options, env });
  assert.deepEqual(made.map((one) => [one.disk, one.region, one.s3BaseUrl, one.key()]), Array(2).fill([
    DISK, "gcp-us-central1", "https://s3.blue.us-central1.gcp.prod.archil.com", "fake-regional-account",
  ]));
});

test("Mode 2 with no saved account key, or no seal key: refused in words naming what to save, never a value", async (t) => {
  const { store, options } = await mode2(t, { saveKey: false });
  await assert.rejects(serverRunWorkspace(store, "run-1", options), (error) => error.code === "UNAVAILABLE" && error.message.includes(ARCHIL_API_KEY_ROW));
  await assert.rejects(serverRunWorkspace(store, "run-1", { ...options, sealKey: undefined }), (error) => error.code === "UNAVAILABLE" && /seal key/.test(error.message));
});

test("Mode 2: an ARCHIL_API_KEY in the server's environment is the account key, over a saved one (the one resolver)", async (t) => {
  const { store, made, options } = await mode2(t);
  const workspace = await serverRunWorkspace(store, "run-1", { ...options, env: { ARCHIL_API_KEY: "fake-test-key" } });
  assert.equal(Buffer.from(await workspace.read("notes.md")).toString(), "line one\nneedle here\n");
  assert.equal(made.at(-1).key(), "fake-test-key");
  const unsaved = await mode2(t, { saveKey: false });
  assert.notEqual(await serverRunWorkspace(unsaved.store, "run-1", { ...unsaved.options, sealKey: undefined, env: { ARCHIL_API_KEY: "fake-test-key" } }), null, "no saved key and no seal key needed");
});

test("Mode 2: a run's recordings folder on its disk, beside its folder, read-only; none in Mode 1 or for an unknown run", async (t) => {
  const { store, disk, made, options } = await mode2(t);
  disk.files.set(`${recordingsKey("agent-1", "run-1")}/c1.mp4`, Buffer.from("video"));
  const recordings = await serverRecordingsWorkspace(store, "run-1", options);
  assert.equal(Buffer.from(await recordings.read("c1.mp4")).toString(), "video");
  assert.deepEqual((await recordings.list("")).map((one) => one.name), ["c1.mp4"]);
  assert.equal(made.at(-1).disk, DISK, "the agent's disk, as the run's folder is read");
  await assert.rejects(recordings.write("c2.mp4", "x"), (error) => error.code === "REFUSED");
  assert.deepEqual(await (await serverRecordingsWorkspace(store, "run-2", options)).list(""), [], "a run that kept none: an empty listing");
  assert.equal(await serverRecordingsWorkspace(store, "run-404", options), null, "no such run");
  const mode1 = await storeOn(t);
  await queued(mode1.store, "run-1");
  assert.equal(await serverRecordingsWorkspace(mode1.store, "run-1", { data: mode1.dir, sealKey: undefined }), null, "Mode 1: the folder on this machine is the one");
});

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { store, disk, options } = await mode2(t);
  const name = recordingsKey("agent-1", "run-1") + "/c1.mp4";
  await store.settings.put("archil.server-files." + DISK, { switched: true });
  disk.files.set(name, Buffer.from("before"));
  const recordings = await serverRecordingsWorkspace(store, "run-1", options);
  assert.deepEqual(await recordings.list(""), []);
  disk.files.set("server/" + name, Buffer.from("after"));
  assert.equal(Buffer.from(await recordings.read("c1.mp4")).toString(), "after");
});

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { runFolderStore } = await import("../dist/workspace/server-run-workspace.js");
  const { store, disk, options } = await mode2(t);
  const key = runKey("agent-1", "run-1").replace(/work$/, "sync.json");
  await store.settings.put("archil.server-files." + DISK, { switched: true });
  disk.files.set(key, Buffer.from("old"));
  await assert.rejects(runFolderStore(store, await store.runs.get("run-1"), options), /could not be determined from its launch/);
  t.mock.method(store.runs, "launch", async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" } } }));
  const folder = await runFolderStore(store, await store.runs.get("run-1"), options);
  const meta = { modes: { file: 0o755 }, links: {} };
  assert.equal((await folder.meta(meta)).ok, true);
  assert.deepEqual(JSON.parse(Buffer.from(disk.files.get("server/" + key)).toString()), meta);
  assert.equal(Buffer.from(disk.files.get(key)).toString(), "old");
});
