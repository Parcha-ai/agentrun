// The CLI harnesses, installed on first use: one table (HARNESS_INSTALLS), one way in. AgentRun ships neither the Claude
// Agent SDK nor Codex: the first run on its harness here, or the first agent saved on it, installs the version its adapter
// pins from npm into `<data>/harnesses/<harness>`, with the npm that runs this server, and every run of it loads its CLI
// (and, for Claude Code, its SDK and the MCP library) from there and nowhere else: each is checked to be its own
// package's file inside that tree, never one from a node_modules above it, a copy beside the server or a global one.
// Written for AgentRun; the shape follows OpenMA's ACP harness releases (pinned, installed into a cache of the host's own
// the first time a session needs it, no fallback to another version, the installer handed no provider key).
//
// Each install is pinned by the lock AgentRun ships for it (harnesses/<harness>/: a package.json that names the package
// at the pin alone, and npm's lock for it, every package of the tree by sha512, the CLI's optional platform packages
// included), which `npm ci` holds every tarball to, from whichever registry the person's npm config names: a mirror can
// serve those bytes or fail, never others. The optional platform package that holds the CLI is always included, whatever
// that config omits, and no package's install script runs, by the server or by the command it names for a person to run
// by hand. The locks are metadata; the CLIs still come from npm, never from us.
//
// One install of each harness at a time: the server holds its data root alone (server-lock.ts), and an install in flight
// is the one every run and save that needs it waits for; a server that stops stops its npm (runNpm). An install lands
// whole or not at all: npm writes into a fresh directory beside `<data>/harnesses/<harness>`, the result is checked there
// (the entry's `lacking`), and only then is it renamed into place and made read-only. A crash or a kill part way leaves
// that directory, never a half install, which the next install removes, or, when it can't be removed then (a crashed
// server's npm still writing in it), the next look at the installed harness (HarnessInstall); a tree that is not whole
// (an install by hand cut short) is never loaded, and the next install replaces it.
//
// An image may hold its own installs (BAKED_HARNESSES_ENV). Use them directly, with no link from a volume whose
// permissions may be rewritten at mount. An API-only server never fetches a harness at run time.
// Reads may resolve links to check their targets. Never chmod, write or recursively remove through a symbolic link.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, type Stats, createReadStream, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { BAKED_ROOT_FILE, bakedRoot, heldWithoutOwnersAt, holdWithoutOwners, mappedAlone, rootNamedIn, type SealedExecOnly, sealedExecOnly, STAT_FIELDS, statFieldsDiffering, statLine } from "@parcha/agentrun-kernel/host";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import { codeModeHostJailOf, hostWrapperOf, installHostWrapper, isHostWrapper } from "@parcha/agentrun-harness-codex/host-jail";
import { API_ONLY_ENV, switchFrom } from "./env-switch.js";
import { openCodeIn } from "./harness-opencode/binary.js";
import { facts as openCodeFacts } from "./harness-opencode/facts.js";
import { pickEnv } from "./helper-env.js";
import { withoutSecrets } from "./secrets.js";
import { serveFile } from "./serve-file.js";

/** The data's directory the first-use installs go into, one directory each. */
export const HARNESSES_DIR = "harnesses";
/** The most an install may take: Claude Code is about 120 MB from npm, Codex about 100. Past it npm is stopped, and the
 *  runs waiting on it fail with the command that installs it by hand. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** What an install of one harness needs to know: its package's pinned version, and this platform's suffix for the package
 *  that holds its CLI (`linux-x64`, say), with the target directory inside it where Codex keeps its binary. */
export type HarnessPins = { version: string; platform: string; target?: string };

/** One harness that installs on first use: its name for people, the package an install names (at its pin), the lock
 *  AgentRun ships for it, what an install in a directory lacks of a whole one (undefined when it is whole), and the
 *  executables in it that an image's build leaves exec-only (execOnly: each path inside the install, with "/", that is
 *  there; sealBake makes each root's 0711 and seals it). */
export type HarnessInstallEntry = {
  id: string;
  label: string;
  package: string;
  lock: string;
  lacking(dir: string, pins: HarnessPins): string | undefined;
  execOnly?(dir: string, pins: HarnessPins): string[];
  /** What an install adds to its tree once npm is done, before it is put in place (and an image's, before it is sealed). */
  finish?(dir: string, pins: HarnessPins): void;
};

/** The mode of every folder an install makes on the way to its tree (the harnesses folder, the hold's folder, the folder
 *  a shared install's link sits in): no group or other write, whatever the process's umask (a regular user's 0o002 leaves
 *  group write on), since each look at an install refuses a folder another user could write (heldWalk, bakeLocation, a
 *  Codex's walk). A umask only takes bits away, so 0o755 holds under 0o002 and 0o022 alike. */
export const HELD_FOLDER_MODE = 0o755;

/** The data's harnesses directory, and the one a harness installs into. */
export const harnessesOf = (data: string): string => join(data, HARNESSES_DIR);
export const installDirOf = (data: string, harness: string): string => join(harnessesOf(data), harness);

/** What a run shows while its harness installs (a `phase` row of its timeline). */
export const installingWords = (label: string): string => `Installing ${label} (first use)…`;

