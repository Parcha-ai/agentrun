// A desktop the run's folder is not mounted in (RunTools.apart): one whose provider doesn't mount it (no mount check:
// Orgo's), or whose own hello offers no exec. Its card keeps `files`, so a file the computer writes lands on the
// desktop's own disk, never in the run's files (what the user gets), and its answer says so, in the words the model is
// told once in its run (computerFilesNote's): the listed or nested computer_op's answer (bindTools), and a finished
// script's answer ahead of its own output, since a script's computer.files.write answers nothing (codemode, JavaScript
// and Python). Nothing is refused and no byte is moved: the file stays where it went.
//
// A desktop whose provider mounts the folder and whose own hello has files and exec gets it mounted, whatever its
// agent's exec: a hosted console run's desktop is launched with exec off, which takes exec and processes out of the
// agent's card and leaves the mount to serve's own calls. Its writes land in the run's files and answer as ever.
//
// The computer's files group has one op that makes or changes a file (the surface's files.write); files.read,
// files.list and files.stat change nothing. The computer is a loopback fake whose /workspace is a host folder: nothing
// leaves this process.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { HOST_RESULT_MAX_CHARS } from "@parcha/agentrun-kernel";
import { boundTo } from "@parcha/agentrun-kernel/process";
import { localWorkspace, resolveComputer, runTools } from "../dist/workspace/index.js";
import { computerFilesNote } from "../dist/workspace/computer-deps.js";
import { attachedIn } from "../dist/workspace/run-tools.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { metaTools } = await import("../dist/runner/meta-tools.js");

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratch(label) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `own-disk-${label}-`)));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}
const call = (tools, name, args) => tools.find((tool) => tool.name === name).call(args, { callId: `c-${name}-${Math.random()}`, signal: new AbortController().signal });
const op = (tools, name, args = {}) => call(tools, "computer_op", { op: name, args });
// A Linux desktop's groups as its hello gives them; exec off takes exec and processes out of the agent's card.
const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"];
const hello = { protocol: "0.2", version: "0", os: "linux", kind: "desktop", arch: "amd64", groups: DESKTOP_GROUPS };
/** The groups that run a program; a desktop whose own hello offers none of them. */
const PROGRAMS = new Set(["exec", "processes"]);
const noExecHello = { ...hello, groups: DESKTOP_GROUPS.filter((group) => !PROGRAMS.has(group)) };
/** A mount check that keeps each spec it read back against. */
function checking() {
  const checked = [];
  return { checked, check: { readBackOf: (spec, epoch) => (checked.push(spec), readBackOf(spec, epoch)) } };
}
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
/** A loopback desktop whose /workspace is the host folder `disk`, with a screen. */
function desktop(disk) {
  const computer = fakeComputer(disk);
  computer.overrides["screen.shot"] = () => ({ id: "s1", size: PNG.length, data: PNG.toString("base64"), eof: true, width: 1280, height: 800, scale: 1 });
  computer.overrides["apps.list"] = () => ({ apps: [], foreground: null });
  return computer;
}
const NAME = "report-desktop.txt";
const DATA = "marker report-desktop ok\n";
const PLAIN = `wrote /workspace/${NAME}`;
/** What a write on the desktop's own disk is told, ahead of what the run is told to do instead. */
const OWN_DISK = `${PLAIN} on the desktop's own disk: not in this run's files, so the user won't get it.`;
/** computerFilesNote's words for a run that may write a file and has computer_screenshot. */
const KEEP = "Keep anything the user should get in the run's files, the folder your file tools work on; computer_screenshot with save_as saves the screen there as a PNG.";
/** computerFilesNote's words for a run with no write. */
const NO_WRITE = "Screenshots can't be saved to the run's files here (write isn't offered): put what you found in your answer.";
/** Any of the words that say a file is not in the run's files. */
const NOT_RUN_FILES = /own disk|not in this run's files|won't get it|not this run's files/;

/** The run on a desktop that mounts its folder (its provider mounting it: the desktop's /workspace is the run's folder),
 *  with exec on or, `execOff`, off; `computer` its desktop, `attach` the desktop's calls the run's start made, and
 *  `checked` each spec its mount check read back against. */
