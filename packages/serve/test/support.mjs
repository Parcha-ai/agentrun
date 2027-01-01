// A server on a fresh data directory with the faux model, and a client for its /v2 routes. No key, no network.
import assert from "node:assert/strict";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import dnsPromises from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { claudeAgentExecutable } from "@parcha/agentrun-harness-claude";
import { codexTarget } from "../../run-adapters-codex/dist/binary.js";
import { processAlive } from "@parcha/agentrun-kernel/host";
import { startServe as startServeBuilt } from "../dist/index.js";
import { dockerPathsForRuns } from "../dist/box-paths.js";
import { hostAddressesOnce } from "../dist/docker-host-addresses.js";
import { fauxEnvOf } from "../dist/server.js";
import { FAUX_VENDOR_API_ENV } from "../dist/tools.js";
import { resolve } from "node:path";
import { openSqliteStore, openStore } from "../dist/store/index.js";
import { END_RETRY_BACKOFF_MS, END_RETRY_CAP_MS, INTERRUPT_BACKOFF_MS, RESUME_BACKOFF_MS, RUNNER_POLL_MS, startRunner } from "../dist/runner/runner.js";
import { runCensus } from "../dist/run-census.js";
import { maxRunsOf } from "../dist/host.js";
import { claimInstallsStopped } from "../dist/harness-install.js";
import { runnerMemory } from "../dist/runner/memory-claim.js";
import { dispatchRunner } from "../dist/runner/harness-loops.js";
import { childLoops, isolationLoops } from "../dist/runner/run-child-host.js";
import { runnerComputers } from "../dist/runner/main.js";
import { routeOf } from "../dist/runner/model-route.js";
import { keyRefusalsWriter } from "../dist/key-refusals.js";
import { withoutFaux } from "../dist/model.js";
import { runLine } from "../dist/print.js";
import { bootSealKey } from "../dist/seal-key.js";
import { wholeLines } from "./whole-lines.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { holdStore } from "./fixtures/sqlite-guard.mjs";

// Every test process has a config home of its own, never this machine's ~/.config: a test writes nothing outside its own
// directories (a server keeps its seal key in its data directory, seal-key.ts).
{
  const config = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-config-"));
  process.env.XDG_CONFIG_HOME = config;
  process.on("exit", () => rmSync(config, { recursive: true, force: true }));
}

// HOME is an empty home of the test process's own, as the config home above, never the runner's: a server reads session
// files under it (GET /v2/wrapped and setup's import, through homedir(), unless a test passes its own `sessionsHome`), and
// so does a CLI a test starts with the test's environment ({ ...process.env }). A long history there would make a sweep of
// every GET route read it all.
const EMPTY_HOME = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-home-"));
process.on("exit", () => rmSync(EMPTY_HOME, { recursive: true, force: true }));
process.env.HOME = EMPTY_HOME;

// No test asks an Ollama this machine may run (ollama-provider.ts lists its models, and with no key one is the default),
// whatever env it passes: the process's own switch (OLLAMA_OFF_ENV) turns every Ollama off. A test of Ollama clears it
// and names its own fake (fixtures/fake-ollama.mjs).
process.env.AGENTRUN_SERVE_FAUX_NO_OLLAMA = "1";

/** The secret writes (secret-writes.ts registers them on the server) the client sends from the owner's session, as the
 *  console does: the token can't make one. A plane's tests add theirs with secretWritePath, and need no client of their
 *  own. A path here is matched under /v2, its query left off. */
/** What a self-hosted server on loopback, with one token and no public URL, tells the runner beside it of whom it serves
 *  (server.ts serverFacts): it serves its owner alone. A test of a local native run that builds its runner by hand gives
 *  it these; a runner told nothing of its server refuses the run (serves-others-refusal.ts). */
export const SELF_HOST_FACTS = () => ({ apiOnly: false, host: "127.0.0.1", tokens: 1 });

export const SECRET_WRITE_PATHS = [
  { methods: ["PUT", "DELETE"], path: /^\/settings\/tool-keys\/[^/]+$/ },
  { methods: ["POST"], path: /^\/triggers$/ },
  { methods: ["POST", "PUT"], path: /^\/triggers\/[^/]+\/secret$/ },
  { methods: ["PUT"], path: /^\/settings\/webhook$/ },
  // MCP (mcp-secret-writes.ts): a saved server's PUT (a token or headers it carries, or one that drops its credential)
  // and DELETE, a sign-in's start, and the private-network OAuth hosts.
  { methods: ["PUT", "DELETE"], path: /^\/settings\/mcp-servers\/[^/]+$/ },
  { methods: ["POST"], path: /^\/settings\/mcp-servers\/[^/]+\/oauth\/start$/ },
  { methods: ["PUT"], path: /^\/settings\/mcp-servers\/oauth\/private-hosts$/ },
  // The owner's grants of 1Password keys to agents' panes (onepassword/grants.ts).
  { methods: ["PUT"], path: /^\/settings\/secret-grants$/ },
  // Connecting and disconnecting a GitHub App (github-connection.ts), and forgetting a saved sign-in (sign-ins-secrets.ts).
  { methods: ["POST"], path: /^\/integrations\/github\/connect$/ },
  { methods: ["DELETE"], path: /^\/integrations\/github$/ },
  { methods: ["DELETE"], path: /^\/agents\/[^/]+\/sign-ins\/[^/]+$/ },
  // The server's ChatGPT sign-in (chatgpt-plan.ts): its state, its start and finish, and its sign-out.
  { methods: ["GET", "DELETE"], path: /^\/settings\/chatgpt$/ },
  { methods: ["POST"], path: /^\/settings\/chatgpt\/sign-in(?:\/finish)?$/ },
  // The server's email account (email/routes.ts): its read, its save and removal, and its connection test.
  { methods: ["GET", "PUT", "DELETE"], path: /^\/settings\/email$/ },
  { methods: ["POST"], path: /^\/settings\/email\/test$/ },
  // The server's calendar (calendar/routes.ts): its read, its save and removal, and its test.
  { methods: ["GET", "PUT", "DELETE"], path: /^\/settings\/calendar$/ },
  { methods: ["POST"], path: /^\/settings\/calendar\/test$/ },
  // The model gateway saved in the console (model-gateway.ts): its save, removal and test.
  { methods: ["PUT", "DELETE"], path: /^\/settings\/model-gateway$/ },
  { methods: ["POST"], path: /^\/settings\/model-gateway\/test$/ },
  // A free local model (local-model.ts): the owner's machine read, and a pull into their Ollama.
  { methods: ["GET"], path: /^\/settings\/local-model$/ },
  { methods: ["POST"], path: /^\/settings\/local-model\/pull$/ },
];
/** Adds a secret write the client sends from the owner's session (`methods` on `path`, a RegExp over the /v2 path). */
export const secretWritePath = (methods, path) => void SECRET_WRITE_PATHS.push({ methods, path });
const secretWrite = (method, path) => SECRET_WRITE_PATHS.some((write) => write.methods.includes(method) && write.path.test(path.split("?")[0]));
/** The owner's password the client sets on a server that has none yet, to make a secret write from its session. */
const CLIENT_OWNER_PHRASE = `client-owner-${createHash("sha256").update(String(process.pid)).digest("hex").slice(0, 24)}`;
/** Each server's owner session cookie, by its base URL: set once, when the client first makes a secret write. */
const ownerCookies = new Map();
/** Each accounts-off server's launch code (Serve's launchCode), by its /v2 base URL: what the test client's owner's session
 *  opens (ownerSessionOf). A server a test starts itself registers its own (launchFor). */
const launchCodes = new Map();
/** Registers `server`'s launch code (a Serve, or anything with `baseUrl` and `launchCode`) for the test client. */
export const launchFor = (server) => (server?.launchCode ? launchCodes.set(server.baseUrl, server.launchCode) : undefined, server);
/** The server's startServe, its launch code registered for the test client (launchFor): every test starts a server
 *  through this one, so the client's secret writes open that server's launch link with accounts off. */
// No test asks the system resolver for an example webhook host: a test's server answers those names from its own
// resolver (webhookLookup below), so what a CI runner's resolver says of them (NXDOMAIN, late or at once) never reaches
// a test. A lookup of one on the system resolver from this process fails the file, naming the host.
const EXAMPLE_HOOK = /(^|\.)hooks\.example(\.com)?$/i;
const systemLookup = dnsPromises.lookup;
const systemAsked = [];
dnsPromises.lookup = function lookup(host, ...rest) {
  if (EXAMPLE_HOOK.test(String(host))) systemAsked.push(String(host));
  return systemLookup.call(this, host, ...rest);
};
syncBuiltinESMExports();
after(() => assert.deepEqual(systemAsked, [], `the system resolver was asked for ${[...new Set(systemAsked)].join(", ")}: a test's server answers example webhook hosts from its webhookLookup (support.mjs startServe)`));

/** A test server's outbound webhook resolver (ServeOptions.webhookLookup): an example name (example, *.example,
 *  example.com and its subdomains) does not resolve, answered at once as the reserved names are; any other name is the
 *  system's. */
