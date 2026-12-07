// A run's process in a user namespace that maps no id onto root's (a run sandboxed in a user namespace of its own uid:
// that uid mapped to itself and nothing else) sees every file root holds as the overflow uid. The image's install of its harness is root's
// alone, so every owner check the process could make refuses it there; its runner, which sees the owners, took the look
// for the claim (runner/harness-look.ts). Where that look found the install root's alone and the process finds no id
// mapped onto root's in its own uid map, the process holds the install by every stat line but the owner
// (harness-install.ts heldWithoutOwners), and an exec-only program in it answers by its seal while it is that same file
// (the kernel's sealedExecOnly). Anything else is held as before.
//
// The install laid here has the shape of the image's npm installs (claude-agent's and Codex's): a lock, a package, and
// one exec-only program a check hashes by its seal (Codex's binary is one). These rows lay root's files, write
// /etc/agentrun/baked-harnesses and start processes in user namespaces: they run as root where
// AGENTRUN_TEST_WRITES_ETC=1 says the machine is a throwaway one (CI's runas job), and are skipped elsewhere. The
// runner's side and the run's side are the user sudo started this as (SUDO_UID), else 1000.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SERVE = fileURLToPath(new URL("..", import.meta.url));
const MODULE = process.env.HARNESS_INSTALL_MODULE ?? fileURLToPath(new URL("../dist/harness-install.js", import.meta.url));
const LOOK_MODULE = process.env.HARNESS_LOOK_MODULE ?? fileURLToPath(new URL("../dist/runner/harness-look.js", import.meta.url));
const install = await import(MODULE);
const ROOT_FILE = "/etc/agentrun/baked-harnesses";
const skip = process.getuid?.() === 0 && process.env.AGENTRUN_TEST_WRITES_ETC === "1" ? false : "lays root's files, writes /etc/agentrun and starts user namespaces: run as root on a throwaway machine with AGENTRUN_TEST_WRITES_ETC=1";
const RUNNER = Number(process.env.SUDO_UID ?? 1000);
const PACKAGE = "probe-harness";
const VERSION = "1.0.0";
const PINS = { version: VERSION, platform: "linux-x64" };
const PROGRAM = `node_modules/${PACKAGE}/bin/prog`;
const CLAIM = { runId: "run-userns", epoch: 2 };
const SEALED = "its files are not the ones its seal names";
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("not-a-program\n".repeat(64))]);

/** The probe's install laid and sealed as an image's build lays and seals it, as root, under a fresh folder at / (every
 *  folder above it root's), with the root file naming its root. */
async function fixture(t) {
  const top = mkdtempSync("/userns-");
  chmodSync(top, 0o755);
  t.after(() => {
    rmSync(top, { recursive: true, force: true });
    rmSync(ROOT_FILE, { force: true });
  });
  const locks = join(top, "locks");
  const root = join(top, "h");
  for (const dir of [locks, root]) mkdirSync(dir, { mode: 0o755 });
  writeFileSync(join(locks, "package.json"), JSON.stringify({ name: "probe", private: true, dependencies: { [PACKAGE]: VERSION } }));
  writeFileSync(join(locks, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } }, [`node_modules/${PACKAGE}`]: { version: VERSION, integrity: "sha512-probe" } } }));
  const entry = { id: "probe", label: "Probe", package: PACKAGE, lock: join(locks, "package-lock.json"), lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "ok")) ? undefined : `${PACKAGE}@${VERSION}`), execOnly: () => [PROGRAM] };
  const at = install.bakedDirOf(root, entry.id, PINS);
  const pkg = join(at, "node_modules", PACKAGE);
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "ok"), "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION }));
  writeFileSync(join(pkg, "index.js"), "export const probe = 1;\n");
  writeFileSync(join(at, PROGRAM), ELF, { mode: 0o755 });
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  copyFileSync(join(locks, "package.json"), join(at, "package.json"));
  await install.sealBake(entry, at, PINS);
  mkdirSync(dirname(ROOT_FILE), { recursive: true, mode: 0o755 });
  rmSync(ROOT_FILE, { force: true });
  writeFileSync(ROOT_FILE, `${root}\n`, { mode: 0o444 });
  chownSync(ROOT_FILE, 0, 0);
  return { top, root, at, entry, program: join(at, PROGRAM), file: join(pkg, "index.js") };
}

