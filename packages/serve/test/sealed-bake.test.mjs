// An image's build leaves each harness's programs exec-only (root's, 0711) and seals them (sealBake): a process the
// server's user starts from one is not dumpable, and the server still checks the install at every claim without reading
// them (bakedLook, through the shared sealedExecOnly). The image's root is the one its build wrote into
// /etc/agentrun/baked-harnesses, never the environment's.
//
// These rows lay the image as root and look as uid 1000, the server's user, and they write /etc/agentrun/baked-harnesses:
// they run only as root where AGENTRUN_TEST_WRITES_ETC=1 says the machine is a throwaway container, and are skipped
// elsewhere. HARNESS_INSTALL_MODULE names another build of harness-install.js (a mutant) to run against.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, copyFileSync, cpSync, existsSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const MODULE = process.env.HARNESS_INSTALL_MODULE ?? fileURLToPath(new URL("../dist/harness-install.js", import.meta.url));
const install = await import(MODULE);
const ROOT_FILE = "/etc/agentrun/baked-harnesses";
const skip = process.getuid?.() === 0 && process.env.AGENTRUN_TEST_WRITES_ETC === "1" ? false : "lays root's files and writes /etc/agentrun: run as root in a throwaway container with AGENTRUN_TEST_WRITES_ETC=1";
const RUNNER = 1000;
const PACKAGE = "probe-harness";
const VERSION = "1.0.0";
const PINS = { version: VERSION, platform: "linux-x64" };
const PROGRAM = `node_modules/${PACKAGE}/bin/prog`;
const ELF = (tag) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(`not-a-program ${tag}\n`.repeat(32))]);

/** A tree under / (every folder above it root's): the lock serve would ship for the probe, the image's root `h`, and
 *  the data's root `data` (uid 1000's), with the root file naming `h` (or `rootText`). */
function fixture(t, { rootText, rootOwner = 0 } = {}) {
  const top = mkdtempSync("/sxb-");
  chmodSync(top, 0o755);
  const [locks, root, data] = ["locks", "h", "data"].map((name) => join(top, name));
  for (const dir of [locks, root, data]) mkdirSync(dir, { mode: 0o755 });
  chownSync(data, RUNNER, RUNNER);
  writeFileSync(join(locks, "package.json"), JSON.stringify({ name: "probe", private: true, dependencies: { [PACKAGE]: VERSION } }));
  writeFileSync(join(locks, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } }, [`node_modules/${PACKAGE}`]: { version: VERSION, integrity: "sha512-probe" } } }));
  mkdirSync(dirname(ROOT_FILE), { recursive: true, mode: 0o755 });
  writeFileSync(ROOT_FILE, rootText ?? `${root}\n`);
  chownSync(ROOT_FILE, rootOwner, rootOwner);
  chmodSync(ROOT_FILE, 0o444);
  t.after(() => {
    rmSync(top, { recursive: true, force: true });
    rmSync(ROOT_FILE, { force: true });
  });
  const entry = { id: "probe", label: "Probe", package: PACKAGE, lock: join(locks, "package-lock.json"), lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "ok")) ? undefined : `${PACKAGE}@${VERSION}`), execOnly: (at) => (existsSync(join(at, PROGRAM)) ? [PROGRAM] : []) };
  return { top, root, data, entry };
}

/** The probe laid under `root` as npmInstall lays it, with its program (an ELF file, 0755 as npm leaves it) and `more`. */
function lay(root, entry, more) {
  const at = install.bakedDirOf(root, entry.id, PINS);
  const pkg = join(at, "node_modules", PACKAGE);
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "ok"), "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION }));
  writeFileSync(join(at, PROGRAM), ELF(root), { mode: 0o755 });
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  copyFileSync(join(dirname(entry.lock), "package.json"), join(at, "package.json"));
  more?.(at);
  return at;
}

