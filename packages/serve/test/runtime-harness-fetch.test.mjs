// Nothing on a runner resolves a package at run time unless it is pinned, and an API-only server fetches nothing at all:
//   - a first-use install (harness-install.ts npmInstall) on an API-only server never starts npm: it links the image's
//     own install at the pin (AGENTRUN_BAKED_HARNESSES) when there is one, and fails, saying so, when there is none;
//   - the image's install is used only when nobody else can write to it;
//   - on any other server the first use is `npm ci` from the lock serve ships, every package held to its sha512;
//   - OpenCode, which installs its plugin package from npm each time it starts, is off on an API-only server;
//   - no ACP recipe serve ships names a package runner, and no source of a runner-side package spawns one.
// npm here is a script of the test's (npm_execpath), which writes what it was asked into a file and installs nothing.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

/** A scratch directory with a lock for PACKAGE alone, an npm that writes its argv to `asked` and fails, and the entry an
 *  install checks (the package's file in place). */
function setup(t) {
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
  writeFileSync(join(locks, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [PACKAGE]: VERSION } } } }));
  const asked = join(dir, "npm-asked.json");
  const npm = join(dir, "npm-cli.js");
  writeFileSync(npm, `require("node:fs").writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2))); process.stderr.write("probe npm installs nothing"); process.exit(1);\n`);
  const entry = { id: "probe", label: "Probe", package: PACKAGE, lock: join(locks, "package-lock.json"), lacking: (at) => (existsSync(join(at, "node_modules", PACKAGE, "ok")) ? undefined : `${PACKAGE}@${VERSION}`) };
  return { dir, asked, npm, entry, target: join(dir, "data", "harnesses", "probe") };
}

/** An image's install of the probe at PINS under `root`, whole. */
function bake(root, entry, mode = 0o755) {
  const at = install.bakedDirOf(root, entry.id, PINS);
  mkdirSync(join(at, "node_modules", PACKAGE), { recursive: true });
  writeFileSync(join(at, "node_modules", PACKAGE, "ok"), "");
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
    const at = bake(root, entry);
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
  const at = bake(root, entry);
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  assert.equal(readlinkSync(target), at);
  assert.deepEqual(readdirSync(dirname(target)), ["probe"], "what the link replaced is not gone");
});

test("an image's install others can write to, one at another pin, or one not whole is never used: an API-only server still fetches nothing", async (t) => {
  const cases = {
    "group-writable folder": (root, entry) => bake(root, entry, 0o775),
    "another version": (root, entry) => {
      const at = install.bakedDirOf(root, entry.id, { ...PINS, version: "0.9.0" });
      mkdirSync(join(at, "node_modules", PACKAGE), { recursive: true });
      writeFileSync(join(at, "node_modules", PACKAGE, "ok"), "");
    },
    "not whole": (root, entry) => mkdirSync(install.bakedDirOf(root, entry.id, PINS), { recursive: true }),
    "a relative root": () => undefined,
    "a file deep inside others can write to": (root, entry) => {
      const at = bake(root, entry);
      chmodSync(join(at, "node_modules", PACKAGE, "ok"), 0o666);
    },
    "a folder deep inside others can write to": (root, entry) => {
      const at = bake(root, entry);
      chmodSync(join(at, "node_modules", PACKAGE), 0o777);
    },
    "a link inside that leads out of the install": (root, entry) => {
      const at = bake(root, entry);
      const elsewhere = join(dirname(root), "elsewhere");
      mkdirSync(elsewhere, { mode: 0o755 });
      writeFileSync(join(elsewhere, "ok"), "");
      rmSync(join(at, "node_modules", PACKAGE), { recursive: true });
      symlinkSync(elsewhere, join(at, "node_modules", PACKAGE));
    },
    "a link inside that resolves nowhere": (root, entry) => {
      const at = bake(root, entry);
      symlinkSync(join(root, "gone"), join(at, "node_modules", "dangling"));
    },
  };
  for (const [name, lay] of Object.entries(cases)) {
    const { dir, asked, npm, entry, target } = setup(t);
    const root = join(dir, "image");
    mkdirSync(root, { mode: 0o755 });
    lay(root, entry);
    const given = name === "a relative root" ? relative(process.cwd(), root) : root;
    if (name === "a relative root") bake(root, entry);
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
  const at = bake(root, entry);
  mkdirSync(join(at, "node_modules", ".bin"), { mode: 0o755 });
  symlinkSync(join("..", PACKAGE, "ok"), join(at, "node_modules", ".bin", "probe"));
  await npmInstall(entry, target, PINS, { env: { npm_execpath: npm, AGENTRUN_API_ONLY: "1", AGENTRUN_BAKED_HARNESSES: root } });
  assert.ok(!existsSync(asked));
  assert.equal(readlinkSync(target), at);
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
