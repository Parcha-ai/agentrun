// A computer's copy of its agent's folder, which the agent's other runs work in too (workspace/shared-copy.ts): over a
// fake disk and a loopback computer, what a run saves of its copy, and what it finds when it comes back to it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { agentKey } from "../dist/workspace/paths.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { folderBack, holdFolder, partOf, readList } from "../dist/workspace/shared-copy.js";
import { finalSyncRelease } from "../dist/runner/final-sync.js";
import { finalGuarded, storedFolder, syncOf } from "../dist/workspace/synced-folder.js";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const AGENT = agentKey("acme");
const RUN = "r1";
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });
const takes = partOf(RUN);
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** The agent's folder on a disk with `files`, and run r1's copy of it in a computer. `list`: the server's record. */
async function copied(files, { own = false, disk = new FakeArchilDisk(), switched = false, runId = RUN } = {}) {
  // With `own`: the run's own folder alone, as a run that shares none has it.
  const AT = own ? `${AGENT}/runs/${runId}/work` : AGENT;
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-shared-")));
  dirs.push(root);
  let clock = Date.UTC(2026, 0, 1);
  const put = (path, body) => {
    const key = `${AT}/${path}`;
    for (let up = dirname(key); up !== "."; up = dirname(up)) {
      assert.equal(disk.files.has(up), false, `${up} is a file`);
      disk.dirs.add(up);
    }
    assert.equal(disk.dirs.has(key), false, `${path} is a folder`);
    disk.files.set(key, Buffer.from(body));
    disk.files.times.set(key, (clock += 1000));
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
    return { ok: true, value: { data: spawnSync("tar", ["-cf", "-", "-C", computer.plant.at(params.id), "."], { maxBuffer: 64 * 1024 * 1024 }).stdout.toString("base64"), eof: true } };
  };
  const logs = [];
  const LIST = (switched ? "server/" : "") + `${AGENT}/runs/${runId}/copy.json`;
  const kept = {
    get list() { return JSON.parse(Buffer.from(disk.files.get(LIST)).toString()); },
    set list(list) { list === undefined ? disk.files.delete(LIST) : disk.files.set(LIST, Buffer.from(JSON.stringify(list))); },
  };
  // A claim of the run: what it knows of the last one is on the disk.
  const claim = async (serverFiles = switched) => (await openRunWorkspace({ mode: 2, ...(own ? {} : { copies: true }), agentId: "acme", runId, redact: KEEP_FILES, archil: { disk, serverFiles, region: "aws-us-east-1", token: async () => "fake" }, log: (line) => void logs.push(line) })).workspace.syncStore();
  const store = await claim();
  const run = { root, disk, computer, kept, put, store, logs };
  /** The run in a new computer, the first one gone. */
  run.elsewhere = async () => {
    const at = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-shared-")));
    dirs.push(at);
    const next = fakeComputer(at, { deep: true });
    const store = await claim();
    return {
      root: at,
      folder: await holdFolder(store, next.client, await storedFolder(store)),
      write: (path, body) => next.plant.file(`/workspace/${path}`, body),
      here: (path) => (existsSync(join(at, path)) ? readFileSync(join(at, path), "utf8") : undefined),
    };
  };
  run.folder = await holdFolder(store, computer.client, await storedFolder(store));
  run.save = async () => {
    const saved = await run.folder.sync();
    assert.equal(saved.ok, true, JSON.stringify(saved));
  };
  run.back = async (serverFiles) => {
    const next = await claim(serverFiles);
    const back = await folderBack(next, computer.client);
    assert.equal(back.whole, true);
    run.folder = back.folder;
  };
  run.gone = (path) => (path.endsWith("/") ? disk.dirs.delete(`${AT}/${path.slice(0, -1)}`) : disk.files.delete(`${AT}/${path}`));
  run.write = (path, body) => computer.plant.file(`/workspace/${path}`, body);
  run.here = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);
  run.there = (path) => { const body = disk.files.get(`${AT}/${path}`); return body && Buffer.from(body).toString(); };
  run.names = () => [...disk.files.keys()].filter((key) => !key.endsWith("/")).filter((key) => key.startsWith(`${AT}/`)).map((key) => key.slice(AT.length + 1)).filter((key) => key !== "runs/r1/copy.json" && !key.endsWith("sync.json")).sort();
  return run;
}

