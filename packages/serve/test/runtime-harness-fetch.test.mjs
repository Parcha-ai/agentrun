// Nothing on a runner resolves a package at run time unless it is pinned, and an API-only server fetches nothing at all:
//   - a first-use install (harness-install.ts npmInstall) on an API-only server never starts npm: it uses the image's
//     own install at the pin (AGENTRUN_BAKED_HARNESSES) when there is one, and fails, saying so, when there is none;
//   - the image's install is used only when nobody else can write to it;
//   - on any other server the first use is `npm ci` from the lock serve ships, every package held to its sha512;
//   - OpenCode is off on an API-only server that does not name it (opencode-bake.test.mjs: one that does);
//   - no ACP recipe serve ships names a package runner, and no source of a runner-side package spawns one.
// npm here is a script of the test's (npm_execpath), which writes what it was asked into a file and installs nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const install = await import("../dist/harness-install.js");
const { npmInstall, HarnessNotInstalled, HARNESS_INSTALLS, IMAGE_INSTALLS } = install;
const adapters = await import("../dist/adapters.js");

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGE = "probe-harness";
const VERSION = "1.0.0";
const PINS = { version: VERSION, platform: "linux-x64" };
const LOCK = { lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } }, [`node_modules/${PACKAGE}`]: { version: VERSION, integrity: "sha512-probe" } } };

/** A scratch directory with a lock for PACKAGE alone, an npm that writes its argv to `asked` and fails, and the entry an
 *  install checks (the package's file in place). */
function setup(t, { lays = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runtime-fetch-"));
  t.after(() => {
    for (const each of [dir]) {
      const walk = (path) => {
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st || !st.isDirectory()) return;
        chmodSync(path, 0o700);
        for (const name of readdirSync(path)) walk(join(path, name));
      };
      walk(each);
      rmSync(each, { recursive: true, force: true });
    }
  });
  const locks = join(dir, "locks");
  mkdirSync(locks);
  writeFileSync(join(locks, "package.json"), JSON.stringify({ name: "probe", private: true, dependencies: { [PACKAGE]: VERSION } }));
  writeFileSync(join(locks, "package-lock.json"), JSON.stringify(LOCK));
  const asked = join(dir, "npm-asked.json");
  const npm = join(dir, "npm-cli.js");
  // `lays`: the npm lays the probe whole where it is asked to and ends well, else it installs nothing and fails.
  const lay = lays ? `const at = process.argv[process.argv.indexOf("--prefix") + 1]; fs.mkdirSync(at + "/node_modules/${PACKAGE}", { recursive: true }); fs.writeFileSync(at + "/node_modules/${PACKAGE}/ok", ""); process.exit(0);` : `process.stderr.write("probe npm installs nothing"); process.exit(1);`;
  writeFileSync(npm, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2))); ${lay}\n`);
  const entry = { id: "probe", label: "Probe", package: PACKAGE, lock: join(locks, "package-lock.json"), lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "ok")) ? undefined : `${PACKAGE}@${VERSION}`) };
  return { dir, asked, npm, entry, target: join(dir, "data", "harnesses", "probe") };
}

/** An image's install of the probe at PINS under `root`, whole, as npmInstall lays one (its lock and package.json beside
 *  the package at its version) and sealed as an image's build seals it (sealBake); `more` lays what else is in it before
 *  the seal, and `mode` is set on the root and the install after it. */
async function bake(root, entry, { mode = 0o755, more } = {}) {
  const at = install.bakedDirOf(root, entry.id, PINS);
  const pkg = join(at, "node_modules", PACKAGE);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "ok"), "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION }));
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  copyFileSync(join(dirname(entry.lock), "package.json"), join(at, "package.json"));
  more?.(at);
  await install.sealBake(entry, at, PINS);
  chmodSync(root, mode);
  chmodSync(at, mode);
  return at;
}

const refusedFor = (error) => error instanceof HarnessNotInstalled && /API-only \(AGENTRUN_API_ONLY\)/.test(error.message);

test("an API-only server's first use never starts npm: with no install of the pin in its image it fails, saying the server fetches nothing at run time", async (t) => {
  const { asked, npm, entry, target } = setup(t);
  const error = await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1" } }).then(() => undefined, (e) => e);
  assert.ok(!existsSync(asked), `npm was started on an API-only server, asked ${existsSync(asked) ? readFileSync(asked, "utf8") : ""}`);
  assert.ok(refusedFor(error), `the first use failed for another reason: ${error?.message}`);
  assert.match(error.message, /AGENTRUN_BAKE_HARNESSES=probe/);
  // Its caller (the backend in front) has no shell here: no command to run by hand, which would fetch, and no path of the server's.
  assert.doesNotMatch(error.message, /by hand|npm ci/, error.message);
  assert.ok(!error.message.includes(dirname(target)), `the refusal names the server's path: ${error.message}`);
});

