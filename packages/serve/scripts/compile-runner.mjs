// The compiled code of a run's process, kept beside the bundle it starts from: `node scripts/compile-runner.mjs` (after
// bundle-runner.mjs) starts dist/runner-bundle/run-child.js as a runner does (run-child-host.ts childArgv), with no run to
// serve, and has Node keep what V8 compiled in dist/runner-bundle/compiled/. A runner whose runs are users of their own
// hands it to each run's process (src/runner/run-compiled.ts), which then reads it in place of compiling ~250 files again.
//
// Run it where the server is served from: Node keeps an entry under its file's path, so one made for another folder is
// never found (docker/Dockerfile runs it on the image's final tree, as root). Its files are made readable by every user
// and writable by their owner alone.
//
//   node scripts/compile-runner.mjs [--bundle DIR]
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMain } from "../../../scripts/is-main.mjs";

const BUNDLE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist/runner-bundle");
/** The folder in the bundle's that holds it (src/runner/run-compiled.ts COMPILED). */
export const COMPILED = "compiled";
/** The fewest files a run's process compiles: fewer, and it did not start as a run's does. */
const LEAST = 50;
/** How long the process has to load, ms. */
const LOAD_MS = 120_000;

/** Every file and folder under `at`, itself last. */
const all = (at) => [...(statSync(at).isDirectory() ? readdirSync(at).flatMap((name) => all(join(at, name))) : []), at];

/** Compiles the run's process of the bundle in `bundle` and keeps what it compiled there: how many files, their bytes. */
export async function compileRunner(bundle = BUNDLE) {
  const kept = join(bundle, COMPILED);
  rmSync(kept, { recursive: true, force: true });
  const made = mkdtempSync(join(bundle, ".compiled-"));
  try {
    const url = (name) => pathToFileURL(join(bundle, name)).href;
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
    // Its keys' pipe (3) and its runner's channel (4) end at once: it loads every module it starts with, reads that its
    // runner is gone, and exits 0 on its own, which is when Node writes what it keeps.
    const child = spawn(process.execPath, ["--import", url("run-child-oom.js"), "--import", url("secrets.js"), join(bundle, "run-child.js")], { env: { ...env, NODE_COMPILE_CACHE: made }, stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"], timeout: LOAD_MS, killSignal: "SIGKILL" });
    for (const at of [3, 4]) child.stdio[at].on("error", () => undefined).end();
    const [code, signal] = await new Promise((settle, fail) => child.once("error", fail).once("exit", (...how) => settle(how)));
    if (code !== 0) throw new Error(`compile-runner: the run's process ended ${signal ?? `with code ${code}`}, so nothing it compiled is kept`);
    // One folder, named by this Node, this machine and this user (src/runner/run-compiled.ts gives each run's its own name).
    const [name, ...more] = readdirSync(made);
    const files = name === undefined || more.length ? [] : readdirSync(join(made, name));
    if (files.length < LEAST) throw new Error(`compile-runner: the run's process kept ${files.length} compiled files, not the ${LEAST} or more it starts with`);
    const bytes = files.reduce((sum, file) => sum + statSync(join(made, name, file)).size, 0);
    for (const at of all(made)) chmodSync(at, statSync(at).isDirectory() ? 0o755 : 0o644);
    renameSync(made, kept);
    return { files: files.length, bytes };
  } finally {
    if (existsSync(made)) rmSync(made, { recursive: true, force: true });
  }
}

if (isMain(import.meta)) {
  const at = process.argv.indexOf("--bundle");
  const { files, bytes } = await compileRunner(at >= 0 ? resolve(process.argv[at + 1]) : BUNDLE);
  console.log(`compile-runner: ${files} compiled files kept (${(bytes / 1048576).toFixed(1)} MiB)`);
}
