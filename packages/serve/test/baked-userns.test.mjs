// A run's process started as a slot's uid in a user namespace of that uid alone (its uid map one line, `<uid> <uid> 1`)
// sees every file root holds as the overflow uid. The image's installs of its harnesses are root's alone, so every owner
// check the process could make refuses them there; its runner, which sees the owners, took the look for the claim
// (runner/harness-look.ts). Two signals, both positive and exact, let the process hold that look without owners: its
// runner's channel says it started the process as that uid (the look's slotUid, never the environment), and the process
// reads its uid map as exactly that one line. It then holds the install by every stat line of it but the owner,
// refusing in words that name the field that moved, and an exec-only program in it answers by its seal while it is that
// same file (the kernel's sealedExecOnly). Anything else is held as before.
//
// Two shapes of the image's installs: an npm install (claude-agent's and Codex's: a lock, a package, an exec-only
// program a check hashes by its seal, as Codex's binary check does) and an archive install (agy's: owner-installed, laid
// from a pinned archive, its one program exec-only), whose look the runner takes as an owned harness's. These rows lay
// root's files, write /etc/agentrun/baked-harnesses and start processes in user namespaces: they run as root where
// AGENTRUN_TEST_WRITES_ETC=1 says the machine is a throwaway one (CI's runas job), and are skipped elsewhere. The
// runner's side and the run's side are the user sudo started this as (SUDO_UID), else 1000.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const OWNED = { id: "probe-owned", version: "2.0.0", platform: "linux-x64", archive: "a".repeat(64), program: "bin/owned" };
const CLAIM = { runId: "run-userns", epoch: 2 };
const ROOT_REFUSED = "the image's file naming its root is not root's alone, or names no one root";
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("not-a-program\n".repeat(64))]);
const SHA = createHash("sha256").update(ELF).digest("hex");

/** A fresh folder at / (every folder above it root's), and the root file naming its `h` as the image's root. */
function rootOf(t) {
  const top = mkdtempSync("/userns-");
  chmodSync(top, 0o755);
  t.after(() => {
    rmSync(top, { recursive: true, force: true });
    rmSync(ROOT_FILE, { force: true });
  });
  const root = join(top, "h");
  mkdirSync(root, { mode: 0o755 });
  mkdirSync(dirname(ROOT_FILE), { recursive: true, mode: 0o755 });
  rmSync(ROOT_FILE, { force: true });
  writeFileSync(ROOT_FILE, `${root}\n`, { mode: 0o444 });
  chownSync(ROOT_FILE, 0, 0);
  return { top, root };
}

/** The npm shape: the probe's install laid and sealed as an image's build lays and seals it (sealBake), as root. */
async function npmFixture(t) {
  const { top, root } = rootOf(t);
  const locks = join(top, "locks");
  mkdirSync(locks, { mode: 0o755 });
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
  return { shape: "npm", top, root, at, lock: entry.lock, program: join(at, PROGRAM), file: join(pkg, "index.js") };
}

/** The archive shape (an owner-installed harness, agy's): laid and sealed as its bake seals it (sealArchiveBake), as root. */
async function archiveFixture(t) {
  const { top, root } = rootOf(t);
  const at = install.bakedDirOf(root, OWNED.id, OWNED);
  mkdirSync(join(at, "bin"), { recursive: true });
  mkdirSync(join(at, "lib"), { recursive: true });
  writeFileSync(join(at, "lib", "part.js"), "export const part = 1;\n");
  writeFileSync(join(at, OWNED.program), ELF, { mode: 0o755 });
  await install.sealArchiveBake(OWNED.id, at, [OWNED.program], OWNED.archive);
  return { shape: "archive", top, root, at, program: join(at, OWNED.program), file: join(at, "lib", "part.js") };
}

const SHAPES = [["npm (claude-agent, Codex)", npmFixture], ["archive (agy)", archiveFixture]];

