// pi's read, write and edit on a Workspace (serve/src/workspace/pi-env.ts), as a model reads them: a path named by the
// folder's own path, a link refused, and in a computer its own files outside the folder. And bash on the Workspace: its output streams, a long one is spilled whole
// to .agentrun/output/ in the run's folder (read can open it), a signal is 128 + n, the environment is only what it is
// given, and a timeout, an abort and a cwd outside are said as pi's own environment says them.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { hostToolsOf } from "./host-tools-of.mjs";
import { localWorkspace } from "../dist/workspace/index.js";
import { bashTool, fileTools, OUTPUT_DIR, piEnv } from "../dist/workspace/pi-env.js";
import { boxFiles } from "../dist/workspace/attach.js";
import { readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-pi-env-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}
/** A PNG of one pixel. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
function seed(root) {
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(root, "big.txt"), Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "b.md"), "# b\nfoo foo\n");
  writeFileSync(join(root, "img.png"), PNG);
}

const NAMES = ["read", "write", "edit"];
/** The same tools on the Workspace. */
function onWorkspace(root, cwd = "/workspace") {
  const env = piEnv(localWorkspace(root), { cwd, env: {}, defaultTimeoutS: 120 });
  return hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
}
const call = (tools, name, args) => tools.find((tool) => tool.name === name).call(args, { callId: `c-${Math.random()}`, signal: new AbortController().signal });

test("on the runner the folder is named by its own path: an absolute path under it is the same file, and answers name it relative", async () => {
  const root = scratch();
  seed(root);
  const tools = onWorkspace(root, root);
  assert.equal((await call(tools, "read", { path: join(root, "a.txt") })).text.split("\n")[0].trim().endsWith("one"), true);
  assert.deepEqual(await call(tools, "write", { path: join(root, "w.txt"), content: "w" }), { text: "Successfully wrote to w.txt", isError: false });
  assert.deepEqual(await call(tools, "read", { path: "/workspace/a.txt" }), { text: "/workspace/a.txt: outside the workspace", isError: true }, "/workspace is no name of a folder on the runner");
});

test("a link in the run's folder is refused by read, write and edit, in words, and never followed", async () => {
  const root = scratch();
  const outside = join(root, "..", "outside.txt");
  writeFileSync(outside, "secret");
  symlinkSync(outside, join(root, "link.txt"));
  const tools = onWorkspace(root);
  for (const [name, args] of [["read", { path: "link.txt" }], ["write", { path: "link.txt", content: "x" }], ["edit", { path: "link.txt", edits: [{ oldText: "secret", newText: "x" }] }]]) {
    const answer = await call(tools, name, args);
    assert.equal(answer.isError, true, name);
    assert.match(answer.text, /link\.txt: refused: a link is on the way to it, or it is one/, name);
    assert.doesNotMatch(answer.text, /secret/);
  }
  assert.equal(readFileSync(outside, "utf8"), "secret");
});

test("in a computer read opens an image at any path there (a render in /tmp) through the computer's files; with no computer an image outside is refused", async () => {
  const root = scratch();
  const box = scratch();
  mkdirSync(join(box, "tmp"));
  writeFileSync(join(box, "tmp", "render.png"), PNG);
  const computer = fakeComputer(root, { box });
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120, box: boxFiles(computer) });
  // A run whose model is none pi resolves: pi's read takes it as one that sees images.
  const harness = { conversation: async () => ({ agent: async () => ({}) }) };
  const tools = hostToolsOf({ env: async () => env, harness }, ["read"], ctx, new Map(), fileTools());
  const image = await call(tools, "read", { path: "/tmp/render.png" });
  assert.equal(image.isError, false, image.text);
  assert.equal(image.images?.[0]?.mimeType, "image/png");
  assert.deepEqual(await call(onWorkspace(root), "read", { path: "/tmp/render.png" }), { text: "/tmp/render.png: outside the workspace", isError: true }, "with no computer, read never opens a path outside");
});

