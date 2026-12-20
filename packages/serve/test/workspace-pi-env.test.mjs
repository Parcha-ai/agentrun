// pi's read, write and edit on a Workspace (serve/src/workspace/pi-env.ts), as a model reads them: a path named by the
// folder's own path, a link refused, an image opened anywhere in a computer. And bash on the Workspace: its output streams, a long one is spilled whole
// to .agentrun/output/ in the run's folder (read can open it), a signal is 128 + n, the environment is only what it is
// given, and a timeout, an abort and a cwd outside are said as pi's own environment says them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { hostToolsOf } from "./host-tools-of.mjs";
import { localWorkspace } from "../dist/workspace/index.js";
import { bashTool, fileTools, OUTPUT_DIR, piEnv, readAnywhereInComputer } from "../dist/workspace/pi-env.js";
import { readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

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

test("in a computer read opens an image at any path there (a render in /tmp), read through the computer; anything else outside stays refused, and with no computer an image outside is refused too", async () => {
  const root = scratch();
  const elsewhere = scratch();
  writeFileSync(join(elsewhere, "render.png"), PNG);
  writeFileSync(join(elsewhere, "fake.png"), "not an image");
  writeFileSync(join(elsewhere, "notes.txt"), "text");
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const names = ["/workspace"];
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const read = readAnywhereInComputer(fileTools().find((tool) => tool.name === "read"), attached, names, { PATH: "/usr/bin:/bin" });
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  const image = await call([tool], "read", { path: join(elsewhere, "render.png") });
  assert.deepEqual([image.text, image.isError, image.images], [`${join(elsewhere, "render.png")}: image/png, ${PNG.length} bytes`, false, [{ mimeType: "image/png", data: PNG.toString("base64") }]]);
  assert.ok(computer.methods().includes("process.start"), "read through the computer");
  assert.deepEqual(await call([tool], "read", { path: join(elsewhere, "fake.png") }), { text: `${join(elsewhere, "fake.png")} is not an image`, isError: true });
  assert.deepEqual(await call([tool], "read", { path: join(elsewhere, "missing.png") }), { text: `${join(elsewhere, "missing.png")} could not be read in the box`, isError: true });
  assert.deepEqual(await call([tool], "read", { path: join(elsewhere, "notes.txt") }), { text: `${join(elsewhere, "notes.txt")}: outside the workspace`, isError: true });
  const none = onWorkspace(root);
  assert.deepEqual(await call(none, "read", { path: join(elsewhere, "render.png") }), { text: `${join(elsewhere, "render.png")}: outside the workspace`, isError: true }, "with no computer, read never opens a path outside");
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

/** A Workspace whose every call is counted by name: what one tool call costs on a disk where each is a round trip. */
function counted(workspace) {
  const ops = [];
  const wrapped = new Proxy(workspace, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    return typeof value === "function" ? (...args) => (ops.push(String(key)), value.apply(target, args)) : value;
  } });
  return { wrapped, ops };
}

test("read of a small file is a few round trips: its path checked once, its bytes read once, its stat taken again only to see it unchanged; a write is one", async () => {
  const root = scratch();
  seed(root);
  const { wrapped, ops } = counted(localWorkspace(root));
  const env = piEnv(wrapped, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const read = await call(tools, "read", { path: "/workspace/a.txt" });
  assert.match(read.text, /one\n.*two\n.*three/s);
  const tally = (name) => ops.filter((op) => op === name).length;
  // Before: 3 stats and 4 reads before the text, one stat after it (8). Each is a round trip on a remote disk.
  assert.equal(tally("read"), 1, `one read of the file's bytes, not one per look at them: ${ops.join(",")}`);
  assert.ok(tally("stat") <= 3, `the opening stat is the reader's first info: ${ops.join(",")}`);
  ops.length = 0;
  await call(tools, "write", { path: "/workspace/w.txt", content: "w" });
  assert.deepEqual(ops, ["write"]);
});

test("a file over the whole-read bound, or one replaced by a bigger file after its stat, is read in bounded ranges, never fetched whole", async () => {
  const root = scratch();
  seed(root);
  const huge = Array.from({ length: 70_000 }, (_, i) => `line ${i} ${"x".repeat(12)}`).join("\n");
  writeFileSync(join(root, "huge.txt"), huge);
  const inner = localWorkspace(root);
  const reads = [];
  let swap;
  let seen = 0;
  const recorded = new Proxy(inner, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    if (key === "stat") return async (...args) => {
      const stat = await value.apply(target, args);
      // Replaced by a bigger file right after the reader's opening stat (the second: the first is the path check), as
      // another writer would: the reader still thinks it small, and its bounded first read finds it isn't.
      if (swap && args[0] === swap && ++seen === 2) writeFileSync(join(root, swap), huge), (swap = undefined);
      return stat;
    };
    if (key !== "read") return typeof value === "function" ? value.bind(target) : value;
    return async (rel, range) => (reads.push(range), value.call(target, rel, range));
  } });
  const env = piEnv(recorded, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const over = await call(tools, "read", { path: "/workspace/huge.txt" });
  assert.match(over.text, /^line 0 x/);
  assert.ok(reads.length > 0 && reads.every((range) => range !== undefined && range.length <= 1024 * 1024 + 1), JSON.stringify(reads));
  reads.length = 0;
  swap = "a.txt";
  const swapped = await call(tools, "read", { path: "/workspace/a.txt" });
  // The bigger file is a change pi sees (the stat after): its retry reads the file anew, in ranges.
  assert.equal(swapped.isError, false, swapped.text);
  assert.ok(reads.length > 1, `the bounded first read, then ranges: ${JSON.stringify(reads)}`);
  assert.ok(reads.every((range) => range !== undefined && range.length <= 1024 * 1024 + 1), `no read past the bound: ${JSON.stringify(reads)}`);
});

test("a file rewritten while it is read is read again fresh: the retry's stat and bytes are the file's, never what the first look kept", async () => {
  const root = scratch();
  seed(root);
  const inner = localWorkspace(root);
  let reads = 0;
  // Rewrites the file, shorter, just after its bytes are first read, as another writer would: pi reads it again once.
  const rewriting = new Proxy(inner, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    if (key !== "read") return typeof value === "function" ? value.bind(target) : value;
    return async (...args) => {
      const bytes = await value.apply(target, args);
      if (++reads === 1) writeFileSync(join(root, "a.txt"), "X\n");
      return bytes;
    };
  } });
  const env = piEnv(rewriting, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const read = await call(tools, "read", { path: "/workspace/a.txt" });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /X/);
  assert.doesNotMatch(read.text, /three/);
});