test("a run's copy holds its agent's files and its own folder, never another run's or the server's, and saves nothing there", async () => {
  const run = await copied({ "plan.md": "plan", "runs/r1/work/own.txt": "own", "runs/r2/work/theirs.txt": "theirs", "source-snapshots/a": "s", "source-snapshots.exec-out/b": "s", "server/c": "agent's" });
  assert.deepEqual(["plan.md", "runs/r1/work/own.txt", "runs/r2/work/theirs.txt", "source-snapshots/a", "source-snapshots.exec-out/b", "server/c"].map((path) => run.here(path) !== undefined), [true, true, false, false, false, true]);
  const before = run.names();
  run.write("runs/r2/work/theirs.txt", "mine");
  run.write("source-snapshots/a", "mine");
  run.write("agent.sync.json", "mine");
  run.write("server/c", "agent's, changed");
  // What is saved nowhere is said, and the rest is saved.
  const saved = await run.folder.sync();
  assert.equal(saved.ok, false);
  for (const name of ["runs/r2", "source-snapshots", "agent.sync.json"]) assert.ok(saved.error.message.includes(name), saved.error.message);
  assert.deepEqual(run.names(), before);
  assert.equal(run.there("runs/r2/work/theirs.txt"), "theirs");
  assert.equal(run.there("source-snapshots/a"), "s");
  assert.notEqual(run.there("agent.sync.json"), "mine");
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

test("a file that both changed within one turn stays twice, and the run's own later saves add nothing", async () => {
  const run = await copied({ "plan.md": "plan" });
  run.put("plan.md", "plan by another");
  run.put("new.md", "new by another");
  run.write("plan.md", "plan by this run");
  run.write("new.md", "new by this run");
  await run.save();
  // Each of another length: two of one length within one millisecond are one file to a listing.
  for (const n of ["1", "22", "333"]) {
    run.write("plan.md", `plan by this run, ${n}`);
    await run.save();
  }
  assert.deepEqual(run.names(), ["new (another run's).md", "new.md", "plan (another run's).md", "plan.md"]);
  assert.deepEqual(["new (another run's).md", "new.md", "plan (another run's).md", "plan.md"].map(run.there), ["new by another", "new by this run", "plan by another", "plan by this run, 333"]);
  await run.back();
  assert.equal(run.here("plan (another run's).md"), "plan by another");
  assert.equal(run.here("plan.md"), "plan by this run, 333");
});

test("a run that deletes everything takes no other run's file, nor the folders the runs' own lie in", async () => {
  const run = await copied({ "a.txt": "a", "d/e/b.txt": "b", "many/1": "1", "runs/r1/work/own.txt": "own", "runs/r2/work/theirs.txt": "theirs" });
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9]) run.put(`many/${n}`, "another's");
  for (const name of ["a.txt", "d", "many", "runs"]) rmSync(join(run.root, name), { recursive: true, force: true });
  run.disk.calls.length = 0;
  await run.save();
  assert.deepEqual(run.names(), ["many/2", "many/3", "many/4", "many/5", "many/6", "many/7", "many/8", "many/9", "runs/r2/work/theirs.txt"]);
  const asked = run.disk.calls.filter((call) => call.op === "deleteObject").map((call) => call.key.slice(AGENT.length + 1));
  assert.deepEqual(asked.filter((key) => key.startsWith("runs/")), ["runs/r1/work/own.txt"]);
  // Below each folder that was deleted, one page of its listing.
  for (const at of ["d", "d/e", "many"]) assert.equal(run.disk.calls.filter((call) => call.op === "listPage" && call.prefix === `${AGENT}/${at}/`).length, 1, at);
  await run.back();
  assert.equal(existsSync(join(run.root, "runs/r1/work")), true);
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

test("a file written just as it was listed is told by its bytes where another run changed it: kept if the run's, brought in if not", async () => {
  const run = await copied({ "mine.md": "one", "theirs.md": "one" });
  const list = run.kept.list;
  for (const [, entry] of list.known.entries) entry.settled = false;
  run.kept.list = list;
  const at = join(run.root, "mine.md");
  const { atime, mtime } = statSync(at);
  writeFileSync(at, "two");
  utimesSync(at, atime, mtime);
  run.put("mine.md", "another's");
  run.put("theirs.md", "another's");
  await run.back();
  assert.deepEqual(run.names(), ["mine (this run's).md", "mine.md", "theirs.md"]);
  assert.deepEqual([run.here("mine (this run's).md"), run.here("mine.md"), run.here("theirs.md")], ["two", "another's", "another's"]);
});

test("a folder one side worked in and the other replaced by a file: both stand, whoever did which", async () => {
  const run = await copied({ "draft/notes.md": "notes", "draft/old.md": "old", "draft/more/old.md": "old", "plans/a.md": "a" });
  run.write("draft/notes.md", "notes by this run");
  rmSync(join(run.root, "plans"), { recursive: true });
  run.write("plans", "a file by this run");
  for (const path of ["draft/notes.md", "draft/old.md", "draft/more/old.md", "draft/more/", "draft/"]) run.gone(path);
  run.put("draft", "a file by another");
  run.put("plans/a.md", "a, by another");
  await run.back();
  assert.equal(run.there("draft"), "a file by another");
  assert.equal(run.there("draft (this run's)/notes.md"), "notes by this run");
  assert.equal(run.there("plans/a.md"), "a, by another");
  assert.equal(run.there("plans (this run's)"), "a file by this run");
  assert.deepEqual(run.names(), ["draft", "draft (this run's)/notes.md", "plans (this run's)", "plans/a.md"], "what the other deleted and this run left alone is gone");
  assert.equal(existsSync(join(run.root, "draft (this run's)/more")), false);
  for (const path of ["draft", "draft (this run's)/notes.md", "plans/a.md", "plans (this run's)"]) assert.equal(run.here(path), run.there(path), path);
});

/** Both sides' work at two names: a file by this run where the disk has a folder, a folder where it has a file. */
async function twoKinds() {
  const run = await copied({ "a.txt": "a", "b.sh": "b", "draft/notes.md": "notes", "draft/old.md": "old", "plans": "a file" });
  rmSync(join(run.root, "plans"));
  run.write("plans/a.md", "a by this run");
  for (const name of ["draft/notes.md", "draft/old.md", "draft/"]) run.gone(name);
  run.put("draft", "a file by another");
  run.write("draft/notes.md", "notes by this run");
  run.put("plans", "a file by another");
  return run;
}
const both = { draft: "a file by another", "draft (this run's)/notes.md": "notes by this run", plans: "a file by another", "plans (this run's)/a.md": "a by this run" };
const bodies = (run, names, read = run.there) => Object.fromEntries(names.map((name) => [name, read(name)]));

test("a file and a folder of one name, by two runs at work: each run's stands on the disk after the save, with the rest of it", async () => {
  const run = await twoKinds();
  run.put("report/a.md", "a by another");
  run.write("report", "a file by this run");
  run.disk.dirs.add(`${AGENT}/empty`);
  run.write("empty", "a file where another made a folder");
  rmSync(join(run.root, "a.txt"));
  chmodSync(join(run.root, "b.sh"), 0o755);
  symlinkSync("b.sh", join(run.root, "link"));
  const started = Date.now();
  await run.save();
  assert.ok(Date.now() - started < 10_000);
  const all = { "b.sh": "b", ...both, "empty (this run's)": "a file where another made a folder", "report (this run's)": "a file by this run", "report/a.md": "a by another" };
  assert.deepEqual(bodies(run, run.names()), all);
  assert.equal(run.disk.dirs.has(`${AGENT}/empty`), true);
  const meta = JSON.parse(Buffer.from(run.disk.files.get(`${AGENT}/agent.sync.json`)).toString());
  assert.deepEqual([meta.modes["b.sh"], meta.links], [0o755, { link: "b.sh" }]);
  // Later changes go to the same ones.
  run.write("report", "a file by this run, changed");
  run.write("draft/notes.md", "notes by this run, changed");
  run.write("draft/more.md", "more");
  await run.save();
  assert.deepEqual(bodies(run, run.names()), { ...all, "draft (this run's)/more.md": "more", "draft (this run's)/notes.md": "notes by this run, changed", "report (this run's)": "a file by this run, changed" });
});

test("coming back, the run has both at the names they have on the disk, once, however often it is saved and come back to", async () => {
  const run = await twoKinds();
  await run.save();
  const list = run.kept.list;
  run.write("draft/notes.md", "notes, changed since the save");
  const all = { "a.txt": "a", "b.sh": "b", ...both, "draft (this run's)/notes.md": "notes, changed since the save" };
  await run.back();
  assert.deepEqual(bodies(run, run.names()), all);
  assert.deepEqual(bodies(run, Object.keys(all), run.here), all);
  assert.equal(run.here("draft (this run's)/old.md"), undefined, "what the other deleted and this run left alone is gone");
  await run.save();
  await run.back();
  assert.deepEqual(bodies(run, run.names()), all);
  // Cut before its list was written: the names here are the disk's already.
  run.kept.list = list;
  await run.back();
  assert.deepEqual([bodies(run, run.names()), bodies(run, Object.keys(all), run.here)], [all, all]);
  run.write("draft (this run's)/notes.md", "and again");
  await run.save();
  assert.deepEqual(bodies(run, run.names()), { ...all, "draft (this run's)/notes.md": "and again" });
});

test("a run that deletes what lies beside its name, or makes its folder again, leaves the other's as it is", async () => {
  const run = await twoKinds();
  run.put("report/a.md", "a by another");
  run.write("report", "a file by this run");
  await run.save();
  rmSync(join(run.root, "plans"), { recursive: true });
  rmSync(join(run.root, "report"));
  run.write("report/b.md", "b by this run");
  await run.save();
  const { "plans (this run's)/a.md": _, ...left } = both;
  assert.deepEqual(bodies(run, run.names()), { "a.txt": "a", "b.sh": "b", ...left, "report/a.md": "a by another", "report (this run's)/b.md": "b by this run" });
});

test("a file another run made a folder of, untouched here: the folder comes in, and the file stands nowhere", async () => {
  const run = await copied({ "x": "x" });
  run.gone("x");
  run.put("x/a", "a by another");
  await run.back();
  assert.deepEqual(run.names(), ["x/a"]);
  assert.equal(run.here("x/a"), "a by another");
  assert.equal(run.here("x (this run's)"), undefined);
});

for (const [what, lands] of [["an empty folder", false], ["a folder with a file in it", true]]) {
  test(`a file saved where the disk holds ${what} of the same name is kept beside that folder, with the rest of the save`, async () => {
    const run = await copied({ "a.txt": "a", "b.sh": "b" }, { own: true });
    const { disk } = run;
    const { putObject } = disk;
    disk.putObject = async (key, body) => {
      if (!key.endsWith("/draft/notes.md")) return putObject.call(disk, key, body);
      await putObject.call(disk, lands ? key : key.replace("notes.md", ""), lands ? body : new Uint8Array(0));
      throw new FakeDiskError(500, "InternalError", "no answer");
    };
    run.write("draft/notes.md", "notes");
    assert.equal((await run.folder.sync()).ok, false);
    disk.putObject = putObject;
    rmSync(join(run.root, "draft"), { recursive: true });
    run.write("draft", "a file now");
    rmSync(join(run.root, "a.txt"));
    chmodSync(join(run.root, "b.sh"), 0o755);
    symlinkSync("b.sh", join(run.root, "link"));
    const started = Date.now();
    await run.save();
    run.write("draft", "a file now, changed");
    await run.save();
    assert.ok(Date.now() - started < 10_000);
    const folder = lands ? ["draft/notes.md"] : [];
    assert.deepEqual(run.names(), ["b.sh", "draft (this run's)", ...folder]);
    assert.equal(run.there("draft (this run's)"), "a file now, changed");
    const meta = JSON.parse(Buffer.from(disk.files.get(`${AGENT}/runs/${RUN}/sync.json`)).toString());
    assert.deepEqual([meta.modes["b.sh"], meta.links], [0o755, { link: "b.sh" }]);

    // Another computer has both, and its saves keep both.
    const other = await run.elsewhere();
    assert.deepEqual([other.here("draft (this run's)"), other.here("draft/notes.md")], ["a file now, changed", lands ? "notes" : undefined]);
    other.write("c.txt", "c");
    assert.equal((await other.folder.sync()).ok, true);
    assert.deepEqual(run.names(), ["b.sh", "c.txt", "draft (this run's)", ...folder]);

    // The computer it was made in has it at its name, on the disk before the one beside it goes.
    disk.calls.length = 0;
    await run.back();
    assert.deepEqual([run.here("draft"), run.there("draft"), run.names()], ["a file now, changed", "a file now, changed", ["b.sh", "draft"]]);
    const at = (op, path) => disk.calls.findIndex((call) => call.op === op && call.key === `${AGENT}/runs/${RUN}/work/${path}`);
    assert.ok(at("putObject", "draft") !== -1 && at("putObject", "draft") < at("deleteObject", "draft (this run's)"));
  });
}

test("a folder that holds a file the save knows nothing of stays, a file of the same name is kept beside it, and the rest of the save goes on", async () => {
  const run = await copied({ "a.txt": "a", "draft/mine.md": "mine", "gone/mine.md": "mine" }, { own: true });
  run.put("draft/other.md", "other");
  run.put("gone/other.md", "other");
  for (const name of ["a.txt", "draft", "gone"]) rmSync(join(run.root, name), { recursive: true });
  run.write("draft", "a file");
  await run.save();
  assert.deepEqual(run.names().map((path) => [path, run.there(path)]), [["draft (this run's)", "a file"], ["draft/other.md", "other"], ["gone/other.md", "other"]]);
});

test("a name beside a folder that another file has is not taken", async () => {
  const run = await copied({ "draft (this run's)": "a person's" }, { own: true });
  run.put("draft/notes.md", "notes");
  run.write("draft", "a file");
  await run.save();
  // A file the run makes at the name another of its own is kept at stands beside it too.
  run.write("draft (this run's 2)", "one more");
  await run.save();
  run.write("draft", "a file, changed");
  await run.save();
  assert.deepEqual(run.names().map((path) => [path, run.there(path)]), [["draft (this run's 2)", "a file, changed"], ["draft (this run's 2) (this run's)", "one more"], ["draft (this run's)", "a person's"], ["draft/notes.md", "notes"]]);
});

test("what was kept beside a name stays beside it when it becomes a folder, or a file", async () => {
  const run = await copied({ "a.txt": "a" }, { own: true });
  run.put("draft", "the disk's file");
  run.write("draft/notes.md", "in a folder");
  run.put("plans/notes.md", "in the disk's folder");
  run.write("plans", "a file");
  await run.save();
  for (const name of ["draft", "plans"]) rmSync(join(run.root, name), { recursive: true });
  run.write("draft", "a file now");
  run.write("plans/notes.md", "in a folder now");
  await run.save();
  await run.save();
  const both = { "a.txt": "a", draft: "the disk's file", "draft (this run's)": "a file now", "plans (this run's)/notes.md": "in a folder now", "plans/notes.md": "in the disk's folder" };
  const all = () => Object.fromEntries(run.names().map((path) => [path, run.there(path)]));
  assert.deepEqual(all(), both);

  // Another computer has both, each at its own name, and changes one of them alone.
  const other = await run.elsewhere();
  rmSync(join(other.root, "plans (this run's)"), { recursive: true });
  other.write("plans (this run's)", "a file again");
  assert.equal((await other.folder.sync()).ok, true);
  const { "plans (this run's)/notes.md": _, ...rest } = both;
  assert.deepEqual(all(), { ...rest, "plans (this run's)": "a file again" });
});

test("a folder whose file could not be deleted yet goes with it at the next save", async () => {
  const run = await copied({ "a.txt": "a", "draft/notes.md": "notes" }, { own: true });
  const { disk } = run;
  const { deleteObject } = disk;
  disk.deleteObject = async (key, ...rest) => {
    if (key.endsWith("/draft/notes.md")) throw new FakeDiskError(403, "AccessDenied", "not now");
    return deleteObject.call(disk, key, ...rest);
  };
  rmSync(join(run.root, "draft"), { recursive: true });
  assert.equal((await run.folder.sync()).ok, false);
  disk.deleteObject = deleteObject;
  await run.save();
  assert.deepEqual([run.names(), disk.dirs.has(`${AGENT}/runs/${RUN}/work/draft`)], [["a.txt"], false]);
});

test("a folder saved where the disk holds a file of the same name is kept beside that file, whole", async () => {
  const run = await copied({ "a.txt": "a" }, { own: true });
  run.put("draft", "a file");
  for (const name of ["one", "two", "deep/three"]) run.write(`draft/${name}`, name);
  mkdirSync(join(run.root, "draft/empty"));
  run.write("draft/big", "b".repeat(17 * 1024 * 1024));
  await run.save();
  assert.deepEqual(run.names(), ["a.txt", "draft", ...["big", "deep/three", "one", "two"].map((name) => `draft (this run's)/${name}`)]);
  assert.equal(run.disk.calls.filter((call) => call.op === "completeUpload").length, 1, "the large one in pieces");
  assert.deepEqual([run.there("draft"), run.there("draft (this run's)/big").length, run.disk.dirs.has(`${AGENT}/runs/${RUN}/work/draft (this run's)/empty`)], ["a file", 17 * 1024 * 1024, true]);
  rmSync(join(run.root, "draft/one"));
  await run.save();
  assert.equal(run.there("draft (this run's)/one"), undefined);
  assert.equal(run.there("draft"), "a file");
});

test("a folder's mode that another run changed comes in, and one this run changed is saved", async () => {
  const run = await copied({ "theirs/a.txt": "a", "mine/b.txt": "b" });
  const record = `${AGENT}/agent.sync.json`;
  run.disk.files.set(record, Buffer.from(JSON.stringify({ modes: { theirs: 0o700 }, links: {} })));
  chmodSync(join(run.root, "mine"), 0o750);
  await run.back();
  assert.equal(statSync(join(run.root, "theirs")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(Buffer.from(run.disk.files.get(record)).toString()).modes, { mine: 0o750, theirs: 0o700 });
  assert.equal(run.here("theirs/a.txt"), "a");
});

test("a link at a name the server keeps for itself leaves the run its list", async () => {
  const run = await copied({ "a.txt": "a" });
  symlinkSync("a.txt", join(run.root, "source-snapshots"));
  await run.save();
  assert.notEqual(readList(run.kept.list, takes), undefined);
  run.gone("a.txt");
  await run.back();
  assert.equal(run.here("a.txt"), undefined, "what another run deleted goes");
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
  assert.notEqual(readList({ ...listOf("a"), beside: [["a", "a (this run's)"]] }, takes), undefined);
  for (const beside of ["a", [["a"]], [["a", "runs/r2/work/a"]], [["../a", "a"]]]) assert.equal(readList({ ...listOf("a"), beside }, takes), undefined, JSON.stringify(beside));
  for (const path of ["runs/r2/work/a.txt", "runs/r1/sync.json", "runs/r1/copy.json", "agent.sync.json", "source-snapshots/a", "../a", "/a", "a/../../b"]) assert.equal(readList(listOf(path), takes), undefined, path);
});

test("links and modes: the run's own below its folder are kept with it, the agent's in the agent's record, and another run's stay", async () => {
  const run = await copied({ "a.txt": "a" });
  const record = (at) => { const body = run.disk.files.get(at); return body && JSON.parse(Buffer.from(body).toString()); };
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: { "tool.sh": 0o755 }, links: { "theirs": "tool.sh" } })));
  mkdirSync(join(run.root, "runs/r1/work"), { recursive: true });
  symlinkSync("a.txt", join(run.root, "mine"));
  symlinkSync("../../../a.txt", join(run.root, "runs/r1/work/own"));
  await run.save();
  assert.deepEqual(record(`${AGENT}/agent.sync.json`).links, { mine: "a.txt", theirs: "tool.sh" });
  assert.deepEqual(record(`${AGENT}/runs/r1/sync.json`).links, { own: "../../../a.txt" });
  // All of it lies in the agent's folder, and none of the server's own is in the copy.
  assert.deepEqual([...run.disk.files.keys()].filter((key) => !key.startsWith(`${AGENT}/`)), []);
  await run.back();
  assert.equal(run.here("agent.sync.json"), undefined);
  run.write("agent.sync.json", JSON.stringify({ modes: {}, links: { a: "mine" } }));
  assert.equal((await run.folder.sync()).ok, false);
  rmSync(join(run.root, "agent.sync.json"));
  await run.save();
  assert.deepEqual(record(`${AGENT}/agent.sync.json`).links, { mine: "a.txt", theirs: "tool.sh" });
});

