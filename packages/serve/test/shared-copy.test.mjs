// A computer's copy of its agent's folder, which the agent's other runs work in too (workspace/shared-copy.ts): over a
// fake disk and a loopback computer, what a run saves of its copy, and what it finds when it comes back to it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { archilWorkspace } from "../dist/workspace/index.js";
import { agentKey } from "../dist/workspace/paths.js";
import { folderBack, holdFolder, partOf, readList, sharedStore } from "../dist/workspace/shared-copy.js";
import { storedFolder } from "../dist/workspace/synced-folder.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const AGENT = agentKey("acme");
const RUN = "r1";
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
  const kept = { list: undefined };
  const list = { read: async () => structuredClone(kept.list), write: async (next) => void (kept.list = structuredClone(next)) };
  const store = sharedStore(archilWorkspace(disk, AGENT).syncStore(), RUN, { list, isGone: (error) => error.code === "NOT_FOUND" });
  const run = { root, disk, computer, kept, put, store };
  run.folder = await holdFolder(store, computer.client, await storedFolder(store));
  run.save = async () => {
    const saved = await run.folder.sync();
    assert.equal(saved.ok, true, JSON.stringify(saved));
  };
  // Another claim's: nothing is known but by the list.
  run.back = async () => {
    const next = sharedStore(archilWorkspace(disk, AGENT).syncStore(), RUN, { list, isGone: (error) => error.code === "NOT_FOUND" });
    const back = await folderBack(next, computer.client);
    assert.equal(back.whole, true);
    run.folder = back.folder;
  };
  run.gone = (path) => disk.files.delete(`${AGENT}/${path}`);
  run.write = (path, body) => computer.plant.file(`/workspace/${path}`, body);
  run.here = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);
  run.there = (path) => { const body = disk.files.get(`${AGENT}/${path}`); return body && Buffer.from(body).toString(); };
  run.names = () => [...disk.files.keys()].filter((key) => !key.endsWith("/")).map((key) => key.slice(AGENT.length + 1)).sort();
  return run;
}

test("a run's copy holds its agent's files and its own folder, never another run's or the server's, and saves nothing there", async () => {
  const run = await copied({ "plan.md": "plan", "runs/r1/work/own.txt": "own", "runs/r2/work/theirs.txt": "theirs", "source-snapshots/a": "s", "source-snapshots.exec-out/b": "s", "server/c": "s" });
  assert.deepEqual(["plan.md", "runs/r1/work/own.txt", "runs/r2/work/theirs.txt", "source-snapshots/a", "source-snapshots.exec-out/b", "server/c"].map((path) => run.here(path) !== undefined), [true, true, false, false, false, false]);
  const before = run.names();
  run.write("runs/r2/work/theirs.txt", "mine");
  run.write("server/c", "mine");
  await run.save();
  assert.deepEqual(run.names(), before);
  assert.equal(run.there("runs/r2/work/theirs.txt"), "theirs");
  assert.equal(run.there("server/c"), "s");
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
  for (const path of ["runs/r2/work/a.txt", "runs/r1/sync.json", "server/a", "source-snapshots/a", "../a", "/a", "a/../../b"]) assert.equal(readList(listOf(path), takes), undefined, path);
});
