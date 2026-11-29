// Attach (serve/src/workspace/attach.ts): a run's Workspace reached inside a computer, tested with a fake computerd
// client that records every call (workspace-fake-computer.mjs), so the delegation is shown without the computer
// module's daemon. Also: the mount a local Workspace asks for, the read-back attach checks, and the background surface
// with no computer.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf, syncingClient } from "@parcha/agentrun-computer";
import { attachedWorkspace, checkReadBack, COMPUTER_CHUNK, localWorkspace, NO_COMPUTER } from "../dist/workspace/index.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-attach-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}
async function refused(promise, code, words) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.name, "WorkspaceError", String(error?.stack ?? error));
    assert.equal(error.code, code, error.message);
    if (words) assert.match(error.message, words);
    return true;
  });
}
/** A local Workspace on a fresh folder, and it attached to a fake computer that binds that folder. */
async function attached(options = {}) {
  const root = scratch();
  const base = localWorkspace(root);
  const computer = fakeComputer(root, options);
  const workspace = await base.attach(computer, { readBackOf });
  computer.clear();
  return { root, base, computer, workspace };
}
const text = (base64) => Buffer.from(base64, "base64").toString("utf8");

test("a local Workspace asks for a bind of its folder's real path; with no computer, every background call is REFUSED, cause no-computer", async () => {
  const root = scratch();
  const workspace = localWorkspace(root);
  assert.deepEqual(await workspace.mountSpec(), { kind: "bind", path: realpathSync(root) });
  assert.equal(NO_COMPUTER, "no-computer");
  for (const call of ["start", "read", "write", "signal", "wait", "list"]) {
    await assert.rejects(workspace.process[call]({ id: "p1", argv: ["sleep", "1"], stream: "stdout", offset: 0, signal: "TERM", timeoutMs: 0 }), (error) => {
      assert.deepEqual([error.name, error.code, error.cause], ["WorkspaceError", "REFUSED", "no-computer"], call);
      assert.doesNotMatch(error.message, /place sandbox/, "the words a person reads are the background tool's, not the port's");
      return true;
    });
  }
});

test("attach checks the computer's read-back against readBackOf(mountSpec()) (the computer module's, passed in): anything else is refused, and nothing else is called", async () => {
  const root = scratch();
  const base = localWorkspace(root);
  const cases = [
    [{ kind: "bind", path: "/somewhere/else" }, "REFUSED", /it mounts a bind of \/somewhere\/else, not a bind of /],
    [{ kind: "archil", disk: "dsk", region: "r1", folder: "agents/a/runs/r/work" }, "REFUSED", /it mounts dsk:\/agents\/a\/runs\/r\/work in r1, not a bind of /],
    [{ other: "a read-only volume at /workspace" }, "REFUSED", /it mounts a read-only volume at \/workspace, not a bind of /],
    [{ ok: false, error: { code: "gone", message: "the computer went away" } }, "UNAVAILABLE", /did not say what it mounts at \/workspace: the computer went away/],
  ];
  for (const [readBack, code, words] of cases) {
    const computer = fakeComputer(root, { readBack });
    await refused(base.attach(computer, { readBackOf }), code, words);
    assert.deepEqual(computer.methods(), ["readBack"], "only the read-back was asked for");
  }
  // The check is what is passed in: the Workspace keeps no rule of its own for what a mount reads back as.
  const asked = [];
  const passed = { readBackOf: (spec) => { asked.push(spec); return { kind: "bind", path: "/where/the/check/says" }; } };
  await base.attach(fakeComputer(root, { readBack: { kind: "bind", path: "/where/the/check/says" } }), passed);
  assert.deepEqual(asked, [{ kind: "bind", path: root }], "it asked the passed-in check, with its own mount");
  // The disk's mount, read back under the claim's epoch (attach.ts checkReadBack: readBackOf(spec, check.epoch), each
  // side said as "<disk>:/<folder> in <region>, exclusive under epoch <n>"): never with the token in a refusal.
  const archil = { kind: "archil", disk: "dsk", region: "r1", folder: "agents/a/runs/r/work", token: "secret-token" };
  const claimed = { readBackOf, epoch: 1 };
  const back = (fields) => fakeComputer(root, { readBack: { kind: "archil", disk: "dsk", region: "r1", folder: "agents/a/runs/r/work", exclusive: true, epoch: 1, ...fields } });
  await refused(checkReadBack(back({ folder: "agents/b/runs/r/work" }), archil, claimed), "REFUSED", /it mounts dsk:\/agents\/b\/runs\/r\/work in r1, exclusive under epoch 1, not dsk:\/agents\/a\/runs\/r\/work in r1, exclusive under epoch 1/);
  await refused(checkReadBack(back({ region: "r2" }), archil, claimed), "REFUSED", /it mounts dsk:\/agents\/a\/runs\/r\/work in r2, exclusive under epoch 1, not dsk:\/agents\/a\/runs\/r\/work in r1/);
  await refused(checkReadBack(back({ epoch: 2 }), archil, claimed), "REFUSED", /it mounts dsk:\/agents\/a\/runs\/r\/work in r1, exclusive under epoch 2, not dsk:\/agents\/a\/runs\/r\/work in r1, exclusive under epoch 1/);
  await checkReadBack(back({}), archil, claimed);
  // The epoch fence (#1994: readBackOf takes the claim's epoch): a check with no epoch reads no Archil mount back, so the
  // disk's mount is refused in these words, however it reads back.
  await refused(checkReadBack(back({}), archil, { readBackOf }), "REFUSED", /not an Archil mount of dsk:\/agents\/a\/runs\/r\/work with no epoch to read it back under \(an epoch must be a whole number from 0 to 9007199254740991, not undefined\)/);
  await assert.rejects(checkReadBack(fakeComputer(root, { readBack: { kind: "bind", path: "/x" } }), archil, claimed), (error) => !error.message.includes("secret-token"), "a refusal never carries the token");
});

