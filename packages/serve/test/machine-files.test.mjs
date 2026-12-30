// What a run that works on a machine's own disk is given and what it made, copied between its folder on this server and
// the folder of its own files on the machine (serve/src/runner/machine-files.ts). The machine is somebody else's and may
// lie: a real folder stands for its disk, and where a case needs a machine that lies, its answers are written by hand.
// Each case asserts what the run's folder on this server holds afterwards, or what the machine was asked.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { registerMachineOutputs } from "../dist/runner/final-sync.js";
import { copyIn, leftOutLine, OUTPUT_BOUNDS, outputsOf } from "../dist/runner/machine-files.js";
import { workspaceAt } from "../dist/workspace/index.js";
import { machineDisk } from "../dist/workspace/machine-disk.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const REPO = "/work/repo";
const FILES = "/work/.run";
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Files at their paths under `root`, their folders made. */
const lay = (root, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
/** Every regular file under `root`, by path, and what it holds. */
const held = (root) => Object.fromEntries(readdirSync(root, { recursive: true }).sort().filter((path) => lstatSync(join(root, path)).isFile()).map((path) => [path, readFileSync(join(root, path), "utf8")]));

/** What a copy given 300 ms says of a file it had no time for. */
const LATE = "was not copied in the 0.3 s one copy may take";

/** Keeps this process up until its answer is called: a copy's own clock (AbortSignal.timeout) does not. */
const stayAlive = () => { const timer = setInterval(() => {}, 1_000); return () => clearInterval(timer); };

/** A machine with the owner's folder and the run's own files, and the run's folder on this server. `machine` and `server`:
 *  where the last two are on this host. */
function setUp({ given = {}, made = {}, options = {} } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-machine-files-")));
  dirs.push(dir);
  const [repo, machine, server] = ["repo", "machine", "server"].map((name) => join(dir, name));
  for (const folder of [repo, machine, server]) mkdirSync(folder);
  lay(server, given);
  lay(machine, made);
  const computer = fakeComputer(undefined, { ...options, folders: { [REPO]: repo, [FILES]: machine } });
  const run = workspaceAt(server);
  const asked = (method) => computer.calls.filter(([one]) => one === method).map(([, params]) => params);
  /** A claim's copies of outputs/, with how much each brought. `outputs`: the same, by what was copied and left out alone. */
  const whole = (bounds = {}) => outputsOf({ client: computer.client, files: FILES }, run, { ...OUTPUT_BOUNDS, ...bounds });
  const outputs = (bounds) => {
    const copy = whole(bounds);
    return async (signal) => {
      const { copied, left } = await copy(signal);
      return { copied, left };
    };
  };
  return { dir, machine, server, computer, run, asked, files: machineDisk(computer, { folder: REPO, files: FILES }).files, whole, outputs };
}

test("what the run was given goes to the machine once; what the agent changed there since is kept", async () => {
  const given = { "inputs/message.md": "do it", "inputs/a.csv": "1,2", "inputs/deep/er/b.txt": "b", "inputs/big.bin": "x".repeat(3 * 1024 * 1024) };
  const { machine, run, files } = setUp({ given: { ...given, "notes.md": "the run's, never given" } });
  assert.deepEqual(await copyIn(run, files), { files: 4, bytes: 5 + 3 + 1 + 3 * 1024 * 1024 });
  assert.deepEqual(held(machine), given);
  writeFileSync(join(machine, "inputs/a.csv"), "changed there");
  const read = [];
  const watched = new Proxy(run, { get: (on, name) => (name === "read" ? (path) => { read.push(path); return on.read(path); } : on[name].bind(on)) });
  assert.deepEqual(await copyIn(watched, files), { files: 0, bytes: 0 });
  assert.equal(held(machine)["inputs/a.csv"], "changed there");
  assert.deepEqual(read, [], "what is there already is not read again");
});

test("a message's files go in by their folder alone", async () => {
  const { machine, run, files } = setUp({ given: { "inputs/a.csv": "1", "inputs/m2/b.csv": "2" } });
  assert.deepEqual(await copyIn(run, files, { under: "inputs/m2" }), { files: 1, bytes: 1 });
  assert.deepEqual(held(machine), { "inputs/m2/b.csv": "2" });
});

test("a run given nothing copies nothing, and asks the machine nothing", async () => {
  const { run, files, computer } = setUp();
  assert.deepEqual(await copyIn(run, files), { files: 0, bytes: 0 });
  assert.deepEqual(computer.calls, []);
});

test("a copy cut half way fails in the machine's words, and the next one brings what is left", async () => {
  const given = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [`inputs/${name}`, name]));
  const { machine, run, files, computer } = setUp({ given });
  let moves = 0;
  let cut = true;
  const real = computer.client.call;
  computer.client.call = async (method, params) => (method === "files.move" && cut && ++moves > 2 ? { ok: false, error: { code: "vendor", message: "the disk is full" } } : real(method, params));
  await assert.rejects(copyIn(run, files), /the disk is full/);
  const before = Object.keys(held(machine)).length;
  assert.equal(before, 2);
  cut = false;
  assert.deepEqual(await copyIn(run, files), { files: 4, bytes: 4 });
  assert.deepEqual(held(machine), given);
});

