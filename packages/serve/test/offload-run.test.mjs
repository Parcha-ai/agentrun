// One command on the run's second computer (workspace/offload-run.ts), and the tool that asks for it (offload-tool.ts):
// what is copied and what stays behind, the command's results, and who may use it. Both computers are folders of this
// machine with real programs; none is rented, and no key or network is used.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { syncingClient } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const { CopyRoom, OFFLOAD_HELD_BYTES, offloadAsk, offloadRun, secretName } = await import("../dist/workspace/offload-run.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { heldFor } = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { childDeps } = await import("../dist/runner/run-child-deps.js");
const { withinCarried } = await import("../dist/paid-calls.js");
const { OFFLOAD_DESCRIPTION } = await import("../dist/offload-names.js");
const { bindOffload, offloadRegistration } = await import("../dist/offload-tool.js");
const { setHeld } = await import("../dist/runner/held.js");
const { toolsView } = await import("../dist/tools.js");
const { saveToolSettings } = await import("../dist/tool-plane.js");
const { heldRoute } = await import("../dist/computer-held-routes.js");

const HELD = "held-value-0123456789abcdef";
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const put = (dir, files) => {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
};

/** A computer whose disk is `dir`, every program real, its TMPDIR there. */
function machine(dir, more) {
  const computer = fakeComputer(dir, { folders: { [dir]: dir, "/work": join(dir, "work") }, exec: ({ argv, cwd = dir }) => {
    const ran = spawnSync(argv[0], argv.slice(1).map((arg) => (arg.startsWith("/work/") ? join(dir, arg) : arg)), { cwd, env: { PATH: process.env.PATH, TMPDIR: join(dir, "tmp") }, maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr, timedOut: false, truncated: false };
  } });
  mkdirSync(join(dir, "tmp"), { recursive: true });
  realProcesses(computer, dir, more);
  // One file pulled: a tar of it alone, a piece a read, as computerd answers.
  const pulls = new Map();
  computer.overrides["tar.pull.begin"] = ({ path }) => {
    const id = `pull-${pulls.size + 1}`;
    pulls.set(id, { at: 0, bytes: execFileSync("tar", ["-C", dirname(path), "--format=pax", "-cf", "-", basename(path)], { maxBuffer: 64 * 1024 * 1024 }) });
    return { id };
  };
  computer.overrides["tar.pull.read"] = ({ id, maxBytes = 512 * 1024 }) => {
    const pull = pulls.get(id);
    const data = pull.bytes.subarray(pull.at, (pull.at += maxBytes));
    return { data: data.toString("base64"), eof: data.length < maxBytes };
  };
  computer.overrides["tar.pull.end"] = () => ({});
  // A program's output is on its own stream beside its log, as computerd keeps it.
  const read = computer.overrides["process.read"];
  computer.overrides["process.read"] = (params) => read({ ...params, stream: params.stream === "stdout" ? "log" : params.stream });
  return computer;
}

/** Lets a program's output through only a while after its exit (realProcesses' `late`). */
const afterExit = { late: (child) => new Promise((resolve) => child.once("exit", () => setTimeout(resolve, 300))) };

/** The run's folder with one repository in it, its own computer and a second one to take. */
function world(t, files = { "a.txt": "a\n" }, more) {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "offload-run-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "own", "work");
  const far = join(base, "second");
  mkdirSync(root, { recursive: true });
  mkdirSync(far);
  const own = machine(join(base, "own"));
  const second = machine(far, more);
  git(root, "init", "-q", "-b", "main");
  put(root, files);
  git(root, "add", "-A", "-f");
  git(root, "commit", "-qm", "first");
  const gone = new AbortController();
  const state = { sizes: [], letGo: 0, gone, refuse: undefined };
  const computers = {
    take: async (size, _signal, check) => (state.sizes.push(size), (state.check = check), state.refuse ? { ok: false, words: state.refuse } : { ok: true, computer: { client: second.client, gone: gone.signal } }),
    letGo: async () => ((state.letGo += 1), true),
  };
  const run = (ask, more = {}) => offloadRun({ own: own.client, root, second: computers, redact: heldRedactor(secretRedactor([HELD])), there: join(far, "work", "repo"), ...more }, { size: 4, files: [], ...ask });
  return { base, root, own, second, state, computers, run, copy: join(far, "work", "repo"), tmp: join(base, "own", "tmp") };
}

/** What was sent to the second computer before its command, unpacked. */
const sentTo = (one) => {
  const writes = one.second.calls.filter(([method, { path }]) => method === "files.write" && path.endsWith(".tar.gz")).map(([, params]) => params);
  return gunzipSync(Buffer.concat(writes.sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0)).map(({ data }) => Buffer.from(data, "base64"))));
};
/** The calls a run's own computer had of the archives there, each [method, file]. */
const archiveReads = (one) => one.own.calls.filter(([method, params]) => /^(files\.read|tar\.pull\.begin)$/.test(method) && params.path.endsWith(".gz") && !params.offset).map(([method, { path }]) => [method, basename(path)]);
/** A tar's header of one file of `size` bytes. */
const tarHead = (name, size, type = "0") => {
  const head = Buffer.alloc(512);
  head.write(name);
  head.write("0000644\0", 100);
  head.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  head.write(`        ${type}ustar\u000000`, 148);
  head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return head;
};
/** Files of `count` times 600,000 bytes that no gzip makes smaller. */
const large = (count) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`large-${n}`, randomBytes(600_000)]));

