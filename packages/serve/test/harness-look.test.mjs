// A run in a process of its own takes the image's install of its harness from its runner's look (runner/harness-look.ts):
// the runner checks the install against its seal (harness-install.ts bakedCheck: every file it can read hashed, only what
// changed since its last look read again), and the run's process holds it to that look by one walk of its stat lines,
// reading no file. A write, a file renamed over another, a chmod or a folder swapped in since the runner's look is refused
// in the process; a process handed no look, or another claim's, is refused; a file written while the runner reads it is
// refused at the runner.
//
// The image's root here is the environment's (AGENTRUN_BAKED_HARNESSES): these rows are skipped on a machine whose
// /etc/agentrun/baked-harnesses names one, which no environment moves. HARNESS_INSTALL_MODULE and HARNESS_LOOK_MODULE name
// other builds of harness-install.js and runner/harness-look.js (a mutant's) to run against.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const MODULE = process.env.HARNESS_INSTALL_MODULE ?? fileURLToPath(new URL("../dist/harness-install.js", import.meta.url));
const LOOK_MODULE = process.env.HARNESS_LOOK_MODULE ?? fileURLToPath(new URL("../dist/runner/harness-look.js", import.meta.url));
const install = await import(MODULE);
const looks = await import(LOOK_MODULE).catch((error) => ({ missing: error }));
const skip = existsSync("/etc/agentrun/baked-harnesses") ? "this machine's /etc/agentrun/baked-harnesses names the image's root, which no environment moves" : false;
const PACKAGE = "probe-harness";
const VERSION = "1.0.0";
const PINS = { version: VERSION, platform: "linux-x64" };
const CLAIM = { runId: "run-look", epoch: 3 };
const SEALED = "its files are not the ones its seal names";
const MODE_CHANGED = "Permissions changed after the image build sealed the install. The group or others can now write to 1 file or directory. A volume permission rewrite may have followed a link into the image.";
/** The fixture file's times, a whole second: utimes takes a time as a double, which puts a whole second back to the
 *  nanosecond (a time read with nanoseconds it rounds), so a test can put a file's modification time back exactly. */
const WHOLE = 1_700_000_000;

/** The runner's and the process's sides of the look, from LOOK_MODULE: a build without them fails here, by name. */
function sides() {
  assert.ok(!looks.missing, `runner/harness-look.js: ${looks.missing?.message}`);
  assert.equal(typeof looks.runnerHarnessLook, "function", "runner/harness-look.js runnerHarnessLook");
  assert.equal(typeof looks.heldHarnessLook, "function", "runner/harness-look.js heldHarnessLook");
  return looks;
}

/** The probe's install laid under `<top>/g/h` (the image's root, a folder above it of its own) as npmInstall lays it,
 *  sealed as an image's build seals it (sealBake), with `files` more files, a folder and a link inside it. */
async function fixture(t, files = 24) {
  const top = mkdtempSync(join(tmpdir(), "harness-look-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", top]);
    rmSync(top, { recursive: true, force: true });
  });
  const locks = join(top, "locks");
  const root = join(top, "g", "h");
  for (const dir of [locks, root]) mkdirSync(dir, { recursive: true, mode: 0o755 });
  writeFileSync(join(locks, "package.json"), JSON.stringify({ name: "probe", private: true, dependencies: { [PACKAGE]: VERSION } }));
  writeFileSync(join(locks, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } }, [`node_modules/${PACKAGE}`]: { version: VERSION, integrity: "sha512-probe" } } }));
  const entry = { id: "probe", label: "Probe", package: PACKAGE, lock: join(locks, "package-lock.json"), lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "ok")) ? undefined : `${PACKAGE}@${VERSION}`) };
  const at = install.bakedDirOf(root, entry.id, PINS);
  const pkg = join(at, "node_modules", PACKAGE);
  mkdirSync(join(pkg, "lib", "deep"), { recursive: true });
  writeFileSync(join(pkg, "ok"), "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION }));
  for (let index = 0; index < files; index += 1) writeFileSync(join(pkg, "lib", index % 2 ? "deep" : "", `part-${index}.js`), `export const part = ${index};\n`.repeat(40));
  symlinkSync("lib/part-0.js", join(pkg, "main.js"));
  utimesSync(join(pkg, "lib", "part-0.js"), WHOLE, WHOLE);
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  copyFileSync(join(locks, "package.json"), join(at, "package.json"));
  await install.sealBake(entry, at, PINS);
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  const harness = { installs: entry, pins: async () => PINS };
  return { top, root, at, pkg, entry, env, harness, file: join(pkg, "lib", "part-0.js") };
}

