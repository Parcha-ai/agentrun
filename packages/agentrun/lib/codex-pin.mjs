// The Codex `agentrun codex` runs as the TUI (EXPERIMENTAL): the release the session's own Codex is, so the TUI and its
// session speak one protocol. The server pins the session's (serve's runner/codex-attach.ts, ATTACH_CODEX_VERSION and
// each platform package's npm integrity); this pin is that one, and a test holds the two equal.
//
// Given no --codex and no CODEX_BIN, the pinned one runs when it is in the cache already, else the codex on PATH when it is
// that version. Otherwise the pinned platform
// package is fetched once from the npm registry (`@openai/codex@<version>-<platform>`, as the server's `npm pack` fetches
// it) into this user's cache, checked against its pinned integrity before anything of it is unpacked, and run from there.
// A tarball that is not the pinned one is refused and nothing of it is kept or run. The person's own codex is never
// changed: only read for its version.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The session's Codex, as serve's ATTACH_CODEX_VERSION. */
export const CODEX_VERSION = "0.172.0";
/** Each platform package's npm integrity at CODEX_VERSION, as serve's ATTACH_CODEX_INTEGRITY (keyed there by package). */
export const CODEX_INTEGRITY = Object.freeze({
  "linux-x64": "sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==",
  "linux-arm64": "sha512-qLH5VdeTkPlknWgKkU11IlGMyyxKXp9vcj65libT3Zp4P3Kt7gEbK4YDXlDBqWtA09+fGnIUpWERs6BaNo86DA==",
  "darwin-x64": "sha512-hrL9NQwH9E0WqK8Yofqe6fipE1XDSXx/C2fwSOagXdTRcjYXOrfQ9fSCKaKZXr/xm43ATdsRSjGGAn8IJhGmhA==",
  "darwin-arm64": "sha512-B239wE7pGeOmjylfqLymDIwuL4QgQR7pQZc5phHpZ3t8UVkno9AS3dNPEprm7AzZHw3kf2I6Uf+uOFfjGegELQ==",
});
/** Where each platform package keeps its binary: package/vendor/<triple>/bin/codex, as the server reads it. */
export const CODEX_TRIPLES = Object.freeze({
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
});
/** How long the package's download may take (it is about 170 MB). */
const DOWNLOAD_MS = 10 * 60_000;
const VERSION_MS = 15_000;

/** A refusal of the pinned Codex: said to the person as it is, and the command exits 1. */
export class CodexPinError extends Error {}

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
 *  working folder, which a checkout fills (`agentrun codex` runs in one), so it is never searched. */
export function onPath(name, env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    if (runnable(file)) return file;
  }
  return undefined;
}

/** The version `codex --version` of the program at `file` says (`codex-cli 0.172.0`), or undefined when it says none. */
export function versionOf(file, env) {
  const said = spawnSync(file, ["--version"], { env, encoding: "utf8", timeout: VERSION_MS, stdio: ["ignore", "pipe", "ignore"] });
  if (said.error || said.status !== 0) return undefined;
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/.exec(String(said.stdout).trim())?.[1];
}

/** This user's cache for AgentRun, as `agentrun codex` keeps its TUI's folders there. */
export const cacheOf = (env) => join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agentrun");

/** Where the pinned Codex for `platform` lives once fetched (pinnedCodex), or undefined for a platform with none. */
const pinnedPath = (env, platform, version = CODEX_VERSION) => (CODEX_TRIPLES[platform] && CODEX_INTEGRITY[platform] ? join(cacheOf(env), "codex", version, "package", "vendor", CODEX_TRIPLES[platform], "bin", "codex") : undefined);

