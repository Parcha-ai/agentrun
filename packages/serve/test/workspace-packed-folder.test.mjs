import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { duplexPair } from "node:stream";
import { createInterface } from "node:readline";
import { DaemonClient, readBackOf, SYNC_WINDOW_BYTES, tarOf, untar } from "@parcha/agentrun-computer";
import { serve } from "./support.mjs";
import { servedOpenapi } from "./served-openapi.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { openCopyPage, runCopies } from "../dist/workspace/run-copies.js";
import { stores, until } from "./runner-support.mjs";
import { SERVER_FILES_FLOOR } from "../dist/runner/presence.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { putSealedKey } from "../dist/server-keys.js";
import { agentDiskKey } from "../dist/archil-settings.js";
import { serverFilesKey } from "../dist/store/server-files.js";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { cancel } from "../dist/runs-over-store.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { lostOf } from "../dist/workspace/synced-folder.js";
import { lostNote, registerComputerRelease } from "../dist/runner/final-sync.js";
import { claimComputer, computerSpecOf } from "../dist/workspace/computer-deps.js";
import { copiedPlaces } from "../dist/workspace/run-places.js";
import { archilMount } from "../dist/workspace/archil-claim.js";
import { archilWorkspace, localWorkspace, resolveComputer, runKey } from "../dist/workspace/index.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { takeEarlierFolder } from "../dist/runner/earlier-folder.js";
import { listRunFiles, readRunFile } from "../dist/run-reads-over-store.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { startRunner } from "../dist/runner/runner.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { adapterRunSpecFromLaunch } from "../dist/runner/adapter-run-spec.js";
import { cliRunSpecFromLaunch } from "../dist/runner/cli-run-spec.js";
import { sendCommand } from "../dist/runner/commands.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { deleteExternalAgent, purgeAgent, purgeRun } from "../dist/agent-delete.js";
import * as settings from "../dist/store/store.js";
import { earlierFolderKey, folderGoingKey } from "../dist/workspace/earlier-folder-row.js";
import * as paths from "../dist/workspace/paths.js";
import { vendor } from "./workspace-unsaved-run.mjs";
import { lookCommands, stopCommands } from "../dist/workspace/command-watch.js";
import { runCommandRoutes } from "../dist/routes/run-commands.js";
import { runTools } from "../dist/workspace/run-tools.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { saved } from "../dist/team-tool.js";
import { startRowId, WORKER_LABEL } from "../dist/team.js";
import { STARTED_BY } from "../dist/wake-run.js";

const place = { mode: "sandbox", box: "daytona" };
const agentId = "agent-1", id = "run-a", root = "/workspace";
const groups = KINDS.PROVIDERS.find(p => p.id === place.box).capabilities.find(c => c.kind === "linux").groups;
const text = bytes => Buffer.from(bytes).toString();

test("only the launch record opts into packing", () => {
  const body = launchBody({ title: "", input: { packed_folder: true }, place });
  assert.equal(readLaunchBody(body).packedFolder, undefined);
  assert.equal(readLaunchBody({ ...body, packed_folder: true }).packedFolder, true);
  assert.equal(launchBody({ ...readLaunchBody(body), packedFolder: true }).packed_folder, true);
});

