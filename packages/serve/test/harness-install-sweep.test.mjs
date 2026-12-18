// What a first-use install (harness-install.ts npmInstall) does with what it cannot remove. Removing an earlier install's
// leftovers, and the install it replaces, is housekeeping: the new install works in a fresh directory of its own, so
//   - a leftover beside the install that cannot be removed now (one an orphaned npm of a crashed server still writes
//     into, or one with a folder that can't be read) never fails the install: it stays for a later sweep;
//   - the install it replaces, gone aside once the new one is in place, never fails the install when it can't be removed;
//   - a failed install's own staging that can't be removed never hides why it failed;
//   - a leftover the install could not remove is swept by the next look at the installed harness (HarnessInstall's
//     needed or ensure, a server's start), once nothing writes into it: no install runs again until the pin changes, so
//     only that look makes the later sweep come. Never while another process holds the install.
// npm here is a script of the test's (npm_execpath), which writes the package into the staging directory it is given.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgentExecutable } from "@parcha/agentrun-harness-claude";
import { scratch, serve } from "./support.mjs";

const { cleanInstallLinks, HarnessInstall, installHoldOf, npmInstall, pidNamespace, processIdentity, releaseHold, takeHold } = await import("../dist/harness-install.js");

const PACKAGE = "probe-harness";
const VERSION = "1.0.0";
// A folder its owner can't read stops nothing for root: those cases need another user.
const root = process.getuid?.() === 0 && "run as root, every folder can be read";

/** Every folder under `dir` made readable and writable again, so the test's own cleanup removes it. */
function unlock(dir) {
  const walk = (path) => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return;
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
}

/** A scratch directory with the install's lock and package.json, an npm script that installs (or fails, saying why, and
 *  leaves a folder it can't read in its staging), and the entry an install checks: the package's file in place. */
function setup(t, name) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `harness-install-sweep-${name}-`));
  t.after(() => (unlock(dir), rmSync(dir, { recursive: true, force: true })));
  const locks = join(dir, "locks");
  mkdirSync(locks);
  writeFileSync(join(locks, "package.json"), JSON.stringify({ name: "harness", private: true, dependencies: { [PACKAGE]: VERSION } }));
  const lock = join(locks, "package-lock.json");
  writeFileSync(lock, JSON.stringify({ name: "harness", lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } } } }));
  const npm = (file, body) => {
    const path = join(dir, file);
    writeFileSync(path, `const fs = require("node:fs"); const path = require("node:path");
const staging = process.argv[process.argv.indexOf("--prefix") + 1];
${body}`);
    return path;
  };
  const installs = npm("npm-installs.js", `const home = path.join(staging, "node_modules", ${JSON.stringify(PACKAGE)});
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "package.json"), JSON.stringify({ name: ${JSON.stringify(PACKAGE)}, version: ${JSON.stringify(VERSION)} }));`);
  const fails = npm("npm-fails.js", `const locked = path.join(staging, "node_modules", "half-written");
fs.mkdirSync(path.join(locked, "inside"), { recursive: true });
fs.chmodSync(locked, 0o300);
console.error("npm error 404 the registry has no such tarball");
process.exit(1);`);
  const entry = {
    id: "probe",
    label: "Probe",
    package: PACKAGE,
    lock,
    lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "package.json")) ? undefined : `${PACKAGE}'s package.json`),
  };
  const harnesses = join(dir, "data", "harnesses");
  mkdirSync(harnesses, { recursive: true });
  return { dir, entry, install: join(harnesses, "probe"), harnesses, env: (script) => ({ PATH: process.env.PATH, npm_execpath: script }), installs, fails };
}

const installed = (install) => JSON.parse(readFileSync(join(install, "node_modules", PACKAGE, "package.json"), "utf8")).version;