export const webhookLookup = async (host) => {
  if (/(^|\.)example(\.com)?$/i.test(host)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND", hostname: host });
  return (await systemLookup(host, { all: true })).map((one) => one.address);
};

/** Where a test server posts Slack's messages unless its test runs a fake Slack (ServeOptions.slackTarget): a closed
 *  port on this machine, so no test ever reaches Slack. */
export const NO_SLACK = "http://127.0.0.1:9";
/** The window a test reads /usage over (its `from` and `to`): every run a test starts. */
export const WINDOW = "from=2026-01-01T00:00:00Z&to=2030-01-01T00:00:00Z";
export const startServe = async (options) => launchFor(await startServeBuilt({ webhookLookup, slackTarget: NO_SLACK, ...options }));

export const FAUX = fileURLToPath(new URL("./fixtures/faux-model.mjs", import.meta.url));

/** For a test that sets every launcher secret: the launch hook's secret as a server takes it (`whsec_` and a 32-byte key)
 *  that still holds `canary` as text (base64url, which the key's decoding reads), and the hook's URL a start needs beside
 *  it (a port nothing answers; a test that fires no trigger never reaches it). */
export const launchHookCanary = (canary) => (assert.ok(canary.length <= 43, canary), `whsec_${canary.padEnd(43, "k")}`);
/** A relay signing key the server takes (an Ed25519 PKCS#8 PEM: it never starts on a bad one) that still holds its
 *  canary: a PEM reader skips the text before the key's first line, so the canary leads it. */
export const relaySigningCanary = (canary) => `${canary}\n${generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })}`;
export const LAUNCH_HOOK_URL = { AGENTRUN_LAUNCH_HOOK_URL: `${NO_SLACK}/firings` };
/** For a test that sets every launcher secret: the outbound webhook's URL a start needs beside its secret (the same port
 *  nothing answers), its secret made as the launch hook's is (launchHookCanary). */
export const WEBHOOK_URL = { AGENTRUN_WEBHOOK_URL: `${NO_SLACK}/messages` };
/** For a test that sets every launcher secret: the email hook's URL a start needs beside its secret (the same port nothing
 *  answers), its secret made as the launch hook's is (launchHookCanary). */
export const EMAIL_HOOK_URL = { AGENTRUN_EMAIL_HOOK_URL: `${NO_SLACK}/mail` };

// No test reaches a box provider: the boxes the environment running the suite lists are not the tests'. A server here,
// or one a test starts in a process of its own, probes none, Docker included (on by default when AGENTRUN_BOXES is not
// set, boxes.ts): a test that wants a box lists it itself, with its endpoint on loopback (boxes.test.mjs), or unsets the
// setting over a fake docker (docker-by-default.test.mjs).
process.env.AGENTRUN_BOXES = "none";
// No test reaches npm's registry: a server whose data holds no Claude Code or Codex would install it on first use
// (harness-install.ts) from the registry npm is configured for. A test that installs names its own fake (fake-npm.mjs);
// any other such install fails at once on this closed port rather than downloading a CLI.
for (const name of ["npm_config_registry", "NPM_CONFIG_REGISTRY"]) process.env[name] = "http://127.0.0.1:9/";
// And gives up there at once: no retry with npm's backoff, a short timeout, so a test can never wait on such an install.
for (const [name, value] of [["fetch_retries", "0"], ["fetch_timeout", "5000"]]) for (const spelling of [`npm_config_${name}`, `NPM_CONFIG_${name.toUpperCase()}`]) process.env[spelling] = value;

/** The store's bytes on disk (the DB and its WAL and shared-memory sidecars), concatenated, for a sealed-at-rest check that
 *  a secret is never written in the clear: a committed write may still sit in the -wal before a checkpoint, so all three are
 *  read. The store's rows seal every secret (store/seal.ts), so none of these bytes holds a value in the clear. */
export function storeBytes(data) {
  return Buffer.concat(["store.sqlite", "store.sqlite-wal", "store.sqlite-shm"].map((name) => { try { return readFileSync(join(data, name)); } catch { return Buffer.alloc(0); } }));
}

export { wholeLines };

/** The records of a log another process appends to (a line of JSON each, as the fake docker's): only its whole lines,
 *  each ended by its newline. A file just made and still empty, or a last line still being written, is read as the
 *  records before it, never parsed half. None when there is no file. */
export function jsonLines(file) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  return wholeLines(text).map((line) => JSON.parse(line));
}

/** Scratch directories, removed once this file's tests are done. node:test runs a test's after-hooks in the order they
 *  were added, so a removal added as a directory is made would run before the stop of a server or child started in it
 *  afterwards, while that process still writes there (ENOTEMPTY). At the file's end every test's stops have run. */
const scratchDirs = new Set();
// Added as this module loads, so it is the file's own hook (one added inside a test would be that test's).
after(() => Promise.all([...scratchDirs].map((dir) => writableTree(dir).then(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })))));

export async function scratch(_t, root = process.env.TMPDIR ?? tmpdir()) {
  const dir = await mkdtemp(join(root, "agentrun-serve-"));
  // Writable first, when it goes: a first use leaves its harness read-only (harness-install.ts).
  scratchDirs.add(dir);
  return dir;
}

/** Every directory under `dir` (no link followed) made writable by its owner, so the tree can be removed. A directory
 *  that goes while the walk is in it (a server still closing, or a fake box's command, removes its own spool) is already
 *  removed: it is passed over, never a failure. `fs`: the three calls it makes (a test's seam). */
export async function writableTree(dir, fs = { lstat, chmod, readdir }) {
  const gone = (error) => {
    if (error.code !== "ENOENT") throw error;
  };
  const st = await fs.lstat(dir).catch(() => undefined);
  if (!st?.isDirectory()) return;
  if ((await fs.chmod(dir, st.mode | 0o700).then(() => true, gone)) !== true) return;
  const names = await fs.readdir(dir).catch(gone);
  for (const name of names ?? []) await writableTree(join(dir, name), fs);
}

/** Resolves once `child`, a server in a process of its own, has printed a whole line on stdout that `ready` matches (the
 *  line it prints once it listens); rejects as soon as it exits or cannot be spawned, with what it printed. A slow start
 *  on a loaded machine is still a start: the backstop is only for a child that neither prints the line nor exits. */
export function printed(child, ready, { backstopMs = 120_000 } = {}) {
  let out = "";
  let err = "";
  return new Promise((resolve, reject) => {
    const settle = (error) => {
      clearTimeout(backstop);
      child.stdout.off("data", onOut);
      child.stderr?.off("data", onErr);
      child.off("close", onClose);
      child.off("error", settle);
      if (error) reject(error);
      else resolve(out);
    };
    const onOut = (chunk) => {
      out += chunk;
      if (ready.test(out.slice(0, out.lastIndexOf("\n") + 1))) settle();
    };
    const onErr = (chunk) => (err = (err + chunk).slice(-8_000));
    // "close", not "exit": by then its stdout and stderr are read to their end, so its last words are in the message.
    const onClose = (code, signal) => settle(new Error(`the server exited (${signal ?? code}) before it printed ${ready}: ${out}${err}`));
    const backstop = setTimeout(() => settle(new Error(`the server printed no ${ready} in ${backstopMs / 1000} s and has not exited: ${out}${err}`)), backstopMs);
    backstop.unref();
    child.stdout.on("data", onOut);
    child.stderr?.on("data", onErr);
    child.once("close", onClose);
    child.once("error", settle);
  });
}