test("read of a folder answers what is in it: the run's tools have no listing tool, and bash may be off", async () => {
  const root = scratch();
  seed(root);
  mkdirSync(join(root, "empty"));
  const tools = onWorkspace(root);
  const top = await call(tools, "read", { path: "." });
  assert.equal(top.isError, true, "still a refusal: read opens files");
  assert.match(top.text, /^EISDIR: illegal operation on a directory, read '[^']*'\. It is a folder; read opens a file in it by its path\. Its 5 entries:\n/);
  assert.deepEqual(top.text.split("\n").slice(1), ["a.txt", "big.txt", "empty/", "img.png", "sub/"]);
  const sub = await call(tools, "read", { path: "sub" });
  assert.deepEqual(sub.text.split("\n").slice(1), ["b.md"]);
  assert.match((await call(tools, "read", { path: "empty" })).text, /\. It is a folder, and it is empty\.$/);
});

test("read of a folder lists at most FOLDER_ENTRIES names, and says how many more", async () => {
  const root = scratch();
  for (let i = 0; i < 205; i++) writeFileSync(join(root, `f${String(i).padStart(3, "0")}.txt`), "x");
  const lines = (await call(onWorkspace(root), "read", { path: "." })).text.split("\n");
  assert.match(lines[0], /Its 205 entries:$/);
  assert.equal(lines.length, 1 + 200 + 1);
  assert.equal(lines.at(-1), "…and 5 more");
});