test("a link in the way is never written through: the first claim's copy fails on it, a later one's passes it by", async () => {
  const { dir, machine, run, files } = setUp({ given: { "inputs/a.csv": "1" } });
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(machine, "inputs"));
  await assert.rejects(copyIn(run, files), /symbolic link/);
  assert.deepEqual(await copyIn(run, files, { later: true }), { files: 0, bytes: 0 });
  assert.deepEqual(readdirSync(join(dir, "elsewhere")), []);
});

test("a machine that is gone fails a later claim's copy too", async () => {
  const { run, files, computer } = setUp({ given: { "inputs/a.csv": "1" } });
  computer.client.call = async () => { throw new Error("the connection is closed"); };
  await assert.rejects(copyIn(run, files, { later: true }));
});

test("a claim let go writes nothing more on the machine", async () => {
  const { machine, run, files } = setUp({ given: { "inputs/a.csv": "1" } });
  await assert.rejects(copyIn(run, files, { signal: AbortSignal.abort(new Error("let go")) }), /let go/);
  assert.deepEqual(readdirSync(machine), []);
});

test("what the agent put in outputs/ is in the run's files after the turn; the next copy reads only what changed", async () => {
  const { machine, server, outputs, asked } = setUp({ made: { "outputs/report.md": "one", "outputs/shots/1.png": "png", "outputs/empty": "", "background/1/output.log": "a log", "tmp/x": "x" }, options: { page: 2 } });
  const copy = outputs();
  assert.deepEqual(await copy(), { copied: ["outputs/empty", "outputs/report.md", "outputs/shots/1.png"], left: [] });
  assert.deepEqual(held(server), { "outputs/empty": "", "outputs/report.md": "one", "outputs/shots/1.png": "png" });
  const reads = asked("files.read").length;
  writeFileSync(join(machine, "outputs/report.md"), "the second");
  rmSync(join(machine, "outputs/shots"), { recursive: true });
  assert.deepEqual(await copy(), { copied: ["outputs/report.md"], left: [] });
  assert.deepEqual(asked("files.read").slice(reads).map(({ path }) => path), [`${FILES}/outputs/report.md`]);
  assert.deepEqual(held(server), { "outputs/empty": "", "outputs/report.md": "the second", "outputs/shots/1.png": "png" }, "one removed on the machine stays in the run's files");
});

test("no outputs/ is nothing to copy; an outputs/ that is a link or a file is said, and not read", async () => {
  const none = setUp();
  assert.deepEqual(await none.outputs()(), { copied: [], left: [] });
  const file = setUp({ made: { outputs: "a file" } });
  const link = setUp({ made: { "secret/key": "s" } });
  symlinkSync(join(link.machine, "secret"), join(link.machine, "outputs"));
  for (const one of [file, link]) {
    assert.deepEqual(await one.outputs()(), { copied: [], left: [{ path: "outputs", why: "is not a folder" }] });
    assert.deepEqual([readdirSync(one.server), one.asked("files.list"), one.asked("files.read")], [[], [], []]);
  }
});

