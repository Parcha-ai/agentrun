// The names a Claude Code terminal is offered after `@` (runner/file-names.ts): the listing's one command, run here by a
// real shell in a folder of its own, and the search of what it lists.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { policyEnv } from "../dist/bash-read-only.js";
import { secretRedactor } from "../dist/runner/redact.js";
import { fileNames, fileViews, FILE_NAMES_ANSWERED, FILE_NAMES_BYTES, FILE_NAMES_KEPT_MS, FILE_NAMES_MAX, LIST_COMMAND, namesOf, search } from "../dist/runner/file-names.js";
import { scratch } from "./support.mjs";

/** A shell in `folder` as the run's hands answer one, with `env` besides; `ran` keeps each command. */
function shell(folder, env = {}) {
  const ran = [];
  return {
    ran,
    exec: (command, { onOutput, timeoutS }, signal) => new Promise((resolve, reject) => {
      ran.push(command);
      const child = spawn("bash", ["-c", command], { cwd: folder, env: { ...process.env, ...env }, signal, timeout: timeoutS * 1000 });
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

const diffOf = (hands, more = {}) => fileViews({ hands, cwd: ".", there: () => true, redact: same, ...more }).diff;

async function checkout(t, files = {}, nested = false) {
  const root = await scratch(t);
  const cwd = nested ? join(root, "repo") : root;
  await mkdir(cwd, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test.invalid", ...args], { cwd, encoding: "utf8" }).trim();
  const put = (name, text) => writeFile(join(cwd, name), text);
  const commit = () => {
    git("add", "-A");
    git("commit", "--allow-empty", "-qm", "snapshot");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  for (const [name, text] of Object.entries(files)) await put(name, text);
  const head = commit();
  return { git, put, commit, head, cwd, ask: diffOf(shell(root)) };
}

test("workspace diff includes tracked, staged, deleted, renamed, binary and untracked files, without running checkout programs", async (t) => {
  const { git, put, head, cwd, ask } = await checkout(t, {
    ".gitignore": "*.log\n", ".gitattributes": "*.ts diff=custom filter=custom\n", "alpha.ts": "one\ntwo\n", gone: "deleted\n", old: "moved\n",
  });
  git("mv", "old", "new name");
  await rm(join(cwd, "gone"));
  await put("alpha.ts", "seven\ntwo\nthree\n");
  await put("staged", "staged\n");
  git("add", "staged");
  await put("binary", Buffer.from([0, 1, 2]));
  await put("new $(touch ran)", "fresh\n");
  await put("skip.log", "ignored");
  await mkdir(join(cwd, ".agentrun"));
  await put(".agentrun/scratch", "scratch");
  for (const key of ["diff.external", "diff.custom.command", "diff.custom.textconv", "filter.custom.clean", "core.fsmonitor", "core.pager"]) git("config", key, "touch ran; exit 1");
  const diff = await ask();
  assert.equal(existsSync(join(cwd, "ran")), false);
  assert.deepEqual(diff.headCommits, [head]);
  assert.deepEqual(diff.source, { kind: "working-tree" });
  assert.deepEqual(diff.stats, { filesCount: 6, linesAdded: 4, linesRemoved: 2 });
  const byName = Object.fromEntries(diff.perFileStats.map((row) => [row.path, row]));
  assert.deepEqual(byName["alpha.ts"], { path: "alpha.ts", added: 2, removed: 1, isBinary: false, isUntracked: false, status: "modified", uncommittedStatus: "modified" });
  assert.equal(byName.gone.status, "removed");
  assert.equal(byName.staged.status, "added");
  assert.equal(byName.staged.isUntracked, false);
  assert.equal(byName.binary.isBinary, true);
  assert.equal(byName["new $(touch ran)"].isUntracked, true);
  const moved = byName["old => new name"];
  assert.deepEqual([moved.status, moved.previousPath, moved.newPath], ["renamed", "old", "new name"]);
  const hunks = Object.fromEntries(diff.hunks.map((row) => [row.path, row.hunks]));
  assert.deepEqual(hunks["alpha.ts"], [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: ["-one", "+seven", " two", "+three"] }]);
  assert.deepEqual(hunks.gone[0].lines, ["-deleted"]);
  assert.deepEqual(hunks["new $(touch ran)"][0].lines, ["+fresh"]);
  assert.equal(hunks.binary, undefined);
});

for (const ref of ["repo/head", "pr/head"]) test(`a clean repo checkout compares with ${ref} only until another edit`, async (t) => {
  const { git, put, head, commit, ask } = await checkout(t, {}, true);
  assert.deepEqual((await ask()).stats, { filesCount: 0, linesAdded: 0, linesRemoved: 0 });
  git("update-ref", "refs/" + ref, head);
  await put("alpha.ts", "committed\n");
  const tip = commit();
  const diff = await ask();
  assert.deepEqual(diff.source, { kind: "branch", baseBranch: ref, baseRef: head });
  assert.deepEqual(diff.headCommits, [tip, head]);
  assert.equal(diff.perFileStats[0].uncommittedStatus, "none");
  assert.deepEqual(diff.hunks[0].hunks[0].lines, ["+committed"]);
  await put("other", "new\n");
  const next = await ask();
  assert.deepEqual(next.source, { kind: "working-tree" });
  assert.deepEqual(next.perFileStats.map((row) => row.path), ["other"]);
  assert.equal(next.rootId, diff.rootId);
});

test("the diff cuts held values over both sides before capping, and withholds a private key's whole file", async (t) => {
  const { cwd, put } = await checkout(t, { old: "firstpart\nsecondpart\n" });
  await put("old", "firstpart\nchanged\n");
  await put("new", "firstpart\nsecondpart\n");
  await put("single", "safe held-value\n");
  await put("key", ["do not show", "-----BEGIN " + "PRIVATE KEY-----", "body", "-----END PRIVATE KEY-----", ""].join("\n"));
  await put("held-value.txt", "hidden path\n");
  const diff = await diffOf(shell(cwd), { redact: secretRedactor(["firstpart\nsecondpart", "held-value"]) })();
  assert.doesNotMatch(JSON.stringify(diff), /firstpart|secondpart|held-value|do not show|hidden path/);
  assert.ok(diff.restricted.includes("key"));
  assert.equal(diff.perFileStats.find((row) => row.path === "key").added, 4);
  assert.ok(!diff.hunks.some((row) => row.path === "key"));
  assert.deepEqual(diff.hunks.find((row) => row.path === "single").hunks[0].lines, ["+safe [redacted]"]);
});

test("a filter whose name holds an equals sign is not run either", async (t) => {
  const { git, put, cwd, ask } = await checkout(t, { ".gitattributes": "*.ts filter=a=b\n", "alpha.ts": "one\n" });
  git("config", "filter.a=b.clean", "touch ran; cat");
  git("config", "filter.a=b.required", "true");
  await put("alpha.ts", "two\n");
  assert.deepEqual((await ask()).hunks[0].hunks[0].lines, ["-one", "+two"]);
  assert.equal(existsSync(join(cwd, "ran")), false);
});

test("a run whose shell is held to reading keeps that policy's Git settings, and no filter runs", async (t) => {
  const { git, put, cwd } = await checkout(t, { ".gitattributes": "*.txt -diff\n*.ts filter=custom\n", "a.txt": "one\n", "b.ts": "one\n" });
  git("config", "filter.custom.clean", "touch ran; cat");
  git("config", "filter.custom.required", "true");
  for (const name of ["a.txt", "b.ts"]) await put(name, "two\n");
  const { hunks } = await diffOf(shell(cwd, policyEnv("read-only")))();
  assert.deepEqual(hunks.map(({ path, hunks: [one] }) => [path, one?.lines]), [["a.txt", ["-one", "+two"]], ["b.ts", ["-one", "+two"]]]);
  assert.equal(existsSync(join(cwd, "ran")), false);
});

test("a part of a private key or of a held value of several lines is not shown, whichever end was edited", async (t) => {
  const middle = Array.from({ length: 12 }, (_, i) => `held middle line number ${i}`);
  const value = ["held first line of many", ...middle, "held last line of many"].join("\n");
  const key = ["-----BEGIN " + "PRIVATE KEY-----", ...middle.map((line) => line.replaceAll(" ", "")), "-----END " + "PRIVATE KEY-----"].join("\n");
  const files = { "key-end": `${key}\nafter\n`, "value-start": `before\n${value}\n`, "value-end": `${value}\nafter\n`, plain: "one\n" };
  const { put, cwd } = await checkout(t, files);
  for (const [name, text] of Object.entries(files)) await put(name, text.replace(/before|after|one/, "changed"));
  const redact = secretRedactor([value]);
  const diff = await diffOf(shell(cwd), { redact, held: () => redact.heldValues() })();
  assert.deepEqual(diff.restricted.toSorted(), ["key-end", "value-end", "value-start"]);
  assert.deepEqual(diff.hunks.map((row) => row.path), ["plain"]);
  assert.doesNotMatch(JSON.stringify(diff), /held|PRIVATE/);
});

test("a line's control characters and direction signs are shown as signs, a tab as it is", async (t) => {
  const { put, ask } = await checkout(t);
  await put("signs", "a\tb\u001b[31mred\u0007 \u202eback \u009bc\r\n");
  assert.deepEqual((await ask()).hunks[0].hunks[0].lines, ["+a\tb␛[31mred␇ \ufffdback \ufffdc␍"]);
});

test("a file with more than 2,000 lines in which something is covered is not shown, and its lines are not read one by one", async (t) => {
  const { put, cwd } = await checkout(t);
  await put("long", "x held-value\n".repeat(5_000));
  let reads = 0;
  const cut = secretRedactor(["held-value"]);
  const diff = await diffOf(shell(cwd), { redact: (text) => (reads++, cut(text)) })();
  assert.deepEqual([diff.restricted, diff.hunks, diff.perFileStats[0].added], [["long"], [], 5_000]);
  assert.ok(reads < 10, `${reads} reads`);
});

test("another checkout in this one, or a new file gone before it is read, is left out of the diff and hides nothing else", async (t) => {
  const { git, put, cwd, head } = await checkout(t, { "alpha.ts": "one\n" });
  await mkdir(join(cwd, "inner"));
  const inner = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test.invalid", ...args], { cwd: join(cwd, "inner") });
  inner("init", "-q");
  await put("inner/other", "other\n");
  inner("add", "-A");
  inner("commit", "-qm", "other");
  await put("alpha.ts", "two\n");
  await put("gone", "gone\n");
  await put("new", "new\n");
  // Listed, then removed as its turn comes, before it is read.
  const hands = shell(cwd);
  const went = { exec: (command, ...rest) => {
    const removes = command.replace("\n    old=\n", '\n    old=\n    [ "$path" != gone ] || rm gone\n');
    assert.notEqual(removes, command);
    return hands.exec(removes, ...rest);
  } };
  const diff = await diffOf(went)();
  assert.deepEqual(diff.perFileStats.map((row) => row.path), ["alpha.ts", "new"]);
  assert.deepEqual(diff.omitted, { files: 0, exact: true });
  // With nothing else open, the commits are compared.
  git("update-ref", "refs/repo/head", head);
  git("add", "alpha.ts", "new");
  git("commit", "-qm", "edit");
  assert.deepEqual((await diffOf(hands)()).source, { kind: "branch", baseBranch: "repo/head", baseRef: head });
});

test("the diff accounts for files beyond 200", async (t) => {
  const { git, put, commit, head, ask } = await checkout(t);
  for (let i = 0; i < 203; i++) await put("file" + i, "new\n");
  const check = async (kind) => {
    const diff = await ask();
    assert.equal(diff.source.kind, kind);
    assert.equal(diff.perFileStats.length, 200);
    assert.deepEqual(diff.stats, { filesCount: 203, linesAdded: 200, linesRemoved: 0 });
    assert.deepEqual(diff.omitted, { files: 3, exact: true });
  };
  await check("working-tree");
  git("update-ref", "refs/repo/head", head);
  commit();
  await check("branch");
});

test("a name left out of a diff of 200 files counts as omitted only", async (t) => {
  const { put, ask } = await checkout(t);
  await put("a\nb", "new\n");
  for (let i = 0; i < 199; i++) await put("file" + i, "new\n");
  const diff = await ask();
  assert.equal(diff.perFileStats.length, 199);
  assert.deepEqual(diff.stats, { filesCount: 199, linesAdded: 199, linesRemoved: 0 });
  assert.deepEqual(diff.omitted, { files: 1, exact: true });
});

test("the diff caps lines per file and counts UTF-8 bytes across files", async (t) => {
  const { put, ask } = await checkout(t);
  await put("a", "line\n".repeat(2001));
  for (const path of ["b", "c"]) await put(path, "é".repeat(150_000) + "\n");
  const diff = await ask();
  assert.deepEqual(diff.lineCapped, ["a"]);
  assert.equal(diff.perFileStats.find((row) => row.path === "a").added, 2001);
  assert.equal(diff.hunks.find((row) => row.path === "a").hunks[0].lines.length, 2000);
  assert.deepEqual(diff.skippedLarge, ["c"]);
  assert.deepEqual(diff.hunks.map((row) => row.path), ["a", "b"]);
});

test("no diff outside a checkout or with no computer; a command that fails, is cut, takes too long or prints what is no diff is an error", async (t) => {
  const hands = shell(await scratch(t));
  assert.equal(await diffOf(hands, { there: () => false })(), undefined);
  assert.equal(hands.ran.length, 0);
  assert.equal(await diffOf(hands)(), undefined);
  let timeout, stopped;
  await assert.rejects(diffOf({ exec: async (_, options) => { timeout = options.timeoutS; return { exitCode: 1 }; } })());
  assert.equal(timeout, 10);
  await assert.rejects(diffOf({ exec: async () => ({ exitCode: 3, timedOut: true }) })());
  await assert.rejects(diffOf({ exec: async () => { throw new Error("gone"); } })());
  for (const data of ["no diff", "x".repeat((8 << 20) + 1)]) {
    await assert.rejects(diffOf({ exec: async (_, options) => { options.onOutput({ stream: "stdout", data }); return { exitCode: 0 }; } })());
  }
  const ask = diffOf({ exec: (_, options, signal) => ((stopped = signal), new Promise(() => {})) }, { diffMs: 20 });
  await assert.rejects(ask());
  assert.ok(stopped.aborted);
});