test("a value of AGENTRUN_API_ONLY that is neither on nor off refuses the fetch too", async (t) => {
  const { asked, npm, entry, target } = setup(t);
  assert.equal(install.runtimeFetchRefused({ AGENTRUN_API_ONLY: "yes" }), true);
  assert.equal(install.runtimeFetchRefused({ AGENTRUN_API_ONLY: "0" }), false);
  const error = await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "yes" } }).then(() => undefined, (e) => e);
  assert.ok(!existsSync(asked), "npm was started");
  assert.ok(refusedFor(error), `failed for another reason: ${error?.message}`);
});

test("an image's install at the pin needs no data link, and npm is never started, API-only or not", async (t) => {
  for (const apiOnly of ["1", ""]) {
    const { dir, asked, npm, entry, target } = setup(t);
    const root = join(dir, "image");
    mkdirSync(root);
    const at = await bake(root, entry);
    await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: apiOnly, AGENTRUN_BAKED_HARNESSES: root } });
    assert.ok(!existsSync(asked), `npm was started with the image's install there (API-only ${apiOnly || "off"})`);
    assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
    const env = { AGENTRUN_BAKED_HARNESSES: root };
    assert.equal(await install.installLacking(entry, target, PINS, env), undefined);
    assert.equal(await install.installRoot(entry, target, PINS, env), at);
  }
});

test("an install from npm already in the data's folder stays untouched beside the image's install", async (t) => {
  const { dir, asked, npm, entry, target } = setup(t);
  mkdirSync(join(target, "node_modules"), { recursive: true });
  writeFileSync(join(target, "node_modules", "stale"), "");
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await bake(root, entry);
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  assert.equal(await install.installRoot(entry, target, PINS, { AGENTRUN_BAKED_HARNESSES: root }), at);
  assert.ok(lstatSync(target).isDirectory());
  assert.deepEqual(readdirSync(join(target, "node_modules")), ["stale"]);
});

test("an image's install others can write to, one at another pin, or one not whole is never used: an API-only server still fetches nothing", async (t) => {
  const cases = {
    "group-writable folder": (root, entry) => bake(root, entry, { mode: 0o775 }),
    "another version": (root, entry) => {
      const at = install.bakedDirOf(root, entry.id, { ...PINS, version: "0.9.0" });
      mkdirSync(join(at, "node_modules", PACKAGE), { recursive: true });
      writeFileSync(join(at, "node_modules", PACKAGE, "ok"), "");
    },
    "not whole": (root, entry) => mkdirSync(install.bakedDirOf(root, entry.id, PINS), { recursive: true }),
    "a relative root": () => undefined,
    "a file deep inside others can write to": async (root, entry) => {
      const at = await bake(root, entry);
      chmodSync(join(at, "node_modules", PACKAGE, "ok"), 0o666);
    },
    "a folder deep inside others can write to": async (root, entry) => {
      const at = await bake(root, entry);
      chmodSync(join(at, "node_modules", PACKAGE), 0o777);
    },
    "a link inside that leads out of the install": async (root, entry) => {
      const at = await bake(root, entry);
      const elsewhere = join(dirname(root), "elsewhere");
      mkdirSync(elsewhere, { mode: 0o755 });
      writeFileSync(join(elsewhere, "ok"), "");
      rmSync(join(at, "node_modules", PACKAGE), { recursive: true });
      symlinkSync(elsewhere, join(at, "node_modules", PACKAGE));
    },
    "a link in place of the install directory": async (root, entry) => {
      const at = await bake(root, entry);
      renameSync(at, `${at}-moved`);
      symlinkSync(`${at}-moved`, at);
    },
    "a link inside that resolves nowhere": async (root, entry) => {
      const at = await bake(root, entry);
      symlinkSync(join(root, "gone"), join(at, "node_modules", "dangling"));
    },
  };
  for (const [name, lay] of Object.entries(cases)) {
    const { dir, asked, npm, entry, target } = setup(t);
    const root = join(dir, "image");
    mkdirSync(root, { mode: 0o755 });
    await lay(root, entry);
    const given = name === "a relative root" ? relative(process.cwd(), root) : root;
    if (name === "a relative root") await bake(root, entry);
    const error = await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: given } }).then(() => undefined, (e) => e);
    assert.ok(!existsSync(asked), `${name}: npm was started`);
    assert.ok(refusedFor(error), `${name}: ${error?.message ?? "the image's install was used"}`);
    if (name === "a link in place of the install directory") assert.match(error.message, /a folder above it, or it is a link/);
    assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
  }
});

