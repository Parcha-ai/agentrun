// A computer's copy of its agent's folder, which the agent's other runs work in too (workspace/shared-copy.ts): over a
// fake disk and a loopback computer, what a run saves of its copy, and what it finds when it comes back to it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentKey } from "../dist/workspace/paths.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { folderBack, holdFolder, partOf, readList } from "../dist/workspace/shared-copy.js";
import { storedFolder } from "../dist/workspace/synced-folder.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const AGENT = agentKey("acme");
const RUN = "r1";
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });
const takes = partOf(RUN);
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** The agent's folder on a disk with `files`, and run r1's copy of it in a computer. `list`: the server's record. */
async function copied(files) {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-shared-")));
  dirs.push(root);
  const disk = new FakeArchilDisk();
  let clock = Date.UTC(2026, 0, 1);
  const put = (path, body) => {
    disk.files.set(`${AGENT}/${path}`, Buffer.from(body));
    disk.files.times.set(`${AGENT}/${path}`, (clock += 1000));
  };
  for (const [path, body] of Object.entries(files)) put(path, body);
  const computer = fakeComputer(root, { deep: true, exec: ({ argv, cwd }) => {
    const ran = spawnSync(argv[0], argv.slice(1), { cwd: computer.plant.at(cwd) });
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr, timedOut: false, truncated: false };
  } });
  const { call } = computer.client;
  // A new folder is pulled as a tar, its names from that folder.
  computer.client.call = async (method, params, options) => {
    if (method === "tar.pull.begin") return { ok: true, value: { id: params.path } };
    if (method === "tar.pull.end") return { ok: true, value: {} };
    if (method !== "tar.pull.read") return call(method, params, options);
    return { ok: true, value: { data: spawnSync("tar", ["-cf", "-", "-C", computer.plant.at(params.id), "."]).stdout.toString("base64"), eof: true } };
  };
  const LIST = `${AGENT}/runs/${RUN}/copy.json`;
  const kept = {
    get list() { return JSON.parse(Buffer.from(disk.files.get(LIST)).toString()); },
    set list(list) { list === undefined ? disk.files.delete(LIST) : disk.files.set(LIST, Buffer.from(JSON.stringify(list))); },
  };
  // A claim of the run: what it knows of the last one is on the disk.
  const claim = async () => (await openRunWorkspace({ mode: 2, copies: true, agentId: "acme", runId: RUN, redact: KEEP_FILES, archil: { disk, region: "aws-us-east-1", token: async () => "fake" }, log: () => {} })).workspace.syncStore();
  const store = await claim();
  const run = { root, disk, computer, kept, put, store };
  run.folder = await holdFolder(store, computer.client, await storedFolder(store));
  run.save = async () => {
    const saved = await run.folder.sync();
    assert.equal(saved.ok, true, JSON.stringify(saved));
  };
  run.back = async () => {
    const next = await claim();
    const back = await folderBack(next, computer.client);
    assert.equal(back.whole, true);
    run.folder = back.folder;
  };
  run.gone = (path) => disk.files.delete(`${AGENT}/${path}`);
  run.write = (path, body) => computer.plant.file(`/workspace/${path}`, body);
  run.here = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);
  run.there = (path) => { const body = disk.files.get(`${AGENT}/${path}`); return body && Buffer.from(body).toString(); };
  run.names = () => [...disk.files.keys()].filter((key) => !key.endsWith("/")).map((key) => key.slice(AGENT.length + 1)).filter((key) => key !== "runs/r1/copy.json" && !key.endsWith("sync.json")).sort();
  return run;
}