const RUNNER_LOOK = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const [installMod, lookMod, shape, lock, claimText, slotText] = process.argv.slice(1);
const install = await import(installMod);
const { runnerHarnessLook } = await import(lookMod);
const owned = ${JSON.stringify(OWNED)};
const entry = shape === "npm"
  ? { installs: { id: "probe", label: "Probe", package: "${PACKAGE}", lock, lacking: (at) => (existsSync(join(at, "node_modules", "${PACKAGE}", "ok")) ? undefined : "${PACKAGE}@${VERSION}"), execOnly: () => ["${PROGRAM}"] }, pins: async () => (${JSON.stringify(PINS)}) }
  : { ownedLook: (env) => install.archiveBakeLook(env, owned.id, owned.version, owned.platform, owned.archive) };
console.log(JSON.stringify(await runnerHarnessLook(entry, JSON.parse(claimText), {}, slotText === "none" ? undefined : Number(slotText))));
`;

const RUN_PROCESS = `
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as kernel from "@parcha/agentrun-kernel/host";
const [installMod, lookMod, shape, lock, lookText, claimText, program] = process.argv.slice(1);
const install = await import(installMod);
const looks = await import(lookMod);
const look = lookText === "none" ? undefined : JSON.parse(lookText);
const owned = ${JSON.stringify(OWNED)};
const out = {};
if (shape === "npm") {
  const entry = { id: "probe", label: "Probe", package: "${PACKAGE}", lock, lacking: (at) => (existsSync(join(at, "node_modules", "${PACKAGE}", "ok")) ? undefined : "${PACKAGE}@${VERSION}"), execOnly: () => ["${PROGRAM}"] };
  out.found = looks.heldHarnessLook(look, JSON.parse(claimText), entry, ${JSON.stringify(PINS)}, {}).found ?? null;
} else {
  out.found = typeof looks.heldOwnedLook === "function" ? looks.heldOwnedLook(look, JSON.parse(claimText)).found ?? null : { why: "no heldOwnedLook" };
  out.bakeAt = install.archiveBakeAt({}, owned.id, owned.version, owned.platform, owned.archive) ?? null;
  out.changed = out.bakeAt && "at" in out.bakeAt ? (await install.archiveBakeChanged(out.bakeAt.at)) ?? null : null;
}
const sealed = kernel.sealedExecOnly(program, Object.assign(new Error("EACCES"), { code: "EACCES" }));
out.sealed = sealed?.sha256 ?? null;
out.rootFileOwner = lstatSync("${ROOT_FILE}").uid;
out.uidMap = readFileSync("/proc/self/uid_map", "utf8").trim();
console.log(JSON.stringify(out));
`;

/** A runner that says nothing of the uid it started the run's process as (runnerLook's `slot`). */
const NO_FLAG = Symbol("no walled flag");

/** The runner's look for `claim`, taken as the runner's user (it sees the owners); `slot`: the uid the runner says it
 *  started the run's process as (its channel's walled flag), RUNNER by default, none for NO_FLAG. */
function runnerLook(fx, { slot = RUNNER, claim = CLAIM } = {}) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", RUNNER_LOOK, MODULE, LOOK_MODULE, fx.shape, fx.lock ?? "", JSON.stringify(claim), slot === NO_FLAG ? "none" : String(slot)], { cwd: SERVE, uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the runner's look failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** What a run's process makes of `look`, as the runner's user: in a user namespace mapping that uid alone (`ns`
 *  "alone", as a slot's sandbox maps it), one mapping it as root ("root"), or the machine's own ("none"). */
function runProcess(fx, look, { ns = "alone", claim = CLAIM } = {}) {
  const node = [process.execPath, "--input-type=module", "-e", RUN_PROCESS, MODULE, LOOK_MODULE, fx.shape, fx.lock ?? "", look === undefined ? "none" : JSON.stringify(look), JSON.stringify(claim), fx.program];
  const wrap = ns === "alone" ? ["unshare", "--user", `--map-user=${RUNNER}`, `--map-group=${RUNNER}`] : ns === "root" ? ["unshare", "--user", "--map-root-user"] : [];
  const [command, ...args] = [...wrap, ...node];
  const run = spawnSync(command, args, { cwd: SERVE, uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the run's process failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** Why the run's process would not take the install, whatever step said it; undefined when it took it. */
const refusal = (seen) => seen.found?.why ?? seen.bakeAt?.why ?? seen.changed ?? undefined;

/** Whether the run's process took the install: held to the look, and (archive) its bake and files taken as held. */
const took = (fx, seen) => seen.found?.at === fx.at && (fx.shape === "npm" || (seen.bakeAt?.at === fx.at && seen.changed === null));

/** `path`'s owner changed and put back as root: the same owner, mode, size and times, and only its change time moved. */
function chownedAndBack(path) {
  const was = lstatSync(path, { bigint: true });
  chownSync(path, 4242, 4242);
  chownSync(path, Number(was.uid), Number(was.gid));
  const now = lstatSync(path, { bigint: true });
  assert.deepEqual([now.ino, now.uid, now.gid, now.mode, now.size, now.mtimeNs], [was.ino, was.uid, was.gid, was.mode, was.size, was.mtimeNs], "the same file, owner, mode, size and modification time");
  assert.notEqual(now.ctimeNs, was.ctimeNs, "its change time moved");
}

test("the uid map's signal: exactly one line mapping the given uid to itself and nothing more", async () => {
  const { mappedAlone } = await import("@parcha/agentrun-kernel/host");
  assert.equal(typeof mappedAlone, "function", "the kernel's mappedAlone");
  for (const [uid, map, want] of [
    [1001, "1001 1001 1\n", true],
    [1001, "      1001       1001          1\n", true],
    [1001, "1001 1001 1", true],
    [1002, "1001 1001 1\n", false],
    [1001, "0 1001 1\n", false],
    [1001, "1001 1001 2\n", false],
    [1001, "1001 1001 1\n0 0 1\n", false],
    [1001, "0 0 4294967295\n", false],
    [0, "0 0 1\n", false],
    [1001, "", false],
    [1001, "1001 1001\n", false],
    [1001, "1001 x 1\n", false],
  ]) assert.equal(mappedAlone(uid, map), want, `${uid} ${JSON.stringify(map)}`);
});

for (const [name, fixture] of SHAPES) {
  test(`${name}: with both signals the run's process holds the install by every stat line but the owner, and its exec-only program answers by its seal`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    const seen = runProcess(fx, look);
    t.diagnostic(`the runner's look: ${JSON.stringify({ ...look, baked: look.baked && { ...look.baked, entries: look.baked.entries?.length } })}`);
    t.diagnostic(`the run's process found ${JSON.stringify(seen)}`);
    assert.equal(look.baked?.at, fx.at, "the runner's look holds");
    assert.equal(look.baked.rootAlone, true, "the runner saw it root's alone");
    assert.equal(look.slotUid, RUNNER, "and says which uid it started the process as");
    assert.notEqual(seen.rootFileOwner, 0, "root's files are not root's to the process");
    assert.equal(seen.uidMap.split(/\s+/).join(" "), `${RUNNER} ${RUNNER} 1`);
    assert.ok(took(fx, seen), `it takes the install: ${JSON.stringify(seen)}`);
    assert.equal(seen.sealed, SHA, "and the program's sha256 is its seal's");
  });

  test(`${name}: fails closed without the runner's look, and takes the full check without its walled flag or with another uid`, { skip }, async (t) => {
    const fx = await fixture(t);
    const none = runProcess(fx, undefined);
    assert.match(refusal(none) ?? "", /no look/, "no look: refused");
    assert.equal(none.sealed, null);
    const bare = runnerLook(fx, { slot: NO_FLAG });
    assert.equal(Object.hasOwn(bare, "slotUid"), false, "the look carries no walled flag");
    assert.equal(bare.baked?.rootAlone, true, "though the runner saw the install root's alone");
    const unflagged = runProcess(fx, bare);
    assert.equal(refusal(unflagged), ROOT_REFUSED, "no walled flag: the full check, which can't see root's owners");
    assert.equal(unflagged.sealed, null);
    // The same look with the flag put in (a guard that took the uid from anywhere but the runner's channel would see
    // this): taken. So the row above is refused by the flag's absence alone.
    assert.ok(took(fx, runProcess(fx, { ...bare, slotUid: RUNNER })), "the same look, flagged, is taken");
    const other = runProcess(fx, runnerLook(fx, { slot: RUNNER + 1 }));
    assert.equal(refusal(other), ROOT_REFUSED, "a flag naming another uid: the full check");
  });

  test(`${name}: a uid map that maps root keeps the full check, by owner and root-alone; outside a namespace the owners hold`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    const asRoot = runProcess(fx, look, { ns: "root" });
    assert.equal(asRoot.uidMap.split(/\s+/).join(" "), `0 ${RUNNER} 1`);
    assert.equal(refusal(asRoot), ROOT_REFUSED, "mapped as root: the full check, which refuses what it can't see as root's");
    assert.equal(asRoot.sealed, null);
    const outside = runProcess(fx, look, { ns: "none" });
    assert.equal(refusal(outside), undefined, `outside a namespace the full check holds by its owners: ${JSON.stringify(outside)}`);
  });

  test(`${name}: an entry that is the runner's own is not root's alone, so the namespace's process takes the full check and refuses`, { skip }, async (t) => {
    const fx = await fixture(t);
    chownSync(fx.file, RUNNER, RUNNER);
    const look = runnerLook(fx);
    assert.equal(look.baked?.at, fx.at, "the runner still takes it (its own user's file)");
    assert.equal(look.baked.rootAlone, undefined, "but not as root's alone");
    assert.equal(refusal(runProcess(fx, look)), ROOT_REFUSED);
  });

  test(`${name}: an entry chowned and put back since the look is refused, the refusal naming its change time`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    chownedAndBack(fx.file);
    const seen = runProcess(fx, look);
    assert.match(refusal(seen) ?? "", /not the ones its runner looked at \(ctime differs\)/);
    assert.equal(seen.sealed, null, "nothing held, so no seal answer");
  });

  test(`${name}: a hard link to an entry made since the look is refused, the refusal naming its link count`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    linkSync(fx.file, join(fx.top, "another-name"));
    assert.match(refusal(runProcess(fx, look)) ?? "", /not the ones its runner looked at \(ctime, nlink differ\)/);
  });

  test(`${name}: the exec-only program, or the seal, chowned and put back since the look is refused`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    chownedAndBack(fx.program);
    assert.match(refusal(runProcess(fx, look)) ?? "", /not the ones its runner looked at \(ctime differs\)/);
    const again = await fixture(t);
    const second = runnerLook(again);
    chownedAndBack(install.bakedSealOf(again.at));
    assert.match(refusal(runProcess(again, second)) ?? "", /its seal is not the one its runner looked at \(ctime differs\)/);
  });

  test(`${name}: the run's uid can't write the install; a write since the look (root's) is refused, naming what moved`, { skip }, async (t) => {
    const fx = await fixture(t);
    const look = runnerLook(fx);
    const tried = spawnSync("sh", ["-c", `printf x >> '${fx.file}'`], { uid: RUNNER, gid: RUNNER, encoding: "utf8" });
    assert.notEqual(tried.status, 0, "the run's uid can't write a file of the install");
    assert.match(tried.stderr, /Permission denied/);
    writeFileSync(fx.file, "export const probe = 2;\n");
    assert.match(refusal(runProcess(fx, look)) ?? "", /not the ones its runner looked at \((ctime|mtime|size)/);
  });
}

// The image's OpenCode started by a run's own user with no network (opencode-bake.test.mjs), where this file runs as root.
if (!skip) await import("./opencode-bake.test.mjs");
