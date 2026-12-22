// The Codex `agentrun codex` runs as the TUI (EXPERIMENTAL): the release the session's own Codex is, so the TUI and its
// session speak one protocol. The server pins the session's (serve's runner/codex-attach.ts, ATTACH_CODEX_VERSION and
// each platform package's npm integrity); this pin is that one, and a test holds the two equal.
//
// Given no --codex and no CODEX_BIN, the pinned one runs when it is in the cache already, else the codex on PATH when it is
// that version. Otherwise the pinned platform package (`@openai/codex@<version>-<platform>`, as the server's `npm pack`
// fetches it) is fetched once and checked against its pinned integrity (pin.mjs).
import { join } from "node:path";
import { PinError, cacheOf, pinnedPackage, programToRun } from "./pin.mjs";

/** The session's Codex, as serve's ATTACH_CODEX_VERSION. */
export const CODEX_VERSION = "0.179.0";
/** Each platform package's npm integrity at CODEX_VERSION, as serve's ATTACH_CODEX_INTEGRITY (keyed there by package). */
export const CODEX_INTEGRITY = Object.freeze({
  "linux-x64": "sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
  "linux-arm64": "sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==",
  "darwin-x64": "sha512-k0UcN5+YNcOD7MsRSP8mhhKRid82/rRrsIRgEmxRv2rm6pek7rOQVFe7uwWyCLpQPQt+H2xpKC+u1oYSHaNSkQ==",
  "darwin-arm64": "sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==",
});
/** Where each platform package keeps its binary: package/vendor/<triple>/bin/codex, as the server reads it. */
export const CODEX_TRIPLES = Object.freeze({
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
});

/** Where the pinned Codex for `platform` lives once fetched (pinnedCodex), or undefined for a platform with none. */
const pinnedPath = (env, platform, version = CODEX_VERSION) => (CODEX_TRIPLES[platform] && CODEX_INTEGRITY[platform] ? join(cacheOf(env), "codex", version, "package", "vendor", CODEX_TRIPLES[platform], "bin", "codex") : undefined);

/** The pinned Codex for `platform` (`<os>-<arch>`, as the integrity is keyed): its binary under <cache>/codex/<version>/,
 *  fetched and checked there first when it is not there yet (pinnedPackage). Throws PinError when the platform has no
 *  pin, the download fails, or the package fetched is not the pinned one. */
export async function pinnedCodex({ env, io, platform = `${process.platform}-${process.arch}`, version = CODEX_VERSION, integrity = CODEX_INTEGRITY, get = fetch }) {
  const triple = CODEX_TRIPLES[platform];
  const pin = integrity[platform];
  if (!triple || !pin) throw new PinError(`no pinned Codex ${version} for this machine (${platform}): give one with --codex PATH or CODEX_BIN`);
  const inside = join("package", "vendor", triple, "bin", "codex");
  return pinnedPackage({ env, io, say: "agentrun codex", label: `Codex ${version}`, platform, path: `/@openai/codex/-/codex-${version}-${platform}.tgz`, dir: join(cacheOf(env), "codex", version), inside, pin, size: "about 170 MB", get });
}

/** The Codex to run as the TUI (programToRun): `--codex`, else CODEX_BIN, else the cached pinned one, else the codex on
 *  PATH when it is the pinned version, else the pinned one (pinnedCodex). */
export async function codexToRun({ given, env, io, platform = `${process.platform}-${process.arch}`, get = fetch }) {
  return programToRun({ given, env, io, name: "codex", variable: "CODEX_BIN", version: CODEX_VERSION, peer: "the session", platform, cached: pinnedPath(env, platform), pinned: () => pinnedCodex({ env, io, platform, get }) });
}