/** The index.html of a built console, as Vite writes it: one module script and one stylesheet, both relative. */
export const CONSOLE_INDEX = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>AgentRun</title>
<script type="module" crossorigin src="./assets/index-Ab12Cd34.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-Ef56Gh78.css"></head>
<body><div id="root"></div></body></html>
`;

/** A built console for test `t` (`startServe({ console })`): CONSOLE_INDEX and its assets, in `<scratch>/console`. */
export async function builtConsole(t) {
  const dir = await scratch(t);
  const root = join(dir, "console");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), CONSOLE_INDEX);
  await writeFile(join(root, "assets", "index-Ab12Cd34.js"), "document.getElementById('root').textContent = 'console';\n");
  await writeFile(join(root, "assets", "index-Ef56Gh78.css"), "body { margin: 0; }\n");
  await writeFile(join(root, "assets", "mono-latin-400-normal-Ij90Kl12.woff2"), Buffer.from("wOF2"));
  return root;
}

/** The packages the first-use installs put into `<data>/harnesses/<harness>` (harness-install.ts), linked there from this
 *  repository's own (the Claude Agent SDK, a dev dependency, with its CLI's platform package and the MCP library; Codex's
 *  launcher with this platform's binary package), so a server on `data` runs claude-agent and codex as one where both are
 *  installed, with no npm. `cli`: the file Claude's platform package holds as its CLI instead (one off its pins, or a
 *  path where nothing is); `codexBin`, the same for Codex's binary; `codex: false` leaves Codex out. A harness whose pinned
 *  CLI is not here is left out. */
export async function linkHarnesses(data, { cli, codex = true, codexBin } = {}) {
  const from = fileURLToPath(new URL("../../../node_modules/", import.meta.url));
  const link = (target, path) => symlink(target, path).catch((error) => (error.code === "EEXIST" ? undefined : Promise.reject(error)));
  const pinned = claudeAgentExecutable();
  if (pinned) {
    const to = join(data, "harnesses", "claude-agent", "node_modules");
    const platform = `@anthropic-ai/${basename(dirname(pinned))}`;
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@modelcontextprotocol/sdk", ...(cli ? [] : [platform])]) {
      await mkdir(dirname(join(to, name)), { recursive: true, mode: 0o755 });
      await link(join(from, name), join(to, name));
    }
    if (cli) {
      // Its own file in the tree, as an install would leave it (one that is not there is a tree without its CLI).
      await mkdir(join(to, platform), { recursive: true, mode: 0o755 });
      await writeFile(join(to, platform, "package.json"), readFileSync(join(from, platform, "package.json")));
      if (existsSync(cli)) await copyFile(cli, join(to, platform, basename(pinned)));
    }
  }
  const target = codexTarget();
  if (codex && target && existsSync(join(from, "@openai", `codex-${target.pkg}`))) {
    const to = join(data, "harnesses", "codex", "node_modules");
    const platform = `@openai/codex-${target.pkg}`;
    for (const name of ["@openai/codex", ...(codexBin ? [] : [platform])]) {
      await mkdir(dirname(join(to, name)), { recursive: true, mode: 0o755 });
      await link(join(from, name), join(to, name));
    }
    if (codexBin) {
      // Its own file in the tree, as an install would leave it (one that is not there is a tree without its binary).
      const bin = join(to, platform, "vendor", target.target, "bin");
      await mkdir(bin, { recursive: true, mode: 0o755 });
      await writeFile(join(to, platform, "package.json"), readFileSync(join(from, platform, "package.json")));
      if (existsSync(codexBin)) await copyFile(codexBin, join(bin, "codex"));
    }
  }
}

/** A data directory for test `t` holding Claude Code and Codex as the first-use installs put them (linkHarnesses), for a
 *  test that makes an adapter itself (adapters.ts claudeOf, codexOf, which load from the data their env names). */
export async function harnessData(t) {
  const data = await scratch(t);
  await linkHarnesses(data);
  return data;
}

/** The servers started on each data directory serve() made (a restart's, `serve(t, { data: first.data })`), by that
 *  directory: its owner's after-hook closes them. */
const sharing = new Map();

/** Each data directory's trigger store (createServer's `store`), shared by every server serve() starts on it (a restart
 *  reads the triggers the first one made) and closed once the last of them has stopped. */
const stores = new Map();

/** `store` as a test server's triggers see it: a trigger's agent is put in the store first when it is not there, since
 *  until the cutover the server keeps its agents in its own files and the store holds only what the triggers write. Test
 *  support only: the store itself refuses a trigger for an agent it does not hold (store-trigger-schema.test.mjs). */
function withAgents(store) {
  const ensure = async (agentId) => {
    if (typeof agentId === "string" && !(await store.agents.get(agentId))) await store.agents.put({ id: agentId, name: agentId });
  };
  const triggers = new Proxy(store.triggers, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "create") return async (trigger, ...rest) => (await ensure(trigger?.agentId), value.call(target, trigger, ...rest));
      if (key === "update") return async (id, patch, ...rest) => (await ensure(patch?.agentId), value.call(target, id, patch, ...rest));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // An agent archived through the server is archived in the store too, its row put first when it is not there.
  const agents = new Proxy(store.agents, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "archive") return async (id, ...rest) => (await ensure(id), value.call(target, id, ...rest));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // The trigger settings too: the GitHub App is kept there (server.ts, sealed-settings-store.ts).
  return { triggers, runs: store.runs, agents, liveViewers: store.liveViewers, triggerSettings: store.triggerSettings, flush: () => store.flush() };
}

/** Trigger stores handed to servers a test starts itself (startServe, not serve()): closed when the file's tests are done,
 *  after every server a test closes in its own hooks. */
const loose = [];
after(async () => {
  for (const { store, dir } of loose.splice(0)) {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
/** A store for a server a test starts with startServe (`{ ...options, store: await triggerStore() }`), as serve() gives its
 *  own: the triggers' rows, a trigger's agent put there first. `of`: the same store again for a restart on the same data. */
export async function triggerStore(of, { now } = {}) {
  if (of) return of;
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-store-"));
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server", ...(now ? { now } : {}) });
  loose.push({ store, dir });
  return withAgents(store);
}

/** A server for test `t`, stopped after it, before its scratch directory goes. On the real models (`faux: undefined`) its
 *  data holds Claude Code and Codex as the first-use installs put them (linkHarnesses; `harnesses: { cli, codex }` to vary
 *  them); `harnesses` says so for any server, `false` for none. */
/** The in-process runner's model retry (AdapterSpecDeps.modelRetry): MODEL_RETRY's attempts 1ms apart, and no pi-ai retry
 *  inside an attempt, so a run whose provider fails on purpose (a 5xx, a refused connection) fails in moments, not after
 *  MODEL_RETRY's two and a half minutes. adapter-pi-retry-booking.test.mjs tests the retry itself. A test passes
 *  `modelRetry` for its own. */
const FAST_MODEL_RETRY = { retry: { enabled: true, maxRetries: 8, baseDelayMs: 1, maxAgentDelayMs: 1 }, stream: { maxRetries: 0 } };

/** How long a crashed runner's close waits for its runs to end: past it the close fails and names them. */
const CRASHED_RUNS_END_MS = 60_000;

/** Starts an in-process runner beside a test's server on the same data directory, with its own store handle (role runner),
 *  so a run the server starts is claimed and run as the CLI start's server-and-runner runs it. Its loop is the runner's
 *  dispatch (dispatch.ts): each claim's launch picks its harness loop — pi on the kernel's adapter loop with the run's pi
 *  spec, a learning run on the learning loop, its model route the faux model under `faux`, its grade cut at
 *  `gradeTimeoutMs` when given, its claim-time computer `computerForClaim` when a test gives one (a fake sandbox whose bash
 *  runs on this machine: fixtures/streaming-sandbox.mjs), else the real kinds'. It holds at most the server's run cap
 *  (`maxRuns`, else AGENTRUN_MAX_RUNS, else what the host's memory holds: host.ts maxRunsOf), and only the runs whose
 *  harnesses' sizes the host's memory holds together (memory-claim.ts runnerMemory), as the CLI's runner does; a run past
 *  either waits queued. Returns a close() that
 *  stops the runner and closes its store handle, and whose `beats()` counts the runner's polls and renewal passes
 *  (RunnerOptions.onBeat), so a test can wait for polls to pass without a clock. `computers`: a test's kind registry and
 *  provider loader for the run's claim-time computer. Its store is the one the server opens (store/open.ts openStore):
 *  SQLite in `data`, or the Postgres AGENTRUN_STORE_URL names. `archil`: a test's Archil fakes for a Mode 2 claim, the
 *  disk's file API (`makeDisk`, AdapterSpecDeps.makeArchilDisk) and the control plane (`control`,
 *  AdapterSpecDeps.mountControl). `ownData`: a data directory of the runner's own, apart from the server's, for its
 *  scratch and everything a run's claim reads or writes on this machine (the store and the seal key stay the server's).
 *  `serverFacts`: what it knows of whom its server serves (AdapterSpecDeps.serverFacts; serve() passes its server's own,
 *  Serve.serverFacts); none given, a runner beside a test's server on loopback, which serves its owner alone. `envWith`:
 *  variables laid over the runner's own environment, which is this process's otherwise (a runner's AGENTRUN_SERVE_HARNESSES
 *  apart from its server's). `runLog`: hears every line its runs' loops log, their step marks among them. */
export async function startInProcessRunner(data, { faux, githubApi, githubWeb, githubMcpOrigin, composioMcpOrigin, gradeTimeoutMs, computerForClaim, computers: own, mcpOwn, harnessLocks, runnerTiming, modelRetry = FAST_MODEL_RETRY, log, runLog, failRunsUpdate, failAgentsGet, failJournalCommit, fauxVendorApi, evalFakes, childRuns, census, archil, ownData, onEvent, runTracing, serverFacts = () => ({ runner: { placement: "beside" } }), envWith = {}, ...switches } = {}) {
  const opened = await openStore({ dataDir: data, role: "runner" });
  switches.watchRunnerStore?.(opened);
  // A runner commits to this store from this thread as a server does: the store is a live one from here until the runner
  // has closed (fixtures/sqlite-guard.mjs), also when its server closed before it.
  const release = holdStore(data);
  // The runner's store, as a crash would leave its writes: once kill() has run, a journal commit of its loops never
  // lands while the test runs (a dead process writes nothing more), and fails when the runner's handle is closed.
  let dead = false;
  let closed = false;
  const frozen = [];
  // A journal-commit fault (`failJournalCommit(n, batches)`, a test's): the n-th commit of any journal of this runner's, counting
  // from 1, rejects with the error it returns, writing nothing; undefined lets the commit through.
  let commits = 0;
  const journalOf = (journal) => new Proxy(journal, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return (...args) => {
        if (dead) return closed ? Promise.reject(new Error("the runner died")) : new Promise((_, reject) => frozen.push(reject));
        const fault = failJournalCommit?.(++commits, args[0]);
        return fault === undefined ? value.apply(target, args) : Promise.reject(fault);
      };
    },
  });
  // A store-write fault (`failRunsUpdate(claim, patch)`, a test's): a runs.update it answers true for throws, writing
  // nothing, as a store that cannot be written does. The test's predicate counts its own hits to prove the fault fired.
  const runsOf = (runs) => new Proxy(runs, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "update" || !failRunsUpdate) return typeof value === "function" ? value.bind(target) : value;
      return async (claim, patch, ...rest) => {
        if (failRunsUpdate(claim, patch)) throw new Error("the store can't be written (a test's fault)");
        return value.call(target, claim, patch, ...rest);
      };
    },
  });
  // A store-read fault (`failAgentsGet(id)`, a test's): an agents.get it answers true for throws, as a store that cannot
  // be read does. The test's predicate counts its own hits to prove the fault fired.
  const agentsOf = (agents) => new Proxy(agents, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "get") return typeof value === "function" ? value.bind(target) : value;
      return async (id, ...rest) => {
        if (failAgentsGet(id)) throw new Error("the store can't be read (a test's fault)");
        return value.call(target, id, ...rest);
      };
    },
  });
  const store = new Proxy(opened, {
    get(target, prop) {
      if (prop === "snapshot" && switches.runnerIntervals) return read => target.snapshot(snapshot => {
        const intervals = snapshot.computerIntervals;
        const forRun = intervals.forRun.bind(intervals);
        intervals.forRun = id => switches.runnerIntervals(id, forRun);
        return read(snapshot);
      });
      const value = Reflect.get(target, prop, target);
      if (prop === "runs" && failRunsUpdate) return runsOf(value);
      if (prop === "agents" && failAgentsGet) return agentsOf(value);
      if (prop === "journal") return (...args) => journalOf(value.apply(target, args));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // Each loop the runner makes, so a killed runner's loops are stopped at its handle's close, as its process's death
  // would have ended them: what is left of their processes is killed and each start waited for (`started`), since a loop's
  // stop returns while its run's process may still write in the data directory.
  const loops = [];
  const started = [];
  // The runner's env mirrors the server's faux (model.ts FAUX_ENV): its model route reads the faux model from it, so a run
  // never reaches the network. The seal key is the server's (seal-key.ts), booted as the CLI's runner boots it: the one
  // handed over, else the one in the data directory, checked against what the store records. It seals the live-viewer
  // tokens the browser writes.
  // Its tools' fakes and its harness table too, as the server hands a run's process its own (server.ts fauxEnvOf): each
  // the test gave its server (fauxMonid, fauxParallel, fauxJev, harnessTable…).
  // A test's harness table reaches the runner with or without the faux model (fauxEnvOf hands it either way): a CLI
  // harness's run on a gateway or a vendor's fake runs on the table's harness, never on the real CLI.
  // `fauxVendorApi` (a test's): the module whose default export is the fetch the runner's own sign-in calls to a vendor
  // (a context or profile made at a launch, tools.ts) go through; when a test hands only a server check fake
  // (`fauxBrowserbase`, `fauxKernel`), the runner gets it too so signed-in runs use the same stand-in vendor.
  const vendorApi = fauxVendorApi ?? switches.fauxBrowserbase ?? switches.fauxKernel;
  const env = { ...withoutFaux(process.env), ...fauxEnvOf({ ...switches, faux }), ...(vendorApi ? { [FAUX_VENDOR_API_ENV]: resolve(vendorApi) } : {}), ...envWith };
  let seal;
  try {
    seal = await bootSealKey(store, data, { role: "runner" });
  } catch (error) {
    await store.close();
    throw error;
  }
  // The run's claim-time computer, composed once the one way, as the CLI's runner composes it (main.ts runnerComputers, a
  // desktop's or a phone's live view with it): none for the runner's place, the real kinds otherwise, keys read from this
  // env then the store's sealed rows; a Docker computer's mounts by where the Docker has the data directory, as the CLI's
  // runner reads it (box-paths.ts dockerPathsForRuns). `computers`: a test's kind registry and provider loader.
  const sealKey = seal.key;
  const computers = runnerComputers(store, env, sealKey, { data, dockerPaths: () => dockerPathsForRuns(env, data), hostAddresses: () => hostAddressesOnce(env), ...own });
  let runner;
  let beats = 0;
  try {
    const deps = { env, data: ownData ?? data, ...(runLog ? { log: runLog } : {}), journal: (claim) => store.journal(claim), store, sealKey, routeOf, computerForClaim: computerForClaim ?? computers.computerForClaim, computerDeps: computers.computerDeps, mcpLoopback: true, serverFacts, ...(mcpOwn ? { mcpOwn } : {}), ...(githubApi ? { githubApi } : {}), ...(githubWeb ? { githubWeb } : {}), ...(githubMcpOrigin ? { githubMcpOrigin } : {}), ...(composioMcpOrigin ? { composioMcpOrigin } : {}), ...(harnessLocks ? { harnessLocks } : {}), ...(evalFakes ? { evalFakes } : {}), ...(archil ? { makeArchilDisk: archil.makeDisk, mountControl: archil.control } : {}), modelRetry, ...(gradeTimeoutMs ? { gradeBound: () => AbortSignal.timeout(gradeTimeoutMs) } : {}),
      ...(switches.paneCodex ? { paneCodex: switches.paneCodex } : {}),
      // As the runner beside a server (beside.ts): what a run's provider says of the server's own model key, kept for Settings.
      keyHeardFor: (runId) => keyRefusalsWriter(store, env, runId, () => {}),
      // `runTracing` (a test's): the runs' GenAI tracing in this process (a test's in-memory exporter), as a run's own
      // process has `childRuns.tracing`.
      ...(runTracing ? { tracing: runTracing } : {}) };
    // `childRuns` (a test's): each run a process of its own (run-child-host.ts childLoops), as the CLI's start runs them,
    // its keys and calls the runner's across the channel; the same user unless `childRuns.isolation` says otherwise (a
    // stand-in helper's), its lines on `childRuns.log`, its runs' traces on `childRuns.tracing` (a test's exporter); its
    // processes' liveness ask, OOM-kill count and resumes after a death (`liveness`, `oomKills`, `deathResumes`), its
    // tree's read for a kill (`walk`) and its trace's wait for the runner's decision (`traceDecisionMs`) a test's when
    // given.
    const childLog = childRuns?.log ?? (() => {});
    const childIsolation = childRuns?.isolation ?? { kind: "process", why: "a test's runner" };
    const childMore = Object.fromEntries(["liveness", "subreaper", "oomKills", "deathResumes", "walk", "traceDecisionMs", "testModelLoginBaseUrl"].filter((name) => childRuns?.[name] !== undefined).map((name) => [name, childRuns[name]]));
    const createLoop = childRuns ? childLoops({ deps: { ...deps, log: childLog }, isolation: childIsolation, log: childLog, ...(childRuns.tracing ? { tracing: childRuns.tracing } : {}), ...childMore }) : dispatchRunner(deps);
    runner = startRunner({
      ...(runnerTiming ?? {}),
      store,
      // Each end's census of what its caller handed the run, as the CLI's runner beside it makes it (runner/beside.ts);
      // `census` (a test's) in its place, as a census that fails or never comes.
      census: census ?? runCensus(store, { data: deps.data, sealKey, env }),
      // Where each run is a user of its own, no more runs at once than its slots, as the CLI's runners hold them
      // (run-child-host.ts isolationLoops): a run that reads completed while its claim still gives its slot back leaves the
      // next run queued, never claimed onto the held slot and refused for it.
      ...(childRuns ? { runsAs: childIsolation.kind } : {}),
      loops: isolationLoops(childIsolation, maxRunsOf(process.env, switches.maxRuns)),
      // And by memory, as the CLI's runners claim (memory-claim.ts): each waiting run weighed by its harness against this
      // host's memory, read now (a test's process.constrainedMemory stand-in, set before serve(), is its container limit).
      memory: runnerMemory(store, undefined, env),
      onBeat: () => void beats++,
      // The run start and end lines go to the server's log, as the CLI's runner beside it prints them (print.ts runLine).
      // `onEvent`: a test's own, beside the log's, to wait on the runner's events by count, never by time.
      ...(log || onEvent ? { onEvent: (event) => { onEvent?.(event); const line = log ? runLine(event) : undefined; if (line) log(line); } } : {}),
      // A test's fake GitHub, the server's githubApi seam: the runner mints the App's tokens there (never from the env). Its
      // fake GitHub MCP, the server's githubMcpOrigin seam: a github_app server there is the runner's GitHub MCP too. A
      // fake Composio's MCP origin, the server's composioMcpOrigin seam: the one a key read from the environment goes to. Its
      // GitHub site (githubWeb, the runner's alone): where a run's pull request is checked out from (pr-checkout.ts). The
      // locks of a test's fake registry, the server's harnessLocks seam: a claim's first-use install takes the same.
      createLoop: (deps) => {
        const loop = createLoop(deps);
        switches.watchRunnerLoop?.(loop);
        loops.push(loop);
        const start = loop.start.bind(loop);
        loop.start = (claim, ...given) => {
          const run = { id: claim.runId, over: false, ended: start(claim, ...given) };
          const over = () => void (run.over = true);
          run.ended.then(over, over);
          started.push(run);
          return run.ended;
        };
        return loop;
      },
    });
  } catch (error) {
    seal.release();
    release();
    await opened.close();
    throw error;
  }
  return Object.assign(
    async () => {
      let going;
      if (dead) {
        // A crashed runner: its frozen writes fail now, as a dead process's never land, and its loops are stopped.
        closed = true;
        for (const fail of frozen.splice(0)) fail(new Error("the runner died"));
        const end = async (loop) => {
          await loop.stop({ kind: "shutdown" }).catch(() => {});
          loop.killNow?.();
        };
        let limit;
        const late = await Promise.race([
          Promise.all(loops.map(end)).then(() => Promise.allSettled(started.map(({ ended }) => ended))).then(() => false),
          new Promise((resolve) => (limit = setTimeout(resolve, CRASHED_RUNS_END_MS, true))),
        ]);
        clearTimeout(limit);
        if (late) {
          going = started.filter(({ over }) => !over).map(({ id }) => id);
          for (const loop of loops) loop.killNow?.();
        }
      } else await runner.close().catch(() => {});
      // As the CLI's runner closes: a first-use install its claims let go of has stopped (its npm ended) first.
      await claimInstallsStopped();
      await opened.close().catch(() => {});
      release();
      seal.release();
      if (going) throw new Error(`a crashed runner's close: ${going.length} of its runs had not ended after ${CRASHED_RUNS_END_MS / 1000} s: ${going.join(", ") || "the stop of a loop hangs"}`);
    },
    {
      beats: () => beats,
      // The runner's crash, as its process's death is (runner.ts kill): every timer stops, nothing is stopped, flushed or
      // released, and no write of its loops lands from here on; its claims are left to run out for another runner.
      kill: () => {
        dead = true;
        runner.kill();
      },
    },
  );
}