const CHECK = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const [mod, lookMod, lookText, lock, envText, claimText] = process.argv.slice(1);
const install = await import(mod);
const { heldHarnessLook } = await import(lookMod);
const entry = { id: "probe", label: "Probe", package: "${PACKAGE}", lock, lacking: (at) => (existsSync(join(at, "node_modules", "${PACKAGE}", "ok")) ? undefined : "${PACKAGE}@${VERSION}") };
const held = heldHarnessLook(lookText === "none" ? undefined : JSON.parse(lookText), JSON.parse(claimText), entry, ${JSON.stringify(PINS)}, JSON.parse(envText));
console.log(JSON.stringify({ found: held.found ?? null, vouch: held.vouch ?? null, hashed: install.treeProbe.hashed, walks: install.treeProbe.walks }));
`;

/** What a run's own process (a fresh one: nothing kept of any earlier look) makes of its runner's `look` for `claim`. */
function processCheck(fx, look, claim = CLAIM) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", CHECK, MODULE, LOOK_MODULE, look === undefined ? "none" : JSON.stringify(look), fx.entry.lock, JSON.stringify(fx.env), JSON.stringify(claim)], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the run's process failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** The runner's look for CLAIM, with how many files it read to hash. */
async function runnerLook(fx, claim = CLAIM) {
  const before = install.treeProbe.hashed;
  const look = await sides().runnerHarnessLook(fx.harness, claim, fx.env);
  return { look, hashed: install.treeProbe.hashed - before };
}

/** `path`'s times put back to the fixture's whole second until its change time is no longer `was`. The kernel stamps a
 *  change time from a coarse clock, so a set in the same tick as the last change (the fixture's seal, a write just
 *  before) leaves it as it was, and a look that trusts its stat would read nothing. */
async function moveChangeTime(path, was) {
  for (let tries = 0; tries < 1_000; tries += 1) {
    utimesSync(path, WHOLE, WHOLE);
    if (lstatSync(path, { bigint: true }).ctimeNs !== was) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(`${path}'s change time never moved`);
}

/** `path` written with `text` (the same size as before), its times put back to the fixture's whole second, to the
 *  nanosecond: its inode, size and modification time are as they were, and only its change time moved. */
async function rewriteKeepingTimes(path, text) {
  const was = lstatSync(path, { bigint: true });
  assert.equal(BigInt(Buffer.byteLength(text)), was.size, "the same size");
  writeFileSync(path, text);
  await moveChangeTime(path, was.ctimeNs);
  const now = lstatSync(path, { bigint: true });
  assert.deepEqual([now.ino, now.size, now.mtimeNs], [was.ino, was.size, was.mtimeNs], "the same inode, size and modification time");
  assert.notEqual(now.ctimeNs, was.ctimeNs, "its change time moved");
}

test("the runner checks the install against its seal once and reads only what changed after; the run's process reads no file of it, walks it once, and takes it", { skip }, async (t) => {
  const fx = await fixture(t);
  const first = await runnerLook(fx);
  assert.equal(first.look.claim.runId, CLAIM.runId);
  assert.equal(first.look.claim.epoch, CLAIM.epoch);
  assert.equal(first.look.baked?.at, fx.at, `the runner's look holds: ${JSON.stringify(first.look.baked)}`);
  assert.equal(first.look.baked.tree, JSON.parse(readFileSync(`${fx.at}.seal.json`, "utf8")).tree, "the tree its seal names");
  assert.match(first.look.baked.stat, /^[0-9a-f]{64}$/);
  const again = await runnerLook(fx);
  assert.equal(again.hashed, 0, "a second look reads no file that did not change");
  assert.deepEqual(again.look, first.look, "and finds the same");
  const seen = processCheck(fx, again.look);
  assert.deepEqual(seen.found, { at: fx.at }, "the run's process takes the install");
  assert.equal(seen.hashed, 0, "reading no file of it to hash");
  assert.equal(seen.walks, 1, "in one walk");
});