test("a link inside the image's install that stays inside it (npm's bin links) is no reason to pass it over", async (t) => {
  const { dir, asked, npm, entry, target } = setup(t);
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await bake(root, entry, {
    more: (at) => {
      chmodSync(join(at, "node_modules", PACKAGE, "ok"), 0o755);
      mkdirSync(join(at, "node_modules", ".bin"), { mode: 0o755 });
      symlinkSync(join("..", PACKAGE, "ok"), join(at, "node_modules", ".bin", "probe"));
    },
  });
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  assert.equal(lstatSync(join(at, "node_modules", ".bin", "probe")).mode & 0o777, 0o777);
  const seen = await install.bakedCheck(entry, PINS, env);
  assert.equal(seen.at, at);
  assert.equal(await install.installLacking(entry, target, PINS, env), undefined);
  assert.deepEqual(install.bakedHolds(entry, PINS, env, seen), { at });
  const executable = join(at, "node_modules", PACKAGE, "ok");
  for (const [path, mode, count] of [[executable, 0o775, 1], [at, 0o777, 2]]) {
    chmodSync(path, mode);
    const why = `Permissions changed after the image build sealed the install. The group or others can now write to ${count} ${count === 1 ? "file or directory" : "files or directories"}. A volume permission rewrite may have followed a link into the image.`;
    assert.equal(await install.installLacking(entry, target, PINS, env), `the image's install at the pin (${why})`);
    await assert.rejects(install.installRoot(entry, target, PINS, env), (e) => e.message.includes(why) && !e.message.includes(dir));
    assert.deepEqual(install.bakedHolds(entry, PINS, env, seen), { why });
  }
  symlinkSync(dir, join(at, "outside"));
  const incomplete = install.bakedHolds(entry, PINS, env, seen).why;
  assert.match(incomplete, /Permissions changed/);
  assert.doesNotMatch(incomplete, /[0-9]/);
});

test("sharing an install and opening its parent to slots never change a link target", async (t) => {
  const { dir, target } = setup(t);
  const other = join(dir, "other");
  mkdirSync(other, { mode: 0o500 });
  const before = lstatSync(other, { bigint: true });
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(other, target);
  await install.shareInstall(target);
  assert.deepEqual(lstatSync(other, { bigint: true }), before);
  assert.throws(() => adapters.reachableBySlots(target), (e) => /harnesses/.test(e.message) && !e.message.includes(dir));
  assert.deepEqual(lstatSync(other, { bigint: true }), before);
});

/** The first use of the probe with the image at `root` on an API-only server: its error, or none when it succeeded. */
const firstUse = (s, root, more = {}) => npmInstall(s.entry, s.target, PINS, { env: { npm_execpath: s.npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root, ...more } }).then(() => undefined, (e) => e);

test("an image's install not as its build sealed it is refused: its bytes changed, cut short, no seal, a seal others can write, or laid from another lock", async (t) => {
  const cases = {
    "a file's bytes changed since the seal": (at) => writeFileSync(join(at, "node_modules", PACKAGE, "ok"), "changed"),
    "a file added since the seal": (at) => writeFileSync(join(at, "node_modules", PACKAGE, "index.js"), "export {};\n"),
    "cut short: a file of it gone since the seal": (at) => rmSync(join(at, "node_modules", PACKAGE, "package.json")),
    "no seal": (at) => rmSync(install.bakedSealOf(at)),
    "a seal others can write to": (at) => chmodSync(install.bakedSealOf(at), 0o666),
    "a seal cut short (not JSON)": (at) => {
      chmodSync(install.bakedSealOf(at), 0o644);
      writeFileSync(install.bakedSealOf(at), '{"tree":');
      chmodSync(install.bakedSealOf(at), 0o444);
    },
    "laid from a lock other than the one this server ships": (at, entry) => writeFileSync(entry.lock, JSON.stringify({ ...LOCK, packages: { ...LOCK.packages, [`node_modules/${PACKAGE}`]: { version: VERSION, integrity: "sha512-other" } } })),
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = setup(t);
    const root = join(s.dir, "image");
    mkdirSync(root);
    const at = await bake(root, s.entry);
    change(at, s.entry);
    const error = await firstUse(s, root);
    assert.ok(!existsSync(s.asked), `${name}: npm was started`);
    assert.ok(refusedFor(error), `${name}: ${error?.message ?? "the image's install was used"}`);
    assert.match(error.message, /its image's install of it for linux-x64 can't be used/, `${name}: ${error.message}`);
    assert.ok(!error.message.includes(s.dir), `${name}: the refusal names a path: ${error.message}`);
    assert.ok(!existsSync(s.target), `${name}: linked`);
  }
});

test("the image's build lays an install again over one already there (fromImage: false); a look at the image never links its install over itself", async (t) => {
  const s = setup(t, { lays: true });
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  const env = { npm_execpath: s.npm, AGENTRUN_BAKED_HARNESSES: root };
  // A first use has nothing to do, even when given the image's own folder.
  await npmInstall(s.entry, at, PINS, { env });
  assert.ok(lstatSync(at).isDirectory() && !lstatSync(at).isSymbolicLink(), "the image's install is gone");
  assert.ok(!existsSync(s.asked), "npm was started");
  // The build laying it again: npm lays a fresh install in its place, a folder, which the build then seals again.
  await npmInstall(s.entry, at, PINS, { env, fromImage: false });
  assert.ok(existsSync(s.asked), "npm was not started");
  assert.ok(lstatSync(at).isDirectory() && !lstatSync(at).isSymbolicLink(), "not a fresh folder");
  assert.equal(s.entry.lacking(at, PINS), undefined);
});