export async function serve(t, { harnesses: asked, runner: wantRunner = true, computerForClaim, evalFakes, childRuns, census, ...options } = {}) {
  const harnesses = asked ?? (Object.hasOwn(options, "faux") && options.faux === undefined);
  // It goes at the file's end: a runner or a second server a test starts on it is stopped after this one, and still writes.
  const dir = options.data ? undefined : await scratch(t);
  const data = options.data ?? join(dir, "agents");
  if (harnesses) await linkHarnesses(data, harnesses === true ? {} : harnesses);
  // mcpLoopback: a test's server is a local install, as its operator would say (its fake MCP servers are on loopback);
  // a case that wants the hosted rule passes mcpLoopback: false.
  // probeContainer: Docker's start probe takes a test's server to be on a host, so a suite run in a container reads the
  // host's words; a case about a container passes its own facts, or undefined for the server's own marks.
  // timelinePollMs: a waiting timeline page (follow's long poll) reads the store every 100 ms, not every second, so a
  // run's end is served within a tenth of a second of it.
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", mcpLoopback: true, probeContainer: { where: "host" }, timelinePollMs: 100, ...options });
  // A runner beside the server on the same data (the CLI start's server-and-runner): it claims and runs what the server
  // starts, so a test reads a run that runs, not one that queues forever. `runner: false` leaves it off for a test that
  // wants the server alone. Its loop is the switch's dispatch (learning wired; pi/workflow the server's own, E2r).
  // `evalFakes`: a template eval's fakes by agent id (runner/beside.ts evalFakes), for the runner alone.
  // `mcpOwn`: the server's own addresses (Serve.own), as the CLI's runner beside it is told them (runner/beside.ts).
  // A --faux-github server's fake GitHub (Serve.fauxGitHub), its API and its repository's site, given to this test's runner
  // through the runner's one way in, a test runner's option: no run of a test reaches GitHub. A test's own githubApi or
  // githubWeb wins.
  const runnerOptions = { ...(server.fauxGitHub ? { githubApi: server.fauxGitHub.api, ...(server.fauxGitHub.web ? { githubWeb: server.fauxGitHub.web } : {}) } : {}), ...options, faux: Object.hasOwn(options, "faux") ? options.faux : FAUX, mcpOwn: server.own, serverFacts: server.serverFacts, ...(computerForClaim ? { computerForClaim } : {}), ...(evalFakes ? { evalFakes } : {}), ...(childRuns ? { childRuns } : {}), ...(census ? { census } : {}) };
  // The store is a live server's from here until it closes: a test writes it through raw(), never a DatabaseSync of its own
  // (fixtures/sqlite-guard.mjs).
  const release = holdStore(data);
  const closeServer = server.close;
  server.close = async (...args) => {
    try {
      return await closeServer.apply(server, args);
    } finally {
      release();
    }
  };
  // Match the CLI's runner beside this server. A replacement after a crash has its own identity.
  let closeRunner = wantRunner === false ? undefined : await startInProcessRunner(data, {
    ...runnerOptions, runnerTiming: { name: server.beside.runner, incarnation: server.beside.incarnation, ...runnerOptions.runnerTiming },
  });
  // Runners a test crashed (crashRunner), closed with the rest at the stop.
  const crashed = [];
  // A handle of the test's own on the server's store (as a runner's), for what a test reads of its rows: server.store. The
  // store the server opened: SQLite in its data, or the Postgres AGENTRUN_STORE_URL names (openStore).
  const store = await openStore({ dataDir: data, role: "runner" });
  // Under a fake docker (fixtures/fake-docker.mjs), a box command that asked for sudo fails the test: the stand-in refused
  // it, and noted it here.
  const dockerState = process.env.FAKE_DOCKER_STATE;
  // The whole start stopped, as the CLI's stop stops it (a restart's first half): the runner first, which lets each run
  // it holds go where the next runner takes it up (runner.ts close: released, no backoff), then the server. Once.
  let stopping;
  const stop = () => (stopping ??= (async () => {
    if (closeRunner) await closeRunner();
    const failed = [];
    for (const dead of crashed.splice(0)) await dead().catch((error) => failed.push(error.message));
    await store.close().catch(() => {});
    await server.close();
    if (failed.length > 0) throw new Error(failed.join("; "));
  })());
  // A fixture on another's data shares its lifetime with the owner, which stops it.
  if (dir) sharing.set(data, new Set());
  else sharing.get(data)?.add(stop);
  t.after(async () => {
    await stop();
    // The owner's after-hook runs before the sharing fixtures' hooks. Their runners and stores stop here, with it.
    if (dir) {
      for (const stopShared of sharing.get(data) ?? []) await stopShared();
      sharing.delete(data);
    }
    const sudo = dockerState ? (await import("./fixtures/sudo-stand-in.mjs")).sudoStandIn(dockerState).calls() : [];
    if (sudo.length) throw new Error(`a box command ran sudo on this machine (the stand-in refused it): ${sudo.join("; ")}`);
  });
  // The runner beside the server dies where it stands (its process's crash: runner.ts kill, nothing released, no write of
  // its loops lands), and a new one starts on the same data, which claims its runs once their claims run out (the
  // runner's lease: `runnerTiming` shortens it).
  const crashRunner = async () => {
    if (!closeRunner) throw new Error("this server has no runner beside it to crash");
    closeRunner.kill();
    crashed.push(closeRunner);
    closeRunner = await startInProcessRunner(data, runnerOptions);
  };
  // The runner beside the server closes gracefully (runner.ts close), the server and its store still up for the test to
  // read what the close left: once, the whole start's stop then closing the rest.
  const closeRunnerOnly = async () => {
    const closing = closeRunner;
    closeRunner = undefined;
    await closing?.();
  };
  return { ...server, data, store, stop, crashRunner, closeRunner: closeRunnerOnly, api: client(server.baseUrl, server.token), ...(closeRunner ? { runnerBeats: () => closeRunner.beats() } : {}) };
}

