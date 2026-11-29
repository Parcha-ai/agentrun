// saveOnce (serve/src/save-once.ts) and web_save with two saves of one path at once, as one turn's two tool calls are
// made: exactly one is saved and the other answers held, on every backend, and the file left is the one that answered
// saved. On a Workspace with no create that never replaces (an Archil run disk, before its conditional create), both
// used to pass the check, both wrote, and both answered saved while only the last write was left. Saves of different
// paths stay parallel.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { archilWorkspace, localWorkspace } from "../dist/workspace/index.js";
import { piecedWorkspace, runBigWrites } from "../dist/runner/big-writes.js";
import { saveOnce } from "../dist/save-once.js";
import { saveSlots, webSaveTool } from "../dist/web-save.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";
/** The pieced backends' piece: every file saved there is more than one, so it goes through the pieced create or write. */
const PIECE = 1024;

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-save-once-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}

/** A local folder's backend: its Workspace, and what is on disk at a path (undefined: nothing). */
const onFolder = (root, ws) => ({ ws, onDisk: (path) => { try { return readFileSync(join(root, path)); } catch { return undefined; } } });
/** An Archil disk's backend. */
const onDisk = (disk, ws) => ({ ws, disk, onDisk: (path) => disk.files.get(`${ROOT}/${path}`) });

/** `ws` as a run's process holds its runner's Workspace by handle: a plain object of its calls, as the channel decodes it
 *  (what piecedWorkspace wraps). */
const byHandle = (ws) => {
  const names = new Set();
  for (let at = ws; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) for (const name of Object.getOwnPropertyNames(at)) names.add(name);
  names.delete("constructor");
  return Object.fromEntries([...names].map((name) => [name, typeof ws[name] === "function" ? ws[name].bind(ws) : ws[name]]));
};

/** Each backend web_save can write a run's files to: a fresh one per call. */
const BACKENDS = {
  local: async () => {
    const root = scratch();
    return onFolder(root, localWorkspace(root));
  },
  attached: async () => {
    const root = scratch();
    const computer = fakeComputer(root);
    return onFolder(root, await localWorkspace(root).attach(computer, { readBackOf }));
  },
  archil: async () => {
    const disk = new FakeArchilDisk();
    return onDisk(disk, archilWorkspace(disk, ROOT));
  },
  "local, pieced": async () => {
    const root = scratch();
    const ws = localWorkspace(root);
    return onFolder(root, piecedWorkspace(byHandle(ws), runBigWrites({ piece: PIECE }).pieces(ws)));
  },
  "archil, pieced": async () => {
    const disk = new FakeArchilDisk();
    const ws = archilWorkspace(disk, ROOT);
    return onDisk(disk, piecedWorkspace(byHandle(ws), runBigWrites({ piece: PIECE }).pieces(ws)));
  },
};

/** `size` bytes of `fill`, so two saves' files differ in every byte. */
const filled = (fill, size = 3 * PIECE + 1) => Buffer.alloc(size, fill);
const same = (a, b) => a !== undefined && b !== undefined && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

for (const [name, make] of Object.entries(BACKENDS)) {
  test(`${name}: two saves of one path at once: exactly one is saved, the other answers held, and the file is the saved one's`, async () => {
    const { ws, onDisk } = await make();
    const mine = filled(0x61);
    const theirs = filled(0x62);
    const answers = await Promise.all([
      saveOnce(ws, "c/one.txt", mine, { checkThenWrite: true }),
      saveOnce(ws, "c/one.txt", theirs, { checkThenWrite: true }),
    ]);
    const saved = answers.flatMap((answer, i) => ("saved" in answer ? [i] : []));
    assert.equal(saved.length, 1, `exactly one saved: ${JSON.stringify(answers)}`);
    assert.deepEqual(answers[1 - saved[0]], { held: "file" }, "the other answers what is there, kept");
    assert.ok(same(onDisk("c/one.txt"), [mine, theirs][saved[0]]), "the file on disk is the one that answered saved");
  });

  test(`${name}: saves of different paths at once are all saved, each file its own bytes`, async () => {
    const { ws, onDisk } = await make();
    const files = Array.from({ length: 6 }, (_, i) => [`c/${i % 2 ? "odd" : "even"}/${i}.txt`, filled(0x41 + i)]);
    const answers = await Promise.all(files.map(([path, bytes]) => saveOnce(ws, path, bytes, { checkThenWrite: true })));
    assert.deepEqual(answers, files.map(() => ({ saved: true })));
    for (const [path, bytes] of files) assert.ok(same(onDisk(path), bytes), `${path} holds its own bytes`);
  });
}

