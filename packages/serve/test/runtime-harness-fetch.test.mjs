// Nothing on a runner resolves a package at run time unless it is pinned, and an API-only server fetches nothing at all:
//   - a first-use install (harness-install.ts npmInstall) on an API-only server never starts npm: it links the image's
//     own install at the pin (AGENTRUN_BAKED_HARNESSES) when there is one, and fails, saying so, when there is none;
//   - the image's install is used only when nobody else can write to it;
//   - on any other server the first use is `npm ci` from the lock serve ships, every package held to its sha512;
//   - OpenCode, which installs its plugin package from npm each time it starts, is off on an API-only server;
//   - no ACP recipe serve ships names a package runner, and no source of a runner-side package spawns one.
// npm here is a script of the test's (npm_execpath), which writes what it was asked into a file and installs nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const install = await import("../dist/harness-install.js");
const { npmInstall, HarnessNotInstalled, HARNESS_INSTALLS } = install;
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

test("an image's install at the pin is linked into the data's harness folder, and npm is never started, API-only or not", async (t) => {
  for (const apiOnly of ["1", ""]) {
    const { dir, asked, npm, entry, target } = setup(t);
    const root = join(dir, "image");
    mkdirSync(root);
    const at = await bake(root, entry);
    await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: apiOnly, AGENTRUN_BAKED_HARNESSES: root } });
    assert.ok(!existsSync(asked), `npm was started with the image's install there (API-only ${apiOnly || "off"})`);
    assert.ok(lstatSync(target).isSymbolicLink(), "the data's harness folder is not a link to the image's install");
    assert.equal(realpathSync(target), realpathSync(at));
    assert.equal(entry.lacking(target, PINS), undefined);
  }
});

test("an install from npm already in the data's folder is replaced by the link to the image's install", async (t) => {
  const { dir, asked, npm, entry, target } = setup(t);
  mkdirSync(join(target, "node_modules"), { recursive: true });
  writeFileSync(join(target, "node_modules", "stale"), "");
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await bake(root, entry);
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  assert.equal(readlinkSync(target), at);
  assert.deepEqual(readdirSync(dirname(target)), ["probe"], "what the link replaced is not gone");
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
    assert.ok(!existsSync(target) || !lstatSync(target).isSymbolicLink(), `${name}: linked`);
  }
});

test("a link inside the image's install that stays inside it (npm's bin links) is no reason to pass it over", async (t) => {
  const { dir, asked, npm, entry, target } = setup(t);
  const root = join(dir, "image");
  mkdirSync(root);
  const at = await bake(root, entry, {
    more: (at) => {
      mkdirSync(join(at, "node_modules", ".bin"), { mode: 0o755 });
      symlinkSync(join("..", PACKAGE, "ok"), join(at, "node_modules", ".bin", "probe"));
    },
  });
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  assert.equal(readlinkSync(target), at);
});

/** The first use of the probe with the image at `root` on an API-only server: its error, or none when it linked. */
const firstUse = (s, root, more = {}) => npmInstall(s.entry, s.target, PINS, { env: { npm_execpath: s.npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root, ...more } }).then(() => undefined, (e) => e);