test("attached: a write goes to a temporary file beside the target, then a move; a big one in chunks, the kept mode on the last", async () => {
  const { root, computer, workspace } = await attached();
  await workspace.write("notes/a.md", "hello");
  assert.equal(readFileSync(join(root, "notes/a.md"), "utf8"), "hello", "it landed in the bound folder");
  const [folder, stat, write, move] = computer.calls;
  assert.deepEqual(folder, ["files.stat", { path: "/workspace/notes", follow: false }], "the folder on the way, checked for a link first");
  assert.deepEqual(stat, ["files.stat", { path: "/workspace/notes/a.md", follow: false }]);
  assert.equal(write[0], "files.write");
  assert.match(write[1].path, /^\/workspace\/notes\/\.workspace-[0-9a-f]{16}\.tmp$/);
  assert.deepEqual([write[1].parents, text(write[1].data)], [true, "hello"]);
  assert.deepEqual(move, ["files.move", { from: write[1].path, to: "/workspace/notes/a.md", overwrite: true }]);
  assert.equal(computer.calls.length, 4);
  computer.clear();
  chmodSync(join(root, "notes/a.md"), 0o640);
  const big = Buffer.alloc(COMPUTER_CHUNK * 2 + 5, 7);
  await workspace.write("notes/a.md", big);
  const writes = computer.calls.filter(([method]) => method === "files.write").map(([, p]) => ({ append: p.append, offset: p.offset, mode: p.mode, bytes: Buffer.from(p.data, "base64").length }));
  assert.deepEqual(writes, [
    { append: undefined, offset: undefined, mode: 0o600, bytes: COMPUTER_CHUNK },
    { append: true, offset: undefined, mode: undefined, bytes: COMPUTER_CHUNK },
    { append: true, offset: undefined, mode: undefined, bytes: 5 },
    { append: undefined, offset: COMPUTER_CHUNK * 2 + 5, mode: 0o640, bytes: 0 },
  ], "the temporary file is its owner's alone (0600) for every chunk; a write of no bytes at its end then sets the kept mode");
  assert.equal(statSync(join(root, "notes/a.md")).mode & 0o777, 0o640);
  assert.ok(Buffer.from(await workspace.read("notes/a.md")).equals(big), "it reads back whole, across chunks");
});

test("attached: read, ranged and chunked, from /workspace/<path>; append in chunks; list paged and sorted; mkdir; remove", async () => {
  const { computer, workspace } = await attached({ page: 2 });
  computer.plant.file("/workspace/f.txt", "0123456789");
  assert.equal(Buffer.from(await workspace.read("f.txt", { offset: 2, length: 5 })).toString(), "23456");
  assert.deepEqual(computer.calls.at(-1), ["files.read", { path: "/workspace/f.txt", offset: 2, length: 5 }]);
  computer.clear();
  await workspace.append("logs/run.log", Buffer.alloc(COMPUTER_CHUNK + 1, 1));
  assert.deepEqual(computer.calls.filter(([method]) => method === "files.write").map(([method, p]) => [method, p.path, Buffer.from(p.data, "base64").length, p.append, p.parents]), [
    ["files.write", "/workspace/logs/run.log", COMPUTER_CHUNK, true, true], ["files.write", "/workspace/logs/run.log", 1, true, true],
  ]);
  await workspace.mkdir("z/y");
  assert.deepEqual(computer.calls.at(-1), ["files.mkdir", { path: "/workspace/z/y", parents: true }]);
  computer.plant.file("/workspace/b.txt", "bb");
  computer.plant.link("/workspace/link");
  computer.clear();
  const listed = await workspace.list("");
  assert.ok(listed.every((entry) => typeof entry.mtimeMs === "number"), "each entry carries its modified time");
  assert.deepEqual(listed.map(({ mtimeMs, ...entry }) => entry), [
    { name: "b.txt", kind: "file", size: 2 }, { name: "f.txt", kind: "file", size: 10 }, { name: "logs", kind: "dir", size: 0 }, { name: "z", kind: "dir", size: 0 },
  ], "files and folders, sorted, a link left out");
  assert.deepEqual(computer.calls.map(([, p]) => [p.depth, p.offset]), [[1, 0], [1, 2], [1, 4]], "one level, every page");
  computer.clear();
  await workspace.remove("logs", { recursive: true });
  assert.deepEqual(computer.calls, [["files.stat", { path: "/workspace/logs", follow: false }], ["files.remove", { path: "/workspace/logs", recursive: true }]]);
  await refused(workspace.remove("logs"), "NOT_FOUND");
  await workspace.remove("logs", { force: true });
  await refused(workspace.remove("z"), "REFUSED", /not empty/);
  await refused(workspace.read("z"), "REFUSED", /directory/);
  await refused(workspace.read("nope"), "NOT_FOUND");
});