test("in a computer with the view of its workspace's disk, read opens a file under it, read-only, through the computer: text by lines, a folder by its entries, a link out of it refused; write and edit still refuse it", async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const root = scratch();
  const view = scratch();
  const outside = scratch();
  mkdirSync(join(view, "agents", "a1", "runs", "r1", "work"), { recursive: true });
  writeFileSync(join(view, "agents", "a1", "runs", "r1", "work", "notes.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(view, "out.txt"));
  symlinkSync(join(view, "agents", "a1", "runs", "r1", "work", "notes.txt"), join(view, "in.txt"));
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const pathEnv = { PATH: "/usr/bin:/bin" };
  const read = readViewInComputer(readAnywhereInComputer(fileTools().find((tool) => tool.name === "read"), attached, ["/workspace"], pathEnv), attached, pathEnv, view);
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), [read, ...fileTools().filter((tool) => tool.name !== "read")]);
  const notes = join(view, "agents", "a1", "runs", "r1", "work", "notes.txt");
  assert.deepEqual(await call(tools, "read", { path: notes }), { text: "one\ntwo\nthree\n", isError: false });
  assert.deepEqual(await call(tools, "read", { path: notes, offset: 2, limit: 1 }), (await call(onWorkspace(join(view, "agents", "a1", "runs", "r1", "work")), "read", { path: "notes.txt", offset: 2, limit: 1 })), "lines as pi's read gives them");
  assert.deepEqual(await call(tools, "read", { path: join(view, "in.txt") }), { text: "one\ntwo\nthree\n", isError: false }, "a link that stays under the view");
  const out = await call(tools, "read", { path: join(view, "out.txt") });
  assert.equal(out.isError, true);
  assert.match(out.text, /a link on the way to it leads out of/);
  assert.doesNotMatch(out.text, /secret/);
  const folder = await call(tools, "read", { path: join(view, "agents") });
  assert.equal(folder.isError, true);
  assert.match(folder.text, /EISDIR.*Its entries:\na1\//s);
  assert.match((await call(tools, "read", { path: join(view, "missing.txt") })).text, /ENOENT/);
  for (const [name, args] of [["write", { path: notes, content: "x" }], ["edit", { path: notes, edits: [{ oldText: "one", newText: "x" }] }]]) {
    assert.deepEqual(await call(tools, name, args), { text: `${notes}: outside the workspace`, isError: true }, name);
  }
  assert.equal(readFileSync(notes, "utf8"), "one\ntwo\nthree\n");
  assert.deepEqual(await call(tools, "read", { path: join(outside, "secret.txt") }), { text: `${join(outside, "secret.txt")}: outside the workspace`, isError: true }, "outside the view: read's own refusal, as before");
});

test("bash's long-output spill goes to the run's folder through the run's Workspace, cut of every value its redactor holds: another run reading it under /ws never sees a held token, and the run's own read of it still works", async () => {
  const { heldFilesWorkspace } = await import("../dist/workspace/held-files.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const root = scratch();
  const token = "fake-operator-token-value-0123456789abcdefXYZ";
  const redact = heldRedactor(keepText);
  redact.carry("run-1", [token]);
  const cut = heldFilesWorkspace(localWorkspace(root), redact);
  const env = piEnv(cut, { cwd: "/workspace", env: { PATH: "/usr/local/bin:/usr/bin:/bin", TOKEN: token }, defaultTimeoutS: 120 });
  const [tool] = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()]);
  const answer = await call([tool], "bash", { command: 'seq 1 3000; echo "token=$TOKEN"; seq 3001 6000' });
  const full = answer.text.match(/Full output: (\S+)$/)?.[1];
  assert.ok(full?.startsWith(`/workspace/${OUTPUT_DIR}/`), answer.text.slice(-200));
  const onDisk = readFileSync(join(root, full.slice("/workspace/".length)), "utf8");
  assert.ok(!onDisk.includes(token), "the spill on the disk holds no held value");
  assert.match(onDisk, /\ntoken=\[redacted\]\n/);
  assert.match(onDisk, /\n6000\n$/, "the whole output, cut in place");
  const [read] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), fileTools());
  assert.match((await call([read], "read", { path: full, offset: 3001, limit: 1 })).text, /^token=\[redacted\]\n/);
});