test("links, pipes and dot-names are never read; the first two are said", async () => {
  const { dir, machine, server, outputs, asked } = setUp({ made: { "outputs/ok.txt": "ok", "outputs/.env": "K=v", "outputs/.git/config": "x" } });
  writeFileSync(join(dir, "outside"), "outside");
  symlinkSync(join(dir, "outside"), join(machine, "outputs/link.txt"));
  symlinkSync(dir, join(machine, "outputs/folder-link"));
  assert.equal(spawnSync("mkfifo", [join(machine, "outputs/pipe")]).status, 0);
  assert.deepEqual(await outputs()(), { copied: ["outputs/ok.txt"], left: [{ path: "outputs/folder-link", why: "is a link" }, { path: "outputs/link.txt", why: "is a link" }, { path: "outputs/pipe", why: "is not a regular file" }] });
  assert.deepEqual(held(server), { "outputs/ok.txt": "ok" });
  assert.deepEqual(asked("files.read").map(({ path }) => path), [`${FILES}/outputs/ok.txt`]);
});

/** A listing written by hand: what a machine that lies says is in outputs/. */
const listing = (computer, entries, more = {}) => { computer.overrides["files.list"] = () => ({ entries: entries.map((entry) => ({ type: "file", size: 1, mode: 0o644, mtimeMs: 1, uid: 0, gid: 0, ...entry })), truncated: false, ...more }); };

test("no name a machine gives puts a file anywhere but under outputs/", async () => {
  const { dir, server, computer, outputs } = setUp({ made: { "outputs/ok.txt": "ok" } });
  computer.overrides["files.read"] = () => ({ data: Buffer.from("x").toString("base64"), eof: true, size: 1 });
  const under = `${FILES}/outputs`;
  listing(computer, [`${under}/../../evil`, `${under}/a/../../evil`, "/etc/evil", `${FILES.replace("run", "ran")}/outputs/evil`, "evil", under, `${under}/`, `${under}/a//b`, `${under}/a\\..\\evil`, `${under}/nul\0x`, `${under}/${"n".repeat(300)}`, `${under}/${"long/".repeat(300)}x`, `${under}/ok.txt`].map((path) => ({ path })));
  const { copied, left } = await outputs()();
  assert.deepEqual(copied, ["outputs/ok.txt"]);
  assert.deepEqual([...new Set(left.map(({ why }) => why))], ["has a name a run's files can't have"]);
  assert.equal(left.length, 5);
  assert.deepEqual(held(server), { "outputs/ok.txt": "x" });
  assert.deepEqual(readdirSync(dir).sort(), ["machine", "repo", "server"]);
});

test("a file over the bound is not read; one that says it is small and never ends is dropped each time it goes past its size", async () => {
  const { server, outputs, asked } = setUp({ made: { "outputs/big": "x".repeat(5000), "outputs/small": "y" } });
  assert.deepEqual(await outputs({ fileBytes: 1024 * 1024 * 2, bytes: 4000 })(), { copied: ["outputs/small"], left: [{ path: "outputs/big", why: "does not fit in the 0 MB a run keeps" }] });
  assert.deepEqual(asked("files.read").map(({ path }) => path), [`${FILES}/outputs/small`]);

  const endless = setUp({ made: { "outputs/endless": "z", "outputs/then": "t" } });
  let sent = 0;
  const real = endless.computer.client.call;
  endless.computer.client.call = async (method, params) => {
    if (method !== "files.read" || !params.path.endsWith("endless")) return real(method, params);
    sent += params.length;
    return { ok: true, value: { data: Buffer.alloc(params.length).toString("base64"), eof: false, size: 1 } };
  };
  assert.deepEqual(await endless.outputs()(), { copied: ["outputs/then"], left: [{ path: "outputs/endless", why: "kept changing while it was read" }] });
  assert.ok(sent <= 2 * 1024 * 1024, `${sent} bytes of a file that says it holds one`);
  assert.deepEqual([held(server), held(endless.server)], [{ "outputs/small": "y" }, { "outputs/then": "t" }]);
});