/** `word` as a shell reads it back: as it is when it holds nothing a shell would read, else single-quoted. */
export const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** The command that installs a harness by hand into `dir`, as a first use does: the lock and the package.json it locks
 *  copied into a fresh directory beside `dir`, `npm ci` there with no package's install script and with the optional
 *  platform package that holds the CLI (whatever the person's npm config omits), and only then that directory put in
 *  place of `dir`, made writable first (an install this server made is read-only). A step that fails stops it, `dir`
 *  as it was. */
export function installLine(dir: string, lock: string): string {
  const [at, next] = [shellWord(dir), shellWord(`${dir}.new`)];
  return `rm -rf ${next} && mkdir -p ${next} && cp ${shellWord(join(dirname(lock), "package.json"))} ${shellWord(lock)} ${next}/ && npm ci --prefix ${next} --ignore-scripts --include=optional && (chmod -R u+w ${at} 2>/dev/null || true) && rm -rf ${at} && mv ${next} ${at}`;
}

/** Where `specifier` (a package, or a file of one) resolves from `dir`'s node_modules, only when it is that package's own
 *  file there: undefined when the package is not in `dir`, does not export it, or its file resolves outside it (a link to
 *  a file elsewhere). A package linked into `dir` counts by where its link points. Its real path, as Node's resolver gives.
 *
 *  Read from the tree as it is now, never through Node's resolver: a long-lived process (a runner) keeps what that
 *  resolver read for its whole life (its path cache, and the real path of each link it walked), so a package once linked
 *  into the tree, then replaced at the same path by an install, would read as the link's old target until the process
 *  restarts. The package's own package.json is read here, and real paths taken with no cache. */
export function inTree(dir: string, specifier: string): string | undefined {
  const parts = specifier.split("/");
  const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  const home = join(dir, "node_modules", name);
  try {
    const manifest = JSON.parse(readFileSync(join(home, "package.json"), "utf8")) as { exports?: unknown; main?: unknown };
    const subpath = `.${specifier.slice(name.length)}`;
    const target = manifest.exports !== undefined ? exportsTarget(manifest.exports, subpath) : (subpath === "." ? (typeof manifest.main === "string" ? manifest.main : "index.js") : subpath);
    if (target === undefined) return undefined;
    const found = [target, `${target}.js`, join(target, "index.js")].map((path) => join(home, path)).find(statFile);
    if (!found) return undefined;
    const real = realpathSync(found);
    return real.startsWith(realpathSync(home) + sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `path` is a file itself (no link). */
const isFileAt = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

/** Whether `path` is a file (a link to one counts). */
const statFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The conditions Node's require() matches a package's exports by; a package's own key order decides among them. */
const REQUIRE_CONDITIONS: ReadonlySet<string> = new Set(["require", "node", "node-addons", "module-sync", "default"]);

/** The file `exports` maps `subpath` (".", "./server/mcp.js") to, as Node's require() reads it: the subpath's own key,
 *  else the pattern ("./*") whose part before its "*" is longest, its "*" given the rest; within it, the first condition
 *  require() matches, in the package's own order (an array: its first target that is one). Undefined when the package
 *  does not export it. */
function exportsTarget(exportsField: unknown, subpath: string): string | undefined {
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const map: Record<string, unknown> = isObject(exportsField) && Object.keys(exportsField).some((key) => key.startsWith(".")) ? exportsField : { ".": exportsField };
  let target: unknown = Object.hasOwn(map, subpath) ? map[subpath] : undefined;
  let star: string | undefined;
  if (target === undefined) {
    let best: { key: string; before: number } | undefined;
    for (const key of Object.keys(map)) {
      const at = key.indexOf("*");
      if (at < 0 || key.indexOf("*", at + 1) >= 0) continue;
      const [before, after] = [key.slice(0, at), key.slice(at + 1)];
      if (subpath.length < key.length - 1 || !subpath.startsWith(before) || !subpath.endsWith(after)) continue;
      if (!best || before.length > best.before || (before.length === best.before && key.length > best.key.length)) best = { key, before: before.length };
    }
    if (!best) return undefined;
    const at = best.key.indexOf("*");
    star = subpath.slice(at, subpath.length - (best.key.length - at - 1));
    target = map[best.key];
  }
  const chosen = (function pick(value: unknown): string | null | undefined {
    if (typeof value === "string" || value === null) return value;
    if (Array.isArray(value)) {
      for (const one of value) {
        const got = pick(one);
        if (typeof got === "string") return got;
      }
      return undefined;
    }
    if (isObject(value)) {
      for (const [condition, inner] of Object.entries(value)) {
        if (!REQUIRE_CONDITIONS.has(condition)) continue;
        const got = pick(inner);
        if (got !== undefined) return got;
      }
    }
    return undefined;
  })(target);
  if (typeof chosen !== "string" || !chosen.startsWith("./")) return undefined;
  return star === undefined ? chosen : chosen.replaceAll("*", star);
}

/** The file at `path` inside `dir`'s package `name`, when it is that package's own file (where a link points counts). */
function fileInPackage(dir: string, name: string, ...path: string[]): string | undefined {
  const home = join(dir, "node_modules", ...name.split("/"));
  const file = join(home, ...path);
  try {
    return realpathSync(file).startsWith(realpathSync(home) + sep) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The version of package `name` installed in `dir`'s node_modules, as its package.json says, or undefined. */
function versionIn(dir: string, name: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "node_modules", ...name.split("/"), "package.json"), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

// ---- Claude Code ------------------------------------------------------------------------------------------------------

/** The Claude Agent SDK's package. */
export const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";
/** The MCP library the SDK serves a session's tools with: its peer, installed beside it. */
const MCP_PARTS = ["@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/sdk/types.js"] as const;
/** The CLI an install in `dir` holds for `platform` (the SDK's platform package's). */
export const claudeCliIn = (dir: string, platform: string): string | undefined => fileInPackage(dir, `@anthropic-ai/claude-agent-sdk-${platform}`, process.platform === "win32" ? "claude.exe" : "claude");

/** The SDK as installed in `dir`, checked: its package.json names it at `version`, and its entry resolves inside it. */
export function installedSdk(dir: string, version: string): { entry: string } | undefined {
  if (versionIn(dir, CLAUDE_SDK) !== version) return undefined;
  const entry = inTree(dir, CLAUDE_SDK);
  return entry ? { entry } : undefined;
}

const CLAUDE: HarnessInstallEntry = {
  id: claudeFacts.id,
  label: "Claude Code",
  package: CLAUDE_SDK,
  lock: fileURLToPath(serveFile("harnesses/claude-agent/package-lock.json")),
  // The SDK at the pin and its entry, this platform's CLI, and the MCP library (its server and its types).
  lacking: (dir, { version, platform }) => (!installedSdk(dir, version) ? `${CLAUDE_SDK}@${version}` : !claudeCliIn(dir, platform) ? `its CLI for ${platform}` : MCP_PARTS.find((part) => !inTree(dir, part))),
  // The CLI of each platform package the install holds (npm lays every libc variant of this platform it can).
  execOnly: (dir) => {
    const scope = join(dir, "node_modules", "@anthropic-ai");
    let names: string[];
    try {
      names = readdirSync(scope);
    } catch {
      return [];
    }
    const cli = process.platform === "win32" ? "claude.exe" : "claude";
    return names.filter((name) => name.startsWith("claude-agent-sdk-") && isFileAt(join(scope, name, cli))).map((name) => `node_modules/@anthropic-ai/${name}/${cli}`);
  },
};

/** What claude-agent's adapter takes from an install (its `sdk`, `sdkVersion`, `cliPath` and `mcp`). */
export type LoadedSdk = { sdk: unknown; sdkVersion: string; cliPath: string; mcp: { server: unknown; types: unknown } };

/** The SDK in `dir`, its CLI and the MCP library, each loaded from inside `dir`. Throws a HarnessNotInstalled when the
 *  install there is not whole. `checked`: the folder its claim's look at the image's install already found holding
 *  (cli-run-spec.ts), loaded from without a look of its own. */
export async function loadSdk(dir: string, pins: HarnessPins, checked?: string): Promise<LoadedSdk> {
  // Load from the checked image path even if an older writer puts a link in the data.
  const root = checked ?? (await installRoot(CLAUDE, dir, pins));
  const missing = CLAUDE.lacking(root, pins);
  if (missing) throw new HarnessNotInstalled(CLAUDE, dir, pins.version, existsSync(root) ? `Claude Code in ${dir} is not whole: it lacks ${missing}` : undefined);
  const load = (specifier: string) => import(pathToFileURL(inTree(root, specifier)!).href) as Promise<unknown>;
  const [sdk, server, types] = await Promise.all([load(CLAUDE_SDK), load(MCP_PARTS[0]), load(MCP_PARTS[1])]);
  return { sdk, sdkVersion: pins.version, cliPath: claudeCliIn(root, pins.platform)!, mcp: { server, types } };
}

/** The Claude CLI an install of Claude Code at `pins` holds, found where installRoot says it is loaded from: undefined
 *  when there is none, or the image's install can't be used. `checked`: as loadSdk's. */
export async function claudeCliOf(dir: string, pins: HarnessPins, checked?: string): Promise<string | undefined> {
  const root = checked ?? (await installRoot(CLAUDE, dir, pins).catch(() => undefined));
  return root === undefined ? undefined : claudeCliIn(root, pins.platform);
}

// ---- Codex --------------------------------------------------------------------------------------------------------------

/** Codex's package: a launcher, whose binary is in one optional package per platform, an npm alias of the launcher at
 *  `<version>-<platform>` (`@openai/codex-linux-x64`, say), at `vendor/<target>/bin/codex`. */
export const CODEX_PACKAGE = "@openai/codex";
const codexPlatform = (platform: string): string => `${CODEX_PACKAGE}-${platform}`;

const CODEX: HarnessInstallEntry = {
  id: codexFacts.id,
  label: "Codex",
  package: CODEX_PACKAGE,
  lock: fileURLToPath(serveFile("harnesses/codex/package-lock.json")),
  // The launcher at the pin, and this platform's package at the pin with its binary; and where the script jail is
  // required, the code-mode host's jail wrapper in it (an install made before the wrapper was is not whole there). A file
  // there that is not this release's wrapper is another release's, whatever the jail's setting: the adapter refuses that
  // Codex (verify.ts), so the install is made again. The package's own host there is whole with the jail off, as the
  // adapter takes it: told from a wrapper, a small script, by its size, since the adapter checks its sha256.
  lacking: (dir, pins) => {
    if (versionIn(dir, CODEX_PACKAGE) !== pins.version) return `${CODEX_PACKAGE}@${pins.version}`;
    const binary = codexBinaryIn(dir, pins);
    if (!binary) return `its binary for ${pins.platform}`;
    const at = process.platform === "linux" ? hostWrapperOf(binary.path) : undefined;
    if (!at || !isFileAt(at.host) || isHostWrapper(at.wrapper)) return undefined;
    const jailed = codeModeHostJailOf(process.env).mode === "required";
    const whole = !jailed && (!isFileAt(at.wrapper) || statSync(at.wrapper).size === statSync(at.host).size);
    return whole ? undefined : "its code-mode host's jail wrapper";
  },
  // The code-mode host's jail wrapper, where Codex looks for its host first (@parcha/agentrun-harness-codex's host-jail):
  // with the script jail required, the adapter runs a code-mode model only with it there, and runs the host under the
  // jail; with it off, the wrapper runs the host as Codex would. Linux only: the jail is. A package without Codex's
  // layout or its host (no pinned one) gets none, and the adapter refuses its code-mode turns where the jail is required.
  finish: (dir, pins) => {
    const binary = process.platform === "linux" ? codexBinaryIn(dir, pins) : undefined;
    const at = binary && hostWrapperOf(binary.path);
    if (at && isFileAt(at.host)) installHostWrapper(binary.path);
  },
  // Codex, and every program it starts from its platform package: its code-mode and voice hosts, its sandbox and its rg.
  execOnly: (dir, { platform, target }) => {
    if (!target) return [];
    const home = `node_modules/${codexPlatform(platform)}/vendor/${target}`;
    return CODEX_EXEC_ONLY.map((rel) => `${home}/${rel}`).filter((rel) => isFileAt(join(dir, ...rel.split("/"))));
  },
};

/** The programs in Codex's platform package (under vendor/<target>) that an image leaves exec-only. */
const CODEX_EXEC_ONLY = ["bin/codex", "bin/codex-code-mode-host", "codex-resources/voice/bin/codex-voice-host", "codex-resources/bwrap", "codex-path/rg"] as const;

/** The Codex binary an install in `dir` holds, with its platform package's version, as the Codex adapter takes it
 *  (its `binary`): undefined when that package is not this platform's at the pin, or has no binary of its own. */
export function codexBinaryIn(dir: string, { version, platform, target }: HarnessPins): { path: string; packageVersion: string } | undefined {
  if (!target) return undefined;
  const packageVersion = versionIn(dir, codexPlatform(platform));
  if (packageVersion !== `${version}-${platform}`) return undefined;
  const path = fileInPackage(dir, codexPlatform(platform), "vendor", target, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  return path ? { path, packageVersion } : undefined;
}

/** The CLI harnesses that install on first use, by id. */
export const HARNESS_INSTALLS: Readonly<Record<string, HarnessInstallEntry>> = Object.freeze({ [CLAUDE.id]: CLAUDE, [CODEX.id]: CODEX });

// ---- OpenCode -----------------------------------------------------------------------------------------------------------

/** OpenCode's package: a launcher, whose binary is in one optional package per platform (harness-opencode/binary.ts). */
export const OPENCODE_PACKAGE = "opencode-ai";

/** Every OpenCode program in an install at `dir`, by its path there: each platform package's npm laid. */
const openCodePrograms = (dir: string): string[] =>
  readdirSync(join(dir, "node_modules")).filter((name) => name.startsWith("opencode-")).sort()
    .map((name) => `node_modules/${name}/bin/${process.platform === "win32" ? "opencode.exe" : "opencode"}`)
    .filter((rel) => isFileAt(join(dir, ...rel.split("/"))));

const OPENCODE: HarnessInstallEntry = {
  id: openCodeFacts.id,
  label: "OpenCode",
  package: OPENCODE_PACKAGE,
  lock: fileURLToPath(serveFile("harnesses/opencode/package-lock.json")),
  lacking: (dir, { version, platform }) => {
    if (versionIn(dir, OPENCODE_PACKAGE) !== version) return `${OPENCODE_PACKAGE}@${version}`;
    return openCodeIn(dir)?.packageVersion === version ? undefined : `its binary for ${platform}`;
  },
  // npm lays both x64 packages, for CPUs with AVX2 and without, and at this pin they hold the same 214 MB file: a package
  // whose binary is one an earlier package holds goes, so an image carries it once. Its lock lets an optional package be
  // absent (treeAgainstLock). Two that differ both stay, and openCodeIn takes the one that fits the machine.
  finish: (dir) => {
    const kept: Buffer[] = [];
    for (const rel of openCodePrograms(dir)) {
      const bytes = readFileSync(join(dir, ...rel.split("/")));
      if (kept.some((each) => each.equals(bytes))) rmSync(join(dir, ...rel.split("/").slice(0, 2)), { recursive: true });
      else kept.push(bytes);
    }
  },
  execOnly: openCodePrograms,
};

/** The CLI harnesses an image may hold that no server ever installs, by id: laid and sealed at the image's build alone
 *  (scripts/bake-harnesses.mjs), and looked at by a claim as the others are (HarnessEntry.bakes). */
export const IMAGE_INSTALLS: Readonly<Record<string, HarnessInstallEntry>> = Object.freeze({ [OPENCODE.id]: OPENCODE });

// ---- installing -----------------------------------------------------------------------------------------------------------

/** A harness is not installed in `dir` (or not whole): its message names the command that installs it by hand. */
export class HarnessNotInstalled extends Error {
  readonly code = "HARNESS_NOT_INSTALLED";
  /** `byHand` false: the message names no command to install it by hand (an API-only server's refusal, whose caller has
   *  no shell on it, and whose command would fetch). */
  constructor(entry: HarnessInstallEntry, readonly dir: string, readonly version: string, why?: string, lock: string = entry.lock, byHand = true) {
    const said = why ?? `${entry.label} (${entry.package}@${version}) is not installed in ${dir}`;
    super(byHand ? `${said}. Install it by hand with: ${installLine(dir, lock)}; then run the agent again.` : `${said}.`);
  }
}

/** The npm a first use runs, as node and npm's own script (no shell, so no argument is split or read by one): the one that
 *  started this server (npm_execpath, under npx), else the one installed with this node, else `npm` on PATH. */
function npmCommand(env: NodeJS.ProcessEnv): { command: string; args: string[] } {
  const exec = env.npm_execpath;
  if (exec && /\.c?js$/.test(exec) && existsSync(exec)) return { command: process.execPath, args: [exec] };
  for (const beside of [join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]) {
    if (existsSync(beside)) return { command: process.execPath, args: [beside] };
  }
  return { command: "npm", args: [] };
}

/** What npm reads beside its own settings: where programs, its home and the temp folder are, the locale, the CA bundle
 *  and the proxy, with Node's switches that make its fetch use them (the system CA store, the proxy variables). */
export const NPM_ENV_NAMES: readonly string[] = [
  "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
];

/** npm's own settings, which it reads from npm_config_<name> in either case (a registry, a cache, an omit). */
const NPM_CONFIG = /^npm_config_/i;

/** npm's environment: NPM_ENV_NAMES and npm's own settings from `env`, then no name a secret's (withoutSecrets). Never
 *  the server's whole environment: the platform's variables and an operator's others are not npm's. */
export function npmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = pickEnv(env, NPM_ENV_NAMES);
  for (const name of Object.keys(env)) if (NPM_CONFIG.test(name) && env[name] !== undefined) kept[name] = env[name];
  return withoutSecrets(kept);
}

/** Where an image keeps the harness installs it was built with (the Dockerfile's AGENTRUN_BAKE_HARNESSES): one folder
 *  each, `<root>/<harness>@<version>-<platform>` (bakedDirOf), laid at the image's build by npmInstall from the lock serve
 *  ships, as a first use would lay it. Unset: the image holds none. */
export const BAKED_HARNESSES_ENV = "AGENTRUN_BAKED_HARNESSES";
/** The folder an image's install of harness `id` at `pins` is in, under `root`. */
export const bakedDirOf = (root: string, id: string, pins: HarnessPins): string => join(root, `${id}@${pins.version}-${pins.platform}`);

/** Whether a harness may be fetched from npm at run time under `env`: never on an API-only server (AGENTRUN_API_ONLY
 *  on), which runs only the installs its image holds. A value that is neither on nor off counts as on, so a typo never
 *  turns a fetch back on. */
export function runtimeFetchRefused(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(API_ONLY_ENV, env);
  } catch {
    return true;
  }
}

/** Whether `st` is held by root or by this server's user: the one owner rule every look at an image's install keeps. */
function heldBy(st: { uid: number | bigint }): boolean {
  const uid = process.getuid?.();
  return uid === undefined || Number(st.uid) === 0 || Number(st.uid) === uid;
}

/** A folder only root or this user can write to (no link, no group or world write), else false. */
function heldAlone(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && heldBy(st) && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** Every folder above `path` (as named, and as its real path), up to /, held by root or this user, and none that another
 *  can write to unless it is sticky (/tmp): whoever can write a folder above an install can swap the install whole, its
 *  seal with it. */
function aboveHeld(path: string): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  for (const start of [path, real]) {
    for (let at = dirname(start); ; at = dirname(at)) {
      try {
        const st = statSync(at);
        if (!st.isDirectory() || !heldBy(st) || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)) return false;
      } catch {
        return false;
      }
      if (dirname(at) === at) break;
    }
  }
  return true;
}

// An entry's stat line is the kernel's statLine: its device, inode, size, modification and change times (ns), mode and
// link count. A write, truncate, chmod, chown, rename or new hard link sets its change time to the kernel's clock, which
// no call from userspace sets back, and a file put in its place is another inode. It names no owner: a chown since a line
// was taken moved the change time, so the line already differs, and an owner is the one field a run's user namespace
// shows otherwise (the overflow uid for root's files), where a run's process holds an install to its runner's look
// (heldWithoutOwners).

/** For tests: how many files a look at a tree read to hash (`hashed`) and how many trees it walked (`walks`), and a step
 *  run after each file's read, before its stat is taken again (`afterRead`: a write landing mid-hash). */
export const treeProbe: { hashed: number; walks: number; afterRead?: (path: string) => void | Promise<void> } = { hashed: 0, walks: 0 };

/** A file whose stat line moved while it was read: what was read is not what its line names. */
class ReadWhileChanged extends Error {}

/** The sha256 of each file read, by its path and its full stat line (statLine) as both were before the read and again
 *  after it: a file whose line is unchanged is not read again (a look at every claim reads only what changed since). */
const fileDigests = new Map<string, string>();
/** The key each path's sha256 is kept under in fileDigests, so a file read again drops what was kept of it before. */
const digestKeys = new Map<string, string>();
/** The sha256 of the file at `path`, whose stat `st` was taken before its read: its stat is taken again after the read,
 *  and a line that moved between the two (a write landing while it was read) throws ReadWhileChanged, so no digest is
 *  ever paired with a stat line taken after a read of other bytes. */
async function fileSha256(path: string, st: BigIntStats): Promise<string> {
  const line = statLine(st);
  const key = `${path}\0${line}`;
  const known = fileDigests.get(key);
  if (known !== undefined) return known;
  const hash = createHash("sha256");
  let sealed: string | undefined;
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  } catch (error) {
    // An image's exec-only program (0711, root's): its sha256 as the build sealed it, only where it still holds to that
    // seal unread (sealedExecOnly). Anything else this server's user can't read is no digest.
    const seal = sealedExecOnly(path, error);
    if (!seal) throw error;
    sealed = seal.sha256;
  }
  if (sealed === undefined) {
    treeProbe.hashed += 1;
    await treeProbe.afterRead?.(path);
  }
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!after || statLine(after) !== line) throw new ReadWhileChanged();
  if (sealed !== undefined) return sealed;
  const sha256 = hash.digest("hex");
  const old = digestKeys.get(path);
  if (old !== undefined) fileDigests.delete(old);
  fileDigests.set(key, sha256);
  digestKeys.set(path, key);
  return sha256;
}

/** The digest of everything under `at` when all of it is held alone, else undefined: each entry root's or this user's
 *  (heldBy), no file or folder writable by group or others, nothing but files, folders and links, and every link
 *  resolving inside `at` (npm's own bin links do). The digest is over each entry's path, kind and bytes (a link's target
 *  as written), in one order, never its mode or owner (an image's build sets those after the seal). A file this user
 *  can't read counts by the sha256 its install's seal names only when it is an image's exec-only program that still holds
 *  to that seal (sealedExecOnly); else there is no digest. */
async function heldTreeDigest(at: string): Promise<string | undefined> {
  const held = await heldTree(at);
  return "tree" in held ? held.tree : undefined;
}

/** Why a tree is not held alone (heldTree), in words that name no path. */
const OWNER_CHANGED = "its owner changed after the image's build sealed it";
const NOT_HELD = "something in it can be written by someone other than root or this server's user, or links out of it";
/** Why a tree's files are not the ones its seal names (or the ones a runner's look found). */
const NOT_SEALED = "its files are not the ones its seal names";

/** One entry of a tree held alone (heldWalk): its kind (file, folder, link), its path inside the tree, its stat taken in
 *  the walk, and a link's target as written. */
type HeldEntry = { readonly kind: "f" | "d" | "l"; readonly rel: string; readonly path: string; readonly st: BigIntStats; readonly target?: string };

/** Everything under `at`, in one order (sorted names, depth first), each entry lstat'd once, when all of it is held
 *  alone (heldTreeDigest's rules: heldBy, no group or world write, nothing but files, folders and links, every link
 *  resolving inside `at`); else a path-free refusal. Reads no file. */
function heldWalk(at: string, owners = true): HeldEntry[] | { why: string } {
  treeProbe.walks += 1;
  let top: string;
  try {
    top = realpathSync(at);
  } catch {
    return { why: NOT_HELD };
  }
  let changed = 0;
  let why = NOT_HELD;
  const entries: HeldEntry[] = [];
  const walk = (path: string, rel: string): boolean => {
    let st: BigIntStats;
    try {
      st = lstatSync(path, { bigint: true });
    } catch {
      return false;
    }
    // `owners` false: a run's process that can't see them (heldWithoutOwners), its runner's look having seen them.
    if (owners && !heldBy(st)) {
      why = OWNER_CHANGED;
      return false;
    }
    if (st.isSymbolicLink()) {
      if (!rel) return false;
      try {
        const real = realpathSync(path);
        if (real !== top && !real.startsWith(top + sep)) return false;
        entries.push({ kind: "l", rel, path, st, target: readlinkSync(path) });
        return true;
      } catch {
        return false;
      }
    }
    // An npm bin link is normally 0777. Count its target only at the target's own entry.
    if (!st.isFile() && !st.isDirectory()) return false;
    if ((st.mode & 0o022n) !== 0n) changed++;
    if (st.isFile()) {
      entries.push({ kind: "f", rel, path, st });
      return true;
    }
    entries.push({ kind: "d", rel, path, st });
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return false;
    }
    for (const name of names.sort()) if (!walk(join(path, name), rel === "" ? name : `${rel}/${name}`)) return false;
    return true;
  };
  const complete = walk(at, "");
  if (changed) {
    const count = complete ? ` The group or others can now write to ${changed} ${changed === 1 ? "file or directory" : "files or directories"}.` : "";
    return { why: `Permissions changed after the image build sealed the install.${count} A volume permission rewrite may have followed a link into the image.` };
  }
  return complete ? entries : { why };
}

/** The digest of every entry's stat line in a walk (heldWalk), one line each, `<kind> <path>\0<statLine>[:<target>]`: what
 *  a run's process walks again, reading no file, to hold the install to its runner's look (bakedHolds). */
const statDigestOf = (entries: readonly HeldEntry[]): string =>
  createHash("sha256")
    .update(entries.map((each) => `${each.kind} ${each.rel}\0${statLine(each.st)}${each.target === undefined ? "" : `:${each.target}`}`).join("\n"))
    .digest("hex");

/** heldTreeDigest's digest of `at` (`tree`), with the digest of every entry's stat line in that same walk (`stat`,
 *  statDigestOf), each file's digest paired with the stat line taken before its read and found again after it
 *  (fileSha256); else why not: not held alone, or a file changed while it was read. */
async function heldTree(at: string): Promise<{ tree: string; stat: string; entries: readonly HeldLine[]; rootAlone: boolean } | { why: string }> {
  // The walk is one pass of lstat (an install holds thousands of entries; a claim waits for it); only the files whose
  // digest is not known at their stat line are read, a few at a time.
  const entries = heldWalk(at);
  if ("why" in entries) return entries;
  const lines = new Array<string>(entries.length);
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < entries.length) {
      const index = next++;
      const each = entries[index]!;
      lines[index] = each.kind === "l" ? `l ${each.rel}\0${each.target}` : each.kind === "d" ? `d ${each.rel}` : `f ${each.rel}\0${await fileSha256(each.path, each.st)}`;
    }
  };
  try {
    await Promise.all(Array.from({ length: 8 }, reader));
  } catch (error) {
    return { why: error instanceof ReadWhileChanged ? "a file in it changed while it was read" : NOT_HELD };
  }
  return { tree: createHash("sha256").update(lines.join("\n")).digest("hex"), stat: statDigestOf(entries), entries: heldLinesOf(entries), rootAlone: entries.every((each) => each.st.uid === 0n) };
}

