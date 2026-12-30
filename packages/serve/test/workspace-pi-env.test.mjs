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
import { WorkspaceError } from "../dist/workspace/workspace.js";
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

// Exercise the real shells. Only the missing bash on a sh-only computer is simulated.
function shellOn(root, shell, prelude = "") {
  const local = localWorkspace(root);
  const env = piEnv({
    ...local,
    async exec(argv, options) {
      if (shell === "sh" && argv[0] === "bash") throw new WorkspaceError("NOT_FOUND", "no bash");
      assert.equal(argv[0], shell);
      return local.exec(argv, options);
    },
  }, { cwd: root, env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 10, prelude });
  return async (command, timeout) => {
    const streams = new Set();
    let text = "";
    const result = await env.exec(command, { timeout, onOutput(data, context, { stream }) {
      text += data;
      streams.add(stream);
    } }, ctx);
    return { text, streams: [...streams], code: result.ok ? result.value.exitCode : result.error.code };
  };
}

for (const shell of ["bash", "sh"]) {
  test(`${shell} writes alternating output and errors in order on one stream`, async () => {
    const run = shellOn(scratch(), shell);
    const answers = [];
    for (let i = 0; i < 20; i++) answers.push(await run("echo first; ls /nope; echo second; cat /nope2; echo third"));
    for (const answer of answers) {
      assert.equal(answer.code, 0);
      assert.match(answer.text, /^first\nls:[^\n]*\/nope[^\n]*\nsecond\ncat:[^\n]*\/nope2[^\n]*\nthird\n$/);
      assert.deepEqual(answer.streams, ["stdout"]);
    }
  });

  test(`${shell} respects explicit redirections, exec, trailing comments and here-documents`, async () => {
    const root = scratch();
    const run = shellOn(root, shell);
    assert.equal((await run("ls /nope 2>/dev/null; echo kept # end")).text, "kept\n");
    assert.equal((await run("cat /nope2 2>errors.txt")).text, "");
    assert.match(readFileSync(join(root, "errors.txt"), "utf8"), /\/nope2/);
    assert.equal((await run("exec echo done")).text, "done\n");
    assert.equal((await run("cat <<'END'\nbody\nEND")).text, "body\n");
  });

  test(`${shell} keeps errors, exit codes and syntax error line numbers`, async () => {
    const run = shellOn(scratch(), shell);
    const failed = await run("echo failed >&2; exit 1");
    assert.equal(failed.text, "failed\n");
    assert.equal(failed.code, 1);
    assert.equal((await run("true")).code, 0);
    assert.equal((await run("./missing-command")).code, 127);
    const syntax = await run("echo one\necho two\n)");
    assert.equal(syntax.code, 2);
    // dash reports "sh: 3:" where bash reports "line 3".
    assert.match(syntax.text, shell === "bash" ? /^one\ntwo\n.*line 3:.*syntax error/i : /^one\ntwo\n.*(?:line 3|: 3):.*syntax error/i);
  });

  test(`${shell} keeps output up to the timeout and runs the policy prelude first`, async () => {
    const root = scratch();
    const timed = await shellOn(root, shell)("echo before; sleep 300; echo after", 1);
    assert.equal(timed.code, "timeout");
    assert.equal(timed.text, "before\n");
    const refused = await shellOn(root, shell, "echo refused >&2; exit 1\n")("echo unreachable");
    assert.deepEqual(refused, { text: "refused\n", streams: ["stderr"], code: 1 });
  });
}