const linkAt = (at) => { try { return readlinkSync(at); } catch { return undefined; } };
const links = (run) => JSON.parse(Buffer.from(run.disk.files.get(`${AGENT}/agent.sync.json`)).toString()).links;

for (const [what, other] of [["file", "x"], ["folder", "x/in.txt"]]) test(`a link and a ${what} of one name by two runs both stand, in every run's copy`, async () => {
  const run = await copied({ "a.txt": "a" });
  // This run's link, another's entry.
  symlinkSync("a.txt", join(run.root, "x"));
  run.put(other, "theirs");
  run.write("same-save.txt", "s");
  await run.save();
  assert.deepEqual([run.there(other), run.there("same-save.txt"), links(run)], ["theirs", "s", { x: "a.txt" }]);
  const beside = "x (another run's)";
  const { list } = run.kept;
  const next = await run.elsewhere();
  assert.deepEqual([next.here(other), linkAt(join(next.root, beside))], ["theirs", "a.txt"]);
  run.kept.list = list;
  // The run itself, coming back once and again.
  for (let times = 0; times < 2; times++) {
    await run.back();
    assert.deepEqual([run.here(other), linkAt(join(run.root, beside)), run.there(other)], ["theirs", "a.txt", "theirs"]);
  }
  // A later save writes what it changed: the link has one name on record.
  symlinkSync("a.txt", join(run.root, "more"));
  await run.save();
  assert.deepEqual(links(run), { more: "a.txt", x: "a.txt" });
  // The name free again, the link has it.
  run.gone(other);
  if (what === "folder") run.gone("x/");
  await run.back();
  assert.deepEqual([linkAt(join(run.root, "x")), linkAt(join(run.root, beside))], ["a.txt", undefined]);
});