const ENTRY = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const entryOf = (lock) => ({ id: "probe", label: "Probe", package: "${PACKAGE}", lock, lacking: (at) => (existsSync(join(at, "node_modules", "${PACKAGE}", "ok")) ? undefined : "${PACKAGE}@${VERSION}"), execOnly: () => ["${PROGRAM}"] });
`;

const RUNNER_LOOK = `${ENTRY}
const [lookMod, lock, claimText] = process.argv.slice(1);
const { runnerHarnessLook } = await import(lookMod);
console.log(JSON.stringify(await runnerHarnessLook({ installs: entryOf(lock), pins: async () => (${JSON.stringify(PINS)}) }, JSON.parse(claimText), {})));
`;

const RUN_PROCESS = `${ENTRY}
import { lstatSync, readFileSync } from "node:fs";
import * as kernel from "@parcha/agentrun-kernel/host";
const [lookMod, lock, lookText, claimText, program] = process.argv.slice(1);
const { heldHarnessLook } = await import(lookMod);
const held = heldHarnessLook(JSON.parse(lookText), JSON.parse(claimText), entryOf(lock), ${JSON.stringify(PINS)}, {});
const sealed = kernel.sealedExecOnly(program, Object.assign(new Error("EACCES"), { code: "EACCES" }));
console.log(JSON.stringify({ found: held.found ?? null, sealed: sealed?.sha256 ?? null, rootUnmapped: kernel.rootUnmapped?.() ?? null, rootFileOwner: lstatSync("${ROOT_FILE}").uid, uidMap: readFileSync("/proc/self/uid_map", "utf8").trim() }));
`;

/** The runner's look for `claim`, taken as the runner's user (it sees the owners). */
function runnerLook(fx, claim = CLAIM) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", RUNNER_LOOK, LOOK_MODULE, fx.entry.lock, JSON.stringify(claim)], { cwd: SERVE, uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the runner's look failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** What a run's process makes of `look`, as the runner's user: in a user namespace that maps that uid alone (`userns`,
 *  as a sandbox maps a run's), or in the machine's own. */
function runProcess(fx, look, { userns = true, claim = CLAIM } = {}) {
  const node = [process.execPath, "--input-type=module", "-e", RUN_PROCESS, LOOK_MODULE, fx.entry.lock, JSON.stringify(look), JSON.stringify(claim), fx.program];
  const [command, ...args] = userns ? ["unshare", "--user", `--map-user=${RUNNER}`, `--map-group=${RUNNER}`, ...node] : node;
  const run = spawnSync(command, args, { cwd: SERVE, uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the run's process failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** `path`'s owner changed and put back as root: the same owner, mode, size and times, and only its change time moved. */
function chownedAndBack(path) {
  const was = lstatSync(path, { bigint: true });
  chownSync(path, 4242, 4242);
  chownSync(path, Number(was.uid), Number(was.gid));
  const now = lstatSync(path, { bigint: true });
  assert.deepEqual([now.ino, now.uid, now.gid, now.mode, now.size, now.mtimeNs], [was.ino, was.uid, was.gid, was.mode, was.size, was.mtimeNs], "the same file, owner, mode, size and modification time");
  assert.notEqual(now.ctimeNs, was.ctimeNs, "its change time moved");
}

test("the uid map's signal: true only where a map was read and none of its lines maps an id onto root's", async () => {
  const { rootUnmapped } = await import("@parcha/agentrun-kernel/host");
  assert.equal(typeof rootUnmapped, "function", "the kernel's rootUnmapped");
  for (const [map, want] of [
    ["1001 1001 1\n", true],
    ["0 1001 1\n", true],
    ["         0       1001          1\n", true],
    ["0 0 4294967295\n", false],
    ["1001 1001 1\n0 0 1\n", false],
    ["1000 0 1\n", false],
    ["", false],
    ["\n\n", false],
    ["1001 1001\n", false],
    ["1001 x 1\n", false],
    ["1001 1001 0\n", false],
  ]) assert.equal(rootUnmapped(map), want, JSON.stringify(map));
});

test("in a user namespace that maps no root, a run's process holds the install its runner found root's alone by every stat line but the owner, and answers its exec-only program by its seal", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = runnerLook(fx);
  assert.equal(look.baked?.at, fx.at, `the runner's look holds: ${JSON.stringify(look.baked)}`);
  const seen = runProcess(fx, look);
  t.diagnostic(`the run's process found ${JSON.stringify(seen)}`);
  assert.equal(look.baked.rootAlone, true, "the runner saw it root's alone");
  assert.match(look.baked.seal, /^\d+:\d+:\d+:\d+:\d+:\d+$/, "with its seal's stat line, no owner in it");
  assert.notEqual(seen.rootFileOwner, 0, `root's files are not root's to it (uid map: ${seen.uidMap})`);
  assert.deepEqual(seen.found, { at: fx.at }, "it takes the install");
  assert.equal(seen.rootUnmapped, true, `the process's uid map maps no root: ${seen.uidMap}`);
  assert.equal(seen.sealed, createHash("sha256").update(ELF).digest("hex"), "and the program's sha256 is its seal's");
});