test("in a computer, read, write and edit reach the computer's own files outside the run's folder, as native pi's reach its machine's: a file there is read, edited and written in place (its mode kept, a link followed, a new folder made), a `..` path from /workspace too; `~` stays refused, and with no computer a path outside is refused", async () => {
  const root = scratch();
  const box = scratch();
  mkdirSync(join(box, "app"));
  writeFileSync(join(box, "app", "main.py"), "print(1)\n");
  chmodSync(join(box, "app", "main.py"), 0o755);
  symlinkSync(join(box, "app", "main.py"), join(box, "app", "linked.py"));
  const computer = fakeComputer(root, { box });
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120, box: boxFiles(computer) });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const read = await call(tools, "read", { path: "/app/main.py" });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /print\(1\)/);
  const edited = await call(tools, "edit", { path: "/app/main.py", edits: [{ oldText: "print(1)", newText: "print(2)" }] });
  assert.equal(edited.isError, false, edited.text);
  assert.equal(readFileSync(join(box, "app", "main.py"), "utf8"), "print(2)\n");
  assert.equal(statSync(join(box, "app", "main.py")).mode & 0o777, 0o755, "the file keeps its mode");
  assert.match((await call(tools, "read", { path: "/app/linked.py" })).text, /print\(2\)/, "a link in the computer is followed, as its programs follow it");
  assert.match((await call(tools, "read", { path: "../app/main.py" })).text, /print\(2\)/, "a path that leaves /workspace by .. is the computer's file");
  assert.equal((await call(tools, "write", { path: "/app/out/result.txt", content: "done" })).isError, false);
  assert.equal(readFileSync(join(box, "app", "out", "result.txt"), "utf8"), "done");
  assert.deepEqual(await call(tools, "read", { path: "~/notes.txt" }), { text: "~/notes.txt: outside the workspace", isError: true });
  const none = onWorkspace(root);
  assert.deepEqual(await call(none, "read", { path: "/app/main.py" }), { text: "/app/main.py: outside the workspace", isError: true }, "with no computer, a path outside is this machine's, and refused");
});

test("in a computer, pi's read asks it for the file's bytes once, however many ranges it reads (its image check, its line scan, its head) and however often it asks the size: in the run's folder and outside it", async () => {
  const root = scratch();
  const box = scratch();
  mkdirSync(join(box, "app"));
  writeFileSync(join(box, "app", "data.ttl"), Array.from({ length: 300 }, (_, i) => `<s${i}> <p> "o${i}" .`).join("\n"));
  writeFileSync(join(root, "notes.md"), "# notes\none\ntwo\n");
  const computer = fakeComputer(root, { box });
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120, box: boxFiles(computer) });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  for (const [path, text] of [["/app/data.ttl", /<s299> <p> "o299"/], ["notes.md", /two/]]) {
    computer.clear();
    const read = await call(tools, "read", { path });
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, text);
    assert.equal(computer.methods().filter((method) => method === "files.read").length, 1, `${path}: ${computer.methods().join(", ")}`);
  }
});

test("in a computer, pi's read of a file one computerd read holds is its own exists and then one round trip, what is there and its bytes asked together, in the run's folder and outside it; a link, a folder and a missing file are still refused as pi's", async () => {
  const root = scratch();
  const box = scratch();
  mkdirSync(join(box, "app"));
  writeFileSync(join(box, "app", "small.py"), "print(1)\n");
  writeFileSync(join(root, "notes.md"), "one\ntwo\n");
  symlinkSync("notes.md", join(root, "link.md"));
  mkdirSync(join(root, "dir"));
  const computer = fakeComputer(root, { box });
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120, box: boxFiles(computer) });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const inner = computer.client;
  let open = 0;
  let rounds = 0;
  // Each call answers a little later, so a call asked after another's answer starts a round of its own.
  computer.client = { ...inner, async call(method, params, options) {
    if (open++ === 0) rounds++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    try { return await inner.call(method, params, options); } finally { open--; }
  } };
  for (const [path, text] of [["/app/small.py", /print\(1\)/], ["notes.md", /two/]]) {
    rounds = 0;
    computer.clear();
    const read = await call(tools, "read", { path });
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, text);
    // pi's read asks whether its path exists (one round trip), then opens it: the open is the second and last.
    assert.equal(rounds, 2, `${path}: ${computer.methods().join(", ")}`);
  }
  for (const [path, words] of [["link.md", /a link/], ["dir", /EISDIR/], ["none.md", /ENOENT/]]) {
    const read = await call(tools, "read", { path });
    assert.equal(read.isError, true, path);
    assert.match(read.text, words);
  }
});