test("attached: a path that leaves the root is ESCAPE and never reaches the computer; a link there is ESCAPE; the root is never removed", async () => {
  const { computer, workspace } = await attached();
  for (const path of ["../x", "/etc/passwd", "a/../../x", "a//b", "a\\b"]) {
    await refused(workspace.read(path), "ESCAPE");
    await refused(workspace.write(path, "x"), "ESCAPE");
    await refused(workspace.list(path), "ESCAPE");
    await refused(workspace.exec(["true"], { env: {}, timeoutMs: 1000, cwd: path }), "ESCAPE");
    await refused(workspace.process.start({ argv: ["sleep", "9"], cwd: path }), "ESCAPE");
    await refused(workspace.process.start({ argv: ["sleep", "9"], log: path }), "ESCAPE");
  }
  assert.deepEqual(computer.calls, [], "nothing reached the computer");
  computer.plant.link("/workspace/link");
  await refused(workspace.read("link"), "ESCAPE");
  await refused(workspace.write("link", "x"), "ESCAPE");
  await refused(workspace.append("link", "x"), "ESCAPE");
  await refused(workspace.remove("link"), "ESCAPE");
  await refused(workspace.remove(""), "REFUSED");
});

test("attached: exec is the computer's process.start in /workspace/<cwd>, read as it comes; never exec.run; stdin goes by process.write, then closed", async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  mkdirSync(join(root, "src"));
  const chunks = [];
  const result = await workspace.exec(["bash", "-c", "pwd; echo err >&2; exit 3"], { cwd: "src", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000, maxOutput: 100, onOutput: (chunk) => chunks.push([chunk.stream, Buffer.from(chunk.data).toString()]) });
  assert.deepEqual(computer.calls[0], ["process.start", { argv: ["bash", "-c", "pwd; echo err >&2; exit 3"], cwd: "/workspace/src", env: { PATH: "/usr/bin:/bin" } }]);
  assert.ok(!computer.methods().includes("exec.run"), "exec.run keeps a stream's head and answers once: exec never calls it");
  assert.deepEqual([Buffer.from(result.stdout).toString(), result.stderr, result.code, result.signal, result.timedOut, result.truncated], [`${join(root, "src")}\n`, "err\n", 3, null, false, false]);
  assert.deepEqual(chunks.sort(), [["stderr", "err\n"], ["stdout", `${join(root, "src")}\n`]]);
  await workspace.exec(["true"], { env: {}, timeoutMs: 1000, onOutput: () => { throw new Error("the caller's bug"); } });
  // stdin: the process is started with its stdin open (stdin: true, never the bytes in its argv or environment), the
  // bytes written, and its stdin closed, so a program that reads to the end ends.
  computer.clear();
  const input = Buffer.from(`one\n${"x".repeat(1000)}\n`);
  const fed = await workspace.exec(["sh", "-c", "IFS= read -r first; printf '%s|' \"$first\"; wc -c"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000, stdin: input });
  assert.deepEqual([Buffer.from(fed.stdout).toString().replace(/\s+/g, ""), fed.code], ["one|1001", 0]);
  assert.deepEqual(computer.calls[0], ["process.start", { argv: ["sh", "-c", "IFS= read -r first; printf '%s|' \"$first\"; wc -c"], cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, stdin: true }]);
  const writes = computer.calls.filter(([method]) => method === "process.write");
  assert.equal(Buffer.concat(writes.map(([, params]) => Buffer.from(params.data ?? "", "base64"))).toString(), input.toString());
  assert.equal(writes.at(-1)[1].close, true);
  // A program that ends without reading its input answers as it ended.
  const unread = await workspace.exec(["sh", "-c", "exit 4"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000, stdin: Buffer.from("never read\n") });
  assert.equal(unread.code, 4);
  await refused(workspace.exec(["no-such-program-here"], { env: {}, timeoutMs: 1000 }), "NOT_FOUND");
});

test("attached to a computer whose start waits (process.startWait): a short program is its start alone; a longer one is read on after the start's answer; with stdin the start never waits", async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  computer.hello = { features: { "process.startWait": true } };
  const chunks = [];
  const short = await workspace.exec(["sh", "-c", "echo out; echo err >&2; exit 3"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000, onOutput: (chunk) => chunks.push([chunk.stream, Buffer.from(chunk.data).toString()]) });
  assert.deepEqual(computer.methods(), ["process.start"], "one round trip: no read and no wait after the start");
  assert.equal(computer.calls[0][1].waitMs, 500);
  assert.deepEqual([Buffer.from(short.stdout).toString(), short.stderr, short.code, short.signal, short.timedOut], ["out\n", "err\n", 3, null, false]);
  assert.deepEqual(chunks.sort(), [["stderr", "err\n"], ["stdout", "out\n"]]);
  computer.clear();
  const long = await workspace.exec(["sh", "-c", "echo a; sleep 0.8; echo b"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000 });
  assert.equal(Buffer.from(long.stdout).toString(), "a\nb\n");
  assert.ok(computer.methods().includes("process.read") && computer.methods().includes("process.wait"), String(computer.methods()));
  computer.clear();
  await workspace.exec(["true"], { env: {}, timeoutMs: 120 });
  assert.equal(computer.calls[0][1].waitMs, 120, "never past the call's own deadline");
  computer.clear();
  // The deadline counts from the call, the start's wait in it: a program that outlives it is killed at it, not a wait later.
  const begun = Date.now();
  const late = await workspace.exec(["sh", "-c", "sleep 5"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 600 });
  assert.equal(late.timedOut, true);
  assert.ok(Date.now() - begun < 1000, `killed ${Date.now() - begun} ms after the call, its deadline 600 ms and the start's wait 500 ms`);
  computer.clear();
  const fed = await workspace.exec(["sh", "-c", "cat"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5000, stdin: Buffer.from("in") });
  assert.equal(Buffer.from(fed.stdout).toString(), "in");
  assert.equal(computer.calls[0][1].waitMs, undefined);
});