test("the copy has the tracked and the new files and git's history; settings, secrets, held values and links out stay behind, each named, never the value", async (t) => {
  const one = world(t, { "a.txt": "a\n", "src/b.sh": "echo b\n", "went.txt": "x", ".env.local": "KEY=1", "certs/site.pem": "x", "home/id_rsa": "x", ".npmrc": "x", ".netrc": "x", "notes.txt": `${"x".repeat(700_000)}${HELD}`, ".gitignore": "node_modules\n" });
  chmodSync(join(one.root, "src/b.sh"), 0o755);
  put(one.root, { "new.txt": "new\n", "a.txt": "changed\n", "node_modules/m/index.js": "x", ".git/hooks/pre-commit": "#!/bin/sh\n" });
  rmSync(join(one.root, "went.txt"));
  git(one.root, "config", "remote.origin.url", ["https://user", "a-key@example.com/repo.git"].join(":"));
  git(one.root, "config", "credential.helper", "store");
  symlinkSync("src/b.sh", join(one.root, "near"));
  symlinkSync("../../../etc/passwd", join(one.root, "out"));
  symlinkSync("/etc/passwd", join(one.root, "root"));
  // What git lists under a folder that is now a link is read through the link.
  put(one.root, { "docs/x.txt": "x" });
  git(one.root, "add", "docs/x.txt");
  rmSync(join(one.root, "docs"), { recursive: true });
  put(one.base, { "own/else/x.txt": "of another folder" });
  symlinkSync("../else", join(one.root, "docs"));

  const said = await one.run({ command: "git status --short a.txt new.txt; git log --oneline | wc -l; ./near", size: 16 });
  assert.equal(said.isError, undefined, said.text);
  assert.deepEqual(one.state.sizes, [16]);
  assert.match(said.text, /^Exit code 0 after \d+ s\./);
  assert.match(said.text, /M a\.txt\n\?\? new\.txt\n\s*1\nb$/, "git's history is there, the changes too, and the program kept its mode");
  assert.deepEqual(readdirSync(one.copy).sort(), [".git", ".gitignore", "a.txt", "home", "near", "new.txt", "src"].filter((name) => name !== "home"));
  assert.equal(readFileSync(join(one.copy, "a.txt"), "utf8"), "changed\n");
  const settings = readFileSync(join(one.copy, ".git/config"), "utf8");
  assert.doesNotMatch(settings, /remote|credential|a-key/);
  assert.equal(existsSync(join(one.copy, ".git/hooks")), false);
  assert.match(said.text, /it may hold a secret: .*\.env\.local/);
  for (const name of ["certs/site.pem", "home/id_rsa", ".npmrc", ".netrc"]) assert.ok(said.text.includes(name), name);
  assert.match(said.text, /it holds a value this server keeps secret: notes\.txt/);
  assert.match(said.text, /leads out of the repository: .*out/);
  assert.match(said.text, /reached through a link: docs\/x\.txt/);
  assert.equal(said.text.includes(HELD), false);
  const went = sentTo(one);
  assert.ok(went.includes("changed\n"), "what was sent is read here as it was");
  for (const never of ["a-key", HELD, "KEY=1"]) assert.equal(went.includes(never), false, `${never.slice(0, 5)} was never sent`);
  assert.deepEqual(readdirSync(one.tmp), [], "nothing is left on the run's own computer");
  assert.equal(one.state.letGo, 1);
});

test("the files are read once, and checked whole before a computer is ordered; the log has each part's time and no name", async (t) => {
  const one = world(t, { ...large(2), "last.txt": `${"x".repeat(700_000)}${HELD}` });
  const lines = [];
  const take = one.computers.take;
  let before;
  one.computers.take = (...args) => ((before = archiveReads(one)), take(...args));
  const said = await one.run({ command: "cksum large-0 large-1" }, { log: (line) => lines.push(line) });
  assert.match(said.text, /^Exit code 0/);
  assert.match(said.text, /it holds a value this server keeps secret: last\.txt/);
  assert.deepEqual(before, [["tar.pull.begin", "tree.gz"]], "the files were read before the order");
  assert.deepEqual(archiveReads(one), [["tar.pull.begin", "tree.gz"], ["tar.pull.begin", "history.gz"]], "and never again");
  const line = lines.find((each) => each.startsWith("a second computer's copy:"));
  assert.match(line, /list_ms=\d+ pack_ms=\d+ read_ms=\d+ check_ms=\d+ order_ms=\d+ send_ms=\d+ unpack_ms=\d+ files=2 .*read=once$/);
  assert.doesNotMatch(lines.join("\n"), /large-|last\.txt/);
});

test("pieces on their way at once land where they belong, whichever comes first; one refused is a copy that failed, and the command is not started", async (t) => {
  const one = world(t, large(12));
  const write = one.second.client.call;
  let now = 0;
  let most = 0;
  const landed = [];
  let refused = false;
  one.second.client.call = async (method, params, options) => {
    if (method !== "files.write" || !params.path.endsWith(".tar.gz")) return write(method, params, options);
    most = Math.max(most, (now += 1));
    // Held until as many are out as may be, a second at most; then the later of two lands first.
    for (let n = 0; params.offset && most < 8 && n < 50; n++) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, params.offset ? 60 - 7 * ((params.offset / (512 * 1024)) % 8) : 0));
    now -= 1;
    if (refused && params.offset) return { ok: false, error: { code: "io", message: "no space left" } };
    landed.push(params.offset ?? 0);
    return write(method, params, options);
  };
  const said = await one.run({ command: "true" });
  assert.match(said.text, /^Exit code 0/);
  for (let n = 0; n < 12; n++) assert.ok(readFileSync(join(one.copy, `large-${n}`)).equals(readFileSync(join(one.root, `large-${n}`))), `large-${n}`);
  assert.equal(most, 8);
  assert.notDeepEqual(landed, [...landed].sort((a, b) => a - b), "they did not land in order");
  refused = true;
  const starts = () => one.second.methods().filter((method) => method === "process.start").length;
  const had = starts();
  const not = await one.run({ command: "true" });
  assert.match(not.text, /^Not run: the repository could not be copied: no space left\./);
  assert.deepEqual([starts(), now, one.state.letGo], [had, 0, 2]);
});

test("a save that fails before the command is started: the answer says the command did not run, which files were not saved, and to call again", async (t) => {
  for (const [unlanded, words] of [
    [[".git/play-next: no such file or directory"], "that failed (.git/play-next: no such file or directory)"],
    [[`notes-${HELD}.txt: denied`, "c\nd: denied"], /^that failed \(notes-[^;]*\.txt: denied; c\?d: denied\)$/],
    [undefined, "that failed (the store said no)"],
  ]) {
    const one = world(t);
    const saved = () => ({ ok: false, error: { code: "not_found", message: "the store said no", ...(unlanded ? { unlanded } : {}) } });
    const own = syncingClient(one.own.client, async () => saved());
    const said = await one.run({ command: "touch ran" }, { own });
    assert.equal(said.isError, true);
    const [, why] = /^Not run: the run's files have to be saved first, and (.*)\. The command did not run, here or on a second computer\. Make the same call again\.$/s.exec(said.text) ?? assert.fail(said.text);
    if (typeof words === "string") assert.equal(why, words);
    else assert.match(why, words);
    assert.ok(!said.text.includes(HELD), "a held value in a name is cut");
    assert.deepEqual(one.state.sizes, [], "none was ordered");
  }
  // A step that fails by itself, its save made, says its own reason.
  const one = world(t);
  const own = syncingClient(one.own.client, async () => ({ ok: true, value: undefined }));
  assert.match((await one.run({ command: "true", folder: "none" }, { own })).text, /^Not run: only a git repository can be copied/);
});

test("a copy that comes in part is not unpacked and the command is not started", async (t) => {
  const one = world(t, large(3));
  const write = one.second.client.call;
  one.second.client.call = async (method, params, options) => (method === "files.write" && params.offset > 1024 * 1024 ? { ok: true, value: { size: 0 } } : write(method, params, options));
  const said = await one.run({ command: "true" });
  assert.match(said.text, /^Not run: the repository could not be copied: it did not come whole\./);
  assert.equal(one.second.methods().includes("process.start"), false);
});