test("a leftover beside the install that an orphaned npm still writes into never fails the install: it goes on in its own fresh directory", { timeout: 60_000 }, async (t) => {
  const { entry, install, harnesses, env, installs } = setup(t, "writer");
  // A crashed server's npm, orphaned: it keeps writing into its own staging directory beside the install while the next
  // server's install sweeps that directory (a few files each millisecond, as npm unpacking tarballs does).
  const leftover = join(harnesses, ".probe-crashed");
  mkdirSync(leftover);
  for (let i = 0; i < 2_000; i++) writeFileSync(join(leftover, `early-${i}`), "");
  const writer = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const dir = process.env.SWEEP_WRITER_DIR;
let i = 0;
const parent = process.ppid;
// This test's own writer ends with the test process, whatever ends it.
setInterval(() => { if (process.ppid !== parent) process.exit(0); for (let k = 0; k < 3; k++) try { fs.writeFileSync(dir + "/late-" + i++, ""); } catch {} }, 1);
process.stdout.write("writing\\n");`], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, SWEEP_WRITER_DIR: leftover } });
  t.after(() => writer.kill("SIGKILL"));
  const gone = new Promise((resolve) => writer.once("exit", resolve));
  t.after(() => gone);
  await new Promise((resolve) => writer.stdout.once("data", resolve));
  await npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(installs) });
  assert.equal(installed(install), VERSION, "the harness is in place");
  writer.kill("SIGKILL");
  await gone;
});

test("an install in place is readable by every user and writable by none, its top folder (made as its staging, its owner's alone) too: a run's process of a user of its own loads it", async (t) => {
  const { entry, install, env, installs } = setup(t, "shared");
  await npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(installs) });
  const mode = (path) => statSync(path).mode & 0o777;
  assert.equal(mode(install), 0o555, "its top folder");
  assert.equal(mode(join(install, "node_modules", PACKAGE)), 0o555, "a folder under it");
  assert.equal(mode(join(install, "node_modules", PACKAGE, "package.json")), 0o444, "a file under it");
});

test("a leftover beside the install that can't be removed now never fails the install, and stays for a later sweep", { skip: root }, async (t) => {
  const { entry, install, harnesses, env, installs } = setup(t, "unreadable");
  // An earlier install cut short, with a folder in it that can't be read: the sweep can't walk or remove it.
  const leftover = join(harnesses, ".probe-cut-short");
  mkdirSync(join(leftover, "node_modules", "locked", "inside"), { recursive: true });
  chmodSync(join(leftover, "node_modules", "locked"), 0o300);
  // And one that can: it goes.
  const removable = join(harnesses, ".probe-removable");
  mkdirSync(join(removable, "node_modules"), { recursive: true });
  await npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(installs) });
  assert.equal(installed(install), VERSION, "the harness is in place");
  assert.equal(existsSync(removable), false, "a leftover that can be removed is");
  assert.equal(existsSync(leftover), true, "the one that can't stays, for a later sweep");
  assert.deepEqual(readdirSync(harnesses).sort(), [".probe-cut-short", "probe"], "nothing else is left beside the install");
});

test("the install it replaces, which can't be removed once the new one is in place, never fails the install", { skip: root }, async (t) => {
  const { entry, install, harnesses, env, installs } = setup(t, "old");
  // What was there: an install by hand, with a folder in it that can't be read.
  mkdirSync(join(install, "node_modules", "locked", "inside"), { recursive: true });
  chmodSync(join(install, "node_modules", "locked"), 0o300);
  await npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(installs) });
  assert.equal(installed(install), VERSION, "the new harness is in place");
  assert.equal(existsSync(join(install, "node_modules", "locked")), false, "the old one is out of the way");
  const aside = readdirSync(harnesses).filter((name) => name !== "probe");
  assert.equal(aside.length, 1, `the old one stays aside, for a later sweep: ${aside}`);
  assert.match(aside[0], /^\.probe-.+-old$/);
});

test("a failed install whose staging can't be removed says why npm failed, never why the staging stayed", { skip: root }, async (t) => {
  const { entry, install, env, fails } = setup(t, "hidden");
  await assert.rejects(npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(fails) }), (error) => {
    assert.equal(error.code, "HARNESS_NOT_INSTALLED");
    assert.match(error.message, /npm exited 1: npm error 404 the registry has no such tarball/, error.message);
    return true;
  });
  assert.equal(existsSync(install), false, "nothing in place");
});

// ---- the later sweep: the next look at the installed harness ------------------------------------------------------------

const PINS = { version: VERSION, platform: "any" };
/** A server's installer of the test's harness into `install`, by npmInstall with the test's npm. */
const installer = (entry, install, env) => new HarnessInstall(entry, install, async () => PINS, (entry, dir, pins, signal) => npmInstall(entry, dir, pins, { signal, env }));

/** Resolves once `done()` is true; the bound caps the wait, it never orders anything. */
const until = async (done, what, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A crashed server's npm, orphaned, writing into its staging directory `dir` (a few files each millisecond, the
 *  directory made again when it is gone, as npm unpacking tarballs does), until `stop()`. */
async function orphanedNpm(t, dir) {
  const writer = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const dir = process.env.SWEEP_WRITER_DIR;
let i = 0;
const parent = process.ppid;
// This test's own writer ends with the test process, whatever ends it.
setInterval(() => { if (process.ppid !== parent) process.exit(0); try { fs.mkdirSync(dir, { recursive: true }); for (let k = 0; k < 3; k++) fs.writeFileSync(dir + "/late-" + i++, ""); } catch {} }, 1);
process.stdout.write("writing\\n");`], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, SWEEP_WRITER_DIR: dir } });
  const gone = new Promise((resolve) => writer.once("exit", resolve));
  t.after(() => (writer.kill("SIGKILL"), gone));
  await new Promise((resolve) => writer.stdout.once("data", resolve));
  return { stop: () => (writer.kill("SIGKILL"), gone) };
}