/** One entry of a walk as a runner hands it to a run's process: `<kind> <path inside>` (with a link's target after a
 *  NUL), and its stat line (statLine). */
export type HeldLine = readonly [string, string];
const heldLinesOf = (entries: readonly HeldEntry[]): HeldLine[] => entries.map((each) => [`${each.kind} ${each.rel}${each.target === undefined ? "" : `\0${each.target}`}`, statLine(each.st)] as const);

/** Each file's stat line in a walk, by its path inside the tree: what a run's process records of an install it held
 *  without owners (the kernel's holdWithoutOwners). */
const fileLinesOf = (entries: readonly HeldEntry[]): ReadonlyMap<string, string> => new Map(entries.filter((each) => each.kind === "f").map((each) => [each.rel, statLine(each.st)]));

/** The device and inode of `at` and of each folder above it, up to /, as named (each followed to what it names): what a
 *  run's process finds again before it trusts its runner's look at the install there. Undefined when one can't be read. */
function rootIdOf(at: string): string | undefined {
  const ids: string[] = [];
  try {
    for (let path = at; ; path = dirname(path)) {
      const st = statSync(path, { bigint: true });
      ids.push(`${st.dev}:${st.ino}`);
      if (dirname(path) === path) break;
    }
  } catch {
    return undefined;
  }
  return ids.join(",");
}

/** The seal an image's build writes beside each install it lays (sealBake): the digest of its tree, the sha256 of the
 *  lock it was laid from, and each exec-only program's sha256, mode and size, by its path inside the install (what
 *  sealedExecOnly holds such a file to, unread). A file in the image's root, beside `<harness>@<version>-<platform>`. */
export const bakedSealOf = (at: string): string => `${at}.seal.json`;
type BakeSeal = { tree: string; lock: string; execOnly?: Record<string, SealedExecOnly> };

/** An ELF file's first four bytes. */
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
/** A shared library's name (`libfoo.so`, `libfoo.so.1.2`): loaded by a program, never run, so left readable. */
const SHARED_OBJECT = /\.so(\.\d+)*$/;

/** The first program under `at` (an ELF file anyone may run, not a shared library) that is not in `set`, by its path
 *  inside `at`; undefined when there is none. */
async function strayProgram(at: string, set: ReadonlySet<string>): Promise<string | undefined> {
  const walk = async (path: string, rel: string): Promise<string | undefined> => {
    const st = await lstat(path);
    if (st.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        const found = await walk(join(path, name), rel === "" ? name : `${rel}/${name}`);
        if (found) return found;
      }
      return undefined;
    }
    if (!st.isFile() || (st.mode & 0o111) === 0 || set.has(rel) || SHARED_OBJECT.test(rel)) return undefined;
    const handle = await open(path, "r");
    try {
      const head = Buffer.alloc(4);
      const { bytesRead } = await handle.read(head, 0, 4, 0);
      return bytesRead === 4 && head.equals(ELF_MAGIC) ? rel : undefined;
    } finally {
      await handle.close();
    }
  };
  return walk(at, "");
}

/** Makes each of `entry`'s exec-only programs in the install at `at` (entry.execOnly) mode 0711 and says what the seal
 *  holds it to: its sha256 (read here, by the build's user), mode and size. Throws when the install holds a program
 *  outside that set, so a harness that grows one fails the build until its set names it. */
const sealExecOnly = (entry: HarnessInstallEntry, at: string, pins: HarnessPins): Promise<Record<string, SealedExecOnly>> => sealPrograms(entry.id, at, entry.execOnly?.(at, pins) ?? []);

/** sealExecOnly for harness `id`'s install at `at`, its exec-only programs `programs` (paths inside it), and the programs
 *  it holds that stay readable (`readable`: neither made exec-only nor stray). */
async function sealPrograms(id: string, at: string, programs: readonly string[], readable: readonly string[] = []): Promise<Record<string, SealedExecOnly>> {
  const set = new Set(programs);
  const stray = await strayProgram(at, new Set([...programs, ...readable]));
  if (stray) throw new Error(`the install of ${id} at ${at} holds a program its exec-only set does not name: ${stray}`);
  const sealed: Record<string, SealedExecOnly> = {};
  for (const rel of [...set].sort()) {
    const path = join(at, ...rel.split("/"));
    await chmod(path, 0o711);
    const sha256 = await sha256Of(path);
    const st = await lstat(path);
    if (!st.isFile() || (st.mode & 0o7777) !== 0o711) throw new Error(`the install of ${id} at ${at} could not make ${rel} exec-only`);
    sealed[rel] = { sha256, mode: st.mode & 0o7777, size: st.size };
  }
  return sealed;
}

const sha256Of = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");

/** The packages in the install at `at` against the lock beside them (its package-lock.json, as npmInstall lays it): why
 *  not every package the lock names is there at its version (an optional one, a platform package of another platform,
 *  may be absent), or one is there the lock does not name; undefined when they agree. */