test("attached: a read of a file one computerd read holds is one round trip, its stat and its read asked together; a bigger one still checks its version around its pieces; a link still refuses", async () => {
  const { root, computer, workspace } = await attached();
  writeFileSync(join(root, "small.txt"), "hello");
  writeFileSync(join(root, "big.bin"), Buffer.alloc(COMPUTER_CHUNK + 10, 7));
  const inner = computer.client;
  let open = 0;
  let most = 0;
  // Each call answers a little later, so calls asked one after another are never open together.
  computer.client = { ...inner, async call(method, params, options) {
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 10));
    try { return await inner.call(method, params, options); } finally { open--; }
  } };
  assert.equal(Buffer.from(await workspace.read("small.txt")).toString(), "hello");
  assert.deepEqual([computer.methods(), most], [["files.stat", "files.read"], 2]);
  computer.clear();
  most = 0;
  assert.equal((await workspace.read("big.bin")).length, COMPUTER_CHUNK + 10);
  assert.deepEqual(computer.methods(), ["files.stat", "files.read", "files.stat", "files.read", "files.read", "files.stat"], "a piece read with the stat is never joined to pieces read after it");
  computer.clear();
  symlinkSync("small.txt", join(root, "link.txt"));
  await refused(workspace.read("link.txt"), "ESCAPE");
  await refused(workspace.read("none.txt"), "NOT_FOUND");
  mkdirSync(join(root, "dir"));
  await refused(workspace.read("dir"), "REFUSED");
  assert.equal((await workspace.read("small.txt", { offset: 1, length: 0 })).length, 0);
  assert.equal(Buffer.from(await workspace.read("small.txt", { offset: 1, length: 3 })).toString(), "ell");
});

test("attached: a write asks what is at every folder on its way and at its path at once, one round trip to the computer and not one a folder; each answer is still read in order", async () => {
  const { root, computer, workspace } = await attached();
  mkdirSync(join(root, "a", "b", "c"), { recursive: true });
  const inner = computer.client;
  let open = 0;
  let most = 0;
  // Each stat answers a little later, so stats asked one after another are never open together.
  computer.client = { ...inner, async call(method, params, options) {
    if (method !== "files.stat") return inner.call(method, params, options);
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 10));
    try { return await inner.call(method, params, options); } finally { open--; }
  } };
  await workspace.write("a/b/c/d.txt", "x");
  assert.equal(readFileSync(join(root, "a", "b", "c", "d.txt"), "utf8"), "x");
  assert.equal(most, 4, "a, a/b and a/b/c, and the path itself, asked together");
  // A link on the way still refuses before anything changes, whatever comes back past it.
  computer.plant.link("/workspace/a/l");
  await refused(workspace.write("a/l/c/e.txt", "x"), "ESCAPE", /"a\/l" is a symbolic link/);
});