test("without either signal the install is held as before: owners it can't see refuse it in the namespace, and outside one the owners are checked", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = runnerLook(fx);
  const { rootAlone, seal, ...without } = look.baked;
  assert.equal(rootAlone, true);
  const unsaid = runProcess(fx, { ...look, baked: without });
  assert.deepEqual(unsaid.found, { why: "the image's file naming its root is not root's alone, or names no one root" }, "no rootAlone from the runner: refused in the namespace");
  assert.equal(unsaid.sealed, null, "and its program has no seal answer");
  const outside = runProcess(fx, look, { userns: false });
  assert.equal(outside.rootUnmapped, false, `outside a namespace root is mapped: ${outside.uidMap}`);
  assert.deepEqual(outside.found, { at: fx.at }, "outside one it is held by its owners, as before");
});

test("an install whose entry is the runner's own is not root's alone: the runner says so, and the namespace's process refuses it", { skip }, async (t) => {
  const fx = await fixture(t);
  chownSync(fx.file, RUNNER, RUNNER);
  const look = runnerLook(fx);
  assert.equal(look.baked?.at, fx.at, "the runner still takes it (its own user's file)");
  assert.equal(look.baked.rootAlone, undefined, "but not as root's alone");
  assert.deepEqual(runProcess(fx, look).found, { why: "the image's file naming its root is not root's alone, or names no one root" });
});

test("a file chowned and put back since the runner's look is refused in the namespace: the owner is not compared, the change time is", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = runnerLook(fx);
  chownedAndBack(fx.file);
  const seen = runProcess(fx, look);
  assert.equal(seen.rootUnmapped, true);
  assert.deepEqual(seen.found, { why: SEALED });
  assert.equal(seen.sealed, null, "nothing held, so no seal answer");
});

test("the exec-only program chowned and put back since the runner's look is refused in the namespace", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = runnerLook(fx);
  chownedAndBack(fx.program);
  assert.deepEqual(runProcess(fx, look).found, { why: SEALED });
});

test("the seal chowned and put back since the runner's look is refused in the namespace: its line is the runner's or nothing", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = runnerLook(fx);
  chownedAndBack(install.bakedSealOf(fx.at));
  assert.deepEqual(runProcess(fx, look).found, { why: SEALED });
});