test("a leftover the install could not remove, its orphaned npm still writing, is swept by a later look at the installed harness once that npm has stopped", { timeout: 60_000 }, async (t) => {
  const { entry, install, harnesses, env, installs } = setup(t, "later");
  const leftover = join(harnesses, ".probe-crashed");
  mkdirSync(leftover);
  for (let i = 0; i < 2_000; i++) writeFileSync(join(leftover, `early-${i}`), "");
  const npm = await orphanedNpm(t, leftover);
  const first = installer(entry, install, env(installs));
  t.after(() => first.stop());
  await first.ensure();
  assert.equal(installed(install), VERSION, "the harness is in place");
  await npm.stop();
  assert.ok(existsSync(leftover), "the leftover is still there: its npm wrote on through the install's sweep");
  // No install runs again (the harness is in); the next server on this data looks at it.
  const later = installer(entry, install, env(installs));
  t.after(() => later.stop());
  assert.equal(await later.needed(), false, "installed: no run waits");
  await until(() => !existsSync(leftover), "the leftover gone after the later look");
  assert.deepEqual(readdirSync(harnesses), ["probe"], "nothing is left beside the install");
});

test("a leftover is never swept while another process holds the install; once it lets go, the next look sweeps it", { timeout: 60_000 }, async (t) => {
  const { entry, install, harnesses, env, installs } = setup(t, "held");
  await npmInstall(entry, install, PINS, { env: env(installs) });
  // Another process's install under way: its hold (its pid alive) and its staging directory beside the install.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const otherGone = new Promise((resolve) => other.once("exit", resolve));
  t.after(() => (other.kill("SIGKILL"), otherGone));
  await new Promise((resolve) => other.once("spawn", resolve));
  const [identity, pidns] = [processIdentity(other.pid), pidNamespace()];
  writeFileSync(installHoldOf(install), JSON.stringify({ host: hostname(), ...(pidns ? { pidns } : {}), pid: other.pid, ...(identity ? { identity } : {}), startedAt: Date.now(), token: "other" }));
  const staging = join(harnesses, ".probe-other");
  mkdirSync(join(staging, "node_modules"), { recursive: true });
  for (const [how, look] of [["needed", (one) => one.needed()], ["ensure", (one) => one.ensure()]]) {
    const one = installer(entry, install, env(installs));
    await look(one);
    // Its close waits for any sweep it started.
    await one.stop();
    assert.ok(existsSync(staging), `${how}: the other install's staging stays while it holds the install`);
  }
  await releaseHold(install, "other");
  const later = installer(entry, install, env(installs));
  t.after(() => later.stop());
  await later.ensure();
  await until(() => !existsSync(staging), "the leftover gone after the look once the hold was let go");
  assert.deepEqual(readdirSync(harnesses), ["probe"], "nothing is left beside the install");
});

