// ArchilWorkspace (serve/src/workspace/archil.ts): the conformance suite over a fake Archil disk (fixtures/archil-fake.mjs),
// and what only Archil has: every key under the run's folder, nothing mounted and no archil program run on this
// machine, exec mounting only the run's folder with its 295 s cap and its image, appends cut at 1 MiB, ranged reads as a
// Range header, writes that return only once acknowledged, links as Archil's file API showed them live, and the real
// SDK seam (archil-disk.ts) talking to a loopback server, never to Archil.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import dns from "node:dns";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, setGlobalProxyFromEnv } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { archilDisk, archilWorkspace, layOwnSkills, localWorkspace, READ_MAX, runFolder, runKey } from "../dist/workspace/index.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { APPEND_MAX } from "../dist/workspace/archil.js";
import { ArchilApiError } from "disk";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { PATH, suite } from "./workspace-conformance.mjs";

const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";
/** The run's exec spill folder: beside its work folder, never inside it. */
const OUT = "agents/acme-0123456789abcdef/runs/r1/exec-out";
const under = (key, folder) => key === folder || key.startsWith(`${folder}/`);
const ENV = { PATH };
const MiB = 1024 * 1024;
const text = (bytes) => Buffer.from(bytes).toString("utf8");

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-archil-")));
  dirs.push(dir);
  for (const sub of ["root", "outside"]) mkdirSync(join(dir, sub));
  return { root: join(dir, "root"), outside: join(dir, "outside") };
}

// Every child process this file starts, by any child_process call: the fake's /bin/sh for exec, and nothing else.
const spawned = [];
before(() => {
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const original = childProcess[name];
    childProcess[name] = function spy(file, ...rest) {
      spawned.push([name, file, Array.isArray(rest[0]) ? rest[0] : []]);
      return original.call(this, file, ...rest);
    };
  }
  syncBuiltinESMExports();
});

suite("ArchilWorkspace over a fake disk", async () => {
  const { root, outside } = scratch();
  return { workspace: archilWorkspace(new FakeArchilDisk(), ROOT), root, outside };
}, {
  skip: {
    symlinks: "the suite plants links with this machine's filesystem, which is not the disk; links an exec makes are tested below as Archil's file API showed them live: never followed (get 501, 404 through a linked folder, a put through one 409), exec's cwd through one ESCAPE",
    linksListed: "Archil's file API cannot tell a link from a file: it lists a link an exec made as a file, and reading it fails UNAVAILABLE (tested below)",
    abortKills: "Archil's serverless exec cannot be stopped once sent: an abort answers at once, and the command runs on to its own deadline (tested below)",
    noStreaming: "Archil's serverless exec answers once, when the command has ended: onOutput gets each stream once, whole (tested below)",
  },
});

async function refused(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.name, "WorkspaceError", String(error?.stack ?? error));
    assert.equal(error.code, code, error.message);
    return true;
  });
}

const fresh = (options) => {
  const disk = new FakeArchilDisk();
  return { disk, workspace: archilWorkspace(disk, ROOT, options) };
};

test("archil: every key, prefix, directory and checkout the disk API is given is the run's folder or under it", async () => {
  const { disk, workspace } = fresh();
  disk.files.set("agents/other/runs/r9/work/secret", Buffer.from("another run's file"));
  disk.dirs.add("agents/other/runs/r9/work");
  await workspace.write("a/b.txt", "needle\n");
  await workspace.append("log", "x".repeat(MiB + 10));
  await workspace.read("a/b.txt", { offset: 1, length: 2 });
  await workspace.list("");
  await workspace.list("a");
  await workspace.mkdir("m/n");
  await workspace.grep("needle", { path: "a" });
  await workspace.grep("needle", { path: "a/b.txt" });
  await workspace.exec(["cat"], { env: ENV, stdin: Buffer.from("in"), timeoutMs: 10_000, cwd: "a" });
  await refused(workspace.read("missing"), "NOT_FOUND");
  await refused(workspace.write("a/b.txt/under", "x"), "EXISTS");
  await workspace.remove("a", { recursive: true });
  await workspace.remove("m", { recursive: true });
  const named = disk.calls.flatMap((call) => [call.key, call.prefix, call.directory, ...Object.values(call.mounts ?? {}), ...(call.checkoutPaths ?? [])]).filter((k) => k !== undefined);
  assert.ok(named.length > 20, `the calls were recorded (${named.length})`);
  for (const key of named) assert.ok(under(key, ROOT) || under(key, OUT), `${JSON.stringify(key)} is under the run's folder, or its exec spill folder beside it`);
  assert.equal(text(disk.files.get("agents/other/runs/r9/work/secret")), "another run's file", "another run's file is untouched");
});