test("a run's copy holds its agent's files and its own folder, never another run's or the server's, and saves nothing there", async () => {
  const run = await copied({ "plan.md": "plan", "runs/r1/work/own.txt": "own", "runs/r2/work/theirs.txt": "theirs", "source-snapshots/a": "s", "source-snapshots.exec-out/b": "s", "server/c": "agent's" });
  assert.deepEqual(["plan.md", "runs/r1/work/own.txt", "runs/r2/work/theirs.txt", "source-snapshots/a", "source-snapshots.exec-out/b", "server/c"].map((path) => run.here(path) !== undefined), [true, true, false, false, false, true]);
  const before = run.names();
  run.write("runs/r2/work/theirs.txt", "mine");
  run.write("source-snapshots/a", "mine");
  run.write("server/c", "agent's, changed");
  // What is saved nowhere is said, and the rest is saved.
  const saved = await run.folder.sync();
  assert.equal(saved.ok, false);
  for (const name of ["runs/r2", "source-snapshots"]) assert.ok(saved.error.message.includes(name), saved.error.message);
  assert.deepEqual(run.names(), before);
  assert.equal(run.there("runs/r2/work/theirs.txt"), "theirs");
  assert.equal(run.there("source-snapshots/a"), "s");
  assert.equal(run.there("server/c"), "agent's, changed");
});