test("the bounds on files and bytes are the run's, over its turns and its claims", async () => {
  const { machine, server, outputs } = setUp({ made: { "outputs/a": "aaaa", "outputs/b": "bbbb" } });
  const bounds = { files: 3, bytes: 12 };
  assert.deepEqual((await outputs(bounds)()).copied, ["outputs/a", "outputs/b"]);
  rmSync(join(machine, "outputs"), { recursive: true });
  lay(machine, { "outputs/a": "AAAAAA", "outputs/c": "cc", "outputs/d": "d" });
  // Another claim: d is the smallest and fits as the third file, c is a fourth, a grows by 2 in its own place.
  const later = outputs(bounds);
  assert.deepEqual(await later(), { copied: ["outputs/d", "outputs/a"], left: [{ path: "outputs/c", why: "is one more than the 3 files a run keeps" }] });
  writeFileSync(join(machine, "outputs/d"), "ddd");
  assert.deepEqual((await later()).left, [{ path: "outputs/c", why: "is one more than the 3 files a run keeps" }, { path: "outputs/d", why: "does not fit in the 0 MB a run keeps" }]);
  assert.deepEqual(held(server), { "outputs/a": "AAAAAA", "outputs/b": "bbbb", "outputs/d": "d" });
});

test("small files are read and saved four at a time, a bigger one alone after them", async () => {
  const small = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`outputs/${String(i).padStart(2, "0")}.csv`, `row ${i}`]));
  const big = { "outputs/film.bin": "f".repeat(1024 * 1024 + 1), "outputs/more.bin": "m".repeat(1024 * 1024 + 2) };
  const { computer, run, server, whole } = setUp({ made: { ...small, ...big } });
  const [going, seen] = [new Set(), []];
  /** `work` on `path` with what else was under way as it began. Each takes some time, so what may overlap does. */
  const during = async (path, work) => {
    going.add(path);
    seen.push([path, [...going]]);
    await new Promise((done) => setTimeout(done, 10));
    return await work().finally(() => going.delete(path));
  };
  const [call, write] = [computer.client.call, run.write.bind(run)];
  computer.client.call = (method, params) => (method === "files.read" ? during(params.path.slice(FILES.length + 1), () => call(method, params)) : call(method, params));
  run.write = (path, bytes) => during(path, () => write(path, bytes));
  const { copied, left, bytes } = await whole()();
  assert.deepEqual([copied, left], [[...Object.keys(small), ...Object.keys(big)], []], "named the smallest first, whichever was done first");
  assert.equal(bytes, Object.values({ ...small, ...big }).join("").length);
  assert.deepEqual(held(server), { ...small, ...big });
  assert.equal(Math.max(...seen.map(([, all]) => all.length)), 4);
  for (const [path, all] of seen) if (path in big) assert.deepEqual(all, [path]);
});

test("files read side by side stay within the run's bounds together, whatever size the machine says they have", async () => {
  const four = { "outputs/a": "aaaa", "outputs/b": "bbbb", "outputs/c": "cccc", "outputs/d": "dddd" };
  const full = setUp({ made: four });
  const why = "does not fit in the 0 MB a run keeps";
  assert.deepEqual(await full.outputs({ bytes: 9 })(), { copied: ["outputs/a", "outputs/b"], left: [{ path: "outputs/c", why }, { path: "outputs/d", why }] });
  // Each grows after it was listed: any one of them would still fit, and all of them do not.
  const grown = setUp({ made: four });
  const real = grown.computer.client.call;
  grown.computer.client.call = async (method, params) => {
    const answer = await real(method, params);
    if (method === "files.list") for (const path of Object.keys(four)) writeFileSync(join(grown.machine, path), "x".repeat(10));
    return answer;
  };
  const { copied, left, bytes } = await grown.whole({ bytes: 24 })();
  assert.deepEqual([copied.length, left.map((one) => one.why), bytes], [2, [why, why], 20]);
  assert.equal(Object.values(held(grown.server)).join("").length, 20);
  const few = setUp({ made: four });
  assert.deepEqual((await few.outputs({ files: 3 })()).copied, ["outputs/a", "outputs/b", "outputs/c"]);
  assert.equal(Object.keys(held(few.server)).length, 3);
});