async function treeAgainstLock(at: string): Promise<string | undefined> {
  const lock = JSON.parse(await readFile(join(at, "package-lock.json"), "utf8")) as { packages?: Record<string, { version?: string; optional?: boolean; dev?: boolean }> };
  const locked = lock.packages ?? {};
  const found = new Set<string>();
  const list = async (folder: string, rel: string): Promise<void> => {
    for (const name of (await readdir(folder).catch(() => [] as string[])).filter((each) => !each.startsWith("."))) {
      const names = name.startsWith("@") ? (await readdir(join(folder, name)).catch(() => [] as string[])).map((inner) => `${name}/${inner}`) : [name];
      for (const each of names) {
        found.add(`${rel}/${each}`);
        await list(join(folder, each, "node_modules"), `${rel}/${each}/node_modules`);
      }
    }
  };
  await list(join(at, "node_modules"), "node_modules");
  for (const [path, each] of Object.entries(locked)) {
    if (path === "") continue;
    if (!found.has(path)) {
      if (each.optional || each.dev) continue;
      return `${path} is in its lock and not in the install`;
    }
    const version = (JSON.parse(await readFile(join(at, path, "package.json"), "utf8").catch(() => "{}")) as { version?: unknown }).version;
    if (each.version !== undefined && version !== each.version) return `${path} is at ${String(version)}, and its lock says ${each.version}`;
  }
  for (const path of found) if (!(path in locked)) return `${path} is not in its lock`;
  return undefined;
}

/** Seals the install npmInstall laid at `at` for an image (scripts/bake-harnesses.mjs): checked whole and held alone, its
 *  packages the lock's, at its versions, the lock the one `lock` is (entry.lock: the one serve ships), its programs made
 *  exec-only (sealExecOnly), then the seal written beside it. A first use accepts only an install whose tree and lock still match its seal (bakedInstall). */
export async function sealBake(entry: HarnessInstallEntry, at: string, pins: HarnessPins, lock: string = entry.lock): Promise<void> {
  const missing = entry.lacking(at, pins);
  if (missing) throw new Error(`the install of ${entry.id} at ${at} lacks ${missing}`);
  if (!(await readFile(join(at, "package-lock.json")).then(async (laid) => laid.equals(await readFile(lock)), () => false))) throw new Error(`the install of ${entry.id} at ${at} was not laid from ${lock}`);
  const off = await treeAgainstLock(at);
  if (off) throw new Error(`the install of ${entry.id} at ${at} is not its lock's: ${off}`);
  const execOnly = await sealExecOnly(entry, at, pins);
  const tree = await heldTreeDigest(at);
  if (tree === undefined) throw new Error(`the install of ${entry.id} at ${at} is not held alone (someone other than root or this user can write to it, or it holds a link out of it)`);
  const seal: BakeSeal = { tree, lock: await sha256Of(lock), execOnly };
  await rm(bakedSealOf(at), { force: true });
  await writeFile(bakedSealOf(at), `${JSON.stringify(seal)}\n`, { mode: 0o444, flag: "wx" });
}

/** The seal at `path` when it is a file held alone (heldBy, no group or world write, no link) of the seal's shape. */
function readSealSync(path: string): BakeSeal | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || !heldBy(st) || (st.mode & 0o022) !== 0) return undefined;
    return sealIn(readFileSync(path, "utf8"));
  } catch {
    // A seal that can't be read or isn't JSON (cut short) is no seal: undefined, so the caller says why the install can't
    // be used, never throws.
    return undefined;
  }
}

/** The seal a seal file's text holds (its tree and lock), else undefined. */
function sealIn(text: string): BakeSeal | undefined {
  const seal = JSON.parse(text) as Partial<BakeSeal> | undefined;
  return typeof seal?.tree === "string" && typeof seal.lock === "string" ? { tree: seal.tree, lock: seal.lock } : undefined;
}

/** The seal at `path` read where its owner can't be seen (a run's process holding an install to its runner's look
 *  without owners): read only when its stat line, every field but the owner, is `line`, the one its runner's look found,
 *  before the read and again after it; else undefined. A seal chowned, chmod'ed, rewritten or replaced since that look has
 *  another line. */
function heldSealSync(path: string, line: string): BakeSeal | undefined {
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || statLine(before) !== line) return undefined;
    const seal = sealIn(readFileSync(path, "utf8"));
    const after = lstatSync(path, { bigint: true });
    return statLine(after) === line ? seal : undefined;
  } catch {
    return undefined;
  }
}
const readSeal = async (path: string): Promise<BakeSeal | undefined> => readSealSync(path);

/** Where the image keeps its installs: the one root its build wrote into BAKED_ROOT_FILE (root's alone, bakedRoot), when
 *  that file is there, whatever the environment says; why not, when that file is there and does not hold; else
 *  BAKED_HARNESSES_ENV (an image built before that file, whose programs are readable). */
function bakedRootOf(env: NodeJS.ProcessEnv): { root: string; fromFile?: true } | { why: string } | undefined {
  try {
    lstatSync(BAKED_ROOT_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { why: "the image's file naming its root can't be read" };
    const root = env[BAKED_HARNESSES_ENV];
    return root ? { root } : undefined;
  }
  const baked = bakedRoot();
  return baked ? { root: baked.root, fromFile: true } : { why: "the image's file naming its root is not root's alone, or names no one root" };
}

/** Check the location before reading any package. Only an absent pin allows the npm path. On a writable
 *  install directory, keep the refusal and walk for the count, even if its contents are no longer readable. */
function bakeLocation(root: string, at: string): true | { why: string } | undefined {
  let st;
  try {
    st = lstatSync(at, { throwIfNoEntry: false });
  } catch {
    return { why: NOT_HELD_ABOVE };
  }
  if (!st) return undefined;
  if (!heldAlone(root) || !st.isDirectory() || !aboveHeld(at)) return { why: NOT_HELD_ABOVE };
  if (!heldBy(st)) return { why: OWNER_CHANGED };
  if ((st.mode & 0o022) === 0) return true;
  const walk = heldWalk(at);
  return "why" in walk ? walk : { why: NOT_HELD };
}

/** What a look at the image's install of `entry` at `pins` (BAKED_HARNESSES_ENV) finds: none when the image names no root
 *  or holds no folder at the pin; else the folder, when it is whole, held alone (it, its root and every folder above),
 *  laid from `lock` and unchanged since its seal; else why not, in words that name no path. */
async function bakedLook(entry: HarnessInstallEntry, pins: HarnessPins, env: NodeJS.ProcessEnv, lock: string = entry.lock): Promise<BakedSeen | { why: string } | undefined> {
  const named = bakedRootOf(env);
  if (named && "why" in named) return named;
  const root = named?.root;
  if (!root || !isAbsolute(root)) return undefined;
  const at = bakedDirOf(root, entry.id, pins);
  const location = bakeLocation(root, at);
  if (location !== true) return location;
  if (entry.lacking(at, pins) !== undefined) return { why: NOT_WHOLE };
  return sealedLookAt(named, at, async (sealed) => (sealed === (await sha256Of(lock).catch(() => undefined)) ? undefined : "it was not laid from the lock this server ships"));
}

/** bakedLook's look at the image's install at `at` (its root and every folder above it already held alone), from its
 *  seal on: the seal the image's build wrote, laid from what this server pins (`lockWhy` of the seal's lock: why not,
 *  else undefined), the folders' ids, one walk of it whose digest is the seal's, and (rootAlone) every entry's stat line
 *  and the seal's where the image's root file named the root and they are all root's. */
async function sealedLookAt(named: { fromFile?: true } | undefined, at: string, lockWhy: (lock: string) => Promise<string | undefined>): Promise<BakedSeen | { why: string }> {
  const sealBefore = await lstat(bakedSealOf(at), { bigint: true }).catch(() => undefined);
  const seal = await readSeal(bakedSealOf(at));
  if (!seal) return { why: "it has no seal from the image's build" };
  const notLaid = await lockWhy(seal.lock);
  if (notLaid !== undefined) return { why: notLaid };
  const rootId = rootIdOf(at);
  if (rootId === undefined) return { why: NOT_HELD_ABOVE };
  const held = await heldTree(at);
  if ("why" in held) return held;
  if (held.tree !== seal.tree) return { why: NOT_SEALED };
  // The seal's line as it was read (one taken after the read, unmoved), and whether the image's file named the root
  // (root's alone, in a chain root's alone: bakedRoot) and every entry of the install and its seal are root's: what a
  // run's process that can't see owners holds the install to (heldWithoutOwners).
  const sealAfter = await lstat(bakedSealOf(at), { bigint: true }).catch(() => undefined);
  const sealLine = sealBefore && sealAfter && statLine(sealBefore) === statLine(sealAfter) ? statLine(sealAfter) : undefined;
  const rootAlone = named?.fromFile === true && held.rootAlone && sealAfter?.uid === 0n;
  return { at, tree: held.tree, stat: held.stat, rootId, ...(rootAlone && sealLine !== undefined ? { rootAlone: true as const, seal: sealLine, entries: held.entries } : {}) };
}

const NOT_HELD_ABOVE = "someone other than root or this server's user can write to it or to a folder above it, or it is a link";
const NOT_WHOLE = "it is not whole at the pin";

/** What a look at the image's install of a harness found that it holds (bakedLook): its folder (`at`), the tree digest
 *  its seal names, which the look matched (`tree`), the digest of every entry's stat line in that same walk (`stat`:
 *  statDigestOf), and the device and inode of the folder and of each folder above it (`rootId`: rootIdOf). A runner
 *  hands it to a run's process (runner/harness-look.ts), which holds the install to it by stat alone (bakedHolds). */
export type BakedSeen = {
  readonly at: string;
  readonly tree: string;
  readonly stat: string;
  readonly rootId: string;
  /** Set only where the image's root file named the root and every entry of the install, and its seal, is root's: with the
   *  seal's stat line, unmoved across its read, and every entry's (`entries`), what a run's process that can't see owners
   *  holds the install to (heldWithoutOwners). */
  readonly rootAlone?: true;
  readonly seal?: string;
  readonly entries?: readonly HeldLine[];
};
/** What a look at the image's install of a harness finds: none (the image holds none at the pin), the folder, or why it
 *  can't be used, in words that name no path. */
export type BakedFound = { readonly at: string } | { readonly why: string } | undefined;

/** The looks at the image's installs under way (bakedCheck), by harness, pins and lock. */
const bakedChecks = new Map<string, Promise<unknown>>();

/** bakedLook for a runner, at its start and at each claim: one under way for the same install (the runner's start's,
 *  begun before a first claim) is waited for first, then this one looks again, so a claim never takes a look begun
 *  before it, and the files that look read are not read again (fileSha256). */
export async function bakedCheck(entry: HarnessInstallEntry, pins: HarnessPins, env: NodeJS.ProcessEnv, lock: string = entry.lock): Promise<BakedSeen | { why: string } | undefined> {
  const key = JSON.stringify([entry.id, pins.version, pins.platform, lock]);
  const running = bakedChecks.get(key);
  if (running) await running.catch(() => undefined);
  const mine = bakedLook(entry, pins, env, lock);
  bakedChecks.set(key, mine);
  const done = () => void (bakedChecks.get(key) === mine && bakedChecks.delete(key));
  mine.then(done, done);
  return mine;
}

/** The image's install of `entry` at `pins` held to the look a runner took of it for this claim (`seen`: bakedLook's), in
 *  a run's own process, reading no file: the folder the image names is the one looked at, it and every folder above it
 *  are held alone and are the same folders (rootIdOf), it is whole at the pin, and one walk of it finds every entry's
 *  stat line as the runner's walk found it (statDigestOf). A file written, replaced, renamed, chmod'ed or chown'ed since
 *  has another line (its change time, which no call from userspace sets back, or its inode), so it is refused, as a
 *  folder swapped in is. The folder when it holds; else why not, in words that name no path. */
export function bakedHolds(entry: HarnessInstallEntry, pins: HarnessPins, env: NodeJS.ProcessEnv, seen: BakedSeen, slotUid?: number): { at: string } | { why: string } {
  // Two positive signals, both exact and both required (slotWithoutOwners): the runner's channel says it started this
  // process as slot uid `slotUid`, and this process's uid map is exactly `<slotUid> <slotUid> 1`. With them, a look the
  // runner found root's alone is held without owners; anything else is held as before.
  if (slotWithoutOwners(slotUid)) {
    const root = rootNamedIn();
    if (root === undefined || bakedDirOf(root, entry.id, pins) !== seen.at) return { why: "its runner looked at another install than the one this image names" };
    if (entry.lacking(seen.at, pins) !== undefined) return { why: NOT_WHOLE };
    const held = heldWithoutOwners(seen, slotUid!);
    if (held) return held;
  }
  const named = bakedRootOf(env);
  if (named && "why" in named) return named;
  const root = named?.root;
  if (!root || !isAbsolute(root) || bakedDirOf(root, entry.id, pins) !== seen.at) return { why: "its runner looked at another install than the one this image names" };
  const at = seen.at;
  const location = bakeLocation(root, at);
  if (location !== true) return location ?? { why: NOT_HELD_ABOVE };
  if (entry.lacking(at, pins) !== undefined) return { why: NOT_WHOLE };
  if (rootIdOf(at) !== seen.rootId) return { why: "it or a folder above it is not the one its runner looked at" };
  const entries = heldWalk(at);
  if ("why" in entries) return entries;
  return statDigestOf(entries) === seen.stat ? { at } : { why: NOT_SEALED };
}

/** Whether this process takes its runner's look without owners: the runner's channel named the slot uid it started this
 *  process as (`slotUid`: handed over that channel, never read from the environment), this process is that uid, and its
 *  uid map is exactly one line mapping that uid to itself (the kernel's mappedAlone): a user namespace of the slot's uid
 *  alone, where every file root holds shows as the overflow uid. Both signals are positive; a missing or unreadable one
 *  is false, and the full check, by owners, is made instead (which refuses root's install in such a namespace). */
export function slotWithoutOwners(slotUid: number | undefined): boolean {
  return slotUid !== undefined && process.getuid?.() === slotUid && mappedAlone(slotUid);
}

/** A run's process, started as a slot's uid in a user namespace of that uid alone (slotWithoutOwners), holding the image's
 *  install at `seen.at` to the look its runner took of it, for a look that found it root's alone (`rootAlone`, with every
 *  entry's stat line and the seal's); undefined for a look that did not, which the caller checks by owners as before.
 *
 *  Nothing here can tell root's files from another's, and the folders above the install are not the runner's to it: the
 *  run's / may be its own (a sandbox's tmpfs, measured: the run's / was another device and inode, owned by the slot,
 *  while every folder and file below it, the root file, the image's root and the install, kept its device, inode, size,
 *  times and mode, and only its owner read as the overflow uid). So every check that climbs to / (the root file's chain,
 *  heldAlone, aboveHeld, rootIdOf) stays the runner's, made in the host's view; this walk (heldWalk, every rule but the
 *  owner's) stops at the install's own folder, its first entry. Each entry's stat line must be the runner's: device,
 *  inode, size, times, mode and link count, the owner the one field not compared. That loses nothing: chown and chmod set
 *  the change time, which no call from userspace sets back, so an owner or mode changed since the runner's look (even put
 *  back) has another line; a hard link made to an entry moves its link count and change time; a file or folder put in
 *  its place is another inode. The seal's line must be the runner's too. A refusal names the fields that moved (never a
 *  path), so a sandbox whose binds keep no device or inode is seen for what it is. Held, the install's files are recorded
 *  in this process (the kernel's holdWithoutOwners). */
export function heldWithoutOwners(seen: BakedSeen, slotUid: number): { at: string } | { why: string } | undefined {
  if (seen.rootAlone !== true || typeof seen.seal !== "string" || !Array.isArray(seen.entries)) return undefined;
  const at = seen.at;
  const entries = heldWalk(at, false);
  if ("why" in entries) return entries;
  const now = heldLinesOf(entries);
  const looked = new Map(seen.entries.map(([key, line]) => [key, line]));
  if (now.length !== looked.size || now.some(([key]) => !looked.has(key))) return { why: `${NOT_LOOKED} (an entry was added, removed or renamed)` };
  const fields = new Set<string>();
  for (const [key, line] of now) for (const field of statFieldsDiffering(looked.get(key)!, line)) fields.add(field);
  if (fields.size > 0) return { why: `${NOT_LOOKED} (${fieldWords(fields)})` };
  const sealNow = lstatOr(bakedSealOf(at));
  if (!sealNow?.isFile()) return { why: "its seal is not the one its runner looked at (it is gone)" };
  const sealFields = statFieldsDiffering(seen.seal, statLine(sealNow));
  if (sealFields.length > 0) return { why: `its seal is not the one its runner looked at (${fieldWords(new Set(sealFields))})` };
  holdWithoutOwners(at, slotUid, fileLinesOf(entries), seen.seal);
  heldLooks.set(at, { seen, slotUid });
  return { at };
}

/** The runner's looks this process held installs to without owners (heldWithoutOwners), by folder: what an
 *  owner-installed harness's own check (archiveBakeAt, archiveBakeChanged) takes in place of a look of its own. */
const heldLooks = new Map<string, { readonly seen: BakedSeen; readonly slotUid: number }>();

/** The runner's look this process held the install at `at` to without owners, while it is still that slot's uid, so
 *  mapped (the kernel's heldWithoutOwnersAt); else none. */
const heldLookAt = (at: string): { readonly seen: BakedSeen; readonly slotUid: number } | undefined => {
  const held = heldLooks.get(at);
  return held && heldWithoutOwnersAt(at) ? held : undefined;
};

/** Why an install is not the one its runner looked at, in words that name no path. */
const NOT_LOOKED = "its files are not the ones its runner looked at";
/** The fields that moved, in statLine's order, as a refusal says them: `ctime differs`, `ctime, nlink differ`. */
const fieldWords = (fields: ReadonlySet<string>): string => {
  const named = STAT_FIELDS.filter((field) => fields.has(field));
  return `${named.join(", ")} ${named.length === 1 ? "differs" : "differ"}`;
};

const lstatOr = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
};