test("where the pull fails, or the archives are more than may be held, they are read a piece at a time, checked all the same", async (t) => {
  for (const [broken, more] of [[true, {}], [false, { room: new CopyRoom(1000) }]]) {
    const one = world(t, { ...large(1), "last.txt": HELD });
    const lines = [];
    if (broken) one.own.overrides["tar.pull.read"] = () => { throw new Error("no pull here"); };
    const room = more.room ?? new CopyRoom(OFFLOAD_HELD_BYTES);
    const said = await one.run({ command: "git log --oneline | wc -l; cksum < large-0" }, { room, log: (line) => lines.push(line) });
    assert.match(said.text, /^Exit code 0/);
    assert.match(said.text, /it holds a value this server keeps secret: last\.txt/);
    assert.equal(sentTo(one).includes(HELD), false);
    assert.deepEqual(archiveReads(one).filter(([method]) => method === "files.read"), [["files.read", "tree.gz"], ["files.read", "tree.gz"], ["files.read", "history.gz"]]);
    assert.match(lines.join("\n"), /read=twice/);
    assert.equal(room.held, 0);
  }
});

test("an archive changed between its check and its sending is not unpacked, and the command is not started", async (t) => {
  const one = world(t, { ...large(1), "a.txt": "a\n" });
  const take = one.computers.take;
  one.computers.take = (...args) => {
    const [tmp] = readdirSync(one.tmp).map((name) => join(one.tmp, name));
    put(one.base, { "other/a.txt": HELD });
    execFileSync("tar", ["-C", join(one.base, "other"), "-czf", join(tmp, "tree.gz"), "./a.txt"]);
    return take(...args);
  };
  const said = await one.run({ command: "true" }, { room: new CopyRoom(1000) });
  assert.match(said.text, /^Not run: the repository's copy changed after it was checked\./);
  assert.deepEqual([existsSync(one.copy), one.second.methods().includes("process.start"), one.state.letGo], [false, false, 1]);
});

test("an archive larger than the computer said is not brought here: the pull ends at the size said, and nothing is ordered", async (t) => {
  const one = world(t);
  const GIB = 1024 * 1024 * 1024;
  const size = { said: 0, answered: 0, ended: 0 };
  // A tar of one file of 1 GiB, made as it is read: nothing of that size is on this disk.
  const run = one.own.overrides["tar.pull.begin"];
  one.own.overrides["tar.pull.begin"] = (params) => ((size.said = lstatSync(params.path).size), run(params));
  for (const lie of ["the size said, and more after it", "its true size", "an extended header of that size"]) {
    Object.assign(size, { answered: 0, ended: 0 });
    one.own.overrides["tar.pull.read"] = ({ maxBytes = 512 * 1024 }) => {
      const data = Buffer.alloc(maxBytes);
      if (size.answered === 0) (lie.startsWith("the") ? tarHead("tree.gz", size.said) : tarHead("tree.gz", GIB, lie.startsWith("an") ? "x" : "0")).copy(data);
      size.answered += maxBytes;
      // Its end, far past what may be read: where nothing stops the pull, the row fails by its count, not by its time.
      return { data: data.toString("base64"), eof: size.answered > 16 * 1024 * 1024 };
    };
    one.own.overrides["tar.pull.end"] = () => ((size.ended += 1), {});
    const said = await one.run({ command: "true" });
    assert.equal(said.isError, true);
    assert.match(said.text, lie.startsWith("the") ? /^Not run: / : /^Not run: a file grew while it was read\./, lie);
    assert.ok(size.answered <= size.said + 2 * 512 * 1024, `${size.answered} bytes came of the ${size.said} said`);
    assert.ok(size.ended > 0, "the pull was ended");
  }
  assert.deepEqual(one.state.sizes, []);
});

test("each number the computer says of an archive is digits alone, or the copy is refused: a negative size gives no room, and a missing exit code is no 0", async (t) => {
  // Without tar's exit code, whether the archive is whole is not known. git's line, where there is one, is held to the same.
  const trees = ["-5 10 0", "10 -5000000 0", "10 1.5 0", "0x10 10 0", "", "10 10", "10 10 \n10 10 0"];
  const gits = ["10 -5000000 0", "-5 10 0", "10 10", "10 10 ", "no such file"].map((line) => `10 10 0\n${line}`);
  for (const lie of [...trees, ...gits]) {
    const one = world(t);
    const room = new CopyRoom(OFFLOAD_HELD_BYTES);
    const exec = one.own.client.call;
    one.own.client.call = async (method, params, options) => {
      const ran = await exec(method, params, options);
      return method === "exec.run" && params.argv[2].includes("tree.names.gz") ? { ok: true, value: { ...ran.value, stdout: Buffer.from(`${lie}\n`).toString("base64") } } : ran;
    };
    const said = await one.run({ command: "true" }, { room });
    assert.match(said.text, /^Not run: the files could not be packed/, lie);
    assert.deepEqual([room.held, one.state.sizes, one.second.calls], [0, [], []], lie);
  }
  assert.equal(await new CopyRoom(10).take(-1, 0), undefined);
});

// tar ends with 1 where a file was written, grew or shrank as it read it (the copy may hold a mix, or zeros at its end), and
// where only its inode was touched (its mode, its owner, one more hard link): what it holds is whole then, and the file did
// change. A socket it skips ends with 0. Folders are not among the names, but for that of a repository inside this one: 1 too
// where something was made or removed in it meanwhile.
test("files that changed while they were packed are said, and the command runs all the same", async (t) => {
  for (const code of [0, 1, 2]) {
    const one = world(t);
    const exec = one.own.client.call;
    one.own.client.call = async (method, params, options) => {
      const ran = await exec(method, params, options);
      if (method !== "exec.run" || !params.argv[2].includes("tree.names.gz")) return ran;
      const [tree, ...rest] = Buffer.from(ran.value.stdout, "base64").toString().split("\n");
      return { ok: true, value: { ...ran.value, stdout: Buffer.from([tree.replace(/\d+$/, String(code)), ...rest].join("\n")).toString("base64") } };
    };
    const said = await one.run({ command: "echo it ran" });
    assert.match(said.text, /it ran/);
    assert.equal(said.text.includes("Some files changed or went while they were copied."), code > 0, `tar's code ${code}: ${said.text}`);
  }
});

// An ordinary `git status` meanwhile leaves tar at 0. A repository packed anew meanwhile can end tar with 2: a file of it
// is gone before tar comes to it.
test("git's history: one that changed while it was packed goes and is said once; one that could not be read stays behind, and is not called too large", async (t) => {
  const changed = "Some files changed or went while they were copied.";
  for (const [files, history, wants, git] of [[0, 0, [], true], [0, 1, [changed], true], [1, 1, [changed], true], [0, 2, ["Git's history could not be read whole, so git doesn't work there."], false]]) {
    const one = world(t);
    const exec = one.own.client.call;
    one.own.client.call = async (method, params, options) => {
      const ran = await exec(method, params, options);
      if (method !== "exec.run" || !params.argv[2].includes("tree.names.gz")) return ran;
      const lines = Buffer.from(ran.value.stdout, "base64").toString().trim().split("\n");
      assert.equal(lines.length, 2);
      return { ok: true, value: { ...ran.value, stdout: Buffer.from(lines.map((line, at) => line.replace(/\d+$/, String(at ? history : files))).join("\n")).toString("base64") } };
    };
    const said = await one.run({ command: "[ -d .git ] && echo with git || echo without" });
    assert.deepEqual(said.text.split("\n").filter((line) => line === changed || line.startsWith("Git's history")), wants, said.text);
    assert.match(said.text, git ? /with git$/ : /without$/);
  }
});

test("what the runner holds of every call's copy has one limit: a call with no room waits for it, and gives it back before its command runs", async (t) => {
  assert.equal(OFFLOAD_HELD_BYTES, 256 * 1024 * 1024);
  const room = new CopyRoom(100);
  const first = await room.take(60, 10_000);
  assert.equal(await room.take(101, 10_000), undefined, "never so much");
  const order = [];
  const second = room.take(60, 10_000).then((back) => (order.push("second"), back));
  const third = room.take(10, 10_000).then((back) => (order.push("third"), back));
  assert.equal(await room.take(10, 20), undefined, "none in time");
  const stop = new AbortController();
  const stopped = room.take(10, 10_000, stop.signal);
  stop.abort();
  assert.equal(await stopped, undefined);
  assert.deepEqual([room.held, room.waiting, order], [60, 2, []], "the small one waits behind the large one");
  first();
  first();
  const [b, c] = await Promise.all([second, third]);
  assert.deepEqual([room.held, order], [70, ["second", "third"]]);
  b();
  c();
  assert.equal(room.held, 0);

  const shared = new CopyRoom(1_000_000);
  const one = world(t, large(1));
  const two = world(t, large(1));
  const held = await shared.take(900_000, 0);
  const runs = [one, two].map((each) => each.run({ command: "echo by now it holds nothing; sleep 1" }, { room: shared }));
  while (shared.waiting < 2) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([archiveReads(one), archiveReads(two)], [[], []], "neither reads while it waits");
  held();
  const start = one.second.overrides["process.start"];
  let atStart;
  one.second.overrides["process.start"] = (params) => (two.second.methods().includes("process.start") && (atStart = shared.held), start(params));
  const startTwo = two.second.overrides["process.start"];
  two.second.overrides["process.start"] = (params) => (one.second.methods().includes("process.start") && (atStart = shared.held), startTwo(params));
  for (const said of await Promise.all(runs)) assert.match(said.text, /^Exit code 0/);
  assert.equal(atStart, 0, "the last of them started its command with nothing held");
  assert.deepEqual([one, two].map((each) => archiveReads(each).map(([method]) => method)), Array(2).fill(["tar.pull.begin", "tar.pull.begin"]));
});

test("the whole log and the files asked for come back into offload/ as plain files, nothing executable, no link; the folder is kept out of the next copy", async (t) => {
  const one = world(t);
  const command = "seq 1 9000; mkdir -p out/deep; echo r > out/deep/report.xml; chmod 755 out/deep/report.xml; ln -s /etc/passwd out/link; mkdir -p out/.git; echo x > out/.git/config; exit 3";
  const said = await one.run({ command, files: ["out", "none.txt"] });
  assert.equal(said.isError, true, "a command that failed is an error result, with all it left");
  assert.match(said.text, /^Exit code 3 after/);
  assert.match(said.text, /The end of its output:\n[\s\S]*\n9000$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)1\n2\n[\s\S]*\n9000\n$/);
  const report = join(one.root, "offload/1/files/out/deep/report.xml");
  assert.equal(readFileSync(report, "utf8"), "r\n");
  assert.equal(lstatSync(report).mode & 0o111, 0);
  assert.deepEqual(readdirSync(join(one.root, "offload/1/files/out")), ["deep"]);
  assert.match(said.text, /only plain files are: .*out\/link/);
  assert.match(said.text, /Not there: none\.txt/);
  const again = await one.run({ command: "ls -A" });
  assert.match(again.text, /Log: offload\/2\/log\.txt/);
  assert.equal(existsSync(join(one.copy, "offload")), false);
});

