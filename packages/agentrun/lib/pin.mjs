// The program a pane command runs as its TUI, pinned to the release its run speaks (codex-pin.mjs for `agentrun codex`,
// claude.mjs for `agentrun claude`, grok.mjs and muse.mjs for `agentrun grok` and `agentrun muse`, whose vendors publish the program itself): the one given (a flag, else its variable); else the pinned one in this user's cache;
// else the one on PATH when it says the pinned version; else the pinned npm package, fetched once from the registry into
// this user's cache, checked against its pinned integrity before anything of it is unpacked, and run from there. A tarball
// that is not the pinned one is refused and nothing of it is kept or run. The person's own program is never changed: only
// read for its version.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** How long a program's download may take (each is 100 to 570 MB). */
const DOWNLOAD_MS = 30 * 60_000;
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

/** The mode of `path` when it is this user's own and no link, else undefined. */
function ownMode(path) {
  const uid = process.getuid?.();
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid) ? stat.mode : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `path` is this user's alone: owned by this user, no link, and no one else may write it. */
function ownedAlone(path) {
  const mode = ownMode(path);
  return mode !== undefined && (mode & 0o022) === 0;
}

/** Whether `file`, and each folder from `top` down to it, is this user's own, no link, and out of anyone else's reach to
 *  change, and `file` runnable. Out of reach: no one else may write it, or it is under a folder (from `top`) no one else
 *  may enter, as the copies an older CLI unpacked under umask 002 are. A cached program was checked when it was fetched,
 *  so it is run only while nothing else could have changed it since. */
function ownedFrom(top, file) {
  const chain = [file];
  for (let path = file; path !== top; ) {
    const up = dirname(path);
    if (up === path) return false;
    chain.push((path = up));
  }
  let shut = false;
  for (const path of chain.reverse()) {
    const mode = ownMode(path);
    if (mode === undefined || (!shut && (mode & 0o022) !== 0)) return false;
    shut ||= (mode & 0o077) === 0;
  }
  return runnable(file);
}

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

/** What a program's `--version` run gets of the env: where programs are found, and the person's locale and folders.
 *  Never a token, a key or a runtime option, this CLI's or the person's: the program may not be the one run after. */
const VERSION_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+)$/;
const versionEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => VERSION_ENV.test(key)));

/** Throws PinError, in words, when this user can't make a folder and a file in `root` (no right, no room). Asked before a
 *  run is started, so none works on with nobody at its terminal. `variable` names another place. */
