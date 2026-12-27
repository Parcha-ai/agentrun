// The compiled code a run's process starts with (runner/run-compiled.ts, scripts/compile-runner.mjs): the image's build
// keeps what V8 compiled beside the runner's bundle, and a runner whose runs are users of their own hands each run's
// process a folder of links to it. A run can't write to that folder, can't name another one (by its server's setting or
// its own), and hands it to nothing it starts; a changed module is compiled again, its kept code unused; and where the
// runs are the runner's own user, none is handed out.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childArgv, childEnv, RUN_CHILD_BUNDLE } from "../dist/runner/run-child-host.js";
import { COMPILED, runCompiled } from "../dist/runner/run-compiled.js";
import { RUN_COMPILED_ENV, takeCompiled } from "../dist/runner/run-compiled-env.js";
import { compileRunner } from "../scripts/compile-runner.mjs";
import { scratch } from "./support.mjs";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const BUNDLE = join(PACKAGE, dirname(RUN_CHILD_BUNDLE));
const ME = process.getuid();
/** Users that are not this one, as a runner's slots are. */
const SLOTS = [ME + 1001, ME + 1002, ME + 1003];
const NODE = [process.execPath, "--max-semi-space-size=4"];
/** This process's environment without a compile cache of its own, which would be the one its children use. */
const { NODE_COMPILE_CACHE: _own, ...ENV } = process.env;

/** A folder of links as the runner makes it, its build's files at `bundle`. */
async function linked(t, bundle, uids = SLOTS) {
  const compiled = runCompiled(bundle, NODE, uids);
  t.after(() => compiled.close());
  await compiled.ready;
  return compiled;
}

