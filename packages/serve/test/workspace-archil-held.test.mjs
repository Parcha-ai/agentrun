// A folder another client holds (a computer's mount of it takes Archil's write delegation; an exec checks it out) past
// the workspace's wait: the failure says so, in its message and in the path-free words a tool's answer carries, and not
// that the disk is full or read-only. Archil's own message names the disk's keys: it goes to the runner log, and the
// message keeps only its status and code. Any other refusal is said in serve's words (provider-error-words.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { archilWorkspace, workspaceErrorWords } from "../dist/workspace/index.js";
import { APPEND_MAX } from "../dist/workspace/archil.js";
import { webSave } from "../dist/web-save.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";
const QUEUE_MS = 150;
const HELD = /held by another client \(a computer's mount of it, or a command running in it\)/;

/** A workspace over a disk whose run folder a computer's mount holds, the file "a.txt" written before it took hold; the
 *  runner log lines it writes in `lines`. */
async function held() {
  const disk = new FakeArchilDisk();
  const lines = [];
  const workspace = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS, tell: { runId: "r1", log: (line) => void lines.push(line) } });
  await workspace.write("a.txt", "before");
  await workspace.mkdir("kept");
  const release = disk.delegate(ROOT);
  return { disk, workspace, release, lines };
}

const rejectsHeld = async (call, what) => {
  const started = Date.now();
  const error = await call().then(() => assert.fail(`${what} landed through the hold`), (e) => e);
  assert.equal(error.name, "WorkspaceError", `${what}: ${error}`);
  assert.equal(error.code, "UNAVAILABLE", `${what}: ${error.message}`);
  assert.ok(Date.now() - started >= QUEUE_MS, `${what} waited the queue out first`);
  assert.match(error.message, HELD, what);
  assert.match(error.message, /OperationAborted/, `${what} keeps Archil's code in the message`);
  assert.doesNotMatch(error.message, /acme|write delegation|checked out/, `${what}: Archil's own message, which names the disk's keys, is not in the message`);
  const words = workspaceErrorWords(error);
  assert.match(words, /^UNAVAILABLE: /, what);
  assert.match(words, HELD, what);
  assert.match(words, /409 OperationAborted/, `${what}'s words carry Archil's code`);
  assert.doesNotMatch(words, /full or read-only/, what);
  assert.doesNotMatch(words, /acme|agents\/|a\.txt|b\.txt|kept|lnk/, `${what}'s words name no path`);
  return error;
};

test("a write, an append, a mkdir and a remove past the wait for a held folder fail UNAVAILABLE in the hold's words", async () => {
  const { workspace, lines } = await held();
  await rejectsHeld(() => workspace.write("b.txt", "x"), "write");
  await rejectsHeld(() => workspace.append("a.txt", "more"), "append");
  await rejectsHeld(() => workspace.mkdir("new"), "mkdir");
  await rejectsHeld(() => workspace.remove("a.txt"), "remove");
  const said = lines.filter((line) => line.startsWith("run r1 files: held: "));
  assert.equal(said.length, 4, `one runner log line per hold, Archil's own message on it: ${JSON.stringify(lines)}`);
  for (const line of said) assert.match(line, /write delegation/, line);
});

test("a multi-chunk append that meets a hold keeps the hold's words beside what landed", async () => {
  const { workspace } = await held();
  const error = await rejectsHeld(() => workspace.append("a.txt", "x".repeat(APPEND_MAX + 1)), "append");
  assert.equal(error.path, "a.txt");
});

test("once the hold is let go within the wait, the write lands", async () => {
  const { workspace, release } = await held();
  setTimeout(release, 50);
  await workspace.write("b.txt", "after");
  assert.equal(new TextDecoder().decode(await workspace.read("b.txt")), "after");
});

// A run never hands web_save this Workspace while its computer mounts the folder: it writes through the computer then
// (runner-mode2-host-writes-mount.test.mjs). This pins the words a write gets if it ever reaches the disk's file API
// under a mount's hold all the same.
test("web_save that reaches the disk's file API while a mount holds the folder answers the hold's words, not a full or read-only disk", async () => {
  const { workspace } = await held();
  const net = {
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async () => new Response("a,b\n1,2\n", { status: 200, headers: { "content-type": "text/csv" } }),
  };
  const saved = await webSave({ url: "https://cdn.example/t.csv", path: "t.csv" }, workspace, net);
  assert.equal(saved.ok, false, JSON.stringify(saved));
  assert.match(saved.error, /^UNAVAILABLE: /, saved.error);
  assert.match(saved.error, HELD, saved.error);
  assert.doesNotMatch(saved.error, /full or read-only/, saved.error);
});