test("archil: nothing is mounted and no archil program runs on this machine; exec is a call to the disk's API", async () => {
  const before = spawned.length;
  const { disk, workspace } = fresh();
  await workspace.write("f", "x");
  await workspace.exec(["bash", "-c", "cat f"], { env: ENV, timeoutMs: 10_000 });
  await workspace.grep("x");
  await workspace.remove("f");
  const mine = spawned.slice(before);
  assert.deepEqual(mine.map(([name, file]) => [name, file]), [["spawn", "/bin/sh"]], "the one child is the fake's container shell");
  assert.deepEqual(disk.spawned.length, 1);
  const line = mine[0][2][1];
  assert.doesNotMatch(line, /(^|[\s;&|(])(sudo\s+)?(mount|umount|fusermount3?|archil)(\s|$)/m, "the exec line runs no mount and no archil program");
  for (const file of ["archil.js", "archil-disk.js", "archil-exec.js"]) {
    const source = readFileSync(new URL(`../dist/workspace/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /child_process/, `${file} never starts a process`);
  }
});

test("archil: exec mounts ONLY the run's folder and its exec spill folder (subdirectories, held with the queue's wait): another run's file is invisible to it", async () => {
  const { disk, workspace } = fresh();
  disk.files.set("agents/other/runs/r9/work/secret", Buffer.from("another run's secret\n"));
  disk.dirs.add("agents/other/runs/r9/work");
  disk.files.set("agents/acme-0123456789abcdef/runs/r2/exec-out/x.out", Buffer.from("another run's spill\n"));
  disk.dirs.add("agents/acme-0123456789abcdef/runs/r2/exec-out");
  await workspace.write("mine.txt", "mine\n");
  const look = await workspace.exec(["bash", "-c", "pwd; find . -type f | sort; cat ../../../../agents/other/runs/r9/work/secret 2>/dev/null || echo unreachable"], { env: ENV, timeoutMs: 10_000 });
  const lines = text(look.stdout).trim().split("\n");
  assert.deepEqual(lines.slice(1), ["./mine.txt", "unreachable"], "the exec sees the run's folder and nothing above it");
  const execs = disk.calls.filter((call) => call.op === "exec");
  assert.deepEqual(execs.map(({ mounts, checkoutPaths, queueMs }) => ({ mounts, checkoutPaths, queueMs })), [
    { mounts: { work: ROOT, out: OUT }, checkoutPaths: undefined, queueMs: 60_000 },
  ]);
  assert.deepEqual(disk.materialized, [{ work: ["mine.txt"], out: [] }], "the container got the run's folder and an empty spill folder, nothing else");
  assert.equal(text(disk.files.get("agents/other/runs/r9/work/secret")), "another run's secret\n");
});

test("archil: exec output is spilled to the run's exec-out folder and read back through the file API: 10 MiB round-trips whole past a small answer limit, and the spill is gone after", async () => {
  const { disk, workspace } = fresh();
  disk.answerLimit = 4096;
  const big = await workspace.exec(["bash", "-c", "head -c 10485760 /dev/zero | tr '\\0' o; head -c 3000000 /dev/zero | tr '\\0' e >&2"], { env: ENV, timeoutMs: 30_000 });
  assert.deepEqual([big.stdout.length, Buffer.from(big.stdout).every((b) => b === 0x6f), big.stderr.length, big.truncated, big.code], [10 * MiB, true, 3_000_000, false, 0]);
  const cut = await workspace.exec(["bash", "-c", "head -c 5000 /dev/zero"], { env: ENV, maxOutput: 100, timeoutMs: 30_000 });
  assert.deepEqual([cut.stdout.length, cut.truncated], [100, true]);
  assert.deepEqual([...disk.files.keys()].filter((key) => under(key, OUT)), [], "no spill file is left");
});

test("archil: the spill and staged stdin live outside the run's folder: list and grep never meet them, and they are deleted on every path", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("note.txt", "needle\n");
  // While the exec runs, its spill files and stdin exist in exec-out; the port's own calls never see them.
  const seenDuring = [];
  const exec = disk.exec.bind(disk);
  disk.exec = async (request) => {
    const answer = await exec(request);
    seenDuring.push([...disk.files.keys()].filter((key) => under(key, OUT)).length);
    seenDuring.push((await workspace.list("")).map((e) => e.name), (await workspace.grep("needle")).matches.map((m) => m.path));
    return answer;
  };
  await workspace.exec(["bash", "-c", "cat; echo needle >&2"], { env: ENV, stdin: Buffer.from("needle in\n"), timeoutMs: 10_000 });
  assert.ok(seenDuring[0] >= 2, `the spill was in exec-out while the call answered (${seenDuring[0]} files)`);
  assert.deepEqual(seenDuring.slice(1), [["note.txt"], ["note.txt"]], "list and grep meet only the run's own files");
  assert.ok(disk.calls.some((call) => call.op === "putObject" && under(call.key, OUT) && call.key.endsWith(".in")), "stdin is staged in exec-out");
  disk.exec = exec;
  const left = () => [...disk.files.keys()].filter((key) => under(key, OUT));
  assert.deepEqual(left(), [], "done: nothing left");
  await workspace.exec(["sleep", "5"], { env: ENV, timeoutMs: 200 });
  assert.deepEqual(left(), [], "timed out: nothing left");
  await workspace.exec(["bash", "-c", "echo x"], { env: ENV, timeoutMs: 10_000, onOutput: () => { throw new Error("the caller's bug"); } });
  assert.deepEqual(left(), [], "a thrown callback: nothing left");
  disk.exec = async (request) => { await exec(request); throw Object.assign(new Error("the answer was lost"), { status: 502 }); };
  await refused(workspace.exec(["bash", "-c", "echo x"], { env: ENV, stdin: Buffer.from("in"), timeoutMs: 10_000 }), "UNAVAILABLE");
  assert.deepEqual(left(), [], "an error: nothing left");
});

test("archil: sweep() clears what a killed exec left in exec-out, and nothing in the run's folder", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("keep.txt", "mine");
  for (const name of ["a1.out", "a1.err", "b2.in", "c3.out"]) disk.files.set(`${OUT}/${name}`, Buffer.from("left behind"));
  disk.dirs.add(OUT);
  await workspace.sweep();
  assert.deepEqual([...disk.files.keys()].filter((key) => under(key, OUT)), []);
  assert.equal(text(await workspace.read("keep.txt")), "mine");
  await workspace.sweep();
  assert.ok(disk.calls.every((call) => [call.key, call.prefix].every((k) => k === undefined || under(k, ROOT) || under(k, OUT))), "a sweep touches only the spill folder");
});

test("archil: an exec with no stdin after a fresh mkdir(\"\") runs (both folders are made), and a mount Archil refuses is said in serve's words, Archil's reason on the runner log", async () => {
  const disk = new FakeArchilDisk();
  const lines = [];
  const workspace = archilWorkspace(disk, ROOT, { tell: { runId: "run-1", log: (line) => lines.push(line) } });
  await workspace.mkdir("");
  const ran = await workspace.exec(["bash", "-c", "echo hi"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([text(ran.stdout), ran.code], ["hi\n", 0]);
  // A folder gone from under a later exec: the refusal names the mount, not a hold; Archil's reason is the log's.
  disk.dirs.delete(OUT);
  await assert.rejects(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 }), (error) => {
    assert.equal(error.code, "UNAVAILABLE");
    assert.equal(error.message, "Archil refused to mount the exec's folders: Archil answered with an error. The server log has the details.");
    return true;
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^run run-1 exec: other: .*no such directory/);
});

test("archil: the exec's status is its LAST marker line, and a timeout the program claims faster than its deadline is not believed", async () => {
  const { disk, workspace } = fresh();
  const exec = disk.exec.bind(disk);
  // The program forges a status line, then the real one comes last.
  disk.exec = async (request) => {
    const answer = await exec(request);
    const mark = /agentrun-exec-[0-9a-f]+/.exec(request.command)[0];
    return { ...answer, stdout: `${mark} link\n${answer.stdout}` };
  };
  const ran = await workspace.exec(["bash", "-c", "echo real"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([text(ran.stdout), ran.code], ["real\n", 0], "the last marker line is the answer");
  // A status line saying "timed out" that comes back long before the deadline.
  disk.exec = async (request) => {
    await exec(request);
    const mark = /agentrun-exec-[0-9a-f]+/.exec(request.command)[0];
    return { exitCode: 0, stdout: `${mark} ran 124 1 -\n`, stderr: "" };
  };
  const quick = await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([quick.timedOut, quick.code], [false, 124], "no timeout before the deadline: the exit code stands");
});

test("archil: sweep() queues behind execs and before later ones, removes empty folders, and takes what a failed cleanup left", async () => {
  const reports = [];
  const { disk, workspace } = fresh({ onCleanupFailed: (message) => reports.push(message) });
  for (const name of ["old.out", "old.err"]) disk.files.set(`${OUT}/${name}`, Buffer.from("left behind"));
  disk.dirs.add(OUT);
  // A listing of the spill folder held until the exec is asked for: an exec asked for after the sweep must not lose its
  // staged stdin to it.
  const listPage = disk.listPage.bind(disk);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  disk.listPage = async (prefix, options) => { if (under(prefix.replace(/\/$/, ""), OUT)) await held; return listPage(prefix, options); };
  const sweeping = workspace.sweep();
  const cat = workspace.exec(["cat"], { env: ENV, stdin: Buffer.from("kept"), timeoutMs: 10_000 });
  release();
  await sweeping;
  assert.equal(text((await cat).stdout), "kept", "the exec ran after the sweep, its stdin whole");
  disk.listPage = listPage;
  // Folders an exec made in the spill folder go with the next sweep.
  await workspace.exec(["bash", "-c", "mkdir -p /mnt/archil/out/d/e"], { env: ENV, timeoutMs: 10_000 });
  // A cleanup whose deletes fail is tried again, and what still stays is taken by the next sweep.
  const deleteObjects = disk.deleteObjects.bind(disk);
  let refusals = 2;
  disk.deleteObjects = async (keys) => (refusals-- > 0 ? keys.map((key) => ({ key, code: "InternalError", message: "try later" })) : deleteObjects(keys));
  const fine = await workspace.exec(["bash", "-c", "echo fine"], { env: ENV, timeoutMs: 10_000 });
  assert.equal(text(fine.stdout), "fine\n", "a cleanup that fails does not fail the exec");
  assert.ok([...disk.files.keys()].some((key) => under(key, OUT)), "its files are still there");
  assert.equal(reports.length, 1, "the failed cleanup is reported, once");
  assert.match(reports[0], /spill files stayed after its cleanup .*exec-out\/[^ ]+\.(out|err) \(InternalError try later\)/);
  disk.deleteObjects = async () => { throw Object.assign(new Error("connection reset"), { status: 503 }); };
  await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 });
  assert.match(reports[1] ?? "", /stayed after its cleanup.*connection reset/, "a delete call that throws is reported too");
  disk.deleteObjects = deleteObjects;
  await workspace.sweep();
  assert.deepEqual([...disk.files.keys(), ...disk.dirs].filter((key) => under(key, OUT) && key !== OUT), [], "the sweep took the files and the folders");
});

const IMAGE_ID = "57e8c1a9800e66198bfaff607e2fc8edd9625a610e07ad35e499af40493b7df0";
const DIGEST = `sha256:${"9e".repeat(32)}`;

test("archil: the exec image is the workspace's, pinned by digest, copied when it is made, and goes with every exec", async () => {
  const disk = new FakeArchilDisk();
  const image = { imageId: IMAGE_ID, digest: DIGEST };
  const workspace = archilWorkspace(disk, ROOT, { image });
  image.imageId = "changed-after";
  image.disks = { work: { disk: "the whole disk" } };
  await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 });
  await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, cwd: "" });
  assert.deepEqual(disk.calls.filter((call) => call.op === "exec").map((call) => call.image), [{ imageId: IMAGE_ID, digest: DIGEST }, { imageId: IMAGE_ID, digest: DIGEST }], "the image as it was given, a copy");
  const plain = new FakeArchilDisk();
  await archilWorkspace(plain, ROOT).exec(["true"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual(plain.calls.filter((call) => call.op === "exec").map((call) => call.image), [undefined], "no image: the SDK's default");
  archilWorkspace(plain, ROOT, { image: { baseImage: `docker.io/library/debian@${DIGEST}` } });
  for (const bad of [{ baseImage: "" }, { baseImage: "debian:trixie" }, { baseImage: "debian@sha256:short" }, { imageId: IMAGE_ID }, { imageId: IMAGE_ID, digest: "latest" }, { imageId: "short", digest: DIGEST }, { baseImage: `x@${DIGEST}`, imageId: IMAGE_ID }]) {
    assert.throws(() => archilWorkspace(plain, ROOT, { image: bad }), /pinned by digest/, JSON.stringify(bad));
  }
});

const DENY = { egress: { default: "deny" } };
const execNetworks = (disk) => disk.calls.filter((call) => call.op === "exec").map((call) => call.network);
const PLAN_REFUSAL = { status: 403, code: "network_plan_required", message: "network policies need the Developer plan" };

test("archil: an exec asked for no network is sent with its egress denied; one not asked is sent with none", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT);
  const denied = await workspace.exec(["sh", "-c", "echo ran"], { env: ENV, timeoutMs: 10_000, network: "deny" });
  assert.equal(text(denied.stdout), "ran\n");
  assert.equal(denied.stderr, "", "no warning when the policy was taken");
  await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual(execNetworks(disk), [DENY, undefined]);
});

test("archil: a plan that takes no network policy (403 network_plan_required) runs the command with the network open and says so in one line, Archil's status and code in serve's words, its own words on the runner log", async () => {
  const disk = new FakeArchilDisk();
  disk.refuseNetwork = PLAN_REFUSAL;
  const lines = [];
  const workspace = archilWorkspace(disk, ROOT, { tell: { runId: "run-1", log: (line) => lines.push(line) } });
  const seen = [];
  const ran = await workspace.exec(["sh", "-c", "echo ran; echo own >&2"], { env: ENV, timeoutMs: 10_000, network: "deny", onOutput: ({ stream, data }) => seen.push([stream, text(data)]) });
  assert.equal(text(ran.stdout), "ran\n", "the command ran, once");
  const [warning, ...rest] = ran.stderr.split("\n");
  assert.equal(warning, "agentrun: this command ran with the network open. Archil refused the exec's network policy (403 network_plan_required): the Archil account's plan takes none.");
  assert.equal(lines.length, 1, "Archil's own words on one runner log line");
  assert.match(lines[0], /^run run-1 exec: quota: .*network policies need the Developer plan$/);
  assert.deepEqual(rest, ["own", ""], "the program's own stderr after the one line");
  assert.deepEqual(seen.find(([stream]) => stream === "stderr")?.[1], ran.stderr, "the stream a caller reads carries the line too");
  assert.deepEqual(execNetworks(disk), [DENY, undefined], "refused with the policy (nothing ran), then run without it");
  // The refusal is remembered: a later exec is not sent with the policy again, and says the same.
  const again = await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, network: "deny" });
  assert.match(again.stderr, /^agentrun: this command ran with the network open\. .*network_plan_required/);
  assert.deepEqual(execNetworks(disk), [DENY, undefined, undefined]);
  // An exec that asked for no policy says nothing of it.
  assert.equal((await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 })).stderr, "");
});

test("archil: an exec cancelled while Archil refuses its network policy is not started with the network open", async () => {
  const disk = new FakeArchilDisk();
  let answer;
  disk.refuseNetwork = { ...PLAN_REFUSAL, answered: new Promise((resolve) => { answer = resolve; }) };
  const workspace = archilWorkspace(disk, ROOT);
  const controller = new AbortController();
  const cancelled = workspace.exec(["sh", "-c", "echo ran"], { env: ENV, timeoutMs: 10_000, network: "deny", signal: controller.signal });
  while (disk.calls.filter((call) => call.op === "exec").length === 0) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, (error) => error.name === "AbortError");
  answer();
  // The queue's next exec runs after the cancelled one has settled: by then a fallback would have been sent.
  const next = await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, network: "deny" });
  assert.match(next.stderr, /^agentrun: this command ran with the network open\./, "the refusal is still remembered");
  assert.deepEqual(execNetworks(disk), [DENY, undefined], "the cancelled command was never sent again; only the next one ran");
  assert.deepEqual(disk.calls.filter((call) => call.op === "exec").map((call) => call.command.includes("'echo ran'")), [true, false]);
});

test("archil: a 403 that names no network (a refused key, the exec allowance spent) still fails the exec, in words, and runs nothing", async () => {
  const disk = new FakeArchilDisk();
  disk.refuseNetwork = { status: 403, code: "Forbidden", message: "exec allowance spent" };
  const workspace = archilWorkspace(disk, ROOT);
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, network: "deny" }), "UNAVAILABLE");
  assert.deepEqual(execNetworks(disk), [DENY], "no second call with the network open");
});

test("archil: only a confirmed provider-disabled exec reply is an unsupported prerequisite; lost replies remain uncertain", async () => {
  for (const [error, unsupported] of [
    [new ArchilApiError("Exec is not enabled", 200), true],
    [new ArchilApiError("Exec is not enabled", 403), true],
    [new Error("Exec is not enabled"), false],
    [new ArchilApiError("exec failed after acceptance", 500), false],
    [new TypeError("fetch failed"), false],
  ]) {
    const { disk, workspace } = fresh(); let sent = 0;
    disk.exec = async () => { sent++; throw error; };
    await assert.rejects(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 }), actual => {
      assert.equal(actual.name, unsupported ? "ArchilExecUnsupported" : "WorkspaceError");
      assert.equal(actual.code, unsupported ? "REFUSED" : "UNAVAILABLE");
      return true;
    });
    assert.equal(sent, 1, "a metadata operation must never be retried at the provider boundary");
  }
});

test("archil: a run's shell under a bash policy runs each command with no network; with no policy, or the server's own execs, with Archil's default", async () => {
  const shellNetworks = async (bashPolicy) => {
    const disk = new FakeArchilDisk();
    const workspace = archilWorkspace(disk, ROOT);
    const run = await runHands(workspace, undefined, { mode: 2, context: BACKGROUND_CONTEXT, ...(bashPolicy === undefined ? {} : { bashPolicy }) });
    await run.hands.exec("true", { timeoutS: 10 });
    await run.executors.bash({ command: "true" }, {});
    // The server's own exec on the folder (a checkout's fetch): the run's Workspace itself, not the shell's.
    await workspace.exec(["true"], { env: ENV, timeoutMs: 10_000 });
    return execNetworks(disk);
  };
  assert.deepEqual(await shellNetworks("read-only"), [DENY, DENY, undefined], "the shell's two paths (the kernel's hands, pi's bash) deny egress; the server's own exec does not");
  assert.deepEqual(await shellNetworks(undefined), [undefined, undefined, undefined], "no policy: no network field at all");
});

test("a Workspace that cannot deny a command's network refuses the exec and runs nothing", async () => {
  const { root } = scratch();
  await assert.rejects(localWorkspace(root).exec(["true"], { env: ENV, timeoutMs: 10_000, network: "deny" }), (error) => error.code === "REFUSED" && /cannot deny its network/.test(error.message));
});

test("archil: a timeout over 295 s is refused (Archil cuts a call at 300 s), and no call is made", async () => {
  const { disk, workspace } = fresh();
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 295_001 }), "REFUSED");
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 300_000 }), "REFUSED");
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 3_600_000 }), "REFUSED");
  assert.deepEqual(disk.calls.filter((call) => call.op === "exec"), []);
  await workspace.exec(["true"], { env: ENV, timeoutMs: 295_000 });
});

test("archil: the run's key comes from the one layout owner (paths.ts)", () => {
  assert.match(runKey("acme", "r1"), /^agents\/acme-[0-9a-f]{16}\/runs\/r1\/work$/);
  assert.equal(join("/data", "disk", runKey("Acme", "r1")), runFolder("/data", "Acme", "r1"), "the same layout as a run's local folder");
  assert.throws(() => runKey("a/b", "r1"), /agent id/);
  assert.throws(() => runKey("acme", ".."), /run id/);
});

test("archil: an append that fails partway reports the bytes known to have landed, read back from the file, never a guess", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("log", "before\n");
  const appendObject = disk.appendObject.bind(disk);
  let calls = 0;
  // The second chunk is committed, and then its answer is lost.
  disk.appendObject = async (key, body) => {
    calls++;
    if (calls === 2) {
      await appendObject(key, body);
      throw Object.assign(new Error("connection reset"), { status: 503 });
    }
    return appendObject(key, body);
  };
  await assert.rejects(workspace.append("log", Buffer.alloc(3 * MiB, "x")), (error) => {
    assert.equal(error.code, "UNAVAILABLE");
    assert.match(error.message, /2097152 of 3145728 bytes were appended \(read back from the file/);
    assert.ok(error.cause, "the disk's error is its cause");
    return true;
  });
  assert.equal((await workspace.read("log")).length, 7 + 2 * MiB, "the file holds what the error said");
  // When the size cannot be read back, the count is what is known, and the rest is said to be unknown.
  calls = 0;
  const listPage = disk.listPage.bind(disk);
  disk.appendObject = async (key, body) => {
    calls++;
    if (calls === 2) {
      await appendObject(key, body);
      disk.listPage = async () => { throw Object.assign(new Error("listing down"), { status: 503 }); };
      throw Object.assign(new Error("connection reset"), { status: 503 });
    }
    return appendObject(key, body);
  };
  await assert.rejects(workspace.append("log", Buffer.alloc(3 * MiB, "y")), (error) => {
    assert.match(error.message, /at least 1048576 of 3145728 bytes were appended.*may also have landed: unknown, re-read the file before retrying/);
    assert.doesNotMatch(error.message, /append only the rest/);
    return true;
  });
  disk.listPage = listPage;
});

test("archil: an append over 1 MiB waits for an exec started between its chunks, instead of failing on the exec's hold", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT, { queueMs: 100 });
  await workspace.write("log", "");
  const appendObject = disk.appendObject.bind(disk);
  let calls = 0;
  let exec;
  disk.appendObject = async (key, body) => {
    await appendObject(key, body);
    // After the first chunk lands, an exec that holds the folder for a second starts.
    if (++calls === 1) exec = workspace.exec(["sleep", "1"], { env: ENV, timeoutMs: 10_000 });
  };
  await workspace.append("log", Buffer.alloc(2 * MiB + 1, "z"));
  await exec;
  assert.equal((await workspace.read("log")).length, 2 * MiB + 1);
  assert.equal(disk.calls.filter((call) => call.op === "appendObject").length, 3, "three chunks, none refused and retried");
});

test("archil: a 3 MiB append is three appends of 1 MiB, in order", async () => {
  const { disk, workspace } = fresh();
  const data = Buffer.concat([Buffer.alloc(MiB, "a"), Buffer.alloc(MiB, "b"), Buffer.alloc(MiB, "c")]);
  await workspace.append("big.log", data);
  const appends = disk.calls.filter((call) => call.op === "appendObject");
  assert.deepEqual(appends.map((call) => [call.key, call.size, call.head[0]]), [
    [`${ROOT}/big.log`, MiB, "a"], [`${ROOT}/big.log`, MiB, "b"], [`${ROOT}/big.log`, MiB, "c"],
  ]);
  assert.ok(Buffer.from(await workspace.read("big.log")).equals(data));
  await workspace.append("big.log", Buffer.alloc(MiB + 1, "d"));
  assert.deepEqual(disk.calls.filter((call) => call.op === "appendObject").slice(3).map((call) => call.size), [MiB, 1]);
});

test("archil: a ranged read sends Range bytes=a-b; a whole read asks for one byte past the cap", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("abc", "0123456789");
  assert.equal(text(await workspace.read("abc", { offset: 3, length: 4 })), "3456");
  assert.equal(text(await workspace.read("abc")), "0123456789");
  assert.equal((await workspace.read("abc", { offset: 50 })).length, 0);
  const ranges = disk.calls.filter((call) => call.op === "getRange").map((call) => call.range);
  assert.deepEqual(ranges, ["bytes=3-6", `bytes=0-${READ_MAX}`, `bytes=50-${50 + READ_MAX}`]);
});

test("archil: a write returns only once the API acknowledged it, and a reader sees the old file until then", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("f", "old");
  let release;
  disk.hold = new Promise((resolve) => { release = resolve; });
  // Checked once the put has reached the disk (its call made), not after a clock.
  const putObject = disk.putObject.bind(disk);
  let reached;
  const atDisk = new Promise((resolve) => { reached = resolve; });
  disk.putObject = (key, body) => { const put = putObject(key, body); reached(); return put; };
  let returned = false;
  const writing = workspace.write("f", "new").then(() => { returned = true; });
  await atDisk;
  assert.equal(returned, false, "the write has not returned before the acknowledgement");
  assert.equal(text(await workspace.read("f")), "old", "nothing of the new file is seen before it");
  disk.hold = undefined;
  release();
  await writing;
  assert.equal(text(await workspace.read("f")), "new");
});

test("archil: exec calls onOutput once per stream, with everything, when the command has ended", async () => {
  const { workspace } = fresh();
  const chunks = [];
  const result = await workspace.exec(["bash", "-c", "echo out; echo more; echo err >&2"], {
    env: ENV, timeoutMs: 10_000, onOutput: (chunk) => chunks.push([chunk.stream, text(chunk.data)]),
  });
  assert.deepEqual(chunks, [["stdout", "out\nmore\n"], ["stderr", "err\n"]]);
  assert.equal(text(result.stdout), "out\nmore\n");
  const thrown = await workspace.exec(["bash", "-c", "echo fine"], { env: ENV, timeoutMs: 10_000, onOutput: () => { throw new Error("the caller's bug"); } });
  assert.deepEqual([text(thrown.stdout), thrown.code], ["fine\n", 0], "an error the callback throws is not the call's");
});

test("archil: exec maps a signal to code null and an exit of 139 to 139, keeps a deadline under a millisecond, and drains output past the cap", async () => {
  const { workspace } = fresh();
  const crashed = await workspace.exec(["bash", "-c", "kill -SEGV $$"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([crashed.code, crashed.signal, crashed.timedOut], [null, "SIGSEGV", false], "a program a signal ended has no exit code, and the signal is said");
  const exited = await workspace.exec(["bash", "-c", "exit 139"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([exited.code, exited.timedOut], [139, false], "a program that exits 139 by itself keeps it");
  // A command that would run 300 s answers timedOut: only its deadline could have ended it.
  const tiny = await workspace.exec(["sleep", "300"], { env: ENV, timeoutMs: 0.4 });
  assert.deepEqual([tiny.timedOut, tiny.code], [true, null], "a deadline under a millisecond is still a deadline");
  const noisy = await workspace.exec(["bash", "-c", "head -c 20000000 /dev/zero; head -c 20000000 /dev/zero >&2; echo done"], { env: ENV, maxOutput: 10, timeoutMs: 30_000 });
  assert.deepEqual([noisy.stdout.length, noisy.stderr.length, noisy.truncated, noisy.code], [10, 10, true, 0], "both streams are read to the end and cut, and the program is not killed for it");
});

test("archil: an abort answers at once, the sent exec runs on to its end, and the next exec waits for it; one not yet sent is never sent", async () => {
  const { disk, workspace } = fresh();
  const controller = new AbortController();
  const queued = new AbortController();
  // Both are aborted the moment the first exec is sent to the disk (not after a clock), before its answer can come.
  const send = disk.exec.bind(disk);
  let answered = false;
  disk.exec = (request) => {
    const answer = send(request).finally(() => { answered = true; });
    controller.abort();
    queued.abort();
    return answer;
  };
  const first = workspace.exec(["bash", "-c", "echo done > first"], { env: ENV, timeoutMs: 10_000, signal: controller.signal });
  const second = workspace.exec(["bash", "-c", "echo ran > second"], { env: ENV, timeoutMs: 10_000, signal: queued.signal });
  await assert.rejects(first, (error) => error?.name === "AbortError");
  assert.equal(answered, false, "the abort answered before the disk did");
  await assert.rejects(second, (error) => error?.name === "AbortError");
  const after = await workspace.exec(["cat", "first"], { env: ENV, timeoutMs: 10_000 });
  assert.equal(text(after.stdout), "done\n", "the next exec ran after the aborted one ended, which wrote its file");
  assert.equal(disk.calls.filter((call) => call.op === "exec").length, 2, "the queued exec was never sent");
});

test("archil: a glob is the port's (*, ** and ?), not ripgrep's: brackets, braces and a leading ! are themselves", async () => {
  const { disk, workspace } = fresh();
  for (const name of ["src/[ab].ts", "src/a.ts", "src/b.ts", "lit{a,b}.md", "lita.md", "!x.md", "x.md"]) await workspace.write(name, "needle\n");
  assert.deepEqual((await workspace.grep("needle", { glob: "src/[ab].ts" })).matches.map((m) => m.path), ["src/[ab].ts"]);
  assert.deepEqual((await workspace.grep("needle", { glob: "lit{a,b}.md" })).matches.map((m) => m.path), ["lit{a,b}.md"]);
  assert.deepEqual((await workspace.grep("needle", { glob: "!x.md" })).matches.map((m) => m.path), ["!x.md"]);
  assert.deepEqual(disk.calls.filter((call) => call.op === "grep").map((call) => call.globs), [["src/\\[ab\\].ts"], ["lit\\{a,b\\}.md"], ["\\!x.md"]]);
});

test("archil: a symbolic link made by exec is ESCAPE as a later exec's cwd", async () => {
  const { workspace } = fresh();
  await workspace.mkdir("sub");
  await workspace.exec(["ln", "-s", "/etc", "hop"], { env: ENV, timeoutMs: 10_000 });
  await workspace.exec(["ln", "-s", "..", "sub/up"], { env: ENV, timeoutMs: 10_000 });
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, cwd: "hop" }), "ESCAPE");
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, cwd: "sub/up" }), "ESCAPE");
  await refused(workspace.exec(["true"], { env: ENV, timeoutMs: 10_000, cwd: "sub/up/sub" }), "ESCAPE");
});

test("archil: a write made while exec holds the folder waits for it, and is not lost", async () => {
  const { disk, workspace } = fresh();
  // The write is made once the exec has been sent to the disk (its call made), not after a clock.
  const exec = disk.exec.bind(disk);
  let sent;
  const atDisk = new Promise((resolve) => { sent = resolve; });
  disk.exec = (request) => { const ran = exec(request); sent(); return ran; };
  const running = workspace.exec(["bash", "-c", "sleep 0.5; echo done > by-exec"], { env: ENV, timeoutMs: 10_000 });
  await atDisk;
  await workspace.write("during", "kept");
  await running;
  assert.equal(text(await workspace.read("during")), "kept");
  assert.equal(text(await workspace.read("by-exec")), "done\n");
  assert.equal(disk.calls.filter((call) => call.op === "putObject" && call.key === `${ROOT}/during`).length, 1, "it waited, it was not refused");
});

test("archil: grep maps to the disk's grep: sorted, its stop reasons, a file as its folder and name, a path glob filtered here", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("notes/sub/a.md", "needle a\n");
  await workspace.write("notes/b.md", "needle b\n");
  await workspace.write("top.md", "needle top\n");
  assert.deepEqual((await workspace.grep("needle", { path: "notes", glob: "notes/sub/*.md" })).matches.map((m) => m.path), ["notes/sub/a.md"]);
  assert.deepEqual((await workspace.grep("needle", { path: "notes/b.md" })).matches, [{ path: "notes/b.md", line: 1, text: "needle b" }]);
  const greps = disk.calls.filter((call) => call.op === "grep");
  assert.deepEqual(greps.at(-1).directory, `${ROOT}/notes`);
  assert.deepEqual(greps.at(-1).recursive, false);
  assert.deepEqual(greps.at(-1).globs, ["b.md"]);
  assert.ok(greps.every((call) => call.maxDurationSeconds >= 1 && call.maxDurationSeconds <= 10), "the deadline, in whole seconds, under the port's 10 s");
  const before = disk.calls.length;
  await refused(workspace.grep("needle(?=x)"), "REFUSED");
  await refused(workspace.grep("(a)\\1"), "REFUSED");
  assert.equal(disk.calls.length, before, "a pattern ripgrep cannot run is refused here, before any call");
  disk.grep = async () => ({ matches: [], stoppedReason: "incomplete" });
  await refused(workspace.grep("needle"), "UNAVAILABLE");
});

test("archil: a workspace made without a region and a disk token refuses mountSpec and attach in words; nothing is called", async () => {
  const { disk, workspace } = fresh();
  for (const call of [() => workspace.mountSpec(), () => workspace.attach({}, { readBackOf: () => ({}) })]) {
    await assert.rejects(call(), (error) => {
      assert.equal(error.code, "REFUSED");
      assert.match(error.message, /only when it is made with its disk's region and its disk token/);
      return true;
    });
  }
  assert.deepEqual(disk.calls, []);
});

test("archil: links an exec makes, as Archil's file API showed them live: listed as files, a read UNAVAILABLE (501), a write through a linked folder EXISTS (409), never followed", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("a/data.bin", "the target\n");
  await workspace.exec(["bash", "-c", "ln -s data.bin a/lf && ln -s a ld"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual((await workspace.list("a")).map((e) => [e.name, e.kind]), [["data.bin", "file"], ["lf", "file"]], "a link lists as a file");
  assert.deepEqual((await workspace.list("")).map((e) => [e.name, e.kind]), [["a", "dir"], ["ld", "file"]]);
  await assert.rejects(workspace.read("a/lf"), (error) => {
    assert.equal(error.code, "UNAVAILABLE");
    assert.match(error.message, /symbolic link/);
    return true;
  });
  await refused(workspace.read("ld/data.bin"), "NOT_FOUND");
  await refused(workspace.write("ld/new.txt", "x"), "EXISTS");
  assert.equal(disk.calls.filter((call) => call.op === "putObject" && call.key === `${ROOT}/ld/new.txt`).length, 1, "the 409 for a link in the way is not waited on as a checkout");
  await refused(workspace.list("ld"), "REFUSED");
  await workspace.mkdir("t");
  await workspace.exec(["bash", "-c", "ln -s ../a t/up"], { env: ENV, timeoutMs: 10_000 });
  await workspace.remove("t", { recursive: true });
  await workspace.remove("ld");
  assert.equal(text(await workspace.read("a/data.bin")), "the target\n", "removing a link, or a tree that holds one, never reaches through it");
  assert.deepEqual((await workspace.list("")).map((e) => e.name), ["a"]);
});

test("archil: a recursive remove takes the empty folders an exec made", async () => {
  const { workspace } = fresh();
  await workspace.write("e/file", "x");
  await workspace.exec(["bash", "-c", "mkdir -p e/x/y e/z"], { env: ENV, timeoutMs: 10_000 });
  await workspace.remove("e", { recursive: true });
  assert.deepEqual(await workspace.list(""), []);
  await workspace.exec(["bash", "-c", "mkdir -p only/empty"], { env: ENV, timeoutMs: 10_000 });
  await refused(workspace.remove("only"), "REFUSED");
  await workspace.remove("only", { recursive: true });
  assert.deepEqual(await workspace.list(""), []);
});

test("archil: exec finds its own answer in stdout whatever else Archil prints around it", async () => {
  const { disk, workspace } = fresh();
  disk.banner = "Archil exec: container ready\n";
  const result = await workspace.exec(["bash", "-c", "echo out; echo err >&2; exit 4"], { env: ENV, timeoutMs: 10_000 });
  assert.deepEqual([text(result.stdout), result.stderr, result.code], ["out\n", "err\n", 4]);
});

test("archil: grep skips a file over 8 MiB, as Local does, and stops waiting at its own deadline", async () => {
  const { disk, workspace } = fresh();
  await workspace.write("big.txt", Buffer.concat([Buffer.from("needle in a big file\n"), Buffer.alloc(8 * MiB, "x")]));
  await workspace.write("small.txt", "needle\n");
  assert.deepEqual((await workspace.grep("needle")).matches.map((m) => m.path), ["small.txt"]);
  // The size checks' listings run inside the same deadline: a listing that hangs after the disk's grep answered does
  // not hold grep past timeMs and its margin.
  await workspace.write("sub/one.txt", "needle\n");
  const listPage = disk.listPage.bind(disk);
  // That listing never answers, so grep answering at all is its own deadline's doing: truncated "time".
  disk.listPage = (prefix, options) => (prefix === `${ROOT}/sub/` ? new Promise(() => {}) : listPage(prefix, options));
  const slow = await workspace.grep("needle", { timeMs: 300 });
  assert.equal(slow.truncated, "time");
  assert.deepEqual(slow.matches.map((m) => m.path), ["small.txt"], "what was checked before the deadline");
  disk.listPage = listPage;
  // Nor does the disk's grep here: the same.
  disk.grep = () => new Promise(() => {});
  const stuck = await workspace.grep("needle", { timeMs: 300 });
  assert.deepEqual(stuck, { matches: [], truncated: "time" });
});

test("archil-disk: the S3 endpoint is https on Archil's host for the disk's region; plain http only to this machine's loopback in tests", () => {
  const key = () => "fake-test-key";
  const make = (s3BaseUrl, extra = {}) => archilDisk({ disk: "dsk-0000000000000001", region: "aws-us-east-1", key, s3BaseUrl, ...extra });
  make("https://s3.green.us-east-1.aws.prod.archil.com");
  make("https://s3.green.us-east-1.aws.prod.archil.com/");
  for (const bad of ["http://s3.green.us-east-1.aws.prod.archil.com", "https://s3.example.com", "https://s3.green.us-west-2.aws.prod.archil.com", "https://archil.com.example.org", "https://s3.green.us-east-1.aws.prod.archil.com.evil.example", "http://127.0.0.1:9"]) {
    assert.throws(() => make(bad), /S3 endpoint/, bad);
  }
  make("http://127.0.0.1:9", { baseUrl: "http://127.0.0.1:9" });
  assert.throws(() => archilDisk({ disk: "dsk-0000000000000001", region: "gcp-us-central1", key, s3BaseUrl: "https://s3.green.us-east-1.aws.prod.archil.com" }), /S3 endpoint/);
  archilDisk({ disk: "dsk-0000000000000001", region: "gcp-us-central1", key, s3BaseUrl: "https://s3.blue.us-central1.gcp.prod.archil.com" });
});

// The real SDK and real TLS/CONNECT path: a fake fetch cannot detect a vendor's private dispatcher bypassing the proxy.
test("archil-disk: SDK control, objects, images and exec use the installed proxy with TLS identity and no redirect or uncertain exec replay", async t => {
  const dir = scratch().root, key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  const controlHost = "control.fixture.us-east-1.aws.archil.com", s3Host = "s3.fixture.us-east-1.aws.archil.com";
  childProcess.execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${controlHost}`, "-addext", `subjectAltName=DNS:${controlHost},DNS:${s3Host}`], { stdio: "ignore" });
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([...roots, readFileSync(cert, "utf8")]);
  t.after(() => tls.setDefaultCACertificates(roots));
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (hostname, ...args) => {
    if (hostname.endsWith(".archil.com")) return args.at(-1)(Object.assign(new Error("direct DNS is unavailable"), { code: "EAI_AGAIN" }));
    return lookup(hostname, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const sockets = new Set(), calls = [], tunnels = [], objects = new Map();
  const id = "dsk-0000000000000001", imageId = "a".repeat(64), digest = `sha256:${"b".repeat(64)}`;
  let mode = "ok";
  const endpoint = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, host: req.headers.host, sni: req.socket.servername, auth: req.headers.authorization, proxyAuth: req.headers["proxy-authorization"], body: Buffer.concat(chunks).toString() });
      const json = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ success: true, data: value }));
      if (req.url === `/api/disks/${id}`) return json({ id, name: "fixture", status: "available", region: "aws-us-east-1" });
      if (req.url === `/api/images/${imageId}`) return json({ image_id: imageId, status: "ready", digest });
      if (req.url === "/api/exec") {
        if (mode === "lost") return req.socket.destroy();
        if (mode === "declined") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ success: false, error: "refused fixture-api-key", code: "fixture_declined" }));
        return json({ exitCode: 0, stdout: "ok", stderr: "" });
      }
      if (mode === "redirect") return res.writeHead(307, { Location: `https://${controlHost}:${endpoint.address().port}/unexpected` }).end();
      if (req.method === "PUT") { objects.set(req.url, Buffer.concat(chunks)); return res.writeHead(200).end(); }
      if (req.method === "GET" && req.url.startsWith(`/${id}?`)) return res.writeHead(200, { "Content-Type": "application/xml" }).end(`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>setup/file.txt</Key><Size>5</Size></Contents></ListBucketResult>`);
      res.writeHead(404).end();
    });
  });
  const proxy = createServer((_req, res) => res.writeHead(502).end());
  proxy.on("connect", (req, socket, head) => {
    tunnels.push({ target: req.url, auth: req.headers["proxy-authorization"] });
    const upstream = connect(endpoint.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
  });
  for (const server of [endpoint, proxy]) {
    server.on("connection", socket => { sockets.add(socket); socket.on("error", () => {}); });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  }
  const proxyUrl = new URL(`http://127.0.0.1:${proxy.address().port}`);
  proxyUrl.username = "proxy-user"; proxyUrl.password = "not-a-secret";
  const restore = setGlobalProxyFromEnv({ HTTPS_PROXY: proxyUrl.href });
  try {
    const port = endpoint.address().port;
    const options = { disk: id, region: "aws-us-east-1", key: () => "fixture-api-key", baseUrl: `https://${controlHost}:${port}`, s3BaseUrl: `https://${s3Host}:${port}` };
    const disk = archilDisk(options);
    await disk.ready();
    await disk.putObject("setup/file.txt", Buffer.from("proof"));
    assert.equal(objects.get(`/${id}/setup/file.txt`).toString(), "proof");
    assert.deepEqual((await disk.listPage("setup/", { recursive: true })).objects, [{ key: "setup/file.txt", size: 5 }]);
    const exec = { mounts: { work: "setup" }, queueMs: 1000, command: "true", image: { imageId, digest } };
    assert.deepEqual(await disk.exec(exec), { exitCode: 0, stdout: "ok", stderr: "" });
    assert.ok(tunnels.some(x => x.target === `${controlHost}:${port}`));
    assert.ok(tunnels.some(x => x.target === `${s3Host}:${port}`));
    assert.ok(tunnels.every(x => x.auth === `Basic ${Buffer.from("proxy-user:not-a-secret").toString("base64")}`));
    assert.ok(calls.every(x => x.auth === "Bearer fixture-api-key" && x.proxyAuth === undefined && x.host === `${x.sni}:${port}`));
    const beforeTls = calls.length;
    await assert.rejects(archilDisk({ ...options, baseUrl: `https://wrong.fixture.us-east-1.aws.archil.com:${port}` }).ready(), error => error.cause?.code === "ERR_TLS_CERT_ALTNAME_INVALID");
    assert.equal(calls.length, beforeTls, "certificate identity is checked before sending credentials");
    mode = "declined";
    await assert.rejects(disk.exec(exec), error => error.code === "fixture_declined" && !error.message.includes("fixture-api-key"));
    mode = "redirect";
    await assert.rejects(disk.putObject("redirect.txt", Buffer.from("never-forward")));
    assert.equal(calls.filter(x => x.url === "/unexpected").length, 0, "neither credentials nor the body follow a redirect");
    mode = "lost";
    const before = calls.filter(x => x.url === "/api/exec").length;
    await assert.rejects(disk.exec(exec));
    assert.equal(calls.filter(x => x.url === "/api/exec").length, before + 1, "a sent exec with a lost answer is never replayed");
  } finally {
    restore();
    for (const socket of sockets) socket.destroy();
    await Promise.all([endpoint, proxy].map(server => new Promise(resolve => server.close(resolve))));
  }
});