test("output a computer lost is said to the agent and in the log of the command's output", async () => {
  const root = scratch();
  const local = localWorkspace(root);
  const exec = local.exec.bind(local);
  local.exec = async (argv, options) => ({ ...await exec(argv, options), lost: 512 });
  const env = piEnv(local, { cwd: root, env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 10 });
  let text = "";
  const result = await env.exec("printf 'one\\ntwo\\nthree\\n'", { spill: { afterBytes: 4, afterLines: 1 }, onOutput: (data) => { text += data; } }, ctx);
  assert.equal(result.ok, true, String(result.error?.message));
  assert.match(text, /^one\ntwo\nthree\n\n\[512 bytes of this command's output were lost: [^\]]+\]\n$/);
  assert.equal(readFileSync(result.value.spillPath, "utf8"), text);
});

test("an argument list runs directly with separate streams", async () => {
  const { env } = bashOn(scratch());
  const chunks = { stdout: "", stderr: "" };
  const result = await env.exec(["sh", "-c", "echo out; echo err >&2"], { onOutput: (data, context, { stream }) => { chunks[stream] += data; } }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(chunks, { stdout: "out\n", stderr: "err\n" });
});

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

test("bash on the Workspace: what the folder says after a command (a file not saved) follows its output, and the command has not failed", async () => {
  const local = localWorkspace(scratch());
  const env = piEnv({ ...local, exec: async (...args) => ({ ...(await local.exec(...args)), note: "f is not saved" }) }, { cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 120 });
  const tool = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()])[0];
  assert.deepEqual(await call([tool], "bash", { command: "echo out" }), { text: "out\n\n[f is not saved]\n", isError: false });
});

test("bash on the Workspace: what is said after a command that ran past its limit stands below its output, however long that is", async () => {
  const local = localWorkspace(scratch());
  const env = piEnv({ ...local, exec: async (...args) => ({ ...(await local.exec(...args)), timedOut: true, note: "its end is not confirmed" }) }, { cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 120 });
  const tool = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()])[0];
  const answer = await call([tool], "bash", { command: "seq 1 50000" });
  assert.match(answer.text, /^\[earlier output omitted\]\n/);
  assert.match(answer.text, /\n50000\n\n\[its end is not confirmed\]\n/);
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

test("bash on the Workspace: a cut command names its log, and says it may be incomplete only where its last append failed", async () => {
  for (const fails of [false, true]) {
    const root = scratch();
    const local = localWorkspace(root);
    const workspace = Object.fromEntries(["read", "write", "append", "stat", "list", "mkdir", "grep", "remove", "exec", "mountSpec", "attach"].map((name) => [name, (...args) => local[name](...args)]));
    if (fails) workspace.append = async () => { throw new Error("no answer"); };
    const env = piEnv(workspace, { cwd: "/workspace", env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 120 });
    const [tool] = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()]);
    const timed = await call([tool], "bash", { command: "seq 1 5000; sleep 300", timeout: 1 });
    assert.equal(timed.isError, true);
    assert.match(timed.text, fails ? /Full output: \S+\.log \(may be incomplete\)/ : /Full output: \S+\.log(?! \()/);
  }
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
  const recorded = new Proxy(inner, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    if (key !== "read") return typeof value === "function" ? value.bind(target) : value;
    return async (rel, range) => {
      // Replaced by a bigger file after the reader's opening stat and before its first read, as another writer would: the
      // reader still thinks it small, and its bounded first read finds it isn't.
      if (swap && rel === swap) writeFileSync(join(root, swap), huge), (swap = undefined);
      reads.push(range);
      return value.call(target, rel, range);
    };
  } });
  const env = piEnv(recorded, { cwd: "/workspace", env: {}, defaultTimeoutS: 120 });
  const tools = hostToolsOf({ env: async () => env }, NAMES, ctx, new Map(), fileTools());
  const over = await call(tools, "read", { path: "/workspace/huge.txt" });
  assert.match(over.text, /^line 0 x/);
  assert.ok(reads.length > 0 && reads.every((range) => range !== undefined && range.length <= 1024 * 1024 + 1), JSON.stringify(reads));
  reads.length = 0;
  swap = "a.txt";
  const swapped = await call(tools, "read", { path: "/workspace/a.txt" });
  // The first read finds the bigger file, and what is read after it is read in ranges.
  assert.equal(swapped.isError, false, swapped.text);
  assert.match(swapped.text, /^line 0 x/, "the bigger file's text");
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