test("a read under the view opens first and checks where the open landed, then reads that same open: a folder swapped for a link out of the view while reads run never hands back what is outside", { timeout: 120_000 }, async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const { spawn } = await import("node:child_process");
  const root = scratch();
  const view = scratch();
  const outside = scratch();
  writeFileSync(join(outside, "f"), "secret-outside");
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const pathEnv = { PATH: "/usr/bin:/bin" };
  const read = readViewInComputer(fileTools().find((tool) => tool.name === "read"), attached, pathEnv, view);
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  // d, a real folder holding f ("inside"), is swapped for a link to the folder outside and back, as fast as python can:
  // a read that resolves the path and then opens it by that path again can land outside.
  mkdirSync(join(view, "d"));
  writeFileSync(join(view, "d", "f"), "inside");
  const flip = "import os,sys\nos.chdir(sys.argv[1])\nwhile True:\n  os.rename('d', 'd.real'); os.symlink(sys.argv[2], 'd')\n  os.unlink('d'); os.rename('d.real', 'd')\n";
  const swap = spawn("python3", ["-c", flip, view, outside], { stdio: "ignore" });
  const seen = { inside: 0, refused: 0, leaked: 0 };
  try {
    for (let i = 0; i < 800; i++) {
      const answer = await call([tool], "read", { path: join(view, "d", "f") });
      if (answer.text.includes("secret-outside")) seen.leaked++;
      else if (!answer.isError && answer.text.startsWith("inside")) seen.inside++;
      else seen.refused++;
    }
  } finally {
    swap.kill("SIGKILL");
  }
  assert.equal(seen.leaked, 0, JSON.stringify(seen));
  assert.ok(seen.inside > 0 && seen.refused > 0, `the swap raced the reads both ways: ${JSON.stringify(seen)}`);
});