test("a file that can't be read or saved takes no other's place", async () => {
  const made = { "outputs/a": "a", "outputs/b": "bb", "outputs/c": "ccc" };
  const unread = setUp({ made });
  const real = unread.computer.client.call;
  unread.computer.client.call = async (method, params) => (method === "files.read" && params.path.endsWith("/a") ? { ok: false, error: { code: "denied", message: "no" } } : real(method, params));
  const unsaved = setUp({ made });
  const write = unsaved.run.write.bind(unsaved.run);
  unsaved.run.write = async (path, bytes) => { if (path.endsWith("/a")) throw new Error("no"); return write(path, bytes); };
  for (const [one, why] of [[unread, "could not be read"], [unsaved, "could not be saved"]]) for (const bounds of [{ files: 2 }, { bytes: 5 }]) {
    assert.deepEqual(await one.outputs(bounds)(), { copied: ["outputs/b", "outputs/c"], left: [{ path: "outputs/a", why }] }, JSON.stringify(bounds));
    assert.deepEqual(held(one.server), { "outputs/b": "bb", "outputs/c": "ccc" });
    rmSync(join(one.server, "outputs"), { recursive: true });
  }
});

test("a file that got smaller gives its room to others once it is saved, and never where it can't be read or saved", async () => {
  const bounds = { bytes: 20 };
  const why = "does not fit in the 0 MB a run keeps";
  const [ten, nine] = ["x".repeat(10), "n".repeat(9)];
  /** A run that holds all it may, a and b; then a is 1 byte on the machine, and a new c needs the 9 that leaves. */
  const world = async () => {
    const one = setUp({ made: { "outputs/a": ten, "outputs/b": ten } });
    const copy = one.outputs(bounds);
    assert.deepEqual((await copy()).copied, ["outputs/a", "outputs/b"]);
    lay(one.machine, { "outputs/a": "1", "outputs/c": nine });
    return { ...one, copy };
  };
  const saved = await world();
  assert.deepEqual(await saved.copy(), { copied: ["outputs/a", "outputs/c"], left: [] });
  assert.deepEqual(held(saved.server), { "outputs/a": "1", "outputs/b": ten, "outputs/c": nine });
  const unsaved = await world();
  const write = unsaved.run.write.bind(unsaved.run);
  unsaved.run.write = async (path, bytes) => { if (path.endsWith("/a")) throw new Error("no"); return write(path, bytes); };
  const unread = await world();
  const real = unread.computer.client.call;
  unread.computer.client.call = async (method, params) => (method === "files.read" && params.path.endsWith("/a") ? { ok: false, error: { code: "denied", message: "no" } } : real(method, params));
  for (const [one, said] of [[unsaved, "could not be saved"], [unread, "could not be read"]]) {
    assert.deepEqual(await one.copy(), { copied: [], left: [{ path: "outputs/a", why: said }, { path: "outputs/c", why }] });
    assert.deepEqual(held(one.server), { "outputs/a": ten, "outputs/b": ten }, "20 bytes and no more");
  }
});

test("a listing that never ends does", async () => {
  const { computer, outputs, asked } = setUp({ made: { "outputs/ok.txt": "ok" } });
  let next = 0;
  computer.overrides["files.list"] = () => ({ entries: Array.from({ length: 1000 }, () => ({ path: `${FILES}/outputs/d${next++}`, type: "dir", size: 0, mode: 0o755, mtimeMs: 1, uid: 0, gid: 0 })), truncated: true });
  assert.deepEqual(await outputs()(), { copied: [], left: [{ path: "outputs", why: "holds more than 5000 files and folders, and the rest were not looked at" }] });
  assert.equal(asked("files.list").length, 6);
});

