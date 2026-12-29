// The names a Claude Code terminal is offered after `@` (runner/file-names.ts): the listing's one command, run here by a
// real shell in a folder of its own, and the search of what it lists.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileNames, FILE_NAMES_ANSWERED, FILE_NAMES_BYTES, FILE_NAMES_KEPT_MS, FILE_NAMES_MAX, LIST_COMMAND, namesOf, search } from "../dist/runner/file-names.js";
import { scratch } from "./support.mjs";

/** A shell in `folder` as the run's hands answer one; `ran` keeps each command. */
function shell(folder) {
  const ran = [];
  return {
    ran,
    exec: (command, { onOutput, timeoutS }, signal) => new Promise((resolve, reject) => {
      ran.push(command);
      const child = spawn("bash", ["-c", command], { cwd: folder, signal, timeout: timeoutS * 1000 });
      for (const stream of ["stdout", "stderr"]) child[stream].setEncoding("utf8").on("data", (data) => onOutput({ stream, data }));
      child.on("error", reject).on("close", (code, killed) => resolve({ exitCode: code, signal: killed, timedOut: false }));
    }),
  };
}

async function folderWith(t, files) {
  const folder = await scratch(t);
  for (const file of files) {
    await mkdir(join(folder, dirname(file)), { recursive: true });
    await writeFile(join(folder, file), "x");
  }
  return folder;
}

const same = (text) => text;
const paths = async (ask, query) => (await ask(query)).suggestions.map((one) => one.path);
const askOf = (hands, more = {}) => fileNames({ hands, cwd: "/workspace", there: () => true, redact: same, ...more });