async function mounted({ execOff = false } = {}) {
  const runFolder = scratch("mounted-run");
  const computer = desktop(runFolder);
  const { checked, check } = checking();
  const run = await runTools(localWorkspace(runFolder), { kind: "desktop", computer, hello, check, ...(execOff ? { exec: false } : {}) }, { mode: 1, context: ctx });
  assert.equal(run.apart, undefined, "the folder is mounted in the desktop");
  const attach = computer.methods();
  computer.clear();
  return { run, runFolder, computer, attach, checked };
}
/** The run on a desktop with exec off the run's folder is not mounted in, whose own disk is a folder of its own: its own
 *  hello offers no exec (its provider mounting), or, `unmounting`, its provider mounts none (its hello with exec). */
async function apart({ unmounting = false } = {}) {
  const runFolder = scratch("apart-run");
  const desktopDisk = scratch("apart-desktop-disk");
  const given = unmounting ? { hello } : { hello: noExecHello, check: { readBackOf } };
  const run = await runTools(localWorkspace(runFolder), { kind: "desktop", computer: desktop(desktopDisk), ...given, exec: false }, { mode: 1, context: ctx });
  assert.equal(run.apart?.kind, "desktop", "the run's folder is not mounted in the desktop");
  assert.ok(run.hands.computer.groups.includes("files"), "the agent's card still offers files, on the desktop's own disk");
  return { run, runFolder, desktopDisk };
}

/** The run's codemode over `tools`, with the run's computer as a script gets it bound, each nested call the run's own
 *  host tool called as a session calls it. */
function codemodeOver(run, tools) {
  const codemode = metaTools({ tools: () => tools, granted: async () => true, codemode: true, discovery: { search: false, call: false }, computer: run.computer }).find((tool) => tool.name === "codemode");
  const nested = {
    call: async (name, args, key) => ({ fresh: true, ...(await tools.find((tool) => tool.name === name).call(args, { callId: key, signal: new AbortController().signal })) }),
    memo: async (_key, value) => value,
  };
  return (script, language = "javascript") => codemode.call({ script, language }, { signal: new AbortController().signal, nested });
}
const JS_SCRIPT = `await computer.files.write('/workspace/${NAME}', ${JSON.stringify(DATA)});\nreturn 'saved';`;
const PY_SCRIPT = `await tools.computer_op(op="files.write", args={"path": "/workspace/${NAME}", "data": ${JSON.stringify(DATA)}})\nreturn "saved"`;

test("on a desktop that mounts the run's folder, computer_op's files.write lands in the run's files and answers as ever, byte for byte, with none of the not-run-files words", async () => {
  const { run, runFolder } = await mounted();
  const tools = run.hostTools(run.kindTools, { writes: true });
  const wrote = await op(tools, "files.write", { path: `/workspace/${NAME}`, data: DATA });
  assert.equal(wrote.isError, false, wrote.text);
  assert.equal(wrote.text, PLAIN);
  assert.doesNotMatch(wrote.text, NOT_RUN_FILES);
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "the run's files hold it");
  await run.end();
});

test("on a desktop that mounts the run's folder, a finished script that writes a file answers what it showed, byte for byte, in JavaScript and in Python", async () => {
  const { run, runFolder } = await mounted();
  const script = codemodeOver(run, run.hostTools(run.kindTools, { writes: true }));
  const js = await script(JS_SCRIPT);
  assert.equal(js.isError, undefined, js.text);
  assert.equal(js.text, "saved");
  rmSync(join(runFolder, NAME));
  const py = await script(PY_SCRIPT, "python");
  assert.equal(py.isError, undefined, py.text);
  assert.equal(py.text, "saved");
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "the run's files hold it");
  await run.end();
});