test("a machine that stops answering holds the turn no longer than the bound, and is asked nothing after it", async (t) => {
  const { computer, whole, server } = setUp({ made: { "outputs/a": "a", "outputs/b": "b", "outputs/c": "c", "outputs/then.bin": "t".repeat(1024 * 1024 + 1) } });
  t.after(stayAlive());
  const real = computer.client.call;
  const reads = [];
  computer.client.call = (method, params) => {
    if (method === "files.read") reads.push(params.path);
    return method === "files.read" && params.path.endsWith("/b") ? new Promise(() => {}) : real(method, params);
  };
  const started = Date.now();
  const { copied, left, late } = await whole({ ms: 300 })();
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual([copied, late], [["outputs/a", "outputs/c"], true]);
  assert.deepEqual(left, ["outputs/b", "outputs/then.bin"].map((path) => ({ path, why: LATE })));
  assert.deepEqual(reads.map((path) => path.at(-1)), ["a", "b", "c"]);
  assert.deepEqual(held(server), { "outputs/a": "a", "outputs/c": "c" });
});

test("a machine whose connection is gone is said not to answer, never that the time was up", async () => {
  const gone = [async () => ({ ok: false, error: { code: "gone", goneReason: "not_connected", message: "the connection broke" } }), async () => ({ ok: false, error: { code: "timeout", message: "no answer" } }), async () => { throw new Error("the socket is closed"); }];
  for (const answer of gone) for (const method of ["files.stat", "files.list", "files.read"]) {
    const { computer, whole } = setUp({ made: { "outputs/a": "a" } });
    const real = computer.client.call;
    computer.client.call = (asked, params) => (asked === method ? answer() : real(asked, params));
    const { copied, left, late } = await whole()();
    assert.deepEqual([copied, left, late], [[], [{ path: method === "files.read" ? "outputs/a" : "outputs", why: "was not copied: the machine did not answer" }], false], method);
  }
});

test("a copy after a turn is on the runner's log with how long it took and how much it brought; what it left out for time is served as such", async () => {
  const answers = [
    { copied: ["outputs/a", "outputs/b"], left: [], bytes: 70, late: false },
    { copied: [], left: [], bytes: 0, late: false },
    { copied: [], left: [{ path: "outputs/film", why: LATE }], bytes: 0, late: true },
    { copied: [], left: [{ path: "outputs/link", why: "is a link" }], bytes: 0, late: false },
  ];
  const [hooks, marks, notes] = [[], [], []];
  const register = { beforeRelease: (hook) => hooks.push(hook), beforeJobEnd: () => {} };
  registerMachineOutputs(register, async () => answers.shift(), { provider: "archil", redact: (text) => text, log: () => {}, mark: (step, at, fields) => marks.push([step, typeof at, fields]) });
  const harness = { commit: async (write) => write({ appendEntry: async (_root, entry) => void notes.push(entry.data) }) };
  while (answers.length) await hooks[0](harness);
  assert.deepEqual(marks, [
    ["computer.copy_out", "number", { files: 2, bytes: 70, left: 0 }],
    ["computer.copy_out", "number", { files: 0, bytes: 0, left: 0 }],
    ["computer.copy_out", "number", { files: 0, bytes: 0, left: 1 }],
    ["computer.copy_out", "number", { files: 0, bytes: 0, left: 1 }],
  ]);
  assert.deepEqual(notes.map(({ words, code, timed_out }) => [words, code, timed_out]), [
    [`Not saved in the run's files: "outputs/film" ${LATE}.`, "timeout", true],
    ['Not saved in the run\'s files: "outputs/link" is a link.', "left_out", false],
  ]);
});

