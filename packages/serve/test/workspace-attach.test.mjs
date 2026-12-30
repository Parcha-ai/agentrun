// Attach (serve/src/workspace/attach.ts): a run's Workspace reached inside a computer, tested with a fake computerd
// client that records every call (workspace-fake-computer.mjs), so the delegation is shown without the computer
// module's daemon. Also: the mount a local Workspace asks for, the read-back attach checks, and the background surface
// with no computer.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DaemonClient, readBackOf, syncingClient } from "@parcha/agentrun-computer";
import { boundTo } from "@parcha/agentrun-kernel/process";
import { claimCutClient } from "../dist/computer-calls.js";
import { redactedAnswer } from "../dist/key-refusal.js";
import { bookedIn, inToolCall } from "../dist/paid-calls.js";
import { Channel } from "../dist/runner/run-channel.js";
import { registerRunErrors } from "../dist/runner/run-errors.js";
import { attachedWorkspace, checkReadBack, COMPUTER_CHUNK, localWorkspace, NO_COMPUTER, WorkspaceError } from "../dist/workspace/index.js";
import { answerText, piExecutor } from "../dist/workspace/executors.js";
import { bashTool, piEnv } from "../dist/workspace/pi-env.js";
import { earlyAnswers } from "../dist/workspace/synced-folder.js";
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
/** `base` attached to `computer` as a folder copied to it, its lines put in `lines`: the one kind of folder whose
 *  commands answer before their end is seen. */
const copiedTo = (base, computer, lines = []) => attachedWorkspace(base, computer, { synced: async () => true, copied: { runId: "run-1", log: (line) => void lines.push(line) } });
/** A copied folder attached to a fake computer that runs real programs. */
async function copied() {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  const lines = [];
  return { root, base, computer, lines, workspace: copiedTo(base, computer, lines) };
}
const text = (base64) => Buffer.from(base64, "base64").toString("utf8");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test("attached: output the computer dropped before it was read is counted", async () => {
  const { computer, workspace } = await attached();
  computer.overrides["process.start"] = () => ({ id: "p1", pid: 7 });
  computer.overrides["process.wait"] = () => ({ exitCode: 0, signal: null });
  computer.overrides["process.read"] = ({ stream, offset }) => {
    if (stream === "stderr") return { data: "", nextOffset: offset, dropped: 0, exited: true, size: 0 };
    if (offset === 0) return { data: Buffer.from("head").toString("base64"), nextOffset: 4, dropped: 0, exited: false, size: 4 };
    return { data: Buffer.from("tail").toString("base64"), nextOffset: 108, dropped: 100, exited: true, size: 108 };
  };
  const run = () => workspace.exec(["true"], { env: {}, timeoutMs: 5_000 });
  const cut = await run();
  assert.deepEqual([cut.stdout.toString(), cut.truncated, cut.lost], ["headtail", true, 100]);
  computer.overrides["process.read"] = ({ offset }) => ({ data: "", nextOffset: offset, dropped: 0, exited: true, size: 0 });
  assert.equal("lost" in await run(), false, "nothing lost, nothing said");
});

test("attached: a program that ended before its deadline keeps its exit code when the answer comes after it; one the deadline ended is timed out", { concurrency: true }, async (t) => {
  await Promise.all([
    ["ended with 0", "exit 0", undefined, [0, false]],
    ["ended with 3", "exit 3", undefined, [3, false]],
    ["ended with 137 before the deadline", "exit 137", [1_000, 1_400], [137, false]],
    ["137 once the deadline had passed", "exit 137", [1_000, 2_600], [null, true]],
    ["137, and no word on when", "exit 137", undefined, [null, true]],
  ].map(([what, script, times, expected]) => t.test(what, async () => {
    const { root, computer, workspace } = await attached();
    realProcesses(computer, root);
    // The answer that says the program ended is held back past the deadline, as the folder's sync after it does.
    let pastDeadline;
    const deadlinePassed = new Promise((resolve) => { pastDeadline = resolve; });
    const signal = computer.overrides["process.signal"];
    computer.overrides["process.signal"] = (params) => {
      pastDeadline();
      return signal(params);
    };
    const real = computer.overrides["process.wait"];
    computer.overrides["process.wait"] = async (params) => {
      const ended = await real(params);
      if (times) computer.overrides["process.list"] = () => ({ processes: [{ id: params.id, startedAt: times[0], endedAt: times[1] }], truncated: false, next: 0 });
      await deadlinePassed;
      return ended;
    };
    const late = await workspace.exec(["bash", "-c", `printf out; ${script}`], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000 });
    assert.deepEqual([Buffer.from(late.stdout).toString(), late.code, late.signal, late.timedOut], ["out", expected[0], expected[1] ? "SIGKILL" : null, expected[1]]);
    assert.equal(computer.methods().filter((method) => method === "process.start").length, 1, "run once");
  })));
});

/** A copied folder on a computer whose folder is synced after each call that may change it (the computer module's
 *  syncingClient), each call taking `linkMs` to reach it and a read's answer as long to come back: a sync asked once the program was sent KILL, or saw its end,
 *  takes `syncMs` (or only `process.wait`'s sync when `onlyWait` is true, so a command that ended does not pay `syncMs` three times). */
async function syncedSlowly(t, { linkMs = 0, syncMs, onlyWait = false, onKill = () => {} }) {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  for (const method of ["process.read", "process.signal"]) {
    const real = computer.overrides[method];
    computer.overrides[method] = async (params) => {
      if (method === "process.signal") onKill(root);
      const link = () => linkMs > 0 && new Promise((resolve) => setTimeout(resolve, linkMs));
      await link();
      const result = await real(params);
      if (method === "process.read") await link();
      return result;
    };
  }
  const timers = [];
  t.after(() => timers.forEach(clearTimeout));
  const delay = (why) => (onlyWait ? (why === "process.wait" ? syncMs : 0) : (why === "process.start" ? 0 : syncMs));
  const sync = ({ why }) => new Promise((resolve) => timers.push(setTimeout(() => resolve({ ok: true, value: undefined }), delay(why))));
  return { computer, workspace: copiedTo(base, { ...computer, client: syncingClient(computer.client, sync) }) };
}

