#!/usr/bin/env node
// Compares what two servers offer, as GET /v2/capabilities says it, and fails on any difference the allowlist does not
// name. A provider or tool that one environment has and the other lacks (a key set on one and not the other) shows up
// here as one line, before a run finds it missing.
//
// At deploy time, against two running servers (the route takes no token, and no secret value is needed):
//
//   node packages/serve/scripts/capabilities-diff.mjs --a https://<staging>/ --b https://<prod>/ \
//     --allow packages/serve/scripts/capabilities-diff.allow.json
//
// From two lists of environment variable names, each side a server this script starts on loopback:
//
//   node packages/serve/scripts/capabilities-diff.mjs --a-env a-names.txt --b-env b-names.txt
//
// A names file holds one variable name a line (# starts a comment). Each name is set to a placeholder,
// `not-a-secret-<NAME>`, and nothing else of this shell's environment reaches the server, so no real key does. A line
// with a value (NAME=...) is refused. Such a server runs the faux model (--faux): a server with real model and tool
// keys checks each key against its provider at its start, and faux skips those checks, so nothing leaves the machine.
// Every connection a started server opens beyond loopback is refused and reported. Only a key's presence counts here:
// a variable whose value shapes the server (a URL, a number) is for the URL mode.
//
// Either side takes either form (--a with --b-env works). --allow (default: capabilities-diff.allow.json beside this
// script) is a JSON array of { "key": "<projected key or glob>", "why": "<reason>" }; `*` in a key matches any run of
// characters, dots included. An entry with no why is refused.
//
// Exit 0: no difference past the allowlist, and one summary line. Exit 1: each difference on a line of its own,
// `key: a=<value> b=<value>`, and each allowlist entry that matched no difference, as stale. Exit 2: a usage error, an
// allowlist or names file refused, or a side that could not be read.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
export const DEFAULT_ALLOW = fileURLToPath(new URL("./capabilities-diff.allow.json", import.meta.url));
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const READY = /^agentrun-serve on (http:\/\/127\.0\.0\.1:\d+)\/v2 /m;
const START_MS = 120_000;

/** The placeholder a started server reads for `name`: plainly not a key. */
export const placeholder = (name) => `not-a-secret-${name}`;

/** A resolved provider without its words: "unavailable: no browser key: set ..." is "unavailable". The words after the
 *  first colon say why, and change with no change in what runs. */
const resolvedAs = (to) => (typeof to === "string" ? to.split(":")[0].trim() : to);

/** The capabilities document `caps` as a flat map of what a run can use here, keyed by stable dotted names.
 *
 *  In, each because a missing key or a changed setting flips it:
 *  - decisions.<id>.available: each decision provider (workflows.decisions.providers). Jev on TypeSafe's key, Parallel's,
 *    OpenRouter's. decisions.<id>.route, where the provider says which route it takes (Parallel's own API or OpenRouter).
 *  - harnesses.<id>.available: whether a run of that harness can start here.
 *  - tools.<name>.available: every tool a revision may name.
 *  - web.<tool>.<harness>: what each tool that resolves to a provider (web_fetch, web_search, browser) resolves to on each
 *    harness, without the words of why (resolvedAs).
 *  - features.browser: the browser vendor a run's browser drives, or none.
 *
 *  Out:
 *  - server.version, contract, store_schema: the build, which a deploy compares elsewhere.
 *  - limits, harnesses[].max_concurrent_runs, run_memory_mib: numbers made from the host's memory and settings.
 *  - reasons, notes, summaries, blurbs: prose, which changes with no change in what runs.
 *  - models, learning_model: the model a revision gets, which differs between hosts by design.
 *  - workflows.adapters: runJudge is there exactly when a decision provider is, so it repeats decisions.
 *  - tools[].key, permissions, switches, secrets, places, home, the rest of features: fixed by the build or by settings
 *    an owner saves, not by the environment's keys. */