// The fake already extracts pushes. Add a paged listing with a controlled change clock and
// tar pulls of that same tree. Never read a link's target as a file.
function box(t, epoch, how) {
  const dir = mkdtempSync(join(tmpdir(), "folder-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const box = fakeComputer(dir, { page: 2, readBack: { kind: "sync", epoch } });
  const call = box.client.call.bind(box.client);
  let archive;
  box.client.call = async (method, args, options) => {
    const ok = value => ({ ok: true, value });
    if (method === "tar.pull.begin") {
      if (how.selected) how.selected.push(...args.only);
      how.pulls++;
      how.before?.(args);
      if (how.hang) await how.hang;
      const entries = [];
      const add = (path, name) => {
        const file = box.plant.at(path), stat = lstatSync(file);
        entries.push({ name, mode: stat.mode & 0o777, ...(stat.isDirectory() ? { type: "dir" }
          : stat.isSymbolicLink() ? { type: "symlink", link: readlinkSync(file) } : { type: "file", body: readFileSync(file) }) });
      };
      if (args.path !== root) add(args.path, basename(args.path));
      else {
        let offset = 0;
        for (;;) {
          const { value } = await call("files.list", { path: root, depth: 16, offset });
          for (const row of value.entries) {
            const name = row.path.slice(root.length + 1);
            if (!args.only || args.only.includes(name)) add(row.path, name);
          }
          if (!value.truncated) break;
          offset += value.entries.length;
        }
      }
      archive = tarOf(how.inject ?? entries);
      how.during?.(box);
      return ok({ id: "pull" });
    }
    if (method === "tar.pull.read") {
      const data = archive.subarray(0, 32768).toString("base64");
      archive = archive.subarray(32768);
      return ok({ data, eof: !archive.length });
    }
    if (method === "tar.pull.end") return ok({});
    if (method === "files.list" && !args.offset) how.listed?.(options?.signal);
    const answer = await call(method, args, options);
    if (method === "files.list" && how.missed && answer.ok) answer.value.missed = how.missed;
    if (method === "files.list" && answer.ok && !how.legacy) {
      for (const row of answer.value.entries) row.ctimeMs = lstatSync(box.plant.at(row.path)).ctimeMs + how.tick;
    }
    if (method === "files.list" && how.extra) how.extra(answer.value.entries);
    return answer;
  };
  return box;
}

// Only the daemon is a fixture. The claim and the pack use the real client on the other end.
function daemonClient(t, machine) {
  const [stream, daemon] = duplexPair();
  const client = new DaemonClient({ readable: stream, writable: stream });
  t.after(() => { client.close(); daemon.destroy(); });
  createInterface({ input: daemon }).on("line", async line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const answer = await machine.client.call(method, params);
    const reply = answer.ok ? { result: answer.value } : { error: { message: answer.error.message, data: { kind: answer.error.code } } };
    daemon.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
  });
  return client;
}

async function world(t, harness = "pi", switched = true, target) {
  const { server: store, clock } = target ?? await stores({ t });
  const disk = new FakeArchilDisk(), sealKey = randomBytes(32);
  disk.id = "dsk-0123456789abcdef";
  const env = { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" };
  const how = { launches: 0, pulls: 0, tick: 0, log: [] }, order = [], redact = heldRedactorOf([], []);
  await store.runners.put({ runner: "runner", incarnation: "one", refused: null, version: SERVER_FILES_FLOOR });
  await putSealedKey(store, sealKey, "DAYTONA_API_KEY", "test-computer");
  await store.settings.put(agentDiskKey(agentId), { diskId: disk.id });
  if (switched) await store.settings.put(serverFilesKey(disk.id), { switched, owned: true });
  const create = (runId, network = {}) => store.runs.create({ id: runId, agentId, revisionId: "rev-1" },
    { body: { place, harness, title: "", input: {}, packed_folder: true, command_seconds: 90, one_file_system: "agent", ...network } });
  await create(id);
  const packs = () => [...disk.files.keys()].filter(k => k.endsWith(".tar"));
  const view = (runId = id) => serverRunWorkspace(store, runId, { data: "", makeDisk: () => disk, env, sealKey });
  async function start(runId = id) {
    const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
    assert.ok(claim);
    const machine = box(t, claim.epoch, how);
    const workspace = archilWorkspace(disk, runKey(agentId, runId), { serverFiles: switched,
      ...(how.shared ? { copies: { key: paths.agentKey(agentId), runId, places: copiedPlaces(agentId, runId) } } : {}) });
    const got = await claimComputer({ runId, epoch: claim.epoch, claim, agentId, revisionId: how.denied ? "rev-1" : undefined, computer: how.noComputer ? { kind: "none" } : { kind: "sandbox", provider: place.box } }, store, {
      mode: 2, kinds: KINDS, sealKey, providers: {}, turnedOff: how.turnedOff, workspace, check: { readBackOf, epoch: claim.epoch },
      ...archilMount({ disk, serverFiles: switched }), ...(switched && !how.noPackDisk ? { packDisk: disk } : {}), redact, log: line => how.log.push(line), onComputerNote: words => order.push(words),
      close: { closing: () => !!how.closing },
      launch: async (_, spec) => {
        how.launches++;
        assert.deepEqual(spec.mount, { kind: "sync" });
        return { id: "box", client: how.daemon ? daemonClient(t, machine) : machine.client, groups, readBack: machine.readBack,
          hello: { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups },
          release: async () => void order.push("deleted") };
      },
    });
    const client = got.computer?.computer.client;
    const rest = async (ending = false, deadlineMs) => {
      const hooks = [];
      registerComputerRelease({ beforeRelease: hook => hooks.push(hook), beforeJobEnd() {}, releaseCut() {}, settle() {} },
        got, { runId, log: () => {}, redact, deadlineMs });
      for (const hook of hooks) await hook({ commit: f => f({ appendEntry: async (_, row) => order.push(row) }) }, { ending, extend() {} });
      await got.release();
      await store.release(claim);
    };
    return { ...machine, client, got, workspace, claim, rest, put: (name, data) => machine.plant.file(root + "/" + name, data) };
  }
  return { start, store, env, sealKey, clock, disk, order, packs, how, view, create, redact };
}

async function withPack(t, name, body) {
  const w = await world(t), a = await w.start();
  a.put(name, body);
  await a.rest();
  return w;
}
for (const harness of ["claude-agent", "codex", "pi"]) test(harness + " claims pack only at rest and restore files, modes and links on another computer", async t => {
  const w = await world(t, harness);
  const a = await w.start();
  a.put("notes/a", "one");
  chmodSync(a.plant.at(root + "/notes/a"), 0o751);
  a.plant.link(root + "/link", "notes/a");
  await a.client.call("exec.run", { argv: ["true"] });
  assert.deepEqual([...w.disk.files.keys()], []);
  await a.rest();
  assert.equal(w.packs().length, 1);
  assert.match(w.packs()[0], /^server\//);
  const b = await w.start();
  assert.equal(text(readFileSync(b.plant.at(root + "/notes/a"))), "one");
  assert.equal(lstatSync(b.plant.at(root + "/notes/a")).mode & 0o777, 0o751);
  assert.equal(readlinkSync(b.plant.at(root + "/link")), "notes/a");
  await b.rest(true);
  assert.equal(w.how.pulls, 1);
});
test("three rests replace a generation, including a same-size edit with its old mtime", async t => {
  const w = await world(t);
  for (const body of ["one", "two", "end"]) {
    const a = await w.start();
    a.put("out", body);
    utimesSync(a.plant.at(root + "/out"), 1, 1);
    w.how.tick++;
    await a.rest();
    assert.equal(w.packs().length, 1);
    assert.equal(text(untar(w.disk.files.get(w.packs()[0]))[0].body), body);
  }
});
test("a failed pack retries once, two failures are reported before release and leave the old bytes", async t => {
  const w = await world(t);
  let failures = 1, writes = 0;
  const put = w.disk.putObject.bind(w.disk);
  w.disk.putObject = async (key, data) => {
    if (key.endsWith(".tar")) {
      writes++;
      if (failures-- > 0) throw Error("disk unavailable");
    }
    return put(key, data);
  };
  const a = await w.start();
  a.put("out", "first");
  await a.rest();
  assert.equal(writes, 2);
  failures = 2;
  const b = await w.start();
  b.put("out", "second");
  await b.rest(true);
  assert.equal(writes, 4);
  assert.equal(w.order.at(-2).kind, "agentrun.folder_sync_failed");
  assert.equal(w.order.at(-1), "deleted");
  assert.equal(text(await (await w.view()).read("out")), "first");
});
test("corrupt bytes stop the next start", async t => {
  const w = await withPack(t, "out", "first");
  assert.equal(w.packs().length, 1);
  w.disk.files.get(w.packs()[0])[512] ^= 1;
  await assert.rejects(w.start(), /packed folder/i);
});

async function small(t, n = 10) {
  const { packLimit } = await import("../dist/workspace/packed-folder.js");
  assert.equal(packLimit.bytes, 200 * 1024 * 1024);
  const was = packLimit.bytes;
  t.after(() => { packLimit.bytes = was; });
  packLimit.bytes = n;
}

const files = w => untar(w.disk.files.get(w.packs()[0])).filter(e => e.type === "file").map(e => e.name);
const command = a => a.client.call("exec.run", { argv: ["true"] });

test("at the limit, then one byte over, with a command warning and a counted omission", async t => {
  await small(t);
  const w = await world(t), a = await w.start();
  a.put("notes/data", "0123456789");
  assert.equal((await command(a)).value.note, undefined);
  await a.rest();
  assert.deepEqual(files(w), ["notes/data"]);
  const b = await w.start();
  b.put("extra", "1");
  assert.match((await command(b)).value.note, /exceeds .*notes/);
  assert.match(w.order.at(-1), /notes/);
  assert.equal((await command(b)).value.note, undefined);
  await b.rest();
  assert.equal(w.order.at(-2).data.left_out, 1);
  assert.match(w.order.at(-2).data.words, /extra/);
  assert.deepEqual(files(w), ["notes/data"]);
});
test("old files come before new units, then the smallest new ones fit", async t => {
  await small(t);
  const w = await withPack(t, "report", "1234567");
  const b = await w.start();
  b.put("big/a", "1234");
  b.put("big/b", "1234");
  b.put("tiny", "abc");
  await b.rest();
  assert.deepEqual(files(w), ["report", "tiny"]);
  assert.match(w.order.at(-2).data.words, /big/);
  assert.equal(w.order.at(-2).data.left_out, 3);
});
for (const grown of [false, true]) test((grown ? "grown" : "new") + " .git is omitted as a whole", async t => {
  await small(t);
  const w = await world(t), a = await w.start();
  a.put("repo/a", "a");
  a.put("repo/.git/HEAD", "head");
  if (grown) {
    await a.rest();
    assert.ok(files(w).includes("repo/.git/HEAD"));
  }
  const b = grown ? await w.start() : a;
  b.put("repo/.git/objects/pack/big", "12345678901");
  await b.rest();
  assert.deepEqual(files(w), ["repo/a"]);
  assert.match(w.order.at(-2).data.words, /repo\/.git/);
  assert.equal(w.order.at(-2).data.left_out, 5);
  const c = await w.start();
  assert.throws(() => lstatSync(c.plant.at(root + "/repo/.git")), /ENOENT/);
});

async function sameComputer(w, a) {
  const { packedFolder } = await import("../dist/workspace/packed-folder.js");
  const folder = packedFolder({ disk: w.disk, store: w.store, agent: agentId, claim: a.claim,
    redact: w.redact, moved() {}, watching() {}, holds: async () => true });
  await folder.hold(a.client, {}, true);
  return folder;
}

test("an immediate same-size edit after unpack survives every rest", async t => {
  const w = await withPack(t, "one", "0");
  w.how.extra = ([row]) => { row.ctimeMs = Math.floor(row.ctimeMs / 10) * 10; };
  for (let i = 1; i <= 200; i++) {
    const a = await w.start(), body = String(i % 2);
    a.put("one", body);
    await a.rest();
    assert.equal(text(await (await w.view()).read("one")), body);
  }
});
test("a same-size edit scheduled just after listing reaches the pull", async t => {
  const w = await world(t), a = await w.start();
  a.put("one", "old");
  w.how.extra = () => setTimeout(() => a.put("one", "new"), 1);
  await a.rest();
  assert.equal(text(await (await w.view()).read("one")), "new");
});
test("the pre-pull listing counts a racing write at the next save, and missing change times force a save", async t => {
  const w = await world(t), a = await w.start();
  a.put("race", "old");
  w.how.during = machine => {
    machine.plant.file(root + "/race", "new");
    w.how.tick++;
    delete w.how.during;
  };
  const folder = await sameComputer(w, a);
  assert.ok((await folder.save()).ok);
  assert.equal(text(await (await w.view()).read("race")), "old");
  // The second save of the same computer is the one after the commands have stopped.
  assert.ok((await folder.save()).ok);
  assert.equal(text(await (await w.view()).read("race")), "new");
  assert.ok((await folder.save()).ok);
  assert.equal(w.how.pulls, 2);
  w.how.legacy = true;
  assert.ok((await folder.save()).ok);
  assert.equal(w.how.pulls, 3);
});
test("a newly held value forces a new pack even after a fresh unpack", async t => {
  const w = await world(t), a = await w.start();
  const secret = "example-value-kept-private";
  a.put("note.txt", "before " + secret + " after");
  await a.rest();
  const b = await w.start();
  w.redact.hold([secret]);
  await b.rest();
  assert.equal(w.how.pulls, 2);
  assert.equal(Buffer.from(w.disk.files.get(w.packs()[0])).includes(secret), false);
  assert.equal(text(await (await w.view()).read("note.txt")), "before [redacted] after");
});
test("loss between read-back and publication fences the old writer and the next save sweeps its orphan", async t => {
  const w = await withPack(t, "file", "first");
  const first = w.packs()[0], b = await w.start();
  b.put("file", "later");
  const replace = w.store.settings.replaceIf.bind(w.store.settings);
  let lost = false;
  w.store.settings.replaceIf = async (key, was, next, ...rest) => {
    if (!lost && next?.pack && next.pack.name !== was.pack?.name) {
      lost = true;
      const expired = await w.store.renew(b.claim, { leaseMs: 0 });
      await until(async () => await w.store.sealedKeys.clock() > expired.until, "the old claim has expired");
    }
    return replace(key, was, next, ...rest);
  };
  assert.equal((await b.got.finalSync.sync()).ok, false);
  assert.ok(lost);
  assert.equal(text(await (await w.view()).read("file")), "first");
  assert.ok(w.packs().includes(first));
  assert.equal(w.packs().length, 2);
  const c = await w.start();
  assert.equal(text(readFileSync(c.plant.at(root + "/file"))), "first");
  assert.ok(c.got.packed.missing);
  assert.match(w.order.at(-1), /may be missing/);
  await c.rest();
  assert.deepEqual(w.packs(), [first]);
});
test("a hanging pull ends at the final sync timeout and cannot publish late", async t => {
  const w = await world(t), a = await w.start();
  const gate = Promise.withResolvers();
  w.how.hang = gate.promise;
  a.put("file", "new");
  await a.rest(true, 60);
  gate.resolve();
  assert.equal(w.order.at(-1), "deleted");
  assert.equal(w.order.at(-2).data.timed_out, true);
  assert.equal(w.order.at(-2).data.deadline_ms, 60);
  assert.ok(w.how.log.some(line => /step=computer.sync /.test(line) && Number(/ ms=(\d+)/.exec(line)?.[1]) >= 55));
  assert.deepEqual(w.packs(), []);
});
test("a shutdown handing off the computer skips packing", async t => {
  const w = await world(t), a = await w.start();
  a.put("out", "one");
  w.how.closing = true;
  await a.rest();
  assert.equal(w.how.pulls, 0);
});
test("a disk without a private server directory takes the ordinary path", async t => {
  const w = await world(t, "pi", false), a = await w.start();
  a.put("out", "one");
  await command(a);
  assert.equal(text(w.disk.files.get(runKey(agentId, id) + "/out")), "one");
  await a.rest();
  assert.deepEqual(w.packs(), []);
});
test("two runs share neither their agent's files nor their own", async t => {
  const w = await world(t);
  w.how.shared = true;
  const shared = paths.agentKey(agentId) + "/shared";
  w.disk.files.set(shared, Buffer.from("reserved"));
  const a = await w.start();
  assert.throws(() => readFileSync(a.plant.at(root + "/shared")), /ENOENT/);
  a.put("a", "first");
  await a.rest();
  await w.create("run-b");
  const b = await w.start("run-b");
  for (const name of ["shared", "a"]) assert.throws(() => readFileSync(b.plant.at(root + "/" + name)), /ENOENT/);
  b.put("b", "second");
  await b.rest();
  assert.equal(text(w.disk.files.get(shared)), "reserved");
  assert.equal(w.packs().length, 2);
  assert.deepEqual([...w.disk.files.keys()].filter(k => k.startsWith("agents/")), [shared]);
  assert.equal(await (await w.view()).stat("b"), undefined);
  assert.equal(await (await w.view("run-b")).stat("a"), undefined);
});
test("a link is never followed, and a tar escaping the root cannot replace the pack", async t => {
  const w = await world(t), a = await w.start();
  a.plant.link(root + "/link", "../../outside");
  await a.rest();
  const view = await w.view();
  assert.deepEqual(await view.list(""), []);
  await assert.rejects(view.read("link"));
  await assert.rejects(view.read("../outside"));
  const b = await w.start();
  b.put("change", "text");
  w.how.inject = [{ name: "../outside", mode: 0o644, type: "file", body: Buffer.from("x") }];
  await b.rest();
  assert.equal(w.order.at(-2).kind, "agentrun.folder_sync_failed");
  assert.equal(w.packs().length, 1);
  assert.deepEqual(files(w), []);
});
function routes(w, path, secret = "example-for-public-cut") {
  const deps = { withheld: async () => false, cutValues: async () => ({ values: [secret] }), runWorkspace: () => w.view() };
  const list = () => listRunFiles(w.store, id, deps, "run");
  async function get(query, range) {
    const parts = [], headers = {};
    const res = { setHeader: (k, v) => { headers[k] = v; }, writeHead: (status, h) => Object.assign(headers, { status }, h),
      write: part => parts.push(part), end: part => part && parts.push(part) };
    await readRunFile(w.store, id, path, { method: "GET", headers: { range } }, res, new URL("https://example.test/" + query), deps);
    return { headers, body: text(Buffer.concat(parts)) };
  }
  return { list, get, deps };
}

test("three held files larger than the sync window leave the good file available", async t => {
  const w = await world(t), a = await w.start();
  const secret = "secret-held-in-a-large-file";
  w.redact.hold([secret]);
  const body = Buffer.alloc(SYNC_WINDOW_BYTES + 1);
  body.write(secret);
  for (const name of ["first", "second", "third"]) a.put(name, body);
  a.put("good", "ok");
  await a.rest();
  assert.equal(w.order.at(-2).data.left_out, 3);
  for (const name of ["first", "second", "third"]) assert.ok(w.order.at(-2).data.words.includes(name));
  assert.deepEqual(files(w), ["good"]);
  assert.equal(text(await (await w.view()).read("good")), "ok");
});
test("a starting file is listed and downloadable during the first turn and after two failed writes", async t => {
  const w = await world(t), { list, get } = routes(w, "seed.txt");
  const folder = archilWorkspace(w.disk, runKey(agentId, id), { serverFiles: true });
  await folder.ensureRoot();
  await folder.write("seed.txt", Buffer.from("seed"));
  const a = await w.start();
  assert.equal(text(readFileSync(a.plant.at(root + "/seed.txt"))), "seed");
  const check = async () => {
    const view = await list();
    assert.deepEqual(view.files.map(e => e.path), ["seed.txt"]);
    const download = await get("?download=1");
    assert.equal(download.body, "seed");
    return { view, download };
  };
  const { view, download } = await check();
  assert.equal(view.complete, false);
  assert.match(view.note, /last folder pack/);
  assert.match(download.headers["AgentRun-Files"], /last folder pack/);
  let attempts = 0;
  const put = w.disk.putObject.bind(w.disk);
  w.disk.putObject = async (key, data) => {
    if (key.endsWith(".tar")) { attempts++; throw Error("away"); }
    return put(key, data);
  };
  await a.rest();
  assert.equal(attempts, 2);
  assert.equal(w.packs().length, 0);
  await check();
});
for (const change of ["noPackDisk", "noComputer", "turnedOff", "denied"]) test("a packed run stops before the first step with " + change, async t => {
  const w = await withPack(t, "file", "kept");
  assert.equal(w.packs().length, 1);
  w.how[change] = true;
  if (w.how.denied) w.store.agents.revision = async () => ({ kind: "agentic", body: { tools: ["bash"], toolSettings: { bash: { permission: "deny" } } } });
  await assert.rejects(w.start(), w.how.denied || w.how.turnedOff
    ? /This run's computer is turned off\. Its files are kept, but the run can't go on without it\./
    : /The run's packed folder could not be read or verified. The run cannot continue./);
  assert.equal(w.how.launches, 1);
});

for (const offline of [true, false]) test(offline
  ? "a packed run with no network restores files on its offline computer despite tool denials"
  : "a packed run without egress refuses to drop its computer and keeps its pack after tool denials", async t => {
  for (const earlier of [true, false]) {
    const w = await world(t), { store, disk, sealKey, redact } = w;
    const runId = "packed";
    await w.create(runId, { box_allow: ["allowed.example"], ...(offline ? { egress: "none" } : {}) });
    const networks = [];
    const start = async (resume) => {
      const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
      const machine = box(t, claim.epoch, w.how);
      const { provider } = vendor(machine.plant.at(root), {}, true);
      const create = provider.create.bind(provider), connect = provider.connect.bind(provider);
      provider.create = spec => { networks.push(spec.network); return create(spec); };
      provider.connect = async ref => {
        const answer = await connect(ref);
        if (answer.ok) answer.value.client = machine.client;
        return answer;
      };
      const got = await claimComputer({ runId, epoch: claim.epoch, claim, agentId, revisionId: "rev-1",
        computer: { kind: "sandbox", provider: place.box } }, store, {
        mode: 2, kinds: KINDS, sealKey, providers: { daytona: () => provider }, redact, packDisk: disk, log: line => w.how.log.push(line),
        spec: computerSpecOf({}), ownPrograms: () => false, ...(resume && earlier ? { turnedOff: "sandbox" } : {}),
        workspace: archilWorkspace(disk, runKey(agentId, runId), { serverFiles: true }), check: { readBackOf, epoch: claim.epoch },
      });
      return { got, machine, claim };
    };
    const first = await start(false);
    first.machine.plant.file(root + "/saved", "before");
    assert.equal((await first.got.finalSync.sync({ last: true })).ok, true);
    await first.got.release();
    await store.release(first.claim);
    assert.equal(w.packs().length, 1);
    const pack = w.packs()[0], bytes = Buffer.from(disk.files.get(pack));
    if (!earlier) store.agents.revision = async () => ({ kind: "agentic", body: { tools: ["bash"], toolSettings: { bash: { permission: "deny" } } } });
    if (offline) {
      const next = await start(true);
      assert.deepEqual(networks, ["none", "none"]);
      assert.equal(readFileSync(next.machine.plant.at(root + "/saved"), "utf8"), "before");
      await next.got.release();
      await store.release(next.claim);
    } else {
      await assert.rejects(start(true), /This run's computer is turned off\. Its files are kept, but the run can't go on without it\./);
      assert.equal(networks.length, 1);
      assert.deepEqual(w.packs(), [pack]);
      assert.deepEqual(Buffer.from(disk.files.get(pack)), bytes);
      assert.equal(text(await (await w.view(runId)).read("saved")), "before");
    }
  }
});

test("the served file list schema accepts the last pack during a running turn", async t => {
  await serverStoreOnTarget();
  const { document } = await servedOpenapi(t);
  const schema = document.paths["/runs/{run_id}/files"].get.responses[200].content["application/json"].schema;
  const w = await withPack(t, "report", "saved"), a = await w.start();
  a.put("later", "in progress");
  const { list } = routes(w, "report");
  const during = await list();
  assert.deepEqual(during.files.map(file => file.path), ["report"]);
  assert.equal(during.complete, false);
  assert.match(during.note, /last folder pack/);
  assert.deepEqual(schemaProblems(document, schema, during), []);
  assert.ok((await a.got.finalSync.sync()).ok);
  await w.store.runs.update(a.claim, { state: "parked" });
  await a.got.release();
  await w.store.release(a.claim);
  const after = await list();
  assert.equal(after.note, undefined);
  assert.equal(after.complete, true);
  assert.deepEqual(after.files.map(file => file.path), ["later", "report"]);
  assert.deepEqual(schemaProblems(document, schema, after), []);
});

test("one indexed range, a download, and public cuts use the ordinary file route", async t => {
  const w = await world(t), a = await w.start();
  const secret = "example-for-public-cut", path = "data/" + "a".repeat(120) + ".txt";
  a.put("data/a", "prefix");
  a.put(path, "one " + secret);
  await a.rest();
  const { deps, list, get } = routes(w, path, secret);
  assert.deepEqual((await list()).files.map(e => e.path), ["data/a", path]);
  w.disk.calls.length = 0;
  assert.equal((await get("", "bytes=1-2")).body, "ne");
  assert.equal(w.disk.calls.filter(c => c.op === "getRange" && c.key.endsWith(".tar")).length, 1);
  const raw = await get("?download=1");
  assert.equal(raw.body, "one " + secret);
  assert.match(raw.headers["content-disposition"], /attachment/);
  assert.equal((await get("?cut=run")).body, "one [redacted]");
  const b = await w.start();
  b.put(path, "different");
  const during = await list();
  assert.equal(during.complete, false);
  assert.match(during.note, /last folder pack/);
  assert.equal((await get("")).body, raw.body);
  deps.withheld = async () => true;
  await assert.rejects(list(), { code: "forbidden" });
  await assert.rejects(get(""), { code: "forbidden" });
});
test("a multipart pack is read back and restored", async t => {
  const w = await world(t), a = await w.start();
  const body = Buffer.alloc(17 * 1024 * 1024, 51);
  a.put("large", body);
  await a.rest();
  assert.equal(w.packs().length, 1);
  assert.ok(w.disk.calls.filter(c => c.op === "uploadPart" && c.key === w.packs()[0]).length >= 3);
  assert.equal(w.disk.uploads.size, 0);
  const b = await w.start();
  assert.ok(readFileSync(b.plant.at(root + "/large")).equals(body));
});
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const QUESTION = "Which region should I pick?";
const ANSWER = "us-west-2";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const fake = (name) => `not-a-secret-${name}`;
const HARNESSES = {
  pi: { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
  "claude-agent": { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, env: (url) => ({ ANTHROPIC_API_KEY: fake("anthropic"), ANTHROPIC_BASE_URL: url }) },
  codex: { model: { provider: "openai", modelId: "gpt-6.1-sol" }, env: (url) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: fake("gateway"), AGENT_MODEL_PRICE: "1,2,0.5" }) },
};
const driveAsk = ({ body }) => {
  const toolNames = (body?.tools ?? []).map((tool) => tool?.name);
  const hasResult = (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
  if (toolNames.includes("ask_person") && !hasResult) return { name: "ask_person", input: { question: QUESTION } };
  return undefined;
};

for (const harness of Object.keys(HARNESSES)) test(harness + " resumes its session after a question with an oversized folder", async t => {
  await small(t);
  const { server, runners: [store] } = await stores({ t });
  const data = mkdtempSync(join(tmpdir(), "packed-adapter-"));
  const gw = await startFauxGateway({ call: driveAsk, text: "done" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await gw.close();
    rmSync(data, { recursive: true, force: true });
  });
  const { model, env } = HARNESSES[harness];
  const disk = new FakeArchilDisk(), sealKey = randomBytes(32), region = "aws-us-east-1";
  disk.id = "dsk-0123456789abcdef";
  const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
  const agentId = "asker", revisionId = "ask", machines = [], log = [];
  const body = { instructions: "Ask the person: " + QUESTION, tools: ["ask_person"], harness, computer: { kind: "sandbox", provider: place.box } };
  await server.agents.create({ id: agentId, name: agentId }, { id: revisionId, kind: "agentic", body });
  await server.runners.put({ runner: "runner", incarnation: "one", refused: null, version: SERVER_FILES_FLOOR });
  await putSealedKey(server, sealKey, "DAYTONA_API_KEY", "test-computer");
  await server.settings.put(agentDiskKey(agentId), { diskId: disk.id });
  await server.settings.put(serverFilesKey(disk.id), { switched: true, owned: true });
  const launch = { input: { content: "Pick a region." }, title: "t", place, model, harness, packed_folder: true };
  await server.runs.create({ id, agentId, revisionId }, { body: launch });
  const route = { model: model.modelId, provider: { api: "anthropic-messages", origin: gw.url, credential: () => fake("pi") },
    cost: { input: 2, output: 10 }, outputCeiling: 8192, price: () => 0 };
  const deps = { data, journal: claim => store.journal(claim), store, sealKey, routeOf: async () => route,
    env: { ...env?.(gw.url), AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: "fake-test-key",
      AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" },
    mountControl: { fetch: control.fetch }, makeArchilDisk: () => disk,
    async computerForClaim(info, target, options) {
      const machine = box(t, info.epoch, { launches: 0, pulls: 0, tick: 0 });
      const got = await claimComputer(info, target, { ...options, kinds: KINDS, providers: {}, check: { readBackOf },
        launch: async () => ({ id: "box", client: machine.client, groups, readBack: machine.readBack,
          hello: { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups }, release: async () => {} }) });
      if (!machines.length) {
        machine.plant.file(root + "/answer", "here");
        machine.plant.file(root + "/extra", "too large to keep");
      }
      machines.push(machine);
      return got;
    } };
  const build = harness === "pi" ? adapterRunSpecFromLaunch : cliRunSpecFromLaunch;
  runner = startRunner({ store, name: "runner", presence: { incarnation: "one" }, ...TIMING, log: line => log.push(line),
    createLoop: createAdapterLoop((claim, run) => build(launch, run, deps, claim)) });
  const settled = async epoch => until(async () => {
    const row = await server.runs.get(id);
    return row.epoch >= epoch && row.runner === null && ["parked", "ended", "failed", "stopped"].includes(row.state) && row;
  }, "adapter rest", 20000, async () => [await server.runs.get(id), log.slice(-3)]);
  const first = await settled(1);
  assert.equal(first.state, "parked", JSON.stringify([first.summary, log.slice(-5)]));
  assert.deepEqual(files({ disk, packs: () => [...disk.files.keys()].filter(k => k.endsWith(".tar")) }), ["answer"]);
  await sendCommand(server, id, { kind: "steer", body: { text: ANSWER } });
  const second = await settled(first.epoch + 1);
  assert.equal(second.state, "ended", JSON.stringify([second.summary, log.slice(-5)]));
  assert.equal(machines.length, 2);
  assert.equal(text(readFileSync(machines[1].plant.at(root + "/answer"))), "here");
  const rows = await runTimeline(server, id, ctx);
  assert.equal(rows.filter(row => row.kind === "tool_use" && row.tool_name === "ask_person").length, 1);
  const result = rows.findIndex(row => row.kind === "tool_result" && row.tool_name === "ask_person");
  const answered = rows.findIndex(row => row.kind === "user_message" && String(row.text ?? row.summary).includes(ANSWER));
  assert.ok(answered > result && result >= 0 && rows.slice(answered + 1).some(row => row.kind === "final_answer"));
});
const ended = { state: "ended", outcome: "completed" };
for (const agent of [false, true, "external"]) for (const writing of [false, true]) {
  const external = agent === "external";
  test("deleting a " + (external ? "host agent" : agent ? "whole agent" : "run") + (writing ? " during publication" : " at rest") + " removes every pack", async t => {
    const w = await withPack(t, "file", "one");
    assert.equal(w.packs().length, 1);
    const { disk, store } = w, b = await w.start();
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    t.after(() => gate.resolve());
    const put = disk.putObject.bind(disk);
    disk.putObject = async (key, bytes) => {
      if (key.endsWith(".tar") && writing) { entered.resolve(); await gate.promise; }
      await put(key, bytes);
    };
    b.put("file", "second");
    const saving = b.got.finalSync.sync({ last: true });
    if (writing) await entered.promise;
    else assert.ok((await saving).ok);
    await store.runs.update(b.claim, ended);
    await store.release(b.claim);
    const noop = async () => {};
    const remove = async () => {
      const path = paths.packsKey(agentId, id).split("/");
      path.pop();
      const name = path.pop();
      await archilWorkspace(disk, path.join("/")).remove(name, { recursive: true, force: true });
    };
    const host = { store, madeFrom: async () => [], forgetCopies: noop, forgetLeftMark: noop, forgetAgent: noop,
      forgetSignIns: noop, removeOwnComputer: noop, deleteLearning: noop, removeDisk: remove, forgetRun: agent ? noop : remove,
      kept: async () => ({ meters: null, spend: { usd: null }, learning: null }), turnOver: async () => false, waitMs: 0, pollMs: 20 };
    const purging = external
      ? deleteExternalAgent({ ...host, refuse: id => store.agents.archive(id, true) }, agentId)
      : agent ? purgeAgent(host, agentId) : purgeRun(host, id);
    if (writing) {
      await until(() => store.settings.get(folderGoingKey(id)), "delete has closed the folder");
      assert.equal((await store.runs.get(id)).purgedAt, null);
      assert.equal(w.packs().length, 1);
      gate.resolve();
    }
    await Promise.all([purging, saving]);
    if (external) assert.equal(await store.runs.get(id), undefined);
    else assert.notEqual((await store.runs.get(id)).purgedAt, null);
    assert.deepEqual(w.packs(), []);
    assert.equal(indexes(w).length, 0);
    assert.equal(await store.settings.get(settings.PACK_PREFIX + id), undefined);
  });
}
for (const why of ["person", "host", "wake", "limit", "balance"]) test("resume after " + why + " uses the last turn's pack", async t => {
  const w = await withPack(t, "file", "first");
  const b = await w.start(), { store } = w;
  b.put("file", "later");
  const data = { turn_id: "one", pause_id: "pause" };
  if (why === "balance") await store.command(id, { kind: "balance_pause", body: data });
  if (why === "host" || why === "person") await store.command(id, { kind: "stop", body: why === "host" ? { by_host: true } : {} });
  assert.ok((await b.got.finalSync.sync()).ok);
  assert.equal(w.how.pulls, 2);
  const parked = why === "limit" || why === "balance";
  await store.runs.update(b.claim, parked ? { state: "parked" } : why === "wake" ? ended : { state: "stopped", outcome: "stopped" }, { take: (await store.commands(id, 0)).map(row => row.id) });
  await b.got.release();
  await store.release(b.claim);
  if (parked) await store.command(id, why === "limit" ? { kind: "raise", body: { capUsd: 5 } } : { kind: "balance_resume", body: data });
  else await store.runs.reopen(id, { kind: "steer", body: { text: "continue", ...(why === "wake" ? { origin: { kind: "trigger", trigger_id: "alarm" } } : {}) } });
  const c = await w.start();
  assert.equal(c.got.packed.missing, false);
  assert.equal(text(readFileSync(c.plant.at(root + "/file"))), "later");
});
async function releasePack(w, a, room) {
  const hooks = [], lines = [], order = [];
  const after = registerComputerRelease({ beforeRelease: hook => hooks.push(hook), beforeJobEnd() {}, releaseCut() {}, settle() {} },
    a.got, { runId: id, log: line => lines.push(line), redact: w.redact }, async () => { order.push("background"); });
  const harness = { commit: f => f({ appendEntry: async (_, row) => w.order.push(row) }) };
  for (const hook of hooks) await hook(harness, { extend() {}, ...room });
  if (room.ending) await after?.(harness);
  return { lines, order };
}

test("cutting a packed sync leaves the same computer able to save a cancellation pack", async t => {
  const { packedFolder } = await import("../dist/workspace/packed-folder.js");
  const w = await world(t);
  const claim = await w.store.claim(id, "runner", { leaseMs: 60000 });
  const machine = box(t, claim.epoch, w.how);
  const workspace = archilWorkspace(w.disk, runKey(agentId, id), { serverFiles: true });
  const packed = packedFolder({ disk: w.disk, store: w.store, agent: agentId, claim,
    redact: w.redact, moved() {}, watching() {}, holds: async () => true });
  const resolved = await resolveComputer({ kind: "sandbox", provider: place.box }, 2, KINDS, {
    keysOf: async () => ({ DAYTONA_API_KEY: "fake-test-key" }),
    launch: async () => ({ id: "box", client: machine.client, groups, readBack: machine.readBack,
      hello: { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups },
      release: async () => {} }),
  });
  const run = await resolved.start({ workspace, check: { readBackOf, epoch: claim.epoch }, packed, store: workspace.syncStore(), held: {} });
  t.after(async () => { await run.release(); await w.store.release(claim); });
  machine.plant.file(root + "/report", "first");
  const cut = new AbortController();
  let listingSignal;
  w.how.listed = signal => { listingSignal = signal; cut.abort(); };
  const synced = await run.sync(cut.signal);
  assert.ok(cut.signal.aborted);
  assert.equal(synced.ok, false, "a cut during listing must stop the save");
  assert.ok(listingSignal.aborted);
  assert.equal(w.how.pulls, 0);
  assert.deepEqual(w.packs(), []);

  delete w.how.listed;
  machine.plant.file(root + "/report", "last");
  machine.plant.file(root + "/.agentrun/tmp/job", "scratch");
  await cancel(w.store, { id, terminal: false });
  assert.ok((await run.final({ last: true, cancelled: true })).ok);
  assert.equal(w.how.pulls, 1);
  assert.deepEqual(files(w), ["report"]);
  assert.equal(text(await (await w.view()).read("report")), "last");
});

test("a single cancellation pack matches the folder after shell scratch cleanup", async t => {
  const w = await world(t), a = await w.start();
  assert.ok(a.got.keepCommands);
  const tools = await runTools(a.workspace, a.got.computer, { mode: 2, context: ctx, commandSeconds: 90 });
  assert.ok((await command(a)).ok);
  const scratch = [".agentrun/tmp/job", ".agentrun/output/shell.log"];
  const keep = ["report", ".agentrun/tmp-data/file", ".agentrun/outputs/log", "sub/.agentrun/tmp/file", "sub/.agentrun/output/log"];
  for (const name of [...scratch, ...keep]) a.put(name, name);
  await cancel(w.store, { id, terminal: false });
  const pulls = w.how.pulls;
  const { lines } = await releasePack(w, a, { ending: true, cancelled: true });
  await tools.end({ sweep: () => true });
  assert.deepEqual(lines, []);
  assert.equal(w.how.pulls - pulls, 1);
  for (const name of scratch) assert.equal(existsSync(a.plant.at(root + "/" + name)), false);
  for (const name of keep) assert.equal(readFileSync(a.plant.at(root + "/" + name), "utf8"), name);
  assert.deepEqual(files(w).sort(), keep.sort());
  const names = untar(w.disk.files.get(w.packs()[0])).map(entry => entry.name);
  assert.ok(!names.includes(".agentrun/tmp") && !names.includes(".agentrun/output"));
  await a.got.release();
  await w.store.release(a.claim);
});

test("an unnamed miss at cancellation carries the saved report without reviving shell scratch", async t => {
  const w = await world(t), first = await w.start();
  first.put(".agentrun/tmp/session", "scratch");
  first.put("report", "saved bytes");
  await first.rest();
  assert.deepEqual(files(w).sort(), [".agentrun/tmp/session", "report"]);

  const a = await w.start();
  rmSync(a.plant.at(root + "/report"));
  rmSync(a.plant.at(root + "/.agentrun/tmp"), { recursive: true });
  a.put("latest", "new");
  w.how.missed = { entries: [], more: 1 };
  await cancel(w.store, { id, terminal: false });
  await releasePack(w, a, { ending: true, cancelled: true });

  assert.deepEqual(files(w).sort(), ["latest", "report"]);
  assert.equal(text(await (await w.view()).read("report")), "saved bytes");
  assert.equal(w.order.at(-1).data.left_out, 1);
  await a.got.release();
  await w.store.release(a.claim);
});

test("a rest keeps shell scratch and a cancellation replaces that pack even without a user edit", async t => {
  const w = await world(t), first = await w.start();
  first.put(".agentrun/tmp/session", "temporary");
  first.put("result", "saved");
  await first.rest();
  assert.deepEqual(files(w).sort(), [".agentrun/tmp/session", "result"]);
  const a = await w.start();
  await cancel(w.store, { id, terminal: false });
  const { lines } = await releasePack(w, a, { ending: true, cancelled: true });
  assert.deepEqual(lines, []);
  assert.deepEqual(files(w), ["result"]);
  await a.got.release();
  await w.store.release(a.claim);
});

for (const cancelled of [true, false]) test((cancelled ? "cancel ends" : "rest keeps") + " an independent writer before the pack listing", async t => {
  const w = await world(t);
  w.how.daemon = true;
  const a = await w.start();
  realProcesses(a, a.plant.at(root));
  const argv = ["sh", "-c", "while :; do echo x >> progress; sleep 0.02; done"];
  const started = await a.client.call("process.start", { argv, orphans: "keep" });
  assert.ok(started.ok);
  const { id: pid } = started.value;
  const wait = timeoutMs => a.overrides["process.wait"]({ id: pid, timeoutMs });
  t.after(async () => {
    a.overrides["process.signal"]({ id: pid, signal: "KILL" });
    await wait(2000);
  });
  let lists = 0, ended = false, endedAtList;
  a.overrides["process.list"] = async () => {
    lists++;
    return { processes: [{ id: pid, argv, ...await wait(0) }], truncated: false, next: 0 };
  };
  const waiting = a.overrides["process.wait"];
  a.overrides["process.wait"] = async args => {
    const result = await waiting(args);
    ended = !result.running;
    return result;
  };
  const path = a.plant.at(root + "/progress");
  await until(() => existsSync(path) && lstatSync(path).size >= 4, "two writes");
  if (cancelled) await cancel(w.store, { id, terminal: false });
  w.how.listed = () => { endedAtList ??= ended; };
  const { lines, order } = await releasePack(w, a, { ending: cancelled, cancelled });
  assert.equal(endedAtList, cancelled);
  assert.equal((await wait(0)).running, !cancelled);
  assert.equal(lists, cancelled ? 1 : 0);
  if (cancelled) {
    assert.deepEqual(lines, []);
    assert.deepEqual(order, ["background"]);
    assert.equal((await command(a)).ok, false);
    assert.equal(w.packs().length, 1);
    assert.equal((await routes(w, "progress").get("?download=1")).body, readFileSync(path, "utf8"));
  }
  await a.got.release();
  await w.store.release(a.claim);
});

for (const deleting of [true, false]) test(deleting ? "deletion skips quiet and the cancel pack" : "an unconfirmed program end still leaves a readable cancel pack", async t => {
  const w = await world(t), a = await w.start();
  a.put("report", "saved");
  await cancel(w.store, { id, terminal: false });
  if (deleting) await w.store.settings.put(folderGoingKey(id), true);
  let lists = 0;
  a.overrides["process.list"] = () => { lists++; throw Error("private-program"); };
  const { lines } = await releasePack(w, a, { ending: true, cancelled: true });
  assert.equal(lists, deleting ? 0 : 1);
  assert.equal(w.packs().length, deleting ? 0 : 1);
  assert.equal(lines.length, deleting ? 0 : 1);
  if (!deleting) {
    assert.match(lines[0], /run run-a/);
    assert.doesNotMatch(lines[0], /private-program/);
    assert.equal((await routes(w, "report").get("?download=1")).body, "saved");
  }
  await a.got.release();
  await w.store.release(a.claim);
});

for (const asked of [false, true]) test("the cancel route " + (asked ? "at once leaves the list incomplete" : "saves the last turn"), async t => {
  const w = await world(t), a = await w.start(), { store } = w;
  a.put("last", "written");
  const routesOf = runCommandRoutes({
    store, env: {}, byHost: () => true, needRun: async () => ({ id, agentId, commandSeconds: 90 }),
    runStatusState: async () => ({ status: "running" }), triggers: { restWakes: async () => {} },
    idempotent: (_req, _path, _body, work) => work(), send: (_, status) => assert.equal(status, 202),
  });
  await routesOf.cancelRun({}, {}, new URL("https://example.test/cancel" + (asked ? "?at_once=true" : "")), id);
  let lists = 0;
  a.overrides["process.list"] = () => { lists++; return { processes: [], truncated: false, next: 0 }; };
  const { lines } = await releasePack(w, a, { ending: true, cancelled: true });
  assert.deepEqual(lines, []);
  assert.equal(lists, asked ? 0 : 1);
  await store.runs.update(a.claim, { state: "stopped", outcome: "cancelled" }, { take: (await store.commands(id, 0)).map(row => row.id) });
  await a.got.release();
  await store.release(a.claim);
  const { list, get } = routes(w, "last");
  assert.equal(w.packs().length, asked ? 0 : 1);
  assert.equal((await list()).complete, !asked);
  if (!asked) {
    assert.deepEqual((await list()).files.map(e => e.path), ["last"]);
    assert.equal((await get("?download=1")).body, "written");
  }
});
for (const mode of ["finished", "failed", "resumed", "cancelled", "immediate", "host", "over"]) test(
  mode === "cancelled" ? "a person cancels a kept command and can list and download its last file"
    : mode === "immediate" ? "an explicit immediate cancel of a kept command leaves the list incomplete"
    : mode === "host" ? "a host stop saves the kept command output before release"
    : mode === "over" ? "a kept computer with unchanged omissions still reports an incomplete list at the next rest"
    : "the computer kept at rest is " + mode + " after its first pack", async t => {
  const w = await world(t), { store, disk, sealKey, redact } = w;
  const machine = box(t, 1, w.how);
  const { provider, calls } = vendor(machine.plant.at(root), {}, true);
  const connect = provider.connect.bind(provider);
  provider.connect = async ref => {
    const got = await connect(ref);
    if (got.ok) got.value.client = machine.client;
    return got;
  };
  const program = { id: "p", startedAt: 42, running: true, argv: ["bash", "-c", "script", "agentrun-background", "1", "report"] };
  machine.overrides["process.list"] = () => ({ processes: [program], truncated: false, next: 0 });
  machine.overrides["process.read"] = () => ({ data: "", size: 0, exited: true });
  const start = async () => {
    const claim = await store.claim(id, "runner", { leaseMs: 60000 });
    const got = await claimComputer({ runId: id, epoch: claim.epoch, claim, agentId, computer: { kind: "sandbox", provider: place.box } }, store, {
      mode: 2, kinds: KINDS, sealKey, providers: { daytona: () => provider }, redact, startNow: true,
      spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60000, network: "none" }),
      workspace: archilWorkspace(disk, runKey(agentId, id), { serverFiles: true }), check: { readBackOf, epoch: claim.epoch },
      packDisk: disk, close: { closing: () => false }, log: line => w.how.log.push(line),
    });
    return { got, claim };
  };
  const { got, claim } = await start();
  machine.plant.file(root + "/result", "before");
  if (mode === "over") {
    await small(t);
    machine.plant.file(root + "/extra", "oversize");
    const first = await got.finalSync.sync({ last: true });
    assert.equal(first.error.unsaved.leftEntries, 1);
    assert.match(first.error.unsaved.packedNames, /extra/);
    program.running = false;
    assert.ok(await got.park("answer"));
    await store.release(claim);
    const next = await start();
    const again = await next.got.finalSync.sync({ last: true });
    assert.deepEqual(again, first);
    assert.equal(w.how.pulls, 1);
    const journal = store.journal(next.claim);
    const entry = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.folder_sync_failed",
      data: lostNote(lostOf(again.error), place.box, 45000, redact) };
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: entry }], ctx);
    await store.runs.update(next.claim, ended);
    await next.got.release();
    await store.release(next.claim);
    const { list, deps } = routes(w, "result");
    deps.runFacts = async () => ({ folderSyncFailed: folderSyncFailedOf([entry]) });
    const view = await list();
    assert.equal(view.complete, false);
    assert.equal(view.folder_sync_failed.left_out, 1);
    assert.match(view.folder_sync_failed.message, /extra/);
    return;
  }
  assert.equal((await got.finalSync.sync({ last: true })).ok, true);
  assert.equal(text(await (await w.view()).read("result")), "before");
  if (mode === "resumed") {
    program.running = false;
    assert.equal(await got.park("answer"), true);
    await store.release(claim);
    machine.plant.file(root + "/result", "change");
    utimesSync(machine.plant.at(root + "/result"), 1, 1);
    w.how.tick++;
    const next = await start();
    assert.deepEqual(calls, [["create", "c1"]]);
    assert.equal(text(readFileSync(machine.plant.at(root + "/result"))), "change");
    assert.ok((await next.got.finalSync.sync()).ok);
    assert.equal(w.how.pulls, 2);
    await next.got.release();
    return;
  }
  assert.equal(await got.keepCommands([]), true);
  await store.runs.update(claim, ended);
  await got.parkUnsaved();
  await store.release(claim);
  assert.deepEqual(calls, [["create", "c1"]]);
  const finish = () => {
    machine.plant.file(root + "/result", "after");
    program.running = false;
    return {};
  };
  if (mode === "host") machine.overrides["process.signal"] = finish;
  else finish();
  if (mode === "failed") {
    const order = [];
    const release = provider.release.bind(provider);
    provider.release = async (...args) => { order.push("delete"); return release(...args); };
    const record = store.runs.copyLostAfterEnd.bind(store.runs);
    store.runs.copyLostAfterEnd = async (...args) => { order.push(args[1].code); return record(...args); };
    disk.putObject = async () => { throw Error("away"); };
    await lookCommands(store.settings, id);
    assert.deepEqual(order, ["refused", "delete"]);
    assert.equal(text(await (await w.view()).read("result")), "before");
    return;
  }
  if (mode === "immediate") {
    await cancel(store, { id, terminal: true, commandSeconds: 90 }, { atOnce: "asked" });
    await stopCommands(store, id, "cancel");
    assert.equal(w.how.pulls, 1);
    assert.equal((await routes(w, "result").list()).complete, false);
    assert.equal(text(await (await w.view()).read("result")), "before");
    await nextTurn(w);
    return;
  }
  if (mode === "cancelled") {
    machine.plant.file(root + "/last", "final bytes");
    await cancel(store, { id, terminal: true, commandSeconds: 90 });
    await stopCommands(store, id, "cancel");
    const { list, get } = routes(w, "last");
    assert.deepEqual((await list()).files.map(e => e.path), ["last", "result"]);
    assert.equal((await get("?download=1")).body, "final bytes");
  } else if (mode === "host") await stopCommands(store, id, "host");
  else await lookCommands(store.settings, id);
  assert.equal(text(await (await w.view()).read("result")), "after", JSON.stringify(w.how.log.slice(-3)));
  assert.deepEqual(calls.at(-1), ["delete", "c1"]);
  assert.equal(w.how.pulls, 2);
  assert.equal(w.packs().length, 1);
});
test("a lead reads a worker's last pack and saves its file after the computer goes", async t => {
  const w = await world(t), a = await w.start();
  a.put("report.txt", "all done");
  await a.rest(true);
  assert.equal(w.order.at(-1), "deleted");
  const { store, env, sealKey } = w, lead = "leader", name = "helper";
  const worker = await store.runs.get(id);
  const trigger = { id: startRowId(lead, name), target: { kind: "start_run", team: { lead, name } } };
  await w.create(lead);
  store.triggers.all = async () => [trigger];
  store.triggers.get = async key => key === trigger.id ? trigger : undefined;
  store.triggers.firings = async () => [{ key: "firing" }];
  store.runOfOrigin = async () => ({ runId: id });
  store.runs.list = async () => [{ ...worker, labels: { [STARTED_BY]: lead, [WORKER_LABEL]: name } }];
  const data = mkdtempSync(join(tmpdir(), "team-folder-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const ask = save => teamCall({ store, data, env, sealKey, makeDisk: () => w.disk }, { runId: lead, agentId },
    { action: "read", name, path: "report.txt", save }, "read", Date.now());
  const read = await ask(false);
  assert.equal(JSON.parse(read.output[0].text).text, "all done");
  const result = await saved(localWorkspace(data), await ask(true));
  assert.equal(JSON.parse(result.output[0].text).saved, "team/helper/report.txt");
  assert.equal(text(readFileSync(join(data, "team/helper/report.txt"))), "all done");
});
test("a large download is streamed in one range", async t => {
  const { sendFile } = await import("../dist/run-files.js");
  const w = await world(t), a = await w.start();
  const body = Buffer.alloc(5 * 1024 * 1024, 65);
  a.put("big", body);
  await a.rest();
  const parts = [];
  const res = { writeHead() {}, write: part => parts.push(part), end() {} };
  w.disk.calls.length = 0;
  await sendFile({ method: "GET", headers: {} }, res, new URL("https://example.test/?download=1"), await w.view(), "big", "test");
  assert.ok(parts.length > 1);
  assert.ok(Buffer.concat(parts).equals(body));
  assert.equal(w.disk.calls.filter(c => c.op === "getRangeStream").length, 1);
});
test("a file from the last pack that no longer fits is absent, including its old bytes", async t => {
  await small(t);
  const w = await withPack(t, "report", "small");
  const b = await w.start();
  b.put("report", "01234567890");
  b.put("next", "new");
  await b.rest();
  assert.deepEqual(files(w), ["next"]);
  assert.equal(await (await w.view()).stat("report"), undefined);
});
test("multiple refused files are named and excluded without losing the rest", async t => {
  const w = await world(t), a = await w.start(), secret = "secret-kept-outside-the-tar";
  w.redact.hold([secret]);
  for (const path of ["a.bin", "b.bin"]) a.put(path, Buffer.from("\x00" + secret));
  a.put("report", "allowed");
  await a.rest();
  assert.deepEqual(files(w), ["report"]);
  assert.equal(w.order.at(-2).data.left_out, 2);
  assert.match(w.order.at(-2).data.words, /a\.bin.*b\.bin/);
  assert.ok(!Buffer.from(w.disk.files.get(w.packs()[0])).includes(secret));
});
test("a wrong size or checksum on read-back is never published", async t => {
  const w = await withPack(t, "out", "old");
  const b = await w.start();
  b.put("out", "new");
  const read = w.disk.getRangeStream.bind(w.disk);
  let tries = 0;
  w.disk.getRangeStream = async function* (...args) {
    const first = ++tries === 1;
    for await (const bytes of read(...args)) {
      if (first) bytes[512] ^= 1;
      yield bytes;
    }
    if (!first) yield Buffer.from("x");
  };
  await b.rest();
  assert.equal(tries, 2);
  assert.equal(w.order.at(-2).kind, "agentrun.folder_sync_failed");
  assert.equal(text(await (await w.view()).read("out")), "old");
});
test("an unreadable entry is named and leaves the rest available", async t => {
  const w = await world(t), a = await w.start();
  a.put("ok", "included");
  w.how.missed = { entries: [{ path: root + "/closed", dir: true, why: "denied" }] };
  await a.rest();
  assert.deepEqual(files(w), ["ok"]);
  assert.match(w.order.at(-2).data.words, /closed/);
  assert.equal(w.order.at(-2).data.left_out, 1);
});
test("a tar that claims more bytes than the listing cannot bypass the limit", async t => {
  await small(t);
  const w = await world(t), a = await w.start();
  a.put("f", "one");
  w.how.inject = [{ name: "f", type: "file", mode: 0o644, body: Buffer.alloc(100000) }];
  await a.rest();
  assert.equal(w.how.pulls, 2);
  assert.equal(w.order.at(-2).kind, "agentrun.folder_sync_failed");
  assert.deepEqual(w.packs(), []);
});
test("missing tar bytes stop a start before the first agent step", async t => {
  const w = await withPack(t, "f", "one");
  w.disk.files.delete(w.packs()[0]);
  await assert.rejects(w.start(), /packed folder could not be read or verified/);
});

test("the agent sees the limit and a warning on recovery alone", async () => {
  const { environmentLine } = await import("../dist/environment.js");
  const line = packed => environmentLine(new Date(0), "UTC", undefined, undefined, undefined, packed);
  assert.doesNotMatch(line(), /200 MB/);
  assert.match(line({ missing: false }), /next rest.*200 MB.*disk saves them immediately/);
  assert.doesNotMatch(line({ missing: false }), /may be missing/);
  assert.match(line({ missing: true }), /last folder pack may be missing/);
});

const indexes = w => [...w.disk.files.keys()].filter(k => k.endsWith(".json") && k.startsWith(paths.packsKey(agentId, id) + "/"));

for (const problem of ["missing", "wrong"]) test("a " + problem + " index stops a claim and refuses the file list", async t => {
  const w = await withPack(t, "report", "a");
  const b = await w.start();
  b.put("report", "another");
  await b.rest();
  assert.equal(indexes(w).length, 1);
  const row = await w.store.settings.get(settings.PACK_PREFIX + id);
  assert.ok(!JSON.stringify(row).includes("report"));
  const index = indexes(w)[0];
  if (problem === "missing") w.disk.files.delete(index);
  else w.disk.files.get(index)[1] ^= 1;
  await assert.rejects(routes(w, "report").list(), /packed folder could not be read or verified/);
  await assert.rejects(w.start(), /packed folder could not be read or verified/);
});

test("a packed claim offers shell search without the ordinary disk's grep", async t => {
  const a = await (await world(t)).start();
  const tools = await runTools(a.workspace, a.got.computer, { mode: 2, context: ctx });
  const names = tools.registry.list().map(e => e.name);
  assert.ok(names.includes("bash"));
  assert.ok(!names.includes("grep"));
  assert.ok(!tools.hostTools(["read"]).some(tool => tool.name === "grep"));
});

for (const change of ["arrival", "removal", "cleanup", "overflow"]) test("packing preserves the report during " + change, async t => {
  const w = await world(t), a = await w.start();
  a.put("report", "x");
  if (change === "arrival") w.how.before = () => a.put("log" + w.how.pulls, "1");
  if (change === "removal") {
    a.put("tmp", "1");
    w.how.before = () => rmSync(a.plant.at(root + "/tmp"), { force: true });
  }
  if (change === "cleanup") w.disk.listPage = async () => { throw Error("away"); };
  if (change === "overflow") w.how.selected = [];
  if (change === "overflow") w.how.extra = rows => {
    delete w.how.extra; // These temporary names vanish before the pull.
    for (let i = 0; i < 100001; i++) rows.push({ ...rows[0], path: root + "/log" + i });
  };
  const folder = await sameComputer(w, a);
  const answer = await folder.save();
  assert.equal(w.packs().length, 1);
  assert.deepEqual(files(w), ["report"]);
  if (change !== "overflow") assert.equal(w.how.pulls, 1);
  if (change === "removal") assert.ok(answer.ok);
  if (change === "overflow") {
    assert.equal(w.how.selected.length, 100000);
    assert.equal(new Set(w.how.selected).size, 100000);
    assert.equal(answer.error.unsaved.leftEntries, 2);
    assert.match(answer.error.unsaved.packedNames, /log100000/);
  }
  if (change === "arrival") {
    await folder.save();
    assert.ok(files(w).includes("log1"));
  }
});

async function nextTurn(w) {
  await w.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
  const b = await w.start();
  b.put("new", "saved");
  assert.ok((await b.got.finalSync.sync()).ok);
  await w.store.runs.update(b.claim, ended, { take: (await w.store.commands(id, 0)).filter(row => row.kind === "steer").map(row => row.id) });
  assert.equal(w.packs().length, 1);
  assert.ok(files(w).includes("new"));
  assert.equal((await routes(w, "new").list()).complete, true);
  await b.got.release();
}

test("a runner lost after an immediate cancel leaves the next turn free to pack", async t => {
  const w = await world(t), a = await w.start();
  await cancel(w.store, { id, terminal: false }, { atOnce: "asked" });
  await w.store.runs.update(a.claim, ended, { take: (await w.store.commands(id, 0)).map(row => row.id) });
  await w.store.release(a.claim);
  await nextTurn(w);
});

test("a copy made during DELETE refuses it and the next message still packs", async t => {
  await serverStoreOnTarget();
  const { store, api } = await serve(t, { runner: false, agentDeleteAt: async (step, key) => {
    if (step === "run_made_from_gone") await (await openCopyPage(store.settings, key, { diskId: "dsk-1234567890abcdef", region: "aws-us-east-1", agentId }, Date.now())).over();
  } });
  await agentWithRevision(store);
  const w = await world(t, "pi", true, { server: store }), a = await w.start();
  a.put("old", "before");
  assert.ok((await a.got.finalSync.sync()).ok);
  await store.runs.update(a.claim, ended);
  await a.got.release();
  await store.release(a.claim);
  const reply = await api("DELETE", "/runs/" + id);
  assert.equal(reply.status, 409, reply.text);
  assert.equal(reply.body.error.code, "run_has_copies");
  await nextTurn(w);
});

for (const filtered of [false, true]) test("unreadable names in a " + (filtered ? "filtered" : "full") + " walk are counted together", async t => {
  await small(t);
  const w = await world(t), a = await w.start(), calls = [];
  for (const name of ["locked", "private", "report"]) a.put(name, "x");
  if (filtered) a.put("large", "01234567890");
  let listings = 0;
  w.how.listed = () => listings++;
  w.how.before = args => calls.push(args);
  w.how.inject = [{ name: "report", type: "file", mode: 0o644, body: Buffer.from("x") }];
  await a.rest();
  assert.deepEqual(files(w), ["report"]);
  assert.equal(w.order.at(-2)?.data.left_out, filtered ? 3 : 2);
  for (const name of ["locked", "private"]) assert.match(w.order.at(-2).data.words, new RegExp(name));
  assert.equal(!!calls[0].only, filtered);
  assert.ok(calls.every(c => c.skipUnreadable));
  assert.equal(listings, 2);
});

for (const [reason, path, omitted, unnamed] of [
  ["one closed folder", "closed/report", 1, false],
  ["two folder levels", "closed/inner/report", 2, false],
  ["an unnamed listing failure", "closed/report", 1, true],
  ["a recheck with more above zero", "wanted", 2, true],
]) test("packing names an unreadable file under " + reason, async t => {
  const w = await world(t), a = await w.start();
  a.put(path, "private");
  if (path === "wanted") a.put("closed/other", "also hidden");
  a.put("good", "saved");
  // The walk sees the directory header but cannot enumerate its children.
  w.how.before = () => {
    a.overrides["files.list"] = () => ({
      entries: [
        { path: root + "/closed", type: "dir", mode: 0o755, size: 0 },
        { path: root + "/good", type: "file", mode: 0o644, size: 5 },
      ],
      truncated: false,
      missed: unnamed ? { entries: [], more: 1 }
        : { entries: [{ path: root + "/closed", dir: true, why: "denied" }] },
    });
  };
  const result = await a.got.finalSync.sync();
  await w.store.runs.update(a.claim, ended);
  await a.got.release();
  await w.store.release(a.claim);
  assert.deepEqual(files(w), ["good"]);
  assert.equal(result.error?.unsaved?.leftEntries, omitted);
  assert.ok(result.error.unsaved.packedNames.includes(path));
  assert.equal((await routes(w, "good").list()).complete, false);
});

for (const stage of ["host.kept", "stopCommands", "forgetRun"]) test("a failed " + stage + " during DELETE lets the next message pack", async t => {
  const w = await world(t), a = await w.start(), { store } = w;
  a.put("old", "before");
  assert.ok((await a.got.finalSync.sync()).ok);
  await store.runs.update(a.claim, ended);
  await a.got.release();
  await store.release(a.claim);
  const failure = new Error(stage);
  const get = store.settings.get.bind(store.settings);
  const host = { store, madeFrom: async () => [], forgetCopies: async () => {},
    kept: async () => { throw failure; }, forgetRun: async () => assert.fail("folder deletion started") };
  if (stage === "forgetRun") {
    host.kept = async () => ({ meters: null, spend: { usd: null }, learning: null });
    host.forgetRun = async () => { throw failure; };
  }
  async function failDelete() {
    if (stage === "stopCommands") {
      host.kept = async () => assert.fail("passed stopCommands");
      store.settings.get = async key => {
        if (key !== settings.KEPT_PREFIX + id) return get(key);
        store.settings.get = get;
        throw failure;
      };
    }
    await assert.rejects(purgeRun(host, id), error => error === failure);
  }
  await store.settings.put(folderGoingKey(id), true);
  await failDelete();
  assert.equal(await get(folderGoingKey(id)), true);
  await store.settings.remove(folderGoingKey(id));
  await failDelete();
  await nextTurn(w);
  assert.equal(await get(folderGoingKey(id)), undefined);
});

test("a folder gone during the pull leaves no omission", async t => {
  const w = await world(t), a = await w.start();
  a.put("tmp/nested/log", "transient");
  a.put("good", "saved");
  w.how.before = () => rmSync(a.plant.at(root + "/tmp"), { recursive: true, force: true });
  assert.ok((await a.got.finalSync.sync()).ok);
  await w.store.runs.update(a.claim, ended);
  await a.got.release();
  assert.deepEqual(files(w), ["good"]);
  assert.equal((await routes(w, "good").list()).complete, true);
});

for (const reopen of [false, true]) test("a replacement claim honors immediate cancellation " +
    (reopen ? "until a message opens another turn" : "through the cancelled end"), async t => {
  const w = await world(t), a = await w.start(), { store } = w;
  assert.ok((await cancel(store, { id, terminal: false }, { atOnce: "asked" })).requested);
  const expired = await store.renew(a.claim, { leaseMs: 0 });
  await until(async () => await store.sealedKeys.clock() > expired.until, "runner lost before cancellation");
  const b = await w.start();
  assert.ok(b.claim.lost);
  assert.equal(b.claim.turn, a.claim.turn);
  b.put("cancelled", "discard");
  assert.ok((await b.got.finalSync.sync()).ok);
  const take = (await store.commands(id, 0)).filter(row => row.kind === "cancel").map(row => row.id);
  assert.equal(take.length, 1);
  // A cancelled run is terminal. Exercise a reopenable end with the same pending cancel too.
  await store.runs.update(b.claim, reopen ? ended : { state: "stopped", outcome: "cancelled" }, { take });
  if (!reopen) await b.got.release();
  await store.release(b.claim);
  assert.equal(w.packs().length, 0);
  assert.equal((await routes(w, "cancelled").list()).complete, false);
  if (reopen) await nextTurn(w);
});

test("DELETE with copies while an import is writing lets the next message pack", async t => {
  await serverStoreOnTarget();
  const { store, api } = await serve(t, { runner: false });
  await agentWithRevision(store);
  const w = await world(t, "pi", true, { server: store }), a = await w.start();
  a.put("old", "before");
  assert.ok((await a.got.finalSync.sync()).ok);
  await store.runs.update(a.claim, ended);
  await a.got.release();
  await store.release(a.claim);
  const page = await openCopyPage(store.settings, id, { diskId: "dsk-1234567890abcdef", region: "aws-us-east-1", agentId }, Date.now() + 60000);
  const reply = await api("DELETE", "/runs/" + id + "?copies=delete");
  assert.equal(reply.status, 503, reply.text);
  assert.match(reply.body.error.message, /being copied/);
  await page.over();
  await nextTurn(w);
});

test("a failure after folder removal starts keeps the deletion marker", async t => {
  const w = await world(t), a = await w.start(), { store } = w;
  a.put("file", "saved");
  assert.ok((await a.got.finalSync.sync()).ok);
  await store.runs.update(a.claim, ended);
  await a.got.release();
  await store.release(a.claim);
  const host = { store, madeFrom: async () => [], forgetCopies: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }),
    forgetRun: async () => {
      await runCopies(store.settings, id);
      await w.disk.deleteObject(w.packs()[0]);
      throw Error("partial removal");
    } };
  await assert.rejects(purgeRun(host, id), /partial removal/);
  assert.equal(w.packs().length, 0);
  assert.ok(await store.settings.get(folderGoingKey(id)));
});