for (const [what, record, body, shown] of [
  ["file", { "d/x": "../a.txt" }, "theirs", { "d (another run's)/x": "../a.txt" }],
  ["link", { d: "a.txt", "d/x": "../a.txt" }, undefined, { d: "a.txt", "d (another run's)/x": "../a.txt" }],
  ["link, and one below that,", { d: "a.txt", "d/x": "../a.txt", "d/x/y": "q" }, undefined, { d: "a.txt", "d (another run's)/x": "../a.txt", "d (another run's)/x (another run's)/y": "q" }],
  ["file, and a link has the name below it,", { "d/x": "../a.txt", "d/x/y": "q" }, "theirs", { "d (another run's)/x": "../a.txt", "d (another run's)/x (another run's)/y": "q" }],
]) test(`a link in a folder stands where another run has a ${what} of the folder's name`, async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: record })));
  if (body !== undefined) run.put("d", body);
  const stands = (root) => {
    for (const [path, target] of Object.entries(shown)) assert.equal(linkAt(join(root, path)), target, path);
    if (body !== undefined) assert.equal(readFileSync(join(root, "d"), "utf8"), body);
  };
  for (let times = 0; times < 3; times++) {
    await run.back();
    stands(run.root);
    run.write(`own-${times}.txt`, "own");
    await run.save();
    assert.deepEqual(links(run), record);
  }
  stands((await run.elsewhere()).root);
  assert.equal(run.there("d"), body);
});