/** `server`'s client with every request sent from the owner's session (ownerSessionOf), as the console sends it: the
 *  password session with accounts on, the launch link's console with accounts off on loopback. */
export const asOwner = (server) => client(server.baseUrl, server.token, { owner: true });
/** The owner's session the test client holds for `server` (ownerSessionOf: its cookie and origin), for a request a test
 *  sends itself as the console does (an approval's answer): one owner per server, never a second password. */
export const clientOwnerSession = (server) => ownerSessionOf(server.baseUrl, server.token);

/** A request on a connection of its own, which nothing reuses, answered whole: its status, its headers and its body's
 *  text. Every request of the test client goes so, none through fetch's pool. A server closes a connection it has kept
 *  idle for five seconds, and on a loaded machine that close can cross a request the pool sends on the same socket: the
 *  request then fails on the client ("fetch failed", read ECONNRESET) with nothing the server said. A redirect is
 *  answered as it is, never followed. */
function alone(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // Its length said: without it Node sends a DELETE's body unframed, and the server reads the request as broken.
    const sent = body === undefined ? undefined : Buffer.from(body);
    const req = request(url, { method, agent: false, headers: { ...(sent ? { "content-length": sent.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).once("error", reject).on("end", () => {
        // Each header line of its own, so every Set-Cookie reads apart (getSetCookie).
        const answered = new Headers();
        for (let at = 0; at < res.rawHeaders.length; at += 2) answered.append(res.rawHeaders[at], res.rawHeaders[at + 1]);
        resolve({ status: res.statusCode, headers: answered, text });
      });
    });
    req.once("error", reject).end(sent);
  });
}

/** An answer of alone as the client gives it: its body read as JSON where it is JSON, else its text. */
function read({ status, headers, text }) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status, headers, body: json ?? text };
}