test("attached: a command past its limit answers soon after it, with every byte written before it, while the folder's sync after its end goes on", { timeout: 60_000 }, async (t) => {
  let before = "";
  // 300 ms each way: the reads reach the program about 900 and 1500 ms after its start, the KILL 1300 ms after it.
  const { computer, workspace } = await syncedSlowly(t, { linkMs: 300, syncMs: 15_000, onKill: (root) => { before ||= readFileSync(join(root, "written"), "utf8"); } });
  computer.overrides["process.list"] = listedWith(2_100);
  let answered = false;
  let after = 0;
  const seen = [];
  const from = Date.now();
  const script = "i=0; while :; do printf \"$i \"; printf \"$i \" >> written; i=$((i+1)); sleep 0.02; done";
  const late = await workspace.exec(["bash", "-c", script], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000, onOutput: ({ data }) => { if (answered) after++; seen.push(Buffer.from(data)); } });
  answered = true;
  const took = Date.now() - from;
  assert.ok(took < 12_000, `the answer came ${took} ms after the start of a command with a limit of 1000 ms`);
  assert.deepEqual([late.code, late.signal, late.timedOut], [null, "SIGKILL", true]);
  assert.ok(before.length > 0 && late.stdout.toString().startsWith(before), `written before the limit: ${before}; kept: ${late.stdout}`);
  assert.equal(Buffer.concat(seen).toString(), late.stdout.toString(), "onOutput was given the same bytes, each once");
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"), "the program was sent KILL");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(after, 0, "nothing is given to onOutput after the answer");
});

test("attached: a command that ended within its limit waits past it for the folder's sync, and keeps its exit code", { timeout: 60_000 }, async (t) => {
  const { computer, workspace } = await syncedSlowly(t, { syncMs: 4_000, onlyWait: true });
  computer.overrides["process.list"] = () => ({ processes: [{ id: "p1", startedAt: 1_000, endedAt: 1_100 }], truncated: false, next: 0 });
  const from = Date.now();
  const done = await workspace.exec(["bash", "-c", "printf out; exit 3"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000 });
  assert.deepEqual([done.stdout.toString(), done.code, done.signal, done.timedOut], ["out", 3, null, false]);
  assert.ok(Date.now() - from >= 4_000, "it answered once the folder was synced");
});

const END_NOT_CONFIRMED = "The command passed its limit and was told to stop; the computer has not confirmed that it ended or that its files were saved.";
const SAVE_NOT_CONFIRMED = "The computer has not confirmed that its files were saved.";
/** exec's answer to `argv` with a limit of 1 second, which has to come within 12 seconds of its start. */
async function answeredSoon(workspace, argv) {
  const from = Date.now();
  let timer;
  const tooLate = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("no answer within 12000 ms of the start of a command with a limit of 1000 ms")), 12_000); });
  try {
    const done = await Promise.race([workspace.exec(argv, { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000 }), tooLate]);
    return { ...done, took: Date.now() - from };
  } finally {
    clearTimeout(timer);
  }
}
/** The computer's list with the command in it: ended at `endedAt`, or still running (null). */
const listedWith = (endedAt) => () => ({ processes: [{ id: "p1", startedAt: 1_000, endedAt }], truncated: false, next: 0 });

test("attached: a command past its limit whose KILL and list are never answered: the answer says its end is not confirmed, and claims no signal", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await copied();
  computer.overrides["process.signal"] = () => new Promise(() => {});
  computer.overrides["process.list"] = () => new Promise(() => {});
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.code, late.signal, late.timedOut, late.truncated, late.note], ["out", null, null, true, false, END_NOT_CONFIRMED]);
});

test("attached: a command past its limit that the computer lists as still running after its KILL: the answer says its end is not confirmed", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await copied();
  computer.overrides["process.signal"] = () => ({});
  computer.overrides["process.list"] = listedWith(null);
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.code, late.signal, late.timedOut, late.truncated, late.note], ["out", null, null, true, false, END_NOT_CONFIRMED]);
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"), "the program was sent KILL");
});

test("attached: a command past its limit that the computer says ended, its folder's sync still open: SIGKILL, and the answer says its files are not confirmed saved", { timeout: 60_000 }, async (t) => {
  const { computer, workspace } = await syncedSlowly(t, { syncMs: 15_000 });
  computer.overrides["process.list"] = listedWith(2_100);
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.code, late.signal, late.timedOut, late.note], ["out", null, "SIGKILL", true, SAVE_NOT_CONFIRMED]);
});

test("attached: a command past its limit that wrote more than the page asked at the deadline holds, the rest not read: truncated", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await copied();
  computer.overrides["process.signal"] = () => ({});
  computer.overrides["process.list"] = listedWith(null);
  // Only the reads asked at the deadline (waitMs 0) answer: the others find a slow link.
  const real = computer.overrides["process.read"];
  computer.overrides["process.read"] = (params) => (params.waitMs === 0 ? real(params) : new Promise(() => {}));
  const late = await answeredSoon(workspace, ["bash", "-c", "head -c 700000 /dev/zero; exec sleep 14"]);
  assert.deepEqual([late.stdout.length, late.timedOut, late.truncated], [COMPUTER_CHUNK, true, true]);
});

test("attached: a command past its limit whose page asked at the deadline never came: truncated", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await copied();
  computer.overrides["process.signal"] = () => ({});
  computer.overrides["process.list"] = listedWith(null);
  const real = computer.overrides["process.read"];
  computer.overrides["process.read"] = (params) => (params.waitMs === 0 && params.stream === "stdout" ? new Promise(() => {}) : real(params));
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.timedOut, late.truncated], ["out", true, true]);
});

test("attached: a command that ended within its limit, its folder's sync open past it: its exit code and no note", { timeout: 60_000 }, async (t) => {
  const { computer, workspace } = await syncedSlowly(t, { syncMs: 4_000, onlyWait: true });
  computer.overrides["process.list"] = listedWith(1_100);
  const done = await workspace.exec(["bash", "-c", "printf out; exit 3"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000 });
  assert.deepEqual([done.stdout.toString(), done.code, done.signal, done.timedOut, done.truncated, "note" in done], ["out", 3, null, false, false, false]);
});