test("every link on record stands once, below no file and no link, whatever files, folders and links the disk has", async () => {
  const run = await copied({ "a.txt": "a" });
  let seed = 7;
  const pick = (of) => of[(seed = (seed * 48271) % 2147483647) % of.length];
  const NAMES = ["a", "b", "a (another run's)", "b (another run's)", "a (another run's 2)"];
  const some = () => Array.from({ length: pick([1, 2, 3]) }, () => pick(NAMES)).join("/");
  const above = (path) => path.split("/").slice(1).map((_, i) => path.split("/").slice(0, i + 1).join("/"));
  for (let round = 0; round < 3000; round++) {
    const disk = new Map();
    for (let n = pick([0, 2, 4, 8]); n > 0; n--) {
      const path = some();
      if (disk.has(path) || above(path).some((up) => (disk.get(up) ?? "dir") !== "dir")) continue;
      for (const up of above(path)) disk.set(up, "dir");
      disk.set(path, pick(["file", "file", "dir", "link"]));
    }
    // Each link's target is its own name on record.
    const recorded = Object.fromEntries(Array.from({ length: pick([1, 3, 6, 10]) }, some).map((path) => [path, path]));
    run.disk.links.clear();
    for (const [path, type] of disk) if (type === "link") run.disk.links.set(`${AGENT}/${path}`, "q");
    const listed = [...disk].map(([path, type]) => ({ path, type: type === "dir" ? "dir" : "file", size: type === "file" ? 1 : 0 }));
    const { links: shown, nameless } = await run.store.shared.linksOf(listed, recorded);
    const said = JSON.stringify({ disk: [...disk], recorded: Object.keys(recorded), shown });
    assert.deepEqual(Object.values(shown).sort(), Object.keys(recorded).sort(), said);
    const stands = (path) => disk.has(path) && !nameless.has(path) && !(disk.get(path) === "link" && Object.hasOwn(shown, path));
    for (const path of Object.keys(shown)) {
      assert.equal(stands(path), false, `${path}: ${said}`);
      for (const up of above(path)) assert.equal(Object.hasOwn(shown, up) || disk.get(up) === "file", false, `${path}: ${said}`);
    }
    for (const path of disk.keys()) for (const up of above(path)) assert.equal(Object.hasOwn(shown, up), false, `${path}: ${said}`);
  }
});

test("a folder that a run makes a file of leaves another run's link in it standing, and the link has its name again once the file is gone", async () => {
  const run = await copied({ "a.txt": "a", "d/own.txt": "own" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { "d/x": "../a.txt" } })));
  rmSync(join(run.root, "d"), { recursive: true });
  run.write("d", "a file now");
  await run.save();
  const next = await run.elsewhere();
  assert.deepEqual([next.here("d"), linkAt(join(next.root, "d (another run's)/x")), links(run)], ["a file now", "../a.txt", { "d/x": "../a.txt" }]);
  run.gone("d");
  assert.equal(linkAt(join((await run.elsewhere()).root, "d/x")), "../a.txt");
});

for (const where of ["the same computer", "a new one"]) test(`the folder a displaced link stands in is in the copy alone, and goes from it with the link, in ${where}`, async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { "d/x": "../a.txt" } })));
  run.put("d", "theirs");
  const saved = () => [...run.disk.dirs, ...run.disk.files.keys()].filter((key) => key.includes("another run's"));
  if (where === "a new one") run.folder = await holdFolder(run.store, run.computer.client, await storedFolder(run.store));
  else await run.back();
  assert.equal(linkAt(join(run.root, "d (another run's)/x")), "../a.txt");
  run.write("own.txt", "own");
  await run.save();
  assert.deepEqual(saved(), []);
  run.gone("d");
  await run.back();
  assert.deepEqual([linkAt(join(run.root, "d/x")), existsSync(join(run.root, "d (another run's)")), saved()], ["../a.txt", false, []]);
  assert.deepEqual(links(run), { "d/x": "../a.txt" });
});

test("a file saved in a folder that only a link stood in is there in the next computer, its link gone", async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { "d/x": "../a.txt" } })));
  await run.back();
  rmSync(join(run.root, "d/x"));
  run.write("d/own.txt", "own");
  await run.save();
  assert.deepEqual([run.there("d/own.txt"), links(run)], ["own", {}]);
  assert.equal((await run.elsewhere()).here("d/own.txt"), "own");
  await run.back();
  assert.equal(run.here("d/own.txt"), "own");
});

test("a link has any name a path may have", async () => {
  const run = await copied({ "a.txt": "a" });
  const { links: shown } = await run.store.shared.linksOf([], JSON.parse('{"__proto__":"a.txt"}'));
  assert.deepEqual(Object.entries(shown), [["__proto__", "a.txt"]]);
});

test("a file saved at the name of another run's link stands with it", async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { x: "a.txt" } })));
  run.write("x", "mine");
  await run.save();
  assert.equal(run.there("x"), "mine");
  const next = await run.elsewhere();
  assert.deepEqual([next.here("x"), linkAt(join(next.root, "x (another run's)"))], ["mine", "a.txt"]);
});