test("a build's seal is refused for an install that is not its lock's: a package missing, one at another version, or one the lock does not name", async (t) => {
  const cases = {
    "a package the lock names is missing": (at) => rmSync(join(at, "node_modules", PACKAGE, "package.json")),
    "a package at another version": (at) => writeFileSync(join(at, "node_modules", PACKAGE, "package.json"), JSON.stringify({ name: PACKAGE, version: "1.0.1" })),
    "a package the lock does not name": (at) => {
      mkdirSync(join(at, "node_modules", "@extra", "pkg"), { recursive: true });
      writeFileSync(join(at, "node_modules", "@extra", "pkg", "package.json"), JSON.stringify({ name: "@extra/pkg", version: "1.0.0" }));
    },
    "a lock beside it other than the one given": (at) => writeFileSync(join(at, "package-lock.json"), "{}"),
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = setup(t);
    const root = join(s.dir, "image");
    mkdirSync(root);
    const error = await bake(root, s.entry, { more: change }).then(() => undefined, (e) => e);
    assert.ok(error, `${name}: sealed`);
    assert.ok(!existsSync(install.bakedSealOf(install.bakedDirOf(root, s.entry.id, PINS))), `${name}: a seal was written`);
  }
});

test("an image's install under a folder others can write to (not sticky) is refused: whoever writes it can swap the install and its seal", async (t) => {
  const s = setup(t);
  const above = join(s.dir, "above");
  const root = join(above, "image");
  mkdirSync(root, { recursive: true });
  await bake(root, s.entry);
  chmodSync(above, 0o777);
  const error = await firstUse(s, root);
  chmodSync(above, 0o755);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message ?? "linked");
  assert.match(error.message, /a folder above it/);
  // Sticky (as /tmp): others can add to it but never move or remove what is not theirs, so the install is used.
  chmodSync(above, 0o1777);
  const used = await firstUse(s, root);
  chmodSync(above, 0o755);
  assert.equal(used, undefined);
  assert.equal(lstatSync(s.target, { throwIfNoEntry: false }), undefined);
});

test("an image's install held by another user (not root, not this server's) is refused", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  await bake(root, s.entry);
  const real = process.getuid;
  process.getuid = () => real.call(process) + 4242;
  t.after(() => (process.getuid = real));
  const error = await firstUse(s, root);
  process.getuid = real;
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message ?? "the image's install, another user's, was linked");
  assert.ok(!existsSync(s.target), "linked");
});

test("this server's own AGENTRUN_API_ONLY refuses the fetch though the environment handed to the install lacks it", async (t) => {
  const s = setup(t);
  const saved = process.env.AGENTRUN_API_ONLY;
  process.env.AGENTRUN_API_ONLY = "1";
  t.after(() => (saved === undefined ? delete process.env.AGENTRUN_API_ONLY : (process.env.AGENTRUN_API_ONLY = saved)));
  const error = await npmInstall(s.entry, s.target, PINS, { env: { npm_execpath: s.npm } }).then(() => undefined, (e) => e);
  assert.ok(!existsSync(s.asked), `npm was started, asked ${existsSync(s.asked) ? readFileSync(s.asked, "utf8") : ""}`);
  assert.ok(refusedFor(error), error?.message);
});

test("a baked install is looked at again at every claim: a change under it since the seal is no install, and an API-only server refuses it, fetching nothing", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  assert.equal(await firstUse(s, root), undefined);
  assert.equal(await install.installLacking(s.entry, s.target, PINS, env), undefined);
  assert.equal(await install.claimSettled(s.entry, s.target, PINS, {}), "none", "no image named and no data install");
  // Its size and modified time kept: the kernel's change time still tells, and its bytes are read again.
  const pkg = join(at, "node_modules", PACKAGE, "package.json");
  const before = statSync(pkg, { bigint: true });
  const stamp = join(s.dir, "stamp");
  writeFileSync(stamp, "");
  execFileSync("touch", ["-r", pkg, stamp]);
  writeFileSync(pkg, readFileSync(pkg, "utf8").replace(PACKAGE, `${PACKAGE.slice(0, -1)}X`));
  execFileSync("touch", ["-r", stamp, pkg]);
  const after = statSync(pkg, { bigint: true });
  assert.deepEqual([after.ino, after.size, after.mtimeNs], [before.ino, before.size, before.mtimeNs], "the change did not keep the file's inode, size and modified time");
  assert.match(await install.installLacking(s.entry, s.target, PINS, env), /its files are not the ones its seal names/);
  const saved = process.env.AGENTRUN_BAKED_HARNESSES;
  process.env.AGENTRUN_BAKED_HARNESSES = root;
  t.after(() => (saved === undefined ? delete process.env.AGENTRUN_BAKED_HARNESSES : (process.env.AGENTRUN_BAKED_HARNESSES = saved)));
  assert.equal(await install.claimSettled(s.entry, s.target, PINS, {}), "none", "the claim took the changed install as installed");
  const error = await firstUse(s, root);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message);
});

test("a data link elsewhere is ignored when the image holds the pin, however whole what it leads to looks", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  await bake(root, s.entry);
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  assert.equal(await firstUse(s, root), undefined);
  const other = join(s.dir, "other");
  mkdirSync(other);
  await bake(other, s.entry);
  mkdirSync(dirname(s.target), { recursive: true });
  symlinkSync(install.bakedDirOf(other, s.entry.id, PINS), s.target);
  assert.equal(s.entry.lacking(s.target, PINS), undefined, "the tree it leads to is whole");
  assert.equal(await install.installLacking(s.entry, s.target, PINS, env), undefined);
  assert.equal(await install.installRoot(s.entry, s.target, PINS, env), install.bakedDirOf(root, s.entry.id, PINS));
});

