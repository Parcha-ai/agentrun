import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { link, lstat, mkdir, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { postgresOnly, raw, schemaOf } from "./store-target.mjs";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { volumeDisk } from "./fixtures/server-files-volume.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { holdSynced, storedFolder } from "../dist/workspace/synced-folder.js";
import { copyFolder } from "../dist/workspace/copy-folder.js";
import { runKey } from "../dist/workspace/paths.js";
import { SERVER_FILES_FLOOR } from "../dist/runner/presence.js";
import { diskFilePath } from "../dist/workspace-disk-files.js";

const title = "What the server keeps for an agent lies in a folder of its own.";
const diskId = "dsk-1111111111111111";
const root = runKey("one", "r"), run = root.slice(0, -5), agent = run.split("/runs/")[0];
const other = runKey("two", "s").split("/runs/")[0];
const meta = { modes: { hello: 0o755 }, links: { hi: "hello" } };
const key = "archil.server-files." + diskId;
const step = async () => import("../dist/workspace/server-files.js");

async function fixture(t) {
  const { dir, file, store, clock } = await storeOn(t);
  for (const id of ["one", "two"]) {
    await agentWithRevision(store, id, "rev-" + id);
    await store.settings.put("archil.agent." + id, { diskId });
  }
  const volume = join(dir, "volume");
  await mkdir(volume);
  const put = async (name, bytes = "data") => {
    await mkdir(join(volume, name, ".."), { recursive: true });
    await writeFile(join(volume, name), bytes);
  };
  const read = name => readFile(join(volume, name));
  const absent = name => assert.rejects(stat(join(volume, name)), { code: "ENOENT" });
  const start = (id = "r", agentId = "one", body = {}) => store.runs.create({ id, agentId, revisionId: "rev-" + agentId }, { body });
  const disk = volumeDisk(volume, diskId);
  const take = async (ms = 30_000) => (await step()).takeServerFiles(store, disk, ms);
  return { file, store, clock, put, read, absent, volume, disk, start, take };
}

test(title, async t => {
  const { store, start } = await fixture(t);
  await store.runners.put({ runner: "earlier", incarnation: "first", version: "0.1.0-beta.1", refused: null });
  await start();
  assert.ok(await store.claim("r", "earlier"));
  await store.settings.put(key, { switched: true });
  await assert.rejects(start("next", "two"), /can't serve it/);
  assert.equal(await store.runs.get("next"), undefined);
});

test(title, async t => {
  const { store, start } = await fixture(t);
  const prepared = () => start("named", "two", { archil_disk: { kind: "launch", disk_id: diskId } });
  await store.settings.remove("archil.agent.two");
  await store.settings.put(key, { holder: "live", until: Number.MAX_SAFE_INTEGER });
  await assert.rejects(prepared(), /try again shortly/);
  assert.equal(await store.runs.get("named"), undefined);
});

test(title, async t => {
  const { store, start, take, put, read, absent, volume } = await fixture(t);
  const bytes = Buffer.alloc(33 * 1024 * 1024, 0xff);
  const files = new Map([
    [run + "/sync.json", JSON.stringify(meta)], [run + "/source-control/receipt", "source"],
    [run + "/recordings/video", "video"], [run + "/exec-out/out", "output"],
    [agent + "/workspace.sync.json", bytes], [agent + "/workspace.exec-out/out", "output"],
    [other + "/source-snapshots/nested/blob", "first"], [other + "/source-snapshots.exec-out/in", "input"],
    [other + "/learning.exec-out/out", "output"],
  ]);
  for (const [name, body] of files) await put(name, body);
  const dotted = runKey("one", "real.exec-out") + "/hello";
  await put(dotted);
  await put(root + "/hello");
  await put(other + "/learning/notes");
  const got = await take();
  assert.equal(got.done, true);
  assert.equal(got.files, files.size);
  assert.equal(got.bytes, [...files.values()].reduce((n, b) => n + Buffer.byteLength(b), 0));
  for (const [name, body] of files) {
    assert.deepEqual(await read("server/" + name), Buffer.from(body));
    await absent(name);
  }
  assert.equal(String(await read(dotted)), "data");
  assert.equal(String(await read(root + "/hello")), "data");
  assert.equal(String(await read(other + "/learning/notes")), "data");
  assert.equal(await (await step()).readyForWholeDisk(store, diskId), true);
  const disk = new FakeArchilDisk();
  disk.id = diskId;
  const switched = await (await step()).serverFilesOn(store, diskId);
  const open = name => archilWorkspace(disk, name, { serverFiles: switched }).syncStore();
  await disk.putObject(root + "/hello", Buffer.from("hello"));
  await disk.putObject("server/" + run + "/sync.json", await read("server/" + run + "/sync.json"));
  await disk.putObject(run + "/sync.json", Buffer.from('{"links":{"bad":"elsewhere"}}'));
  assert.deepEqual((await storedFolder(open(root))).meta, meta);
  const next = open(runKey("two", "next"));
  await copyFolder(open(root), next);
  assert.deepEqual(await next.readMeta(), meta);
  for (const [name, source] of [["restore", open(root)], ["copy", next]]) {
    const folder = join(volume, name);
    await mkdir(folder);
    await holdSynced(source, fakeComputer(folder).client, await storedFolder(source));
    assert.equal((await stat(join(folder, "hello"))).mode & 0o777, 0o755);
    assert.equal(await readlink(join(folder, "hi")), "hello");
    assert.equal(String(await readFile(join(folder, "hi"))), "hello");
  }
  assert.equal(disk.files.has(other + "/runs/next/sync.json"), false);
  await start();
  await store.runners.put({ runner: "earlier", incarnation: "one", refused: null, version: "0.1.0-beta.1" });
  assert.equal(await store.claim("r", "earlier"), null);
  assert.deepEqual(await store.runs.claimMany("earlier", 3), []);
  assert.equal(await store.claim("r", "unregistered"), null);
  await store.runners.put({ runner: "current", incarnation: "two", refused: null, version: SERVER_FILES_FLOOR });
  assert.ok(await store.claim("r", "current"));
});

test(title, async t => {
  const { store, start, take } = await fixture(t);
  await start();
  await assert.rejects(take(), /try again shortly/);
  await store.release(await store.claim("r", "new"), { state: "parked" });
  const kept = { kind: "sandbox", provider: "example", until: 1, id: "box", name: "box", epoch: 1, disk: diskId };
  await store.settings.put("computer_kept:r", kept);
  await assert.rejects(take(), /try again shortly/);
  assert.deepEqual(await store.settings.get("computer_kept:r"), kept);
  await store.settings.remove("computer_kept:r");
  await take();
});

test(title, async t => {
  const { store, start, clock, take, disk, put, read } = await fixture(t);
  await put(run + "/sync.json");
  const exec = disk.exec;
  disk.exec = async request => {
    const reply = await exec(request);
    if (request.command.split("\n", 1)[0].includes("'copy'")) {
      await assert.rejects(start(), /try again shortly/);
      await assert.rejects(take(), /try again shortly/);
      clock.now += 600_000;
      await start("s", "two");
    }
    return reply;
  };
  await assert.rejects(take(), /hold/);
  assert.ok(await store.runs.get("s"));
  assert.equal(await (await step()).serverFilesOn(store, diskId), false);
  assert.equal(String(await read(run + "/sync.json")), "data");
});

test(title, async t => {
  const { take, disk, put, start, store, read } = await fixture(t);
  await put(run + "/sync.json");
  const exec = disk.exec;
  disk.exec = async request => {
    if (request.command.split("\n", 1)[0].includes("'copy'")) return new Promise(() => {});
    return exec(request);
  };
  const result = await take(1500);
  assert.equal(result.done, false);
  assert.equal(result.files, 1);
  assert.equal(result.bytes, 4);
  assert.equal(result.copied, 0);
  assert.equal(await (await step()).serverFilesOn(store, diskId), false);
  await start();
  assert.equal(String(await read(run + "/sync.json")), "data");
});

for (const phase of ["verify", "clean", "changed"]) test(title, async t => {
  const { take, disk, put, read, absent, store, volume } = await fixture(t);
  const name = run + "/sync.json";
  await put(name);
  const exec = disk.exec;
  disk.exec = async request => {
    if (request.command.split("\n", 1)[0].includes("'" + phase + "'")) throw new Error("interrupted");
    if (phase === "changed" && request.command.split("\n", 1)[0].includes("'verify'")) await put("server/" + name, "edit");
    return exec(request);
  };
  await assert.rejects(take(), phase === "changed" ? /checksum/ : /interrupted/);
  assert.equal(String(await read(name)), "data");
  assert.equal(await (await step()).serverFilesOn(store, diskId), phase === "clean");
  assert.equal(await (await step()).readyForWholeDisk(store, diskId), false);
  await put(name, "later");
  disk.exec = exec;
  const resumed = await take();
  assert.equal(resumed.done, true);
  if (phase === "clean") {
    assert.deepEqual(resumed.left, [name]);
    const saved = "server/" + agent + "/left/";
    const names = await readdir(join(volume, saved));
    assert.equal(names.length, 1);
    assert.deepEqual(await read(saved + names[0]), Buffer.from("later"));
    assert.throws(() => diskFilePath(saved + names[0], false), { code: "system_file_forbidden" });
  }
  assert.equal(String(await read("server/" + name)), phase === "clean" ? "data" : "later");
  await absent(name);
});

for (const which of ["source", "link", "folder"]) test(title, async t => {
  const { take, volume, put, read, store } = await fixture(t);
  await put(run + "/sync.json");
  if (which === "folder") await mkdir(join(volume, "server"));
  else if (which === "link") await symlink("agents", join(volume, "server"));
  else {
    await put(other + "/source-snapshots/file");
    await symlink("file", join(volume, other, "source-snapshots/private-name"));
  }
  await assert.rejects(take(), error => !error.message.includes("private-name") && (which === "folder" ? /folder/ : /link/).test(error.message));
  assert.equal(String(await read(run + "/sync.json")), "data");
  assert.equal(await (await step()).serverFilesOn(store, diskId), false);
});

test(title, async () => {
  for (const path of ["server", "SERVER/file", "%73erver/agents/one"]) {
    for (const write of [false, true]) assert.throws(() => diskFilePath(path, write), { code: "system_file_forbidden" });
  }
  const disk = new FakeArchilDisk();
  await disk.putObject("server/secret", Buffer.from("kept"));
  await disk.putObject(root + "/", Buffer.alloc(0));
  disk.links.set(root + "/link", "../../../../server/secret");
  const work = archilWorkspace(disk, root, { serverFiles: true });
  await assert.rejects(work.read("link"));
  await assert.rejects(work.write("link", "changed"));
  await assert.rejects(work.read("../server/secret"));
  await disk.putObject("server/" + run + "/exec-out/other", Buffer.from("kept"));
  // The ordinary Archil command and the file checks run on every host.
  const options = { timeoutMs: 5000, env: { PATH: "/bin:/usr/bin" } };
  const ordinary = await archilWorkspace(disk, root).exec(["sh", "-c", "test ! -e link && echo ok"], options);
  assert.equal(Buffer.from(ordinary.stdout).toString(), "ok\n");

  // Probe the setpriv on the fake disk's PATH independently of the command.
  // An older one must refuse the private mount before the program starts.
  const help = spawnSync("setpriv", ["--help"], { env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, encoding: "utf8" }).stdout;
  const confined = () => work.exec(["sh", "-c", "touch started && test ! -e link && ! ls /mnt/archil/out && ! touch /mnt/archil/out/bad && echo ok"], options);
  if (help?.includes("--landlock-access") && help.includes("--landlock-rule")) {
    const result = await confined();
    assert.equal(Buffer.from(result.stdout).toString(), "ok\n");
    assert.ok(disk.files.has(root + "/started"));
    await work.remove("started");
    // Exercise the refusal on capable hosts too, using a failing tool in the fake image.
    const exec = disk.exec.bind(disk);
    disk.exec = request => exec({ ...request, command: "setpriv() { return 1; }\n" + request.command });
  }
  await assert.rejects(confined(), { code: "UNAVAILABLE", message: /setpriv with Landlock support/ });
  assert.equal(disk.files.has(root + "/started"), false);
  assert.ok(disk.calls.some(c => c.mounts?.out?.startsWith("server/" + run + "/exec-out/")));
  assert.equal(Buffer.from(disk.files.get("server/secret")).toString(), "kept");
  assert.ok(disk.calls.some(c => c.key?.startsWith("server/" + run + "/exec-out/")));
});


test(title, async t => {
  const { store, clock, start, take } = await fixture(t);
  const move = (step) => store.runs.diskStep(diskId, "first", step, 120_000);
  await move("begin");
  clock.now += 20_000;
  await move("renew");
  clock.now += 20_000;
  await assert.rejects(start(), /try again shortly/);
  await move("release");
  await store.settings.put("computer_kept:gone", { disk: diskId, paused: true });
  await assert.rejects(take(), /try again shortly/);
  await store.settings.remove("computer_kept:gone");
  await start();
});

test(title, async t => {
  const { store, start, take, disk } = await fixture(t);
  const exec = disk.exec;
  disk.exec = async request => {
    if (request.command.split("\n", 1)[0].includes("'clean'")) {
      await start();
      await assert.rejects(take(), /try again shortly/);
    }
    return exec(request);
  };
  assert.ok((await take()).done);
  assert.ok(await store.runs.get("r"));
});

test(title, async t => {
  const { store, start, take, put, read, disk } = await fixture(t);
  const exec = disk.exec;
  await put(run + "/sync.json");
  disk.exec = async request => {
    const answer = await exec(request);
    if (request.command.split("\n", 1)[0].includes("'prepare'")) throw new Error("interrupted");
    return answer;
  };
  await assert.rejects(take(), /interrupted/);
  disk.exec = exec;
  assert.ok((await take()).done);
  assert.equal(String(await read("server/" + run + "/sync.json")), "data");
  await start("a");
  await store.settings.remove("archil.agent.two");
  await start("b", "two");
  await store.runners.put({ runner: "earlier", incarnation: "first", version: "0.1.0-beta.1", refused: null });
  assert.deepEqual(await store.runs.claimable({ runner: "earlier", limit: 1 }), ["b"]);
  assert.deepEqual((await store.runs.claimMany("earlier", 1)).map(c => c.runId), ["b"]);
});

test(title, postgresOnly("concurrent claims on a shared disk"), async t => {
  const { file, start, store } = await fixture(t);
  await start("first");
  await start("second", "two");
  const observer = await raw(file);
  t.after(() => observer.close());
  // Let each claim read the earlier attempts, then hold its INSERT until
  // both claims and the switch have asked for the disk lock.
  await observer.exec("BEGIN; LOCK TABLE run_attempts IN SHARE MODE");
  const claims = Promise.all([store.claim("first", "a"), store.claim("second", "b")]);
  const waitFor = async expected => {
    const end = Date.now() + 5000;
    let locks;
    do {
      locks = await observer.all(`SELECT mode, granted FROM pg_locks WHERE locktype = 'advisory'
        AND classid = hashtext(?)::oid AND objid = hashtext(?)::oid AND objsubid = 2 ORDER BY granted DESC`,
        schemaOf(file), key);
      if (locks.length >= expected.length) break;
      await delay(10);
    } while (Date.now() < end);
    assert.deepEqual(locks, expected);
  };
  const shared = { mode: "ShareLock", granted: true };
  let taking;
  try {
    await waitFor([shared, shared]);
    taking = assert.rejects(store.runs.diskStep(diskId, "copy", "begin", 30_000), /try again shortly/);
    await waitFor([shared, shared, { mode: "ExclusiveLock", granted: false }]);
  } finally {
    await observer.exec("ROLLBACK");
    assert.deepEqual((await claims).map(c => c.runId), ["first", "second"]);
    await taking;
  }
});

test(title, async t => {
  const { store, disk, put, read, take, absent, volume } = await fixture(t);
  const root = agent + "/source-snapshots/";
  await put(root + "same");
  await put(root + "changed");
  const exec = disk.exec;
  disk.exec = async request => {
    if (request.command.split("\n", 1)[0].includes("'clean'")) {
      await put(root + "new", "new");
      await put(root + "both");
      await put("server/" + root + "both");
      await put(root + "changed", "edit");
    }
    return exec(request);
  };
  const result = await take();
  assert.equal(result.done, true);
  assert.deepEqual(result.left.sort(), [root + "both", root + "changed", root + "new"]);
  assert.equal(String(await read(root + "new")), "new");
  await absent(root + "changed");
  const saved = "server/" + agent + "/left/";
  const [moved] = await readdir(join(volume, saved));
  assert.deepEqual(await read(saved + moved), Buffer.from("edit"));
  assert.equal(String(await read(root + "both")), "data");
  await absent(root + "same");
  assert.equal(String(await read("server/" + root + "changed")), "data");
  assert.equal(await (await step()).readyForWholeDisk(store, diskId), true);
  disk.exec = exec;
  assert.equal((await take()).done, true);
  assert.equal(String(await read(root + "new")), "new");
  assert.deepEqual(await read(saved + moved), Buffer.from("edit"));
});

const snapshots = agent + "/source-snapshots";
const blob = snapshots + "/file";
const saved = "server/" + agent + "/left";

async function interrupted(t, names = [blob]) {
  const f = await fixture(t);
  for (const name of names) await f.put(name);
  const exec = f.disk.exec;
  f.disk.exec = request => {
    if (request.command.split("\n", 1)[0].includes("'clean'")) throw new Error("interrupted");
    return exec(request);
  };
  await assert.rejects(f.take(), /interrupted/);
  f.disk.exec = exec;
  const state = await f.store.settings.get(key);
  assert.equal(state.switched, true);
  const ready = () => step().then(s => s.readyForWholeDisk(f.store, diskId));
  assert.equal(await ready(), false);
  return { ...f, ready, inventory: "server/." + state.owner + "/verified" };
}

// New writes and agent deletion are both possible before cleanup resumes.
for (const deleted of [false, true]) test(title, async t => {
  const { volume, read, put, absent, take, ready, inventory } = await interrupted(t);
  const later = Buffer.from([0, 255, 128, 10]);
  if (deleted) await rm(join(volume, "server", agent), { recursive: true });
  else await put("server/" + blob, later);
  const result = await take();
  assert.equal(result.done, true);
  assert.deepEqual(result.left, []);
  assert.equal(await ready(), true);
  await absent(snapshots);
  await absent(inventory);
  if (deleted) await absent("server/" + agent);
  else assert.deepEqual(await read("server/" + blob), later);
});

test(title, async t => {
  const { read, put, absent, take, inventory, volume, disk, ready } = await interrupted(t);
  const bytes = Buffer.from([0, 255, 0, 1]);
  await put(saved + "/file", "earlier");
  await put(blob, bytes);
  // Losing the reply after the rename must not lose the count or repeat the move.
  const exec = disk.exec;
  disk.exec = async request => {
    await exec(request);
    throw new Error("lost reply");
  };
  await assert.rejects(take(), /lost reply/);
  assert.equal(await ready(), false);
  await absent(snapshots);
  disk.exec = exec;
  const result = await take();
  assert.equal(result.done, true);
  assert.deepEqual(result.left, [blob]);
  assert.equal(JSON.stringify(result).includes(blob), false);
  assert.equal(JSON.parse(JSON.stringify(result)).leftCount, 1);
  await absent(snapshots);
  assert.deepEqual(await read(saved + "/file"), Buffer.from("earlier"));
  const names = await readdir(join(volume, saved));
  assert.equal(names.length, 2);
  assert.deepEqual(await read(saved + "/" + names.find(n => n !== "file")), bytes);
  assert.equal((await stat(join(volume, inventory))).mode & 0o777, 0o600);
});

for (const missing of ["inventory", "server"]) test(title, async t => {
  const { volume, read, take, ready, inventory } = await interrupted(t);
  await rm(join(volume, missing === "inventory" ? inventory : "server"), { recursive: true });
  await assert.rejects(take(), missing === "inventory" ? /missing inventory/ : /missing server folder/);
  assert.deepEqual(await read(blob), Buffer.from("data"));
  assert.equal(await ready(), false);
});

test(title, async t => {
  const paths = ["link", "hard", "pipe"].map(n => snapshots + "/" + n);
  const { volume, put, read, take, ready } = await interrupted(t, paths);
  const target = join(volume, "untouched");
  await put("untouched", "outside");
  for (const path of paths) await rm(join(volume, path));
  for (const suffix of ["", "-extra"]) {
    await symlink(target, join(volume, paths[0] + suffix));
    await link(target, join(volume, paths[1] + suffix));
    await promisify(execFile)("mkfifo", [join(volume, paths[2] + suffix)]);
  }
  const result = await take();
  assert.equal(result.done, true);
  assert.equal(await ready(), true);
  assert.equal(result.leftCount, 6);
  assert.deepEqual(result.left.sort(), paths.flatMap(p => [p, p + "-extra"]).sort());
  const inode = (await stat(target)).ino;
  for (const path of paths) await assert.rejects(lstat(join(volume, path)), { code: "ENOENT" });
  for (const dir of [snapshots, saved]) {
    const types = await Promise.all((await readdir(join(volume, dir))).map(n => lstat(join(volume, dir, n))));
    assert.equal(types.length, 3);
    assert.ok(types.some(s => s.isSymbolicLink()));
    assert.ok(types.some(s => s.isFIFO()));
    assert.ok(types.some(s => s.isFile() && s.ino === inode));
  }
  assert.equal(String(await read("untouched")), "outside");
});

test(title, async t => {
  const otherFile = snapshots + "/z";
  const { volume, put, take, read, ready, absent } = await interrupted(t, [blob, otherFile]);
  await put(blob, "changed");
  await put(saved, "occupied");
  await assert.rejects(take(), /file in place of a folder/);
  assert.equal(await ready(), false);
  await absent(otherFile);
  assert.equal(String(await read(blob)), "changed");
  await rm(join(volume, saved));
  const result = await take();
  assert.equal(result.done, true);
  assert.deepEqual(result.left, [blob]);
  assert.equal(await ready(), true);
  await absent(snapshots);
});

for (const workspace of [null, "team"]) test(title, async t => {
  const f = await fixture(t);
  const { store, put, read, absent, take } = f;
  for (const id of ["one", "two"]) await store.settings.remove("archil.agent." + id);
  await store.settings.put("archil.workspace-disk" + (workspace ? "." + workspace : ""), { diskId });
  if (workspace) await store.agents.adoptWorkspace("one", workspace);
  await store.agents.adoptWorkspace("two", "elsewhere");
  await store.agents.archive("one", true);
  const unknown = ["agents/notes", runKey("missing", "r").split("/runs/")[0], other];
  for (const dir of [agent, ...unknown]) await put(dir + "/source-snapshots/mine", "original");
  await refused(f, /outside|another workspace/);
  for (const dir of [agent, ...unknown]) assert.equal(String(await read(dir + "/source-snapshots/mine")), "original");
  await store.agents.purge("two");
  const result = await take();
  for (const dir of unknown) {
    assert.equal(String(await read(dir + "/source-snapshots/mine")), "original");
    await absent("server/" + dir);
  }
  assert.equal(result.done, true);
  assert.equal(result.files, 1);
  assert.equal(result.unknownFolders, unknown.length);
  assert.equal(String(await read("server/" + snapshots + "/mine")), "original");
  await absent(snapshots);
});

test(title, async t => {
  const { volume, put, read, take } = await fixture(t);
  await put("agents/notes/source-snapshots/mine");
  await symlink("mine", join(volume, "agents/notes/source-snapshots/link"));
  const result = await take();
  assert.equal(result.done, true);
  assert.equal(result.unknownFolders, 1);
  assert.equal(result.files, 0);
  assert.equal(String(await read("agents/notes/source-snapshots/mine")), "data");
});

async function refused({ take, store, absent }, reason) {
  await assert.rejects(take(), reason);
  await absent("server");
  const state = await store.settings.get(key);
  assert.equal(state.holder, undefined);
  assert.equal(state.switched, undefined);
}

async function parked(store, via = "launch") {
  const body = via === "claim" ? {} : { archil_disk: { kind: via, disk_id: diskId } };
  await store.runs.create({ id: "r", agentId: "one", revisionId: "rev-one", workspace: "team" }, { body });
  await store.release(await store.claim("r", "runner"), { state: "parked" });
  assert.equal(await store.agents.workspace("one"), null);
}

for (const via of ["launch", "workspace", "claim", "agent", "binding"]) test(title, async t => {
  const { store, put, read, absent, take } = await fixture(t);
  if (via === "binding") await store.settings.put("archil.launch." + diskId, { workspace: "team" });
  else await store.settings.put("archil.workspace-disk.team", { diskId });
  if (via !== "agent" && via !== "binding") {
    await store.settings.remove("archil.agent.one");
    await parked(store, via);
    if (via === "claim") await store.settings.put("archil.run.r", { diskId, kind: "workspace", region: "aws-us-east-1" });
  }
  await put(blob);
  const result = await take();
  assert.equal(result.files, 1);
  assert.equal(result.done, true);
  await absent(blob);
  assert.equal(String(await read("server/" + blob)), "data");
});

test(title, async t => {
  const f = await fixture(t);
  await f.store.settings.remove("archil.agent.one");
  await f.put(blob);
  await refused(f, /outside|another workspace/);
  assert.equal(String(await f.read(blob)), "data");
});

test(title, async t => {
  const f = await fixture(t);
  const { serverRecordingsWorkspace } = await import("../dist/workspace/server-run-workspace.js");
  await parked(f.store);
  await f.store.settings.put("archil.launch." + diskId, { shared: true });
  const name = run + "/recordings/movie.mp4";
  await f.put(name, "video");
  const disk = new FakeArchilDisk();
  const read = async () => {
    disk.files.set(name, await f.read(name));
    const recordings = await serverRecordingsWorkspace(f.store, "r", {
      data: f.volume, env: { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" }, makeDisk: () => disk,
    });
    assert.equal(String(Buffer.from(await recordings.read("movie.mp4"))), "video");
  };
  await read();
  await refused(f, /shared/i);
  await read();
});

const shortHash = folder => createHash("sha256").update(folder).digest("hex").slice(0, 16);
test(title, async t => {
  const { store, disk, put, read, take, absent } = await fixture(t);
  await store.agents.purge("one");
  await put(blob);
  const exec = disk.exec;
  let count;
  disk.exec = async request => {
    assert.ok(!request.command.includes(shortHash(agent.slice(7))));
    const answer = await exec(request);
    if (request.command.split("\n", 1)[0].includes("'count'")) count = JSON.parse(answer.stdout);
    return answer;
  };
  const result = await take();
  assert.equal(result.done, true);
  assert.equal(result.unknownFolders, 1);
  assert.equal(String(await read(blob)), "data");
  await absent("server/" + agent);
  assert.deepEqual(count.unknown, [shortHash(agent.slice(7))]);
  assert.ok(!JSON.stringify(count).includes(agent.slice(7)));
  assert.ok(!JSON.stringify(result).includes(shortHash(agent.slice(7))));
});

test(title, async t => {
  const f = await fixture(t);
  await f.store.settings.put("archil.workspace-disk.team", { diskId });
  await f.store.agents.adoptWorkspace("two", "elsewhere");
  for (let i = 0; i < 1500; i++) await mkdir(join(f.volume, "agents", "a" + i), { recursive: true });
  await f.put(other + "/source-snapshots/mine");
  await refused(f, /outside|another workspace/);
  assert.equal(String(await f.read(other + "/source-snapshots/mine")), "data");
});

test(title, async t => {
  const f = await fixture(t);
  await f.put("agents/notes/source-snapshots/mine");
  const exec = f.disk.exec;
  f.disk.exec = async request => {
    const answer = await exec(request);
    const report = JSON.parse(answer.stdout);
    if (report.unknown) report.unknown.pop();
    return { ...answer, stdout: JSON.stringify(report) };
  };
  await refused(f, /report/i);
});

for (const n of [5000, 8000]) test(title, async t => {
  const f = await fixture(t);
  await f.store.settings.put("archil.workspace-disk.team", { diskId });
  for (const id of ["one", "two"]) await f.store.agents.adoptWorkspace(id, "team");
  const db = await raw(f.file);
  try {
    const values = Array.from({ length: n - 2 }, (_, i) => "('a" + i + "', 'a', 1, 'team')");
    await db.exec("INSERT INTO agents (id, name, created_at, workspace) VALUES " + values.join(","));
  } finally { await db.close(); }
  await f.put(blob);
  const exec = f.disk.exec;
  let calls = 0;
  f.disk.exec = request => {
    calls++;
    return exec(request);
  };
  if (n === 5000) {
    assert.equal((await f.take()).done, true);
    assert.equal(String(await f.read("server/" + blob)), "data");
    await f.absent(blob);
  } else {
    await refused(f, /too many agents/i);
    assert.equal(calls, 0);
    assert.equal(String(await f.read(blob)), "data");
  }
});

test(title, async t => {
  const f = await fixture(t);
  await f.put(blob);
  const exec = f.disk.exec;
  f.disk.exec = async request => {
    const answer = await exec(request);
    const report = JSON.parse(answer.stdout);
    if (report.matched) report.matched[0] = report.matched[0].slice(0, 16) + "0".repeat(48);
    return { ...answer, stdout: JSON.stringify(report) };
  };
  await refused(f, /ambiguous/i);
  assert.equal(String(await f.read(blob)), "data");
});

test(title, async t => {
  const f = await fixture(t);
  await f.put(blob);
  const { mkdirSync } = await import("node:fs");
  for (let i = 0; i <= 16_384; i++) mkdirSync(join(f.volume, "agents", "unknown" + i));
  await refused(f, /too many unknown folders/i);
  assert.equal(String(await f.read(blob)), "data");
});

for (const fault of ["full", "exit", "foreign"]) test(title, async t => {
  const f = await fixture(t);
  await f.put(blob);
  // Interrupt the actual checkout at the second mkdir, before the proof exists.
  const exec = f.disk.exec;
  f.disk.exec = async request => {
    if (!request.command.split("\n", 1)[0].includes("'prepare'")) return exec(request);
    const hook = `
import os, sys, errno
def interrupt(event, args):
    if event == 'os.mkdir' and args[0].startswith('.server-') and '/' in args[0]:
        ${fault === "full" ? "raise OSError(errno.ENOSPC, 'full')" : "os._exit(77)"}
sys.addaudithook(interrupt)
`;
    return exec({ ...request, command: request.command.replace("<<'PY'\n", "<<'PY'\n" + hook) });
  };
  await assert.rejects(f.take(), fault === "full" ? /disk operation failed/i : { code: 77 });
  f.disk.exec = exec;
  const state = await f.store.settings.get(key);
  const staging = ".server-" + state.owner;
  assert.equal(state.holder, undefined);
  assert.equal(state.owned, undefined);
  await f.absent("server");
  assert.deepEqual(await readdir(join(f.volume, staging)), []);
  assert.equal(String(await f.read(blob)), "data");
  if (fault === "foreign") {
    await f.put(staging + "/mine", "keep");
    await refused(f, /unexpected staging folder/);
    assert.deepEqual(await readdir(join(f.volume, staging)), ["mine"]);
    assert.equal(String(await f.read(staging + "/mine")), "keep");
    assert.equal(String(await f.read(blob)), "data");
    return;
  }
  assert.equal((await f.take()).done, true);
  assert.equal((await f.store.settings.get(key)).owner, state.owner);
  assert.equal(String(await f.read("server/" + blob)), "data");
  await f.absent(blob);
  await f.absent(staging);
});

for (const held of [true, false]) test(title, async t => {
  const { store, start } = await fixture(t);
  await store.settings.put("archil.agent.two", { diskId: "dsk-2222222222222222" });
  await start("a", "two");
  for (let i = 0; i < 270; i++) await start("b" + String(i).padStart(3, "0"));
  await start("c", "two");
  if (held) await store.settings.put(key, { holder: "copy", until: Number.MAX_SAFE_INTEGER });
  const page = () => store.runs.claimable({ runner: "worker", limit: 2 });
  assert.deepEqual(await store.runs.claimable({ limit: 2 }), ["a", "b000"]);
  assert.deepEqual(await page(), held ? ["a", "c"] : ["a", "b000"]);
  if (held) await store.settings.remove(key);
  assert.deepEqual(await page(), ["a", "b000"]);
});

const importTitle = "An import reads and writes a folder's modes and links where the disk keeps them.";

test(importTitle, async t => {
  const { put, read, absent, take } = await fixture(t);
  const record = agent + "/home.sync.json";
  await put(record, JSON.stringify(meta));
  assert.ok((await take()).done);
  assert.deepEqual(JSON.parse(await read("server/" + record)), meta);
  await absent(record);
});

test(importTitle, async t => {
  const { store, take } = await fixture(t);
  await store.runners.put({ runner: "earlier", incarnation: "first", refused: null, version: "0.1.0-beta.1849" });
  await assert.rejects(take(), /can't serve it/);
  assert.equal(await store.settings.get(key), undefined);
});

test(importTitle, async t => {
  const { store, file, clock } = await fixture(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const disks = [diskId, "dsk-2222222222222222"];
  const begin = id => other.runs.diskStep(id, "switch", "begin", 60_000);
  const page = () => store.runs.openImportPage(disks, clock.now + 5000);
  const first = await page();
  const second = await page();
  for (const id of disks) await assert.rejects(begin(id), /try again shortly/);
  await first();
  await assert.rejects(begin(diskId), /try again shortly/);
  await second();
  await begin(disks[1]);
  await assert.rejects(page(), /try again shortly/);
  await assert.rejects(store.runs.openImportPage(disks), /try again shortly/);
  await begin(diskId);
  for (const id of disks) await store.runs.diskStep(id, "switch", "release");
  const before = await store.settings.all();
  await store.runs.openImportPage(disks);
  assert.deepEqual(await store.settings.all(), before);
  await page();
  clock.now += 14_999;
  await assert.rejects(begin(diskId), /try again shortly/);
  clock.now++;
  for (const id of disks) await begin(id);
});