export function project(caps) {
  if (!caps || typeof caps !== "object" || !Array.isArray(caps.tools) || !Array.isArray(caps.harnesses)) throw new Error("not a capabilities document: it has no tools[] and harnesses[]");
  const out = {};
  for (const provider of caps.workflows?.decisions?.providers ?? []) {
    out[`decisions.${provider.id}.available`] = provider.available === true;
    if (provider.route !== undefined) out[`decisions.${provider.id}.route`] = provider.route;
  }
  for (const harness of caps.harnesses) out[`harnesses.${harness.id}.available`] = harness.available === true;
  for (const tool of caps.tools) {
    out[`tools.${tool.name}.available`] = tool.available === true;
    for (const [harness, to] of Object.entries(tool.resolves ?? {})) out[`web.${tool.name}.${harness}`] = resolvedAs(to);
  }
  out["features.browser"] = caps.features?.browser ?? null;
  return out;
}

/** Every key whose value differs between the two maps, sorted; a key one side lacks reads `absent` there. */
export function differences(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((key) => a[key] !== b[key]).map((key) => ({ key, a: a[key], b: b[key] }));
}

const globOf = (key) => new RegExp(`^${key.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

/** The allowlist file's text, checked: an array of { key, why }, each with a key and a reason. Throws naming the entry. */
export function parseAllow(text, file = "the allowlist") {
  let entries;
  try {
    entries = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
  if (!Array.isArray(entries)) throw new Error(`${file} is a JSON array of { "key", "why" } entries`);
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== "object" || typeof entry.key !== "string" || !entry.key.trim()) throw new Error(`${file} entry ${index} has no key`);
    if (typeof entry.why !== "string" || !entry.why.trim()) throw new Error(`${file} entry ${index} (${entry.key}) has no why: say why this difference is intended`);
    return { key: entry.key, why: entry.why, matches: globOf(entry.key) };
  });
}

/** The differences between projections `a` and `b` past `allow`: those no entry names (`left`), those one does
 *  (`allowed`), and the entries that named none (`stale`). */
export function compare(a, b, allow) {
  const used = new Set();
  const left = [];
  const allowed = [];
  for (const difference of differences(a, b)) {
    const by = allow.filter((entry) => entry.matches.test(difference.key));
    for (const entry of by) used.add(entry);
    (by.length ? allowed : left).push(difference);
  }
  return { left, allowed, stale: allow.filter((entry) => !used.has(entry)), keys: new Set([...Object.keys(a), ...Object.keys(b)]).size };
}

const shown = (value) => (value === undefined ? "absent" : typeof value === "string" ? value : JSON.stringify(value));
/** One difference as its line. */
export const lineOf = ({ key, a, b }) => `${key}: a=${shown(a)} b=${shown(b)}`;

/** The names in a names file's text, checked: one a line, # comments and blank lines skipped, no values. */
export function parseNames(text, file = "the names file") {
  const names = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (line.includes("=")) throw new Error(`${file} line ${index + 1} holds a value: a names file holds names only`);
    if (!NAME.test(line)) throw new Error(`${file} line ${index + 1} is not a variable name`);
    names.push(line);
  }
  return [...new Set(names)];
}

// Loaded with --import into a started server: a TCP connection to anything but loopback is refused at the socket, and
// said on stderr, so the server's own fetches stay on this machine.
const GUARD = `import net from "node:net";
const connect = net.Socket.prototype.connect;
const loopback = (host) => host === undefined || host === "localhost" || /^127\\./.test(host) || host === "::1" || host === "::ffff:127.0.0.1";
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === "object" ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  if (options.path === undefined && !loopback(options.host)) {
    process.stderr.write("capabilities-diff: refused a connection to " + options.host + ":" + options.port + "\\n");
    process.nextTick(() => this.destroy(new Error("capabilities-diff: no connection beyond loopback")));
    return this;
  }
  return connect.apply(this, args);
};
`;
const FAUX = `export default (context, faux) => faux.message("ok.");\n`;

/** A server started from `names`, on loopback, in a scratch directory of its own, on the faux model, with each name set
 *  to its placeholder and nothing else of this process's environment but PATH and TMPDIR. Resolves once it listens, with
 *  its base URL, what it refused (`refused()`), and `stop()`, which ends it and removes its directory. */
export async function startServer(names) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "capabilities-diff-"));
  await writeFile(join(dir, "guard.mjs"), GUARD);
  await writeFile(join(dir, "faux.mjs"), FAUX);
  const env = {
    PATH: process.env.PATH ?? "",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    AGENTRUN_TELEMETRY: "0",
    // Ollama on this machine, if any, stays out: its models would differ between two hosts.
    AGENTRUN_SERVE_FAUX_NO_OLLAMA: "1",
    ...Object.fromEntries(names.map((name) => [name, placeholder(name)])),
  };
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(dir, "guard.mjs")).href, CLI, "--data", join(dir, "agents"), "--listen", "127.0.0.1", "--port", "0", "--no-runner", "--faux", join(dir, "faux.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("close", resolve));
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  let stopping;
  const stop = () => (stopping ??= (async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    await rm(dir, { recursive: true, force: true });
  })());
  const started = Date.now();
  while (!READY.test(out)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() - started > START_MS) {
      await stop();
      throw new Error(`the server for [${names.join(", ")}] did not start: ${(out + err).slice(-2_000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const refused = () => [...new Set(err.split("\n").filter((line) => line.startsWith("capabilities-diff: refused")))];
  return { base: READY.exec(out)[1], refused, stop };
}

/** GET <base>/v2/capabilities; `base` may end in /v2 or a slash. */
export async function capabilitiesAt(base) {
  const root = base.replace(/\/+$/, "").replace(/\/v2$/, "");
  const res = await fetch(`${root}/v2/capabilities`, { signal: AbortSignal.timeout(30_000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${root}/v2/capabilities answered ${res.status}`);
  return res.json();
}

/** One side's capabilities: from its URL, or from a server started on its names file. */
async function side(label, url, namesFile, started) {
  if (url) return capabilitiesAt(url);
  const server = await startServer(parseNames(await readFile(namesFile, "utf8"), namesFile));
  started.push({ label, server });
  return capabilitiesAt(server.base);
}

/** The CLI: prints, and resolves with the exit code. */
export async function main(argv, { out = (line) => process.stdout.write(`${line}\n`), err = (line) => process.stderr.write(`${line}\n`) } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { a: { type: "string" }, b: { type: "string" }, "a-env": { type: "string" }, "b-env": { type: "string" }, allow: { type: "string" } }, strict: true }));
  } catch (error) {
    err(`capabilities-diff: ${error.message}`);
    return 2;
  }
  for (const s of ["a", "b"]) {
    if (!values[s] === !values[`${s}-env`]) {
      err(`capabilities-diff: give side ${s} as --${s} <base-url> or --${s}-env <names-file>, one of the two`);
      return 2;
    }
  }
  const allowFile = values.allow ?? DEFAULT_ALLOW;
  const started = [];
  try {
    const allow = parseAllow(await readFile(allowFile, "utf8"), allowFile);
    // Both settled before either is read, so a side that fails never leaves the other's server running past the stop.
    const sides = await Promise.allSettled([side("a", values.a, values["a-env"], started), side("b", values.b, values["b-env"], started)]);
    const failed = sides.find((one) => one.status === "rejected");
    if (failed) throw failed.reason;
    const [a, b] = sides.map((one) => one.value);
    for (const { label, server } of started) for (const line of server.refused()) err(`${label}: ${line}`);
    const { left, allowed, stale, keys } = compare(project(a), project(b), allow);
    for (const difference of allowed) err(`allowed ${lineOf(difference)}`);
    for (const difference of left) out(lineOf(difference));
    for (const entry of stale) out(`stale allow entry: ${entry.key}: it matches no difference (${entry.why})`);
    if (left.length || stale.length) return 1;
    out(`capabilities-diff: no difference in ${keys} keys${allowed.length ? ` (${allowed.length} allowed)` : ""}`);
    return 0;
  } catch (error) {
    err(`capabilities-diff: ${error.message}`);
    return 2;
  } finally {
    await Promise.all(started.map(({ server }) => server.stop()));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