test("a save writes and deletes what this run changed, and leaves what others wrote and changed meanwhile", async () => {
  const run = await copied({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
  run.put("new.txt", "another's");
  run.put("b.txt", "B by another");
  run.write("a.txt", "a by this run");
  rmSync(join(run.root, "b.txt"));
  rmSync(join(run.root, "c.txt"));
  await run.save();
  assert.deepEqual(run.names(), ["a.txt", "b.txt", "new.txt"]);
  assert.equal(run.there("a.txt"), "a by this run");
  assert.equal(run.there("b.txt"), "B by another", "deleted here, changed there: it stays");
});

test("a file another program rewrote in place, its size and time as they were, is not deleted", async () => {
  const run = await copied({ "a.txt": "aaa" });
  run.disk.files.set(`${AGENT}/a.txt`, Buffer.from("bbb"));
  run.disk.files.times.set(`${AGENT}/a.txt`, Date.UTC(2026, 0, 1) + 1000);
  rmSync(join(run.root, "a.txt"));
  await run.save();
  assert.equal(run.there("a.txt"), "bbb");
});

test("coming back, the run finds what others changed, deleted and added, and its own work is kept", async () => {
  const run = await copied({ "a.txt": "a", "b.txt": "b", "c.txt": "c", "d/e.txt": "e" });
  run.write("own.txt", "own");
  await run.save();
  run.put("a.txt", "a by another");
  run.gone("b.txt");
  run.put("d/new.txt", "new by another");
  run.write("c.txt", "c by this run");
  await run.back();
  assert.deepEqual([run.here("a.txt"), run.here("b.txt"), run.here("c.txt"), run.here("d/new.txt"), run.here("own.txt")], ["a by another", undefined, "c by this run", "new by another", "own"]);
  assert.deepEqual([run.there("a.txt"), run.there("b.txt"), run.there("c.txt"), run.there("d/new.txt"), run.there("own.txt")], ["a by another", undefined, "c by this run", "new by another", "own"]);
});

test("a file both changed stays twice, once, however often it is saved and come back to", async () => {
  const run = await copied({ "plan.md": "plan" });
  run.put("plan.md", "plan by another");
  run.write("plan.md", "plan by this run");
  await run.back();
  assert.deepEqual(run.names(), ["plan (this run's).md", "plan.md"]);
  assert.equal(run.there("plan (this run's).md"), "plan by this run");
  assert.equal(run.here("plan.md"), "plan by another");
  await run.save();
  await run.save();
  await run.back();
  assert.deepEqual(run.names(), ["plan (this run's).md", "plan.md"]);
});

test("the same bytes on both sides are one file", async () => {
  const run = await copied({ "plan.md": "plan" });
  run.put("plan.md", "plan, new");
  run.write("plan.md", "plan, new");
  await run.back();
  assert.deepEqual(run.names(), ["plan.md"]);
});

test("a list that is missing, or not the server's, deletes nothing and brings what is on the disk", async () => {
  for (const list of [undefined, "not a list", { v: 1, known: { entries: [["../x", { type: "file", size: 1, mtimeMs: 1, mode: 420 }]] }, files: [], dirs: [], meta: { modes: {}, links: {} } }]) {
    const run = await copied({ "a.txt": "a", "b.txt": "b" });
    rmSync(join(run.root, "a.txt"));
    run.write("own.txt", "own");
    run.kept.list = list;
    await run.back();
    assert.deepEqual(run.names(), ["a.txt", "b.txt", "own.txt"]);
    assert.equal(run.here("a.txt"), "a");
  }
});

test("a save whose list was not written yet is come back to with nothing lost and nothing twice", async () => {
  const run = await copied({ "a.txt": "a", "b.txt": "b" });
  const list = structuredClone(run.kept.list);
  run.write("a.txt", "a by this run");
  run.write("own.txt", "own");
  rmSync(join(run.root, "b.txt"));
  await run.save();
  run.kept.list = list;
  await run.back();
  assert.deepEqual(run.names(), ["a.txt", "own.txt"]);
  assert.equal(run.there("a.txt"), "a by this run");
});

test("a list naming another run's folder, the server's, or a path outside is no list", () => {
  const listOf = (path) => ({ v: 1, known: { entries: [[path, { type: "file", size: 1, mtimeMs: 1, mode: 0o644 }]] }, files: [[path, { size: 1, sum: createHash("sha256").update("a").digest("hex") }]], dirs: [], meta: { modes: {}, links: {} } });
  assert.notEqual(readList(listOf("d/a.txt"), takes), undefined);
  assert.notEqual(readList(listOf("runs/r1/work/a.txt"), takes), undefined);
  for (const path of ["runs/r2/work/a.txt", "runs/r1/sync.json", "runs/r1/copy.json", "source-snapshots/a", "../a", "/a", "a/../../b"]) assert.equal(readList(listOf(path), takes), undefined, path);
});

test("links and modes: the run's own below its folder are kept with it, the agent's in the agent's record, and another run's stay", async () => {
  const run = await copied({ "a.txt": "a" });
  const record = (at) => { const body = run.disk.files.get(at); return body && JSON.parse(Buffer.from(body).toString()); };
  run.disk.files.set(`${AGENT}.sync.json`, Buffer.from(JSON.stringify({ modes: { "tool.sh": 0o755 }, links: { "theirs": "tool.sh" } })));
  mkdirSync(join(run.root, "runs/r1/work"), { recursive: true });
  symlinkSync("a.txt", join(run.root, "mine"));
  symlinkSync("../../../a.txt", join(run.root, "runs/r1/work/own"));
  await run.save();
  assert.deepEqual(record(`${AGENT}.sync.json`).links, { mine: "a.txt", theirs: "tool.sh" });
  assert.deepEqual(record(`${AGENT}/runs/r1/sync.json`).links, { own: "../../../a.txt" });
});

test("the disk is asked for the run's part alone: no listing of another run's folder, and a name there that can't be copied stops nobody", async () => {
  const run = await copied({ "a.txt": "a", "d/b.txt": "b", "runs/r1/work/own.txt": "own", "runs/r2/work/bad\\name": "x" });
  assert.deepEqual([run.here("a.txt"), run.here("d/b.txt"), run.here("runs/r1/work/own.txt")], ["a", "b", "own"]);
});

test("the list is written after a save that changed something, and by no other", async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.delete(`${AGENT}/runs/r1/copy.json`);
  await run.save();
  assert.equal(run.disk.files.has(`${AGENT}/runs/r1/copy.json`), false);
  run.write("own.txt", "own");
  await run.save();
  assert.equal(run.disk.files.has(`${AGENT}/runs/r1/copy.json`), true);
});