/** A bundle's folder with `files` in the one folder a build leaves. */
async function built(t, files = { "a.cache": "kept" }) {
  const bundle = join(await scratch(t), "bundle");
  const at = join(bundle, COMPILED, "v1-build-0");
  mkdirSync(at, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
  return { bundle, at };
}

test("a runner's folder holds one link per slot's user, each to the build's files, under the name this machine's node gives that user, and only the runner can write to it", async (t) => {
  const { bundle, at } = await built(t);
  const compiled = runCompiled(bundle, NODE, SLOTS);
  assert.equal(compiled.folder, undefined, "none before its links are made: a run started now compiles");
  await compiled.ready;
  const folder = compiled.folder;
  assert.equal(statSync(folder).mode & 0o777, 0o755, "read by every user, written by the runner alone");
  assert.equal(statSync(folder).uid, ME);
  // This machine's own name for this user's folder, whose last part is the user.
  const probe = await scratch(t);
  const said = spawnSync(NODE[0], [NODE[1], "-e", `const m = require("node:module"); m.enableCompileCache(${JSON.stringify(probe)}); process.stdout.write(m.getCompileCacheDir())`], { encoding: "utf8", env: ENV });
  const mine = basename(said.stdout);
  assert.ok(mine.endsWith(`-${ME}`), mine);
  assert.deepEqual(readdirSync(folder).sort(), SLOTS.map((uid) => `${mine.slice(0, -String(ME).length)}${uid}`).sort());
  for (const name of readdirSync(folder)) {
    assert.ok(lstatSync(join(folder, name)).isSymbolicLink());
    assert.equal(readlinkSync(join(folder, name)), at);
  }
  compiled.close();
  assert.equal(existsSync(folder), false, "gone with its runner");
  assert.equal(compiled.folder, undefined);
  assert.equal(readFileSync(join(at, "a.cache"), "utf8"), "kept", "and the build's files are left");
});

test("no folder is handed out where a run could write to it (its runs are the runner's own user), or where the bundle holds no build's files, or more than one build's", async (t) => {
  const { bundle } = await built(t);
  assert.equal((await linked(t, bundle, [ME])).folder, undefined, "the runner's own user");
  assert.equal((await linked(t, bundle, [...SLOTS, ME])).folder, undefined, "the runner's own user among them");
  assert.equal((await linked(t, bundle, [])).folder, undefined, "no slots");
  assert.equal((await linked(t, await scratch(t))).folder, undefined, "nothing kept");
  mkdirSync(join(bundle, COMPILED, "another"));
  assert.equal((await linked(t, bundle)).folder, undefined, "a folder that is not the build's one");
  const { bundle: whole } = await built(t);
  const broken = runCompiled(whole, [join(whole, "no-such-node")], SLOTS);
  await broken.ready;
  assert.equal(broken.folder, undefined, "a node that gives no name");
});

test("a run's folder of compiled code is named by its runner alone: nothing in its runner's environment names one or turns Node's own on", () => {
  const theirs = { [RUN_COMPILED_ENV]: "/tmp/theirs", NODE_COMPILE_CACHE: "/tmp/theirs", NODE_COMPILE_CACHE_PORTABLE: "1" };
  const none = childEnv({ PATH: "/bin", ...theirs }, Buffer.alloc(0), {}, () => {});
  for (const name of Object.keys(theirs)) assert.equal(none[name], undefined, `${name} from the runner's environment`);
  const given = childEnv({ PATH: "/bin", ...theirs }, Buffer.alloc(0), { [RUN_COMPILED_ENV]: "/runner/own" }, () => {});
  assert.equal(given[RUN_COMPILED_ENV], "/runner/own", "the runner's own");
  assert.equal(given.NODE_COMPILE_CACHE, undefined);
});

test("a run's process takes the folder off its environment before it uses it, so nothing it starts inherits it; one Node can't use changes nothing", () => {
  const env = { [RUN_COMPILED_ENV]: "/runner/own", PATH: "/bin" };
  const used = [];
  takeCompiled(env, (folder) => used.push([folder, RUN_COMPILED_ENV in env]));
  assert.deepEqual(used, [["/runner/own", false]]);
  assert.deepEqual(env, { PATH: "/bin" });
  takeCompiled(env, () => assert.fail("no folder, none enabled"));
  takeCompiled({ [RUN_COMPILED_ENV]: "/runner/own" }, () => { throw new Error("Node can't"); });
  const code = `await import(${JSON.stringify(pathToFileURL(join(BUNDLE, "run-child-oom.js")).href)}); const { getCompileCacheDir } = await import("node:module"); const { execFileSync } = await import("node:child_process"); console.log(JSON.stringify([getCompileCacheDir() !== undefined, Object.keys(process.env).filter((name) => /COMPILE/.test(name)), execFileSync("/usr/bin/env", { encoding: "utf8" }).split("\\n").filter((line) => /COMPILE/.test(line))]))`;
  const dir = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  try {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...ENV, [RUN_COMPILED_ENV]: dir } });
    assert.equal(ran.stdout.trim(), JSON.stringify([true, [], []]), ran.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a changed module is compiled again and its kept code not used, through a folder nothing can be written to", async (t) => {
  const dir = await scratch(t);
  const [module, cache] = [join(dir, "one.mjs"), join(dir, "cache")];
  const say = (word) => writeFileSync(module, `export const word = () => ${JSON.stringify(word)};\nconsole.log(word());\n`);
  const run = (extra = {}) => spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import("node:module"); m.enableCompileCache(${JSON.stringify(cache)}); await import(${JSON.stringify(pathToFileURL(module).href)});`], { encoding: "utf8", env: { ...ENV, NODE_DEBUG_NATIVE: "COMPILE_CACHE", ...extra } });
  say("first");
  assert.match(run().stdout, /^first$/m);
  const [folder] = readdirSync(cache);
  const kept = () => readdirSync(join(cache, folder)).map((name) => [name, readFileSync(join(cache, folder, name)).toString("base64")]);
  const before = kept();
  assert.ok(before.length > 0, "something was kept");
  assert.match(run().stderr, /one\.mjs.* was accepted/, "unchanged: the kept code is the one used");
  spawnSync("chmod", ["-R", "a-w", cache]);
  t.after(() => spawnSync("chmod", ["-R", "u+w", cache]));
  say("other");
  const changed = run();
  assert.match(changed.stdout, /^other$/m, "what the file says now");
  assert.doesNotMatch(changed.stderr, /one\.mjs.* was accepted/, "never the kept code");
  if (ME !== 0) assert.deepEqual(kept(), before, "and nothing was written");
});

test("the build's step keeps what a run's process compiles, readable by all and written by its owner alone, and a run's process reads it through its runner's links", { timeout: 120_000 }, async (t) => {
  // A copy, so the package's own bundle is left as its build made it.
  const bundle = join(PACKAGE, "dist", `runner-bundle-compiled-${process.pid}`);
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  cpSync(BUNDLE, bundle, { recursive: true, filter: (from) => basename(from) !== COMPILED });
  const { files, bytes } = await compileRunner(bundle);
  assert.ok(files >= 50 && bytes > 0, `${files} files, ${bytes} bytes`);
  const [name, ...more] = readdirSync(join(bundle, COMPILED));
  assert.deepEqual(more, [], "one build's folder");
  assert.equal(readdirSync(bundle).filter((one) => one.startsWith(".compiled-")).length, 0, "nothing of its making left");
  const at = join(bundle, COMPILED, name);
  assert.equal(statSync(at).mode & 0o777, 0o755);
  for (const file of readdirSync(at)) assert.equal(statSync(join(at, file)).mode & 0o777, 0o644, file);
  const compiled = await linked(t, bundle);
  // This test's own user in a slot's place: the link its node looks for, to the same files.
  const mine = join(await scratch(t), "links");
  mkdirSync(mine);
  const link = readdirSync(compiled.folder)[0];
  cpSync(join(compiled.folder, link), join(mine, link.replace(/\d+$/, String(ME))), { recursive: true, verbatimSymlinks: true });
  const [program, ...args] = childArgv({}, pathToFileURL(`${bundle}/`).href);
  // Its keys' pipe (3) and its runner's channel (4), each at its end: it loads what it starts with and exits.
  const ran = spawnSync(program, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"], env: { PATH: ENV.PATH, HOME: ENV.HOME, NODE_DEBUG_NATIVE: "COMPILE_CACHE", [RUN_COMPILED_ENV]: mine } });
  assert.equal(ran.status, 0, ran.stderr.slice(-600));
  const used = ran.stderr.split("\n").filter((line) => / was accepted/.test(line)).length;
  assert.ok(used >= files * 0.9, `${used} of ${files} kept files used`);
});