export function client(baseUrl, token, { owner = false } = {}) {
  // Host amounts are write-only. Remember what this client sent so the pause check can compare like units.
  const hostCaps = new Map();
  return api;
  /** `raiseCheck: false`: no raise guard read after this request (raisedReadsQueued), for a test whose server goes away
   *  once the raise is answered. */
  async function api(method, path, body, headers = {}, { raiseCheck = true } = {}) {
    // A secret write goes from the owner's session, as the console's does (secret-writes.ts): the token is refused one.
    const session = (owner || secretWrite(method, path)) && !headers.authorization ? await ownerSessionOf(baseUrl, token) : undefined;
    const answer = read(await alone(`${baseUrl}${path}`, {
      method,
      headers: session
        ? { "content-type": "application/json", cookie: session.cookie, origin: session.origin, ...headers }
        : { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const id = answer.body?.run_id ?? /^\/runs\/([^/]+)/.exec(path)?.[1];
    if (id && answer.status < 300 && (method === "POST" || method === "PATCH")) {
      const previous = hostCaps.get(id);
      if (body?.host_cap) {
        hostCaps.set(id, { usd: body.host_cap.usd, rate: Math.max(previous?.rate ?? 1, body.host_cap.rate) });
      } else if (previous && previous.usd !== "none" && typeof body?.max_cost_usd === "number") {
        previous.lowered = path.endsWith("/messages") ? body.max_cost_usd * previous.rate : undefined;
      }
    }
    budgetSaysItsLeast(answer.body, `${method} ${path}`, hostCaps);
    if (raiseCheck && method === "PATCH" && answer.status === 200 && answer.body?.resumed === true) await raisedReadsQueued(baseUrl, token, path);
    return answer;
  };
}

/** The outbound delivery log, read again if Serve briefly sheds the request. */
export async function webhookDeliveryLog(api, wait = delay) {
  // The in-flight delivery has its own 45 s bound. Keep read retries inside that window.
  let remainingMs = 30_000;
  for (let attempt = 1; ; attempt++) {
    const { status, headers, body } = await api("GET", "/settings/webhook/deliveries");
    const answer = `GET /settings/webhook/deliveries returned ${status}: ${JSON.stringify(body)}`;
    if (status >= 200 && status < 300) {
      assert.ok(Array.isArray(body?.attempts), answer);
      return body;
    }
    const error = body?.error;
    const retry = headers.get("retry-after");
    const ms = /^\d+$/.test(retry ?? "") ? Number(retry) * 1000 : NaN;
    const transient = status === 503 && (error?.code === "unavailable" || error?.details?.reason === "loop_behind");
    if (!transient || attempt === 3 || !(ms <= remainingMs)) assert.fail(answer);
    remainingMs -= ms;
    await wait(ms);
  }
}

/** The owner's session on the server at `baseUrl` (its /v2), for the client's secret writes. With accounts on, the client
 *  sets the owner's password the first time, with its token standing in for the setup code (so on any server, its setup
 *  open or not), or signs in with it on a server it set up before a restart; with accounts off, it follows the launch link
 *  (`/?launch=<code>`, the server's launchCode, registered by launchFor; the 303 that sets the console's session cookie),
 *  whose console is the owner's on a loopback server
 *  (secret-writes.ts). Where none works (an owner the test set up with its own password) it throws, saying so: a secret
 *  write never falls back to the token, which the server refuses; such a test makes its own owner's session. */
async function ownerSessionOf(baseUrl, token) {
  // By address and token: a server started again on a port another used has its own owner and cookie.
  const known = `${baseUrl} ${token ?? ""}`;
  if (ownerCookies.has(known)) return ownerCookies.get(known);
  const origin = new URL(baseUrl).origin;
  const post = (path, headers = {}) => alone(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify({ password: CLIENT_OWNER_PHRASE }) });
  const tried = [];
  const answer = async (what, res) => (tried.push(`${what}: ${res.status}`), res);
  let res = await answer("setup", await post("/setup", token ? { authorization: `Bearer ${token}` } : {}));
  if (res.status !== 201) res = await answer("sign-in", await post("/auth/sign-in"));
  const code = launchCodes.get(baseUrl);
  if (res.status !== 200 && res.status !== 201 && code) res = await answer("launch link", await alone(`${origin}/?launch=${code}`));
  const cookie = [200, 201, 303].includes(res.status) ? res.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ") : "";
  if (!cookie) throw new Error(`the test client has no owner's session on ${baseUrl} for a secret write (${tried.join(", ")}): the token never writes a secret, so a test whose owner has its own password signs in itself`);
  const session = { cookie, origin };
  ownerCookies.set(known, session);
  return session;
}

/** Every pause with figures carries the server minimum. Check the sentence against that figure in its own units. */
function budgetSaysItsLeast(body, where, hostCaps) {
  for (const run of [body, ...(Array.isArray(body?.runs) ? body.runs : [])]) {
    const pending = run?.pending;
    if (pending?.kind !== "budget" || pending.spent_usd === undefined) continue;
    const host = hostCaps.get(run.run_id ?? run.id);
    const least = pending.least_cap_usd;
    const turn = pending.limit === "turn";
    assert.ok(Number.isFinite(least) && least > (turn ? 0 : pending.cap_usd), `${where}: missing or insufficient minimum`);
    const expected = host ? Math.ceil(least * host.rate * 100 - 1e-10) / 100 : least;
    if (!turn && host && (host.usd === "none" || expected <= Math.min(host.usd, host.lowered ?? Infinity))) {
      assert.equal(pending.said, "Not sent: the next step doesn't fit what this run may still spend.");
      continue;
    }
    // A pause at a turn's figure names the least figure for a turn, which a message carries: no raise lifts that one.
    const words = turn ? /a figure for its turn of at least \$(\d+\.\d\d)\b/ : /Raise the cap to at least \$(\d+\.\d\d)\b/;
    const named = Number(words.exec(pending.said ?? "")?.[1]);
    assert.equal(named, expected, `${where}: least_cap_usd and the quoted minimum disagree: ${JSON.stringify(pending)}`);
  }
}

/** A guard on every raise a test makes: a raise that resumed a paused run (PATCH /runs/{id}, `resumed: true`) leaves it
 *  reading as a run that goes on, at once. Never input_required with no pending, which `agentrun runs wait` and the
 *  client's runs.wait take as a run that needs someone; its follow-up turn is still to go (runs.ts statusOf). */
async function raisedReadsQueued(baseUrl, token, path) {
  if (!/^(?:\/v2)?\/runs\/[^/?]+$/.test(path)) return;
  const run = read(await alone(`${baseUrl}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })).body;
  assert.ok(!(run?.status === "input_required" && run?.pending === null), `PATCH ${path} resumed the run, which then reads input_required with no pending: ${JSON.stringify(run)}`);
}

/** `call`'s answer, which must have `status`: one that does not fails saying its body (its code and message), so a red
 *  names why the server refused, not only the number. */
export async function answered(call, status) {
  const answer = await call;
  assert.equal(answer.status, status, `${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer;
}

/** Tool settings that turn off the web tools every agentic run gets by default (default-tools.ts): for a test whose caps
 *  or prompts are sized to a request without their schemas and the # Web section, or whose agent must lack them. */
export const NO_WEB = Object.freeze({ web_search: { permission: "deny" }, web_fetch: { permission: "deny" } });

export const agent = (id, extra = {}) => ({ definition: { id, version: 1, name: id, instructions: "Answer.", skills: [], tools: [], ...extra } });

/** A workflow of one model node: `answer` extracts `{answer: number}` from the input's `question`. */
export const answerFlow = (instructions = "Answer the question.") => ({
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions, out: "Answer", as: "answer" }] },
});

/** A workflow agent `id`: its definition carries `workflow` in place of instructions. */
export const flowAgent = (id, workflow = answerFlow(), extra = {}) => ({ definition: { id, name: id, workflow, ...extra } });

/** A run's v2 state from the stored kernel state and an ended run's outcome (mirrors store-reads/runs.ts stateOf): a plain
 *  completion reads 'completed', an escalation 'escalated', stopped and failed their own, anything not yet ended 'running'. */
const runViewState = (state, outcome) =>
  state === "ended" ? (outcome === "escalated" ? "escalated" : "completed")
  : state === "stopped" ? "stopped"
  : state === "failed" ? "failed"
  : "running";
const isoOf = (ms) => new Date(ms).toISOString();

/** The server's view row for run `runId`, read from the server's own store (the one it writes; opened read-only so it
 *  coexists with the server's owner, as runRecordOf does), in the v2 shape the old per-run store gave: state, revision,
 *  kind, cost, summary and times. Undefined for an unknown run. */
export function storeRun(data, runId) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    const run = db.prepare("SELECT id, agent_id, revision_id, state, cost_usd, summary, outcome, imported_from, started_at, ended_at, archived_at FROM runs WHERE id = ?").get(runId);
    if (!run) return undefined;
    const rev = db.prepare("SELECT kind FROM revisions WHERE id = ?").get(run.revision_id);
    const agent = db.prepare("SELECT archived_at FROM agents WHERE id = ?").get(run.agent_id);
    const archivedAt = run.archived_at ?? agent?.archived_at ?? null;
    const imported = run.imported_from ? JSON.parse(run.imported_from) : null;
    return {
      id: run.id,
      agent: run.agent_id,
      revision: run.revision_id,
      kind: rev?.kind ?? "agentic",
      state: runViewState(run.state, run.outcome),
      startedAt: isoOf(run.started_at),
      ...(run.ended_at !== null ? { endedAt: isoOf(run.ended_at) } : {}),
      ...(run.cost_usd !== null ? { costUsd: run.cost_usd } : {}),
      ...(run.summary !== null ? { summary: run.summary } : {}),
      ...(archivedAt !== null ? { archivedAt: isoOf(archivedAt) } : {}),
      ...(imported ? { importedFrom: { source: imported.source, session: imported.session } } : {}),
    };
  } finally {
    db.close();
  }
}

/** Run `runId`'s journal entries, in order, as the server's store keeps them (pi_entries), each its parsed record: what
 *  a test read from a run's own database file before the one store, with its `id` and `conversationId`. Read-only,
 *  beside the server that writes it. */
export function journalOf(data, runId) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    return db.prepare("SELECT id, conversation_id, record FROM pi_entries WHERE run_id = ? ORDER BY id").all(runId).map((row) => ({ ...JSON.parse(String(row.record)), id: Number(row.id), conversationId: Number(row.conversation_id) }));
  } finally {
    db.close();
  }
}

/** The run's one ledger for its paid tool calls (the kernel cap's RunTools on its TOOL_SESSION, paid-calls.ts
 *  Ledger.paid) over a fresh memory store, as a claim opens it: under `cap` (USD, or a function read at each check;
 *  undefined: no cap). Its `spend(usd)` books a step already settled at `usd` (owed: never refused), what the run spent
 *  before; `records()`, its runner records as written; `modelRequest(inputTokens)`, the run's one rule asked for a model
 *  request beside its paid calls (`model`'s, the kernel's CapModel): its verdict, `refuse` when it does not fit.
 *  `allowances`: the run's per-provider allowances ({ provider, usd }[]), as a launch's limits hand them to its cap. */
export async function toolLedger(cap, { model, allowances } = {}) {
  const [{ memorySessionStore }, kernelCap] = await Promise.all([import("@parcha/agentrun-kernel/testing"), import("@parcha/agentrun-kernel/kernel/cap")]);
  const store = memorySessionStore();
  const writer = await store.open(kernelCap.TOOL_SESSION);
  const run = kernelCap.runCap({ sessions: store, capUsd: typeof cap === "function" ? cap : () => cap, modelOf: (id) => (id === model?.id ? model : undefined), ...(allowances ? { allowances: () => allowances } : {}) });
  const paid = await run.tools(writer);
  let turns = 0;
  const modelRequest = (inputTokensMax) => run.before({ key: "run:test", label: "run:test", model: model?.id, turn: (turns += 1), maxTurns: null, spentUsd: 0, inputTokensMax });
  let spends = 0;
  const spend = async (usd) => {
    const id = `spent-before#${(spends += 1)}`;
    await paid.admit({ id, name: "what the run spent before", holdUsd: usd, basis: "the test's", owed: true });
    await paid.settle(id, usd);
  };
  return Object.assign(paid, { store, spend, records: () => writer.read(), modelRequest });
}

