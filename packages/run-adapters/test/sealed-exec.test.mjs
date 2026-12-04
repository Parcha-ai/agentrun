// A harness program an image leaves exec-only (root's, 0711) can't be read by the server's user, so a check that hashes it
// takes its sha256 from the install's seal instead (sealedExecOnly), and only for a file that holds to that seal unread:
// opening it failed with EACCES; it is a regular file (no link), root's, at exactly the sealed mode and size, with no
// group or other write; every folder from it up to the baked root is root's, unwritable by others, no link, on the root's
// device; the root is the one line of a root-owned file the image's build wrote, never the environment. Everything else
// refuses, as the check did before.
//
// The rows that need files root owns lay them as root and look as uid 1000, the way the server's user would; they run
// where this test runs as root (a container: `docker run --user 0 ... node --test`), and are skipped elsewhere.
// SEALED_EXEC_MODULE names another build of the module (a mutant) for the rows to run against.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const MODULE = process.env.SEALED_EXEC_MODULE ?? fileURLToPath(new URL("../dist/host/sealed-exec.js", import.meta.url));
const { sealedExecOnly, bakedRoot } = await import(MODULE);
const AS_ROOT = process.getuid?.() === 0;
const needsRoot = AS_ROOT ? false : "needs root to lay root-owned files (run it in a container as root)";
const RUNNER = 1000;
const OTHER = 1001;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A fresh tree under / (so every folder above it is root's): a root file naming its baked root `h`, and a `data`
 *  folder beside it, root's too, standing for any folder that is not the image's root. */
function fixture(t) {
  const top = mkdtempSync("/sx-");
  chmodSync(top, 0o755);
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const [etc, root, data] = ["etc", "h", "data"].map((name) => join(top, name));
  for (const dir of [etc, root, data]) mkdirSync(dir, { mode: 0o755 });
  const rootFile = join(etc, "baked-harnesses");
  writeFileSync(rootFile, `${root}\n`, { mode: 0o444 });
  return { top, etc, root, data, rootFile };
}

/** An install `name` under `under` holding bin/prog, made `mode` and `owner`'s, its folder bin `binMode` and `binOwner`'s,
 *  with its seal beside it naming bin/prog (`seal` overrides the entry's fields; `names` adds more paths to it). */
function lay(under, { name = "inst", mode = 0o711, owner = 0, binMode = 0o755, binOwner = 0, seal = {}, names = [], sealOwner = 0, sealMode = 0o444 } = {}) {
  const at = join(under, name);
  const bin = join(at, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  const path = join(bin, "prog");
  const bytes = Buffer.from(`not-a-program ${name}\n`.repeat(16));
  writeFileSync(path, bytes);
  const entry = { sha256: sha256(bytes), mode: 0o711, size: bytes.length, ...seal };
  const sealPath = `${at}.seal.json`;
  writeFileSync(sealPath, JSON.stringify({ tree: "t", lock: "l", execOnly: Object.fromEntries(["bin/prog", ...names].map((rel) => [rel, entry])) }));
  chownSync(sealPath, sealOwner, sealOwner);
  chmodSync(sealPath, sealMode);
  chownSync(path, owner, owner);
  chmodSync(path, mode);
  chownSync(bin, binOwner, binOwner);
  chmodSync(bin, binMode);
  return { at, bin, path, sha256: entry.sha256 };
}

const PROBE = `
import { readFileSync } from "node:fs";
const [mod, path, rootFile, forced] = process.argv.slice(1);
const { sealedExecOnly } = await import(mod);
let error;
if (forced) error = Object.assign(new Error(forced), { code: forced });
else {
  try {
    readFileSync(path);
    console.log(JSON.stringify({ read: true }));
    process.exit(0);
  } catch (caught) {
    error = caught;
  }
}
console.log(JSON.stringify({ code: error.code, sealed: sealedExecOnly(path, error, rootFile)?.sha256 ?? null }));
`;

/** What the server's user (uid 1000, no new privileges to gain) gets for `path`: whether it could read it, and else the
 *  open's error code and the sealed sha256, or null. `forced`: an error code to hand sealedExecOnly instead of opening. */
function look(path, rootFile, { forced = "", env = {} } = {}) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE, MODULE, path, rootFile, forced], { uid: RUNNER, gid: RUNNER, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  assert.equal(run.status, 0, `the look as uid ${RUNNER} failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("a root 0711 program in the baked root, which the server's user can't open, holds to its seal unread", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { path, sha256: sealed } = lay(fx.root);
  assert.deepEqual(look(path, fx.rootFile), { code: "EACCES", sealed });
});

test("a 0711 program another user owns refuses (uid 1001, which uid 1000 can't open; uid 1000's own, told EACCES)", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  assert.deepEqual(look(lay(fx.root, { name: "other", owner: OTHER }).path, fx.rootFile), { code: "EACCES", sealed: null });
  const own = lay(fx.root, { name: "own", owner: RUNNER }).path;
  assert.deepEqual(look(own, fx.rootFile), { read: true }, "the server's user reads its own program, and needs no seal");
  assert.deepEqual(look(own, fx.rootFile, { forced: "EACCES" }), { code: "EACCES", sealed: null });
});

test("a root program whose mode is not exactly the sealed one refuses: 0731 and 0713 (group or other write), 0701 (not 0711)", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  for (const mode of [0o731, 0o713, 0o701]) {
    assert.deepEqual(look(lay(fx.root, { name: `m${mode.toString(8)}`, mode }).path, fx.rootFile), { code: "EACCES", sealed: null }, `mode ${mode.toString(8)}`);
  }
});

test("a link to a root 0711 program refuses, though the seal names the link's path and opening through it fails with EACCES", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { bin } = lay(fx.root, { names: ["bin/link"] });
  symlinkSync("prog", join(bin, "link"));
  assert.deepEqual(look(join(bin, "link"), fx.rootFile), { code: "EACCES", sealed: null });
});

test("a folder between the program and the baked root that uid 1000 owns, or that group or other can write, refuses", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  assert.deepEqual(look(lay(fx.root, { name: "owned", binOwner: RUNNER }).path, fx.rootFile), { code: "EACCES", sealed: null });
  assert.deepEqual(look(lay(fx.root, { name: "g-w", binMode: 0o775 }).path, fx.rootFile), { code: "EACCES", sealed: null });
  assert.deepEqual(look(lay(fx.root, { name: "o-w", binMode: 0o757 }).path, fx.rootFile), { code: "EACCES", sealed: null });
  const top = lay(fx.root, { name: "top" });
  chownSync(top.at, RUNNER, RUNNER);
  assert.deepEqual(look(top.path, fx.rootFile), { code: "EACCES", sealed: null }, "the install's own folder");
});

test("a program whose size is not the sealed size refuses", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { path } = lay(fx.root, { seal: { size: 1 } });
  assert.deepEqual(look(path, fx.rootFile), { code: "EACCES", sealed: null });
});

test("the same sealed program outside the baked root refuses (the data's folder), whatever the environment names", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { path } = lay(fx.data);
  assert.deepEqual(look(path, fx.rootFile), { code: "EACCES", sealed: null });
  assert.deepEqual(look(path, fx.rootFile, { env: { AGENTRUN_BAKED_HARNESSES: fx.data } }), { code: "EACCES", sealed: null });
});

test("the environment can't name the baked root: with no root file, a program the environment's root holds refuses", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { path } = lay(fx.root);
  assert.deepEqual(look(path, join(fx.etc, "absent"), { env: { AGENTRUN_BAKED_HARNESSES: fx.root } }), { code: "EACCES", sealed: null });
});

test("a root file that is not root's alone, or names no one root of root's, refuses every program", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { path, sha256: sealed } = lay(fx.root);
  const at = (name, text, { owner = 0, mode = 0o444, dir = fx.etc } = {}) => {
    const file = join(dir, name);
    writeFileSync(file, text);
    chownSync(file, owner, owner);
    chmodSync(file, mode);
    return file;
  };
  const refused = { code: "EACCES", sealed: null };
  assert.deepEqual(look(path, at("uid1000", `${fx.root}\n`, { owner: RUNNER })), refused, "owned by uid 1000");
  assert.deepEqual(look(path, at("o-w", `${fx.root}\n`, { mode: 0o646 })), refused, "other can write it");
  assert.deepEqual(look(path, at("two", `${fx.root}\n${fx.data}\n`)), refused, "two roots");
  assert.deepEqual(look(path, at("rel", "h\n")), refused, "a relative root");
  assert.deepEqual(look(path, at("dots", `${fx.root}/../h\n`)), refused, "a root not normalized");
  assert.deepEqual(look(path, at("tmp", `${tmpdir()}\n`)), refused, "/tmp, which anyone can write");
  symlinkSync(fx.rootFile, join(fx.etc, "link"));
  assert.deepEqual(look(path, join(fx.etc, "link")), refused, "a link to the root file");
  const open = join(fx.top, "open");
  mkdirSync(open, { mode: 0o755 });
  chownSync(open, RUNNER, RUNNER);
  assert.deepEqual(look(path, at("in-open", `${fx.root}\n`, { dir: open })), refused, "in a folder uid 1000 owns");
  assert.deepEqual(look(path, fx.rootFile), { code: "EACCES", sealed }, "the image's own root file still holds");
});

test("a seal that is not root's alone, or names no entry for the program, refuses", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  assert.deepEqual(look(lay(fx.root, { name: "seal1000", sealOwner: RUNNER }).path, fx.rootFile), { code: "EACCES", sealed: null });
  assert.deepEqual(look(lay(fx.root, { name: "sealw", sealMode: 0o666 }).path, fx.rootFile), { code: "EACCES", sealed: null });
  const { bin } = lay(fx.root, { name: "unnamed" });
  writeFileSync(join(bin, "other"), "x");
  chmodSync(join(bin, "other"), 0o711);
  assert.deepEqual(look(join(bin, "other"), fx.rootFile), { code: "EACCES", sealed: null });
});

test("anything but EACCES refuses, on a program that would hold: ENOENT, ELOOP, EPERM, none", { skip: needsRoot }, (t) => {
  const fx = fixture(t);
  const { bin, path } = lay(fx.root);
  assert.deepEqual(look(join(bin, "gone"), fx.rootFile), { code: "ENOENT", sealed: null });
  for (const forced of ["ENOENT", "ELOOP", "EPERM", "EISDIR"]) assert.deepEqual(look(path, fx.rootFile, { forced }), { code: forced, sealed: null }, forced);
  assert.equal(sealedExecOnly(path, undefined, fx.rootFile), undefined);
});

test("a program on another device than the baked root (a volume mounted inside it) refuses", { skip: needsRoot }, (t) => {
  // The container mounts a tmpfs at /sxdev/vol (`--tmpfs /sxdev/vol`); without it, there is nothing to look at.
  const vol = "/sxdev/vol";
  const st = lstatSync(vol, { throwIfNoEntry: false });
  if (!st || st.dev === lstatSync("/sxdev").dev) return t.skip("no volume mounted at /sxdev/vol");
  const fx = fixture(t);
  const rootFile = join(fx.etc, "dev");
  writeFileSync(rootFile, "/sxdev\n", { mode: 0o444 });
  chmodSync("/sxdev", 0o755);
  chmodSync(vol, 0o755);
  const { path } = lay("/sxdev", { name: "vol" });
  t.after(() => rmSync(join(vol, "bin"), { recursive: true, force: true }));
  assert.deepEqual(look(path, rootFile), { code: "EACCES", sealed: null });
});

// Rows that need no root: what the server's user can lay itself never holds.
test("a root file or program the server's user lays itself never holds", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sealed-exec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "h");
  mkdirSync(join(root, "inst", "bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(root, "inst", "bin", "prog"), "x", { mode: 0o711 });
  writeFileSync(join(root, "inst.seal.json"), JSON.stringify({ execOnly: { "bin/prog": { sha256: "0".repeat(64), mode: 0o711, size: 1 } } }));
  const rootFile = join(dir, "baked-harnesses");
  writeFileSync(rootFile, `${root}\n`, { mode: 0o444 });
  if (!AS_ROOT) assert.equal(bakedRoot(rootFile), undefined, "a root file the server's user owns");
  const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
  assert.equal(sealedExecOnly(join(root, "inst", "bin", "prog"), eacces, rootFile), undefined);
  assert.equal(sealedExecOnly("inst/bin/prog", eacces, rootFile), undefined, "a relative path");
  assert.equal(sealedExecOnly(join(root, "inst", "bin", "prog"), Object.assign(new Error("ENOENT"), { code: "ENOENT" }), rootFile), undefined);
});