test("a git checkout offers tracked files and new ones git doesn't ignore, never a deleted or an ignored one, nor the runner's scratch", async (t) => {
  const folder = await folderWith(t, [".gitignore", "kept.ts", "gone.ts", "src/alpha.ts"]);
  await writeFile(join(folder, ".gitignore"), "ignored.log\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: folder, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "one");
  await rm(join(folder, "gone.ts"));
  for (const file of ["new file.ts", "ignored.log", ".agentrun/tmp/out"]) {
    await mkdir(join(folder, dirname(file)), { recursive: true });
    await writeFile(join(folder, file), "x");
  }
  const ask = askOf(shell(folder));
  assert.deepEqual(await ask(""), { suggestions: ["src/", "kept.ts", ".gitignore", "new file.ts"].map((path) => ({ path })), cwd: "/workspace" });
  assert.deepEqual(await paths(ask, "src/"), ["src/", "src/alpha.ts"]);
  assert.deepEqual(await paths(ask, "gone"), []);
  assert.deepEqual(await paths(ask, "ignored"), []);
});

test("a folder that is no checkout is walked, without .git and node_modules; a name with a line break is left out", async (t) => {
  const folder = await folderWith(t, ["a.txt", "lib/b.txt", "node_modules/dep/c.txt", "lib/node_modules/d.txt", "nested/.git/config", "bad\nname.txt"]);
  const ask = askOf(shell(folder));
  assert.deepEqual(await paths(ask, ""), ["lib/", "a.txt"]);
  assert.deepEqual(await paths(ask, "txt"), ["a.txt", "lib/b.txt"]);
  assert.deepEqual(await paths(ask, "name"), []);
});

test("names whose last part begins with the query come first, then names that hold it, then its letters in order; case alike; shorter first", async (t) => {
  const folder = await folderWith(t, ["src/Alpha.ts", "src/deeper/altogether.ts", "src/signal.ts", "a-long-file.ts", "other.md"]);
  const ask = askOf(shell(folder));
  assert.deepEqual(await paths(ask, "AL"), ["src/Alpha.ts", "src/deeper/altogether.ts", "src/signal.ts", "a-long-file.ts"]);
  assert.deepEqual(await paths(ask, "./src/al"), ["src/Alpha.ts", "src/signal.ts", "src/deeper/altogether.ts"]);
});

test("what was typed is never part of a command: quotes, $(…), ; and a line break find nothing and run nothing", async (t) => {
  const folder = await folderWith(t, ["alpha.ts"]);
  const hands = shell(folder);
  const ask = askOf(hands);
  for (const query of [`"; touch ran; "`, "'; touch ran; '", "$(touch ran)", "`touch ran`", "x; touch ran", "x\ntouch ran"]) assert.deepEqual(await paths(ask, query), [], query);
  assert.deepEqual(hands.ran, [LIST_COMMAND]);
  assert.equal(existsSync(join(folder, "ran")), false);
});

test("a list keeps at most FILE_NAMES_MAX names and FILE_NAMES_BYTES of the command's output, and no name the cut left short; an answer at most FILE_NAMES_ANSWERED", async (t) => {
  const many = Array.from({ length: FILE_NAMES_MAX + 10 }, (_, i) => `./d/f${i}\0`).join("");
  assert.equal(namesOf(many).length, FILE_NAMES_MAX);
  assert.deepEqual(namesOf("./whole\0./cut-sho").map((one) => one.path), ["whole"]);
  assert.equal(search(namesOf(many), "f", same).length, FILE_NAMES_ANSWERED);
  assert.ok(LIST_COMMAND.endsWith(`| head -c ${FILE_NAMES_BYTES}`));
  // 6,000 names of about 1 KB each: past the bound well before the last.
  const long = "n".repeat(1000);
  const hands = { exec: async (_command, { onOutput }) => {
    for (let i = 0; i < 6000; i += 1) onOutput({ stream: "stdout", data: `./${long}-${i}.\0` });
    return { exitCode: 0, signal: null, timedOut: false };
  } };
  const ask = askOf(hands);
  assert.equal((await ask("-4000.")).suggestions.length, 1);
  assert.deepEqual(await paths(ask, "-5999."), []);
});

test("the folders of a few very deep files take no more than FILE_NAMES_BYTES, and no file loses its place to them; a name shorter than the query is no answer", () => {
  const deep = namesOf(`${Array.from({ length: 26 }, (_, i) => `./${i}/${"a/".repeat(2000)}f\0`).join("")}./README.md\0`);
  const folders = deep.filter((one) => one.path.endsWith("/"));
  assert.ok(folders.reduce((sum, one) => sum + one.path.length, 0) <= FILE_NAMES_BYTES, `${folders.length} folders`);
  assert.equal(deep.length - folders.length, 27, "every file");
  assert.deepEqual(search(deep, "readme", (text) => text), [{ path: "README.md" }]);
  const names = namesOf("./src/deep/one.ts\0./src/deep/two.ts\0./top.ts\0");
  assert.deepEqual(names.map((one) => one.path), ["src/", "top.ts", "src/deep/", "src/deep/one.ts", "src/deep/two.ts"]);
  assert.deepEqual(search(names, "src/deep/one.tsx", (text) => text), []);
  assert.deepEqual(search(names, "sdone", (text) => text), [{ path: "src/deep/one.ts" }]);
});

test("a name with a sign that turns the writing direction is left out", () => {
  assert.deepEqual(namesOf("./plain.ts\0./tur\u202ened.ts\0./iso\u2066lated.ts\0").map((one) => one.path), ["plain.ts"]);
});

test("a name the run's redactor changes is left out, a folder's too", async (t) => {
  const folder = await folderWith(t, ["hold-me.txt", "hold-me/inside.txt", "shown.txt"]);
  const ask = askOf(shell(folder), { redact: (text) => text.replaceAll("hold-me", "[redacted]") });
  assert.deepEqual(await paths(ask, ""), ["shown.txt"]);
  assert.deepEqual(await paths(ask, "hold"), []);
  assert.deepEqual(await paths(ask, "inside"), []);
});

test("two terminals asking at once make one listing; the list is kept, and while a new one is fetched the old one answers", async (t) => {
  const folder = await folderWith(t, ["one.ts"]);
  const hands = shell(folder);
  let now = 0;
  const ask = askOf(hands, { now: () => now });
  assert.deepEqual(await Promise.all([paths(ask, "ts"), paths(ask, "one")]), [["one.ts"], ["one.ts"]]);
  assert.equal(hands.ran.length, 1);
  await writeFile(join(folder, "two.ts"), "x");
  now = FILE_NAMES_KEPT_MS - 1;
  assert.deepEqual(await paths(ask, "ts"), ["one.ts"]);
  assert.equal(hands.ran.length, 1, "kept");
  now = FILE_NAMES_KEPT_MS;
  assert.deepEqual(await paths(ask, "ts"), ["one.ts"], "the old one answers");
  assert.equal(hands.ran.length, 2);
  for (const end = Date.now() + 10_000; (await paths(ask, "two")).length === 0 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await paths(ask, "ts"), ["one.ts", "two.ts"]);
});

test("with no computer there nothing is run and nothing named, though a list was kept", async (t) => {
  const folder = await folderWith(t, ["one.ts"]);
  const hands = shell(folder);
  let there = false;
  const ask = askOf(hands, { there: async () => there });
  assert.deepEqual(await ask("one"), { suggestions: [], cwd: "/workspace" });
  assert.equal(hands.ran.length, 0);
  there = true;
  assert.deepEqual(await paths(ask, "one"), ["one.ts"]);
  there = false;
  assert.deepEqual(await paths(ask, "one"), []);
});

test("a listing that fails or takes too long names nothing, never an error; one still running is not doubled, and its signal is aborted", async () => {
  const none = { suggestions: [], cwd: "/workspace" };
  for (const exec of [async () => { throw new Error("the computer is gone"); }, async () => ({ exitCode: 1, signal: null, timedOut: false }), async (_c, { onOutput }) => (onOutput({ stream: "stdout", data: "./half\0" }), { exitCode: null, signal: "KILL", timedOut: true })]) {
    assert.deepEqual(await askOf({ exec })("half"), none);
  }
  let started = 0;
  let cut;
  const ask = askOf({ exec: (_command, _options, signal) => ((started += 1), (cut = signal), new Promise(() => {})) }, { listMs: 20 });
  assert.deepEqual(await ask("a"), none);
  assert.equal(cut.aborted, true);
  const from = Date.now();
  assert.deepEqual(await ask("a"), none);
  assert.ok(Date.now() - from < 1_000, "at once");
  assert.equal(started, 1);
});