/** Run `runId`'s paid tool calls as its runner books them on the run's one ledger (the paid-tools session's runner.request
 *  and runner.turn records, run-cap.ts paidCalls), in the words main's records used: each request's hold as an
 *  `agentrun.tool_started` mark (`tool`, `charged_by`, `call`, `heldUsd`) and its settle as an `agentrun.tool_cost` charge
 *  (`usd`; none when unknown). A hold given back unused (nothing sent) has no charge. */
export function paidCallsOf(data, runId) {
  return paidBookings(journalOf(data, runId));
}

/** `entries`' paid tool calls (runner.request and runner.turn records of the paid-tools session: a run's journal, or a
 *  toolLedger's `records()`), as paidCallsOf reads them. */
export function paidBookings(entries) {
  const requests = new Map();
  const out = [];
  for (const entry of entries) {
    const d = entry.data ?? {};
    const key = `${entry.conversationId}:${d.turn}`;
    if (entry.kind === "runner.request" && typeof d.model === "string" && d.model.startsWith("paid:")) {
      const label = { tool: typeof d.tool === "string" && d.tool ? d.tool : d.model.slice("paid:".length), ...(d.charged_by ? { charged_by: d.charged_by } : {}), ...(d.call ? { call: d.call } : {}) };
      requests.set(key, label);
      out.push({ kind: "agentrun.tool_started", ...label, heldUsd: d.heldUsd });
    } else if (entry.kind === "runner.turn" && requests.has(key) && d.givenBack !== true) {
      out.push({ kind: "agentrun.tool_cost", ...requests.get(key), ...(typeof d.usd === "number" ? { usd: d.usd } : {}) });
    }
  }
  return out;
}

/** Run `runId` as its claim says it: the epoch it runs under and its holder from the run's row — the runner that claimed
 *  it, whose name the runner mints as `<hostname>:<pid>:<uuid>` (runner.ts), so its `pid` is the process now running it;
 *  `{}` when there is neither yet. */
export function runRecordOf(data, runId) {
  let claim;
  try {
    const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
    try {
      claim = db.prepare("SELECT epoch, runner FROM runs WHERE id = ?").get(runId);
    } finally {
      db.close();
    }
  } catch {
    claim = undefined;
  }
  let holder;
  if (typeof claim?.runner === "string") {
    const pid = Number(/:(\d+):[^:]+$/.exec(claim.runner)?.[1]);
    if (Number.isInteger(pid)) holder = { pid, runner: claim.runner };
  }
  return { ...(holder ? { holder } : {}), ...(claim ? { epoch: Number(claim.epoch) } : {}) };
}

/** Create agent `id` and start one run of it with `content`. */
export async function startRun(api, id, content, extra = {}, skills) {
  assert.equal((await api("POST", "/agents", { ...agent(id, extra), ...(skills ? { skills } : {}) })).status, 201);
  const run = await api("POST", `/agents/${id}/runs`, { input: { content } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body;
}

/** The words a run's launch gives for a web_search picked on Parallel with no Parallel key here, after its lead-in. */
export const PARALLEL_KEYLESS = "parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)";

/** A run of agent `name` started though its tool `tool` cannot run here: 202, its launch's tools_left_out names `tool`
 *  and says why (`why`, the words after the agent's lead-in: text, or a pattern), and `tool` is not among the run's tools.
 *  The run is cancelled at once. Returns the start's answer. */
export async function startedWithout(api, store, name, tool, why, body = { input: { content: "hi" } }) {
  const { runRevision } = await import("../dist/default-tools.js");
  const { readLaunchBody } = await import("../dist/run-launch.js");
  const run = await api("POST", `/agents/${name}/runs`, body);
  assert.equal(run.status, 202, `${name}: a run starts without ${tool}: ${JSON.stringify(run.body)}`);
  const { body: launch } = await store.runs.launch(run.body.run_id);
  await api("POST", `/runs/${run.body.run_id}/cancel`, {});
  const out = (launch.tools_left_out ?? []).find((one) => one.tool === tool);
  assert.ok(out, `${name}: the launch says ${tool} is left out: ${JSON.stringify(launch.tools_left_out)}`);
  const lead = `${tool} is one of this agent's tools, and this run has none: `;
  assert.ok(out.why.startsWith(lead), out.why);
  if (typeof why === "string") assert.equal(out.why.slice(lead.length), why);
  else assert.match(out.why.slice(lead.length), why);
  const { definition } = (await api("GET", `/agents/${name}`)).body;
  const tools = runRevision({ body: { tools: definition.tools } }, readLaunchBody(launch)).body.tools;
  assert.ok(definition.tools.includes(tool) && !tools.includes(tool), `${name}: ${tool} is not among the run's tools: ${JSON.stringify(tools)}`);
  return run.body;
}

/** `send`'s answer, sent again while the store answers 409 home_busy (retryable: another write holds it, such as a CLI's
 *  first-use install), after the retry_after_ms it names, as an API client does; at most 20 tries. The claude-agent MCP
 *  cases went red on the first busy answer to an agent's create or a run's start (any-4 on #2410 and #2383, any-6 on #2470). */
export async function whenFree(send) {
  for (let tries = 1; ; tries++) {
    const answer = await send();
    const error = answer.body?.error;
    if (answer.status !== 409 || error?.code !== "home_busy" || error.retryable !== true || tries >= 20) return answer;
    await new Promise((resolve) => setTimeout(resolve, error.retry_after_ms ?? 500));
  }
}

/** `api` (a serve's client), each call sent again through whenFree while the store answers home_busy: what a test uses to
 *  make an agent or start a run, so the store's contention with another write (a runner's commit, a CLI's install) is
 *  never its red. A test that means to read home_busy itself calls `api`, never this. */
export const retried = (api) => (...args) => whenFree(() => api(...args));

/** The runner's poll and the waits it puts between two claims of one run, as startRunner defaults them (runner.ts): a run
 *  whose loop closed itself is claimed again after interruptBackoffMs, one whose parked resume threw after resumeBackoffMs,
 *  one whose stopped end was refused after endRetryBackoffMs (each doubling, the last up to endRetryCapMs). Each is read
 *  from the constant startRunner defaults it to, so a default changed there moves FAST_BEATS with it. */
export const RUNNER_BEAT_DEFAULTS = Object.freeze({ pollMs: RUNNER_POLL_MS, interruptBackoffMs: INTERRUPT_BACKOFF_MS, resumeBackoffMs: RESUME_BACKOFF_MS, endRetryBackoffMs: END_RETRY_BACKOFF_MS, endRetryCapMs: END_RETRY_CAP_MS });

/** `runnerTiming` for a case that counts the runner's beats (runnerBeats, claimsAfterRow) to show a run is not claimed, or
 *  claimed once and never again: those defaults, every one a tenth (a 100 ms poll). The rule is that they scale together.
 *  A count of N beats spans N polls, so it spans a backoff at the faster poll only if that backoff is as much shorter: a
 *  100 ms poll beside the default 5 s resumeBackoffMs would end ten beats inside one backoff, and a claim loop behind it
 *  would pass the case unseen. Scaled together, N beats cover the same backoffs they cover at the defaults, in a tenth of
 *  the time. A case that adds its own timing spreads this first and keeps any poll or backoff it sets to the same rule. */
export const FAST_BEATS = Object.freeze(Object.fromEntries(Object.entries(RUNNER_BEAT_DEFAULTS).map(([key, ms]) => [key, ms / 10])));

/** What run `runId`'s claims did with its command row `rowId`, written once the run had `before` claims: waits until the
 *  row is answered and the run let go, or the run was claimed 3 times since (a claim loop), then for `polls` more of the
 *  runner's polls (`beats`, its poll and renewal count) with the same stop. Counted in claims and polls, never by the
 *  clock: the claims since, the row, and the run as it then reads. Its runner's timing is FAST_BEATS (or the defaults), so
 *  the polls span every backoff a second claim could wait out. */
export async function claimsAfterRow(store, runId, rowId, before, beats, polls = 10) {
  const since = async () => (await store.runAttempts.forRun(runId)).length - before;
  const rowNow = async () => (await store.commands(runId, rowId - 1)).find((row) => row.id === rowId);
  const answered = async () => (await rowNow())?.takenAt != null && (await store.runs.get(runId))?.runner === null;
  while (!(await answered()) && (await since()) < 3) await new Promise((resolve) => setTimeout(resolve, 50));
  const from = beats();
  while (beats() < from + polls && (await since()) < 3) await new Promise((resolve) => setTimeout(resolve, 50));
  return { claims: await since(), row: await rowNow(), run: await store.runs.get(runId) };
}

/** Apply timeline pages from `after` the way a client must (drop, then upsert), until the run's status is in `until`: an end
 *  once its page is final, any other status on the first page that leaves no change behind it. `done(rows, page)`
 *  may be async. Keep reading until it returns true, since the status can arrive before the rows or other state
 *  the case waits for. */
export async function follow(api, runId, until, { after = 0, deadlineMs = 30_000, done = () => true } = {}) {
  const view = new Map();
  const pages = [];
  const end = Date.now() + deadlineMs;
  const rowsNow = () => [...view.values()].sort((a, b) => a.seq - b.seq);
  for (;;) {
    const { status, body: page } = await api("GET", `/runs/${runId}/timeline?${new URLSearchParams({ ...(after ? { after: String(after) } : {}), wait_ms: "2000" })}`);
    // A poll the server shed while its loop was behind (load-shed.ts) read nothing: wait what it named, as a client does.
    if (status === 503 && page?.error?.details?.reason === "loop_behind" && Date.now() + page.error.retry_after_ms < end) {
      await new Promise((resolve) => setTimeout(resolve, page.error.retry_after_ms));
      continue;
    }
    assert.equal(status, 200, JSON.stringify(page));
    pages.push(page);
    if (page.reset) view.clear();
    for (const id of page.drop) view.delete(id);
    for (const row of page.rows) view.set(row.id, row);
    after = page.next_after;
    // A page's status and its rows are read together, so a page with no more to come has every row up to that status.
    const settled = ["completed", "failed", "cancelled"].includes(page.status) ? page.final : !page.has_more;
    if (until.includes(page.status) && settled && await done(rowsNow(), page)) break;
    // A final page answers immediately even with wait_ms. Pause before polling it again.
    if (page.final) await delay(Math.min(50, Math.max(0, end - Date.now())));
    assert.ok(Date.now() < end, `the run did not reach ${until.join("|")}${until.includes(page.status) && settled ? " with the rows the case waits on" : ""}: last ${page.status}/${page.state}`);
  }
  return { rows: rowsNow(), pages, after, last: pages.at(-1) };
}

/** An OpenAI Responses endpoint on loopback: every turn answers `text` and reports `tokens` input and output tokens.
 *  `asked` lists every request's method and path, `bodies` each POST's JSON body, `models` the model each asked for,
 *  `authorizations` each POST's authorization header.
 *  `incomplete`: each answer stops at its length instead (response.incomplete, max_output_tokens: pi's stopReason "length"). */
export async function responsesEndpoint(t, text, tokens, { incomplete = false, replies = [], wait } = {}) {
  const asked = [];
  const bodies = [];
  const models = [];
  const authorizations = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    asked.push(`${req.method} ${req.url}`);
    if (req.method === "POST") authorizations.push(req.headers.authorization ?? null);
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      if (req.method === "POST") bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"));
      if (req.method === "POST") models.push(bodies.at(-1)?.model);
      if (wait && req.method === "POST") await wait(bodies.length);
      // `replies` answers the requests in turn ({ text, incomplete } each); past them, `text` and `incomplete` answer. An
      // `incomplete` that is a string is the provider's reason (content_filter); true, the output limit's.
      const { text: said = text, incomplete: cut = incomplete } = replies[bodies.length - 1] ?? {};
      const item = { type: "message", id: "msg_1", role: "assistant", status: cut ? "incomplete" : "completed", content: [{ type: "output_text", text: said, annotations: [] }] };
      const usage = { input_tokens: tokens, output_tokens: tokens, total_tokens: 2 * tokens };
      const end = cut
        ? { type: "response.incomplete", response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: typeof cut === "string" ? cut : "max_output_tokens" }, output: [item], usage } }
        : { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage } };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: said },
        { type: "response.output_item.done", output_index: 0, item },
        end,
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, asked, bodies, models, authorizations };
}