/** The image's own install of `entry` at `pins` (BAKED_HARNESSES_ENV), when there is one whole, held alone and unchanged
 *  since the image's build sealed it (bakedLook): undefined otherwise. */
export async function bakedInstall(entry: HarnessInstallEntry, pins: HarnessPins, env: NodeJS.ProcessEnv, lock: string = entry.lock): Promise<string | undefined> {
  const look = await bakedLook(entry, pins, env, lock);
  return look && "at" in look ? look.at : undefined;
}

// ---- an image's install of a harness laid from a pinned archive (an owner-installed one: agy, harness-owned.ts) ----------

/** Seals the install of harness `id` an image's build laid at `at` from its pinned archive (harness-owned.ts bake): its
 *  programs made exec-only (`programs`, by their paths inside it; any other program in it fails the build), the install
 *  held alone, then the seal written beside it, the archive's pinned sha256 standing for the lock an npm install's seal
 *  names. `readable`: its programs left readable, held by the tree's digest alone: Grok Build's, whose agent host opens
 *  Grok's binary through /proc/<pid>/exe and whose process watch reads the agent host's there. A process started from a
 *  program its user can't read can't be read there either. */
export async function sealArchiveBake(id: string, at: string, programs: readonly string[], archive: string, readable: readonly string[] = []): Promise<void> {
  const execOnly = await sealPrograms(id, at, programs, readable);
  const tree = await heldTreeDigest(at);
  if (tree === undefined) throw new Error(`the install of ${id} at ${at} is not held alone (someone other than root or this user can write to it, or it holds a link out of it)`);
  const seal: BakeSeal = { tree, lock: archive, execOnly };
  await rm(bakedSealOf(at), { force: true });
  await writeFile(bakedSealOf(at), `${JSON.stringify(seal)}\n`, { mode: 0o444, flag: "wx" });
}

/** The image's install of harness `id` at `version` for `platform`, laid from the archive whose pinned sha256 is
 *  `archive`, looked at without reading its files: none when the image names no root (as bakedLook finds it) or holds no
 *  folder at the pin; else the folder, when it, its root and every folder above it are held alone and its seal is the
 *  build's for that archive; else why not, in words that name no path. Its files are held to the seal by
 *  archiveBakeChanged. */
export function archiveBakeAt(env: NodeJS.ProcessEnv, id: string, version: string, platform: string, archive: string): { at: string } | { why: string } | undefined {
  // A run's process that held the image's install to its runner's look without owners (runner/harness-look.ts
  // heldOwnedLook): the runner made every check here in the host's view, and this process can make none by owner.
  const namedRoot = rootNamedIn();
  const heldAt = namedRoot === undefined ? undefined : bakedDirOf(namedRoot, id, { version, platform });
  const looked = heldAt === undefined ? undefined : heldLookAt(heldAt);
  if (heldAt !== undefined && looked) {
    // Its seal is root's, which this process sees as the overflow uid: read by the look's line, never by owner.
    const seal = typeof looked.seen.seal === "string" ? heldSealSync(bakedSealOf(heldAt), looked.seen.seal) : undefined;
    if (!seal) return { why: "its seal is not the one its runner looked at" };
    return seal.lock === archive ? { at: heldAt } : { why: "it was not laid from the archive this server pins" };
  }
  const named = bakedRootOf(env);
  if (named && "why" in named) return named;
  const root = named?.root;
  if (!root || !isAbsolute(root)) return undefined;
  const at = bakedDirOf(root, id, { version, platform });
  if (!lstatSync(at, { throwIfNoEntry: false })) return undefined;
  if (!heldAlone(root) || !heldAlone(at) || !aboveHeld(at)) return { why: "someone other than root or this server's user can write to it or to a folder above it, or it is a link" };
  const seal = readSealSync(bakedSealOf(at));
  if (!seal) return { why: "it has no seal from the image's build" };
  if (seal.lock !== archive) return { why: "it was not laid from the archive this server pins" };
  return { at };
}

/** Why the files of the image's install at `at` (archiveBakeAt's) are not the ones its seal names, read as bakedLook
 *  reads them (an exec-only program by its seal, unread); undefined when they are. */
export async function archiveBakeChanged(at: string): Promise<string | undefined> {
  // Held to its runner's look without owners: its files and seal are held to that look's stat lines again, never read.
  const looked = heldLookAt(at);
  if (looked) {
    const again = heldWithoutOwners(looked.seen, looked.slotUid);
    return again === undefined ? NOT_LOOKED : "why" in again ? again.why : undefined;
  }
  const seal = await readSeal(bakedSealOf(at));
  if (!seal) return "it has no seal from the image's build";
  const held = await heldTree(at);
  if ("why" in held) return held.why;
  return held.tree === seal.tree ? undefined : NOT_SEALED;
}

/** archiveBakeAt and archiveBakeChanged as a runner takes them for a claim (runner/harness-look.ts), as bakedLook for an
 *  npm install: none when the image holds no folder at the pin; else the folder, when it, its root and every folder
 *  above it are held alone, its seal is the build's for the archive pinned by `archive` and its files are the ones its
 *  seal names, with every entry's stat line and the seal's where all are root's (rootAlone); else why not, in words that
 *  name no path. The run's process holds the install to it (heldOwnedLook) where it can't see owners. */
export async function archiveBakeLook(env: NodeJS.ProcessEnv, id: string, version: string, platform: string, archive: string): Promise<BakedSeen | { why: string } | undefined> {
  const named = bakedRootOf(env);
  if (named && "why" in named) return named;
  const root = named?.root;
  if (!root || !isAbsolute(root)) return undefined;
  const at = bakedDirOf(root, id, { version, platform });
  if (!(await lstat(at).catch(() => undefined))) return undefined;
  if (!heldAlone(root) || !heldAlone(at) || !aboveHeld(at)) return { why: NOT_HELD_ABOVE };
  return sealedLookAt(named, at, async (sealed) => (sealed === archive ? undefined : "it was not laid from the archive this server pins"));
}

/** A baked install at the pin is the only source. Anyone who can write the data (including a run as the server
 *  user) can plant a folder or link at `dir`. Ignore it entirely. Each claim checks the image's own tree again,
 *  whole, held alone and as sealed (or holds it to its runner's look, bakedHolds). Only with no image install
 *  does the server user's npm install count, checked by the entry's lacking. */
export async function installLacking(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, env: NodeJS.ProcessEnv = process.env, baked: () => Promise<BakedFound> = () => bakedLook(entry, pins, env)): Promise<string | undefined> {
  const look = await baked();
  if (!look) return entry.lacking(dir, pins);
  return "why" in look ? `the image's install at the pin (${look.why})` : undefined;
}

/** Load exactly what the claim checked, by the image's own path. Never fall back to data on a refusal. */
export async function installRoot(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const look = await bakedLook(entry, pins, env);
  if (look && "at" in look) return look.at;
  if (look) throw bakeRefusal(entry, dir, pins, look.why);
  return realpath(dir).catch(() => dir);
}