test("an image's install not as its build sealed it is never linked: its bytes changed, cut short, no seal, a seal others can write, or laid from another lock", async (t) => {
  const cases = {
    "a file's bytes changed since the seal": (at) => writeFileSync(join(at, "node_modules", PACKAGE, "ok"), "changed"),
    "a file added since the seal": (at) => writeFileSync(join(at, "node_modules", PACKAGE, "index.js"), "export {};\n"),
    "cut short: a file of it gone since the seal": (at) => rmSync(join(at, "node_modules", PACKAGE, "package.json")),
    "no seal": (at) => rmSync(install.bakedSealOf(at)),
    "a seal others can write to": (at) => chmodSync(install.bakedSealOf(at), 0o666),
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
    assert.ok(refusedFor(error), `${name}: ${error?.message ?? "the image's install was linked"}`);
    assert.match(error.message, /its image's install of it for linux-x64 can't be used/, `${name}: ${error.message}`);
    assert.ok(!error.message.includes(s.dir), `${name}: the refusal names a path: ${error.message}`);
    assert.ok(!existsSync(s.target), `${name}: linked`);
  }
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

test("an image's install under a folder others can write to (not sticky) is never linked: whoever writes it can swap the install and its seal", async (t) => {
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
  // Sticky (as /tmp): others can add to it but never move or remove what is not theirs, so the install is used.
  chmodSync(above, 0o1777);
  const linked = await firstUse(s, root);
  chmodSync(above, 0o755);
  assert.equal(linked, undefined);
  assert.equal(realpathSync(s.target), realpathSync(install.bakedDirOf(root, s.entry.id, PINS)));
});

test("an image's install held by another user (not root, not this server's) is never linked", async (t) => {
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

test("a linked install is looked at again at every claim: a change under it since the link is no install, and an API-only server refuses it, fetching nothing", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  const at = await bake(root, s.entry);
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  assert.equal(await firstUse(s, root), undefined);
  assert.equal(await install.installLacking(s.entry, s.target, PINS, env), undefined);
  assert.equal(await install.claimSettled(s.entry, s.target, PINS, {}).catch((e) => e), "none", "no image named: a link is no install");
  // Changed under the link, its size and modified time kept: the kernel's change time still tells, and its bytes are read again.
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

test("a data folder that links anywhere but the image's install at the pin is no install, however whole what it leads to looks", async (t) => {
  const s = setup(t);
  const root = join(s.dir, "image");
  mkdirSync(root);
  await bake(root, s.entry);
  const env = { AGENTRUN_BAKED_HARNESSES: root };
  assert.equal(await firstUse(s, root), undefined);
  const other = join(s.dir, "other");
  mkdirSync(other);
  await bake(other, s.entry);
  rmSync(s.target);
  symlinkSync(install.bakedDirOf(other, s.entry.id, PINS), s.target);
  assert.equal(s.entry.lacking(s.target, PINS), undefined, "the tree it leads to is whole");
  assert.match(await install.installLacking(s.entry, s.target, PINS, env), /links elsewhere/);
});

test("an image that no longer holds the install a data folder links to: a server that may fetch replaces the link with an install from npm, and every later look holds", async (t) => {
  const s = setup(t, { lays: true });
  const root = join(s.dir, "image");
  mkdirSync(root);
  await bake(root, s.entry);
  assert.equal(await firstUse(s, root), undefined);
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
  await bake(root, s.entry);
  assert.equal(await firstUse(s, root), undefined);
  rmSync(root, { recursive: true, force: true });
  const error = await firstUse(s, root);
  assert.ok(!existsSync(s.asked), "npm was started");
  assert.ok(refusedFor(error), error?.message);
  assert.match(error.message, /its image holds no install of it/);
});

test("on a server that is not API-only, with no image install, the first use is `npm ci` by the lock, never an install of a spec", async (t) => {
  const { asked, npm, entry, target } = setup(t);
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm } }).then(() => assert.fail("the probe npm installs nothing"), () => undefined);
  const args = JSON.parse(readFileSync(asked, "utf8"));
  assert.equal(args[0], "ci", `npm was asked ${JSON.stringify(args)}`);
  for (const flag of ["--ignore-scripts", "--include=optional"]) assert.ok(args.includes(flag), `npm ci without ${flag}: ${JSON.stringify(args)}`);
  assert.ok(!args.some((arg) => arg.includes(PACKAGE)), `npm was handed a package spec: ${JSON.stringify(args)}`);
});

test("every lock a first use installs by pins its package at the adapter's version and every package of the tree by sha512", async () => {
  const pins = { "claude-agent": adapters.claudePins, codex: adapters.codexPins };
  assert.deepEqual(Object.keys(HARNESS_INSTALLS).sort(), Object.keys(pins).sort(), "a harness that installs on first use has no pin here");
  for (const [id, entry] of Object.entries(HARNESS_INSTALLS)) {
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

test("OpenCode is off on an API-only server: its adapter is never loaded, so it never starts and installs its plugin from npm", async () => {
  let loaded = false;
  const load = async () => {
    loaded = true;
    throw new Error("loaded");
  };
  for (const value of ["1", "true", "typo"]) {
    const error = await adapters.opencodeOf({ AGENTRUN_API_ONLY: value }, {}, load, false).then(() => undefined, (e) => e);
    assert.equal(error?.message, adapters.OPENCODE_FETCHES, `AGENTRUN_API_ONLY=${value}: ${error?.message}`);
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