test("on a desktop with exec off whose own hello has files and exec and whose provider mounts, the run's folder is mounted: a file written at /workspace is in the run's files and answers as ever, while the agent's card has no exec or processes and its shell is still refused", async () => {
  const { run, runFolder, computer, attach, checked } = await mounted({ execOff: true });
  assert.ok(attach.includes("readBack") && checked.length > 0, `attached to this desktop, read back by its mount check: ${attach.join(" ")}`);
  // The agent's own: no group that runs a program, no shell, no background processes, the same tools as on an exec-off
  // desktop the folder is not mounted in.
  assert.deepEqual(run.hands.computer.groups.filter((group) => PROGRAMS.has(group)), [], "the agent's card has no exec or processes");
  assert.deepEqual(run.computer, { card: run.computer.card, exec: false }, "a script's computer: the agent's card, exec off, not apart");
  assert.deepEqual(run.computer.card.groups.filter((group) => PROGRAMS.has(group)), []);
  assert.equal(run.shell, "none");
  assert.equal(run.hands.processes, undefined, "no background processes");
  const { run: unmounted } = await apart({ unmounting: true });
  assert.deepEqual(run.registry.list().map((def) => def.name), unmounted.registry.list().map((def) => def.name), "the tools listed are an exec-off desktop's");
  await unmounted.end();
  const tools = run.hostTools(run.kindTools, { writes: true });
  const wrote = await op(tools, "files.write", { path: `/workspace/${NAME}`, data: DATA });
  assert.equal(wrote.isError, false, wrote.text);
  assert.equal(wrote.text, PLAIN);
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "the run's files hold it");
  rmSync(join(runFolder, NAME));
  const script = codemodeOver(run, tools);
  const js = await script(JS_SCRIPT);
  assert.equal(js.isError, undefined, js.text);
  assert.equal(js.text, "saved");
  rmSync(join(runFolder, NAME));
  const py = await script(PY_SCRIPT, "python");
  assert.equal(py.isError, undefined, py.text);
  assert.equal(py.text, "saved");
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "the run's files hold it");
  // A script's computer.shell, and computer_op's shell.run by hand: refused in words, before the computer is reached.
  const shell = await script("try { await computer.shell.run('id'); return 'ran'; } catch (error) { return error.message; }");
  assert.match(shell.text, /this agent's computer runs no programs: its exec setting is off/, shell.text);
  const refused = await op(tools, "shell.run", { command: "id" });
  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /this agent's computer runs no programs: its exec setting is off/, refused.text);
  assert.deepEqual(computer.calls.filter(([method]) => method === "exec.run" || method.startsWith("process.")), [], "nothing of the agent's ran on the desktop");
  await run.end();
});

test("the runner's attach of a run's folder (attachedIn) takes the same rule: a desktop with exec off whose own hello has files and exec and whose provider mounts is attached; one whose hello has no exec, or whose provider mounts none, is not; exec on and a sandbox are attached as ever", async () => {
  const runFolder = scratch("attached-run");
  const computer = desktop(runFolder);
  const { checked, check } = checking();
  const attached = await attachedIn(localWorkspace(runFolder), { kind: "desktop", computer, hello, check, exec: false });
  assert.notEqual(attached, undefined, "the folder is attached to the desktop");
  assert.ok(computer.methods().includes("readBack") && checked.length > 0, "read back by its mount check");
  computer.clear();
  await attached.write(NAME, Buffer.from(DATA));
  assert.ok(computer.methods().includes("files.write"), "written through the desktop");
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "the run's files hold it");
  for (const [what, given] of [["its own hello has no exec", { hello: noExecHello, check: { readBackOf } }], ["its provider mounts none", { hello }]]) {
    const other = desktop(scratch("unattached-desktop-disk"));
    assert.equal(await attachedIn(localWorkspace(scratch("unattached-run")), { kind: "desktop", computer: other, ...given, exec: false }), undefined, what);
    assert.ok(!other.methods().includes("readBack"), `${what}: never read back`);
  }
  for (const given of [{ kind: "desktop", hello }, { kind: "sandbox" }]) {
    const folder = scratch(`attached-${given.kind}`);
    const own = desktop(folder);
    assert.notEqual(await attachedIn(localWorkspace(folder), { ...given, computer: own, check: { readBackOf } }), undefined, given.kind);
    assert.ok(own.methods().includes("readBack"), given.kind);
  }
});