test("a server's start sweeps what an earlier install left beside a harness it finds installed", { timeout: 120_000, skip: !claudeAgentExecutable() && "no Claude Code CLI here to install" }, async (t) => {
  const first = await serve(t, { harnesses: true, runner: false });
  await first.stop();
  // What a crashed server's install left beside Claude Code, which that npm went on writing after the next install.
  const leftover = join(first.data, "harnesses", ".claude-agent-crashed");
  mkdirSync(join(leftover, "node_modules"), { recursive: true });
  writeFileSync(join(leftover, "node_modules", "half-written"), "");
  await serve(t, { data: first.data, runner: false });
  await until(() => !existsSync(leftover), "the leftover gone after the server's start");
});

test("startup retries a busy hold and a failed unlink, then confirms only links are gone", { skip: root }, async (t) => {
  const data = await scratch(t);
  const parent = join(data, "harnesses");
  const dir = join(parent, "codex");
  const real = join(parent, "claude-agent");
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "keep"), "installed");
  const before = lstatSync(real, { bigint: true });
  symlinkSync(join(data, "gone"), dir);
  const token = await takeHold(dir);
  assert.ok(token);
  const lines = [];
  const server = await serve(t, { data, runner: false, log: (line) => lines.push(line) });
  const seen = (event) => lines.some((line) => line.includes("harness=codex") && line.includes(event));
  await until(() => seen("reason=busy"), "pending on the install hold");
  assert.ok(lstatSync(dir).isSymbolicLink());
  assert.ok(!seen("event=harness_links_clean "));
  chmodSync(parent, 0o555);
  try {
    await releaseHold(dir, token);
    await until(() => seen("reason=EACCES"), "unlink failure is visible");
    assert.ok(lstatSync(dir).isSymbolicLink());
    assert.ok(!seen("event=harness_links_clean "));
  } finally {
    chmodSync(parent, 0o755);
  }
  await until(() => seen("event=harness_links_clean "), "cleanup confirmed");
  await server.stop();
  assert.equal(lstatSync(dir, { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(installHoldOf(dir)), false);
  assert.deepEqual(lstatSync(real, { bigint: true }), before);
  assert.equal(readFileSync(join(real, "keep"), "utf8"), "installed");
  assert.ok(!lines.some((line) => line.includes("event=harness_links_") && line.includes(data)));
});

