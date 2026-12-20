// The program a pane command runs as its TUI, pinned to the release its run speaks (codex-pin.mjs for `agentrun codex`,
// claude.mjs for `agentrun claude`): the one given (a flag, else its variable); else the pinned one in this user's cache;
// else the one on PATH when it says the pinned version; else the pinned npm package, fetched once from the registry into
// this user's cache, checked against its pinned integrity before anything of it is unpacked, and run from there. A tarball
// that is not the pinned one is refused and nothing of it is kept or run. The person's own program is never changed: only
// read for its version.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** How long a package's download may take (each is 100 to 170 MB). */
const DOWNLOAD_MS = 10 * 60_000;
const VERSION_MS = 15_000;

/** A refusal of a pinned program: said to the person as it is, and the command exits 1. */
export class PinError extends Error {}

const runnable = (file) => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The first `name` this user may run in PATH's folders, in order, or undefined. A relative or empty entry means the
 *  working folder, which a checkout fills (a pane command runs in one), so it is never searched. */
export function onPath(name, env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    if (runnable(file)) return file;
  }
  return undefined;
}

/** The version `--version` of the program at `file` says, its first (`codex-cli 0.172.0`, `2.1.286 (Claude Code)`), or
 *  undefined when it says none. */
export function versionOf(file, env) {
  const said = spawnSync(file, ["--version"], { env, encoding: "utf8", timeout: VERSION_MS, stdio: ["ignore", "pipe", "ignore"] });
  if (said.error || said.status !== 0) return undefined;
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(said.stdout).trim())?.[1];
}

/** This user's cache for AgentRun, as the pane commands keep their TUI's folders there. */
export const cacheOf = (env) => join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agentrun");

/** The npm registry a package is read from: npm's own setting when npm set it (npx does), else npm's default. */
const registryOf = (env) => (env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");

/** The pinned package's program, `inside` the folder `dir` (<cache>/<name>/<version>...), fetched from the registry's
 *  `path` and checked there first when it is not there yet: its tarball hashed as it comes, held to `pin` (its npm
 *  integrity) before anything of it is unpacked, unpacked in a folder of its own beside `dir` and moved into place whole,
 *  so a folder in place is a checked one. `label` names it in what is said ("Codex 0.172.0"), `say` leads the line said
 *  as it is fetched, `size` how big it is. Throws PinError when the download fails or the package is not the pinned one. */
export async function pinnedPackage({ env, io, say, label, platform, path, dir, inside, pin, size, get = fetch }) {
  if (runnable(join(dir, inside))) return join(dir, inside);
  const root = dirname(dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(root, `.${basename(dir)}-`));
  try {
    io.stderr.write(`${say}: fetching ${label} for ${platform} (${size}, once) into ${dir}\n`);
    let answer;
    try {
      answer = await get(`${registryOf(env)}${path}`, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    } catch (error) {
      throw new PinError(`${label} was not fetched from ${registryOf(env)}: ${error?.cause?.code ?? error?.name ?? "failed"}`);
    }
    if (!answer.ok || !answer.body) throw new PinError(`${label} was not fetched from ${registryOf(env)}: HTTP ${answer.status}`);
    const tarball = join(work, "package.tgz");
    const hash = createHash("sha512");
    const tee = new Transform({ transform: (chunk, _encoding, done) => (hash.update(chunk), done(null, chunk)) });
    try {
      await pipeline(Readable.fromWeb(answer.body), tee, createWriteStream(tarball, { mode: 0o600 }));
    } catch (error) {
      throw new PinError(`${label} was not fetched from ${registryOf(env)}: ${error?.cause?.code ?? error?.code ?? error?.name ?? "failed"}`);
    }
    const got = `sha512-${hash.digest("base64")}`;
    if (got !== pin) throw new PinError(`the ${label} package fetched for ${platform} is not the pinned one (its integrity is ${got}, the pin ${pin}): nothing of it was kept or run`);
    const unpacked = spawnSync("tar", ["-xzf", tarball, "-C", work], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    rmSync(tarball, { force: true });
    if (unpacked.error || unpacked.status !== 0) throw new PinError(`the pinned ${label} package was not unpacked: ${unpacked.error?.code ?? String(unpacked.stderr).trim().slice(-200)}`);
    if (!runnable(join(work, inside))) throw new PinError(`the pinned ${label} package holds no ${inside}`);
    try {
      renameSync(work, dir);
    } catch (error) {
      // Another command put it in place first: that one is checked too.
      if (!runnable(join(dir, inside))) throw new PinError(`the pinned ${label} could not be put in ${dir}: ${error.code ?? error.message}`);
    }
    return join(dir, inside);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The program `name` to run as the TUI: `given` (its flag), else the variable `variable`; else the pinned one already in
 *  the cache (`cached`, its path; undefined on a platform with no pin); else `name` on PATH when it says `version`; else
 *  `pinned()` (pinnedPackage). Off the pinned platforms, a `name` on PATH of another version is run as it is, said. The
 *  one on PATH is run by its path, never by name: found in PATH's absolute folders only (onPath). `peer` names what runs
 *  `version` ("the session"). */
export async function programToRun({ given, env, io, name, variable, version, peer, platform, cached, pinned }) {
  const say = `agentrun ${name}`;
  // A path given relative is read from where the command was run: the TUI runs in a folder of its own. A bare name is
  // left for PATH.
  const named = (path) => (!isAbsolute(path) && /[\\/]/.test(path) ? resolve(path) : path);
  if (given !== undefined) return named(given);
  if (env[variable]) return named(env[variable]);
  // Windows has no pinned package and no execute bit to find one by: its program is found as it was.
  if (platform.startsWith("win32-")) return name;
  // The pinned one already in the cache (checked when it was fetched) runs first: found by a stat, where the one on PATH
  // costs a `--version` run before anything starts (an npm shim's Node, a launcher's), and the TUI's own start pays its
  // shim again. Measured through a launcher and npm's shim: about 1 s each.
  if (cached && runnable(cached)) return cached;
  const own = onPath(name, env);
  const said = own ? versionOf(own, env) : undefined;
  if (own && said === version) return own;
  const yours = `your ${name} is ${said ?? "of a version it does not say"} and ${peer} runs ${version}`;
  if (!cached && own) {
    io.stderr.write(`${say}: ${yours}, with no pinned one for ${platform}: running yours\n`);
    return own;
  }
  if (own) io.stderr.write(`${say}: ${yours}: running the pinned one (yours is left as it is)\n`);
  return pinned();
}