test("on a desktop the run's folder is not mounted in, computer_screenshot's save_as lands in the run's files", async () => {
  const { run, runFolder } = await apart();
  const shot = await call(run.hostTools(run.kindTools, { writes: true }), "computer_screenshot", { save_as: "report-desktop.png" });
  assert.equal(shot.isError, false, shot.text);
  assert.ok(existsSync(join(runFolder, "report-desktop.png")), "the png is in the run's files");
  await run.end();
});

test("on a desktop with exec off the run's folder is not mounted in (its own hello with no exec, or its provider mounting none), computer_op's files.write lands on the desktop's own disk and says so: not in this run's files, and where the user's files go", async () => {
  for (const unmounting of [false, true]) {
    const { run, runFolder, desktopDisk } = await apart({ unmounting });
    const wrote = await op(run.hostTools(run.kindTools, { writes: true }), "files.write", { path: `/workspace/${NAME}`, data: DATA });
    assert.equal(wrote.isError, false, wrote.text);
    assert.equal(existsSync(join(runFolder, NAME)), false, "the run's files never get it");
    assert.equal(readFileSync(join(desktopDisk, NAME), "utf8"), DATA, "it is on the desktop's own disk, as written");
    assert.equal(wrote.text, `${OWN_DISK} ${KEEP}`);
    await run.end();
  }
});

test("on a desktop the run's folder is not mounted in, in a run that may not write a file, computer_op's files.write says it is not in this run's files, in computerFilesNote's words for a run with no write", async () => {
  const { run, desktopDisk } = await apart();
  const wrote = await op(run.hostTools(run.kindTools), "files.write", { path: `/workspace/${NAME}`, data: DATA });
  assert.equal(wrote.isError, false, wrote.text);
  assert.ok(existsSync(join(desktopDisk, NAME)), "it is on the desktop's own disk");
  assert.equal(wrote.text, `${OWN_DISK} ${NO_WRITE}`);
  await run.end();
});

test("on a desktop the run's folder is not mounted in, computer_op's files.read, files.list and files.stat answer as ever: they change no file", async () => {
  const { run } = await apart();
  const tools = run.hostTools(run.kindTools, { writes: true });
  await op(tools, "files.write", { path: `/workspace/${NAME}`, data: DATA });
  const read = await op(tools, "files.read", { path: `/workspace/${NAME}` });
  assert.equal(read.text, DATA);
  for (const [name, path] of [["files.list", "/workspace"], ["files.stat", `/workspace/${NAME}`]]) {
    const answer = await op(tools, name, { path });
    assert.equal(answer.isError, false, answer.text);
    assert.doesNotMatch(answer.text, NOT_RUN_FILES, `${name} answers as ever`);
  }
  await run.end();
});

test("on a desktop the run's folder is not mounted in, a finished script's answer tells the file it wrote ahead of its own output, each path once, in JavaScript and in Python", async () => {
  const { run, runFolder, desktopDisk } = await apart();
  const script = codemodeOver(run, run.hostTools(run.kindTools, { writes: true }));
  const write = `await computer.files.write('/workspace/${NAME}', ${JSON.stringify(DATA)});`;
  const js = await script(`${write}\n${write}\nreturn 'saved';`);
  assert.equal(js.isError, undefined, js.text);
  assert.equal(js.text, `${OWN_DISK} ${KEEP}\nsaved`, "the write's words, once for its one path, then the script's output");
  const py = await script(PY_SCRIPT, "python");
  assert.equal(py.isError, undefined, py.text);
  assert.equal(py.text, `${OWN_DISK} ${KEEP}\nsaved`);
  assert.equal(existsSync(join(runFolder, NAME)), false, "the run's files never get it");
  assert.ok(existsSync(join(desktopDisk, NAME)), "it is on the desktop's own disk");
  await run.end();
});