test("archil-disk: the SDK seam takes its key and S3 endpoint as options (no environment), sends a ranged read as a Range header and exec with the checkout, to a loopback server only", async () => {
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      // The seam never asks for "/": a request there is another test's probe of a port this server reused, not the seam's.
      if (request.url === "/") { response.writeHead(404); return response.end(); }
      seen.push({ method: request.method, url: request.url, range: request.headers.range, auth: request.headers.authorization, agent: request.headers["user-agent"], body });
      const json = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.method === "GET" && request.url === "/api/disks/dsk-0000000000000001") {
        return json(200, { success: true, data: { id: "dsk-0000000000000001", name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } });
      }
      if (request.method === "GET" && request.url === "/dsk-0000000000000001/agents/a/runs/r/work/x.txt") {
        response.writeHead(206, { "content-range": "bytes 2-5/10" });
        return response.end("2345");
      }
      if (request.method === "POST" && request.url === "/api/exec") {
        return json(200, { success: true, data: { exitCode: 0, stdout: "ok", stderr: "", timing: { totalMs: 1 } } });
      }
      if (request.method === "GET" && request.url === `/api/images/${IMAGE_ID}`) {
        return json(200, { success: true, data: { image_id: IMAGE_ID, source: "docker.io/library/debian", private: false, status: "ready", digest: DIGEST, canonical_source: `docker.io/library/debian@${DIGEST}`, created_at: "2026-11-08T00:00:00Z", updated_at: "2026-11-08T00:00:00Z" } });
      }
      if (request.url === "/dsk-0000000000000001/agents/a/runs/r/work/moved.txt") {
        response.writeHead(302, { location: "/dsk-0000000000000001/agents/a/runs/r/work/x.txt" });
        return response.end();
      }
      if (request.url === "/dsk-0000000000000001/agents/a/runs/r/work/stalls.txt") return undefined;
      if (request.url === "/dsk-0000000000000001/agents/a/runs/r/work/whole.bin") {
        // A gateway that ignores Range and sends everything.
        response.writeHead(200, { "content-length": String(4 * 1024 * 1024) });
        return response.end(Buffer.alloc(4 * 1024 * 1024, "w"));
      }
      if (request.url === "/dsk-0000000000000001/agents/a/runs/r/work/small.txt") {
        response.writeHead(206, { "content-range": "bytes 0-4/5" });
        return response.end("hello");
      }
      if (request.url === "/dsk-0000000000000001/agents/a/runs/r/work/shifted.txt") {
        response.writeHead(206, { "content-range": "bytes 5-9/10" });
        return response.end("56789");
      }
      json(404, { success: false, error: "not here" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // The environment says something else for every Archil setting the SDK would fall back to: none of it may be used.
  const planted = { ARCHIL_API_KEY: "fake-test-key", ARCHIL_S3_BASE_URL: "http://127.0.0.1:9/", ARCHIL_REGION: "gcp-us-central1" };
  const saved = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]));
  Object.assign(process.env, planted);
  // Every name read from the environment while the seam runs.
  const realEnv = process.env;
  const readNames = [];
  process.env = new Proxy(realEnv, { get: (target, name) => { if (typeof name === "string") readNames.push(name); return Reflect.get(target, name); } });
  try {
    let keyCalls = 0;
    const options = { disk: "dsk-0000000000000001", region: "aws-us-east-1", key: async () => { keyCalls++; return "loopback-dummy"; }, baseUrl: base, s3BaseUrl: `${base}/` };
    assert.throws(() => archilDisk({ ...options, s3BaseUrl: undefined }), /S3 endpoint \(AGENTRUN_ARCHIL_S3_URL\)/);
    assert.throws(() => archilDisk({ ...options, key: undefined }), /Archil API key is given as a function/);
    const keyless = archilDisk({ ...options, key: () => "" });
    await assert.rejects(keyless.getRange("agents/a/runs/r/work/x.txt", "bytes=2-5"), /no Archil API key was given/);
    await assert.rejects(keyless.ready(), /no Archil API key was given/);
    assert.deepEqual(seen, [], "no call without a key");
    const disk = archilDisk(options);
    await disk.ready();
    const got = await disk.getRange("agents/a/runs/r/work/x.txt", "bytes=2-5");
    assert.deepEqual([got.status, text(got.body)], [206, "2345"]);
    // An image object carrying more than its own fields (here a `disks`) cannot replace the folder mount.
    const exec = { mounts: { work: "agents/a/runs/r/work", out: "agents/a/runs/r/exec-out" }, queueMs: 1_000, command: "true", image: { imageId: IMAGE_ID, digest: DIGEST, disks: { work: "dsk-0000000000000001" }, command: "rm -rf /" } };
    const ran = await disk.exec(exec);
    assert.deepEqual(ran, { exitCode: 0, stdout: "ok", stderr: "" });
    assert.equal(keyCalls, 3, "the key is asked for on every call, never kept from an earlier one");
    await assert.rejects(disk.exec({ ...exec, image: { imageId: IMAGE_ID, digest: `sha256:${"00".repeat(32)}` } }), /digest/);
    assert.equal(seen.filter((r) => r.url === "/api/exec").length, 1, "an image whose digest is not the pinned one runs nothing");
    // The network policy goes in the body as Archil's ExecDiskRequest names it (disk@1.12.0's `network`), its one field
    // picked: nothing else a network object carries rides along.
    await disk.exec({ mounts: exec.mounts, queueMs: 1_000, command: "true", network: { egress: { default: "deny", allow: ["*"] }, extra: true } });
    // A redirect is not followed (the key would go with it), and a read that never answers gives up.
    const before = seen.length;
    await assert.rejects(disk.getRange("agents/a/runs/r/work/moved.txt", "bytes=0-1"));
    assert.deepEqual(seen.slice(before).map((r) => r.url), ["/dsk-0000000000000001/agents/a/runs/r/work/moved.txt"], "the redirect was not followed");
    // A gateway that ignores Range (whole.bin, 4 MiB), asked for a slice 1 TiB past the end: nothing, and no
    // allocation of the offset.
    const past = await disk.getRange("agents/a/runs/r/work/whole.bin", `bytes=${2 ** 40}-${2 ** 40 + 64 * 1024 * 1024}`);
    assert.deepEqual([past.status, past.body.length], [200, 0]);
    // A gateway that ignores Range is read no further than the range's end; one that answers other bytes is refused.
    const whole = await disk.getRange("agents/a/runs/r/work/whole.bin", "bytes=0-9");
    assert.deepEqual([whole.status, whole.body.length], [200, 10]);
    await assert.rejects(disk.getRange("agents/a/runs/r/work/shifted.txt", "bytes=0-4"), /Content-Range/);
    // A read holds only the bytes it got, never a buffer the size of what it asked for.
    const small = await disk.getRange("agents/a/runs/r/work/small.txt", `bytes=0-${64 * 1024 * 1024}`);
    assert.deepEqual([small.status, text(small.body), small.body.buffer.byteLength], [206, "hello", 5]);
    // A 200 that ignored Range: the asked slice, the bytes before it dropped as they stream.
    const slice = await disk.getRange("agents/a/runs/r/work/whole.bin", "bytes=5-9");
    assert.deepEqual([slice.status, text(slice.body), slice.body.buffer.byteLength], [200, "wwwww", 5]);
    // The server never answers this read (stalls.txt above), so its failing at all is the read's own timeout giving up.
    await assert.rejects(archilDisk({ ...options, readTimeoutMs: 200 }).getRange("agents/a/runs/r/work/stalls.txt", "bytes=0-1"));
    seen.splice(before);
    assert.deepEqual(readNames.filter((name) => /ARCHIL|AGENTRUN/i.test(name)), [], "the seam reads no Archil setting from the environment");
    assert.deepEqual(seen.map((r) => [r.method, r.url, r.range ?? null]), [
      ["GET", "/api/disks/dsk-0000000000000001", null],
      ["GET", "/dsk-0000000000000001/agents/a/runs/r/work/x.txt", "bytes=2-5"],
      ["GET", `/api/images/${IMAGE_ID}`, null],
      ["POST", "/api/exec", null],
      ["GET", `/api/images/${IMAGE_ID}`, null],
      ["POST", "/api/exec", null],
    ]);
    assert.ok(seen.every((r) => r.auth === "Bearer loopback-dummy"), "the key, as a bearer token, on every call");
    assert.match(seen[0].agent, /^archil-js\//, "disks.get is the SDK's");
    assert.doesNotMatch(seen[1].agent ?? "", /archil-js/, "the ranged read is this module's own fetch, not the SDK's request");
    const source = readFileSync(new URL("../dist/workspace/archil-disk.js", import.meta.url), "utf8");
    assert.doesNotMatch(source, /\._[a-zA-Z]/, "no private field of the SDK is used");
    for (const file of ["archil.js", "archil-disk.js", "archil-exec.js"]) {
      assert.doesNotMatch(readFileSync(new URL(`../dist/workspace/${file}`, import.meta.url), "utf8"), /process\.env/, `${file} reads no environment`);
    }
    assert.deepEqual(JSON.parse(seen[3].body), {
      disks: {
        work: { disk: "dsk-0000000000000001", readOnly: false, conditional: false, subdirectory: "agents/a/runs/r/work", queueMs: 1_000 },
        out: { disk: "dsk-0000000000000001", readOnly: false, conditional: false, subdirectory: "agents/a/runs/r/exec-out", queueMs: 1_000 },
      },
      command: "true",
      imageId: IMAGE_ID,
    });
    assert.deepEqual(JSON.parse(seen[5].body).network, { egress: { default: "deny" } });
  } finally {
    process.env = realEnv;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("archil-disk: a disk Archil does not have fails every SDK call naming the disk, its region and Archil's words, with no HTTP status a caller could read as a missing file", async () => {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ success: false, error: "Disk not found", code: "not_found" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const disk = archilDisk({ disk: "dsk-00000000000000aa", region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
    const missing = (error) => error.name === "ArchilDiskMissing" && error.status === undefined && /^the Archil disk dsk-00000000000000aa is not there in region aws-us-east-1: .*Disk not found/.test(error.message);
    await assert.rejects(disk.listPage("agents/a/", { recursive: false }), missing);
    await assert.rejects(disk.putObject("agents/a/x", new Uint8Array(1)), missing);
    await assert.rejects(disk.appendObject("agents/a/x", new Uint8Array(1)), missing);
    await assert.rejects(disk.deleteObject("agents/a/x"), missing);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("archil-disk: a disk removed at Archil after the seam's first call fails the next SDK call and ranged read as ArchilDiskMissing; a missing key on a disk still there stays its own 404", async () => {
  const id = "dsk-00000000000000ab";
  let gone = false;
  let refused = false;
  const seen = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      // The seam never asks for "/": a request there is another test's probe of a port this server reused, not the seam's.
      if (request.url === "/") { response.writeHead(404); return response.end(); }
      seen.push(`${request.method} ${request.url.split("?")[0]}`);
      if (request.url === `/api/disks/${id}` && refused) {
        response.writeHead(403, { "content-type": "application/json" });
        return response.end(JSON.stringify({ success: false, error: "Forbidden", code: "forbidden" }));
      }
      if (request.url === `/api/disks/${id}`) {
        response.writeHead(gone ? 404 : 200, { "content-type": "application/json" });
        return response.end(JSON.stringify(gone
          ? { success: false, error: "Disk not found", code: "not_found" }
          : { success: true, data: { id, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
      }
      if (!gone && request.method === "PUT" && request.url.startsWith(`/${id}/agents/a/`)) { response.writeHead(200); return response.end(); }
      if (!gone && request.method === "GET" && request.url === `/${id}/agents/a/x.txt`) {
        response.writeHead(206, { "content-range": "bytes 0-1/2" });
        return response.end("ok");
      }
      // A key that is not there, or (once gone) every object call: the S3 endpoint's plain 404, as for a missing key.
      response.writeHead(404, { "content-type": "application/xml" });
      response.end("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const disk = archilDisk({ disk: id, region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
    const missing = (error) => error.name === "ArchilDiskMissing" && error.status === undefined && error.message.startsWith(`the Archil disk ${id} is not there in region aws-us-east-1: `) && error.message.includes("Disk not found");
    const missingKey = (error) => error.name !== "ArchilDiskMissing" && error.status === 404;
    const lookups = () => seen.filter((call) => call === `GET /api/disks/${id}`).length;
    await disk.putObject("agents/a/x.txt", new Uint8Array(2));
    assert.equal(text((await disk.getRange("agents/a/x.txt", "bytes=0-1")).body), "ok");
    assert.equal(lookups(), 1, "the first call looks the disk up once");
    // The disk is there: a missing key is its own 404, after one more look at the disk each.
    await assert.rejects(disk.putObject("agents/b/x.txt", new Uint8Array(1)), missingKey);
    await assert.rejects(disk.getRange("agents/a/nope.txt", "bytes=0-1"), missingKey);
    assert.equal(lookups(), 3, "one disks.get after each 404, no more");
    // A look that fails otherwise can't tell a missing key from a gone disk: its failure is the call's, never the 404.
    refused = true;
    await assert.rejects(disk.putObject("agents/b/x.txt", new Uint8Array(1)), (error) => error.status === 403);
    await assert.rejects(disk.getRange("agents/a/nope.txt", "bytes=0-1"), (error) => error.status === 403);
    refused = false;
    await disk.putObject("agents/a/x.txt", new Uint8Array(2));
    // Removed at Archil mid-run: the call that meets it fails as the disk being gone, never as a missing key.
    gone = true;
    await assert.rejects(disk.putObject("agents/a/y.txt", new Uint8Array(1)), missing);
    assert.deepEqual(seen.slice(-2), [`PUT /${id}/agents/a/y.txt`, `GET /api/disks/${id}`], "the put met the 404, then the disk was looked up");
    await assert.rejects(disk.listPage("agents/a/", { recursive: false }), missing);
    await assert.rejects(disk.getRange("agents/a/x.txt", "bytes=0-1"), missing);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("ArchilWorkspace: a disk gone at Archil is UNAVAILABLE in serve's words on every call, never a folder that is not there, so laying a run's skills fails saying so; the disk and Archil's words are on the runner log", async () => {
  const disk = new FakeArchilDisk();
  disk.gone = { region: "aws-us-east-1", words: "Disk not found" };
  const lines = [];
  const workspace = archilWorkspace(disk, ROOT, { tell: { runId: "run-1", log: (line) => lines.push(line) } });
  const gone = (error) => error.code === "UNAVAILABLE" && error.message.includes("Archil refused the disk, or no longer has it. Try again, and a new one starts.") && !error.message.includes("Disk not found");
  await assert.rejects(layOwnSkills(workspace, { "triage/SKILL.md": "# triage\n" }), gone);
  await assert.rejects(workspace.list(".agents/skills"), gone);
  await assert.rejects(workspace.mkdir("notes"), gone);
  await assert.rejects(workspace.write("notes/a.md", "a"), gone);
  // Nothing landed: a refusal, never "may also have landed".
  await assert.rejects(workspace.append("log.txt", "a"), (error) => gone(error) && !/may also have landed/.test(error.message));
  await assert.rejects(workspace.stat("notes"), gone);
  await assert.rejects(workspace.remove("notes", { force: true }), gone);
  // A ranged read too: the disk, never NOT_FOUND (a learning folder read as empty).
  await assert.rejects(workspace.read("learning/notes.md"), gone);
  // An append of more than one call refused at its first: none of it landed, and it says so.
  const big = "x".repeat(APPEND_MAX + 1);
  await assert.rejects(workspace.append("log.txt", big), (error) => gone(error) && error.message.startsWith(`0 of ${big.length} bytes were appended (the chunk that failed was refused`) && !/may also have landed/.test(error.message));
  assert.ok(lines.length > 0 && lines.every((line) => line.startsWith("run run-1 files: machine: ") && line.includes(`the Archil disk ${disk.id} is not there in region aws-us-east-1: Disk not found`)), JSON.stringify(lines));
});

test("ArchilWorkspace: on a fresh folder of an Archil that makes no parent for a put (as staging's answered), a run's skills are laid and a nested write and append land, each missing folder made from the top down", async () => {
  const disk = new FakeArchilDisk();
  disk.parentless = true;
  const workspace = archilWorkspace(disk, ROOT);
  await layOwnSkills(workspace, { "triage/SKILL.md": "# triage\n" });
  assert.equal(text(await workspace.read(".agents/skills/triage/SKILL.md")), "# triage\n");
  await workspace.write("notes/2026/11/a.md", "a");
  assert.equal(text(await workspace.read("notes/2026/11/a.md")), "a");
  await workspace.append("logs/run/out.txt", "x");
  assert.equal(text(await workspace.read("logs/run/out.txt")), "x");
  for (const folder of [ROOT, `${ROOT}/.agents`, `${ROOT}/.agents/skills`, `${ROOT}/.agents/skills/triage`, `${ROOT}/notes/2026/11`, `${ROOT}/logs/run`]) {
    assert.ok(disk.dirs.has(folder), `${folder} was made`);
  }
  // A folder already there is left as it is: the second skill's own folder alone is put.
  const isPut = (call) => call.op === "putObject";
  const puts = disk.calls.filter(isPut).length;
  await workspace.write(".agents/skills/review/SKILL.md", "# review\n");
  assert.deepEqual(disk.calls.filter(isPut).slice(puts).map((call) => call.key), [`${ROOT}/.agents/skills/review/SKILL.md`, `${ROOT}/.agents/skills/review/`, `${ROOT}/.agents/skills/review/SKILL.md`]);
});

test("ArchilWorkspace: a folder Archil still will not make names the call that failed and the path, in serve's words alone", async () => {
  const disk = new FakeArchilDisk();
  disk.parentless = true;
  disk.dirs.add(ROOT);
  const workspace = archilWorkspace(disk, ROOT);
  const putObject = disk.putObject.bind(disk);
  disk.putObject = async (key, body) => {
    if (key === `${ROOT}/.agents/`) throw Object.assign(new Error("404 NoSuchKey: no such key"), { status: 404 });
    return putObject(key, body);
  };
  await assert.rejects(workspace.mkdir(".agents/skills"), (error) => error.code === "NOT_FOUND" && /^"\.agents" is not there \(mkdir\)/.test(error.message) && !/NoSuchKey/.test(error.message));
});

test("ArchilWorkspace: an append refused for a missing folder that then can't be made says none of it landed, never that it may have", async () => {
  const disk = new FakeArchilDisk();
  disk.parentless = true;
  disk.dirs.add(ROOT);
  const workspace = archilWorkspace(disk, ROOT);
  const putObject = disk.putObject.bind(disk);
  disk.putObject = async (key, body) => {
    if (key.endsWith("/")) throw Object.assign(new Error("404 NoSuchKey: no such key"), { status: 404 });
    return putObject(key, body);
  };
  for (const bytes of [Buffer.from("x"), Buffer.alloc(APPEND_MAX + 1, 120)]) {
    await assert.rejects(workspace.append("logs/out.txt", bytes), (error) => {
      assert.equal(error.code, "NOT_FOUND");
      assert.doesNotMatch(error.message, /may also have landed|unknown/);
      assert.match(error.message, /"logs" is not there \(mkdir\)/);
      assert.doesNotMatch(error.message, /NoSuchKey/, "Archil's own words for a 404 stay out of the agent's");
      if (bytes.length > APPEND_MAX) assert.match(error.message, /0 of \d+ bytes were appended/);
      return true;
    });
  }
  assert.equal(disk.files.has(`${ROOT}/logs/out.txt`), false);
});

test("ArchilWorkspace: a file or folder that is not there stays NOT_FOUND in serve's words, none of Archil's, and a fresh folder's skills are laid", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT);
  await assert.rejects(workspace.read("missing.md"), (error) => error.code === "NOT_FOUND" && error.message === '"missing.md" is not there (read)');
  await assert.rejects(workspace.list(".agents/skills"), (error) => error.code === "NOT_FOUND");
  await layOwnSkills(workspace, { "triage/SKILL.md": "# triage\n" });
  assert.equal(text(await workspace.read(".agents/skills/triage/SKILL.md")), "# triage\n");
});

for (const phase of ['headers', 'body']) test(`archil SDK transport: a stalled ${phase} is aborted by its deadline without replaying exec`, async t => {
  const { archilClient } = await import('../dist/workspace/archil-client.js');
  const timeout = new AbortController(), entered = Promise.withResolvers();
  let calls = 0;
  t.mock.method(AbortSignal, 'timeout', milliseconds => { assert.ok(Number.isSafeInteger(milliseconds) && milliseconds > 0); return timeout.signal; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++; entered.resolve();
    assert.ok(init.signal, 'the transport must bind the request and its body to a deadline');
    init.signal.throwIfAborted();
    if (phase === 'headers') return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"success":true,"data":'));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    } }), { status: 200 });
  });
  const client = archilClient({ apiKey: 'not-a-secret', region: 'aws-us-east-1', s3BaseUrl: 'https://s3.us-east-1.aws.archil.com' });
  const operation = client.exec({ command: 'true', disks: {} });
  const result = assert.rejects(operation, error => error.name === 'TimeoutError');
  await entered.promise;
  timeout.abort(new DOMException('Fixture deadline', 'TimeoutError'));
  await result; assert.equal(calls, 1, 'a timed-out execution retains an unknown outcome and is never replayed');
});

for (const operation of ['lookup', 'listing', 'write', 'cancel']) test(`archil SDK transport: ${operation} retains a bound request through body consumption`, async t => {
  const { archilClient } = await import('../dist/workspace/archil-client.js');
  const deadline = new AbortController(), owner = new AbortController(), entered = Promise.withResolvers();
  const id = 'dsk-0000000000000001'; let started = 0;
  t.mock.method(Math, 'random', () => 0);
  t.mock.method(AbortSignal, 'timeout', milliseconds => { assert.equal(milliseconds, 60_000); return deadline.signal; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (new URL(url).pathname === `/api/disks/${id}` && operation !== 'lookup')
      return Response.json({ success: true, data: { id, name: 'fixture', status: 'available', region: 'aws-us-east-1' } });
    started++; entered.resolve();
    assert.ok(init.signal); init.signal.throwIfAborted();
    if (operation === 'write') return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    return new Response(new ReadableStream({ start(controller) {
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    } }), { status: 200 });
  });
  const client = archilClient({ apiKey: 'not-a-secret', region: 'aws-us-east-1', s3BaseUrl: 'https://s3.us-east-1.aws.archil.com', signal: owner.signal });
  const pending = (async () => {
    const disk = await client.disks.get(id);
    if (operation === 'listing' || operation === 'cancel') return disk.listObjects('setup/');
    if (operation === 'write') return disk.putObject('setup/file', Buffer.from('captured bytes'));
  })();
  const result = assert.rejects(pending, error => error.name === (operation === 'cancel' ? 'AbortError' : 'TimeoutError'));
  await entered.promise;
  if (operation === 'cancel') owner.abort(new DOMException('Fixture cancelled', 'AbortError'));
  else deadline.abort(new DOMException('Fixture deadline', 'TimeoutError'));
  await result;
  assert.equal(started, 1, 'an already-aborted signal stops any SDK retry before a fresh request is sent');
});