/** Fail only the operation on the published hold, never the installer's draft beside it. */
function failRelease(t, hold, method, times = 1) {
  const original = fs.promises[method];
  let attempts = 0;
  const spy = t.mock.method(fs.promises, method, async (path, ...args) => {
    if (path === hold && ++attempts <= times) throw Object.assign(new Error("hold unavailable"), { code: "EIO" });
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return () => attempts;
}

for (const method of ["readFile", "rm"]) {
  test(`cleanup retries a failed hold ${method} before reporting clean or taking another hold`, async (t) => {
    const dir = join(await scratch(t), "harnesses", "codex");
    const hold = installHoldOf(dir);
    failRelease(t, hold, method);
    const reports = [];
    const stop = new AbortController();
    await cleanInstallLinks(dir, stop.signal, (reason) => {
      reports.push([reason, existsSync(hold)]);
      if (reports.length === 2) stop.abort();
    });
    assert.deepEqual(reports, [["EIO", true], [undefined, false]]);
    const next = await takeHold(dir);
    assert.ok(next, "another installer takes the hold");
    await releaseHold(dir, next);
  });
}

test("a hold replaced during a release retry belongs to the next installer", async (t) => {
  const dir = join(await scratch(t), "harnesses", "codex");
  const hold = installHoldOf(dir);
  failRelease(t, hold, "rm");
  const stop = new AbortController();
  const reports = [];
  await cleanInstallLinks(dir, stop.signal, (reason) => {
    reports.push(reason);
    if (reports.length === 1) writeFileSync(hold, JSON.stringify({ ...JSON.parse(readFileSync(hold, "utf8")), token: "other" }));
    else stop.abort();
  });
  assert.deepEqual(reports, ["EIO", "busy"]);
  assert.equal(JSON.parse(readFileSync(hold, "utf8")).token, "other");
});

test("shutdown makes one last release attempt even if the hold stays unreadable", { timeout: 5_000 }, async (t) => {
  const dir = join(await scratch(t), "harnesses", "codex");
  const hold = installHoldOf(dir);
  const attempts = failRelease(t, hold, "readFile", Infinity);
  const stop = new AbortController();
  const reports = [];
  await cleanInstallLinks(dir, stop.signal, (reason) => { reports.push(reason); stop.abort(); });
  assert.deepEqual(reports, ["EIO"]);
  assert.equal(attempts(), 2);
  assert.ok(existsSync(hold));
});

test("a linked harnesses parent stays pending until shutdown, with no writes through it", async (t) => {
  const data = await scratch(t);
  const elsewhere = await scratch(t);
  const link = join(elsewhere, "codex");
  symlinkSync(join(data, "gone"), link);
  symlinkSync(elsewhere, join(data, "harnesses"));
  const lines = [];
  const server = await serve(t, { data, runner: false, log: (line) => lines.push(line) });
  await until(() => lines.some((line) => line.includes("event=harness_links_pending ") && line.includes("reason=unsafe_parent")), "unsafe parent refused");
  await server.stop();
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(!lines.some((line) => line.includes("event=harness_links_clean ")));
});

test("startup checks again under the hold when another link appears during cleanup", async (t) => {
  const data = await scratch(t);
  const parent = join(data, "harnesses");
  const dir = join(parent, "codex");
  const late = join(parent, `.codex-link-${randomUUID()}`);
  const real = join(parent, `.codex-link-${randomUUID()}`);
  mkdirSync(real, { recursive: true });
  symlinkSync(join(data, "gone"), dir);
  const unrelated = join(parent, ".codex-link-not-an-install");
  symlinkSync(join(data, "gone"), unrelated);
  const unlink = fs.unlinkSync;
  const held = [];
  const spy = t.mock.method(fs, "unlinkSync", (path) => {
    if (path === dir || path === late) held.push(existsSync(installHoldOf(dir)));
    unlink(path);
    if (path === dir) symlinkSync(join(data, "gone"), late);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const lines = [];
  const server = await serve(t, { data, runner: false, log: (line) => {
    if (line.includes("harness=codex") && line.includes("event=harness_links_")) lines.push(line);
  } });
  await until(() => lines.some((line) => line.includes("event=harness_links_clean ")), "second scan and retry");
  await server.stop();
  assert.match(lines[0], /reason=links_remain/);
  assert.deepEqual(held, [true, true]);
  assert.equal(lstatSync(late, { throwIfNoEntry: false }), undefined);
  assert.ok(lstatSync(real).isDirectory());
  assert.ok(lstatSync(unrelated).isSymbolicLink());
});

/** `fn` run with the process's umask `mask` (a regular Ubuntu user's default is 0o002, usergroups), then put back. */
async function underUmask(mask, fn) {
  const before = process.umask(mask);
  try {
    return await fn();
  } finally {
    process.umask(before);
  }
}

test("under a umask that leaves group write on (0o002), a first use's install and the harnesses folder it makes hold no group or other write", { timeout: 60_000 }, async (t) => {
  const { dir, entry, env, installs } = setup(t, "umask");
  const harnesses = join(dir, "fresh", "harnesses");
  const install = join(harnesses, "probe");
  await underUmask(0o002, () => npmInstall(entry, install, { version: VERSION, platform: "any" }, { env: env(installs) }));
  assert.equal(installed(install), VERSION);
  for (const at of [join(dir, "fresh"), harnesses, install, join(install, "node_modules")]) assert.equal(statSync(at).mode & 0o022, 0, `${at}: ${(statSync(at).mode & 0o777).toString(8)}`);
});

test("under a umask that leaves group write on (0o002), a server's first use on a data folder not yet made makes the data folder, the harnesses folder and the install with no group or other write", { timeout: 60_000 }, async (t) => {
  const { dir, entry, env, installs } = setup(t, "umask-claim");
  const data = join(dir, "fresh-data");
  const install = join(data, "harnesses", "probe");
  await underUmask(0o002, () => installer(entry, install, env(installs)).ensure());
  assert.equal(installed(install), VERSION);
  for (const at of [data, join(data, "harnesses"), install]) assert.equal(statSync(at).mode & 0o022, 0, `${at}: ${(statSync(at).mode & 0o777).toString(8)}`);
});