test("a same-size write since the runner's look, its modification time put back, is refused in the run's process: its change time moved", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  const text = readFileSync(fx.file, "utf8");
  await rewriteKeepingTimes(fx.file, text.replace("part = 0", "part = 9"));
  assert.deepEqual(processCheck(fx, look).found, { why: SEALED });
});

test("a file renamed over another since the runner's look (its bytes and times the same) is refused in the run's process: another inode", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  const was = lstatSync(fx.file, { bigint: true });
  const next = `${fx.file}.next`;
  copyFileSync(fx.file, next);
  utimesSync(next, WHOLE, WHOLE);
  renameSync(next, fx.file);
  const now = lstatSync(fx.file, { bigint: true });
  assert.deepEqual([now.size, now.mtimeNs, now.mode], [was.size, was.mtimeNs, was.mode], "the same size, modification time and mode");
  assert.notEqual(now.ino, was.ino, "another inode");
  assert.deepEqual(processCheck(fx, look).found, { why: SEALED });
});

test("the install's folder swapped for a copy of it since the runner's look is refused in the run's process", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  renameSync(fx.at, `${fx.at}-old`);
  cpSync(`${fx.at}-old`, fx.at, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const found = processCheck(fx, look).found;
  assert.ok(found && "why" in found, `refused: ${JSON.stringify(found)}`);
});

test("a folder above the install swapped since the runner's look, the install moved into it whole, is refused in the run's process", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  const was = lstatSync(fx.at, { bigint: true });
  const g = dirname(fx.root);
  renameSync(g, `${g}-old`);
  mkdirSync(g, { mode: 0o755 });
  renameSync(join(`${g}-old`, "h"), fx.root);
  const now = lstatSync(fx.at, { bigint: true });
  assert.deepEqual([now.ino, now.ctimeNs], [was.ino, was.ctimeNs], "the install's own folder is the one looked at, unchanged");
  assert.deepEqual(processCheck(fx, look).found, { why: "it or a folder above it is not the one its runner looked at" });
});

test("a file made group-writable since the runner's look is refused in the run's process, as not held alone", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  chmodSync(fx.file, 0o664);
  assert.deepEqual(processCheck(fx, look).found, { why: MODE_CHANGED });
});

test("a write between two claims on one runner: the second claim's look is refused at the runner, reading only the file that changed", { skip }, async (t) => {
  const fx = await fixture(t);
  assert.ok((await runnerLook(fx)).look.baked?.at, "the first claim's look holds");
  const text = readFileSync(fx.file, "utf8");
  writeFileSync(fx.file, text.replace("part = 0", "part = 8"));
  const second = await runnerLook(fx, { ...CLAIM, epoch: CLAIM.epoch + 1 });
  assert.deepEqual(second.look.baked, { why: SEALED });
  assert.equal(second.hashed, 1, "only the file that changed is read again");
});

test("an install changed before the runner's first look is refused at the runner: no look of it is handed on", { skip }, async (t) => {
  const fx = await fixture(t);
  writeFileSync(fx.file, "export const part = 'other';\n");
  const { look } = await runnerLook(fx);
  assert.deepEqual(look.baked, { why: SEALED });
  assert.equal(look.vouch, undefined);
});