test("a stop taken while the copy before the job's end hangs ends its wait within seconds, unsaid; the release's copy brings the file", async (t) => {
  t.after(stayAlive());
  const { computer, server, whole } = setUp({ made: { "outputs/report.md": "the report" } });
  const real = computer.client.call;
  let hangs = true;
  computer.client.call = (method, params) => (method === "files.read" && hangs ? new Promise(() => {}) : real(method, params));
  const [ends, releases, notes, lines] = [[], [], [], []];
  registerMachineOutputs({ beforeJobEnd: (hook) => ends.push(hook), beforeRelease: (hook) => releases.push(hook) }, whole({ ms: 8_000 }), { provider: "archil", redact: (text) => text, log: (line) => lines.push(line), mark: () => {} });
  const harness = { commit: async (write) => write({ appendEntry: async (_root, entry) => void notes.push(entry) }) };
  let stopped = false;
  setTimeout(() => (stopped = true), 50);
  const began = performance.now();
  await ends[0](harness, { extend: () => {}, leaving: () => stopped });
  assert.ok(performance.now() - began < 5_000);
  assert.deepEqual([notes, lines, held(server)], [[], [], {}]);
  hangs = false;
  await releases[0](harness, { extend: () => {}, ending: true });
  assert.deepEqual([notes, lines, held(server)], [[], [], { "outputs/report.md": "the report" }]);
});

test("the smallest files are copied first, so one that takes all the time leaves out none that is smaller, whatever its name", async (t) => {
  const { computer, machine, outputs, server } = setUp({ made: { "outputs/a.bin": "x".repeat(2 * 1024 * 1024), "outputs/report.md": "the report", "outputs/data/rows.csv": "1,2", "outputs/b.csv": "3,4" } });
  t.after(stayAlive());
  const real = computer.client.call;
  // The first half of the big one comes, and then no more of it.
  computer.client.call = (method, params) => (method === "files.read" && params.path.endsWith("/a.bin") && params.offset > 0 ? new Promise(() => {}) : real(method, params));
  const copy = outputs({ ms: 300 });
  assert.deepEqual(await copy(), { copied: ["outputs/b.csv", "outputs/data/rows.csv", "outputs/report.md"], left: [{ path: "outputs/a.bin", why: LATE }] });
  // The next turn's: the big one is late again, and what is new still comes.
  lay(machine, { "outputs/z.png": "png" });
  assert.deepEqual(await copy(), { copied: ["outputs/z.png"], left: [{ path: "outputs/a.bin", why: LATE }] });
  assert.deepEqual(held(server), { "outputs/b.csv": "3,4", "outputs/data/rows.csv": "1,2", "outputs/report.md": "the report", "outputs/z.png": "png" });
});

test("a file that grows as it is read is left once more of it came than it said, and is read again only after every other file", async () => {
  const chunk = 512 * 1024;
  const { machine, server, computer, outputs } = setUp({ made: { "outputs/a.log": "a", "outputs/film.bin": "f".repeat(3 * chunk) } });
  const read = [];
  const real = computer.client.call;
  computer.client.call = (method, params) => {
    if (method === "files.read") {
      read.push(params.path.slice(`${FILES}/outputs/`.length));
      // It grows by more than one read takes, before each: its end is never reached.
      if (read.at(-1) === "a.log") appendFileSync(join(machine, "outputs/a.log"), "a".repeat(2 * chunk));
    }
    return real(method, params);
  };
  assert.deepEqual(await outputs()(), { copied: ["outputs/film.bin"], left: [{ path: "outputs/a.log", why: "kept changing while it was read" }] });
  assert.deepEqual(Object.keys(held(server)), ["outputs/film.bin"]);
  assert.deepEqual(read.slice(0, 4), ["a.log", "film.bin", "film.bin", "film.bin"]);
  // Three times, each as far as it said it goes and one read more: 1, 3 and 9 reads.
  assert.equal(read.filter((name) => name === "a.log").length, 13);
});