test("whole-second change times cannot hide a same-size write", async t => {
  const w = await withPack(t, "report", "old");
  w.how.extra = rows => { for (const row of rows) row.ctimeMs = 1000; };
  const b = await w.start();
  b.put("report", "new");
  await b.rest();
  assert.equal(w.how.pulls, 2);
  assert.equal(text(await (await w.view()).read("report")), "new");
});

for (const closed of [true, false]) test("the next rest retries a temporarily unreadable " + (closed ? "folder" : "file"), async t => {
  const w = await world(t), a = await w.start(), folder = await sameComputer(w, a);
  const path = closed ? "dir/report" : "report";
  a.put(path, "saved");
  w.how.extra = rows => { for (const row of rows) row.ctimeMs = 1001; };
  if (closed) {
    w.how.before = () => {
      a.overrides["files.list"] = () => ({
        entries: [{ path: root + "/dir", type: "dir", mode: 0o755, size: 0 }],
        truncated: false, missed: { entries: [{ path: root + "/dir", dir: true, why: "denied" }] },
      });
    };
  } else w.how.inject = []; // Listed normally, but the pull could not open it.
  assert.equal((await folder.save()).error.unsaved.leftEntries, 1);
  assert.deepEqual(files(w), []);
  const first = await w.store.settings.get(settings.PACK_PREFIX + id);
  delete w.how.before;
  delete w.how.inject;
  delete a.overrides["files.list"];
  // Exercise the in-memory baseline and a kept computer reading the persisted one.
  const again = closed ? folder : await sameComputer(w, a);
  const result = await again.save();
  await w.store.runs.update(a.claim, ended);
  await a.got.release();
  assert.deepEqual(files(w), [path]);
  assert.equal(text(await (await w.view()).read(path)), "saved");
  assert.equal(first.same, undefined);
  assert.ok(result.ok);
  assert.equal((await routes(w, path).list()).complete, true);
});