/** Sets `vars` in this process's environment, which a server's runs inherit, for test `t`; the rest of `names` unset. */
export function withEnv(t, vars, names = Object.keys(vars)) {
  const all = [...new Set([...names, ...Object.keys(vars)])];
  const saved = Object.fromEntries(all.map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value); });
  for (const name of all) delete process.env[name];
  Object.assign(process.env, vars);
}

/** One raw request to the server on `port` (Host 127.0.0.1:port unless given): status, headers, text and parsed JSON. */
export function call(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  const sent = Object.fromEntries(Object.entries({ host: `127.0.0.1:${port}`, ...headers }).filter(([, value]) => value !== undefined));
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: sent }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.once("error", (error) => reject(Object.assign(error, { message: `${error.message} on ${method} ${path} (a reused socket: ${req.reusedSocket})` })));
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}

/** The Cookie header for the cookies an answer set. */
export const cookieOf = (res) => (res.headers["set-cookie"] ?? []).map((line) => line.split(";")[0]).join("; ");
/** The cookies a browser holds at `host` (`name:port`): the same sessions, each http per-port cookie (`agentrun-<port>…`)
 *  named for the port it opened there, as a sign-in through that port (a tunnel) sets them (page.ts). */
export const cookieAt = (cookie, host) => {
  const port = /:(\d+)$/.exec(host)?.[1];
  return port ? cookie.replace(/(^|; )agentrun-\d+(-session)?=/g, `$1agentrun-${port}$2=`) : cookie;
};

/** Whether the server took run `runId` back: its row's claim is the server's, and its WAL is checkpointed. */
function takenBack(data, runId) {
  let holder;
  try {
    const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 1_000 });
    try {
      holder = db.prepare("SELECT claim_holder FROM runs WHERE id = ?").get(runId)?.claim_holder;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
  if (holder !== "server") return false;
  // Its size read once: a checkpoint may remove the WAL between two looks.
  try {
    return statSync(join(runDir(data, runId), "store", "run.sqlite-wal")).size === 0;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

/** Once the process that held run `runId` (its row's holder) has exited and the server took the run back: only then is
 *  the run's store free to read. A paused run's process marks itself released (sleeping) before it closes its store and
 *  exits, so its status is not that signal; the process gone is, as it is for the server (runs.ts, a run no longer live). */
export async function letGo(data, runId, { deadlineMs = 20_000 } = {}) {
  let pid;
  let gone;
  for (const end = Date.now() + deadlineMs; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const record = runRecordOf(data, runId);
    // The last process its row named: a take-back names the server in its place.
    pid = record.holder?.pid ?? pid;
    // A live server's take-back done (the claim is the server's, its WAL checkpointed), so a reader of its store meets no
    // lock; with no server to take it back (one killed), 5 s after its process went.
    if (takenBack(data, runId)) return;
    if (Number.isInteger(pid) && !processAlive(pid)) {
      gone ??= Date.now();
      if (Date.now() - gone > 5_000) return;
    }
    assert.ok(Date.now() < end, `the run's process did not exit: ${JSON.stringify(record)}`);
  }
}

/** Run `runId`'s folder on the disk of data directory `data`: `<data>/disk/agents/<agent>/runs/<run>`, its agent read from
 *  the run's row in store.sqlite (read-only). A run the store does not know yet gets a folder no run has. */
export function runDir(data, runId) {
  let agent;
  try {
    const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
    try {
      agent = db.prepare("SELECT agent_id FROM runs WHERE id = ?").get(runId)?.agent_id;
    } finally {
      db.close();
    }
  } catch {}
  const folder = agent === undefined ? "unknown-agent" : `${agent.toLowerCase()}-${createHash("sha256").update(agent, "utf8").digest("hex").slice(0, 16)}`;
  return join(data, "disk", "agents", folder, "runs", runId);
}

/** Run `runId`'s scratch folder in data directory `data`, where a CLI harness's process works on the runner:
 *  `<data>/scratch/<agent>/<run>` (workspace/paths.ts scratchFolder), its agent's folder name as runDir finds it. */
export function scratchDir(data, runId) {
  return join(data, "scratch", basename(dirname(dirname(runDir(data, runId)))), runId);
}

/** The run folders' names on the disk of data directory `data`, across its agents' folders. */
export function runIds(data) {
  const agents = join(data, "disk", "agents");
  return (existsSync(agents) ? readdirSync(agents) : []).flatMap((agent) => (existsSync(join(agents, agent, "runs")) ? readdirSync(join(agents, agent, "runs")) : [])).sort();
}

/** Each agent's runs/ folder on the disk of data directory `data`. */
export function runsFolders(data) {
  const agents = join(data, "disk", "agents");
  return (existsSync(agents) ? readdirSync(agents) : []).map((agent) => join(agents, agent, "runs")).filter((folder) => existsSync(folder));
}

/** What a faux process noted in `file` as JSON (a held process's pid and where it held): null while the file does not
 *  exist, and while its JSON is not all in (an empty or partial read: a note being written), so a poll goes on. The faux
 *  processes write each note whole (writeWhole); this is the test's side of the same race. `read`: how the file is read
 *  (a test's stub). */
export async function jsonIn(file, read = (path) => readFile(path, "utf8")) {
  const text = await read(file).catch(() => null);
  if (text === null || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `file`'s JSON once a faux process has noted it (jsonIn), polled every 50 ms; fails saying `reaching` after `ms`. */
export async function writtenJson(file, reaching, { ms = 55_000, read } = {}) {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const value = await jsonIn(file, read);
    if (value !== null) return value;
    assert.ok(Date.now() < end, reaching);
  }
}

/** The server's log from now until the test ends: every line written to this process's stderr, where a run's harness
 *  lines go on the runner (adapters.ts harnessLog), runs having no process or process.log of their own. `text()` reads
 *  what was written so far. */
export function serverLog(t) {
  const chunks = [];
  const write = process.stderr.write;
  process.stderr.write = function (chunk, ...rest) {
    chunks.push(String(chunk));
    return write.call(process.stderr, chunk, ...rest);
  };
  t.after(() => void (process.stderr.write = write));
  return { text: () => chunks.join("") };
}

/** Run `runId`'s launch body as the store keeps it (run_launch.body): what the server resolved for the run before it
 *  existed (its first input, cap, the tools' plane, ...), the per-run serve.json of before the one store. */
export function launchOf(data, runId) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    const row = db.prepare("SELECT body FROM run_launch WHERE run_id = ?").get(runId);
    return row ? JSON.parse(String(row.body)) : undefined;
  } finally {
    db.close();
  }
}