/** Whether `ready()` holds within a bounded number of turns of the event loop (the fake disk answers in a few). */
async function within(ready, turns = 500) {
  for (let turn = 0; turn < turns; turn++) {
    if (ready()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return ready();
}
/** The puts and creates the fake disk was sent for `key`. */
const putsOf = (disk, key) => disk.calls.filter((call) => (call.op === "putObject" || call.op === "createObject") && call.key === `${ROOT}/${key}`).length;

test("archil: while one save's put is not yet acknowledged, a save of the same path waits for it and then answers held, and a save of another path is not held up by it", async () => {
  const { ws, disk, onDisk } = await BACKENDS.archil();
  let acknowledge;
  disk.hold = new Promise((resolve) => { acknowledge = () => { disk.hold = undefined; resolve(); }; });
  const first = saveOnce(ws, "c/one.txt", "first", { checkThenWrite: true });
  assert.ok(await within(() => putsOf(disk, "c/one.txt") === 1), "the first save's put was made");
  let secondDone = false;
  const second = saveOnce(ws, "c/one.txt", "second", { checkThenWrite: true }).finally(() => { secondDone = true; });
  const other = saveOnce(ws, "d/two.txt", "other", { checkThenWrite: true });
  assert.ok(await within(() => putsOf(disk, "d/two.txt") === 1), "a save of another path reached its put while the first one's was held");
  assert.equal(putsOf(disk, "c/one.txt"), 1, "the save of the same path made no put of its own while the first was held");
  assert.equal(secondDone, false, "and did not answer");
  acknowledge();
  assert.deepEqual(await Promise.all([first, second, other]), [{ saved: true }, { held: "file" }, { saved: true }]);
  assert.equal(Buffer.from(onDisk("c/one.txt")).toString("utf8"), "first");
  assert.equal(Buffer.from(onDisk("d/two.txt")).toString("utf8"), "other");
});

test("a save that throws lets the next save of that path go ahead, and a later one still answers held", async () => {
  const { ws, onDisk } = await BACKENDS.archil();
  let fail = true;
  const failing = new Proxy(ws, { get: (target, key) => {
    if (key === "write" || key === "writeNew") return async (path, data) => { if (fail) { fail = false; throw new Error("the disk is full"); } return target[key](path, data); };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const [a, b] = await Promise.allSettled([
    saveOnce(failing, "c/one.txt", "first", { checkThenWrite: true }),
    saveOnce(failing, "c/one.txt", "second", { checkThenWrite: true }),
  ]);
  assert.equal(a.status, "rejected");
  assert.match(String(a.reason?.message), /the disk is full/);
  assert.deepEqual(b, { status: "fulfilled", value: { saved: true } }, "the second save went ahead once the first failed");
  assert.equal(Buffer.from(onDisk("c/one.txt")).toString("utf8"), "second");
  assert.deepEqual(await saveOnce(failing, "c/one.txt", "third", { checkThenWrite: true }), { held: "file" });
});

test("web_save: two calls saving one path at once (one turn's two tool calls) on an Archil run disk: one answers ok, the other the 'already holds' refusal, and the file is the ok one's", async () => {
  const { ws, onDisk } = await BACKENDS.archil();
  const google = Buffer.from(`User-agent: *\n${"Disallow: /search\n".repeat(40)}`);
  const github = Buffer.from(`User-agent: *\n${"Disallow: /*/pulse\n".repeat(90)}`);
  const answers = { "https://www.google.com/robots.txt": google, "https://github.com/robots.txt": github };
  const guard = {
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url) => {
      const body = answers[String(url)];
      return body ? new Response(body, { status: 200, headers: { "content-type": "text/plain" } }) : new Response("Not here.", { status: 404 });
    },
  };
  const tool = webSaveTool(() => ws, () => guard, saveSlots(4));
  const call = (url) => tool.execute({ url, path: "c/one.txt" }, undefined, undefined).then((result) => result.details);
  const [first, second] = await Promise.all([call("https://www.google.com/robots.txt"), call("https://github.com/robots.txt")]);
  const oks = [first, second].filter((answer) => answer.ok === true);
  assert.equal(oks.length, 1, `exactly one ok: ${JSON.stringify([first, second])}`);
  const refused = [first, second].find((answer) => answer.ok !== true);
  assert.match(refused.refused ?? "", /c\/one\.txt already holds a file; web_save never overwrites/);
  const winner = oks[0].url === "https://github.com/robots.txt" ? github : google;
  assert.equal(oks[0].bytes, winner.length, "the ok answer's bytes are the file's");
  assert.ok(same(onDisk("c/one.txt"), winner), "the file on disk is the one that answered ok");
});