test("attached, on a client that syncs the folder after each call that may change it (Archil): exec and a write answer with their syncs still in flight; grep, which reads the folder where it is kept, waits for one", async () => {
  const root = scratch();
  const local = localWorkspace(root);
  // The Archil Workspace's own shape: its folder kept elsewhere (an Archil mount), its grep that folder's.
  const base = { ...local, mountSpec: async () => ({ kind: "archil", disk: "dsk-1", region: "aws-us-east-1", folder: "f", token: "" }), grep: (pattern, options) => local.grep(pattern, options) };
  const computer = fakeComputer(root);
  // Every sync is held until the test lets it go: a call that waits on one stops there.
  const held = [];
  computer.client = syncingClient(computer.client, () => new Promise((resolve) => held.push(() => resolve({ ok: true, value: undefined }))));
  const workspace = attachedWorkspace(base, computer);
  const exec = await workspace.exec(["true"], { env: {}, timeoutMs: 5000 });
  assert.equal(exec.code, 0);
  await workspace.write("a.txt", "needle\n");
  assert.ok(held.length > 0, "the changes' syncs were started");
  let found;
  const grep = workspace.grep("needle").then((result) => { found = result; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(found, undefined, "grep answered before the folder's sync landed");
  for (let i = 0; i < 100 && found === undefined; i++) {
    for (const release of held.splice(0)) release();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await grep;
  assert.match(JSON.stringify(found), /a\.txt/);
});

test("attached: exec's stdin, a write computerd refuses: a program that closed its input (invalid) answers as it ended; any other failure (a write it did not read in time) fails the call at once, naming the cause, and kills the process", async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  const env = { PATH: "/usr/bin:/bin" };
  // computerd's answer to a write once the program closed its stdin or ended (process/table.go Write: EPIPE, EIO, a
  // closed file): kind invalid. The program's own exit is the answer.
  computer.overrides["process.write"] = { result: { ok: false, error: { code: "invalid", message: "process 1 no longer reads its input: it closed its stdin, or ended (0 of 12 bytes were written)" } } };
  const closed = await workspace.exec(["sh", "-c", "exit 5"], { env, timeoutMs: 5000, stdin: Buffer.from("never read\n") });
  assert.equal(closed.code, 5);
  // computerd's answer to a write the program did not read within its bound (writeTimeout, 10 s): kind timeout. The
  // program, which reads its input to the end, would wait for the stdin never closed until the call's own deadline; the
  // call fails now instead, the write's words in it, and the process is killed.
  computer.clear();
  computer.overrides["process.write"] = { result: { ok: false, error: { code: "timeout", message: "process 2 did not read its input: 0 of 12 bytes were written in 10s" } } };
  const started = Date.now();
  await refused(workspace.exec(["sh", "-c", "cat > /dev/null"], { env, timeoutMs: 30_000, stdin: Buffer.from("never read\n") }), "TIMEOUT", /did not read its input: 0 of 12 bytes were written/);
  assert.ok(Date.now() - started < 10_000, `failed at once, not at the call's deadline: ${Date.now() - started} ms`);
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"), "the process was killed");
});

test("attached: exec's stdin, a write computerd answers invalid for an error other than a closed input (its catch-all) while the program still reads: its stdin is closed at once (process.write close, its answer ignored), so the program sees its input end and answers now, not at the call's deadline", { timeout: 30_000 }, async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  const real = computer.overrides["process.write"];
  // computerd's catch-all for a write's OS error (process/table.go Write's default case): kind invalid, answered before
  // its close is looked at, so the program's stdin is still open. A write that only closes goes to the real process.
  computer.overrides["process.write"] = (params) => {
    if (params.data !== undefined) throw Object.assign(new Error("process 1's input could not be written: write |1: no buffer space available"), { code: "EINVAL" });
    return real(params);
  };
  const started = Date.now();
  const result = await workspace.exec(["sh", "-c", "cat > /dev/null; exit 7"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, stdin: Buffer.from("Authorization: never read\n") });
  assert.equal(result.timedOut, false, "not at the call's deadline");
  assert.equal(result.code, 7, "the program saw its input end and answered as it ended");
  assert.ok(Date.now() - started < 10_000, `at once: ${Date.now() - started} ms`);
  const writes = computer.calls.filter(([method]) => method === "process.write").map(([, params]) => params);
  assert.equal(writes.length, 2, JSON.stringify(writes));
  assert.deepEqual(writes[1], { id: writes[0].id, close: true }, "the close, alone, after the refused write");
});

test("attached: exec streams, gives onOutput every byte of a long output (its end included), keeps the cap's head, and says a signal", async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  const seen = [];
  // The program waits after "one" until the file "go" is there, which the test makes when onOutput gets "one": an exec
  // that answered only at its end would never see it, and would end at its deadline.
  const script = "printf one; while [ ! -e go ]; do sleep 0.01; done; head -c 400000 /dev/zero | tr '\\0' a; printf END";
  const out = await workspace.exec(["bash", "-c", script], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, maxOutput: 1000, onOutput: ({ stream, data }) => {
    if (seen.length === 0) writeFileSync(join(root, "go"), "");
    if (stream === "stdout") seen.push(Buffer.from(data));
  } });
  assert.equal(out.timedOut, false, "it streamed: the first piece came before the program ended");
  const all = Buffer.concat(seen);
  assert.equal(all.length, 3 + 400_000 + 3, "every byte, past computerd's 360 KB head and past the cap");
  assert.equal(all.subarray(-3).toString(), "END", "the end of a long output is there");
  assert.deepEqual([out.stdout.length, out.truncated, out.code], [1000, true, 0]);
  const termed = await workspace.exec(["bash", "-c", "kill -TERM $$"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
  assert.deepEqual([termed.code, termed.signal, termed.timedOut], [null, "SIGTERM", false], "computerd's TERM, said as Node says it");
});

test("attached: at the deadline, or an abort, exec sends KILL to the process and returns: timedOut, or an AbortError", async () => {
  const { root, computer, workspace } = await attached();
  realProcesses(computer, root);
  const slow = await workspace.exec(["sleep", "300"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 300 });
  assert.deepEqual([slow.code, slow.signal, slow.timedOut], [null, "SIGKILL", true], "ended at its deadline, by the KILL it sent");
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"));
  // Aborted when the program has said it started, not after a clock: had the abort done nothing, the exec would answer
  // at its deadline with a result, not reject.
  const controller = new AbortController();
  computer.clear();
  await assert.rejects(workspace.exec(["bash", "-c", "echo started; sleep 300"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 600_000, signal: controller.signal, onOutput: () => controller.abort() }), (error) => error?.name === "AbortError");
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"), "the abort sent KILL");
  computer.clear();
  await assert.rejects(workspace.exec(["true"], { env: {}, timeoutMs: 1000, signal: AbortSignal.abort() }), (error) => error?.name === "AbortError");
  assert.deepEqual(computer.calls, [], "an aborted signal starts nothing");
});

test("attached: stat is the computer's files.stat, never following: a link is a link, nothing there is undefined, a link on the way is ESCAPE", async () => {
  const { computer, workspace } = await attached();
  computer.plant.file("/workspace/sub/a.txt", "12345");
  computer.plant.link("/workspace/link", "/etc");
  computer.plant.link("/workspace/sub/hop", "/etc");
  const file = await workspace.stat("sub/a.txt");
  assert.deepEqual([file.kind, file.size, typeof file.mtimeMs], ["file", 5, "number"]);
  assert.deepEqual(computer.calls.find(([method]) => method === "files.stat")?.[1].follow, false);
  assert.deepEqual([(await workspace.stat("sub")).kind, (await workspace.stat("sub")).size], ["dir", 0]);
  assert.equal((await workspace.stat("")).kind, "dir");
  assert.equal((await workspace.stat("link")).kind, "link");
  assert.equal(await workspace.stat("missing"), undefined);
  assert.equal(await workspace.stat("missing/deeper"), undefined);
  assert.equal(await workspace.stat("sub/a.txt/under"), undefined);
  await refused(workspace.stat("sub/hop/passwd"), "ESCAPE");
  computer.clear();
  await refused(workspace.stat("../x"), "ESCAPE");
  assert.deepEqual(computer.calls, [], "a path that leaves the root never reaches the computer");
});

test("attached: process is the computer's, start's cwd and log taken relative to the run's folder, the rest passed through; grep searches the mounted folder", async () => {
  const { root, computer, workspace } = await attached();
  const params = { argv: ["npm", "run", "dev"], cwd: "app", env: { A: "1" }, stdin: true, log: "background/p1/output.log", waitGroup: true, orphans: "keep" };
  assert.deepEqual(await workspace.process.start(params), { ok: true, value: { id: "p1", pid: 42 } });
  assert.deepEqual(computer.calls.at(-1), ["process.start", { ...params, cwd: "/workspace/app", log: "/workspace/background/p1/output.log" }]);
  await workspace.process.start({ argv: ["top"] });
  assert.deepEqual(computer.calls.at(-1)[1], { argv: ["top"], cwd: "/workspace" }, "the run's folder by default, and no log unless asked");
  const read = await workspace.process.read({ id: "p1", stream: "log", offset: 0, waitMs: 100 });
  assert.equal(text(read.value.data), "out");
  await workspace.process.write({ id: "p1", data: "cQo=", close: true });
  await workspace.process.signal({ id: "p1", signal: "TERM" });
  await workspace.process.wait({ id: "p1", timeoutMs: 0 });
  await workspace.process.list({});
  assert.deepEqual(computer.calls.slice(-5), [
    ["process.read", { id: "p1", stream: "log", offset: 0, waitMs: 100 }], ["process.write", { id: "p1", data: "cQo=", close: true }],
    ["process.signal", { id: "p1", signal: "TERM" }], ["process.wait", { id: "p1", timeoutMs: 0 }], ["process.list", {}],
  ], "passed through unchanged");
  computer.clear();
  writeFileSync(join(root, "found.md"), "a needle\n");
  assert.deepEqual((await workspace.grep("needle")).matches, [{ path: "found.md", line: 1, text: "a needle" }]);
  assert.deepEqual(computer.calls, [], "grep never went to the computer");
  assert.deepEqual(await workspace.mountSpec(), { kind: "bind", path: root });
  await refused(workspace.attach(computer), "REFUSED", /already attached/);
});

test("attached: a computer's error comes back as the Workspace's code, in its words", async () => {
  const { computer, workspace } = await attached();
  const codes = [["not_found", "NOT_FOUND"], ["exists", "EXISTS"], ["limit", "TOO_LARGE"], ["timeout", "TIMEOUT"], ["denied", "REFUSED"], ["is_dir", "REFUSED"], ["gone", "UNAVAILABLE"], ["docker", "UNAVAILABLE"]];
  for (const [given, code] of codes) {
    computer.overrides["process.start"] = { result: { ok: false, error: { code: given, message: `said ${given}` } } };
    await refused(workspace.exec(["true"], { env: {}, timeoutMs: 1000 }), code, new RegExp(`said ${given}`));
  }
});

test("attached: a read of many chunks never joins two versions: a file replaced between chunks is read again, whole", async () => {
  const root = scratch();
  const size = COMPUTER_CHUNK * 2 + 5;
  writeFileSync(join(root, "big"), Buffer.alloc(size, "a"));
  let replaced = false;
  const computer = fakeComputer(root, {
    onRead: () => {
      if (replaced) return;
      replaced = true;
      // Another call replaces the file after the first chunk: same size, another time, other bytes.
      writeFileSync(join(root, "big.new"), Buffer.alloc(size, "b"));
      utimesSync(join(root, "big.new"), new Date(2020, 0, 1), new Date(2020, 0, 1));
      renameSync(join(root, "big.new"), join(root, "big"));
    },
  });
  const workspace = await localWorkspace(root).attach(computer, { readBackOf });
  const got = Buffer.from(await workspace.read("big"));
  assert.equal(got.length, size);
  assert.ok(got.every((byte) => byte === got[0]), "one version, never the start of one and the end of another");
  assert.equal(String.fromCharCode(got[0]), "b", "the read started again on the new version");
});

test("attached: a read-only file replaced in many chunks keeps its mode, and every chunk lands", { skip: process.getuid?.() === 0 && "root writes a read-only file anyway" }, async () => {
  const { root, workspace } = await attached();
  writeFileSync(join(root, "ro.bin"), "old");
  chmodSync(join(root, "ro.bin"), 0o444);
  const big = Buffer.alloc(COMPUTER_CHUNK * 2 + 7, 9);
  await workspace.write("ro.bin", big);
  assert.ok(readFileSync(join(root, "ro.bin")).equals(big), "every chunk landed");
  assert.equal(statSync(join(root, "ro.bin")).mode & 0o777, 0o444, "the target's mode is kept");
});

test("attached on a bind: a write's temporary file is synced on the host before the move, then the target and its folders", async () => {
  const root = scratch();
  const computer = fakeComputer(root);
  const workspace = attachedWorkspace(localWorkspace(root), computer, { synced: async (path, only) => { computer.calls.push(["synced", { path, only }]); return true; } });
  await workspace.write("notes/a.md", "hello");
  const order = computer.calls.map(([method, params]) => (method === "synced" ? `synced ${params.path.replace(/\.workspace-[0-9a-f]+\.tmp$/, "<temp>")} ${params.only ?? "up"}` : method));
  assert.deepEqual(order, ["files.stat", "files.stat", "files.write", "synced notes/<temp> file", "files.move", "synced notes/a.md up"]);
});

test("attached: a private file replaced in many chunks is never readable by others on the way", async () => {
  const { root, computer, workspace } = await attached();
  writeFileSync(join(root, "secret.txt"), "old");
  chmodSync(join(root, "secret.txt"), 0o600);
  // After each call that writes the temporary file, what others could do with it on the host.
  const seen = [];
  const call = computer.client.call;
  computer.client.call = async (method, params) => {
    const result = await call(method, params);
    if (method === "files.write" && params.path.includes(".workspace-")) seen.push(statSync(join(root, params.path.slice("/workspace".length))).mode & 0o777);
    return result;
  };
  await workspace.write("secret.txt", Buffer.alloc(COMPUTER_CHUNK * 2 + 3, 1));
  assert.equal(seen.length, 3);
  assert.ok(seen.every((mode) => (mode & 0o077) === 0), `the temporary file was never open to others: ${seen.map((m) => m.toString(8)).join(", ")}`);
  assert.equal(statSync(join(root, "secret.txt")).mode & 0o777, 0o600);
});

test("attached on a bind: a write-only file is replaced, and synced on the host on the way", { skip: process.getuid?.() === 0 && "root reads a write-only file anyway" }, async () => {
  const { root, workspace } = await attached();
  writeFileSync(join(root, "drop.box"), "old");
  chmodSync(join(root, "drop.box"), 0o200);
  const big = Buffer.alloc(COMPUTER_CHUNK + 9, 4);
  await workspace.write("drop.box", big);
  assert.equal(statSync(join(root, "drop.box")).mode & 0o777, 0o200, "the target's mode is kept");
  chmodSync(join(root, "drop.box"), 0o600);
  assert.ok(readFileSync(join(root, "drop.box")).equals(big), "every byte landed");
  await workspace.append("drop.box", "more");
  chmodSync(join(root, "drop.box"), 0o200);
  await workspace.append("drop.box", "and more");
});

test("attached: a read of no bytes still says a missing path, or a directory", async () => {
  const { root, workspace } = await attached();
  writeFileSync(join(root, "f"), "x");
  mkdirSync(join(root, "d"));
  await refused(workspace.read("missing", { length: 0 }), "NOT_FOUND");
  await refused(workspace.read("d", { length: 0 }), "REFUSED", /directory/);
  assert.equal((await workspace.read("f", { length: 0 })).length, 0);
  assert.equal((await workspace.read("f", { offset: 5, length: 0 })).length, 0);
});

test("attached: a folder link on the way is refused before a call changes anything; a read may follow it inside the computer", async () => {
  const { root, computer, workspace } = await attached();
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real", "kept"), "kept");
  computer.plant.link("/workspace/alias", "real");
  await refused(workspace.append("alias/log", "x"), "ESCAPE", /"alias" is a symbolic link/);
  await refused(workspace.write("alias/new", "x"), "ESCAPE", /"alias" is a symbolic link/);
  await refused(workspace.mkdir("alias/sub"), "ESCAPE", /"alias" is a symbolic link/);
  await refused(workspace.mkdir("alias"), "ESCAPE", /"alias" is a symbolic link/);
  await refused(workspace.remove("alias/kept", { force: true }), "ESCAPE", /"alias" is a symbolic link/);
  assert.deepEqual(readdirSync(join(root, "real")), ["kept"], "nothing landed, nothing went: no call that failed changed the folder");
  assert.equal(Buffer.from(await workspace.read("alias/kept")).toString(), "kept", "a read follows a link inside the computer, its mount the boundary");
});

test("attached on a bind: what the host cannot open to sync, the computer syncs as its owner; if it cannot either, the write fails before the move", async () => {
  const root = scratch();
  writeFileSync(join(root, "a.md"), "old");
  writeFileSync(join(root, "private.md"), "old");
  // Each file's mode set here, not by the umask of whoever runs the test (under 077 a new file is already 0600).
  chmodSync(join(root, "a.md"), 0o644);
  chmodSync(join(root, "private.md"), 0o600);
  const computer = fakeComputer(root);
  const ran = [];
  computer.overrides["exec.run"] = (params) => { ran.push(params.argv); return { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }; };
  // The host's sync answers false: another account's private file, which it cannot open.
  const workspace = attachedWorkspace(localWorkspace(root), computer, { synced: async () => false });
  await workspace.write("a.md", "new");
  assert.equal(ran.length, 2, "the temporary file before the move, then the target");
  assert.match(ran[0].join(" "), /^sync \/workspace\/\.workspace-[0-9a-f]{16}\.tmp$/);
  assert.deepEqual(ran[1], ["sync", "/workspace/a.md"]);
  const order = computer.methods().filter((method) => method !== "files.stat");
  assert.deepEqual(order, ["files.write", "exec.run", "files.write", "files.move", "exec.run"], "the temporary file's bytes are synced before its mode and the move");
  assert.equal(statSync(join(root, "a.md")).mode & 0o777, 0o644, "it keeps its mode");
  // A 0600 file's temporary file is already 0600: no write sets its mode, and the order is the same without it.
  computer.clear();
  await workspace.write("private.md", "new");
  assert.deepEqual(computer.methods().filter((method) => method !== "files.stat"), ["files.write", "exec.run", "files.move", "exec.run"]);
  assert.equal(statSync(join(root, "private.md")).mode & 0o777, 0o600);
  rmSync(join(root, "private.md"));
  // The computer's own sync fails: the write fails in words, before the move, and the target keeps its bytes.
  computer.overrides["exec.run"] = () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false, truncated: false });
  await refused(workspace.write("a.md", "lost?"), "UNAVAILABLE", /could not be made durable: this host cannot open it, and the computer's own sync failed \(sync exited 1\)/);
  assert.equal(readFileSync(join(root, "a.md"), "utf8"), "new", "the target is untouched");
  assert.deepEqual(readdirSync(root), ["a.md"], "and the temporary file is gone");
});