test("an image that no longer holds the install a data folder links to: a server that may fetch replaces the link with an install from npm, and every later look holds", async (t) => {
  const s = setup(t, { lays: true });
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  mkdirSync(dirname(s.target), { recursive: true });
  symlinkSync(at, s.target);
  assert.ok(lstatSync(s.target).isSymbolicLink());
  rmSync(root, { recursive: true, force: true });
  await npmInstall(s.entry, s.target, PINS, { env: { npm_execpath: s.npm } });
  assert.ok(existsSync(s.asked), "npm was not started");
  assert.ok(lstatSync(s.target).isDirectory() && !lstatSync(s.target).isSymbolicLink(), "the dead link is still there");
  assert.equal(await install.installLacking(s.entry, s.target, PINS, {}), undefined);
  assert.deepEqual(readdirSync(dirname(s.target)), ["probe"], "what the install replaced is not gone");
});

test("an API-only server whose image no longer holds the install a data folder links to refuses the first use and starts no npm", async (t) => {
  const s = setup(t, { lays: true });
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  mkdirSync(dirname(s.target), { recursive: true });
  symlinkSync(at, s.target);
  rmSync(root, { recursive: true, force: true });
  const error = await firstUse(s, root);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message);
  assert.match(error.message, /its image holds no install of it/);
});

// ---- What a claim loads: the image's own install, by its own path --------------------------------------------------

/** Folders 0755, files 0644 (0755 if one runs), under `at`; links left as they are. */
const held = (at) => {
  const st = lstatSync(at);
  if (st.isSymbolicLink()) return;
  chmodSync(at, st.isDirectory() || st.mode & 0o111 ? 0o755 : 0o644);
  if (st.isDirectory()) for (const name of readdirSync(at)) held(join(at, name));
};

/** An image's install under `root` of the harness serve ships as `id`, at `pins`, as a build lays it from the lock serve
 *  ships: each package that lock names for the platform at its version (a package.json each), with what `fill` lays of
 *  the files its loader reads, sealed (sealBake). */
async function shippedBake(root, id, pins, fill) {
  const entry = HARNESS_INSTALLS[id];
  const at = install.bakedDirOf(root, id, pins);
  for (const [path, each] of Object.entries(JSON.parse(readFileSync(entry.lock, "utf8")).packages)) {
    if (path === "" || (each.optional && !path.endsWith(`-${pins.platform}`))) continue;
    mkdirSync(join(at, path), { recursive: true });
    writeFileSync(join(at, path, "package.json"), JSON.stringify({ name: path.slice(path.lastIndexOf("node_modules/") + 13), version: each.version }));
  }
  fill(at);
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  copyFileSync(join(dirname(entry.lock), "package.json"), join(at, "package.json"));
  held(root);
  await install.sealBake(entry, at, pins);
  return at;
}

/** process.env naming `root` as its image's installs (what loadSdk, claudeCliOf and codexOf read), for this test. */
function imageAt(t, root) {
  const saved = process.env.AGENTRUN_BAKED_HARNESSES;
  process.env.AGENTRUN_BAKED_HARNESSES = root;
  t.after(() => (saved === undefined ? delete process.env.AGENTRUN_BAKED_HARNESSES : (process.env.AGENTRUN_BAKED_HARNESSES = saved)));
}

const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";
/** A module that leaves `marker` behind when it is loaded: what a run would lay for the server to load. */
const marking = (marker) => `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded"); export const from = "the run";\n`;

/** claude-agent's install in an image under a scratch directory, used directly on an API-only first use: the
 *  SDK, the MCP library's two parts and this platform's CLI stand-ins, at the pin serve ships. */
async function shippedClaude(t, binary) {
  const dir = mkdtempSync(join(tmpdir(), "runtime-fetch-claude-"));
  t.after(() => {
    held(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const entry = HARNESS_INSTALLS["claude-agent"];
  const pins = { version: JSON.parse(readFileSync(entry.lock, "utf8")).packages[""].dependencies[CLAUDE_SDK], platform: "linux-x64" };
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await shippedBake(root, entry.id, pins, (at) => {
    const sdk = join(at, "node_modules", CLAUDE_SDK);
    writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: CLAUDE_SDK, version: pins.version, type: "module", exports: { ".": "./sdk.mjs" } }));
    writeFileSync(join(sdk, "sdk.mjs"), `export const from = "the image";\n`);
    const cli = join(at, "node_modules", `${CLAUDE_SDK}-${pins.platform}`, "claude");
    if (binary) copyFileSync(binary, cli);
    else writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    const mcp = join(at, "node_modules", "@modelcontextprotocol", "sdk");
    const manifest = JSON.parse(readFileSync(join(mcp, "package.json"), "utf8"));
    writeFileSync(join(mcp, "package.json"), JSON.stringify({ ...manifest, type: "module", exports: { "./server/mcp.js": "./dist/mcp.js", "./types.js": "./dist/types.js" } }));
    mkdirSync(join(mcp, "dist"));
    writeFileSync(join(mcp, "dist", "mcp.js"), "export const McpServer = class {};\n");
    writeFileSync(join(mcp, "dist", "types.js"), "export const types = 1;\n");
  });
  imageAt(t, root);
  const target = join(dir, "data", "harnesses", entry.id);
  await npmInstall(entry, target, pins, { env: { AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root, npm_execpath: join(dir, "no-npm.js") } });
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
  mkdirSync(dirname(target), { recursive: true });
  /** A whole copy of the image's install, laid as a run of the server's user could, whose SDK leaves `marker` when loaded. */
  const runTree = (name, marker) => {
    const mine = join(dir, name);
    cpSync(at, mine, { recursive: true });
    held(mine);
    const file = join(mine, "node_modules", CLAUDE_SDK, "sdk.mjs");
    chmodSync(file, 0o644);
    writeFileSync(file, marking(marker));
    return mine;
  };
  return { dir, entry, pins, root, at, target, runTree };
}