test("unchanged size and held-value omissions reuse the pack", async t => {
  await small(t, 64);
  const w = await world(t), a = await w.start(), folder = await sameComputer(w, a);
  const held = "example-held-value";
  w.redact.hold([held]);
  a.put("private", Buffer.from("\x00" + held));
  a.put("large", Buffer.alloc(65));
  a.put("good", "saved");
  w.how.extra = rows => { for (const row of rows) row.ctimeMs = 1001; };
  assert.equal((await folder.save()).error.unsaved.leftEntries, 2);
  const pulls = w.how.pulls;
  assert.equal((await folder.save()).error.unsaved.leftEntries, 2);
  assert.equal(w.how.pulls, pulls);
  assert.deepEqual(files(w), ["good"]);
});

async function deletionRace(t) {
  const target = await stores({ t }), other = target.runners[0];
  const w = await world(t, "pi", true, target), a = await w.start();
  a.put("report", "saved");
  assert.ok((await a.got.finalSync.sync()).ok);
  await w.store.runs.update(a.claim, ended);
  await a.got.release();
  await w.store.release(a.claim);
  const host = { store: w.store, madeFrom: async () => [], forgetCopies: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }) };
  return { w, host, other };
}

test("a second DELETE cannot reopen a folder after removal starts", async t => {
  const { w, host, other } = await deletionRace(t);
  const mark = folderGoingKey(id);
  await assert.rejects(purgeRun({ ...host, forgetRun: async () => {
    await runCopies(w.store.settings, id);
    assert.deepEqual(await other.settings.get(mark), { removing: true });
    // A second server begins forgetRun but stops at the copy check.
    const page = await openCopyPage(other.settings, id, { diskId: "dsk-1234567890abcdef", region: "aws-us-east-1", agentId }, Date.now() + 60000);
    await assert.rejects(purgeRun({ ...host, store: other, forgetRun: () => runCopies(other.settings, id) }, id),
      { code: "unavailable", status: 503 });
    await page.over();
    throw Error("partial removal");
  } }, id), /partial removal/);
  assert.deepEqual(await other.settings.get(mark), { removing: true });
  await w.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
  const b = await w.start();
  b.put("new", "later");
  await b.rest();
  assert.equal(w.how.pulls, 1);
  assert.deepEqual(files(w), ["report"]);
  assert.equal((await routes(w, "report").list()).complete, false);
});