test("a read under the view is capped at READ_VIEW_MAX_BYTES: a bigger file is refused, its bytes never handed back", { timeout: 60_000 }, async () => {
  const { readViewInComputer, READ_VIEW_MAX_BYTES } = await import("../dist/workspace/pi-env.js");
  assert.equal(READ_VIEW_MAX_BYTES, 8 * 1024 * 1024);
  const root = scratch();
  const view = scratch();
  writeFileSync(join(view, "big.txt"), Buffer.alloc(READ_VIEW_MAX_BYTES + 1, 0x61));
  writeFileSync(join(view, "edge.txt"), Buffer.alloc(16, 0x62));
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const pathEnv = { PATH: "/usr/bin:/bin" };
  const read = readViewInComputer(fileTools().find((tool) => tool.name === "read"), attached, pathEnv, view);
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  const big = await call([tool], "read", { path: join(view, "big.txt") });
  assert.equal(big.isError, true);
  assert.match(big.text, /is over read's 8388608 bytes under/);
  assert.ok(big.text.length < 1000, "none of the file in the answer");
  assert.deepEqual(await call([tool], "read", { path: join(view, "edge.txt") }), { text: "b".repeat(16), isError: false });
});

test("bash's spill appends hold back what follows their last blank, so a held value split across the 1 MiB flush is cut whole in the next append: never its prefix on the disk, at any split point", async () => {
  const { heldFilesWorkspace } = await import("../dist/workspace/held-files.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { spillCut, SPILL_CARRY_BYTES } = await import("../dist/workspace/pi-env.js");
  const token = "fake-split-token-value-0123456789abcdefgh";
  assert.equal(token.length, 41);
  for (const split of [1, 8, 20, 39]) {
    const root = scratch();
    const redact = heldRedactor(keepText);
    redact.carry("run-1", [token]);
    // The output in two pieces as the command gives them: a MiB of lines, then "token=" and the token's first `split`
    // characters closing the first piece, the rest of it opening the second. The first piece passes the flush bound.
    const line = `${"a".repeat(99)}\n`;
    const head = Buffer.from(line.repeat(Math.ceil((1024 * 1024) / line.length)) + "token=" + token.slice(0, split));
    const tail = Buffer.from(`${token.slice(split)}\n${line.repeat(3)}`);
    const local = localWorkspace(root);
    const base = new Proxy(local, { get: (target, key) => key === "exec"
      ? async (_argv, options) => { options.onOutput({ stream: "stdout", data: head }); options.onOutput({ stream: "stdout", data: tail }); return { stdout: Buffer.alloc(0), stderr: "", code: 0, signal: null, timedOut: false, truncated: false }; }
      : (typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
    const env = piEnv(heldFilesWorkspace(base, redact), { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
    const ran = await env.exec("true", { timeout: 60, spill: { afterBytes: 1000, afterLines: 10 } }, ctx);
    assert.ok(ran.ok, `split at ${split}: ${ran.error?.message}`);
    const onDisk = readFileSync(join(root, ran.value.spillPath.slice("/workspace/".length)), "utf8");
    assert.ok(!onDisk.includes(`token=${token.slice(0, split)}`), `split at ${split}: no prefix of the token on the disk`);
    assert.ok(onDisk.includes("token=[redacted]\n"), `split at ${split}: cut whole`);
    assert.equal(onDisk.length, head.length + tail.length - token.length - "token=".length + "token=[redacted]".length, `split at ${split}: the rest as it came`);
  }
  // Where the cut falls: just after the last blank within the carry, else the carry's length from the end.
  assert.equal(spillCut(Buffer.from("abc def")), 4);
  assert.equal(spillCut(Buffer.alloc(SPILL_CARRY_BYTES * 2, 0x61)), SPILL_CARRY_BYTES);
});

test("a FIFO under the view, or a link to one, is refused at once: read never waits on it for a writer", { timeout: 30_000 }, async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const { execFileSync } = await import("node:child_process");
  const root = scratch();
  const view = scratch();
  execFileSync("mkfifo", [join(view, "pipe")]);
  symlinkSync(join(view, "pipe"), join(view, "to-pipe"));
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const read = readViewInComputer(fileTools().find((tool) => tool.name === "read"), attached, { PATH: "/usr/bin:/bin" }, view);
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  for (const name of ["pipe", "to-pipe"]) {
    const began = Date.now();
    const answer = await call([tool], "read", { path: join(view, name) });
    assert.equal(answer.isError, true, name);
    assert.match(answer.text, /ENOENT/, name);
    assert.ok(Date.now() - began < 10_000, `${name}: refused at once, not after the exec's timeout`);
  }
});

test("a folder read under the view lists the folder the open landed in: a folder swapped for a link out of the view while listings run never lists what is outside", { timeout: 120_000 }, async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const { spawn } = await import("node:child_process");
  const root = scratch();
  const view = scratch();
  const outside = scratch();
  writeFileSync(join(outside, "secret-entry"), "x");
  mkdirSync(join(view, "d"));
  writeFileSync(join(view, "d", "inside-entry"), "x");
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const read = readViewInComputer(fileTools().find((tool) => tool.name === "read"), attached, { PATH: "/usr/bin:/bin" }, view);
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  const flip = "import os,sys\nos.chdir(sys.argv[1])\nwhile True:\n  os.rename('d', 'd.real'); os.symlink(sys.argv[2], 'd')\n  os.unlink('d'); os.rename('d.real', 'd')\n";
  const swap = spawn("python3", ["-c", flip, view, outside], { stdio: "ignore" });
  const seen = { inside: 0, refused: 0, leaked: 0 };
  try {
    for (let i = 0; i < 800; i++) {
      const answer = await call([tool], "read", { path: join(view, "d") });
      if (answer.text.includes("secret-entry")) seen.leaked++;
      else if (answer.text.includes("inside-entry")) seen.inside++;
      else seen.refused++;
    }
  } finally {
    swap.kill("SIGKILL");
  }
  assert.equal(seen.leaked, 0, JSON.stringify(seen));
  assert.ok(seen.inside > 0 && seen.refused > 0, `the swap raced the listings both ways: ${JSON.stringify(seen)}`);
});

test("a held value that holds blanks, split across the 1 MiB flush at any point, leaves no prefix on the disk: the append stops where its start begins, by the values the redactor holds", async () => {
  const { heldFilesWorkspace } = await import("../dist/workspace/held-files.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const phrase = "correct horse battery staple unicorn";
  for (const split of [1, 8, 14, 22, 30, 35]) {
    const root = scratch();
    const redact = heldRedactor(keepText);
    redact.carry("run-1", [phrase]);
    const line = `${"a".repeat(99)}\n`;
    const head = Buffer.from(line.repeat(Math.ceil((1024 * 1024) / line.length)) + "pass=" + phrase.slice(0, split));
    const tail = Buffer.from(`${phrase.slice(split)}\n${line.repeat(3)}`);
    const local = localWorkspace(root);
    const base = new Proxy(local, { get: (target, key) => key === "exec"
      ? async (_argv, options) => { options.onOutput({ stream: "stdout", data: head }); options.onOutput({ stream: "stdout", data: tail }); return { stdout: Buffer.alloc(0), stderr: "", code: 0, signal: null, timedOut: false, truncated: false }; }
      : (typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
    const env = piEnv(heldFilesWorkspace(base, redact), { cwd: "/workspace", env: {}, defaultTimeoutS: 120, held: () => redact.heldValues() });
    const ran = await env.exec("true", { timeout: 60, spill: { afterBytes: 1000, afterLines: 10 } }, ctx);
    assert.ok(ran.ok, `split at ${split}: ${ran.error?.message}`);
    const onDisk = readFileSync(join(root, ran.value.spillPath.slice("/workspace/".length)), "utf8");
    assert.ok(!onDisk.includes(`pass=${phrase.slice(0, split)}`), `split at ${split}: no prefix of the phrase on the disk`);
    assert.ok(onDisk.includes("pass=[redacted]\n"), `split at ${split}: cut whole`);
  }
});

test("a spill's cut falls at the start of a UTF-8 character: output with no blank and a multibyte character at the carry's edge is appended as text, its held value cut, never refused as binary", async () => {
  const { heldFilesWorkspace } = await import("../dist/workspace/held-files.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { spillCut, SPILL_CARRY_BYTES } = await import("../dist/workspace/pi-env.js");
  // The unit: a three-byte character over the carry's edge moves the cut to its first byte.
  const euro = Buffer.from("€");
  const edge = Buffer.concat([Buffer.alloc(SPILL_CARRY_BYTES, 0x61), euro, Buffer.alloc(SPILL_CARRY_BYTES - 1, 0x62)]);
  const cut = spillCut(edge);
  assert.equal(edge.subarray(0, cut).toString("utf8").includes("�"), false, "the first part is whole UTF-8");
  assert.equal(edge.subarray(cut).toString("utf8").includes("�"), false, "and so is the rest");
  // End to end: one long line of multibyte text, a held value early in it, no blank anywhere.
  const root = scratch();
  const token = "fake-utf8-token-value-0123456789abcdefgh";
  const redact = heldRedactor(keepText);
  redact.carry("run-1", [token]);
  const body = Buffer.from(`${token}${"é€".repeat(400_000)}`);
  const local = localWorkspace(root);
  const base = new Proxy(local, { get: (target, key) => key === "exec"
    ? async (_argv, options) => { for (let at = 0; at < body.length; at += 300_001) options.onOutput({ stream: "stdout", data: body.subarray(at, at + 300_001) }); return { stdout: Buffer.alloc(0), stderr: "", code: 0, signal: null, timedOut: false, truncated: false }; }
    : (typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const env = piEnv(heldFilesWorkspace(base, redact), { cwd: "/workspace", env: {}, defaultTimeoutS: 120, held: () => redact.heldValues() });
  const ran = await env.exec("true", { timeout: 60, spill: { afterBytes: 1000, afterLines: 10 } }, ctx);
  assert.ok(ran.ok, ran.error?.message);
  const onDisk = readFileSync(join(root, ran.value.spillPath.slice("/workspace/".length)), "utf8");
  assert.ok(onDisk.startsWith("[redacted]é€"));
  assert.equal(onDisk.length, "[redacted]".length + 800_000);
});

test("a read under the view whose output the computer cut short is refused: never the tail it kept, shown as the whole file", async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const root = scratch();
  const env = piEnv(localWorkspace(root), { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const cutShort = { exec: async () => ({ stdout: Buffer.from("only the tail\n"), stderr: "", code: 0, signal: null, timedOut: false, truncated: true }) };
  const read = readViewInComputer(fileTools().find((tool) => tool.name === "read"), cutShort, {}, "/ws");
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  const answer = await call([tool], "read", { path: "/ws/agents/a/runs/r/work/log.txt" });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /could not be read whole in the box/);
  assert.doesNotMatch(answer.text, /only the tail/);
});

test("a spill's cut never falls inside a held value whole in the append: one value's end that starts another's is held back from the first value's start", async () => {
  const { heldFilesWorkspace } = await import("../dist/workspace/held-files.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { spillCut, spillForms } = await import("../dist/workspace/pi-env.js");
  const first = "01234567abcdefgh", second = "abcdefghZZZZZZZZ";
  // The unit: the output ends right after `first`, whose last half is `second`'s start.
  const ends = Buffer.from(`${"a".repeat(100)}\nkey=${first}`);
  const cut = spillCut(ends, spillForms([first, second]));
  assert.equal(ends.subarray(cut).toString(), first, "held back from the first value's start, never inside it");
  // End to end: the first value whole at the flush's end, then more output: neither value's start is left on the disk raw.
  const root = scratch();
  const redact = heldRedactor(keepText);
  redact.carry("run-1", [first, second]);
  const line = `${"a".repeat(99)}\n`;
  const head = Buffer.from(line.repeat(Math.ceil((1024 * 1024) / line.length)) + `key=${first}`);
  const tail = Buffer.from(`\n${line.repeat(3)}`);
  const local = localWorkspace(root);
  const base = new Proxy(local, { get: (target, key) => key === "exec"
    ? async (_argv, options) => { options.onOutput({ stream: "stdout", data: head }); options.onOutput({ stream: "stdout", data: tail }); return { stdout: Buffer.alloc(0), stderr: "", code: 0, signal: null, timedOut: false, truncated: false }; }
    : (typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const env = piEnv(heldFilesWorkspace(base, redact), { cwd: "/workspace", env: {}, defaultTimeoutS: 120, held: () => redact.heldValues() });
  const ran = await env.exec("true", { timeout: 60, spill: { afterBytes: 1000, afterLines: 10 } }, ctx);
  assert.ok(ran.ok, ran.error?.message);
  const onDisk = readFileSync(join(root, ran.value.spillPath.slice("/workspace/".length)), "utf8");
  assert.ok(!onDisk.includes("01234567"), "no raw part of the first value");
  assert.ok(onDisk.includes("key=[redacted]\n"), "cut whole");
  assert.ok(onDisk.endsWith(line.repeat(3)), "the whole output kept");
});

test("an image read under the view is shown from the bytes of the descriptor it checked: the path is opened once, and an image swapped for a link out of the view never shows outside bytes", { timeout: 120_000 }, async () => {
  const { readViewInComputer } = await import("../dist/workspace/pi-env.js");
  const { spawn } = await import("node:child_process");
  const root = scratch();
  const view = scratch();
  const outside = scratch();
  const OUTSIDE_PNG = Buffer.concat([PNG, Buffer.from("outside-image")]);
  mkdirSync(join(view, "d"));
  writeFileSync(join(view, "d", "img.png"), PNG);
  writeFileSync(join(outside, "img.png"), OUTSIDE_PNG);
  const computer = realProcesses(fakeComputer(root), root);
  const attached = await localWorkspace(root).attach(computer, { readBackOf });
  const execs = [];
  const counted = new Proxy(attached, { get: (target, key) => key === "exec" ? (argv, options) => (execs.push(argv[2]), target.exec(argv, options)) : (typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const env = piEnv(attached, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const pathEnv = { PATH: "/usr/bin:/bin" };
  const read = readViewInComputer(readAnywhereInComputer(fileTools().find((tool) => tool.name === "read"), counted, ["/workspace"], pathEnv), counted, pathEnv, view);
  const [tool] = hostToolsOf({ env: async () => env }, ["read"], ctx, new Map(), [read]);
  const shown = await call([tool], "read", { path: join(view, "d", "img.png") });
  assert.deepEqual(shown.images, [{ mimeType: "image/png", data: PNG.toString("base64") }], JSON.stringify(shown));
  assert.equal(execs.length, 1, "one exec: the view's checked read, never the image read that opens the path again");
  const flip = "import os,sys\nos.chdir(sys.argv[1])\nwhile True:\n  os.rename('d', 'd.real'); os.symlink(sys.argv[2], 'd')\n  os.unlink('d'); os.rename('d.real', 'd')\n";
  const swap = spawn("python3", ["-c", flip, view, outside], { stdio: "ignore" });
  const seen = { inside: 0, refused: 0, leaked: 0 };
  try {
    for (let i = 0; i < 400; i++) {
      const answer = await call([tool], "read", { path: join(view, "d", "img.png") });
      const data = answer.images?.[0]?.data;
      if (data === OUTSIDE_PNG.toString("base64")) seen.leaked++;
      else if (data === PNG.toString("base64")) seen.inside++;
      else seen.refused++;
    }
  } finally {
    swap.kill("SIGKILL");
  }
  assert.equal(seen.leaked, 0, JSON.stringify(seen));
  assert.ok(seen.inside > 0, JSON.stringify(seen));
});