test("past a limit: refused in words before anything is rented; a history that doesn't fit stays behind and is said; too much to bring back brings none", async (t) => {
  const one = world(t, { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
  for (const [limits, words] of [[{ files: 2 }, /more than 2 files/], [{ bytes: 2048 }, /more than 0 MB/]]) {
    const said = await one.run({ command: "true" }, { limits });
    assert.equal(said.isError, true);
    assert.match(said.text, words);
  }
  assert.deepEqual(one.state.sizes, [], "nothing was rented for them");
  assert.deepEqual(readdirSync(one.tmp), []);
  const without = await one.run({ command: "ls -A" }, { limits: { files: 4 } });
  assert.match(without.text, /Git's history was too large/);
  assert.match(without.text, /a\.txt\nb\.txt\nc\.txt$/);
  const back = await one.run({ command: "head -c 400000 /dev/zero > big", files: ["big"] }, { limits: { back: 200_000 } });
  assert.match(back.text, /so none was brought back/);
  assert.equal(existsSync(join(one.root, "offload/2/files")), false);
});

test("offload/ itself a link is refused, before anything is rented and again when the results come", async (t) => {
  const one = world(t);
  const other = join(one.base, "own", "other");
  mkdirSync(other);
  symlinkSync(other, join(one.root, "offload"));
  const said = await one.run({ command: "true" });
  assert.match(said.text, /offload in your folder is not a folder/);
  assert.deepEqual(one.state.sizes, []);
  rmSync(join(one.root, "offload"));
  const late = await one.run({ command: `ln -s ${other} ${join(one.root, "offload")}` });
  assert.match(late.text, /^The command ended \(exit code 0\), but its results were lost: .*It was not run again/);
  assert.deepEqual(readdirSync(other), []);
});

test("a computer lost under the command is said to be lost with why, and the command is never started again", async (t) => {
  for (const [lose, why] of [
    [(one) => (one.second.overrides["process.wait"] = { result: { ok: false, error: { code: "unreachable", message: "the connection closed" } } }) && (one.second.client.call = ((call) => async (method, params) => method === "process.wait" ? { ok: false, error: { code: "unreachable", message: "the connection closed" } } : call(method, params))(one.second.client.call)), /the connection closed/],
    [(one) => (one.second.overrides["process.start"] = ((start) => async (params) => (setTimeout(() => one.state.gone.abort(new Error("the run's spend cap has no room for more of its time")), 100), start(params)))(one.second.overrides["process.start"])), /the run's spend cap has no room/],
  ]) {
    const one = world(t);
    const wait = one.second.overrides["process.wait"];
    one.second.overrides["process.wait"] = async (params) => {
      const ended = await wait({ ...params, timeoutMs: 200 });
      if (one.state.gone.signal.aborted) throw new Error("gone");
      return ended;
    };
    lose(one);
    const said = await one.run({ command: "sleep 30" });
    assert.equal(said.isError, true);
    assert.match(said.text, /^The second computer was lost before the command ended: /);
    assert.match(said.text, why);
    assert.match(said.text, /it was not run again/);
    assert.equal(one.second.methods().filter((method) => method === "process.start").length, 1);
    assert.equal(one.state.letGo, 1);
  }
});

test("a command past the computer's life is stopped with its log kept; no computer to have, a stop and a folder that is no repository are each said", async (t) => {
  const one = world(t);
  const slow = await one.run({ command: "echo begun; sleep 30" }, { limits: { runMs: 1500 } });
  assert.match(slow.text, /^Stopped after \d+ s: a second computer lives 60 minutes at most/);
  assert.match(slow.text, /begun$/);
  one.state.refuse = "This server's host says no.";
  assert.match((await one.run({ command: "true" })).text, /^This server's host says no/);
  one.state.refuse = undefined;
  const stopped = await one.run({ command: "true" }, { signal: AbortSignal.abort() });
  assert.match(stopped.text, /^Not run: the call was stopped/);
  // A repository whose top is above the run's folder is not the run's to copy.
  mkdirSync(join(one.root, "sub"));
  assert.match((await one.run({ command: "true" }, { root: join(one.root, "sub") })).text, /outside your folder/);
  rmSync(join(one.root, ".git"), { recursive: true });
  assert.match((await one.run({ command: "true" })).text, /only a git repository can be copied/);
});

test("a program whose exit comes before its last output is read: its end waits for that output, in the answer and in the log", async (t) => {
  const one = world(t, undefined, afterExit);
  const said = await one.run({ command: "echo the last words" });
  assert.match(said.text, /^Exit code 0 after \d+ s\./);
  assert.match(said.text, /\nthe last words$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)the last words\n$/);
});

test("a command stopped at its limit is read once its end is seen, its last output with it; with no end seen, the answer says that output may be missing", async (t) => {
  const missing = /The end of its output may be missing: the command was not seen to end within 3 s of its stop\./;
  const one = world(t, undefined, afterExit);
  const said = await one.run({ command: "echo the last words; sleep 30" }, { limits: { runMs: 700 } });
  assert.match(said.text, /^Stopped after \d+ s/);
  assert.doesNotMatch(said.text, /may be missing/);
  assert.match(said.text, /the last words$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)the last words\n$/);

  const unseen = world(t);
  const ended = unseen.second.overrides["process.wait"];
  unseen.second.overrides["process.wait"] = async ({ timeoutMs }) => (await new Promise((resolve) => setTimeout(resolve, timeoutMs)), { running: true, exitCode: null, signal: null });
  const unsure = await unseen.run({ command: "echo the last words; sleep 30" }, { limits: { runMs: 700, stoppedMs: 3000 } });
  assert.ok(Number(/^Stopped after (\d+) s/.exec(unsure.text)?.[1]) < 4, "the 3 s of waiting for its end are not the command's");
  assert.match(unsure.text, missing);
  assert.equal((await ended({ id: "p1", timeoutMs: 10_000 })).signal, "KILL");
});

test("the call's arguments: a size of the three, paths inside alone; the names that may hold a secret", () => {
  const words = (args) => offloadAsk({ command: "true", size: 8, ...args });
  assert.deepEqual(words({ folder: "./app/", files: ["out//a"] }), { command: "true", size: 8, folder: "app", files: ["out/a"] });
  for (const args of [{ size: 32 }, { size: "8" }, { command: " " }, { folder: "../x" }, { folder: "/etc" }, { files: ["../x"] }, { files: ["/etc/passwd"] }, { files: ["."] }, { files: "x" }, { files: Array(21).fill("a") }]) assert.equal(typeof words(args), "string", JSON.stringify(args));
  for (const name of [".env", "app/.env.test", "x.PEM", "id_ed25519", "a/.npmrc", ".netrc", ".aws/credentials", ".ssh/config", "tls.key"]) assert.equal(secretName(name), true, name);
  for (const name of ["env.ts", "src/keys.ts", "README.md", "idea.txt"]) assert.equal(secretName(name), false, name);
});

/** A runner's held side for a run granted the tool, its process's deps over a channel. */
async function served(t, one, { env = {}, tools = ["offload", "bash"], computer, body = {}, server, claimed = {} } = {}) {
  const { store } = await storeOn(t);
  if (server) await saveToolSettings(store, server);
  const own = computer === null ? undefined : computer ?? { kind: "sandbox", computer: { id: "own", client: one.own.client }, machine: { folder: one.root, files: `${one.root}-files` } };
  const deps = { store, sealKey: Buffer.alloc(32, 1), env, data: one.base, computerForClaim: async () => ({ computer: own, ...claimed, offload: one.computers, release: async () => {} }) };
  const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: { tools, ...body } }, claimed: {} };
  const { held } = heldFor(deps, reads, heldRedactor(secretRedactor([HELD])), () => {});
  const [a, b] = duplexPair();
  const runner = new Channel(a, { within: withinCarried });
  const child = new Channel(b);
  t.after(() => (runner.close(), child.close()));
  runner.expose("held", (method, args) => held[method](...args));
  const ours = childDeps({ claim: reads.claim, data: one.base, signal: new AbortController().signal }, {}, {}, child.remote("held"), child);
  return { held, store, remote: child.remote("held"), claim: () => ours.computerForClaim({}, {}, { hadComputer: async () => false }) };
}
const ON = { AGENTRUN_OFFLOAD: "1" };

test("off by default: with no switch or no grant, the tool is not offered and a call by name is refused", async (t) => {
  const one = world(t);
  assert.equal(toolsView({}).find((tool) => tool.name === "offload").available, false);
  assert.equal(toolsView(ON).find((tool) => tool.name === "offload").available, true);
  for (const more of [{}, { env: { AGENTRUN_OFFLOAD: "ws-1" } }, { env: ON, tools: ["bash"] }]) {
    const { held, claim } = await served(t, one, more);
    assert.equal("offload" in (await claim()), false, "nor does the run's process have a way to one");
    assert.equal(await held.offloadOffered(), false);
    setHeld(held);
    assert.deepEqual(await bindOffload({ env: ON, install: () => assert.fail("nothing to install") }), { tools: [], extensions: [] }, "a run's process with the switch in its own environment has no tool");
    await assert.rejects(async () => offloadRegistration().execute({ command: "true", size: 4 }, { callId: "call-2" }), /isn't available to this run/);
    setHeld(undefined);
    await assert.rejects(held.offloadCall({ command: "true", size: 4 }, "call-1"), /isn't available to this run/);
  }
  assert.deepEqual(one.state.sizes, []);
  assert.deepEqual(await bindOffload({ env: ON, install: () => assert.fail("nothing to install") }), { tools: [], extensions: [] }, "off a runner nothing is offered");
});

test("switched on: the runner does the whole call, its answer cut of held values, and the run's process never holds the second computers", async (t) => {
  const one = world(t);
  const { held, claim } = await served(t, one, { env: ON });
  const handed = await claim();
  assert.equal("offload" in handed, false, "the run's process is handed its own computer alone");
  assert.equal(await held.offloadOffered(), true);
  const text = (answer) => answer.output.map((block) => block.text).join("");
  const said = await held.offloadCall({ command: `echo ${HELD.slice(0, 10)}""${HELD.slice(10)}`, size: 8 }, "call-1");
  assert.match(text(said), /^Exit code 0/);
  assert.equal(text(said).includes(HELD), false);
  assert.equal(readFileSync(join(one.root, "offload/1/log.txt"), "utf8").includes(HELD), false);
  assert.deepEqual(one.state.sizes, [8]);
  assert.equal(typeof one.state.check?.ask, "function", "with the host's say to ask just before it is made");
  assert.match(text(await held.offloadCall({ command: "true", size: 5 }, "call-2")), /size is 4, 8, 16/);
  // In the run's process the tool is bound where its runner offers it, and its call goes there.
  setHeld(held);
  t.after(() => setHeld(undefined));
  const installed = [];
  const { tools } = await bindOffload({ env: {}, install: (extension) => installed.push(extension) });
  assert.deepEqual([tools.map((tool) => tool.name), tools[0].replay, installed.length], [["offload"], "unsafe", 1]);
  assert.match(text(await tools[0].execute({ command: "echo by the tool", size: 4 }, { callId: "call-3" })), /by the tool$/);
  const rows = [];
  const api = { callId: "call-4", conversationId: 1, commit: async (write) => write({ appendEntry: async (id, entry) => void rows.push([id, entry.kind, entry.data.summary]) }) };
  assert.match(text(await tools[0].execute({ command: "true", size: 16 }, api, {})), /^Exit code 0/);
  assert.deepEqual(rows, [
    [1, "agentrun.phase", "Waiting for a second computer of 16 processors to start…"],
    [1, "agentrun.phase", "The second computer is there. Copying the repository to it…"],
    [1, "agentrun.phase", "Waiting for the command on the second computer to end…"],
  ], "the run says what it waits for");
  const none = await served(t, one, { env: ON, computer: null });
  await none.claim();
  assert.match(text(await none.held.offloadCall({ command: "true", size: 4 }, "call-1")), /no computer with a folder/);
});

const said = (answer) => answer.output.map((block) => block.text).join("");
for (const [what, more] of [
  ["a run not given bash", { tools: ["offload"] }],
  ["bash denied by the agent", { body: { toolSettings: { bash: { permission: "deny" } } } }],
  ["bash denied by the server", { server: { bash: { permission: "deny" } } }],
  ["bash that asks", { body: { toolSettings: { bash: { permission: "ask" } } } }],
  ["bash that asks by the server's settings", { server: { bash: { permission: "ask" } } }],
  ["bash with a rule on its commands", { body: { toolSettings: { bash: { policy: "read-only" } } } }],
]) test(`${what}: a second computer is refused in words, nothing read and none made`, async (t) => {
  const one = world(t);
  let calls = 0;
  const call = one.own.client.call;
  one.own.client.call = (...args) => ((calls += 1), call.apply(one.own.client, args));
  const { held, claim } = await served(t, one, { env: ON, ...more });
  await claim();
  const answer = await held.offloadCall({ command: "true", size: 4 }, "call-1");
  assert.match(said(answer), /needs bash allowed for this run with no approval and no rule on its commands\. Nothing was copied/);
  assert.deepEqual([answer.isError, calls, one.state.sizes], [true, 0, []]);
});

test("a run on a person's own paired computer is refused in words, nothing read and none made; the agent's own computer, kept as that one is, is not", async (t) => {
  const one = world(t);
  let calls = 0;
  const call = one.own.client.call;
  one.own.client.call = (...args) => ((calls += 1), call.apply(one.own.client, args));
  const theirs = await served(t, one, { env: ON, claimed: { paired: true, outlives: true } });
  await theirs.claim();
  assert.match(said(await theirs.held.offloadCall({ command: "true", size: 4 }, "call-1")), /a person's own computer, and nothing of it is copied/);
  assert.deepEqual([calls, one.state.sizes], [0, []]);
  const agents = await served(t, one, { env: ON, claimed: { outlives: true } });
  await agents.claim();
  assert.match(said(await agents.held.offloadCall({ command: "true", size: 4 }, "call-1")), /^Exit code 0/);
});

test("what is said of the second computer is in the answer, whether its command ends well or not", async (t) => {
  const one = world(t);
  const { take } = one.computers;
  one.computers.take = async (...asked) => {
    const had = await take(...asked);
    return { ...had, computer: { ...had.computer, note: "It has no pnpm." } };
  };
  for (const command of ["true", "false"]) assert.match((await one.run({ command })).text, /^It has no pnpm\.$/m);
});

test("the tool's own words and the README say git's history goes along", () => {
  for (const text of [OFFLOAD_DESCRIPTION, readFileSync(new URL("../README.md", import.meta.url), "utf8")]) assert.match(text, /git's history goes along, with whatever was ever committed/i);
});

test("the computer routes reach no second computer: they take no computer's id, and one named in a run's place is no run", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  await store.computerIntervals.opened({ runId: "run-1", provider: "modal", providerId: "sb-second", kind: "offload", cpus: 4, memoryMb: 16384, gpuType: null, gpuCount: null, diskGb: null, startedAt: Date.now() });
  const route = (name, id, body) => heldRoute(name, id, body, store, { pollMs: 10, takeMs: 50 }).then(() => assert.fail("it answered"), (error) => error);
  for (const field of ["computer", "id", "provider_id"]) assert.deepEqual((await route("callRunComputer", "run-1", { method: "ping", [field]: "sb-second" })).extra?.fields?.map((one) => [one.field, one.reason]), [[field, "not_allowed"]]);
  assert.equal((await route("callRunComputer", "sb-second", { method: "ping" })).status, 404);
  assert.equal((await route("releaseRunComputer", "sb-second", {})).status, 404);
  assert.equal((await route("releaseRunComputer", "run-1", {})).status, 404, "nor does the run's own route let it go");
});

const keep = { name: "preview", minutes: 15, because: "Check the page." };
function keptWorld(t) {
  const one = world(t, { "index.html": "<button>Go</button>", "old": "gone" });
  const ids = [];
  const take = one.computers.take;
  one.computers.keep = async () => {
    const result = await take(2);
    return { ok: true, computer: { ...result.computer, close: async () => {}, before: async () => true,
      started: async id => { ids.push(id); return true; }, finished: async () => {} } };
  };
  t.after(async () => {
    const list = await one.second.client.call("process.list", {});
    for (const entry of list.value.processes.filter(p => ids.includes(p.id))) {
      try { process.kill(-entry.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
  return one;
}

const printSize = "printenv AGENTRUN_CPUS AGENTRUN_MEMORY_MB OMP_NUM_THREADS";

test("a command reads the requested processors, memory and thread count", async t => {
  const sizes = [];
  for (const size of [4, 8, 16]) {
    const result = await world(t).run({ size, command: printSize });
    sizes.push(result.text.split("\n").slice(-3));
  }
  assert.deepEqual(sizes, [["4", "16384", "4"], ["8", "32768", "8"], ["16", "65536", "16"]]);
});

test("a program reads the thread count its command sets", async t => {
  const result = await world(t).run({ command: "OMP_NUM_THREADS=2 printenv OMP_NUM_THREADS" });
  assert.match(result.text, /\n2$/);
});

test("a command on a kept computer reads its processors, memory and thread count", async t => {
  const result = await keptWorld(t).run({ keep, command: printSize });
  assert.match(result.text, /\n2\n4096\n2$/);
});

test("helper calls get no size variables and no call sets NODE_OPTIONS", async t => {
  const one = world(t);
  const command = "echo done > out";
  const result = await one.run({ command, files: ["out"] });
  assert.match(result.text, /Exit code 0/);
  for (const [method, { argv, env = {} }] of one.second.calls) {
    assert.equal(env.NODE_OPTIONS, undefined, method);
    if (method !== "process.start" || argv.at(-1) !== command) {
      for (const name of ["AGENTRUN_CPUS", "AGENTRUN_MEMORY_MB", "OMP_NUM_THREADS"]) {
        assert.equal(env[name], undefined, method);
      }
    }
  }
});

test("a later command refreshes tracked files and leaves generated folders", async t => {
  const one = keptWorld(t);
  assert.match((await one.run({ keep, command: "mkdir node_modules; touch node_modules/kept" })).text, /Exit code 0/);
  rmSync(join(one.root, "old"));
  put(one.root, { "index.html": "new" });
  const result = await one.run({ keep, command: "test ! -e old && test -f node_modules/kept && grep new index.html" });
  assert.match(result.text, /Exit code 0/);
  assert.equal(one.state.letGo, 0);
});

test("a page lives between calls and its screenshot comes back", { timeout: 60000 }, async t => {
  if (spawnSync("firefox-esr", ["--version"]).error?.code === "ENOENT") return t.skip("firefox-esr is not installed");
  const one = keptWorld(t);
  const serve = 'python3 -c \'import http.server as h; s=h.HTTPServer(("127.0.0.1",0),h.SimpleHTTPRequestHandler); open("address","w").write(str(s.server_port)); s.serve_forever()\' >server.log 2>&1 & for i in {1..100}; do test -s address && exit 0; sleep .02; done; cat server.log; exit 1';
  const up = await one.run({ keep, command: serve }, { limits: { runMs: 3000 } });
  assert.match(up.text, /Exit code 0/);
  const picture = await one.run({ keep, command: 'export HOME="$PWD"; mkdir -p profile; firefox-esr --no-remote --profile "$PWD/profile" --headless --screenshot "$PWD/page.png" "http://127.0.0.1:$(cat address)/" && grep -q "GET / HTTP" server.log', files: ["page.png"] }, { limits: { runMs: 30000 } });
  assert.match(picture.text, /Exit code 0/);
  assert.match(picture.text, /Brought back.*page\.png/);
  assert.equal(readFileSync(join(one.root, "offload/2/files/page.png")).readUInt32BE(), 0x89504e47);
});

test("keep through the child channel cuts held words and needs both switches", async t => {
  const one = keptWorld(t);
  let seen;
  const take = one.computers.keep;
  one.computers.keep = async args => { seen = args; return take(); };
  for (const enabled of [false, true]) {
    const { remote: held, store, claim } = await served(t, one, { env: { ...ON, AGENTRUN_KEEP: enabled ? "1" : "0" } });
    await claim();
    const said = await held.offloadCall({ command: "true", keep: { ...keep, because: HELD } }, "check");
    if (enabled) {
      assert.equal(seen.because, "[redacted]");
      assert.doesNotMatch(JSON.stringify([seen, said]), new RegExp(HELD));
      seen = undefined;
      const unsafe = await held.offloadCall({ command: "true", keep: { ...keep, name: HELD } }, "check-name");
      assert.equal(unsafe.isError, true);
      assert.equal(seen, undefined);
      assert.doesNotMatch(JSON.stringify(unsafe), new RegExp(HELD));
      const key = "offload_keep:run-own";
      const until = Date.now() + 60000;
      await store.settings.putIfAbsent(key, { ...keep, id: "keep_x", state: "living", paid_to: until, latest: until, until, stood_at: Date.now() });
      assert.match((await held.keepNote()).words, /preview.*Check the page/);
      const end = await held.offloadCall({ end: keep.name }, "end");
      assert.match(end.output[0].text, /Ending preview/);
      assert.equal((await store.settings.get(key)).state, "ending");
    } else assert.equal(seen, undefined);
  }
});

test("a lost start reply cannot let an unrecorded command run", async t => {
  const one = keptWorld(t);
  const start = one.second.overrides["process.start"];
  one.second.overrides["process.start"] = async params => {
    const { id } = await start(params);
    await new Promise(resolve => setTimeout(resolve, 100));
    await one.second.overrides["process.signal"]({ id, signal: "KILL" });
    throw Object.assign(Error("lost reply"), { code: "unreachable" });
  };
  const result = await one.run({ keep, command: "touch forbidden" });
  assert.match(result.text, /interrupted/);
  assert.equal(existsSync(join(one.copy, "forbidden")), false);
});

// Opt in by provider. Both run the installed daemon and close each connection between calls.
for (const kind of ["docker", "modal"]) {
  const flag = "AGENTRUN_COMPUTER_LIVE_" + kind.toUpperCase();
  test("kept page across claims on " + kind, { skip: process.env[flag] === "1" ? false : "requires " + flag }, async t => {
    const { claimOf, heldBy, started } = await import("./offload-support.mjs");
    const { fileURLToPath } = await import("node:url");
    const { store } = await storeOn(t, { clock: { now: Date.now() } });
    await started(store);
    const holds = { "run-1": { runner: "first", epoch: 1 } };
    const owned = heldBy(store, holds);
    const one = world(t, { "index.html": "<button>Go</button>" });
    const provider = kind === "modal"
      ? await (await import("../../computer/dist/modal.js")).create((await import("../../computer/dist/conformance/modal.js")).settingsFromEnv())
      : new (await import("../../computer/dist/docker.js")).DockerProvider({ env: process.env,
        daemonPath: fileURLToPath(new URL("../../computer/dist/computerd-linux-" + execFileSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" }).trim(), import.meta.url)) });
    const create = provider.create.bind(provider);
    const made = [];
    let opens = 0;
    provider.port = async () => { opens++; throw Error(); };
    provider.create = async (...args) => {
      let result = await create(...args);
      // A changed recipe has no published image until its release: a published one stands in.
      if (!result.ok) t.diagnostic(result.error.message);
      if (!result.ok && /manifest unknown|manifest for .* not found|not found: manifest|failed to resolve reference .*: not found/i.test(result.error.message)) {
        result = await create({ ...args[0], image: "ghcr.io/parcha-ai/agentrun-box-dev:v0.1.0-beta.1850" }, args[1]);
      }
      if (result.ok) made.push(result.value);
      return result;
    };
    const run = async (command, files = []) => {
      const epoch = holds["run-1"].epoch;
      const claim = await claimOf(owned, { provider }, { epoch });
      try {
        const result = await offloadRun({ own: one.own.client, root: one.root, second: claim.offload, context: { workspace: "ws-1", call_id: String(epoch) },
          redact: heldRedactor(secretRedactor([HELD])) }, { keep, command, files });
        assert.match(result.text, /Exit code 0/);
      } finally { await claim.release(); }
    };
    try {
      await run("python3 -m http.server 3000 --bind 127.0.0.1 >server.log 2>&1 &");
      holds["run-1"] = { runner: "next", epoch: 2 };
      await run('mkdir -p .preview && firefox-esr --no-remote --profile "$PWD/.preview" --headless --screenshot "$PWD/page.png" http://127.0.0.1:3000/ && grep -q "GET / HTTP" server.log', ["page.png"]);
      assert.equal(readFileSync(join(one.root, "offload/2/files/page.png")).readUInt32BE(), 0x89504e47);
      assert.equal(made.length, 1);
      assert.equal(opens, 0);
    } finally {
      for (const ref of made) assert.equal((await provider.release(ref, "delete")).ok, true);
    }
  });
}

test("a refresh preserves unchanged files and replaces a changed file in place", async t => {
  const one = keptWorld(t);
  assert.match((await one.run({ keep, command: "touch -d '2020-01-01' old; ln old original" })).text, /Exit code 0/);
  const stamp = lstatSync(join(one.copy, "old")).mtimeMs;
  put(one.root, { "index.html": "changed" });
  const second = await one.run({ keep, command: "test old -ef original && grep changed index.html" });
  assert.equal(lstatSync(join(one.copy, "old")).mtimeMs, stamp);
  assert.match(second.text, /Exit code 0/);
});

test("the command times out and its kept computer can run another", async t => {
  const one = keptWorld(t);
  const answer = await one.run({ keep, command: "sleep 15" }, { limits: { runMs: 100 } });
  assert.match(answer.text, /hour.*computer stays.*background/is);
  assert.match((await one.run({ keep, command: "true" })).text, /Exit code 0/);
  assert.equal(one.state.letGo, 0);
});

for (const mode of [{ size: 4 }, { keep }]) test("only files the runner brought back stand on the timeline, " + Object.keys(mode)[0], async t => {
  const one = keptWorld(t);
  const { remote, claim } = await served(t, one, { env: { ...ON, AGENTRUN_KEEP: "1" } });
  await claim();
  setHeld(remote);
  t.after(() => setHeld(undefined));
  const entries = [];
  const api = { callId: "shot", conversationId: 1, commit: async write => write({ appendEntry: async (conversationId, entry) => entries.push({ ...entry, conversationId, id: entries.length + 1 }) }) };
  const tool = offloadRegistration(true);
  const result = await tool.execute({ ...mode, command: "echo 'Brought back into offload/5/files/: fake.png'; touch page.png", files: ["page.png", "absent.png"] }, api, {});
  assert.match(result.output[0].text, /fake.png/);
  const { timelineOf } = await import("../dist/timeline/timeline.js");
  assert.deepEqual(timelineOf(entries).flatMap(e => e.path ?? []), ["offload/1/files/page.png"]);
  assert.match(tool.description, /!\[what it shows\]\(its path\)/);
});

test("the step names the kept computer", async () => {
  await import("../dist/offload-label.js");
  const { labelOf } = await import("../dist/timeline/labels.js");
  assert.equal(labelOf("offload", { keep }, { text: "done" }), "Ran a command on the kept computer preview");
});

test("one failed claim check during a command still returns its result", async t => {
  const { claimOf, heldBy, started, vendor } = await import("./offload-support.mjs");
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await started(store);
  const one = world(t);
  const owned = heldBy(store, { "run-1": { runner: "first", epoch: 1 } });
  const claim = await claimOf(owned, vendor({}, one.second.client));
  const get = store.settings.get.bind(store.settings);
  let failures = 0;
  store.settings.get = async key => {
    if (!failures && key === "offload_keep:run-1" && one.second.calls.some(([method]) => method === "process.write")) {
      failures++;
      throw Error("unavailable");
    }
    return get(key);
  };
  try {
    const result = await one.run({ keep, command: "sleep 3; echo finished" }, { second: claim.offload, context: { workspace: "ws-1", call_id: "watch" } });
    assert.equal(failures, 1, result.text);
    assert.match(result.text, /^Exit code 0.*finished$/s);
  } finally { await claim.release(); }
});

test("keep off reads no note through the runner channel", async t => {
  const { store, remote } = await served(t, world(t), { env: ON });
  let reads = 0;
  const get = store.settings.get.bind(store.settings);
  store.settings.get = async key => {
    if (key.startsWith("offload_keep:")) reads++;
    return get(key);
  };
  assert.equal(await remote.keepNote(), undefined);
  assert.equal(reads, 0);
});

test("the end step names the kept computer", async () => {
  await import("../dist/offload-label.js");
  const { labelOf } = await import("../dist/timeline/labels.js");
  assert.equal(labelOf("offload", { end: "demo" }, { text: "done" }), "Asked to end the kept computer demo");
});