/** pi's bash on the Workspace, through a host tool: the answer a model reads. */
function bashOn(root, options = {}) {
  const env = piEnv(localWorkspace(root), { cwd: options.cwd ?? "/workspace", env: options.env ?? { PATH: "/usr/local/bin:/usr/bin:/bin" }, defaultTimeoutS: 120 });
  return { env, tool: hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()])[0] };
}

test("bash on the Workspace: runs in the run's folder, with only the environment it is given; an exit and a signal are said as pi says them", async () => {
  const root = scratch();
  writeFileSync(join(root, "here.txt"), "found\n");
  const { tool } = bashOn(root, { env: { PATH: "/usr/bin:/bin", ONLY: "this" } });
  assert.deepEqual(await call([tool], "bash", { command: "cat here.txt; env | sort" }), { text: "found\nONLY=this\nPATH=/usr/bin:/bin\nPWD=" + root + "\nSHLVL=1\n_=/usr/bin/env\n", isError: false });
  const failed = await call([tool], "bash", { command: "echo out; exit 3" });
  assert.deepEqual(failed, { text: "out\n\n\nCommand exited with code 3", isError: true });
  const killed = await call([tool], "bash", { command: "kill -TERM $$" });
  assert.deepEqual(killed, { text: "Command exited with code 143", isError: true });
});

test("bash on the Workspace: a long output keeps its tail, and is spilled whole to .agentrun/output/ in the run's folder, which read opens", async () => {
  const root = scratch();
  const { env, tool } = bashOn(root);
  const answer = await call([tool], "bash", { command: "seq 1 5000" });
  assert.match(answer.text, /^\[earlier output omitted\]\n/);
  assert.match(answer.text, /\n5000\n/);
  const full = answer.text.match(/Full output: (\S+)$/)?.[1];
  assert.ok(full?.startsWith(`/workspace/${OUTPUT_DIR}/`), answer.text.slice(-200));
  const rel = full.slice("/workspace/".length);
  assert.equal(readFileSync(join(root, rel), "utf8"), Array.from({ length: 5000 }, (_, i) => `${i + 1}\n`).join(""), "the whole output");
  const [read] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), fileTools());
  assert.match((await call([read], "read", { path: full, offset: 5000 })).text, /^5000\n/);
});

test("bash on the Workspace: a timeout is said as pi says it, its output kept; a cwd outside is refused", async () => {
  const root = scratch();
  const { tool } = bashOn(root);
  const timed = await call([tool], "bash", { command: "echo before; sleep 300", timeout: 1 });
  assert.deepEqual(timed, { text: "before\n\n\nCommand timed out after 1 seconds", isError: true });
});

test("bash on the Workspace streams: pi's api.output gets the first line before the command ends", async () => {
  const root = scratch();
  const { env } = bashOn(root);
  const seen = [];
  // The command waits after its first line until the file "go" is there, which the test makes when that line comes:
  // output given only at the end would leave it waiting to its deadline.
  const ran = await env.exec("echo first; while [ ! -e go ]; do sleep 0.01; done; echo second", { timeout: 60, onOutput: (text) => {
    if (seen.length === 0) writeFileSync(join(root, "go"), "");
    seen.push(text);
  } }, ctx);
  assert.equal(ran.ok, true, "it ended on its own, not at its deadline");
  assert.equal(seen[0], "first\n");
  const outside = await env.exec("pwd", { cwd: "/etc" }, ctx);
  assert.equal(outside.ok, false);
  assert.equal(outside.error.code, "spawn_error");
});