test("a DELETE losing the mark at the copy check stops before removal", async t => {
  const { w, host, other } = await deletionRace(t);
  const ready = Promise.withResolvers(), stop = Promise.withResolvers();
  const first = assert.rejects(purgeRun({ ...host, kept: async () => {
    ready.resolve();
    await stop.promise;
    throw Error("first DELETE stopped");
  } }, id), /first DELETE stopped/);
  await ready.promise;
  const replace = other.settings.replaceIf.bind(other.settings);
  other.settings.replaceIf = async (key, ...args) => {
    if (key === folderGoingKey(id)) {
      stop.resolve();
      await first; // The first server has taken back its preparation mark.
    }
    return replace(key, ...args);
  };
  let removing = false;
  const second = { ...host, store: other, forgetRun: async () => {
    await runCopies(other.settings, id);
    removing = true;
    throw Error("removal started");
  } };
  await assert.rejects(purgeRun(second, id), { code: "unavailable", status: 503 });
  assert.equal(removing, false);
  assert.deepEqual(files(w), ["report"]);
  assert.equal(await other.settings.get(folderGoingKey(id)), undefined);
  await assert.rejects(purgeRun(second, id), /removal started/);
  assert.deepEqual(await w.store.settings.get(folderGoingKey(id)), { removing: true });
});