/** The calls a program's late end makes: its KILL answers at once and reaches it only when `deliver()` is called;
 *  each read waits at most 200 ms, so none is open when it ends. `ended()`: when it did. */
function killedLate(computer) {
  const signal = computer.overrides["process.signal"];
  const read = computer.overrides["process.read"];
  const wait = computer.overrides["process.wait"];
  let ended;
  let pending;
  let delivered = false;
  computer.overrides["process.signal"] = (params) => {
    if (delivered) void signal(params);
    else pending = () => signal(params);
    void wait({ id: params.id, timeoutMs: 60_000 }).then(() => { ended = Date.now(); });
    return {};
  };
  computer.overrides["process.read"] = (params) => read({ ...params, waitMs: Math.min(params.waitMs, 200) });
  computer.overrides["process.list"] = listedWith(null);
  return {
    ended: () => ended,
    deliver: () => {
      delivered = true;
      const run = pending;
      pending = undefined;
      return run?.();
    },
  };
}
/** What was rejected with nobody to take it, while the row runs. */
function unhandled(t) {
  const seen = [];
  const on = (error) => seen.push(error);
  process.on("unhandledRejection", on);
  t.after(() => process.off("unhandledRejection", on));
  return seen;
}
const NOT_SYNCED = / event=command_end_sync_failed run=run-1 code=(\S+) level=warn$/;

test("attached, a copied folder: a KILL that lands after the answer: a sync is still asked after the command's end, and neither the answer nor onOutput changes", { timeout: 60_000 }, async (t) => {
  const { base, computer } = await copied();
  const late = killedLate(computer);
  t.after(() => late.deliver());
  const rejected = unhandled(t);
  const lines = [];
  const syncs = [];
  const client = syncingClient(computer.client, async ({ why }) => (syncs.push({ why, at: Date.now() }), { ok: true, value: undefined }));
  const wrap = { ...client, call: (method, ...rest) => (method === "process.wait" && waits.push(inToolCall()), client.call(method, ...rest)) };
  const waits = [];
  const workspace = copiedTo(base, { ...computer, client: wrap }, lines);
  const seen = [];
  // Made inside a tool call, as the model's bash is.
  const done = await bookedIn({ call: "toolu_1", pause: async () => {} }, () => workspace.exec(["bash", "-c", "printf out; while :; do printf more; sleep 0.1; done"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000, onOutput: ({ data }) => seen.push(data) }));
  assert.equal(late.ended(), undefined, "the answer came before the command's end");
  const answer = structuredClone(done);
  const given = seen.length;
  assert.deepEqual([done.signal, done.timedOut, done.note], [null, true, END_NOT_CONFIRMED]);
  late.deliver();
  for (const end = Date.now() + 10_000; (late.ended() === undefined || !syncs.some(({ at }) => at >= late.ended())) && Date.now() < end;) await pause(50);
  await pause(200);
  assert.ok(late.ended() !== undefined, "the KILL ended it");
  assert.ok(syncs.some(({ at }) => at >= late.ended()), `a sync was asked after the end at ${late.ended()}: ${JSON.stringify(syncs)}`);
  assert.deepEqual(structuredClone(done), answer);
  assert.equal(seen.length, given, "nothing is given to onOutput after the answer");
  assert.deepEqual(lines, [], "an end that was seen and synced is not logged");
  assert.deepEqual(rejected, []);
  assert.deepEqual(waits, [false], "one wait, which belongs to no tool call");
});

test("attached, a copied folder: the sync behind the answer fails: one log line with the run's id and the code, and nothing else of it", { timeout: 60_000 }, async (t) => {
  const { base, computer } = await copied();
  computer.overrides["process.list"] = listedWith(2_100);
  const rejected = unhandled(t);
  const lines = [];
  let releaseSync;
  const holdSync = new Promise((resolve) => { releaseSync = resolve; });
  let failed = 0;
  const client = syncingClient(computer.client, async ({ why }) => {
    if (why === "process.start") return { ok: true, value: undefined };
    if (failed === 0) await holdSync;
    failed += 1;
    return { ok: false, error: { code: "unavailable", message: "put \"secret-name.txt\" failed" } };
  });
  const late = await answeredSoon(copiedTo(base, { ...computer, client }, lines), ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.signal, late.timedOut, late.note], ["SIGKILL", true, SAVE_NOT_CONFIRMED]);
  assert.deepEqual(lines, [], "the sync is still open at the answer");
  releaseSync();
  for (const end = Date.now() + 10_000; lines.length === 0 && Date.now() < end;) await pause(50);
  await pause(200);
  assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
  assert.equal(NOT_SYNCED.exec(lines[0])?.[1], "unavailable", lines[0]);
  assert.doesNotMatch(lines[0], /secret-name|sleep|printf|workspace|out/, "no path, no command, no output");
  assert.deepEqual(rejected, []);
});

/** A mounted folder's workspace, attached as archil.ts attaches one: `sync` answers each save its computer's client asks. */
async function mounted(sync) {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  const lines = [];
  const client = syncingClient(computer.client, sync);
  return { computer, lines, workspace: attachedWorkspace(base, { ...computer, client }, { synced: async () => true, late: { runId: "run-1", log: (line) => lines.push(line) } }) };
}
const saved = { ok: true, value: undefined };
/** A save that does not answer while the row runs, but the start's. */
const standsStill = ({ why }) => (why === "process.start" ? Promise.resolve(saved) : new Promise(() => {}));

test("attached, a mounted folder: a command past its limit answers soon after it with what it wrote, though the save behind its KILL never answers", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await mounted(standsStill);
  computer.overrides["process.list"] = listedWith(2_100);
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.code, late.signal, late.timedOut, late.note], ["out", null, "SIGKILL", true, SAVE_NOT_CONFIRMED]);
  assert.ok(computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL"), "the program was sent KILL");
});

test("attached, a mounted folder: a command its computer never says ended answers soon after its limit, whatever became of its KILL", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await mounted(async () => saved);
  computer.overrides["process.signal"] = () => new Promise(() => {});
  computer.overrides["process.list"] = listedWith(null);
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.deepEqual([late.stdout.toString(), late.code, late.signal, late.timedOut, late.note], ["out", null, null, true, END_NOT_CONFIRMED]);
});