test("a link on record at what is no path in the folder is in no copy, and moves no other", async () => {
  const run = await copied({ "a.txt": "a" });
  run.disk.files.set(`${AGENT}/agent.sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { "x/../y": "a.txt", "/z": "a.txt", x: "a.txt", y: "a.txt" } })));
  const next = await run.elsewhere();
  assert.deepEqual(readdirSync(next.root).sort(), ["a.txt", "runs", "x", "y"]);
  assert.deepEqual([linkAt(join(next.root, "x")), linkAt(join(next.root, "y"))], ["a.txt", "a.txt"]);
});

test("a link on the disk that no record names is in no copy, and a save leaves it as it is", async () => {
  const run = await copied({ "a.txt": "a", "empty.txt": "" });
  run.disk.links.set(`${AGENT}/bare`, "a.txt");
  run.disk.links.set(`${AGENT}/way`, "d");
  const next = await run.elsewhere();
  assert.deepEqual([existsSync(join(next.root, "bare")), next.here("empty.txt"), run.logs], [false, "", ["run r1: 2 links in its agent's folder are left out of its copy: no record says where they point"]]);
  await run.back();
  run.write("bare", "mine");
  run.write("way/in.txt", "in");
  await run.save();
  assert.deepEqual([run.there("bare (this run's)"), run.there("way (this run's)/in.txt"), [...run.disk.links.keys()].sort()], ["mine", "in", [`${AGENT}/bare`, `${AGENT}/way`]]);
  await run.back();
  assert.deepEqual([run.here("bare (this run's)"), run.here("way (this run's)/in.txt"), existsSync(join(run.root, "bare"))], ["mine", "in", false]);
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

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { agentWithRevision, storeOn } = await import("./store-helpers.mjs");
  const { volumeDisk } = await import("./fixtures/server-files-volume.mjs");
  const { takeServerFiles, serverFilesOn } = await import("../dist/workspace/server-files.js");
  const { store, dir } = await storeOn(t);
  const run = await copied({ tool: "script", gone: "old", missing: "one", unreadable: "two" });
  const { disk } = run;
  await agentWithRevision(store, "acme");
  await store.settings.put("archil.agent.acme", { diskId: disk.id });
  chmodSync(join(run.root, "tool"), 0o755);
  symlinkSync("tool", join(run.root, "alias"));
  await run.save();

  // The object fake mounts subdirectories only. Hand its two records to the whole-volume checkout.
  const volume = join(dir, "volume"), meta = AGENT + "/agent.sync.json", list = AGENT + "/runs/r1/copy.json";
  mkdirSync(join(volume, AGENT, "runs/r1"), { recursive: true });
  for (const name of [meta, list]) writeFileSync(join(volume, name), disk.files.get(name));
  assert.equal((await takeServerFiles(store, volumeDisk(volume, disk.id), 30_000)).done, true);
  const switched = await serverFilesOn(store, disk.id);
  assert.equal(switched, true);
  for (const name of [meta, list]) {
    assert.equal(existsSync(join(volume, name)), false);
    const bytes = readFileSync(join(volume, "server", name));
    assert.deepEqual(bytes, Buffer.from(disk.files.get(name)));
    disk.files.delete(name);
    await disk.putObject("server/" + name, bytes);
  }

  const calls = disk.calls.length;
  run.gone("gone");
  await run.back(switched);
  assert.equal(run.here("gone"), undefined);
  assert.equal(run.there("gone"), undefined);
  assert.equal(statSync(join(run.root, "tool")).mode & 0o777, 0o755);
  assert.equal(readlinkSync(join(run.root, "alias")), "tool");
  assert.equal(run.here("alias"), "script");
  for (const name of [meta, list]) assert.ok(disk.calls.slice(calls).some(c => c.op === "getRange" && c.key === "server/" + name));
  chmodSync(join(run.root, "tool"), 0o750);
  await run.save();
  assert.equal(JSON.parse(Buffer.from(disk.files.get("server/" + meta)).toString()).modes.tool, 0o750);
  assert.equal(disk.files.has(meta) || disk.files.has(list), false);
  for (const path of ["missing", "unreadable"]) {
    // Even a valid list at the old key cannot justify a deletion.
    disk.files.set(list, disk.files.get("server/" + list));
    if (path === "missing") disk.files.delete("server/" + list);
    else disk.files.set("server/" + list, Buffer.from("{"));
    run.gone(path);
    await run.back(switched);
    assert.equal(run.here(path), path === "missing" ? "one" : "two");
    assert.equal(run.there("tool"), "script");
  }
});

test("An import reads and writes a folder's modes and links where the disk keeps them.", async () => {
  const run = await copied({ "home/file": "work", "home.sync.json": "{}", "home.exec-out/out": "output" });
  assert.equal(run.here("home/file"), "work");
  assert.equal(run.here("home.sync.json"), undefined);
  assert.equal(run.here("home.exec-out/out"), undefined);
});

let copyNumber = 0;
const copyRow = () => `A copy of an agent's folder has the links and modes on record for its home and workspace. (${++copyNumber})`;
const parts = ["home", "workspace"];
const program = JSON.stringify({ modes: { tool: 0o755 }, links: { go: "tool" } });
const checkProgram = (run, part, mode, target) => {
  assert.equal(statSync(join(run.root, part, "tool")).mode & 0o777, mode);
  assert.equal(linkAt(join(run.root, part, "go")), target);
};

async function imported(t, switched) {
  const { storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  const { ImportDisk } = await import("./fixtures/import-disk.mjs");
  const { copyAgentFolder } = await import("../dist/workspace/disk-import.js");
  const disks = new Map();
  const source = new ImportDisk(t, disks, "source"), disk = new ImportDisk(t, disks, "target");
  for (const one of [source, disk]) disks.set(one.id, one);
  await disk.putObject(AGENT + "/", Buffer.alloc(0));
  for (const part of parts) {
    await source.putObject(agentKey("old") + "/" + part + "/tool", Buffer.from("script"));
    await source.putObject(agentKey("old") + "/" + part + ".sync.json", Buffer.from(program));
    const report = await copyAgentFolder({
      disk, region: "aws-us-east-1", fromDisk: source.id, fromAgent: "old", agentId: "acme", workspace: "one",
      settings: store.settings, part, runs: [], move: part, cursor: "", dry: false, close: false,
      reserve: async () => {}, runReason: async () => undefined,
      page: { deadline: Date.now() + 60_000, switched: new Set(switched ? [disk.id] : []) },
    });
    assert.equal(report.same, true);
  }
  await disk.listPage(AGENT + "/", { recursive: true });
  return disk;
}

for (const switched of [false, true]) {
  const key = name => (switched ? "server/" : "") + AGENT + "/" + name + ".sync.json";
  const record = (disk, name) => JSON.parse(Buffer.from(disk.files.get(key(name))).toString());
  for (const moved of [false, true]) test(copyRow(), async t => {
    const disk = moved ? await imported(t, switched) : new FakeArchilDisk();
    if (!moved) for (const part of parts) {
      await disk.putObject(AGENT + "/" + part + "/tool", Buffer.from("script"));
      await disk.putObject(key(part), Buffer.from(program));
    }
    const run = await copied({}, { disk, switched });
    for (const part of parts) checkProgram(run, part, 0o755, "tool");
    await run.back();
    for (const part of parts) checkProgram(run, part, 0o755, "tool");
    for (const part of parts) {
      const other = parts.find(name => name !== part);
      const before = disk.files.get(key(other));
      chmodSync(join(run.root, part, "tool"), 0o750);
      rmSync(join(run.root, part, "go"));
      if (part === "home") symlinkSync("next", join(run.root, part, "go"));
      await run.save();
      assert.equal(disk.files.get(key(other)), before);
      assert.equal(record(disk, "agent").modes[part + "/tool"], 0o750);
      assert.equal(record(disk, "agent").links[part + "/go"], part === "home" ? "next" : undefined);
      assert.equal(disk.files.has((switched ? "server/" : "") + AGENT + "/runs/r1/sync.json"), false);
      assert.deepEqual(record(disk, part), { modes: { tool: 0o750 }, links: part === "home" ? { go: "next" } : {} });
    }
    await run.back();
    for (const copy of [run, await copied({}, { disk, switched, runId: "r2" })]) {
      checkProgram(copy, "home", 0o750, "next");
      checkProgram(copy, "workspace", 0o750, undefined);
    }
  });

  test(copyRow(), async () => {
    const disk = new FakeArchilDisk();
    await disk.putObject(key("agent"), Buffer.from(JSON.stringify({
      modes: { "home/tool": 0o755, "workspace/tool": 0o700 },
      links: { "home/go": "tool", "workspace/go": "old" },
    })));
    await disk.putObject(key("workspace"), Buffer.from(program));
    const run = await copied({ "home/tool": "script", "workspace/tool": "script" }, { disk, switched });
    for (const part of parts) checkProgram(run, part, 0o755, "tool");
    symlinkSync("tool", join(run.root, "outside"));
    await run.save();
    assert.equal(disk.files.has(key("home")), false);
    const put = disk.putObject.bind(disk);
    disk.putObject = async (path, bytes) => {
      if (path === key("agent")) throw new FakeDiskError(500, "Failed", "interrupted");
      return put(path, bytes);
    };
    symlinkSync("tool", join(run.root, "home/more"));
    assert.equal((await run.folder.sync()).ok, false);
    assert.deepEqual(record(disk, "home"), { modes: { tool: 0o755 }, links: { go: "tool", more: "tool" } });
    assert.equal(record(disk, "agent").links["home/go"], "tool");
    disk.putObject = put;
    await run.save();
    assert.deepEqual(record(disk, "agent"), {
      modes: { "home/tool": 0o755, "workspace/tool": 0o755 },
      links: { "home/go": "tool", "home/more": "tool", "workspace/go": "tool", outside: "tool" },
    });
    checkProgram(run, "home", 0o755, "tool");
    for (const path of ["home/tool", "home/go", "workspace/tool", "workspace/go"]) rmSync(join(run.root, path));
    await run.save();
    assert.deepEqual(record(disk, "agent"), { modes: {}, links: { outside: "tool", "home/more": "tool" } });
    for (const part of parts) {
      assert.deepEqual(record(disk, part).modes, {});
      assert.equal(record(disk, part).links.go, undefined);
    }
    await run.back();
    const fresh = await copied({}, { disk, switched, runId: "r2" });
    for (const copy of [run, fresh]) for (const part of parts) {
      assert.equal(linkAt(join(copy.root, part, "go")), undefined);
      assert.equal(copy.here(part + "/tool"), undefined);
    }
  });

  test(copyRow(), async () => {
    const disk = new FakeArchilDisk();
    await disk.putObject(key("agent"), Buffer.from(JSON.stringify({ modes: { "home/go": 0o755 }, links: { "home/tool": "old" } })));
    await disk.putObject(key("home"), Buffer.from(program));
    const run = await copied({ "home/tool": "script" }, { disk, switched });
    assert.deepEqual(await run.store.readMeta(), { modes: { "home/tool": 0o755 }, links: { "home/go": "tool" } });
  });

  test(copyRow(), async () => {
    const one = await copied({ "home/tool": "script" }, { switched });
    const { disk } = one;
    const two = await copied({}, { disk, switched, runId: "r2" });
    symlinkSync("tool", join(one.root, "home/a"));
    symlinkSync("tool", join(two.root, "home/b"));
    // Hold the first put open while the other computer saves its copy.
    const put = disk.putObject.bind(disk);
    const started = Promise.withResolvers();
    disk.putObject = async (path, bytes) => {
      if (path === key("home")) {
        started.resolve();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return put(path, bytes);
    };
    const saving = one.save();
    await Promise.race([started.promise, saving]);
    await Promise.all([saving, two.save()]);
    disk.putObject = put;
    assert.deepEqual(record(disk, "home").links, { a: "tool", b: "tool" });
    symlinkSync("a", join(one.root, "home/c"));
    symlinkSync("b", join(two.root, "home/d"));
    await two.save();
    // A competing put lands between this run's write and its read-back.
    disk.putObject = async (path, bytes) => {
      await put(path, bytes);
      if (path === key("home")) {
        disk.putObject = put;
        await put(path, Buffer.from(JSON.stringify({ links: { a: "tool", b: "tool", d: "b", e: "tool" }, modes: {} })));
      }
    };
    await one.save();
    assert.deepEqual(record(disk, "home").links, { a: "tool", b: "tool", c: "a", d: "b", e: "tool" });
    assert.equal(disk.files.has(key("workspace")), false);
    assert.deepEqual(record(disk, "agent").links, { "home/a": "tool", "home/b": "tool", "home/c": "a", "home/d": "b", "home/e": "tool" });
  });

  const lock = (switched ? "server/" : "") + AGENT + "/home.exec-out/.sync-lock";
  test(copyRow(), async () => {
    const disk = new FakeArchilDisk();
    await disk.putObject(lock, Buffer.from("1 abandoned"));
    const run = await copied({ "home/tool": "script", "workspace/tool": "script" }, { disk, switched });
    assert.equal(existsSync(join(run.root, "home.exec-out")), false);
    for (const store of [run.store, run.store.shared.own]) {
      for await (const entry of store.entries()) assert.doesNotMatch(entry.path, /exec-out|sync-lock/);
    }
    for (const part of parts) {
      chmodSync(join(run.root, part, "tool"), 0o755);
      symlinkSync("tool", join(run.root, part, "go"));
    }
    await run.save();
    for (const part of parts) {
      assert.deepEqual(record(disk, part), JSON.parse(program));
      disk.files.delete(key(part));
    }
    const older = await copied({}, { disk, switched, runId: "r2" });
    for (const part of parts) checkProgram(older, part, 0o755, "tool");
  });

  test(copyRow(), async () => {
    const disk = new FakeArchilDisk();
    await disk.putObject(key("home"), Buffer.from(program));
    await disk.putObject(key("agent"), Buffer.from(JSON.stringify({ links: { "home/go": "tool" }, modes: { "home/tool": 0o755 } })));
    const run = await copied({ "home/tool": "script" }, { disk, switched });
    rmSync(join(run.root, "home/go"));
    const put = disk.putObject.bind(disk);
    disk.putObject = async (path, bytes) => {
      if (path === key("agent")) throw new FakeDiskError(503, "Failed", "interrupted");
      await put(path, bytes);
    };
    assert.equal((await run.folder.sync()).ok, false);
    assert.deepEqual(record(disk, "home").links, {});
    assert.equal(record(disk, "agent").links["home/go"], "tool");
    disk.putObject = put;
    await run.save();
    assert.deepEqual(record(disk, "agent").links, {});
    assert.deepEqual(record(disk, "agent").modes, { "home/tool": 0o755 });
    const fresh = await copied({}, { disk, switched, runId: "r2" });
    checkProgram(fresh, "home", 0o755, undefined);
  });

  test(copyRow(), async () => {
    const disk = new FakeArchilDisk();
    await disk.putObject(key("agent"), Buffer.from(JSON.stringify({ links: { "home/file": "target" } })));
    const run = await copied({ "home/file": "bytes" }, { disk, switched });
    assert.equal(run.here("home/file"), "bytes");
    symlinkSync("file", join(run.root, "home/new"));
    await run.save();
    assert.equal(run.there("home/file"), "bytes");
    assert.equal((await copied({}, { disk, switched, runId: "r2" })).here("home/file"), "bytes");
  });

  for (const overlap of ["read", "delete", "invalid time"]) test(copyRow(), async t => {
    const run = await copied({ "home/tool": "script" }, { switched });
    const { disk } = run;
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const expiry = overlap === "read" ? start + 30_000 : overlap === "delete" ? start - 1 : "unknown";
    await disk.putObject(lock, Buffer.from(expiry + " another"));
    const get = disk.getRange.bind(disk), remove = disk.deleteObject.bind(disk), put = disk.putObject.bind(disk);
    const create = disk.createObject.bind(disk);
    const attempts = [], writes = [];
    let mine;
    disk.createObject = async (path, body) => {
      if (path === lock) attempts.push(Date.now() - start);
      const made = await create(path, body);
      if (path === lock && made) mine = body.toString();
      return made;
    };
    disk.getRange = async (path, ...args) => {
      if (path === lock && overlap === "read" && !mine) await remove(lock);
      return get(path, ...args);
    };
    disk.deleteObject = async path => {
      await remove(path);
      if (path === lock && overlap === "delete" && !mine) throw new FakeDiskError(404, "NoSuchKey", "gone");
    };
    disk.putObject = async (path, body) => {
      if (path === key("home") || path === key("agent")) {
        writes.push([path, !!mine && Buffer.from(disk.files.get(lock) ?? []).toString() === mine]);
      }
      return put(path, body);
    };
    const saved = run.store.meta({ modes: {}, links: { "home/go": "tool" } });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(50);
    const answer = await Promise.race([saved, new Promise(resolve => setImmediate(() => resolve("still waiting")))]);
    assert.deepEqual(answer, { ok: true, value: undefined }, overlap);
    assert.deepEqual(writes, [[key("home"), true], [key("agent"), true]], overlap);
    assert.deepEqual(attempts, [0, 50], overlap);
    assert.equal(disk.files.has(lock), false);
    assert.deepEqual(run.logs, []);
  });

  test(copyRow(), async () => {
    const run = await copied({ "home/tool": "script" }, { switched });
    await run.disk.putObject(lock, Buffer.from((Date.now() + 30_000) + " another"));
    symlinkSync("tool", join(run.root, "home/go"));
    const { final } = finalGuarded(syncOf({ folder: run.folder }));
    const said = [], lines = [];
    const root = { commit: async write => write({ appendEntry: async (_id, entry) => void said.push(entry) }) };
    try {
      await finalSyncRelease({ provider: "daytona", sync: () => final({ last: true }) },
        { runId: RUN, log: line => lines.push(line), redact: text => text })(root);
      assert.deepEqual(said, []);
      assert.deepEqual(lines, []);
      assert.equal(record(run.disk, "home").links.go, "tool");
      assert.equal(record(run.disk, "agent").links["home/go"], "tool");
      assert.equal(run.logs.filter(line => line.includes("hold")).length, 1);
    } finally {
      await run.disk.deleteObject(lock);
    }
  });

  test(copyRow(), async t => {
    const run = await copied({ "home/tool": "script" }, { switched });
    const { disk } = run;
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    await disk.putObject(lock, Buffer.from((start + 30_000) + " another"));
    const remove = disk.deleteObject.bind(disk), put = disk.putObject.bind(disk);
    const released = [];
    disk.putObject = async (path, body) => {
      if (path === key("agent")) t.mock.timers.setTime(start + 5_050);
      return put(path, body);
    };
    disk.deleteObject = async path => {
      await remove(path);
      if (path === lock) {
        released.push(Date.now() - start);
        // Keep the delete pending after it lands.
        return new Promise(() => {});
      }
    };
    const saved = run.store.meta({ modes: {}, links: { "home/go": "tool" } });
    await new Promise(resolve => setImmediate(resolve));
    await remove(lock);
    t.mock.timers.tick(4_950);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(released, [5_050]);
    assert.equal(disk.files.has(lock), false);
    t.mock.timers.tick(2_000);
    const answer = await Promise.race([saved, new Promise(resolve => setImmediate(() => resolve("still waiting")))]);
    assert.deepEqual(answer, { ok: true, value: undefined });
    assert.equal(run.logs.filter(line => line.includes("hold")).length, 1);
  });

  for (const fault of ["busy", "lost", "thrown", "create", "read", "release", "expired", "silent", "silent release", "both"]) test(copyRow(), async t => {
    const run = await copied({ "home/tool": "script" }, { switched });
    const { disk } = run;
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const create = disk.createObject.bind(disk), get = disk.getRange.bind(disk), remove = disk.deleteObject.bind(disk);
    const failure = new FakeDiskError(503, "Unavailable", "interrupted");
    let attempts = 0;
    if (fault === "busy" || fault === "read") await disk.putObject(lock, Buffer.from((start + 60_000) + " another"));
    disk.createObject = async (path, body) => {
      if (path !== lock) return create(path, body);
      attempts++;
      assert.ok(Number(body.toString().split(" ")[0]) <= Date.now() + 30_000);
      if (fault === "create") throw failure;
      if (fault === "silent") return new Promise(() => {});
      if (fault === "lost" || fault === "thrown") {
        await create(path, Buffer.from((start + 29_999) + " " + body.toString().split(" ")[1]));
        if (fault === "thrown") throw failure;
        return false;
      }
      return create(path, body);
    };
    disk.getRange = async (path, ...args) => {
      if (path === lock && fault === "read") throw failure;
      if (path === key("home") && fault === "expired" && attempts) t.mock.timers.setTime(start + 30_001);
      return get(path, ...args);
    };
    disk.deleteObject = async path => {
      if (path === lock && fault === "silent release") return new Promise(() => {});
      if (path === lock && (fault === "release" || fault === "both")) throw failure;
      return remove(path);
    };
    if (fault === "both") {
      const put = disk.putObject.bind(disk);
      disk.putObject = async (path, bytes) => {
        if (path === key("home")) throw new FakeDiskError(413, "TooLarge", "large");
        return put(path, bytes);
      };
    }
    const saved = run.store.meta({ modes: {}, links: { "home/go": "tool" } });
    await new Promise(resolve => setImmediate(resolve));
    if (fault === "busy" || fault.startsWith("silent")) t.mock.timers.tick(fault === "silent release" ? 2_000 : 5_000);
    const answer = await Promise.race([saved, new Promise(resolve => setImmediate(() => resolve("still waiting")))]);
    if (fault === "both") {
      assert.equal(answer.ok, false);
      assert.equal(answer.error.code, "limit");
      assert.equal(run.logs.filter(line => line.includes("hold")).length, 1);
      return;
    }
    assert.deepEqual(answer, { ok: true, value: undefined }, fault);
    assert.equal(attempts, 1, fault);
    assert.equal(record(disk, "home").links.go, "tool");
    assert.equal(record(disk, "agent").links["home/go"], "tool");
    assert.equal(disk.files.has(lock), ["busy", "read", "release", "silent release", "expired"].includes(fault), fault);
    assert.equal(run.logs.filter(line => line.includes("hold")).length, ["expired", "lost"].includes(fault) ? 0 : 1, fault);
  });
}