test(`on a desktop the run's folder is not mounted in, a script whose own output alone runs past the bound keeps the write's words through the cut, at ${HOST_RESULT_MAX_CHARS} characters and at a small window's bound, finished or failed, in JavaScript and in Python`, async () => {
  const { run } = await apart();
  const script = codemodeOver(run, run.hostTools(run.kindTools, { writes: true }));
  const write = `await computer.files.write('/workspace/${NAME}', ${JSON.stringify(DATA)});`;
  const pyWrite = PY_SCRIPT.replace('\nreturn "saved"', "");
  const LONG = HOST_RESULT_MAX_CHARS + 10_000;
  const answers = {
    "finished JavaScript": await script(`${write}\nreturn 'x'.repeat(${LONG});`),
    "finished Python": await script(`${pyWrite}\nreturn "x" * ${LONG}`, "python"),
    "failed JavaScript": await script(`${write}\nconsole.log('x'.repeat(${LONG}));\nthrow new Error('then it broke');`),
    // Python's print stops at the host's bound itself: under it here, past the small window's.
    "failed Python": await script(`${pyWrite}\nprint("x" * ${HOST_RESULT_MAX_CHARS - 10_000})\nraise ValueError("then it broke")`, "python"),
  };
  // Each answer at each bound, so a miss names every case it drops in.
  const dropped = [];
  for (const [what, answer] of Object.entries(answers)) {
    assert.equal(answer.isError, what.startsWith("failed") ? true : undefined, `${what}: ${answer.text.slice(-300)}`);
    assert.ok(answer.text.length > 2_000, `${what}: its output alone runs past the small window's bound`);
    for (const max of [HOST_RESULT_MAX_CHARS, 2_000]) {
      const { text } = boundTo(answer.text, max, { error: Boolean(answer.isError) });
      assert.ok(text.length <= max, `${what}, held to ${max}`);
      if (!text.includes(`${OWN_DISK} ${KEEP}`)) dropped.push(`${what}, held to ${max}`);
    }
  }
  assert.deepEqual(dropped, [], "the write's words survive every cut");
  await run.end();
});

test("on a desktop the run's folder is not mounted in, a script that fails after writing a file tells the file ahead of its own output and its failure, in JavaScript and in Python", async () => {
  const { run } = await apart();
  const script = codemodeOver(run, run.hostTools(run.kindTools, { writes: true }));
  const js = await script(`console.log('writing');\nawait computer.files.write('/workspace/${NAME}', ${JSON.stringify(DATA)});\nthrow new Error('then it broke');`);
  assert.equal(js.isError, true, js.text);
  assert.equal(js.text, `${OWN_DISK} ${KEEP}\nwriting\nThe script failed: then it broke`);
  const py = await script(`${PY_SCRIPT.replace('\nreturn "saved"', "")}\nraise ValueError("then it broke")`, "python");
  assert.equal(py.isError, true, py.text);
  assert.ok(py.text.startsWith(`${OWN_DISK} ${KEEP}\nThe script failed: `), py.text);
  assert.match(py.text, /ValueError: then it broke/, py.text);
  await run.end();
});

// Through the claim (resolve-computer.ts resolveComputer, then runTools on the computer it started), against the kind
// registry: what decides the mount is the provider's (its configuration, its mount, the hello its machine says), never
// the agent's setting.

/** The claim's side: every provider's keys saved, and a launch that starts a loopback desktop or phone whose /workspace
 *  is the host folder `disk`, its hello the configuration's groups (`groups` in their place where given: the machine
 *  says less than its provider declares), or a browser. `launched`: each launch's spec; `computers`: each one started. */