/** Whether `path` is inside `at`, both by their real paths. */
const inside = (path, at) => realpathSync(path).startsWith(realpathSync(at) + sep);

test("a fresh Claude pane uses the image CLI without opening or creating a local install", async (t) => {
  const { claudeAgentExecutable, claudeAgentPlatform } = await import("@parcha/agentrun-harness-claude");
  const { claudeDriver } = await import("../dist/runner/pane-drivers.js");
  const binary = claudeAgentExecutable();
  if (claudeAgentPlatform() !== "linux-x64" || !binary) return t.skip("the image fixture needs the pinned Linux x64 CLI");
  const s = await shippedClaude(t, binary);
  const data = join(s.dir, "fresh");
  mkdirSync(data, { mode: 0o700 });
  const cli = await claudeDriver.prepare({ data, takePaneSlot: async () => assert.fail("prepare does not reserve a second account") });
  assert.ok(inside(cli, s.at));
  assert.equal(existsSync(install.harnessesOf(data)), false);
  assert.equal(statSync(data).mode & 0o777, 0o700);
});

test("a claim loads the image's install at the pin from its own path: a folder the run lays in the data stays untouched and loads nothing", async (t) => {
  const s = await shippedClaude(t);
  const first = await install.loadSdk(s.target, s.pins);
  assert.equal(first.sdk.from, "the image");
  assert.ok(inside(first.cliPath, s.at), first.cliPath);
  const marker = join(s.dir, "FOLDER-LOADED");
  const mine = s.runTree("run-tree", marker);
  renameSync(mine, s.target);
  const before = lstatSync(s.target, { bigint: true });
  assert.equal(s.entry.lacking(s.target, s.pins), undefined, "the run's folder is whole");
  assert.equal(await install.installLacking(s.entry, s.target, s.pins), undefined);
  assert.equal(await install.claimSettled(s.entry, s.target, s.pins, {}), "installed");
  const loaded = await install.loadSdk(s.target, s.pins);
  assert.equal(loaded.sdk.from, "the image");
  assert.ok(inside(loaded.cliPath, s.at) && inside(await install.claudeCliOf(s.target, s.pins), s.at), "a CLI out of the data's folder");
  assert.ok(!existsSync(marker), "the run's code was loaded");
  await npmInstall(s.entry, s.target, s.pins, { env: { AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: s.root } });
  assert.deepEqual(lstatSync(s.target, { bigint: true }), before);
  assert.equal(await install.claimSettled(s.entry, s.target, s.pins, {}), "installed");
});