test("a write landing while the runner reads a file is refused at the runner: no digest is paired with a stat line taken after a read of other bytes", { skip }, async (t) => {
  const fx = await fixture(t);
  const text = readFileSync(fx.file, "utf8");
  // Its times set again as they were: its bytes the seal's, its change time new, so the runner's look reads it.
  await moveChangeTime(fx.file, lstatSync(fx.file, { bigint: true }).ctimeNs);
  let landed = false;
  install.treeProbe.afterRead = (path) => {
    if (path !== fx.file || landed) return;
    landed = true;
    // Same size, other bytes: the read above was of the sealed bytes, which the file no longer holds.
    writeFileSync(path, text.replace("part = 0", "part = 7"));
  };
  t.after(() => (install.treeProbe.afterRead = undefined));
  const { look } = await runnerLook(fx);
  assert.ok(landed, "the write landed mid-hash");
  assert.deepEqual(look.baked, { why: "a file in it changed while it was read" });
  install.treeProbe.afterRead = undefined;
  // Looked at again, it is read again (nothing of the first read was kept), and its bytes are not the seal's.
  const again = await runnerLook(fx);
  assert.deepEqual(again.look.baked, { why: SEALED });
});

test("a run's process handed no look, a look for another claim, or a look at another install is refused, saying so", { skip }, async (t) => {
  const fx = await fixture(t);
  const { look } = await runnerLook(fx);
  assert.deepEqual(processCheck(fx, undefined).found, { why: "its runner handed this run's process no look at it" });
  assert.deepEqual(processCheck(fx, look, { ...CLAIM, runId: "run-other" }).found, { why: "its runner's look at it was taken for another claim" });
  assert.deepEqual(processCheck(fx, look, { ...CLAIM, epoch: CLAIM.epoch + 1 }).found, { why: "its runner's look at it was taken for another claim" });
  const other = { ...look, baked: { ...look.baked, at: join(fx.root, "probe@0.9.0-linux-x64") } };
  assert.deepEqual(processCheck(fx, other).found, { why: "its runner looked at another install than the one this image names" });
  // The look as handed: the process takes it.
  assert.deepEqual(processCheck(fx, look).found, { at: fx.at });
});

test("the runner's pass of the harness's binary rides with a look that holds, and the run's process keeps it only then", { skip }, async (t) => {
  const fx = await fixture(t);
  const vouched = [];
  const harness = { ...fx.harness, vouch: async (root) => (vouched.push(root), `vouch-of-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`) };
  const look = await sides().runnerHarnessLook(harness, CLAIM, fx.env);
  assert.deepEqual(vouched, [fx.at], "asked of the install the look found");
  assert.match(look.vouch, /^vouch-of-/);
  assert.equal(processCheck(fx, look).vouch, look.vouch);
  await rewriteKeepingTimes(fx.file, readFileSync(fx.file, "utf8").replace("part = 0", "part = 6"));
  assert.equal(processCheck(fx, look).vouch, null, "a look that no longer holds hands on no pass");
  const refused = await sides().runnerHarnessLook(harness, { ...CLAIM, epoch: 9 }, fx.env);
  assert.equal(refused.vouch, undefined, "a look the runner refuses asks for no pass");
  assert.equal(vouched.length, 1);
});

// ---- claude-agent's CLI: the runner's pass, kept by the run's process -----------------------------------------------

const ADAPTERS = fileURLToPath(new URL("../dist/adapters.js", import.meta.url));
const { HarnessUnavailable } = await import("../dist/provider.js");
const NEEDS = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
const KEYED = { ANTHROPIC_API_KEY: `not-a-secret-${"k"}`, AGENTRUN_SERVE_DATA: "/d" };

/** A CLI laid where an install at `root` holds it for this platform, counting its runs, saying the pinned version (or
 *  exiting 3 when `fails`), with pins of its own bytes. */
function layCli(root, platform, { fails = false } = {}) {
  const path = join(root, "node_modules", "@anthropic-ai", `claude-agent-sdk-${platform}`, "claude");
  mkdirSync(dirname(path), { recursive: true });
  const runs = join(root, "runs");
  writeFileSync(runs, "");
  const text = `#!/bin/sh\necho run >> '${runs}'\n${fails ? "exit 3" : 'echo "2.1.286 (Claude Code)"'}\n`;
  writeFileSync(path, text, { mode: 0o755 });
  return { path, runs: () => readFileSync(runs, "utf8").split("\n").filter(Boolean).length, pins: { sha256: createHash("sha256").update(text).digest("hex"), version: "2.1.286" } };
}