/** The refusal where the image holds an install of `entry` at the pin that can't be used (`why`, a look's words): no
 *  path, no command. A claim whose look refused it fails in these words (cli-run-spec.ts), as an install would. */
export const bakeRefusal = (entry: HarnessInstallEntry, dir: string, pins: HarnessPins, why: string, lock: string = entry.lock): HarnessNotInstalled =>
  new HarnessNotInstalled(entry, dir, pins.version, `${entry.label} (${entry.package}@${pins.version}) can't run here: its image's install of it for ${pins.platform} can't be used (${why}), and a server whose image holds one installs no other`, lock, false);

/** An API-only server's refusal of a harness its image holds no install of at the pin, or one that can't be used (`why`, a
 *  look's words). Its words name no path of this server and no command to run by hand: its caller has no shell here, and
 *  that command would fetch. */
export function apiOnlyRefusal(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, why?: string, lock: string = entry.lock): HarnessNotInstalled {
  const image = why !== undefined ? `its image's install of it for ${pins.platform} can't be used (${why})` : `its image holds no install of it for ${pins.platform}`;
  return new HarnessNotInstalled(entry, dir, pins.version, `${entry.label} (${entry.package}@${pins.version}) can't run here: this server is API-only (${API_ONLY_ENV}) and fetches no harness at run time, and ${image} (an image built with AGENTRUN_BAKE_HARNESSES=${entry.id} holds one)`, lock, false);
}

/** Installs `entry`'s package at `pins.version` into `dir` by `lock` (default the one AgentRun ships) and the package.json
 *  beside it: `npm ci` in a fresh directory beside `dir`, with no key of this server's in its environment, no package's
 *  install script and the optional platform package included; checked whole there (its `lacking`), then renamed into
 *  place and made read-only. Resolves once it is in; rejects with HarnessNotInstalled naming why, and leaves `dir` as it
 *  was. `signal`: aborted, npm is stopped (SIGTERM, then SIGKILL after NPM_STOP_GRACE_MS); `onKilled` hears of a SIGKILL.
 *  `fromImage: false`: the image's install is not looked at, for the image's build laying it (scripts/bake-harnesses.mjs),
 *  which may lay it again over one already there; a server's first use always looks. */
export async function npmInstall(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, { lock = entry.lock, env = process.env, timeoutMs = INSTALL_TIMEOUT_MS, signal, onKilled, fromImage = true }: { lock?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; onKilled?: () => void; fromImage?: boolean } = {}): Promise<void> {
  const { version } = pins;
  const fail = (why: string) => new HarnessNotInstalled(entry, dir, version, `Couldn't install ${entry.label} (${entry.package}@${version}) from npm: ${why}`, lock);
  // A verified image install is ready as-is. Never link it into the data or fetch a replacement.
  const baked = fromImage ? await bakedLook(entry, pins, env, lock) : undefined;
  if (baked && "at" in baked) return;
  if (runtimeFetchRefused(env) || runtimeFetchRefused(process.env)) throw apiOnlyRefusal(entry, dir, pins, baked?.why, lock);
  // An image that holds an install at the pin is the only source of it: one that can't be used is refused, never replaced
  // by an install from npm into the data, which anyone who can write the data could change after.
  if (baked) throw bakeRefusal(entry, dir, pins, baked.why, lock);
  const manifest = join(dirname(lock), "package.json");
  const root = (JSON.parse(await readFile(lock, "utf8")) as { packages?: Record<string, { dependencies?: Record<string, string> }> }).packages?.[""];
  const named = (JSON.parse(await readFile(manifest, "utf8")) as { dependencies?: Record<string, string> }).dependencies;
  const alone = (deps: Record<string, string> | undefined) => deps?.[entry.package] === version && Object.keys(deps).length === 1;
  if (!alone(root?.dependencies) || !alone(named)) throw fail(`its lock (${lock}) is not for ${entry.package}@${version} alone`);
  const parent = dirname(dir);
  checkInstallParent(parent);
  await mkdir(parent, { recursive: true, mode: HELD_FOLDER_MODE });
  // What an earlier install left part way: never read, removed now if it can be (this install works in a fresh directory
  // of its own, so one that can't be stays for a later sweep: HarnessInstall's look at an installed harness).
  await sweepLeftovers(dir);
  const staging = await mkdtemp(join(parent, leftoverPrefix(dir)));
  try {
    await copyFile(manifest, join(staging, "package.json"));
    await copyFile(lock, join(staging, "package-lock.json"));
    // --include=optional: the CLI is an optional platform package, which a person's omit=optional would leave out.
    await runNpm(["ci", "--prefix", staging, "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund", "--loglevel=error"], env, timeoutMs, signal, onKilled).catch((why: Error) => Promise.reject(fail(why.message)));
    entry.finish?.(staging, pins);
    const missing = entry.lacking(staging, pins);
    if (missing) throw fail(`npm ended, and the install lacks ${missing}`);
    // Into place whole: what was there (an install cut short, one by hand) goes aside first, then away.
    // Anything there, a link too (one to an image's install the image no longer holds leads nowhere, and a rename onto it
    // would fail for good), is moved aside: lstat, never a look that follows it.
    const old = (await lstat(dir).catch(() => undefined)) ? `${staging}-old` : undefined;
    if (old) await rename(dir, old);
    await rename(staging, dir);
    // Read-only once in place, and readable by every user: a write into it by mistake fails, and a run's process (a slot's
    // user of its own, run-child-host.ts) loads it. (The server's own uid could change that back; each CLI's sha256 is
    // checked at every run.)
    await writable(dir, false);
    // The install is in: the one it replaced goes now if it can, else it stays aside (its name the sweep's) for later.
    if (old) await removeLeftover(old);
  } catch (error) {
    // Why the install failed is the error, never why its staging stayed.
    await removeLeftover(staging);
    throw error instanceof HarnessNotInstalled ? error : fail((error as Error).message);
  }
}

/** `path` and all under it made writable, then removed (retried a few times: a file can still be closing). One that can't
 *  be removed now (an orphaned npm of a crashed server still writing into it, a folder that can't be read) stays: removing
 *  what an install leaves is housekeeping, and never fails an install or hides why one failed. */
export async function removeLeftover(path: string): Promise<void> {
  await writable(path, true).then(() => rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })).catch(() => undefined);
}

/** The prefix of every directory an install into `dir` works in beside it (its staging, and the install it replaces). */
export const leftoverPrefix = (dir: string): string => `.${basename(dir)}-`;

/** What installs into `dir` left beside it (a staging directory of an install cut short, an install replaced), each
 *  removed if it can be now (removeLeftover). Only under the install's hold (takeHold): an install that runs works in a
 *  directory of that very prefix. Refuse a linked parent. */
export async function sweepLeftovers(dir: string): Promise<void> {
  // Temporary image links belong to cleanInstallLinks. A real directory with that name stays untouched.
  if (!checkInstallParent(dirname(dir))) return;
  const prefix = leftoverPrefix(dir);
  for (const name of await readdir(dirname(dir)).catch(() => [] as string[])) {
    if (name.startsWith(prefix) && !name.startsWith(`${prefix}link-`)) await removeLeftover(join(dirname(dir), name));
  }
}


/** Every file and directory under `dir` (no link followed) made writable by its owner, or read-only for everyone and
 *  readable by everyone: a folder entered and listed, a file read, one its owner may run run by all. */
export async function writable(dir: string, on: boolean): Promise<void> {
  const walk = async (path: string): Promise<void> => {
    const st = await lstat(path).catch(() => undefined);
    if (!st || st.isSymbolicLink()) return;
    if (on) await chmod(path, st.mode | 0o200);
    if (st.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
    if (!on) await chmod(path, (st.mode & ~0o222) | 0o444 | (st.isDirectory() || st.mode & 0o100 ? 0o111 : 0));
  };
  await walk(dir);
}

/** An installed folder at `dir` (links left alone) made readable by every user, never writable: what an install
 *  from before installs were shared left its owner's alone (its top folder 0500, as its staging was made). Once its top
 *  folder is readable by all, it is taken as shared and not walked again. None there: nothing to do. */
export async function shareInstall(dir: string): Promise<void> {
  checkInstallParent(dirname(dir));
  const st = await lstat(dir).catch(() => undefined);
  if (!st?.isDirectory() || (st.mode & 0o555) === 0o555) return;
  await writable(dir, false);
}

/** A missing parent is fine. A link here would make even an unlink act in another tree. */
export function checkInstallParent(parent: string): Stats | undefined {
  const st = lstatSync(parent, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error("the harnesses folder must be a directory, not a link");
  return st;
}

/** An older server may have left either link, even dangling. Look again under the same hold after unlinking:
 *  the best-effort npm sweep neither checks the final name nor tells us whether it succeeded. */
function* installLinks(dir: string): Generator<string> {
  const parent = dirname(dir);
  if (!checkInstallParent(parent)) return;
  const prefix = `${leftoverPrefix(dir)}link-`;
  // Only the UUID names the former installer created. A similar prefix alone does not identify a link.
  const names = readdirSync(parent).filter((name) => name.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name.slice(prefix.length)));
  for (const name of [basename(dir), ...names]) {
    const path = join(parent, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) yield path;
  }
}

/** Startup migration, independent of the image and its validation. Retry contention and filesystem failures
 *  until confirmed or stopped. Report only a reason code, never an OS message containing a path. */
export async function cleanInstallLinks(dir: string, signal: AbortSignal, report: (pending?: string) => void): Promise<void> {
  let token: string | undefined;
  const release = async () => {
    if (!token) return;
    await releaseHold(dir, token);
    token = undefined;
  };
  for (let ms = 250; !signal.aborted; ms = Math.min(ms * 2, 30_000)) {
    let pending: string | undefined;
    try {
      // A failed release leaves our own live hold in the way. Verify and release it before trying again.
      if (token) await release();
      if (signal.aborted) break;
      checkInstallParent(dirname(dir));
      token = await takeHold(dir);
      if (!token) pending = "busy";
      else {
        try {
          if (signal.aborted) return;
          for (const link of installLinks(dir)) unlinkSync(link);
          if (!installLinks(dir).next().done) pending = "links_remain";
        } finally {
          await release();
        }
      }
    } catch (error) {
      pending = (error as NodeJS.ErrnoException).code ?? "unsafe_parent";
    }
    if (signal.aborted) break;
    report(pending);
    if (!pending) return;
    await delay(ms, undefined, { signal, ref: false }).catch(() => undefined);
  }
  // Shutdown cancels backoff. Give an outstanding release one last attempt without extending the retry loop.
  if (token) await release().catch(() => undefined);
}

/** How long npm has to exit after a SIGTERM before it gets SIGKILL. Once npm writes (its reify), a SIGTERM only marks
 *  it: npm finishes the step under way, which waits on every tarball, before it rolls back and exits, so a slow tarball
 *  would hold a server's close. npm writes only into the staging directory, which the install removes. */
export const NPM_STOP_GRACE_MS = 5_000;
/** How long the exit of an npm sent SIGKILL is waited for, at most (it is at once): the stop never hangs on it. */
export const NPM_KILLED_WAIT_MS = 5_000;

/** Runs npm with `args`, with no key of this server's in its environment and no shell; rejects with npm's last words.
 *  `signal`, aborted (or the timeout): npm is sent SIGTERM, then SIGKILL after NPM_STOP_GRACE_MS, and this rejects once
 *  it is gone, or NPM_KILLED_WAIT_MS after the SIGKILL at the latest. `onKilled` hears of the SIGKILL. */
function runNpm(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal, onKilled?: () => void): Promise<void> {
  const npm = npmCommand(env);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("the server stopped before npm started"));
    let said = "";
    const child = spawn(npm.command, [...npm.args, ...args], { env: npmEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    const hear = (chunk: Buffer) => void (said = (said + chunk.toString("utf8")).slice(-4_000));
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    let stopped: string | undefined;
    let kill: NodeJS.Timeout | undefined;
    let killed: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      if (stopped) return;
      stopped = why;
      child.kill("SIGTERM");
      kill = setTimeout(() => {
        child.kill("SIGKILL");
        onKilled?.();
        killed = setTimeout(() => (done(), reject(new Error(`${stopped} (killed)`))), NPM_KILLED_WAIT_MS);
      }, NPM_STOP_GRACE_MS);
    };
    const timer = setTimeout(() => stop(`npm took more than ${Math.round(timeoutMs / 60_000)} minutes and was stopped`), timeoutMs);
    timer.unref();
    const onAbort = () => stop("the server stopped, and npm with it");
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => (clearTimeout(timer), clearTimeout(kill), clearTimeout(killed), signal?.removeEventListener("abort", onAbort));
    child.once("error", (error) => (done(), reject(new Error(`npm did not start (${error.message})`))));
    child.once("close", (code, by) => {
      done();
      const last = said.trim().split("\n").filter((line) => line.trim()).slice(-3).join(" ").replace(/\s+/g, " ").slice(0, 600);
      if (stopped) return reject(new Error(stopped));
      if (by) return reject(new Error(`npm was stopped (${by})`));
      if (code !== 0) return reject(new Error(last ? `npm exited ${code}: ${last}` : `npm exited ${code}`));
      resolve();
    });
  });
}

