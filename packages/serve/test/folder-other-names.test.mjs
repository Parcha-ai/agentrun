// The run's folder by its other names on its computer (folder-link.ts): a CLI harness tells its model the folder it runs in
// on the runner, so a shell command that writes below that path writes in the run's folder, where it is kept, and finds
// it there on the next computer. Real shells over a fake computer whose /workspace is a folder of this machine.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { linkScript } from "../dist/workspace/folder-link.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { answerText } from "../dist/workspace/executors.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { policyPrelude } from "../dist/bash-read-only.js";
import { boundTools } from "./background-tools-support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

/** A run's folder, and a runner's own path for it that this machine has not (`other`). */
function folders(t) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-names-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work");
  mkdirSync(root);
  return { dir, root, other: join(dir, "runner", "scratch", "it's one", "run-1") };
}

/** The run's hands on a new computer that mounts `root`: each command's text sees /workspace as `root`. `sent`: the
 *  programs it started. */
async function computerOver(root, options = {}) {
  const computer = realProcesses(fakeComputer(root), root);
  const start = computer.overrides["process.start"];
  const sent = [];
  computer.overrides["process.start"] = (params) => (sent.push(params.argv), start({ ...params, argv: params.argv.map((arg) => arg.replaceAll("/workspace", root)) }));
  const run = await runHands(localWorkspace(root), { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx, ...options });
  return { run, sent, bash: async (command) => answerText(await run.executors.bash({ command }, {})) };
}

test("a file a command writes below the runner's path is in the run's folder, and a new computer's commands find it there", async (t) => {
  const { dir, root, other } = folders(t);
  const first = await computerOver(root, { aliases: [other] });
  await first.bash(`mkdir -p "${other}/chapters" && echo one > "${other}/chapters/1.txt" && cd "${other}" && echo two > 2.txt`);
  assert.equal(readFileSync(join(root, "chapters", "1.txt"), "utf8"), "one\n");
  assert.equal(readFileSync(join(root, "2.txt"), "utf8"), "two\n");
  assert.equal(readlinkSync(other), root);

  // The next computer has the folder, and nothing else of the first one's.
  rmSync(join(dir, "runner"), { recursive: true });
  const next = await computerOver(root, { aliases: [other] });
  assert.match(await next.bash(`cat "${other}/chapters/1.txt" "${other}/2.txt"`), /^one\ntwo\n/);
});

test("a command in the background finds the folder there too, though it is the computer's first", async (t) => {
  const { root, other } = folders(t);
  const { run, sent } = await computerOver(root, { aliases: [other] });
  const command = `echo three > "${other}/3.txt"`;
  await boundTools({ hands: run.hands }).find(({ name }) => name === "bash_background").call({ command }, { signal: new AbortController().signal, callId: "call-1" });
  for (let n = 0; n < 200 && !existsSync(join(root, "3.txt")); n++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(readFileSync(join(root, "3.txt"), "utf8"), "three\n");
  assert.deepEqual(sent.map((argv) => argv.slice(3)), [["agentrun-background", "1", command]], "it is listed as it was given");
});

test("several first commands at the same moment, one in the background: the folder holds what they wrote and nothing else", async (t) => {
  const { dir, root, other } = folders(t);
  const wanted = [];
  for (let round = 0; round < 12; round++) {
    const { run, bash } = await computerOver(root, { aliases: [other] });
    const names = [0, 1, 2, 3, 4].map((n) => `${round}-${n}.txt`);
    const [background, ...rest] = names;
    await Promise.all([
      boundTools({ hands: run.hands }).find(({ name }) => name === "bash_background").call({ command: `echo said > "${other}/${background}"` }, { signal: new AbortController().signal, callId: `call-${round}` }),
      ...rest.map((name) => bash(`echo said > "${other}/${name}"`)),
    ]);
    for (let n = 0; n < 200 && !existsSync(join(root, background)); n++) await new Promise((resolve) => setTimeout(resolve, 25));
    wanted.push(...names);
    assert.deepEqual(readdirSync(root).filter((name) => name !== ".agentrun").toSorted(), wanted.toSorted());
    assert.equal(readlinkSync(other), root);
    // The next round's computer has no link yet.
    rmSync(join(dir, "runner"), { recursive: true });
  }
});

test("what stands at that path already is left as it is: a folder, a file, a link to elsewhere", async (t) => {
  const { dir, root, other } = folders(t);
  const { bash } = await computerOver(root, { aliases: [other] });
  const parent = join(other, "..");

  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "own.txt"), "own");
  assert.match(await bash(`cat "${other}/own.txt"`), /^own/);
  assert.ok(lstatSync(other).isDirectory());
  assert.deepEqual(readdirSync(other), ["own.txt"]);

  rmSync(other, { recursive: true });
  writeFileSync(other, "a file");
  assert.match(await bash(`cat "${other}"`), /^a file/);
  assert.equal(readFileSync(other, "utf8"), "a file");

  // A command's own link: a command follows it, as it would without this; none of what is behind it is the run's.
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere);
  for (const to of [elsewhere, join(dir, "not-there")]) {
    rmSync(other);
    symlinkSync(to, other);
    await bash(`echo behind > "${other}/behind.txt"`).catch(() => undefined);
    assert.equal(readlinkSync(other), to);
  }
  assert.equal(readFileSync(join(elsewhere, "behind.txt"), "utf8"), "behind\n");
  assert.ok(!existsSync(join(root, "behind.txt")));
  assert.deepEqual(readdirSync(root).filter((name) => name !== ".agentrun"), [], "nothing of it is saved");
  assert.deepEqual(readdirSync(parent), ["run-1"]);
});

test("a path no folder can be made for changes nothing of a command, its output or its exit code", async (t) => {
  const { dir, root } = folders(t);
  writeFileSync(join(dir, "taken"), "");
  const { bash } = await computerOver(root, { aliases: [join(dir, "taken", "scratch", "run-1")] });
  assert.match(await bash("echo said; echo warned >&2"), /^said\nwarned/);
  assert.match(await bash("exit 3"), /exit(ed with)? code 3/i);
});

test("the link stands ahead of a bash policy's line, and is not made for the folder's own name or with no computer", async (t) => {
  const { root, other } = folders(t);
  const { bash, sent } = await computerOver(root, { aliases: [other], bashPolicy: "read-only" });
  await bash("true");
  assert.equal(sent.at(-1)[2], `${linkScript(other)}${policyPrelude("read-only")}exec 2>&1; true`);
  assert.equal(linkScript("/workspace"), "");
  const plain = await computerOver(root);
  await plain.bash("true");
  assert.equal(plain.sent.at(-1)[2], "exec 2>&1; true");
});