for (const [folder, over] of [["mounted", () => mounted(standsStill)], ["copied", (t) => syncedSlowly(t, { syncMs: 30_000 })]]) {
  test(`attached, a ${folder} folder: a command that ended within its limit, its save still open past it: its exit code and all it wrote, and that its files are not confirmed saved`, { timeout: 60_000 }, async (t) => {
    const { computer, workspace } = await over(t);
    computer.overrides["process.list"] = () => ({ processes: [{ id: "p1", startedAt: 1_000, endedAt: 1_100, exitCode: 3, signal: null }], truncated: false, next: 0 });
    const done = await answeredSoon(workspace, ["bash", "-c", "printf out; printf err >&2; exit 3"]);
    assert.deepEqual([done.stdout.toString(), done.stderr, done.code, done.signal, done.timedOut, done.truncated, done.note], ["out", "err", 3, null, false, false, SAVE_NOT_CONFIRMED]);
  });
}

test("attached, a mounted folder: the save behind an answer that fails is one log line with the run's id and its code", { timeout: 60_000 }, async () => {
  const { computer, lines, workspace } = await mounted(async ({ why }) => {
    if (why === "process.start") return saved;
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    return { ok: false, error: { code: "unavailable", message: "the folder's service did not answer" } };
  });
  computer.overrides["process.list"] = listedWith(2_100);
  const late = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.equal(late.note, SAVE_NOT_CONFIRMED);
  for (const by = Date.now() + 20_000; lines.length === 0 && Date.now() < by;) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lines.length, 1);
  assert.match(lines[0], NOT_SYNCED);
});

test("attached, a mounted folder: a save that fails before the answer goes out is told to the command's caller", { timeout: 60_000 }, async () => {
  const { computer, workspace } = await mounted(async ({ why }) => (why === "process.start" || why === "process.signal" ? saved : { ok: false, error: { code: "unavailable", message: "the folder's service did not answer" } }));
  computer.overrides["process.list"] = listedWith(2_100);
  await refused(workspace.exec(["bash", "-c", "printf out; exec sleep 14"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1_000 }), "UNAVAILABLE", /could not be made durable: the folder's service did not answer/);
});

/** A computer that starts a program and says nothing of it any more, but that it is still running: `waits` has the
 *  options of each process.wait. */
const endless = (endedAt = () => null) => {
  const waits = [];
  const client = {
    call: (method, _params, options) => {
      if (method === "process.start") return Promise.resolve({ ok: true, value: { id: "p1", pid: 42 } });
      if (method === "process.list") return Promise.resolve({ ok: true, value: listedWith(endedAt())() });
      return new Promise((resolve) => method === "process.wait" && waits.push({ ...options, answer: resolve }));
    },
    close: () => {},
  };
  return { waits, computer: { id: "computer-1", client, readBack: async () => ({ ok: true, value: {} }) } };
};

test("attached, a copied folder: the wait behind the answer ends 2 minutes after it when the command's end never comes, on one log line", async (t) => {
  const { waits, computer } = endless();
  const rejected = unhandled(t);
  const lines = [];
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = copiedTo(localWorkspace(scratch()), computer, lines).exec(["sleep", "300"], { env: {}, timeoutMs: 1_000 });
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(5_000);
  const done = await running;
  await settle();
  assert.deepEqual([done.timedOut, done.note, waits.length], [true, END_NOT_CONFIRMED, 1]);
  t.mock.timers.tick(119_999);
  await settle();
  assert.deepEqual([lines, waits[0].signal.aborted], [[], false], "still waiting just before its bound");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(waits[0].signal.aborted, true, "the wait is given up");
  t.mock.timers.tick(600_000);
  await settle();
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(NOT_SYNCED.exec(lines[0])?.[1], "timeout", lines[0]);
  assert.equal(waits.length, 1, "and is not made again");
  assert.deepEqual(rejected, []);
});

test("attached with no log named, as a machine's own disk is: a failure behind an answer is one line on the runner's own log, with the computer's id", async (t) => {
  const { computer } = endless();
  const said = [];
  t.mock.method(console, "error", (line) => void said.push(String(line)));
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = attachedWorkspace({}, computer, { root: "/repo" }).exec(["sleep", "300"], { env: {}, timeoutMs: 1_000 });
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(5_000);
  assert.equal((await running).note, END_NOT_CONFIRMED);
  await settle();
  t.mock.timers.tick(120_000);
  await settle();
  assert.deepEqual(said.map((line) => line.replace(/^.*event=/, "event=")), ["event=command_end_sync_failed computer=computer-1 code=timeout level=warn"]);
});

test("attached, a copied folder: a sync of over 2 minutes behind a command that ended is waited for: no line, and the run's end is told of the wait", async (t) => {
  let endedAt = null;
  const { waits, computer } = endless(() => endedAt);
  const lines = [];
  const told = [];
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = attachedWorkspace(localWorkspace(scratch()), computer, { copied: { runId: "run-1", log: (line) => void lines.push(line), behind: (wait) => void told.push(wait()) } }).exec(["sleep", "300"], { env: {}, timeoutMs: 1_000 });
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(5_000);
  await running;
  assert.equal(told.length, 1, "told before the answer went out");
  let over = false;
  void told[0].then(() => (over = true));
  endedAt = 9_000;
  t.mock.timers.tick(600_000);
  await settle();
  assert.deepEqual([lines, waits[0].signal.aborted, over], [[], false, false]);
  waits[0].answer({ ok: false, error: { code: "io", message: "the sync failed" } });
  await settle();
  assert.equal(over, true);
  assert.equal(NOT_SYNCED.exec(lines[0])?.[1], "io", String(lines));
});

test("attached, a copied folder: the wait behind the answer does not keep the process running", { timeout: 60_000 }, async () => {
  const script = `
    import { attachedWorkspace, localWorkspace } from ${JSON.stringify(new URL("../dist/workspace/index.js", import.meta.url).href)};
    let waits = 0;
    const answers = { "process.start": { id: "p1", pid: 42 }, "process.list": { processes: [], truncated: false, next: 0 } };
    const client = { call: (method) => (method === "process.wait" && waits++, method in answers ? Promise.resolve({ ok: true, value: answers[method] }) : new Promise(() => {})), close() {} };
    const workspace = attachedWorkspace(localWorkspace(${JSON.stringify(scratch())}), { id: "computer-1", client }, { copied: { runId: "run-1", log: console.log } });
    const done = await workspace.exec(["sleep", "300"], { env: {}, timeoutMs: 100 });
    process.stdout.write(JSON.stringify([done.timedOut, waits]));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  let answeredAt;
  child.stdout.on("data", (chunk) => { answeredAt ??= Date.now(); out += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.deepEqual([code, out], [0, "[true,1]"], "it ended with the wait open");
  assert.ok(Date.now() - answeredAt < 5_000, `it ended ${Date.now() - answeredAt} ms after the answer`);
});

test("attached, a copied folder: with the wait behind the answer still open, the run's end takes no longer than without one, and ends that wait", { timeout: 60_000 }, async (t) => {
  // The run's own chain: the computer's client over its connection, the sync after its calls, the cut with the claim.
  const chain = () => {
    const { computer } = endless();
    const readable = new PassThrough();
    const writable = new PassThrough();
    const asked = [];
    let rest = "";
    writable.on("data", (chunk) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop();
      for (const line of parts.filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        asked.push(method);
        void computer.client.call(method, params).then((answer) => readable.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: answer.value })}\n`));
      }
    });
    const claim = new AbortController();
    const client = syncingClient(new DaemonClient({ readable, writable }), async () => ({ ok: true, value: undefined }), claim.signal);
    return { asked, claim, cut: claimCutClient(client, claim.signal) };
  };
  /** The run's end over `one`: the cut let go, the connection closed. */
  const end = (one) => {
    const from = performance.now();
    one.cut.release(AbortSignal.timeout(30_000));
    one.cut.client.close();
    return performance.now() - from;
  };
  const rejected = unhandled(t);
  const lines = [];
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = chain();
  const running = answeredSoon(copiedTo(localWorkspace(scratch()), { id: "computer-1", client: one.cut.client }, lines), ["sleep", "300"]);
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(5_000);
  const done = await running;
  assert.equal(done.note, END_NOT_CONFIRMED);
  for (let i = 0; i < 100 && !one.asked.includes("process.wait"); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(one.asked.filter((method) => method === "process.wait").length, 1, "the wait is open");
  assert.deepEqual(lines, []);
  const without = end(chain());
  const took = end(one);
  assert.ok(took < without + 100, `the end took ${took} ms with a wait open, ${without} ms without`);
  await settle();
  assert.equal(lines.length, 1, "the wait stopped with the connection");
  assert.equal(NOT_SYNCED.exec(lines[0])?.[1], "gone", lines[0]);
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual([lines.length, rejected], [1, []]);
});