function claimSide(disk, { groups } = {}) {
  const launched = [];
  const computers = [];
  return {
    launched,
    computers,
    keysOf: async () => ({ ORGO_API_KEY: "fake-test-key", PHONE_HARNESS_API_KEY: "fake-test-key", BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "not-a-secret" }),
    launch: async (_entry, spec) => {
      launched.push(spec);
      if (spec.kind === "browser") return { id: "b1", groups: ["cdp"], browser: { provider: "browserbase", maxLifetimeS: 600, open: async () => "b1", find: async () => [], cdp: async () => ({ url: "wss://connect.browserbase.test/b1" }), close: async () => {} }, release: async () => {} };
      const computer = desktop(disk);
      computers.push(computer);
      const kind = spec.kind === "phone" ? "android" : "desktop";
      const said = { protocol: "0.2", version: "0", os: kind === "android" ? "android" : "linux", kind, arch: "amd64", groups: groups ?? spec.configuration.groups };
      return { id: computer.id, client: computer.client, readBack: () => computer.readBack(), groups: said.groups, hello: said, release: async () => {} };
    },
  };
}
/** A run of computer `setting` in `mode` as the claim starts it: its folder `runFolder` (a fresh one by default), the
 *  machine's own disk `disk` (a folder of its own by default; the run's folder for a machine that binds it). */
async function claimed(setting, mode, { groups, runFolder = scratch("claimed-run"), disk = scratch("claimed-disk") } = {}) {
  const side = claimSide(disk, { groups });
  const resolved = await resolveComputer(setting, mode, KINDS, side);
  assert.equal("refused" in resolved, false, resolved.refused);
  const workspace = localWorkspace(runFolder);
  // Every computer the run's folder is attached to, as runTools attaches it.
  const attached = [];
  const attach = workspace.attach.bind(workspace);
  workspace.attach = (computer, check) => (attached.push(computer), attach(computer, check));
  const started = await resolved.start({ workspace, check: { readBackOf } });
  const run = await runTools(workspace, started.computer, { mode, context: ctx });
  return { run, started, side, workspace, attached, runFolder, disk, computer: side.computers[0] };
}
/** computer_op's files.write of NAME at /workspace on `run`, in a run that may write a file. */
const writeOn = (run) => op(run.hostTools(run.kindTools, { writes: true }), "files.write", { path: `/workspace/${NAME}`, data: DATA });

test("the mount trusts the machine's own hello alone: a desktop given as running programs (exec: true) whose own hello has no exec stays apart, never read back, its write told as on its own disk; through the claim too, its setting saying exec on", async () => {
  const runFolder = scratch("says-exec-run");
  const computer = desktop(scratch("says-exec-disk"));
  const run = await runTools(localWorkspace(runFolder), { kind: "desktop", computer, hello: noExecHello, check: { readBackOf }, exec: true }, { mode: 1, context: ctx });
  assert.equal(run.apart?.kind, "desktop", "given straight to runTools: apart");
  assert.ok(!computer.methods().includes("readBack"), "never read back");
  assert.equal((await writeOn(run)).text, `${OWN_DISK} ${KEEP}`);
  assert.equal(existsSync(join(runFolder, NAME)), false);
  await run.end();
  const claim = await claimed({ kind: "desktop", provider: "docker", exec: true }, 1, { groups: noExecHello.groups });
  assert.ok(claim.started.computer.check, "its provider mounts: the claim gives the mount check");
  assert.equal(claim.run.apart?.kind, "desktop", "through the claim: apart");
  assert.ok(!claim.computer.methods().includes("readBack"), "never read back");
  assert.equal((await writeOn(claim.run)).text, `${OWN_DISK} ${KEEP}`);
  assert.equal(readFileSync(join(claim.disk, NAME), "utf8"), DATA, "on the machine's own disk");
  assert.equal(existsSync(join(claim.runFolder, NAME)), false, "not in the run's files");
  await claim.run.end();
  await claim.started.release();
});