for (const kind of ["complete", "incomplete", "corrupt", "copied to another disk"]) test("files_from_run uses the pack as its source when " + kind, async t => {
  await serverStoreOnTarget();
  const { store, api, data } = await serve(t, { runner: false });
  await agentWithRevision(store);
  const w = await world(t, "pi", true, { server: store });
  const original = archilWorkspace(w.disk, runKey(agentId, id), { serverFiles: true });
  await original.ensureRoot();
  for (const name of ["changed", "deleted"]) await original.write(name, Buffer.from("old"));
  const a = await w.start();
  a.put("changed", "new");
  a.put("added", "report");
  a.put("empty", "");
  chmodSync(a.plant.at(root + "/added"), 0o751);
  rmSync(a.plant.at(root + "/deleted"));
  a.plant.link(root + "/latest", "added");
  const alone = [".learning/look", "inputs/message.md", ".agentrun/tmp/output"];
  for (const name of alone) a.put(name, "private");
  a.plant.link(root + "/.learning/link", "added");
  const incomplete = kind === "incomplete";
  if (incomplete) {
    await small(t, 100);
    a.put("oversized", Buffer.alloc(101));
  }
  assert.equal((await a.got.finalSync.sync()).ok, !incomplete);
  await store.runs.update(a.claim, ended);
  await a.got.release();
  await store.release(a.claim);
  assert.equal((await routes(w, "added").list()).complete, !incomplete);
  const made = await api("POST", "/agents/" + agentId + "/runs", { input: { content: "Continue." }, files_from_run: id });
  assert.equal(made.status, 202, made.text);
  assert.deepEqual((made.body.warnings ?? []).map(issue => issue.reason), incomplete ? ["files_may_be_missing"] : []);
  const next = made.body.run_id, claim = await store.claim(next, "runner", { leaseMs: 60_000 });
  const launch = readLaunchBody((await store.runs.launch(next)).body);
  assert.equal(!!launch.filesFromRun.missing, incomplete);
  const folder = paths.runFolder(data, agentId, next);
  mkdirSync(folder, { recursive: true });
  const target = kind === "copied to another disk" ? { disk: new FakeArchilDisk(), region: "gcp-us-central1", serverFiles: true } : undefined;
  const take = () => takeEarlierFolder({ store, data, env: w.env, sealKey: w.sealKey, makeArchilDisk: () => w.disk },
    claim, agentId, launch, target, { pauseMs: () => 0 });
  if (kind === "corrupt") {
    w.disk.files.get(w.packs()[0])[512] ^= 1;
    await assert.rejects(take(), /Its agent was not started/);
    assert.equal((await store.settings.get(earlierFolderKey(next)))?.done, undefined);
    return assert.equal(existsSync(join(folder, "changed")), false);
  }
  await take();
  assert.equal((await store.settings.get(earlierFolderKey(next))).done, true);
  if (target) {
    const copied = archilWorkspace(target.disk, runKey(agentId, next), { serverFiles: true });
    assert.equal(text(await copied.read("changed")), "new");
    assert.equal(await copied.stat("deleted"), undefined);
    const meta = await copied.syncStore().readMeta();
    assert.deepEqual(meta.links, { latest: "added" });
    return assert.equal(meta.modes.added, 0o751);
  }
  assert.equal(readFileSync(join(folder, "added"), "utf8"), "report");
  assert.equal(readFileSync(join(folder, "changed"), "utf8"), "new");
  assert.equal(lstatSync(join(folder, "empty")).size, 0);
  assert.equal(lstatSync(join(folder, "added")).mode & 0o777, 0o751);
  assert.equal(readlinkSync(join(folder, "latest")), "added");
  for (const name of [...alone, ".learning", "deleted", "oversized"]) assert.equal(existsSync(join(folder, name)), false, name);
});