/** A copied folder whose syncs stay open until the row answers them (`syncs`), on a computer that runs real programs.
 *  `early()`: a command of the run is answered early, from here on. */
async function syncedByHand() {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  const [lines, syncs] = [[], []];
  const answers = earlyAnswers(({ why } = {}) => new Promise((resolve) => syncs.push({ why, saved: () => resolve({ ok: true, value: undefined }), failed: () => resolve({ ok: false, error: { code: "unavailable", message: "put \"secret-name.txt\" failed" } }) })), {});
  const client = answers.client(computer.client, (under) => syncingClient(under, answers.sync));
  const workspace = attachedWorkspace(base, { ...computer, client }, { synced: async () => true, copied: { runId: "run-1", log: (line) => void lines.push(line), behind: answers.behind } });
  return { root, computer, lines, syncs, workspace, early: () => answers.behind(async () => {}) };
}
/** Whether `promise` is over within 300 ms. */
const over = (promise) => Promise.race([promise.then(() => true, () => true), pause(300).then(() => false)]);
const KEPT = ".agentrun/output/bash-1.log";
const killed = (computer) => computer.calls.some(([method, params]) => method === "process.signal" && params.signal === "KILL");

test("attached, a copied folder: an append to a kept output waits for the sync until a command was answered early, then only for the computer to have it", { timeout: 60_000 }, async () => {
  const { root, workspace, syncs, early, lines } = await syncedByHand();
  const first = workspace.append(KEPT, "one ");
  assert.equal(await over(first), false, "no early answer: it waits");
  syncs.shift().saved();
  await first;
  early();
  await workspace.append(KEPT, "two ");
  await workspace.append(KEPT, "three");
  assert.equal(syncs.length, 1, "their sync is open");
  assert.equal(readFileSync(join(root, KEPT), "utf8"), "one two three", "each byte once");
  const other = workspace.append("notes.txt", "x");
  assert.equal(await over(other), false, "any other append waits");
  syncs[0].saved();
  await pause(50);
  syncs[1].saved();
  await other;
  assert.deepEqual(lines, []);
});

test("attached, a copied folder: an append to a kept output that waits as a command is answered early waits no longer", { timeout: 60_000 }, async () => {
  const { workspace, early } = await syncedByHand();
  const append = workspace.append(KEPT, "one");
  assert.equal(await over(append), false);
  early();
  assert.equal(await over(append), true);
  await append;
});

test("attached, a copied folder: after an early answer a search of a kept output, or of its folder, waits for its sync; another search does not", { timeout: 60_000 }, async () => {
  const { workspace, syncs, early } = await syncedByHand();
  early();
  await workspace.append(KEPT, "needle\n");
  const [file, folder] = [workspace.grep("needle", { path: KEPT }), workspace.grep("needle", { path: ".agentrun/output" })];
  assert.equal(await over(file), false);
  assert.equal(await over(folder), false);
  await workspace.grep("needle", { path: "." });
  syncs[0].saved();
  for (const found of await Promise.all([file, folder])) assert.equal(found.matches.length, 1);
});