/** The npm registry the package is read from: npm's own setting when npm set it (npx does), else npm's default. */
const registryOf = (env) => (env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");

/** The pinned Codex for `platform` (`<os>-<arch>`, as the integrity is keyed): its binary under
 *  <cache>/codex/<version>/, fetched and checked there first when it is not there yet. Unpacked in a folder of its own
 *  beside that one and moved into place whole, so a folder in place is a checked one. Throws CodexPinError when the
 *  platform has no pin, the download fails, or the package fetched is not the pinned one. */
export async function pinnedCodex({ env, io, platform = `${process.platform}-${process.arch}`, version = CODEX_VERSION, integrity = CODEX_INTEGRITY, get = fetch }) {
  const triple = CODEX_TRIPLES[platform];
  const pin = integrity[platform];
  if (!triple || !pin) throw new CodexPinError(`no pinned Codex ${version} for this machine (${platform}): give one with --codex PATH or CODEX_BIN`);
  const root = join(cacheOf(env), "codex");
  const dir = join(root, version);
  const inside = join("package", "vendor", triple, "bin", "codex");
  if (runnable(join(dir, inside))) return join(dir, inside);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(root, `.${version}-`));
  try {
    const url = `${registryOf(env)}/@openai/codex/-/codex-${version}-${platform}.tgz`;
    io.stderr.write(`agentrun codex: fetching Codex ${version} for ${platform} (about 170 MB, once) into ${dir}\n`);
    let answer;
    try {
      answer = await get(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    } catch (error) {
      throw new CodexPinError(`Codex ${version} was not fetched from ${registryOf(env)}: ${error?.cause?.code ?? error?.name ?? "failed"}`);
    }
    if (!answer.ok || !answer.body) throw new CodexPinError(`Codex ${version} was not fetched from ${registryOf(env)}: HTTP ${answer.status}`);
    const tarball = join(work, "codex.tgz");
    const hash = createHash("sha512");
    const tee = new Transform({ transform: (chunk, _encoding, done) => (hash.update(chunk), done(null, chunk)) });
    try {
      await pipeline(Readable.fromWeb(answer.body), tee, createWriteStream(tarball, { mode: 0o600 }));
    } catch (error) {
      throw new CodexPinError(`Codex ${version} was not fetched from ${registryOf(env)}: ${error?.cause?.code ?? error?.code ?? error?.name ?? "failed"}`);
    }
    const got = `sha512-${hash.digest("base64")}`;
    if (got !== pin) throw new CodexPinError(`the Codex ${version} package fetched for ${platform} is not the pinned one (its integrity is ${got}, the pin ${pin}): nothing of it was kept or run`);
    const unpacked = spawnSync("tar", ["-xzf", tarball, "-C", work], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    rmSync(tarball, { force: true });
    if (unpacked.error || unpacked.status !== 0) throw new CodexPinError(`the pinned Codex ${version} package was not unpacked: ${unpacked.error?.code ?? String(unpacked.stderr).trim().slice(-200)}`);
    if (!runnable(join(work, inside))) throw new CodexPinError(`the pinned Codex ${version} package holds no ${inside}`);
    try {
      renameSync(work, dir);
    } catch (error) {
      // Another `agentrun codex` put it in place first: that one is checked too.
      if (!runnable(join(dir, inside))) throw new CodexPinError(`the pinned Codex ${version} could not be put in ${dir}: ${error.code ?? error.message}`);
    }
    return join(dir, inside);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The Codex to run as the TUI: `--codex`, else CODEX_BIN; else the codex on PATH when it is the pinned version; else
 *  the pinned one (pinnedCodex). Off the pinned platforms, a codex on PATH of another version is run as it is, said.
 *  The codex on PATH is run by its path, never by name: found in PATH's absolute folders only (onPath). */
export async function codexToRun({ given, env, io, platform = `${process.platform}-${process.arch}`, get = fetch }) {
  // A path given relative is read from where the command was run: the TUI runs in a folder of its own. A bare name is
  // left for PATH.
  const named = (path) => (!isAbsolute(path) && /[\\/]/.test(path) ? resolve(path) : path);
  if (given !== undefined) return named(given);
  if (env.CODEX_BIN) return named(env.CODEX_BIN);
  // Windows has no pinned package and no execute bit to find one by: its codex is found as it was.
  if (platform.startsWith("win32-")) return "codex";
  // The pinned one already in the cache (checked when it was fetched) runs first: found by a stat, where the codex on PATH
  // costs a `--version` run before anything starts (an npm shim's Node, a launcher's), and the TUI's own start pays its
  // shim again. Measured through a launcher and npm's shim: about 1 s each.
  const cached = pinnedPath(env, platform);
  if (cached && runnable(cached)) return cached;
  const own = onPath("codex", env);
  const version = own ? versionOf(own, env) : undefined;
  if (own && version === CODEX_VERSION) return own;
  if (!CODEX_TRIPLES[platform] && own) {
    io.stderr.write(`agentrun codex: your codex is ${version ?? "of a version it does not say"} and the session runs ${CODEX_VERSION}, with no pinned Codex for ${platform}: running yours\n`);
    return own;
  }
  if (own) io.stderr.write(`agentrun codex: your codex is ${version ?? "of a version it does not say"} and the session runs ${CODEX_VERSION}: running the pinned one (yours is left as it is)\n`);
  return pinnedCodex({ env, io, platform, get });
}