const LOOK = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const [mod, lock, envText] = process.argv.slice(1);
const install = await import(mod);
const entry = { id: "probe", label: "Probe", package: "${PACKAGE}", lock, lacking: (at) => (existsSync(join(at, "node_modules", "${PACKAGE}", "ok")) ? undefined : "${PACKAGE}@${VERSION}") };
const env = JSON.parse(envText);
const pins = ${JSON.stringify(PINS)};
console.log(JSON.stringify({ at: (await install.bakedInstall(entry, pins, env)) ?? null, lacking: (await install.installLacking(entry, "/nonexistent/probe", pins, env)) ?? null }));
`;

/** What the server's user (uid 1000) finds of the image's install of the probe: bakedInstall's folder, and what
 *  installLacking says a data folder lacks, under `env`. */
function look(entry, env = {}) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", LOOK, MODULE, entry.lock, JSON.stringify(env)], { uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the look as uid ${RUNNER} failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("the build makes each named program root's 0711 and seals its sha256, mode and size; the server's user then finds the install whole", { skip }, async (t) => {
  const { root, entry } = fixture(t);
  const at = lay(root, entry);
  await install.sealBake(entry, at, PINS);
  const st = lstatSync(join(at, PROGRAM));
  assert.deepEqual({ uid: st.uid, mode: (st.mode & 0o7777).toString(8) }, { uid: 0, mode: "711" });
  const seal = JSON.parse(readFileSync(install.bakedSealOf(at), "utf8"));
  assert.deepEqual(seal.execOnly, { [PROGRAM]: { sha256: createHash("sha256").update(ELF(root)).digest("hex"), mode: 0o711, size: ELF(root).length } });
  assert.deepEqual(look(entry), { at, lacking: null });
});

test("a changed owner on the install or an internal link is refused, even without writable files", { skip }, async (t) => {
  const { root, entry } = fixture(t);
  const at = lay(root, entry);
  const bin = join(at, "bin");
  symlinkSync(PROGRAM, bin);
  await install.sealBake(entry, at, PINS);
  assert.equal(look(entry).at, at);
  for (const path of [bin, at]) {
    lchownSync(path, RUNNER + 1, RUNNER + 1);
    assert.match(look(entry).lacking, /its owner changed after the image's build sealed it/);
    lchownSync(path, 0, 0);
  }
});

test("the build fails on a program its exec-only set does not name, and leaves shared libraries and scripts readable", { skip }, async (t) => {
  const { root, entry } = fixture(t);
  const at = lay(root, entry, (at) => {
    writeFileSync(join(at, "node_modules", PACKAGE, "bin", "libvoice.so"), ELF("so"), { mode: 0o755 });
    writeFileSync(join(at, "node_modules", PACKAGE, "bin", "libvoice.so.1.2"), ELF("so12"), { mode: 0o755 });
    writeFileSync(join(at, "node_modules", PACKAGE, "bin", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  });
  await install.sealBake(entry, at, PINS);
  for (const name of ["libvoice.so", "libvoice.so.1.2", "cli.js"]) assert.equal((lstatSync(join(at, "node_modules", PACKAGE, "bin", name)).mode & 0o7777).toString(8), "755", name);
  const stray = lay(join(root, "again"), entry, (at) => writeFileSync(join(at, "node_modules", PACKAGE, "bin", "helper"), ELF("helper"), { mode: 0o755 }));
  await assert.rejects(install.sealBake(entry, stray, PINS), /holds a program its exec-only set does not name: node_modules\/probe-harness\/bin\/helper/);
});

test("the environment can't move the image's root: with the root file there, an install the environment names in the data is never the image's", { skip }, async (t) => {
  const { root, data, entry } = fixture(t);
  const at = lay(root, entry);
  await install.sealBake(entry, at, PINS);
  // The same install, sealed and laid by the server's user in its data (as a run could lay one).
  const theirs = install.bakedDirOf(data, entry.id, PINS);
  cpSync(at, theirs, { recursive: true });
  cpSync(install.bakedSealOf(at), install.bakedSealOf(theirs));
  const chownAll = (path) => {
    chownSync(path, RUNNER, RUNNER);
    if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) chownAll(join(path, name));
  };
  chownAll(theirs);
  chownSync(install.bakedSealOf(theirs), RUNNER, RUNNER);
  chmodSync(join(theirs, PROGRAM), 0o755);
  assert.equal(look(entry, { AGENTRUN_BAKED_HARNESSES: data }).at, at);
  rmSync(at, { recursive: true });
  assert.equal(look(entry, { AGENTRUN_BAKED_HARNESSES: data }).at, null, "the image's root holds none; the data's is not used in its place");
});

test("a root file that is not root's alone, or names no one root, refuses the image's install, saying so", { skip }, async (t) => {
  for (const [why, options] of [["uid 1000's", { rootOwner: RUNNER }], ["two roots", { rootText: "/a\n/b\n" }], ["/tmp", { rootText: "/tmp\n" }]]) {
    await t.test(why, async (t) => {
      const fx = fixture(t, options);
      const at = lay(fx.root, fx.entry);
      await install.sealBake(fx.entry, at, PINS);
      const found = look(fx.entry, { AGENTRUN_BAKED_HARNESSES: fx.root });
      assert.equal(found.at, null);
      assert.match(found.lacking, /the image's install at the pin \(the image's file naming its root is not root's alone, or names no one root\)/);
    });
  }
});

test("a program the server's user can't read holds only while it keeps its seal: one swapped (mode 0755 then 0711, other bytes) is refused", { skip }, async (t) => {
  const { root, entry } = fixture(t);
  const at = lay(root, entry);
  await install.sealBake(entry, at, PINS);
  const path = join(at, PROGRAM);
  const swapped = Buffer.from(ELF(root));
  swapped[swapped.length - 2] ^= 1;
  writeFileSync(path, swapped);
  chmodSync(path, 0o711);
  assert.equal(lstatSync(path).size, ELF(root).length, "the same size, mode and owner, other bytes");
  // Unread, it holds: root alone could have changed it (sealedExecOnly). Root could change anything; the row names it.
  assert.equal(look(entry).at, at);
  chmodSync(path, 0o755);
  assert.equal(look(entry).at, null, "read, its bytes are not the sealed ones");
});