test("a write or an append to a link an exec made is refused in the way at once, never called held", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS });
  await workspace.write("a.txt", "the target");
  disk.links.set(`${ROOT}/lnk`, "a.txt");
  for (const [what, call, op] of [
    ["write", () => workspace.write("lnk", "x"), "putObject"],
    ["append", () => workspace.append("lnk", "x"), "appendObject"],
  ]) {
    const error = await call().then(() => assert.fail(`${what} landed on the link`), (e) => e);
    assert.equal(error.name, "WorkspaceError", `${what}: ${error}`);
    assert.equal(error.code, "EXISTS", `${what}: ${error.message}`);
    assert.match(error.message, /symbolic link/, what);
    assert.doesNotMatch(error.message, /blocks the path/, `${what}: serve's words alone, never Archil's own`);
    const words = workspaceErrorWords(error);
    assert.doesNotMatch(words, /held by another client/, what);
    assert.match(words, /symbolic link/, what);
    assert.equal(disk.calls.filter((c) => c.op === op && c.key === `${ROOT}/lnk`).length, 1, `${what}: a link in the way is not waited on as a hold`);
  }
  assert.equal(new TextDecoder().decode(await workspace.read("a.txt")), "the target", "nothing reached through the link");
});

test("a put the disk refuses for what stands at the name is not waited on; one refused 409 in other words, or in none, is", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS }).syncStore();
  assert.equal((await store.mkdir("draft")).ok, true);
  assert.equal((await store.put("draft", Buffer.from("x"))).ok, true);
  const tries = () => disk.calls.filter((call) => call.op === "putObject" && call.key === `${ROOT}/draft`).length;
  assert.equal(tries(), 1);
  const { putObject } = disk;
  for (const words of ["something else is the matter", ""]) {
    let asked = 0;
    disk.putObject = async (key, body) => {
      if (++asked < 3) throw Object.assign(new Error(words), { status: 409, code: "OperationAborted" });
      return putObject.call(disk, key, body);
    };
    // The third try is within the wait.
    const patient = archilWorkspace(disk, ROOT, { queueMs: 5_000 }).syncStore();
    assert.equal((await patient.put("b.txt", Buffer.from("x"))).ok, true, words);
    assert.equal(asked, 3);
  }
});

test("a recursive remove of a held folder, whose bulk delete lists each file refused, fails in the hold's words", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS });
  await workspace.write("tree/one.txt", "1");
  await workspace.write("tree/deep/two.txt", "2");
  disk.delegate(ROOT);
  const error = await rejectsHeld(() => workspace.remove("tree", { recursive: true }), "recursive remove");
  assert.equal(error.path, "tree");
});

test("a bulk delete's refusal that is no hold is said in serve's words for its class, Archil's own on the runner log", async () => {
  const disk = new FakeArchilDisk();
  const lines = [];
  const workspace = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS, tell: { runId: "r1", log: (line) => void lines.push(line) } });
  await workspace.write("tree/one.txt", "1");
  const deleteObject = disk.deleteObject.bind(disk);
  disk.deleteObject = async (key) => {
    if (key.endsWith("one.txt")) throw Object.assign(new Error("403 AccessDenied: not yours"), { status: 403, code: "AccessDenied" });
    return deleteObject(key);
  };
  const error = await workspace.remove("tree", { recursive: true }).then(() => assert.fail("removed"), (e) => e);
  assert.equal(error.code, "UNAVAILABLE", error.message);
  assert.match(error.message, /Archil refused its key\. Check the Archil key in Settings\.$/, error.message);
  assert.doesNotMatch(error.message, /AccessDenied|not yours/);
  assert.doesNotMatch(workspaceErrorWords(error), /held by another client/);
  const said = lines.filter((line) => line.includes("AccessDenied"));
  assert.equal(said.length, 1, JSON.stringify(lines));
  assert.ok(said[0].startsWith("run r1 files: key: "), said[0]);
});

test("a remove of a link in a held folder waits for the hold as any remove does: it lands once the hold is let go, and past the wait it fails in the hold's words", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT, { queueMs: QUEUE_MS });
  await workspace.write("a.txt", "the target");
  disk.links.set(`${ROOT}/lnk`, "a.txt");
  disk.links.set(`${ROOT}/kept`, "a.txt");
  const release = disk.delegate(ROOT);
  setTimeout(release, 50);
  await workspace.remove("lnk");
  assert.equal(disk.links.has(`${ROOT}/lnk`), false, "the link is gone");
  assert.equal(new TextDecoder().decode(await workspace.read("a.txt")), "the target", "its target is kept");
  disk.delegate(ROOT);
  await rejectsHeld(() => workspace.remove("kept"), "remove of a link");
  assert.equal(disk.links.has(`${ROOT}/kept`), true);
});