test("the mount is the run's own folder alone, at /workspace: an exec-off desktop is launched with a bind of the run's folder as its realpath resolves it (a symbolic link and a .. on the way in), read back at /workspace against it, and a desktop that holds another run's folder at /workspace is refused", async () => {
  const runFolder = scratch("source-run");
  const alias = join(dirname(runFolder), "alias");
  symlinkSync(runFolder, alias);
  mkdirSync(join(runFolder, "sub"));
  const claim = await claimed({ kind: "desktop", provider: "docker", exec: false }, 1, { runFolder: `${alias}/sub/..`, disk: runFolder });
  assert.deepEqual(claim.side.launched[0].mount, { kind: "bind", path: realpathSync(runFolder) }, "the bind's source is the run's folder, resolved");
  assert.equal(realpathSync(claim.side.launched[0].mount.path), realpathSync(runFolder));
  assert.ok(claim.computer.methods().includes("readBack"), "read back at /workspace");
  assert.equal(claim.run.apart, undefined);
  assert.equal(claim.run.cwd, "/workspace", "the run's folder is /workspace in the desktop");
  assert.equal(claim.attached.length, 1, "the run's folder is attached to the desktop that mounts it");
  assert.equal((await writeOn(claim.run)).text, PLAIN);
  assert.equal(readFileSync(join(runFolder, NAME), "utf8"), DATA, "in the run's files");
  await claim.run.end();
  await claim.started.release();
  const elsewhere = desktop(scratch("source-other-run"));
  await assert.rejects(runTools(localWorkspace(scratch("source-own-run")), { kind: "desktop", computer: elsewhere, hello, check: { readBackOf }, exec: false }, { mode: 1, context: ctx }), /does not hold this run's folder at \/workspace/);
});

test("Orgo's desktop with exec off (its provider mounts none: no mount check) stays apart: never read back, the run's note and its write in the own-disk words", async () => {
  const claim = await claimed({ kind: "desktop", provider: "orgo", exec: false }, 2);
  assert.equal(claim.started.computer.check, undefined, "no mount check");
  assert.equal(claim.run.apart?.kind, "desktop");
  assert.ok(!claim.computer.methods().includes("readBack"));
  assert.ok(computerFilesNote({ ...claim.run.apart, writes: true }).includes("this desktop's own disk is not this run's files"));
  assert.equal((await writeOn(claim.run)).text, `${OWN_DISK} ${KEEP}`);
  assert.equal(existsSync(join(claim.runFolder, NAME)), false);
  await claim.run.end();
  await claim.started.release();
});

test("a phone with exec off stays apart: never read back, the run's note in the own-disk words (it has no files group, so no file op to answer)", async () => {
  const claim = await claimed({ kind: "phone", provider: "phone-harness", exec: false }, 2);
  assert.equal(claim.run.apart?.kind, "phone");
  assert.ok(!claim.computer.methods().includes("readBack"));
  assert.ok(computerFilesNote({ ...claim.run.apart, writes: true }).includes("this phone's own disk is not this run's files"));
  assert.ok(!claim.run.hands.computer.groups.includes("files"));
  await claim.run.end();
  await claim.started.release();
});

test("a browser is never attached: no computer tools, no note, the run's folder its own Workspace", async () => {
  const claim = await claimed({ kind: "browser", provider: "browserbase" }, 2);
  assert.equal(claim.run.apart, undefined);
  assert.deepEqual(claim.run.kindTools, []);
  assert.deepEqual(claim.attached, [], "not attached to anything");
  // Its own Workspace: what the run's tools write lands in the run's folder itself.
  await claim.run.workspace.write("own.txt", "here\n");
  assert.equal(readFileSync(join(claim.runFolder, "own.txt"), "utf8"), "here\n", "the run's folder its own Workspace");
  await claim.run.end();
  await claim.started.release();
});

test("a desktop with exec off whose provider mounts but whose own hello has no exec stays apart: never read back, the run's note and its write in the own-disk words", async () => {
  const claim = await claimed({ kind: "desktop", provider: "docker", exec: false }, 1, { groups: noExecHello.groups });
  assert.ok(claim.started.computer.check, "its provider mounts: the claim gives the mount check");
  assert.equal(claim.run.apart?.kind, "desktop");
  assert.ok(!claim.computer.methods().includes("readBack"));
  assert.ok(computerFilesNote({ ...claim.run.apart, writes: true }).includes("this desktop's own disk is not this run's files"));
  assert.equal((await writeOn(claim.run)).text, `${OWN_DISK} ${KEEP}`);
  assert.equal(existsSync(join(claim.runFolder, NAME)), false);
  await claim.run.end();
  await claim.started.release();
});