/** The claude-agent package as claudeOf loads it, its CLI checked against `pins` (a test CLI's), its adapter's own check
 *  of the CLI (verifyClaudeAgent's, as it is made) run as the package runs it. */
const pinnedTo = (real, pins) => async () => ({
  ...real,
  claudeAgentCliVouch: (path) => real.claudeAgentCliVouch(path, pins),
  keepClaudeAgentCliVouch: (path, vouch) => real.keepClaudeAgentCliVouch(path, vouch, pins),
  verifyClaudeAgentCliAsync: (path) => real.verifyClaudeAgentCliAsync(path, pins),
  claudeAgentAdapter: (options) => {
    const cli = real.verifyClaudeAgentCli(options.cliPath, pins);
    if (cli instanceof Error) throw cli;
    return { id: "claude-agent" };
  },
});

test("claude-agent's adapter keeps the claim's pass of its CLI before its own check of it, and keeps none it was not handed", async () => {
  const { claudeOf } = await import(ADAPTERS);
  const real = await import("@parcha/agentrun-harness-claude");
  const calls = [];
  const load = async () => ({ ...real, keepClaudeAgentCliVouch: (path, vouch) => (calls.push(["keep", path, vouch]), true), verifyClaudeAgentCliAsync: async (path) => (calls.push(["verify", path]), { path }), claudeAgentAdapter: () => ({ id: "claude-agent" }) });
  const sdk = async (version) => ({ sdk: { query() {} }, sdkVersion: version, cliPath: "/nowhere/claude", mcp: { server: {}, types: {} } });
  await claudeOf(KEYED, { ...NEEDS, cliVouch: "pass-of-the-runner" }, load, sdk);
  assert.deepEqual(calls, [["keep", "/nowhere/claude", "pass-of-the-runner"], ["verify", "/nowhere/claude"]]);
  calls.length = 0;
  await claudeOf(KEYED, NEEDS, load, sdk);
  assert.deepEqual(calls, [["verify", "/nowhere/claude"]]);
});

test("a CLI that fails --version at the runner's check: the runner vouches for nothing, and the claim is refused in the words it always was", async (t) => {
  const { claudeCliVouch, claudeOf } = await import(ADAPTERS);
  const real = await import("@parcha/agentrun-harness-claude");
  const root = mkdtempSync(join(tmpdir(), "harness-look-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bad = layCli(root, real.claudeAgentPlatform(), { fails: true });
  const load = pinnedTo(real, bad.pins);
  assert.equal(typeof claudeCliVouch, "function", "adapters.js claudeCliVouch");
  const vouch = await claudeCliVouch(root, load);
  assert.equal(vouch, undefined, "no pass of a CLI that failed");
  assert.equal(bad.runs(), 1, "the runner ran its --version");
  const sdk = async (version) => ({ sdk: { query() {} }, sdkVersion: version, cliPath: bad.path, mcp: { server: {}, types: {} } });
  await assert.rejects(claudeOf(KEYED, { ...NEEDS, ...(vouch ? { cliVouch: vouch } : {}) }, load, sdk), (error) => {
    assert.ok(error instanceof HarnessUnavailable, String(error));
    assert.match(error.message, new RegExp(`^agentrun-harness-claude: the Claude Agent CLI at ${bad.path} is not the pinned build: its cli version is unreadable \\([\\s\\S]*\\), not 2\\.1\\.286\\. Install @anthropic-ai/claude-agent-sdk@\\S+ again with: `));
    return true;
  });
  // A CLI that passes is vouched for once, and the claim made with that pass runs no --version of its own.
  const good = layCli(mkdtempSync(join(root, "good-")), real.claudeAgentPlatform());
  const passLoad = pinnedTo(real, good.pins);
  const pass = await claudeCliVouch(dirname(dirname(dirname(dirname(good.path)))), passLoad);
  assert.equal(typeof pass, "string");
  assert.equal(good.runs(), 1);
  await claudeOf(KEYED, { ...NEEDS, cliVouch: pass }, passLoad, async (version) => ({ sdk: { query() {} }, sdkVersion: version, cliPath: good.path, mcp: { server: {}, types: {} } }));
  assert.equal(good.runs(), 1);
});