test("attached, a copied folder: after an early answer, a kept output the computer cannot write fails its append; one whose sync fails is one log line", { timeout: 60_000 }, async (t) => {
  const { computer, workspace, syncs, early, lines } = await syncedByHand();
  const rejected = unhandled(t);
  early();
  await workspace.append(KEPT, "one");
  syncs[0].failed();
  await pause(50);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], / event=command_output_sync_failed run=run-1 code=unavailable level=warn$/);
  assert.doesNotMatch(lines[0], /secret-name|bash-1|output\//, "no path and no output");
  computer.overrides["files.write"] = { result: { ok: false, error: { code: "unavailable", message: "no space" } } };
  await assert.rejects(workspace.append(KEPT, "two"), /no space/);
  assert.equal(syncs.length, 2, "and waits for no sync");
  assert.equal(lines.length, 1);
  assert.deepEqual(rejected, []);
});

test("attached, a copied folder: after an early answer a command is stopped at its limit, counted from its start, while its start still waits for the sync", { timeout: 60_000 }, async () => {
  const { computer, workspace, early } = await syncedByHand();
  early();
  const from = Date.now();
  let killedAt;
  const signal = computer.overrides["process.signal"];
  computer.overrides["process.signal"] = (params) => (killedAt ??= Date.now(), signal(params));
  const done = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.ok(killedAt - from >= 900 && killedAt - from < 2_500, `stopped ${killedAt - from} ms after its start`);
  assert.deepEqual([done.stdout.toString(), done.timedOut], ["out", true]);
});

test("attached, a copied folder: a start that waits already as a command is answered early: the time it waited counts to its limit", { timeout: 60_000 }, async () => {
  const { computer, workspace, early } = await syncedByHand();
  const from = Date.now();
  let killedAt;
  const signal = computer.overrides["process.signal"];
  computer.overrides["process.signal"] = (params) => (killedAt ??= Date.now(), signal(params));
  setTimeout(early, 700);
  const done = await answeredSoon(workspace, ["bash", "-c", "printf out; exec sleep 14"]);
  assert.ok(killedAt - from >= 900 && killedAt - from < 1_600, `stopped ${killedAt - from} ms after its start`);
  assert.equal(done.timedOut, true);
});

test("attached, a copied folder: after an early answer a command that ended within its limit still answers after its start's sync, and fails as it does", { timeout: 60_000 }, async (t) => {
  const { computer, workspace, syncs, early } = await syncedByHand();
  computer.overrides["process.list"] = () => ({ processes: [{ id: "p1", startedAt: 1_000, endedAt: 1_100 }], truncated: false, next: 0 });
  const rejected = unhandled(t);
  early();
  const exec = workspace.exec(["bash", "-c", "exit 3"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000 });
  assert.equal(await over(exec), false);
  assert.equal(syncs[0].why, "process.start");
  syncs[0].failed();
  await assert.rejects(exec, /failed/);
  assert.deepEqual(rejected, []);
});

test("attached, a copied folder: an abort while a start waits for the sync stops the program once its id is told", { timeout: 60_000 }, async () => {
  const { computer, workspace, syncs, early } = await syncedByHand();
  const abort = new AbortController();
  const exec = workspace.exec(["sleep", "14"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, signal: abort.signal });
  let settled = false;
  const failed = assert.rejects(exec, { name: "AbortError" }).finally(() => { settled = true; });
  for (const end = Date.now() + 2_000; syncs.length === 0 && Date.now() < end;) await pause(10);
  abort.abort();
  await pause(100);
  assert.equal(killed(computer), false, "nothing is stopped by a guessed id");
  early();
  for (const end = Date.now() + 2_000; !killed(computer) && Date.now() < end;) await pause(10);
  assert.equal(killed(computer), true);
  for (const end = Date.now() + 2_000; !settled && Date.now() < end;) {
    while (syncs.length > 0) syncs.shift().saved();
    await pause(10);
  }
  await failed;
});

test("attached, a copied folder: after an early answer, a start the computer refuses fails the command, and one it never answers stops nothing", { timeout: 60_000 }, async () => {
  const { computer, workspace, syncs, early } = await syncedByHand();
  early();
  computer.overrides["process.start"] = { result: { ok: false, error: { code: "unavailable", message: "no such program" } } };
  const refusedStart = workspace.exec(["nothing"], { env: {}, timeoutMs: 1_000 });
  await pause(50);
  syncs[0].saved();
  await assert.rejects(refusedStart, /no such program/);
  computer.overrides["process.start"] = () => new Promise(() => {});
  const open = workspace.exec(["sleep", "1"], { env: {}, timeoutMs: 200 });
  assert.equal(await Promise.race([over(open), pause(1_000)]), false);
  assert.equal(killed(computer), false);
});