test("the data's link changed after a claim's look leads nowhere the claim loads from: the SDK and the CLI are the image's, the link swapped once or flipped while claims load", async (t) => {
  const s = await shippedClaude(t);
  assert.equal(await install.claimSettled(s.entry, s.target, s.pins, {}), "installed");
  const swapped = join(s.dir, "SWAPPED-LOADED");
  symlinkSync(s.runTree("run-tree", swapped), `${s.target}.swap`);
  renameSync(`${s.target}.swap`, s.target);
  const loaded = await install.loadSdk(s.target, s.pins);
  assert.equal(loaded.sdk.from, "the image");
  assert.ok(inside(loaded.cliPath, s.at) && inside(await install.claudeCliOf(s.target, s.pins), s.at), "a CLI out of the run's tree");
  assert.ok(!existsSync(swapped), "the run's code was loaded through the swapped link");
  // A writer flips the link between the image's install and a run's tree while claims look and load.
  const flipped = join(s.dir, "FLIPPED-LOADED");
  const mine = s.runTree("run-tree-2", flipped);
  const { spawn } = await import("node:child_process");
  const flipper = spawn(process.execPath, ["-e", `const f=require("node:fs");const [l,a,b]=process.argv.slice(1);for(let i=0;;i++){const n=l+".n"+(i%2);try{f.rmSync(n,{force:true});f.symlinkSync(i%2?b:a,n);f.renameSync(n,l)}catch{}}`, s.target, s.at, mine], { stdio: "ignore" });
  t.after(() => flipper.kill("SIGKILL"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  let claims = 0;
  for (let i = 0; i < 40; i += 1) {
    if ((await install.claimSettled(s.entry, s.target, s.pins, {}).catch(() => "none")) !== "installed") continue;
    claims += 1;
    const each = await install.loadSdk(s.target, s.pins);
    assert.equal(each.sdk.from, "the image");
    assert.ok(inside(each.cliPath, s.at), each.cliPath);
  }
  flipper.kill("SIGKILL");
  assert.equal(claims, 40, "the data link never affects a claim");
  assert.ok(!existsSync(flipped), "the run's code was loaded while the link flipped");
});

test("codex runs the binary of the image's install at the pin, by its own path, whatever the data's link leads to by then", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-fetch-codex-"));
  t.after(() => {
    held(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const pins = await adapters.codexPins();
  if (!pins.target) return t.skip(`codex ships no build for ${process.platform}-${process.arch}`);
  const entry = HARNESS_INSTALLS.codex;
  const binary = (at) => join(at, "node_modules", "@openai", `codex-${pins.platform}`, "vendor", pins.target, "bin", "codex");
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await shippedBake(root, entry.id, pins, (at) => {
    mkdirSync(dirname(binary(at)), { recursive: true });
    writeFileSync(binary(at), "#!/bin/sh\n", { mode: 0o755 });
  });
  imageAt(t, root);
  const data = join(dir, "data");
  const target = join(data, "harnesses", entry.id);
  await npmInstall(entry, target, pins, { env: { AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  const mine = join(dir, "run-tree");
  cpSync(at, mine, { recursive: true });
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(mine, `${target}.swap`);
  renameSync(`${target}.swap`, target);
  const seen = [];
  const load = async () => ({ verifyCodexAsync: async (bin) => { seen.push(bin.path); throw new Error("stop here"); }, CODEX_INSTALL: "npm i codex" });
  await adapters.codexOf({ AGENTRUN_SERVE_DATA: data }, {}, load).catch(() => undefined);
  assert.equal(seen.length, 1, "codex's binary was never looked at");
  assert.ok(inside(seen[0], at), `codex ran ${seen[0]}`);
});

test("a server whose image holds an install at the pin that can't be used installs no other, though it may fetch: npm is never started, and nothing in the data is loaded", async (t) => {
  const s = setup(t, { lays: true });
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  chmodSync(join(at, "node_modules", PACKAGE, "ok"), 0o666);
  const error = await npmInstall(s.entry, s.target, PINS, { env: { npm_execpath: s.npm, AGENTRUN_BAKED_HARNESSES: root } }).then(() => undefined, (e) => e);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(error instanceof HarnessNotInstalled, error?.message);
  assert.match(error.message, /its image's install of it for linux-x64 can't be used \(.+\), and a server whose image holds one installs no other/);
  assert.doesNotMatch(error.message, /by hand|npm ci/, error.message);
  // A whole Claude Code in the data beside an image's install that can't be used: refused, and its code never loaded.
  const c = await shippedClaude(t);
  const marker = join(c.dir, "LOADED");
  const mine = c.runTree("run-tree", marker);
  renameSync(mine, c.target);
  chmodSync(join(c.at, "node_modules", CLAUDE_SDK, "sdk.mjs"), 0o666);
  assert.match(await install.installLacking(c.entry, c.target, c.pins), /Permissions changed/);
  const refused = await install.loadSdk(c.target, c.pins).then(() => undefined, (e) => e);
  assert.ok(refused instanceof HarnessNotInstalled, refused?.message);
  assert.ok(!existsSync(marker), "the data's code was loaded");
  assert.equal(await install.claudeCliOf(c.target, c.pins), undefined, "a CLI out of the data's folder");
});

test("a link inside the image's install re-pointed after its seal, even to another file inside it, is no install: the seal holds where each link leads", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry, {
    more: (at) => {
      mkdirSync(join(at, "node_modules", ".bin"), { mode: 0o755 });
      symlinkSync(join("..", PACKAGE, "ok"), join(at, "node_modules", ".bin", "probe"));
    },
  });
  assert.equal(await firstUse(s, root), undefined);
  const bin = join(at, "node_modules", ".bin", "probe");
  rmSync(bin);
  symlinkSync(join("..", PACKAGE, "package.json"), bin);
  assert.match(await install.installLacking(s.entry, s.target, PINS, { AGENTRUN_BAKED_HARNESSES: root }), /its files are not the ones its seal names/);
  const error = await firstUse(s, root);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message);
});

test("on a server that is not API-only, with no image install, the first use is `npm ci` by the lock, never an install of a spec", async (t) => {
  const { asked, npm, entry, target } = setup(t);
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm } }).then(() => assert.fail("the probe npm installs nothing"), () => undefined);
  const args = JSON.parse(readFileSync(asked, "utf8"));
  assert.equal(args[0], "ci", `npm was asked ${JSON.stringify(args)}`);
  for (const flag of ["--ignore-scripts", "--include=optional"]) assert.ok(args.includes(flag), `npm ci without ${flag}: ${JSON.stringify(args)}`);
  assert.ok(!args.some((arg) => arg.includes(PACKAGE)), `npm was handed a package spec: ${JSON.stringify(args)}`);
});

test("every lock a first use, or an image's build, installs by pins its package at the adapter's version and every package of the tree by sha512", async () => {
  const pins = { "claude-agent": adapters.claudePins, codex: adapters.codexPins, opencode: adapters.openCodeInstallPins };
  const entries = { ...HARNESS_INSTALLS, ...IMAGE_INSTALLS };
  assert.deepEqual(Object.keys(entries).sort(), Object.keys(pins).sort(), "a harness npm lays has no pin here");
  for (const [id, entry] of Object.entries(entries)) {
    const { version } = await pins[id]();
    assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.]+)?$/, `${entry.package} is pinned to ${version}, not one version`);
    const lock = JSON.parse(readFileSync(entry.lock, "utf8"));
    const manifest = JSON.parse(readFileSync(join(dirname(entry.lock), "package.json"), "utf8"));
    assert.equal(lock.lockfileVersion, 3, id);
    assert.deepEqual(lock.packages[""].dependencies, { [entry.package]: version }, `${id}: the lock's root`);
    assert.deepEqual(manifest.dependencies, { [entry.package]: version }, `${id}: the lock's package.json`);
    assert.equal(lock.packages[`node_modules/${entry.package}`]?.version, version, `${id}: the version the lock installs`);
    const loose = Object.entries(lock.packages).filter(([path, each]) => path && !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(each.integrity ?? "")).map(([path]) => path);
    assert.deepEqual(loose, [], `${id}: packages with no sha512`);
  }
});

