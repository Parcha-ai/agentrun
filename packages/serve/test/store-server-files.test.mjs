import assert from "node:assert/strict";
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
  await store.runners.put({ runner: "current", incarnation: "two", refused: null, version: "0.1.0-beta.1800" });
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
  const { store, put, read, absent, take } = await fixture(t);
  for (const id of ["one", "two"]) await store.settings.remove("archil.agent." + id);
  await store.settings.put("archil.workspace-disk" + (workspace ? "." + workspace : ""), { diskId });
  if (workspace) await store.agents.adoptWorkspace("one", workspace);
  await store.agents.adoptWorkspace("two", "elsewhere");
  await store.agents.archive("one", true);
  const unknown = ["agents/notes", runKey("missing", "r").split("/runs/")[0], other];
  for (const dir of [agent, ...unknown]) await put(dir + "/source-snapshots/mine", "original");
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