test("attached on a bind, with the real host sync: a file the host cannot open (mode 0000) is synced by the computer, never skipped", { skip: process.getuid?.() === 0 && "root opens any file" }, async () => {
  const { root, computer, workspace } = await attached();
  writeFileSync(join(root, "locked"), "old");
  chmodSync(join(root, "locked"), 0o000);
  const ran = [];
  computer.overrides["exec.run"] = (params) => { ran.push(params.argv.join(" ")); return { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }; };
  await workspace.write("locked", "new");
  assert.deepEqual(ran, ["sync /workspace/locked"], "the target, which the host could not open, was synced in the computer");
  chmodSync(join(root, "locked"), 0o600);
  assert.equal(readFileSync(join(root, "locked"), "utf8"), "new");
});

test("attached: writeNew makes a file only where nothing is, by a temporary file and a move that never replaces: a file landing at the path before the move is kept, the temporary file removed", async () => {
  const landed = [];
  const { root, computer, workspace } = await attached({ onMove: ({ to }) => {
    const at = landed.shift();
    if (at && to === `/workspace/${at}`) writeFileSync(join(root, at), "theirs");
  } });
  assert.equal(await workspace.writeNew("notes/a.md", "hello"), true, "made where nothing was");
  assert.equal(readFileSync(join(root, "notes/a.md"), "utf8"), "hello");
  const move = computer.calls.find(([method]) => method === "files.move");
  assert.match(move[1].from, /^\/workspace\/notes\/\.workspace-[0-9a-f]{16}\.tmp$/);
  assert.deepEqual([move[1].to, move[1].overwrite], ["/workspace/notes/a.md", undefined], "the move never replaces");
  assert.equal(await workspace.writeNew("notes/a.md", "again"), false, "a file there is kept");
  assert.equal(readFileSync(join(root, "notes/a.md"), "utf8"), "hello");
  mkdirSync(join(root, "notes/folder"));
  assert.equal(await workspace.writeNew("notes/folder", "x"), false, "a folder there is kept");
  assert.ok(statSync(join(root, "notes/folder")).isDirectory());
  writeFileSync(join(root, "elsewhere.md"), "target");
  symlinkSync(join(root, "elsewhere.md"), join(root, "notes/link.md"));
  assert.equal(await workspace.writeNew("notes/link.md", "x"), false, "a link there is kept, never followed");
  assert.equal(readlinkSync(join(root, "notes/link.md")), join(root, "elsewhere.md"));
  assert.equal(readFileSync(join(root, "elsewhere.md"), "utf8"), "target");
  // The window: nothing at the check, then a file lands at the path before the move.
  landed.push("notes/raced.md");
  assert.equal(await workspace.writeNew("notes/raced.md", "mine"), false, "the file that landed is held");
  assert.equal(readFileSync(join(root, "notes/raced.md"), "utf8"), "theirs", "and kept, never replaced");
  assert.ok(lstatSync(join(root, "notes/raced.md")).isFile());
  assert.deepEqual(readdirSync(join(root, "notes")).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left");
});