test("attached, a folder that is not a copy: only a command's read of its output asks to be told early, for its last page, and an append to a kept output waits", { timeout: 60_000 }, async () => {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  const options = [];
  let save;
  const client = { ...computer.client, call: async (method, params, asked) => {
    options.push([method, asked]);
    const answer = await computer.client.call(method, params);
    if (method === "files.write") await new Promise((resolve) => { save = resolve; });
    return answer;
  } };
  const workspace = attachedWorkspace(base, { ...computer, client }, { synced: async () => true });
  await workspace.exec(["true"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5_000 });
  const append = workspace.append(KEPT, "one");
  assert.equal(await over(append), false);
  save();
  await append;
  const asks = (key) => [...new Set(options.filter(([, asked]) => asked !== undefined && key in asked).map(([method]) => method))];
  assert.ok(options.length > 2);
  assert.deepEqual(asks("landed"), ["process.read"]);
  assert.ok(options.every(([, asked]) => asked === undefined || Object.keys(asked).every((key) => ["keepAnswer", "landed", "saveFailed"].includes(key))));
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

// A command whose folder is not saved after it (the computer module's syncingClient fails the call): the call still
// fails, and hands on what the command printed and how it ended.
const SAVED = async () => ({ ok: true, value: undefined });
const NOT_SAVED = async () => ({ ok: false, error: { code: "refused", message: "the disk is full" } });
/** NOT_SAVED for every call but the start, as where the folder stops being saveable while the program runs. */
const NOT_SAVED_AFTER_START = async (asked) => (asked.why === "process.start" ? SAVED() : NOT_SAVED());
const notDurable = (method) => `".": ${method} ran, but the run's folder could not be made durable: the disk is full`;
/** A computer running real programs, its folder saved by `sync`: attached as a mounted folder is, or as a copied one.
 *  `asked`: the call that asked each save. */
async function saving(sync, { copy = false } = {}) {
  const { root, base, computer } = await attached();
  realProcesses(computer, root);
  const asked = [];
  const synced = { ...computer, client: syncingClient(computer.client, (by) => (asked.push(by.why), sync(by))) };
  return { computer, asked, workspace: copy ? copiedTo(base, synced) : attachedWorkspace(base, synced, { synced: async () => true }) };
}
const sh = (workspace, script, more = {}) => workspace.exec(["bash", "-c", script], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5_000, ...more });
const rejection = (promise) => promise.then(() => assert.fail("the call succeeded"), (error) => error);
const endOf = ({ stdout, stderr, code, signal, timedOut, truncated }) => ({ stdout: Buffer.from(stdout).toString(), stderr, code, signal, timedOut, truncated });

test("attached: a command whose folder is not saved still fails, in the same words, with what it printed and its exit code", async () => {
  for (const [exit, copy] of [[0, false], [1, false], [0, true], [1, true]]) {
    const what = `exit ${exit}${copy ? ", a copied folder" : ""}`;
    const { computer, workspace, asked } = await saving(NOT_SAVED, { copy });
    const chunks = [];
    const error = await rejection(sh(workspace, `echo out; echo err >&2; exit ${exit}`, { onOutput: ({ data }) => chunks.push(Buffer.from(data).toString()) }));
    assert.deepEqual([error.name, error.code, error.message], ["WorkspaceError", "UNAVAILABLE", notDurable("process.start")], what);
    assert.deepEqual(endOf(error.ran), { stdout: "out\n", stderr: "err\n", code: exit, signal: null, timedOut: false, truncated: false }, what);
    assert.deepEqual(chunks.sort(), ["err\n", "out\n"], `${what}: the output went to onOutput, as a good call's does`);
    assert.ok(Object.keys(error).includes("ran"), "a field of its own: only those cross the run's channel");
    assert.equal(computer.methods().filter((method) => method === "process.start").length, 1, `${what}: run once`);
    assert.ok(!computer.methods().includes("process.signal"), `${what}: a program that ends by itself is sent nothing`);
    assert.deepEqual(asked, ["process.start"], `${what}: after the failed save none is made again`);
  }
});

test("attached: a command whose folder stops being saved after its start: the words of the read that saw its end, its output whole and its exit code", async () => {
  const { workspace, asked } = await saving(NOT_SAVED_AFTER_START);
  const error = await rejection(sh(workspace, "printf one; sleep 0.3; printf two; exit 3"));
  assert.deepEqual([error.code, error.message], ["UNAVAILABLE", notDurable("process.read")]);
  assert.ok(!asked.includes("process.wait"), `the exit code is asked with no save: ${asked}`);
  assert.deepEqual(endOf(error.ran), { stdout: "onetwo", stderr: "", code: 3, signal: null, timedOut: false, truncated: false });
});

test("attached: a command whose save fails waits for no other: one that never answers holds nothing back", async () => {
  let failed = false;
  const { workspace } = await saving(async (by) => {
    if (by.why === "process.start") return SAVED();
    if (failed) return new Promise(() => {});
    failed = true;
    return NOT_SAVED();
  });
  const error = await rejection(sh(workspace, "printf out; exit 3"));
  assert.equal(error.message, notDurable("process.read"));
  assert.deepEqual([Buffer.from(error.ran.stdout).toString(), error.ran.code], ["out", 3]);
});

test("attached: a command whose folder is not saved and that passes its limit: stopped, and said with what it printed", async () => {
  const { workspace } = await saving(NOT_SAVED);
  const error = await rejection(sh(workspace, "printf out; exec sleep 14", { timeoutMs: 500 }));
  assert.equal(error.message, notDurable("process.start"));
  assert.deepEqual(endOf(error.ran), { stdout: "out", stderr: "", code: null, signal: "SIGKILL", timedOut: true, truncated: false });
});

test("attached: only the save of the exit's own step fails: the exit code from that step's answer", async () => {
  const { workspace } = await saving(async (asked) => (asked.why === "process.wait" ? NOT_SAVED() : SAVED()));
  const error = await rejection(sh(workspace, "printf out; exit 3"));
  assert.equal(error.message, notDurable("process.wait"));
  assert.deepEqual([Buffer.from(error.ran.stdout).toString(), error.ran.code], ["out", 3]);
});

test("attached: a command whose folder is not saved and that was never seen to end: the save's words alone", async () => {
  const { computer, workspace } = await saving(NOT_SAVED);
  computer.overrides["process.read"] = () => { throw Object.assign(new Error("the connection ended"), { code: "gone" }); };
  const error = await rejection(sh(workspace, "printf out; exec sleep 14"));
  assert.deepEqual([error.message, error.ran], [notDurable("process.start"), undefined]);
});

test("bash: a save that fails as not_found runs the command once, never again with sh", async () => {
  const { computer, workspace } = await saving(async () => ({ ok: false, error: { code: "not_found", message: "no sync server" } }));
  const said = await bashSays(workspace, "echo once");
  assert.equal(said.output, "once\n");
  assert.equal(computer.methods().filter((method) => method === "process.start").length, 1);
});

/** One bash call of pi's tool on `workspace`, as the model reads it. */
async function bashSays(workspace, command, timeout) {
  const env = piEnv(workspace, { cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 10 });
  const answer = await piExecutor(bashTool(), env, BACKGROUND_CONTEXT)({ command, ...(timeout ? { timeout } : {}) }, {});
  return { isError: answer.isError === true, text: answerText(answer), output: answer.text, error: answer.error };
}

test("bash: a command whose folder is not saved reads its output, its exit code and the save's words; a long output is shortened and the words stay whole", async () => {
  const words = notDurable("process.start").slice('".": '.length);
  for (const code of [0, 1]) {
    const { workspace } = await saving(NOT_SAVED);
    const said = await bashSays(workspace, `echo printed; exit ${code}`);
    assert.equal(said.isError, true);
    assert.equal(said.output, "printed\n");
    assert.ok(said.error.includes(words) && said.error.endsWith(`\nCommand exited with code ${code}.`), said.error);
  }
  const long = "seq 1 100000";
  const good = await bashSays((await saving(SAVED)).workspace, long);
  const failed = await bashSays((await saving(NOT_SAVED)).workspace, long);
  assert.equal(failed.output, good.output, "shortened as a good call's output is");
  assert.ok(failed.output.startsWith("[earlier output omitted]") && failed.output.includes("\n100000\n"), failed.output.slice(0, 100));
  assert.ok(failed.error.includes(words), failed.error);
  assert.match(failed.text, /Full output: \/workspace\/\.agentrun\/output\/[0-9a-f]{16}\.log/);
  // As the bridged harnesses bound a whole answer for a small model: bash keeps its end.
  const bounded = boundTo(failed.text, 2_000, { error: true, end: true });
  assert.ok(bounded.truncated && bounded.text.includes(words) && bounded.text.includes("Command exited with code 0."), bounded.text);
});

test("bash: a secret a command printed is cut from a failed save's answer as from a good call's", async () => {
  const secret = "held-value-0123456789abcdef";
  for (const sync of [SAVED, NOT_SAVED]) {
    const said = await bashSays((await saving(sync)).workspace, `echo token ${secret}`);
    const shown = redactedAnswer(said.text, [secret]);
    assert.ok(shown.includes("token [redacted]") && !shown.includes(secret), shown);
    assert.ok(!said.error?.includes(secret), "the output is in no other part of the answer than a good call's");
  }
});

test("bash: a command past its limit whose folder is not saved: the save's words, then that it passed its limit", async () => {
  const said = await bashSays((await saving(NOT_SAVED)).workspace, "printf out; exec sleep 14", 1);
  assert.equal(said.output, "out");
  assert.ok(said.error.includes("could not be made durable: the disk is full\nThe command ran past its limit of 1 seconds."), said.error);
});

test("attached: a command whose save is good answers as it ended; one whose save left a file unsaved keeps its answer and a note", async () => {
  const good = await sh((await saving(SAVED)).workspace, "echo out; exit 1");
  assert.deepEqual([endOf(good), "note" in good], [{ stdout: "out\n", stderr: "", code: 1, signal: null, timedOut: false, truncated: false }, false]);
  const unsaved = async () => ({ ok: false, error: { code: "refused", message: "big.bin was not saved", unsaved: { paths: ["big.bin"] } } });
  const noted = await sh((await saving(unsaved)).workspace, "echo out");
  assert.deepEqual([Buffer.from(noted.stdout).toString(), noted.code, noted.note], ["out\n", 0, "big.bin was not saved"]);
});

test("attached: a file write whose save fails answers as before, and so does a program with input, at its start", async () => {
  const { computer, workspace } = await saving(NOT_SAVED);
  const wrote = await rejection(workspace.write("a.md", "x"));
  assert.match(wrote.message, /files\.(write|move) ran, but the run's folder could not be made durable: the disk is full/);
  assert.equal(wrote.ran, undefined);
  computer.clear();
  // A program that ends by itself: nothing here reads its input or ends it.
  const fed = await rejection(sh(workspace, "exit 0", { stdin: Buffer.from("in") }));
  assert.deepEqual([fed.message, fed.ran], [notDurable("process.start"), undefined]);
  assert.deepEqual(computer.methods(), ["process.start"], "nothing more is asked of it");
});

test("attached: a caller that stopped waiting for a command whose save then fails hears what it did before: the save's words", async () => {
  const stop = new AbortController();
  const { workspace } = await saving(NOT_SAVED_AFTER_START);
  const error = await rejection(sh(workspace, "printf out; exec sleep 14", { signal: stop.signal, onOutput: () => stop.abort() }));
  assert.deepEqual([error.code, error.message], ["UNAVAILABLE", notDurable("process.read")]);
});

test("attached: the output a failed save's error carries is in no print of it, nor of the ExecutionError around it, also after the run's channel", async (t) => {
  // Made up for this test. Its forms as a print would show it: as text, and as a Buffer's or a byte array's bytes.
  const MADE_UP = "made-up-secret-7f3a9c";
  const bytes = [...Buffer.from(MADE_UP)];
  const forms = [MADE_UP, bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(""), bytes.join(",")];
  const unshown = (error, options, what) => {
    const printed = inspect(error, { depth: 10, ...options });
    assert.ok(!forms.some((form) => printed.replace(/\s/g, "").includes(form)), `${what} shows the output:\n${printed}`);
    assert.match(printed, /could not be made durable[^]*code: 'UNAVAILABLE'/, `${what} still says what failed`);
  };
  const command = `printf ${MADE_UP}; printf ${MADE_UP} >&2; exit 3`;
  const { workspace } = await saving(NOT_SAVED);
  const around = async (over) => {
    const env = piEnv(over, { cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 10 });
    const result = await env.exec(command, {}, BACKGROUND_CONTEXT);
    assert.deepEqual([result.ok, result.error.name, result.error.cause instanceof WorkspaceError], [false, "ExecutionError", true]);
    return result.error;
  };

  const raised = await rejection(sh(workspace, command));
  assert.equal(raised.ran.stderr, MADE_UP);
  const wrapped = await around(workspace);
  // Without the error's own print too, as Node's report of a crash prints it.
  for (const customInspect of [true, false]) {
    unshown(raised, { customInspect }, "the error");
    unshown(wrapped, { customInspect }, "the ExecutionError around it");
  }

  registerRunErrors();
  const [one, other] = duplexPair();
  const runner = new Channel(one);
  const child = new Channel(other);
  t.after(() => (runner.close(), child.close()));
  runner.expose("files", (method, args) => workspace[method](...args));
  const files = child.remote("files");
  const crossed = await rejection(sh(files, command));
  assert.ok(crossed instanceof WorkspaceError, String(crossed));
  assert.deepEqual([crossed.ran.stderr, crossed.ran.code, Buffer.from(crossed.ran.stdout).toString()], [MADE_UP, 3, MADE_UP]);
  const rewrapped = await around({ ...workspace, exec: (argv, options) => files.exec(argv, options) });
  for (const customInspect of [true, false]) {
    unshown(crossed, { customInspect }, "the error across the channel");
    unshown(rewrapped, { customInspect }, "the ExecutionError around it, across the channel");
  }
});