/** The file an install of a harness into `dir` (`<data>/harnesses/<harness>`) keeps in the data directory while it runs,
 *  for every process on this data (a runner beside the server, one of its own, or one in another container on the same
 *  volume): the installing host and process, and since when. A failed install leaves why in it until the next install;
 *  one that lands removes it. In the data directory, beside `<data>/harnesses`: that directory holds the installs alone. */
export const installMarkOf = (dir: string): string => join(dirname(dirname(dir)), `.harness-install-${basename(dir)}.json`);
type InstallMark = { readonly host: string; readonly pid: number; readonly startedAt: number } | { readonly failed: string; readonly at: number };

/** The mark written whole, beside it then renamed over it: a claim reading it while it changes reads the last mark or the
 *  new one, never part of one (which would read as no install). */
async function writeMark(dir: string, mark: InstallMark): Promise<void> {
  const at = installMarkOf(dir);
  await mkdir(dirname(at), { recursive: true });
  const next = `${at}.${process.pid}.next`;
  await writeFile(next, JSON.stringify(mark));
  await rename(next, at);
}

async function readMark(dir: string): Promise<InstallMark | undefined> {
  try {
    const mark = JSON.parse(await readFile(installMarkOf(dir), "utf8")) as Partial<{ host: string; pid: number; startedAt: number; failed: string; at: number }>;
    if (typeof mark.failed === "string") return { failed: mark.failed, at: Number(mark.at) };
    return typeof mark.host === "string" && typeof mark.pid === "number" && typeof mark.startedAt === "number" ? { host: mark.host, pid: mark.pid, startedAt: mark.startedAt } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether process `pid` is alive (signal 0: one of another user's reads as alive too, by EPERM). */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Where a run's claim stands on a harness that installs on first use, in `dir`: "installed" once it is whole; while an
 *  install runs (its mark started within INSTALL_TIMEOUT_MS, by a live process when it names this host; another host's
 *  process can't be read from here, so its mark is trusted within that bound), it waits for that install, polling, never
 *  past that bound; `{ failed }` with the install's own words when the last install failed; "none" when nothing installs
 *  it (no mark, one past the bound, or one this host's installer that is gone left), so the caller says what is missing
 *  as before. `onWait`: told once, as it starts to wait. `signal` aborted (the run stopped, or its claim lost): it stops
 *  waiting and rejects; the install goes on. `baked`: installLacking's. */
export async function installSettled(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, { signal, onWait, pollMs = 250, timeoutMs = INSTALL_TIMEOUT_MS, isAlive = alive, host = hostname(), baked }: { signal?: AbortSignal; onWait?: () => void; pollMs?: number; timeoutMs?: number; isAlive?: (pid: number) => boolean; host?: string; baked?: () => Promise<BakedFound> } = {}): Promise<"installed" | "none" | { failed: string }> {
  let waiting = false;
  const lacking = () => (baked ? installLacking(entry, dir, pins, process.env, baked) : installLacking(entry, dir, pins));
  for (;;) {
    if ((await lacking()) === undefined) return "installed";
    const mark = await readMark(dir);
    // No mark: an install that landed since the look above (its tree whole, then its mark gone) is installed, not none.
    if (mark === undefined) return (await lacking()) === undefined ? "installed" : "none";
    if ("failed" in mark) return { failed: mark.failed };
    if (Date.now() - mark.startedAt > timeoutMs || (mark.host === host && !isAlive(mark.pid))) return "none";
    signal?.throwIfAborted();
    if (!waiting) {
      waiting = true;
      onWait?.();
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, pollMs);
      function done() {
        signal?.removeEventListener("abort", stop);
        resolve();
      }
      function stop() {
        clearTimeout(timer);
        reject(signal!.reason);
      }
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}

/** The file an installer holds while it installs into `dir`, beside the install's mark: made exclusively, so of every
 *  process on this data (the server, a runner beside it, one of its own) one installs at a time, and the others wait for
 *  that install. npm's staging directories beside `dir` are each install's own, and an install removes what an earlier one
 *  left there, so two at once would undo each other. */
export const installHoldOf = (dir: string): string => `${installMarkOf(dir)}.hold`;
/** The most a look at an installed harness (HarnessInstall's needed, ensure) waits for its sweep of what earlier installs
 *  left: the sweep goes on past it, and a run never waits on housekeeping longer. */
const SWEEP_WAIT_MS = 1_000;
/** How young a hold that cannot be read is still taken as held (none is ever written part way: one left unreadable is a
 *  copy cut short, or a file of another's that this bound lets go of in time). */
const HOLD_WRITING_MS = 10_000;
/** How long past the install's timeout another host's hold is still taken as held: its npm's own timer starts after the
 *  hold is taken, then npm is given its grace to stop and to exit once killed (runNpm). A minute covers what comes
 *  before npm starts. */
const HOLD_STOP_MS = 60_000 + NPM_STOP_GRACE_MS + NPM_KILLED_WAIT_MS;

type Hold = { readonly host: string; readonly pidns?: string; readonly pid: number; readonly identity?: string; readonly startedAt: number; readonly token: string };

/** Process `pid`'s identity beyond its pid, where this system shows one (Linux's /proc): the boot it runs in and its start
 *  time in clock ticks since that boot. A pid reused by another process (a restarted container's, which may well be
 *  given the same one) never reads as the one that wrote a hold. Undefined where it can't be read (no such process, or
 *  no /proc). */
/** This process's pid namespace, where this system shows one (Linux's /proc/self/ns/pid: `pid:[<inode>]`): two
 *  containers on one data directory may share a hostname but not their pids, so a pid is asked of this process table only
 *  for a hold written in this namespace. Undefined where it can't be read. */
export function pidNamespace(): string | undefined {
  try {
    const ns = readlinkSync("/proc/self/ns/pid");
    return /^pid:\[\d+\]$/.test(ns) ? ns : undefined;
  } catch {
    return undefined;
  }
}

export function processIdentity(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The fields after the command (in parentheses, which may hold spaces): the state is the 3rd field, the start the 22nd.
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return start && /^\d+$/.test(start) && boot ? `${boot}:${start}` : undefined;
  } catch {
    return undefined;
  }
}

/** Only the kernel UUID and numeric process-start format proves a boot. An absent,
 * malformed or adapter-specific identity cannot establish that an owner is gone. */
function identityBoot(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9]+$/i.exec(value);
  return match?.[0] === value ? match[1]!.toLowerCase() : undefined;
}

/** A caller protecting legacy ownerless locks needs a complete, well-formed owner
 * record before process liveness or boot identity can authorize recovery. */
function ownerProof(held: Partial<Hold> | undefined): boolean {
  return held !== undefined && typeof held.host === "string" && held.host.length > 0
    && typeof held.pid === "number" && Number.isSafeInteger(held.pid) && held.pid > 0 && held.pid <= 0x7fffffff
    && typeof held.startedAt === "number" && Number.isSafeInteger(held.startedAt) && held.startedAt >= 0
    && typeof held.token === "string" && held.token.length > 0
    && (held.pidns === undefined || (typeof held.pidns === "string" && /^pid:\[[0-9]+\]$/.exec(held.pidns)?.[0] === held.pidns))
    && (held.identity === undefined || identityBoot(held.identity) !== undefined);
}

/** A taker ages out unreadable holds. A releaser must distinguish a missing hold from a failed read. */
async function readHold(at: string, releasing = false): Promise<Partial<Hold> | undefined> {
  try {
    const held = JSON.parse(await readFile(at, "utf8")) as unknown;
    return held !== null && typeof held === "object" ? (held as Partial<Hold>) : undefined;
  } catch (error) {
    if (releasing && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Takes the hold on installs into `dir` for this process: its token when it holds it now, undefined while another
 *  installer does. One of this host's (and of this pid namespace, where it names one) is held while the process that wrote it lives, whatever its age (its npm may still
 *  be stopping): its pid alive and, where the system shows it, the same process (processIdentity), so a pid another
 *  process was given since never keeps it; where the identity can't be read, while its pid lives within INSTALL_TIMEOUT_MS
 *  and the time npm takes to stop (HOLD_STOP_MS). Another host's, whose process can't be asked, within that bound. The hold
 *  is written whole beside its place and linked into it, which fails when a hold is there, so no reader sees one part
 *  way. A hold its installer left (gone, or past that bound, or unreadable and older than HOLD_WRITING_MS) is taken over
 *  by one taker alone: the one that links it to a name of that very file's removes it, and only while it is still that
 *  file, so a hold another taker made meanwhile is never removed. */
export async function takeHold(dir: string, { isAlive = alive, identity = processIdentity, host = hostname(), pidns = pidNamespace(), timeoutMs = INSTALL_TIMEOUT_MS, holdPath = installHoldOf(dir), recoverUnknownOwner = true }: { isAlive?: (pid: number) => boolean; identity?: (pid: number) => string | undefined; host?: string; pidns?: string; timeoutMs?: number; holdPath?: string; recoverUnknownOwner?: boolean } = {}): Promise<string | undefined> {
  const at = holdPath;
  await mkdir(dirname(at), { recursive: true, mode: HELD_FOLDER_MODE });
  const token = randomUUID();
  const draft = `${at}.${token}`;
  const own = identity(process.pid);
  const ownBoot = identityBoot(own);
  await writeFile(draft, JSON.stringify({ host, ...(pidns ? { pidns } : {}), pid: process.pid, ...(own ? { identity: own } : {}), startedAt: Date.now(), token } satisfies Hold), { mode: 0o600 });
  /** Whether a hold's pid can be asked of this process table: written on this host, in this pid namespace where both
   *  name one. Another namespace's (another container's on the same data, with the same hostname) is judged as another
   *  host's. Strict owner proof also withholds a PID check when only one side knows its namespace. */
  const local = (held: Partial<Hold>): boolean => held.host === host && (recoverUnknownOwner
    ? typeof held.pidns !== "string" || pidns === undefined || held.pidns === pidns
    : held.pidns === pidns);
  /** An unbounded local-command hold cannot expire after a reboot. A known previous
   * kernel boot on this host proves its owner gone even if the PID namespace changed.
   * A container recreated within the same boot still needs proof that its old namespace
   * died; never inspect its PID from this namespace or steal a live sibling's hold.
   * Finite installer holds retain their existing foreign-namespace timeout policy. */
  const previousBoot = (held: Partial<Hold>): boolean => {
    const boot = identityBoot(held.identity);
    return timeoutMs === Infinity && held.host === host && ownBoot !== undefined && boot !== undefined && boot !== ownBoot;
  };
  /** Whether a hold of this host's is still its installer's: that process alive, by its identity where both are known. */
  const installing = (held: Partial<Hold> & { pid: number; startedAt: number }): boolean => {
    if (!isAlive(held.pid)) return false;
    const now = typeof held.identity === "string" ? identity(held.pid) : undefined;
    return now !== undefined ? now === held.identity : Date.now() - held.startedAt <= timeoutMs + HOLD_STOP_MS;
  };
  try {
    for (let tries = 0; tries < 3; tries++) {
      try {
        await link(draft, at);
        return token;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const judged = await lstat(at).catch(() => undefined);
      if (!judged) continue;
      const held = await readHold(at);
      if (!recoverUnknownOwner && !ownerProof(held)) return undefined;
      const live = typeof held?.pid === "number" && typeof held.startedAt === "number"
        ? !previousBoot(held) && (local(held) ? installing(held as Partial<Hold> & { pid: number; startedAt: number }) : Date.now() - held.startedAt <= timeoutMs + HOLD_STOP_MS)
        : Date.now() - judged.mtimeMs <= HOLD_WRITING_MS;
      if (live) return undefined;
      // Left by its installer: reaped by one taker alone. The hold is never moved; a taker links it to a name of that very
      // file's (its device and inode), which only one can make, and that one removes the hold, once the link shows it is
      // still the hold judged left: its device, inode and token. An inode alone is not enough: once another taker removes
      // the hold, a fresh hold can be given the same inode, and only its token tells it apart. The others wait. A reap a
      // taker cut short left long ago is cleared for the next look.
      const reap = `${at}.reap-${judged.dev}-${judged.ino}`;
      try {
        await link(at, reap);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        if (code !== "EEXIST") throw error;
        const since = (await lstat(reap).catch(() => undefined))?.ctimeMs;
        if (since !== undefined && Date.now() - since > HOLD_WRITING_MS) await rm(reap, { force: true });
        return undefined;
      }
      const reaped = await lstat(reap);
      const same = reaped.ino === judged.ino && reaped.dev === judged.dev && (await readHold(reap))?.token === held?.token;
      if (same) await rm(at, { force: true });
      await rm(reap, { force: true });
    }
    return undefined;
  } finally {
    await rm(draft, { force: true }).catch(() => undefined);
  }
}

/** Lets go of the hold on installs into `dir` that `token` took; a hold of another's (one that took over this one past
 *  its bound) stays. */
export async function releaseHold(dir: string, token: string, { holdPath = installHoldOf(dir) }: { holdPath?: string } = {}): Promise<void> {
  const at = holdPath;
  if ((await readHold(at, true))?.token === token) await rm(at, { force: true });
}

/** The server's one installer of a harness into `dir`: `ensure()` resolves once it is installed whole, installing it first
 *  when it is not, and every caller while an install runs waits for that one. While another process installs it (it holds
 *  installHoldOf), this one waits for that install instead of starting its own. A failed install is not kept: the next call
 *  tries again. `stop()` stops an install that runs (its npm) and waits, bounded, for it to end. `onInstalled` hears of an
 *  install this server made, and how long it took. */
export class HarnessInstall {
  private running?: Promise<void>;
  private sweeping?: Promise<void>;
  private done = false;
  private readonly stopping = new AbortController();

  /** Whether this server knows the harness is installed whole (read once, then kept). */
  get installed(): boolean {
    return this.done;
  }
  constructor(readonly entry: HarnessInstallEntry, readonly dir: string, private readonly pins: () => Promise<HarnessPins>, private readonly install: (entry: HarnessInstallEntry, dir: string, pins: HarnessPins, signal: AbortSignal) => Promise<void> = (entry, dir, pins, signal) => npmInstall(entry, dir, pins, { signal }), private readonly onInstalled?: (ms: number) => void) {}

  /** What a run waiting for it shows (a `phase` row). */
  get installingWords(): string {
    return installingWords(this.entry.label);
  }

  /** Whether a run must wait for an install: false once the harness is installed whole (read once, then kept). Found
   *  installed, it sweeps what earlier installs left beside it (swept). */
  async needed(): Promise<boolean> {
    if (this.done) return false;
    if (this.running) return true;
    this.done = (await installLacking(this.entry, this.dir, await this.pins())) === undefined;
    if (this.done) await this.swept();
    return !this.done;
  }

  ensure(): Promise<void> {
    if (this.done) return Promise.resolve();
    if (this.stopping.signal.aborted) return Promise.reject(new Error("the server is stopping"));
    this.running ??= this.settle().then((found) => (found ? this.swept() : undefined)).finally(() => (this.running = undefined));
    return this.running;
  }

  /** ensure()'s work: the harness found installed (true), or installed by this server (false), or a rejection with why not. */
  private async settle(): Promise<boolean> {
    // One installer at a time on this data: while another process holds the install, wait for it to settle, then look
    // again (installed: done; failed while this waited on it: so is this; let go with nothing in: take the hold). A
    // failure read at once, with no wait, is the last install's: its holder may be retrying it and not yet have written
    // its own mark, so this looks again rather than failing in that old install's words.
    let token: string | undefined;
    while (!(token = await takeHold(this.dir))) {
      if (this.stopping.signal.aborted) throw new Error("the server is stopping");
      let waited = false;
      const settled = await installSettled(this.entry, this.dir, await this.pins(), { signal: this.stopping.signal, onWait: () => (waited = true) });
      if (settled === "installed") return (this.done = true);
      if (typeof settled === "object" && waited) throw new Error(settled.failed);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    try {
      // The mark a run's claim reads, in this process or a runner's own (installSettled): installing now, then gone once
      // it is in, or why it failed. Written first, before anything is read, so a claim made as this install starts (a run
      // started just after the save that started it) finds it; gone at once when the harness is installed already.
      await writeMark(this.dir, { host: hostname(), pid: process.pid, startedAt: Date.now() });
      const pins = await this.pins().catch(async (error: unknown) => {
        await rm(installMarkOf(this.dir), { force: true }).catch(() => undefined);
        throw error;
      });
      if ((await installLacking(this.entry, this.dir, pins)) === undefined) {
        await rm(installMarkOf(this.dir), { force: true });
        return (this.done = true);
      }
      const started = performance.now();
      try {
        await this.install(this.entry, this.dir, pins, this.stopping.signal);
      } catch (error) {
        // Why it failed, for the runs that waited on it; a server that stops leaves no mark (its npm was stopped, not refused).
        if (this.stopping.signal.aborted) await rm(installMarkOf(this.dir), { force: true }).catch(() => undefined);
        else await writeMark(this.dir, { failed: (error as Error).message, at: Date.now() }).catch(() => undefined);
        throw error;
      }
      await rm(installMarkOf(this.dir), { force: true });
      this.done = true;
      this.onInstalled?.(Math.round(performance.now() - started));
      return false;
    } finally {
      await releaseHold(this.dir, token).catch(() => undefined);
    }
  }

  /** What earlier installs left beside the harness, swept once it is found installed here (needed, ensure), once per
   *  installer: an install's own sweep comes before its npm, so a leftover it could not remove then (a crashed server's
   *  orphaned npm still writing into it) would otherwise stay on the disk for good, since no install runs again until the
   *  pin changes. That npm is never killed here (its pid may be another process's by now); it finishes, and this look,
   *  at this server's start or the next one's, removes what it left. Under the install's hold alone: while another process
   *  holds it, its npm may work in a directory of that very prefix, and this sweep is skipped (that installer's own sweep,
   *  or a later look, covers it). Best effort: it never fails anything, a caller waits for it at most SWEEP_WAIT_MS, and
   *  stop() waits for it whole. */
  private swept(): Promise<void> {
    this.sweeping ??= this.stopping.signal.aborted ? Promise.resolve() : (async () => {
      const token = await takeHold(this.dir);
      if (!token) return;
      try {
        await sweepLeftovers(this.dir);
      } finally {
        await releaseHold(this.dir, token);
      }
    })().catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => (timer = setTimeout(resolve, SWEEP_WAIT_MS)).unref());
    return Promise.race([this.sweeping, bound]).finally(() => clearTimeout(timer));
  }

  /** Stops an install that runs (its npm gets SIGTERM, then SIGKILL) and waits for it to end, and for a sweep under way;
   *  none starts after. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.running?.catch(() => undefined);
    await this.sweeping;
  }
}

/** A runner's installs, by the directory each goes into: one HarnessInstall per directory in this process, which every
 *  claim that needs it waits on, and how many wait now. */
const claimInstalls = new Map<string, { install: HarnessInstall; waiting: number }>();

/** Where a run's claim stands on the install into `dir`, as installSettled says, except that an install this process's
 *  claims run (installForClaim) is never waited on from outside: it reads "none", so the claim joins it by installForClaim
 *  and counts among those that wait for it. Waited on from outside, it would stop once the claim that started it let go,
 *  though this one still needed it, and start again. An install the server runs is waited on as before. */
export function claimSettled(entry: HarnessInstallEntry, dir: string, pins: HarnessPins, options: Parameters<typeof installSettled>[3] = {}): ReturnType<typeof installSettled> {
  const isAlive = options.isAlive ?? alive;
  return installSettled(entry, dir, pins, { ...options, isAlive: (pid) => !(pid === process.pid && claimInstalls.has(dir)) && isAlive(pid) });
}

/** Installs `entry` into `dir` for a run's claim when nothing installs it (no install runs, or the last one failed before
 *  this claim): the claim installs it itself, by `lock` (default the one AgentRun ships), or waits for the install this
 *  process or another runs for it already; it resolves once it is in and rejects with the install's own words when it
 *  fails. `signal` aborted (the run stopped, its claim lost, the runner closing): this claim stops waiting at once, and the
 *  install's npm is stopped once no claim waits for it. `install`: what runs the install in place of npm (a test's). */
export async function installForClaim(entry: HarnessInstallEntry, dir: string, pins: () => Promise<HarnessPins>, { lock, signal, install }: { lock?: string; signal?: AbortSignal; install?: (entry: HarnessInstallEntry, dir: string, pins: HarnessPins, signal: AbortSignal) => Promise<void> } = {}): Promise<void> {
  let held = claimInstalls.get(dir);
  if (!held) {
    held = { install: new HarnessInstall(entry, dir, pins, install ?? ((entry, dir, pins, stop) => npmInstall(entry, dir, pins, { signal: stop, ...(lock ? { lock } : {}) }))), waiting: 0 };
    claimInstalls.set(dir, held);
  }
  const mine = held;
  mine.waiting += 1;
  try {
    const installing = mine.install.ensure();
    installing.catch(() => undefined);
    if (!signal) return await installing;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      installing.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  } finally {
    mine.waiting -= 1;
    if (mine.waiting === 0 && claimInstalls.get(dir) === mine) {
      claimInstalls.delete(dir);
      // Nothing waits for it any more: its npm stops (nothing to stop once it is in or has failed). The claim goes on at
      // once; the stop is kept until it ends, for the runner's close to wait on (claimInstallsStopped).
      const stopping = mine.install.stop();
      claimStops.add(stopping);
      void stopping.finally(() => claimStops.delete(stopping));
    }
  }
}

/** The stops of the claims' installs under way (installForClaim). */
const claimStops = new Set<Promise<void>>();

/** What installs a harness into `dir` (npmInstall, by default): a server's first use (HarnessInstall) and a run's claim
 *  (installForClaim) each take one. */
export type HarnessInstaller = (entry: HarnessInstallEntry, dir: string, pins: HarnessPins, signal: AbortSignal) => Promise<void>;

/** An installer that installs each harness's pin once under `root`, for every data directory it installs into: whole, by
 *  `install` (npmInstall: staged, renamed into place, read-only), into `<root>/harnesses/<harness>@<version>-<platform>`,
 *  one installer at a time across processes (the hold on that directory, installForClaim); then `dir` is made a link to
 *  it. The checks take the link as they are (a package counts by where its link points, inTree; each CLI's sha256 is
 *  checked at every run), so the data directory holds the link alone, and removing it never touches the shared install.
 *  For the template eval's scratch servers (template-eval.ts): each would install half a gigabyte of Claude Code again.
 *  A root that is not this user's alone (a link, another's, or one others may write to: a shared TMPDIR's planted tree
 *  would be loaded and run) is never read: the install goes into `dir` itself, as a server's does. */
export function sharedInstaller(root: string, install?: HarnessInstaller): HarnessInstaller {
  const base = resolve(root);
  return async (entry, dir, pins, signal) => {
    if (!(await ownAlone(base))) return (install ?? ((entry, dir, pins, signal) => npmInstall(entry, dir, pins, { signal })))(entry, dir, pins, signal);
    const shared = installDirOf(base, `${entry.id}@${pins.version}-${pins.platform}`);
    // Always through the server's own installer on that directory, installed or not: its hold makes two evals at once
    // share one install, and found installed, it sweeps what an install cut short left beside it.
    await installForClaim(entry, shared, async () => pins, { signal, ...(install ? { install } : {}) });
    // The link made beside `dir`, then renamed over it, so a look at `dir` finds the install or nothing.
    checkInstallParent(dirname(dir));
    await mkdir(dirname(dir), { recursive: true, mode: HELD_FOLDER_MODE });
    const next = `${dir}.link-${randomUUID()}`;
    await symlink(shared, next, "dir");
    await rename(next, dir).catch(async (error: unknown) => {
      await rm(next, { force: true });
      throw error;
    });
  };
}

/** Whether `root` is a directory of this user's that no one else may write to, made so when it is not there. */
async function ownAlone(root: string): Promise<boolean> {
  await mkdir(root, { recursive: true, mode: 0o700 }).catch(() => undefined);
  const st = await lstat(root).catch(() => undefined);
  const uid = process.getuid?.();
  return Boolean(st?.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0);
}

/** Resolves once every install a claim let go of has stopped (its npm ended, SIGTERM then SIGKILL past its grace, its
 *  staging directory and hold gone): a runner's close waits for it before the process can end, so no npm outlives it. */
export async function claimInstallsStopped(): Promise<void> {
  await Promise.all([...claimStops]);
}