test("a save that hangs holds the turn no longer than the bound, nor a claim that is let go; the next copy begins once it has landed", async (t) => {
  const { machine, server, run, outputs } = setUp({ made: { "outputs/a": "a", "outputs/b": "old", "outputs/c": "the largest" } });
  t.after(stayAlive());
  const [real, begun] = [run.write.bind(run), []];
  let land;
  run.write = (path, bytes) => (begun.push(path), path === "outputs/b" && !land ? new Promise((resolve) => (land = () => resolve(real(path, bytes)))) : real(path, bytes));
  const copy = outputs({ ms: 300 });
  assert.deepEqual(await copy(), { copied: ["outputs/a", "outputs/c"], left: [{ path: "outputs/b", why: LATE }] });
  writeFileSync(join(machine, "outputs/b"), "newer");
  assert.deepEqual(await copy(), { copied: [], left: [{ path: "outputs", why: LATE }] });
  const claim = new AbortController();
  setTimeout(() => claim.abort(new Error("another runner has the run")), 20);
  await assert.rejects(copy(claim.signal), /another runner has the run/);
  assert.deepEqual(begun.sort(), ["outputs/a", "outputs/b", "outputs/c"]);
  land();
  assert.deepEqual(await copy(), { copied: ["outputs/b"], left: [] });
  assert.deepEqual(held(server), { "outputs/a": "a", "outputs/b": "newer", "outputs/c": "the largest" });
});

test("a machine that answers in another shape is one that can't be read; the run goes on", async () => {
  const { computer, outputs } = setUp({ made: { "outputs/a": "a" } });
  computer.overrides["files.read"] = () => ({ eof: true });
  assert.deepEqual(await outputs()(), { copied: [], left: [{ path: "outputs/a", why: "could not be read" }] });
  computer.overrides["files.list"] = () => ({});
  assert.deepEqual(await outputs()(), { copied: [], left: [{ path: "outputs", why: "could not be read" }] });
});

test("a claim let go in the middle of a copy ends it with its reason, and nothing is saved after", async () => {
  const { computer, outputs, server } = setUp({ made: { "outputs/a": "a", "outputs/b": "b".repeat(1024 * 1024 + 1) } });
  const claim = new AbortController();
  const real = computer.client.call;
  computer.client.call = async (method, params) => {
    const answer = await real(method, params);
    if (method === "files.read" && params.path.endsWith("/b")) claim.abort(new Error("another runner has the run"));
    return answer;
  };
  await assert.rejects(outputs()(claim.signal), /another runner has the run/);
  assert.deepEqual(held(server), { "outputs/a": "a" });
});

test("a file that changes while it is read is saved as one version of it, or left out", async () => {
  const path = "outputs/log";
  const old = "o".repeat(1024 * 1024);
  const fresh = "n".repeat(1024 * 1024 + 5);
  let done = false;
  const once = setUp({ made: { [path]: old }, options: { onRead: () => { if (!done) { done = true; writeFileSync(join(once.machine, path), fresh); } } } });
  assert.deepEqual(await once.outputs()(), { copied: [path], left: [] });
  assert.equal(held(once.server)[path], fresh);
  const always = setUp({ made: { [path]: old }, options: { onRead: () => appendFileSync(join(always.machine, path), "more") } });
  assert.deepEqual(await always.outputs()(), { copied: [], left: [{ path, why: "kept changing while it was read" }] });
  assert.deepEqual(held(always.server), {});
});

test("a file the run's folder can't take is said, and the others are saved", async () => {
  const { server, outputs } = setUp({ given: { "outputs/a": "a file from an earlier turn" }, made: { "outputs/a/b": "b", "outputs/c": "c" } });
  assert.deepEqual(await outputs()(), { copied: ["outputs/c"], left: [{ path: "outputs/a/b", why: "could not be saved" }] });
  assert.deepEqual(held(server), { "outputs/a": "a file from an earlier turn", "outputs/c": "c" });
  assert.equal(existsSync(join(server, "outputs/a/b")), false);
});

test("what was left out is one line, its names quoted and cut, the rest counted", () => {
  assert.equal(leftOutLine([]), undefined);
  assert.equal(leftOutLine([{ path: "outputs/a\nb", why: "is a link" }]), 'Not saved in the run\'s files: "outputs/a\\nb" is a link.');
  const many = leftOutLine(Array.from({ length: 12 }, (_, i) => ({ path: `outputs/${i}${"x".repeat(900)}`, why: "is a link" })));
  assert.match(many, /; and 2 more\.$/);
  assert.ok(many.length < 3_000);
});