// Hide the entry from both the walk and the pull, as on a computer that cannot stat it.
function hide(w, computer, path, dir = false) {
  rmSync(computer.plant.at(root + "/" + path), { recursive: true });
  w.how.missed = { entries: [{ path: root + "/" + path, dir, why: "denied" }] };
}

const keptWords = "The pack keeps the previous copy of";
for (const when of ["listing", "pull", "second listing"]) test("a file unreadable at the " + when + " keeps its saved bytes", async t => {
  const w = await withPack(t, "report", "saved"), b = await w.start();
  b.put("report", "unreadable");
  if (when === "listing") hide(w, b, "report");
  if (when === "pull") w.how.inject = [];
  if (when === "second listing") w.how.before = () => {
    delete w.how.before;
    hide(w, b, "report");
  };
  await b.rest();
  const notice = w.order.at(-2).data;
  assert.equal(notice.left_out, 1);
  assert.ok(notice.words.includes(keptWords + ' "report".'), notice.words);
  assert.equal((await w.view()).packIncomplete, true);
  assert.equal((await routes(w, "report").list()).complete, false);
  assert.equal(text(await (await w.view()).read("report")), "saved");
  delete w.how.inject;
  delete w.how.missed;
  const c = await w.start();
  assert.equal(text(readFileSync(c.plant.at(root + "/report"))), "saved");
  await c.rest();
});