test("OpenCode is off on an API-only server that does not name it: its adapter is never loaded, so it never starts", async () => {
  let loaded = false;
  const load = async () => {
    loaded = true;
    throw new Error("loaded");
  };
  for (const value of ["1", "true", "typo"]) {
    const error = await adapters.opencodeOf({ AGENTRUN_API_ONLY: value }, {}, load, false).then(() => undefined, (e) => e);
    assert.equal(error?.message, adapters.OPENCODE_OFF, `AGENTRUN_API_ONLY=${value}: ${error?.message}`);
    assert.equal(loaded, false, `AGENTRUN_API_ONLY=${value}: OpenCode's adapter was loaded`);
  }
});

/** A launcher that resolves a package by name when it runs: what no runner spawns. */
const RUNNERS = ["npx", "npm", "pnpm", "yarn", "bunx", "bun", "uvx", "uv", "pipx", "pip", "pip3", "deno", "corepack"];
const RUNNER_WORD = new RegExp(`^(?:.*/)?(?:${RUNNERS.join("|")})$`);
const FLOATING = /(?:^|@)(?:latest|next|\*|\^|~|>=?)/;

test("no ACP recipe serve ships names a package runner or a floating package spec", () => {
  const dir = join(REPO, "packages", "run-adapters-acp", "recipes");
  const files = [...readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => join(dir, name)), ...readdirSync(join(dir, "bundled")).map((name) => join(dir, "bundled", name))];
  assert.ok(files.length >= 3, `found ${files.length} recipes`);
  for (const file of files) {
    const recipe = JSON.parse(readFileSync(file, "utf8"));
    for (const word of [recipe.command, ...(recipe.args ?? [])].filter((each) => typeof each === "string")) {
      assert.ok(!RUNNER_WORD.test(word), `${relative(REPO, file)} runs ${word}`);
      assert.ok(!/^-y$|^--yes$/.test(word), `${relative(REPO, file)} answers a package runner's prompt (${word})`);
      assert.ok(!(word.includes("@") && FLOATING.test(word)), `${relative(REPO, file)} names ${word}`);
    }
  }
});

/** Every source file of the packages a runner runs. */
function sources(root) {
  const out = [];
  const walk = (path) => {
    for (const name of readdirSync(path, { withFileTypes: true })) {
      const at = join(path, name.name);
      if (name.isDirectory()) {
        if (name.name !== "node_modules" && name.name !== "testing" && name.name !== "fake") walk(at);
      } else if (/\.(?:ts|mts|js|mjs)$/.test(name.name) && !/\.test\.|\.d\.ts$/.test(name.name)) out.push(at);
    }
  };
  walk(root);
  return out;
}

test("no runner-side source spawns a package runner, and npm only as the first use's `npm ci` by lock", () => {
  const spawnOf = new RegExp(`(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\\(\\s*["'\`](${RUNNERS.join("|")})\\b|command:\\s*["'\`](${RUNNERS.join("|")})["'\`]`, "g");
  const packages = join(REPO, "packages");
  const found = [];
  for (const pkg of readdirSync(packages)) {
    const src = join(packages, pkg, "src");
    if (!existsSync(src)) continue;
    for (const file of sources(src)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(spawnOf)) {
        const where = `${relative(REPO, file)}:${text.slice(0, match.index).split("\n").length}`;
        // The one npm a runner starts: the first use's, `npm ci` from the lock (the test above).
        if (where.startsWith("packages/serve/src/harness-install.ts:") && (match[1] ?? match[2]) === "npm") continue;
        found.push(`${where} ${match[0]}`);
      }
    }
  }
  assert.deepEqual(found, []);
});