export function roomIn(root, variable) {
  let dir;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(root, ".room-"));
    writeFileSync(join(dir, "room"), Buffer.alloc(4096));
  } catch (error) {
    throw new PinError(`the terminal needs a folder it can write to, and ${root} is none (${error.code ?? error.message}): make room there, or name another with ${variable}`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The version `--version` of the program at `file` says, its first (`codex-cli 0.172.0`, `2.1.355 (Claude Code)`), or
 *  undefined when it says none. */
export function versionOf(file, env) {
  const said = spawnSync(file, ["--version"], { env: versionEnv(env), encoding: "utf8", timeout: VERSION_MS, stdio: ["ignore", "pipe", "ignore"] });
  if (said.error || said.status !== 0) return undefined;
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(said.stdout).trim())?.[1];
}

/** This user's cache for AgentRun, as the pane commands keep their TUI's folders there. A relative XDG_CACHE_HOME is
 *  passed over, as the XDG spec says: it would name a folder under wherever the command was run. */
export const cacheOf = (env) => join(env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(homedir(), ".cache"), "agentrun");

/** The bytes a Unix socket's path may take on every system this runs on: 103 on macOS, 107 on Linux. */
const SOCKET_BYTES = 103;
/** Where a command makes its Unix socket `name`: in `dir`, its own folder, when the path fits, else in a short folder of
 *  this user's alone (0700) that holds the socket and nothing else. `dirs` is that folder, when there is one. `remove`
 *  removes it, and so does this process's exit, but not a SIGKILL of it. */
export function socketIn(dir, name) {
  const path = join(dir, name);
  if (Buffer.byteLength(path) <= SOCKET_BYTES) return { path, dirs: [], remove: () => {} };
  const short = mkdtempSync("/tmp/ar-sock-");
  const gone = () => rmSync(short, { recursive: true, force: true, maxRetries: 3 });
  process.once("exit", gone);
  return { path: join(short, name), dirs: [short], remove: () => (process.off("exit", gone), gone()) };
}

/** The npm registry a package is read from: npm's own setting when npm set it (npx does), else npm's default. */
const registryOf = (env) => (env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");

/** The pinned package's program, `inside` the folder `dir` (<cache>/<name>/<version>...), fetched from the registry's
 *  `path` and checked there first when it is not there yet: its tarball hashed as it comes, held to `pin` (its npm
 *  integrity) before anything of it is unpacked, unpacked in a folder of its own beside `dir` and moved into place whole,
 *  so a folder in place is a checked one. `label` names it in what is said ("Codex 0.172.0"), `say` leads the line said
 *  as it is fetched, `size` how big it is. A vendor's own download, `url`, is the program itself: held to `pin`, its
 *  sha256 in hex, and kept as `inside`. Throws PinError when the download fails or the package is not the pinned one. */
export async function pinnedPackage({ env, io, say, label, platform, path, url, dir, inside, pin, size, get = fetch }) {
  const from = url ? new URL(url).host : registryOf(env);
  const root = dirname(dir);
  const program = join(dir, inside);
  if (ownedFrom(root, program)) return program;
  roomIn(root, "XDG_CACHE_HOME");
  // The folder it goes in and the one that holds that, checked before anything is fetched: one that someone else may
  // write would let them put another program, or another folder, in place of the checked one.
  const unsafe = [dirname(root), root].find((path) => !ownedAlone(path));
  if (unsafe) throw new PinError(`${unsafe} is not this user's alone (another's, a link, or others may write it): remove it, or make it yours alone, and the pinned ${label} is fetched again`);
  if (existsSync(dir)) throw new PinError(`${dir} holds no ${label} this user alone could have changed since it was checked: remove that folder, and the pinned one is fetched again`);
  const work = mkdtempSync(join(root, `.${basename(dir)}-`));
  try {
    io.stderr.write(`${say}: fetching ${label} for ${platform} (${size}, once) into ${dir}\n`);
    let answer;
    try {
      answer = await get(url ?? `${from}${path}`, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    } catch (error) {
      throw new PinError(`${label} was not fetched from ${from}: ${error?.cause?.code ?? error?.name ?? "failed"}`);
    }
    if (!answer.ok || !answer.body) throw new PinError(`${label} was not fetched from ${from}: HTTP ${answer.status}`);
    const tarball = join(work, url ? inside : "package.tgz");
    const hash = createHash(url ? "sha256" : "sha512");
    const tee = new Transform({ transform: (chunk, _encoding, done) => (hash.update(chunk), done(null, chunk)) });
    try {
      await pipeline(Readable.fromWeb(answer.body), tee, createWriteStream(tarball, { mode: 0o600 }));
    } catch (error) {
      throw new PinError(`${label} was not fetched from ${from}: ${error?.cause?.code ?? error?.code ?? error?.name ?? "failed"}`);
    }
    const got = url ? hash.digest("hex") : `sha512-${hash.digest("base64")}`;
    if (got !== pin) throw new PinError(`the ${label} package fetched for ${platform} is not the pinned one (its integrity is ${got}, the pin ${pin}): nothing of it was kept or run`);
    const unpacked = url ? { status: 0 } : spawnSync("tar", ["-xzf", tarball, "-C", work], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    if (url) chmodSync(tarball, 0o755);
    else rmSync(tarball, { force: true });
    if (unpacked.error || unpacked.status !== 0) throw new PinError(`the pinned ${label} package was not unpacked: ${unpacked.error?.code ?? String(unpacked.stderr).trim().slice(-200)}`);
    if (!runnable(join(work, inside))) throw new PinError(`the pinned ${label} package holds no ${inside}`);
    // Nothing of it anyone else may write, whatever modes the archive and the umask gave: ownedFrom holds the cache to it.
    for (const entry of readdirSync(work, { recursive: true, withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(entry.parentPath ?? entry.path, entry.name);
      chmodSync(path, statSync(path).mode & 0o0755);
    }
    // Put in place, or put there first by another command: either way, checked where it is before it is run.
    let moved;
    try {
      renameSync(work, dir);
    } catch (error) {
      moved = error;
    }
    // Refused as it stands, never removed here: a removal through a path checked earlier could reach another folder.
    if (!ownedFrom(root, program)) throw new PinError(`the pinned ${label} could not be put in ${dir}${moved ? `: ${moved.code ?? moved.message}` : `: its program is not a file of this user's alone. Remove ${dir}, and the pinned one is fetched again`}`);
    return program;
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
  // A path given relative is read from where the command was run: the TUI runs in a folder of its own.
  const named = (path) => (!isAbsolute(path) && /[\\/]/.test(path) ? resolve(path) : path);
  // One that cannot run is said now, before any run is started for it. A bare name is found on PATH as a shell would
  // (Windows, which finds a program by its extension, finds it as it was).
  const checked = (path, from) => {
    if (platform.startsWith("win32-")) return named(path);
    const file = /[\\/]/.test(path) ? named(path) : onPath(path, env);
    if (file === undefined || !runnable(file)) throw new PinError(`${from} ${path}: no program there this user may run`);
    return file;
  };
  if (given !== undefined) return checked(given, `--${name}`);
  if (env[variable]) return checked(env[variable], variable);
  // Windows has no pinned package and no execute bit to find one by: its program is found as it was.
  if (platform.startsWith("win32-")) return name;
  // The pinned one already in the cache (checked when it was fetched) runs first: found by a stat, where the one on PATH
  // costs a `--version` run before anything starts (an npm shim's Node, a launcher's), and the TUI's own start pays its
  // shim again. Measured through a launcher and npm's shim: about 1 s each.
  if (cached && ownedFrom(join(cacheOf(env), name), cached)) return cached;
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