test("three closed rests keep the folder, modes and link, then an open rest replaces them", async t => {
  const w = await world(t), a = await w.start();
  a.put("notes/sub/report", "saved");
  a.put("gone", "deleted");
  chmodSync(a.plant.at(root + "/notes/sub/report"), 0o751);
  a.plant.link(root + "/notes/latest", "sub/report");
  await a.rest();
  for (let i = 0; i < 3; i++) {
    const b = await w.start();
    assert.equal(text(readFileSync(b.plant.at(root + "/notes/latest"))), "saved");
    assert.equal(readlinkSync(b.plant.at(root + "/notes/latest")), "sub/report");
    assert.equal(lstatSync(b.plant.at(root + "/notes/sub/report")).mode & 0o777, 0o751);
    if (!i) rmSync(b.plant.at(root + "/gone"));
    if (i === 1) {
      // The directory itself can be listed, but none of its children can.
      rmSync(b.plant.at(root + "/notes/sub"), { recursive: true });
      rmSync(b.plant.at(root + "/notes/latest"));
      w.how.missed = { entries: [{ path: root + "/notes", dir: true, why: "denied" }] };
    } else hide(w, b, "notes", true);
    await b.rest();
    delete w.how.missed;
    assert.deepEqual(files(w), ["notes/sub/report"]);
    assert.equal(w.packs().length, 1);
    assert.match(w.order.at(-2).data.words, /keeps the previous copy of .*notes/);
    assert.equal((await w.view()).packIncomplete, true);
    assert.equal((await routes(w, "notes/sub/report").list()).complete, false);
  }
  const c = await w.start();
  c.put("notes/sub/report", "changed");
  assert.ok((await c.got.finalSync.sync()).ok);
  await w.store.runs.update(c.claim, ended);
  await c.got.release();
  await w.store.release(c.claim);
  assert.equal(text(await (await w.view()).read("notes/sub/report")), "changed");
  assert.equal((await routes(w, "notes/sub/report").list()).complete, true);
});

test("unnamed misses keep absent names and take readable changes from the computer", async t => {
  const w = await world(t), a = await w.start();
  a.put("closed/report", "saved");
  a.put("readable", "before");
  await a.rest();
  const b = await w.start();
  rmSync(b.plant.at(root + "/closed/report"));
  b.put("readable", "now");
  w.how.missed = { entries: [], more: 1 };
  await b.rest();
  assert.deepEqual(files(w).sort(), ["closed/report", "readable"]);
  assert.equal(text(await (await w.view()).read("readable")), "now");
  assert.equal(w.order.at(-2).data.left_out, 1);
  assert.match(w.order.at(-2).data.words, /closed\/report/);
});

test("a previous copy passes current text, binary and link checks without reviving a refused live file", async t => {
  const w = await world(t), a = await w.start(), held = "example-newly-held-value";
  a.put("dir/text", "before " + held);
  a.put("dir/binary", Buffer.from("\0" + held));
  a.plant.link(root + "/dir/link", held);
  a.put("live", "previous");
  await a.rest();
  const b = await w.start();
  w.redact.hold([held]);
  hide(w, b, "dir", true);
  b.put("live", Buffer.from("\0" + held));
  await b.rest();
  assert.deepEqual(files(w), ["dir/text"]);
  assert.equal(text(await (await w.view()).read("dir/text")), "before [redacted]");
  assert.equal(w.disk.files.get(w.packs()[0]).includes(held), false);
  assert.equal(w.order.at(-2).data.words.includes(held), false);
});

test("a carried file above the sync window streams its indexed range in pieces", async t => {
  const data = Buffer.alloc(SYNC_WINDOW_BYTES + 1, 65);
  data[data.length - 1] = 66;
  const w = await withPack(t, "large", data), b = await w.start(), [old] = w.packs();
  hide(w, b, "large");
  const read = w.disk.getRangeStream.bind(w.disk);
  let pieces = 0, bytes = 0;
  w.disk.getRangeStream = async function* (key, ...args) {
    for await (const part of read(key, ...args)) {
      if (key === old) { pieces++; bytes += part.length; }
      yield part;
    }
  };
  await b.rest();
  assert.ok(pieces > 1);
  assert.equal(bytes, data.length);
  assert.ok(data.equals(untar(w.disk.files.get(w.packs()[0]))[0].body));
});

test("previous copies take priority and count against the limit", async t => {
  const w = await world(t), a = await w.start();
  a.put("dir/saved", "123456789");
  a.put("dir/large", "12345678901");
  await a.rest();
  await small(t);
  const b = await w.start();
  hide(w, b, "dir", true);
  b.put("extra", "12");
  await b.rest();
  assert.deepEqual(files(w), ["dir/saved"]);
  const { words } = w.order.at(-2).data;
  assert.match(words, /dir\/large/);
  assert.match(words, /extra/);
  assert.doesNotMatch(words, /keeps the previous copy of [^.]*large/);
});

for (const status of [undefined, 503]) test("a transient old range failure retries and leaves the record intact (" + status + ")", async t => {
  const w = await withPack(t, "locked", "saved"), b = await w.start(), [old] = w.packs();
  hide(w, b, "locked");
  let tries = 0;
  const read = w.disk.getRangeStream.bind(w.disk);
  w.disk.getRangeStream = async function* (key, ...args) {
    if (key === old) { tries++; throw Object.assign(new Error("interrupted"), { status }); }
    yield* read(key, ...args);
  };
  await b.rest();
  assert.equal(tries, 2);
  assert.equal(w.order.at(-2).data.code, "refused");
  assert.deepEqual(w.packs(), [old]);
  assert.equal((await w.store.settings.get(settings.PACK_PREFIX + id)).pack.name, basename(old));
});

for (const damage of ["missing", "short", "long", "index"]) test("new files survive damage to the previous pack (" + damage + ")", async t => {
  const w = await withPack(t, "locked", "saved"), b = await w.start(), [old] = w.packs();
  hide(w, b, "locked");
  b.put("new", "fresh");
  let reads = 0;
  const stream = w.disk.getRangeStream.bind(w.disk);
  w.disk.getRangeStream = async function* (key, ...args) {
    if (key === old) {
      reads++;
      if (damage === "short" || damage === "long") {
        yield Buffer.from(damage === "short" ? "s" : "too long");
        return;
      }
    }
    yield* stream(key, ...args);
  };
  if (damage === "index") w.disk.files.get(old + ".json")[0] ^= 1;
  else if (damage === "missing") w.disk.files.delete(old);
  await b.rest();
  assert.equal(reads, damage === "index" ? 0 : 1);
  assert.deepEqual(files(w), ["new"]);
  const { words } = w.order.at(-2).data;
  assert.match(words, /locked/);
  assert.ok(!words.includes(keptWords));
  if (damage === "index") assert.match(words, /The previous folder pack could not be read\./);
  assert.equal(text(await (await w.view()).read("new")), "fresh");
});

for (const [first, last, expected] of [
  ["named", "complete", undefined],
  ["unnamed", "complete", undefined],
  ["named", "named", "saved"],
  ["complete", "unnamed", "saved"],
  ["named", "readable", "changed"],
  ["named", "other miss", "saved"],
]) test("the last listing decides what survives (" + first + " then " + last + ")", async t => {
  const w = await withPack(t, "report", "saved"), b = await w.start();
  const misses = {
    named: { entries: [{ path: root + "/report", dir: false, why: "denied" }] },
    unnamed: { entries: [], more: 1 },
    "other miss": { entries: [{ path: root + "/temporary", dir: false, why: "denied" }] },
  };
  if (first !== "complete") rmSync(b.plant.at(root + "/report"));
  w.how.missed = misses[first];
  // Losing an unrelated file during the pull forces a second walk even
  // when the first walk never selected report for the pull.
  b.put("temporary", "gone during pull");
  let listings = 0;
  w.how.listed = () => listings++;
  w.how.before = () => {
    delete w.how.before;
    rmSync(b.plant.at(root + "/temporary"));
    if (first === "complete") rmSync(b.plant.at(root + "/report"));
    if (last === "readable") b.put("report", "changed");
    w.how.missed = misses[last];
  };
  await b.rest();
  assert.equal(listings, 2);
  assert.deepEqual(files(w), expected === undefined ? [] : ["report"]);
  assert.equal((await w.view()).packIncomplete, expected === "saved");
  delete w.how.missed;
  const c = await w.start();
  const path = c.plant.at(root + "/report");
  assert.equal(existsSync(path) ? text(readFileSync(path)) : undefined, expected);
  await c.rest();
});

test("the last listing frees space for a live file without spending the disk retry", async t => {
  await small(t);
  const w = await withPack(t, "report", "1234567890"), b = await w.start();
  hide(w, b, "report");
  b.put("temporary", "");
  b.put("new", "fresh");
  w.how.before = () => {
    delete w.how.before;
    delete w.how.missed;
    rmSync(b.plant.at(root + "/temporary"));
  };
  const put = w.disk.putObject.bind(w.disk);
  const attempts = [];
  w.disk.putObject = async (key, body) => {
    if (key.endsWith(".tar")) {
      attempts.push(untar(body).map(entry => entry.name));
      if (attempts.length === 1) throw Error("disk unavailable");
    }
    return put(key, body);
  };
  await b.rest();
  assert.deepEqual(attempts, [["new"], ["new"]]);
  assert.deepEqual(files(w), ["new"]);
  assert.equal((await w.view()).packIncomplete, false);
});

test("a second listing can reveal a hidden old folder while confirming a deletion elsewhere", async t => {
  const w = await withPack(t, "dir/report", "saved"), b = await w.start();
  rmSync(b.plant.at(root + "/dir"), { recursive: true });
  b.put("temporary", "gone during pull");
  w.how.before = () => {
    delete w.how.before;
    rmSync(b.plant.at(root + "/temporary"));
    w.how.missed = { entries: [{ path: root + "/dir", dir: true, why: "denied" }] };
  };
  await b.rest();
  assert.deepEqual(files(w), ["dir/report"]);
  assert.doesNotMatch(w.order.at(-2).data.words, /temporary/);
});

for (const type of ["link", "file"]) test("a previous copy never passes through a replacement " + type, async t => {
  const w = await withPack(t, "dir/report", "saved"), b = await w.start();
  rmSync(b.plant.at(root + "/dir"), { recursive: true });
  if (type === "link") b.plant.link(root + "/dir", "other");
  else b.put("dir", "replacement");
  w.how.missed = { entries: [], more: 1 };
  await b.rest();
  const entries = untar(w.disk.files.get(w.packs()[0]));
  assert.deepEqual(entries.map(e => e.name), ["dir"]);
  assert.equal(entries[0].type, type === "link" ? "symlink" : "file");
  assert.match(w.order.at(-2).data.words, /dir\/report/);
});
