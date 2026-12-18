// No process of the server's user can read a secret the server holds: started by its launcher with every secret set,
// neither the server nor a run's process has one in its environment or command line, none holds the launcher's pipe,
// and no pipe any of them holds has a secret left in it. A run's process still gets its own secrets, over its pipe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SECRET_NAMES } from "../dist/secrets.js";
import { PROVIDER_KEYS } from "../dist/model.js";
import { keyShaped } from "../dist/secret-cut.js";
import { BOX_IDS } from "../dist/place-offers.js";
import { providerOptions } from "../dist/computer-keys.js";
import { computerProviderMakers } from "../dist/workspace/computer-providers.js";
import { toolKeysOverStore } from "../dist/tool-keys-store.js";
import { ARCHIL_API_KEY_ENV, archilKeyEnv } from "../dist/workspace/archil-key.js";
import { ARCHIL_CONTROL_URLS } from "../dist/workspace/archil-mount-credential.js";
import { PROVIDERS as COMPUTER_PROVIDERS } from "@parcha/agentrun-computer";
import { openSqliteStore } from "../dist/store/index.js";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { processAlive } from "@parcha/agentrun-kernel/host";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, answerFlow, client, FAUX, flowAgent, follow, EMAIL_HOOK_URL, LAUNCH_HOOK_URL, launchHookCanary, linkHarnesses, relaySigningCanary, printed, responsesEndpoint, runDir, scratch, WEBHOOK_URL } from "./support.mjs";
import { client as pgClient, PG_URL, postgresOnly } from "./store-target.mjs";
import { CANARY as JEV_CANARY } from "./fixtures/faux-jev.mjs";
import { CANARY as PARALLEL_CANARY } from "./fixtures/faux-parallel.mjs";
import { startFakeComposio } from "./fixtures/fake-composio.mjs";
import { HOLD_ENV } from "./fixtures/faux-mcp.mjs";
import { reported } from "./fixtures/custody-report.mjs";
import { copyStandInSync } from "../../run-adapters-codex/test/stand-in.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { stranger } from "./fixtures/stranger.mjs";
// A run's served answer has no held secret in it, so what a custody run's process reported is read as it wrote it
// (fixtures/custody-report.mjs), never from the answer.
process.env.CUSTODY_REPORT_DIR ??= mkdtempSync(join(tmpdir(), "custody-reports-"));

const LAUNCHER = new URL("../launcher/agentrun-serve", import.meta.url).pathname;
const CUSTODY = new URL("./fixtures/faux-custody.mjs", import.meta.url).pathname;
const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const CONFINED = existsSync("/usr/bin/setpriv");
/** Every box's keys, read from the descriptors of the providers that are boxes (place-offers.ts BOX_IDS): each key its
 *  descriptor declares that is named like a key (not DAYTONA_API_URL or FLY_APP), which only its computer provider reads. */
const BOX_KEYS = BOX_IDS.flatMap((id) => COMPUTER_PROVIDERS.find((entry) => entry.id === id).keys.map((key) => key.name)).filter(keyShaped);
/** The server's own: its tokens (the token and the token list), the seal key its tool keys are kept under, the key it
 *  signs its proofs to its runners with, and the boxes' keys. */
const SERVER_ONLY = ["AGENTRUN_TOKEN", "AGENTRUN_TOKENS", "AGENTRUN_API_KEY", "AGENTRUN_SEAL_KEY", "AGENTRUN_STORE_URL", "AGENTRUN_RELAY_SIGNING_KEY", ...BOX_KEYS];
/** Every secret serve and a run's process read: each must be on the launcher's list. */
/** The decision keys: held by the server like the rest, and handed to a workflow run's process only on its decision
 *  descriptor, for its decision provider (decisions.ts), never with the run's secrets. */
const DECISION_KEYS = ["TYPESAFE_API_KEY", "PARALLEL_API_KEY"];
/** The tool keys on the pipe: a run's process gets one only when its revision names a tool the key unlocks (the monid
 *  tools, `browser`). Browserbase's project id is a field of its key, and goes with it; Kernel's key unlocks `browser`
 *  too, the run's plane picking the vendor. */
const BROWSERBASE = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID"];
const BROWSER = [...BROWSERBASE, "KERNEL_API_KEY"];
const TOOL_KEYS = ["FIRECRAWL_API_KEY", "MONID_API_KEY", "FAL_KEY", ...BROWSER];
/** A harness's own key (harness-table.ts ownKeys): handed to that harness's runs alone, never another's. */
const OWN_KEYS = ["CURSOR_API_KEY"];
/** The model keys: every key of pi-ai's providers and the gateway's. A run's process gets those its model needs and no
 *  other: a pi run its model's provider's (per tier), or the gateway's behind AGENT_MODEL_BASE_URL; codex OpenAI's, or
 *  the gateway's; claude-agent Anthropic's. TypeSafe's is a decision key, never on the pipe. */
const MODEL_KEYS = [...new Set([...Object.values(PROVIDER_KEYS).flat(), "AGENT_MODEL_API_KEY"])].filter((name) => !DECISION_KEYS.includes(name));
/** Amazon Bedrock's keys, which pi-ai's table of keys by provider leaves out as ambient: its request reads them itself. */
const BEDROCK = ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
/** The keys the runtime catalog reads: pi-ai's built-ins and serve's local providers. Ask pi-ai's own table
 *  (findEnvKeys, with every name set) and each provider's auth context with none set. */
async function piAiKeys() {
  const { findEnvKeys } = await import("@earendil-works/pi-ai/compat");
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const { withLocalModels } = await import("../dist/local-models.js");
  const every = new Proxy({}, { get: () => "set" });
  const out = {};
  for (const { id } of withLocalModels(builtinModels()).getProviders()) {
    const asked = new Set();
    await withLocalModels(builtinModels({ authContext: { env: async (name) => void asked.add(name), fileExists: async () => false } })).getAuth(id);
    out[id] = { table: findEnvKeys(id, every) ?? [], asked: [...asked] };
  }
  return out;
}
const READ = [...SERVER_ONLY, "AGENT_MODEL_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "BROWSERBASE_API_KEY", "OPENROUTER_API_KEY", "MONID_API_KEY", ...DECISION_KEYS];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

/** Every process of this user but this test's own: its pid, session, and what /proc shows of it. */
function processes() {
  const out = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    if (Number(pid) === process.pid) continue;
    const status = read(`/proc/${pid}/status`)?.toString();
    if (!status || /^Uid:\s+(\d+)/m.exec(status)?.[1] !== String(process.getuid())) continue;
    const stat = read(`/proc/${pid}/stat`)?.toString() ?? "";
    const session = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
    out.push({ pid: Number(pid), session, environ: read(`/proc/${pid}/environ`) ?? Buffer.alloc(0), cmdline: read(`/proc/${pid}/cmdline`) ?? Buffer.alloc(0) });
  }
  return out;
}

/** What each descriptor of `pid` points at, and what any pipe of it has unread (read without blocking). A pipe whose two
 *  ends `pid` holds both is its event loop's own (a wake-up, or libuv's signal lock once it has a child to reap): no other
 *  process writes it, and a read takes the byte the loop waits on, which leaves the process blocked for good. */
function descriptors(pid) {
  const out = [];
  let fds = [];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return out;
  }
  const targets = new Map();
  for (const fd of fds) {
    try {
      targets.set(fd, readlinkSync(`/proc/${pid}/fd/${fd}`));
    } catch {}
  }
  // A descriptor's access mode is the low two bits of its octal flags: 0 read, 1 write.
  const writes = (fd) => (Number.parseInt(/^flags:\s+([0-7]+)/m.exec(read(`/proc/${pid}/fdinfo/${fd}`)?.toString() ?? "")?.[1] ?? "0", 8) & 3) === 1;
  const pipes = [...targets].filter(([, target]) => target.startsWith("pipe:"));
  const written = new Set(pipes.filter(([fd]) => writes(fd)).map(([, target]) => target));
  const own = new Set(pipes.filter(([fd, target]) => !writes(fd) && written.has(target)).map(([, target]) => target));
  for (const [fd, target] of targets) {
    let unread = Buffer.alloc(0);
    if ((target.startsWith("pipe:") && !own.has(target)) || target.endsWith(" (deleted)")) {
      try {
        const own = openSync(`/proc/${pid}/fd/${fd}`, constants.O_RDONLY | constants.O_NONBLOCK);
        const chunks = [];
        for (const chunk = Buffer.alloc(65_536); ; ) {
          let got = 0;
          try {
            got = readSync(own, chunk, 0, chunk.length, null);
          } catch {
            break;
          }
          if (got === 0) break;
          chunks.push(Buffer.from(chunk.subarray(0, got)));
        }
        closeSync(own);
        unread = Buffer.concat(chunks);
      } catch {}
    }
    out.push({ fd: Number(fd), target, unread });
  }
  return out;
}

/** A canary for every secret this test expects the launcher to name, checked against its list. */
function canaries() {
  for (const name of READ) assert.ok(SECRET_NAMES.includes(name), `${name} is on the launcher's list of secrets`);
  // Each its own. The tokens' are the API's, 32 characters or more.
  const canary = `nak-${process.pid}-${Date.now().toString(36)}`;
  // The seal key's must be a key the server takes (43 base64url characters: it never starts on a bad one), and is still a
  // canary: the canary is base64url, padded to a key's length. The launch hook's is a whsec_ one holding its canary.
  // The relay signing key's is an Ed25519 PEM led by its canary. The secret hook's is left out: with its URL it refuses a
  // start beside OP_SERVICE_ACCOUNT_TOKEN, and without it is refused alone; its own start is the test after Archil's.
  const sealKey = (value) => (assert.ok(value.length <= 43, value), value.padEnd(43, "k"));
  return { canary, secrets: Object.fromEntries([...new Set([...READ, ...SECRET_NAMES])].filter((name) => name !== "AGENTRUN_SECRET_HOOK_SECRET").map((name, i) => [name, name === "AGENTRUN_TOKEN" ? `${canary}-${name}` : name === "AGENTRUN_TOKENS" ? `rotation:${canary}-${name}` : name === "AGENTRUN_SEAL_KEY" ? sealKey(`${canary}-${i}`) : name === "AGENTRUN_LAUNCH_HOOK_SECRET" || name === "AGENTRUN_EMAIL_HOOK_SECRET" || name === "AGENTRUN_WEBHOOK_SECRET" ? launchHookCanary(`${canary}-${i}`) : name === "AGENTRUN_RELAY_SIGNING_KEY" ? relaySigningCanary(`${canary}-${i}`) : `${canary}-${i}`])) };
}

/** The server, started by its launcher in a session of its own, with `env` (its secrets among it) in its environment.
 *  `args` are the server's, or, as a function of its data directory, the launcher's own (`-- COMMAND ...`). `ready`: the
 *  line its output says it is up with (a server's address; a command that serves none, its own line, and no `api`). */
async function launched(t, env, args = ["--faux", CUSTODY], { ready = /^AGENTRUN_BASE_URL=\S+$/m, into } = {}) {
  // Its own directory, gone only once every process under the launcher is (below): a harness's CLI starts a session
  // of its own, which a kill of the launcher's group does not reach, and it may still be writing there.
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-serve-"));
  const data = join(dir, "agents");
  // Its data holds Claude Code as a first use installs it: no test downloads it.
  await linkHarnesses(data);
  // The launcher's own temporary directory, where its FIFO is made: the test's, so it can see that nothing is left.
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  // The seal key the launcher makes when none is given goes in the test's own config directory, never the user's. The
  // launch hook's secret takes its URL beside it.
  const hook = { ...(env.AGENTRUN_LAUNCH_HOOK_SECRET ? LAUNCH_HOOK_URL : {}), ...(env.AGENTRUN_EMAIL_HOOK_SECRET ? EMAIL_HOOK_URL : {}), ...(env.AGENTRUN_WEBHOOK_SECRET ? WEBHOOK_URL : {}) };
  const child = spawn(LAUNCHER, typeof args === "function" ? await args(data) : ["--data", data, "--port", "0", ...args], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), ...hook, ...env, TMPDIR: tmp } });
  // Whether the launcher's pid is still its own: once it exits and Node reaps it, that number, and so its group's id, can
  // be given to another process (on this box the PIDs wrap in minutes under test load, so another lane's), and a kill of
  // it or of the group, or a walk from it, would reach that process. Each is done only while it is alive.
  let alive = true;
  child.once("exit", () => {
    alive = false;
  });
  // Launches that write into this one's data (`into` it): each stopped before this one's directory goes. A test's after
  // hooks run in the order they were made, so this one's would otherwise remove its data under a launch made later
  // that is still writing there.
  const writers = [];
  let stopped;
  const stop = () => (stopped ??= (async () => {
    // Each writer's end awaited, never let stop this one's: what a writer's teardown threw is thrown after this one's
    // kill, and its directory is kept then, for a writer that could not be stopped may still write there.
    const ended = await Promise.allSettled(writers.map((writer) => writer()));
    const failed = ended.find((one) => one.status === "rejected");
    // Every process under the launcher, found before it goes (its children then belong to init), killed, and waited for.
    // Read and signalled in one turn of the event loop, so the launcher is not reaped between the check and the kill.
    const tree = new Set(alive ? treeOf(child.pid) : []);
    for (let round = 0; round < 2; round++) {
      for (const pid of [...tree]) for (const under of treeOf(pid)) tree.add(under);
      if (alive) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      for (const pid of tree) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    // The launcher is waited for by its exit (alive), never by its number, which another process may hold once reaped.
    for (const end = Date.now() + 10_000; [...tree].some((pid) => (pid === child.pid ? alive : processAlive(pid))); await sleep(50)) {
      if (Date.now() > end) throw new Error(`still running after the test: ${[...tree].filter((pid) => processAlive(pid)).map((pid) => `${pid} ${read(`/proc/${pid}/cmdline`)?.toString().replaceAll("\0", " ").slice(0, 80)}`).join("; ")}`);
    }
    if (failed) throw failed.reason;
    await rm(dir, { recursive: true, force: true });
  })());
  t.after(stop);
  into?.writers.push(stop);
  const out = await printed(child, ready);
  assert.deepEqual(readdirSync(tmp), [], "the launcher's FIFO and its directory are gone");
  const base = /AGENTRUN_BASE_URL=(\S+)/.exec(out)?.[1];
  return { root: child.pid, child, data, writers, api: base === undefined ? undefined : client(base, env.AGENTRUN_TOKEN), output: () => out };
}

/** `root` and every process under it (a harness's CLI may start a session of its own, so not by session). */
function treeOf(root) {
  const out = new Set([root]);
  for (const queue = [root]; queue.length; ) {
    const pid = queue.shift();
    let tasks = [];
    try {
      tasks = readdirSync(`/proc/${pid}/task`);
    } catch {}
    for (const task of tasks) {
      for (const child of (read(`/proc/${pid}/task/${task}/children`)?.toString() ?? "").split(" ").filter(Boolean).map(Number)) {
        if (!out.has(child)) out.add(child), queue.push(child);
      }
    }
  }
  return out;
}

/** No process of this user holds a canary in its environment or command line; none under `root` (the launcher's, now
 *  the server's) holds the launcher's pipe or a pipe with a canary unread. Answers those processes' command lines. */
function noSecretAnywhere(root, ...canaries) {
  const all = processes();
  const tree = treeOf(root);
  const ours = all.filter((p) => tree.has(p.pid));
  for (const p of all) {
    for (const canary of canaries) {
      assert.ok(!p.environ.includes(canary), `pid ${p.pid}'s environment holds a secret: ${p.cmdline.toString().replaceAll("\0", " ").slice(0, 120)}`);
      assert.ok(!p.cmdline.includes(canary), `pid ${p.pid}'s command line holds a secret`);
    }
  }
  for (const p of ours) {
    for (const { fd, target, unread } of descriptors(p.pid)) {
      assert.ok(!/agentrun-serve\.[^/]+\/secrets/.test(target), `pid ${p.pid} still holds the launcher's pipe on fd ${fd}`);
      for (const canary of canaries) assert.ok(!unread.includes(canary), `pid ${p.pid}'s fd ${fd} (${target}) has a secret unread`);
    }
  }
  return ours.map((p) => p.cmdline.toString().replaceAll("\0", " "));
}

// The launcher's custody: the secrets reach the server over a pipe, so none is in the environment or command line of any
// process of the user, the launcher's pipe is closed, and no pipe holds one unread. The runner is beside the server, and a run
// going is a process of its own under it (its keys come over a descriptor, never its environment: run-custody.test.mjs), so
// the run's process is read too while the processes are read.
test("started by its launcher, no process of its user holds a secret in its environment, command line or a pipe, a run going included", { timeout: 120_000 }, async (t) => {
  const { canary, secrets } = canaries();
  // Without the store URL, which names a Postgres store (its own case, below).
  const { root, api } = await launched(t, { ...secrets, AGENTRUN_STORE_URL: undefined, LC_ALL: "C.UTF-8" });
  // The launcher counts bytes in the C locale, for its own shell only: the server gets the caller's locale back.
  assert.ok(read(`/proc/${root}/environ`).toString().split("\0").includes("LC_ALL=C.UTF-8"), "the server keeps the caller's LC_ALL");
  assert.equal((await api("POST", "/agents", { definition: { id: "custody", version: 1, name: "custody", instructions: "Answer.", skills: [], tools: [], model: "openai/gpt-6.1-sol" } })).status, 201);
  // Read while the run's turn is held open (the faux model holds "Hold." until it is stopped): a process that held a
  // secret only during a turn is still there to read.
  const { body: run } = await api("POST", "/agents/custody/runs", { input: { content: "Hold." } });
  await follow(api, run.run_id, ["working"]);
  const seen = noSecretAnywhere(root, canary);
  assert.ok(seen.length >= 1, `the server (with its runner) is found: ${seen.map((c) => c.slice(0, 60)).join(" | ")}`);
  assert.equal((await api("POST", `/runs/${run.run_id}/cancel`)).status < 300, true, "the held run is cancelled");
  await follow(api, run.run_id, ["cancelled", "stopped", "failed", "completed"]);
  // And once it ended: nothing it started left a secret behind.
  noSecretAnywhere(root, canary);
});

/** The account keys serve reads for its computer providers and for Archil, by the modules that name them: each key a
 *  computer descriptor declares that is named like a key (not DAYTONA_API_URL or ORGO_WORKSPACE_ID), and Archil's. */
const ACCOUNT_KEYS = [...new Set([...COMPUTER_PROVIDERS.flatMap((provider) => provider.keys.map((key) => key.name)).filter(keyShaped), ARCHIL_API_KEY_ENV, ...Object.keys(ARCHIL_CONTROL_URLS).map(archilKeyEnv)])];

// The boxes' keys are read from the descriptors, so a change to which providers are boxes could shrink them unseen:
// Daytona's and Modal's, the boxes the hand list named before, stay among them.
test("the boxes' keys read from the descriptors hold Daytona's and both of Modal's", () => {
  for (const name of ["DAYTONA_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]) assert.ok(BOX_KEYS.includes(name), `${name} is a box's key: ${BOX_KEYS.join(", ")}`);
});

// A key the launcher does not name stays in the server's environment, where any process of its user reads it and any
// child spawned with process.env inherits it: every account key serve reads is on the list, and only the server's and the
// runner's own code reads one, so no run is handed one: a browser vendor's (Browserbase's, Kernel's) neither, since the
// runner opens the run's browser on it (runner/plane-browser.ts).
test("every computer provider's key and Archil's account key is on the launcher's list, and no run is handed one, a browser vendor's included", async (t) => {
  const { RUN_SECRETS } = await import("../dist/run-secrets.js");
  for (const name of ACCOUNT_KEYS) assert.ok(SECRET_NAMES.includes(name), `${name} is on the launcher's list of secrets`);
  const serverOnly = ACCOUNT_KEYS;
  for (const name of serverOnly) assert.ok(!RUN_SECRETS.includes(name), `${name} is the server's own: no run is handed it`);
  // A run's environment as its claim builds it, with every account key both saved in the store and in the runner's own
  // environment, for a run that binds the browser tool: it gets no account key, the browser vendor's included.
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const { putSealedKey } = await import("../dist/server-keys.js");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "account-keys-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const sealKey = randomBytes(32);
  const valueOf = (name) => `not-a-secret-${name.toLowerCase()}`;
  for (const name of ACCOUNT_KEYS) await putSealedKey(store, sealKey, name, valueOf(name));
  const env = await claimSecrets({ store, sealKey, env: Object.fromEntries(ACCOUNT_KEYS.map((name) => [name, valueOf(name)])) }, { kind: "agentic", body: { tools: ["browser"] } }, {});
  for (const name of serverOnly) {
    assert.equal(env[name], undefined, `a run's environment has no ${name}`);
    assert.ok(!Object.values(env).includes(valueOf(name)), `no value in a run's environment is ${name}'s`);
  }
});

// A provider's URL (CLOUDFLARE_RELAY_URL, DAYTONA_API_URL) is not named like a key, so it is on no list of secrets: it stays
// where the server was started and a run's process may read it. So it must hold no credential: the provider serve makes
// from it refuses one with a user or password, a query or a fragment, or plain http, and its words never echo one.
test("a computer provider's URL holds no credential: serve's maker refuses one with a user, a password, a query or a fragment, and its words name the origin alone", async () => {
  const makers = computerProviderMakers({ env: {} });
  const urls = COMPUTER_PROVIDERS.flatMap((entry) => entry.keys.filter((key) => /_URL$/.test(key.name) && !keyShaped(key.name)).map((key) => ({ entry, key })));
  assert.ok(urls.some(({ key }) => key.name === "CLOUDFLARE_RELAY_URL"), `the Cloudflare relay's URL is one: ${urls.map(({ key }) => key.name).join(", ")}`);
  for (const { entry, key } of urls) {
    // Its required keys, and the URL.
    const made = (url) => {
      const keys = Object.fromEntries(entry.keys.filter((one) => one.required || one.name === key.name).map((one) => [one.name, one.name === key.name ? url : "fake-test-key"]));
      const options = providerOptions(entry.id, keys);
      assert.ok(options.ok, `${entry.id}: ${JSON.stringify(options)}`);
      return makers[entry.id](options.options, {});
    };
    await made("https://relay.example.com");
    // A user and password set on the URL at run time, as the repo's other credential URLs in tests are.
    const login = new URL("https://relay.example.com");
    login.username = "user";
    login.password = "not-a-secret";
    for (const url of [login.href, "https://relay.example.com/?token=not-a-secret-q", "https://relay.example.com/#not-a-secret-f", "http://relay.example.com"]) {
      await assert.rejects(made(url), (error) => {
        assert.match(error.message, /takes no user or password|takes no query or fragment|must be https/, `${key.name}=${url}`);
        assert.ok(!/not-a-secret/.test(error.message), `${key.name}: the words echo no credential: ${error.message}`);
        return true;
      }, `${key.name}=${url} is refused`);
    }
  }
});

// Started by its launcher with every account key set (Archil's and each computer provider's), the server holds none in its
// environment, and still reads each where it was started: Archil's settings say `source: "env"`.
test("started by its launcher with every computer provider's key and ARCHIL_API_KEY set, none is in the server's environment, and Archil still reads its key from where it started", { timeout: 120_000 }, async (t) => {
  // Under --faux, as this file's other launcher starts are: the launcher's hand-over is the same, and the server reaches
  // no vendor. Archil's routes are not faux, so they read the account key as a real start does. Settings → Computers is
  // faux's under --faux, so its reader (the same withSecrets(process.env, "own") as Archil's) is not checked here.
  const canary = `nak-${process.pid}-${Date.now().toString(36)}`;
  const keys = Object.fromEntries(ACCOUNT_KEYS.map((name) => [name, `${canary}-${name}`]));
  const { root, api } = await launched(t, { AGENTRUN_TOKEN: `${canary}-AGENTRUN_TOKEN-${"t".repeat(16)}`, AGENTRUN_STORE_URL: undefined, ...keys });
  const environ = read(`/proc/${root}/environ`).toString().split("\0");
  for (const name of ACCOUNT_KEYS) assert.ok(!environ.some((entry) => entry.startsWith(`${name}=`)), `no ${name} in the server's environment`);
  noSecretAnywhere(root, canary);
  const archil = await api("GET", "/workspace/archil");
  assert.equal(archil.status, 200);
  assert.deepEqual([archil.body.secret.set, archil.body.secret.source], [true, "env"], "Archil reads the account key the server was started with");
});

test("started by its launcher with the secret hook set, its secret is in no process's environment or command line, and the hook's mode is on", { timeout: 120_000 }, async (t) => {
  const canary = `nak-${process.pid}-${Date.now().toString(36)}`;
  const { root, api } = await launched(t, { AGENTRUN_TOKEN: `${canary}-AGENTRUN_TOKEN-${"t".repeat(16)}`, AGENTRUN_STORE_URL: undefined, OP_SERVICE_ACCOUNT_TOKEN: undefined, AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: launchHookCanary(`${canary}-hook`) });
  const environ = read(`/proc/${root}/environ`).toString().split("\0");
  assert.ok(!environ.some((entry) => entry.startsWith("AGENTRUN_SECRET_HOOK_SECRET=")), "no hook secret in the server's environment");
  noSecretAnywhere(root, canary);
  // The server read it where the launcher handed it: Settings lists the 1Password connection as the host's.
  const row = (await api("GET", "/settings/tool-keys")).body.keys.find((key) => key.id === "onepassword");
  assert.equal(row.fields[0].source, "host");
});

// The Composio account key a Composio MCP server saved with api_key_env reads (composio-made.ts COMPOSIO_KEY_ENV): on the
// launcher's list, so neither the server's nor the runner's environment holds it, where a run of the same user would read
// it from /proc; and the server's and the runner's own, so no run's claim hands it to the run, whatever its tools.
for (const keyEnv of ["COMPOSIO_API_KEY", "AGENTRUN_COMPOSIO_API_KEY"]) {
test(`${keyEnv} stays with the server and runner: no run receives either project key`, async (t) => {
  const { RUN_SECRETS } = await import("../dist/run-secrets.js");
  assert.ok(SECRET_NAMES.includes(keyEnv), "COMPOSIO_API_KEY is on the launcher's list of secrets");
  assert.ok(!RUN_SECRETS.includes(keyEnv), "COMPOSIO_API_KEY is the server's and the runner's own: no run is handed it");
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "composio-key-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const value = `not-a-secret-${"composio-account-key-0001"}`;
  for (const tools of [[], ["mcp:mail/add"]]) {
    const env = await claimSecrets({ store, sealKey: randomBytes(32), env: { [keyEnv]: value } }, { kind: "agentic", body: { tools } }, {});
    assert.equal(env[keyEnv], undefined, `a run with tools ${JSON.stringify(tools)} has no COMPOSIO_API_KEY`);
    assert.ok(!Object.values(env).includes(value), `no value in that run's environment is the key`);
  }
});
}

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
/** A hosted API-only install's server, under its launcher: API-only on the faux MCP model, its Composio a fake (the
 *  composioControl and composioMcpOrigin seams, a test's alone, set in the script). It prints its own addresses (Serve.own)
 *  for the runner beside it. */
const COMPOSIO_SERVER = `const { secret } = await import(${JSON.stringify(new URL("../dist/secrets.js", import.meta.url).href)});
const { startServe } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
const [data, control, origin] = process.argv.slice(1);
const server = await startServe({ data, port: 0, token: secret("AGENTRUN_TOKEN"), faux: ${JSON.stringify(FAUX_MCP)}, apiOnly: true, composioControl: { baseUrl: control }, composioMcpOrigin: origin, mcpLoopback: true });
process.stdout.write("AGENTRUN_OWN=" + JSON.stringify(server.own) + "\\nAGENTRUN_BASE_URL=" + server.baseUrl + "\\n");`;
/** Its runner, under a launcher of its own, a process of its own on the same data: each run a process of its own of the
 *  same user (support.mjs startInProcessRunner's childRuns, run-child-host.ts), as AGENTRUN_RUN_USER=same runs them. Its
 *  temporary files go elsewhere than the launcher's directory, which the launch checks is left empty. */
const COMPOSIO_RUNNER = `const [data, origin, own, tmp] = process.argv.slice(1);
process.env.TMPDIR = tmp;
await import(${JSON.stringify(new URL("../dist/secrets.js", import.meta.url).href)});
const { startInProcessRunner } = await import(${JSON.stringify(new URL("./support.mjs", import.meta.url).href)});
await startInProcessRunner(data, { faux: ${JSON.stringify(FAUX_MCP)}, composioMcpOrigin: origin, mcpOwn: JSON.parse(own), childRuns: {} });
process.stdout.write("AGENTRUN_RUNNER_READY\\n");`;

// COMPOSIO_API_KEY off the launcher's list would stay in the server's environment and the runner's, where a run of the
// same user reads /proc/<pid>/environ and takes the account key with no Composio grant. Started as a hosted install runs them, server and runner each under its launcher, a run granted the Composio
// server's tool still reaches Composio with the key, read while its call is held: and the key is in no environment, the
// server's, the runner's or the run's process's, nor any process's command line or pipe.
for (const keyEnv of ["COMPOSIO_API_KEY", "AGENTRUN_COMPOSIO_API_KEY"]) {
test(`started by their launchers, ${keyEnv} reaches Composio but no server, runner or run environment`, { timeout: 180_000 }, async (t) => {
  const canary = `nak-${process.pid}-${Date.now().toString(36)}`;
  const key = `${canary}-${keyEnv}`;
  // An API-only run's Composio user is in the token's namespace, its account one Composio lists under it.
  const user = "agentrun.token.grep-user-alice-0001";
  const account = "ca_alice_gmail_0001";
  const composio = await startFakeComposio({ apiKey: key, toolkits: { gmail: { no_auth: false, tools: [{ slug: "add", name: "Add", description: "Add two numbers." }] } }, mcpAccounts: { [user]: [account] }, accounts: { gmail: [{ status: "ACTIVE", auth_config: "ac_alice_own", id: account, user }] } });
  t.after(() => composio.close());
  const hold = join(await scratch(t), "held");
  const env = { ...Object.fromEntries(SECRET_NAMES.map((name) => [name, undefined])), AGENTRUN_TOKEN: `${canary}-AGENTRUN_TOKEN-${"t".repeat(16)}`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), [keyEnv]: key, AGENTRUN_RUN_USER: "same", [HOLD_ENV]: hold };
  const server = await launched(t, env, (data) => ["--", process.execPath, "--input-type=module", "-e", COMPOSIO_SERVER, data, composio.baseUrl, composio.mcpOrigin]);
  const own = /^AGENTRUN_OWN=(.+)$/m.exec(server.output())[1];
  const runner = await launched(t, env, (mine) => {
    const tmp = join(mine, "..", "runs-tmp");
    mkdirSync(tmp);
    return ["--", process.execPath, "--input-type=module", "-e", COMPOSIO_RUNNER, server.data, composio.mcpOrigin, own, tmp];
  }, { ready: /^AGENTRUN_RUNNER_READY$/m, into: server });
  /** The API token's request, never an owner's session (an API-only server has no owner). */
  const token = (method, path, body) => server.api(method, path, body, { authorization: `Bearer ${env.AGENTRUN_TOKEN}` });

  const saved = await token("PUT", "/settings/mcp-servers/mail/composio", { api_key_env: keyEnv, toolkit: "gmail", tools: ["add"], user_id: "per_run" });
  assert.equal(saved.status, 200, `the server's save reads the key it was handed: ${JSON.stringify(saved.body)}`);
  const started = await token("POST", "/runs", {
    external: { source: "backend", kind: "expert", id: "mail-reader", version: 1 },
    definition: { name: "Expert mail-reader", instructions: "Answer.", skills: [], tools: ["mcp:mail/add"], tool_settings: { "mcp:mail/add": { permission: "allow" } }, harness: "pi" },
    input: { content: 'Call mcp__mail__add with {"a":2,"b":3}' },
    mcp_auth: { mail: { composio_user_id: user, connected_account_id: account } },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  // Held once the call's answer is in (the faux model holds its next request): the run's process is there to read.
  for (const end = Date.now() + 90_000; !existsSync(hold); await sleep(100)) {
    const view = (await token("GET", `/runs/${runId}`)).body;
    assert.ok(!["completed", "failed", "cancelled", "stopped"].includes(view.status), `the run ended before its call was answered and held: ${JSON.stringify(view.error ?? view.result)}`);
    assert.ok(Date.now() < end, `the run's call is held: ${view.status}`);
  }
  assert.ok(composio.mcpKeys.length > 0 && composio.mcpKeys.every((sent) => sent === key), `the run's MCP connection reached Composio with the key: ${composio.mcpKeys.length} requests`);

  const child = [...treeOf(runner.root)].find((pid) => read(`/proc/${pid}/cmdline`)?.toString().includes("run-child.js"));
  assert.ok(child, "the run's process is found under the runner");
  const named = (pid) => (read(`/proc/${pid}/environ`)?.toString() ?? "").split("\0").some((entry) => entry.startsWith(`${keyEnv}=`));
  for (const [who, pid] of [["the server", server.root], ["the runner", runner.root], ["the run's process", child]]) assert.equal(named(pid), false, `no ${keyEnv} in ${who}'s environment`);
  noSecretAnywhere(server.root, canary);
  noSecretAnywhere(runner.root, canary);

  assert.ok((await token("POST", `/runs/${runId}/cancel`)).status < 300, "the held run is cancelled");
  await follow(server.api, runId, ["cancelled", "stopped", "failed", "completed"], { deadlineMs: 60_000 });
});
}

// The store URL holds a database password: it reaches the server over the launcher's pipe, so no process of the user holds it in
// its environment or command line, and the store it names opens. On Postgres only (CI's Postgres job, `npm run test:pg`): a role of
// its own with a password of its own (the test database's is a well-known one), a schema of its own, both gone after.
test("started by its launcher with a store URL that holds a database password, no process of its user holds the URL in its environment or command line, and its store opens", { timeout: 120_000, ...postgresOnly("a store URL with a database password") }, async (t) => {
  const suffix = `${process.pid}_${Date.now().toString(36)}`;
  const role = `nak_role_${suffix}`;
  const schema = `nak_store_${suffix}`;
  const password = `nak-store-${process.pid}-${Date.now().toString(36)}-${"p".repeat(16)}`;
  const token = `nak-token-${process.pid}-${"t".repeat(32)}`;
  const admin = await pgClient();
  try {
    const database = (await admin.query("SELECT current_database() AS name")).rows[0].name;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await admin.query(`GRANT CREATE ON DATABASE "${database}" TO ${role}`);
  } finally {
    await admin.end();
  }
  t.after(async () => {
    const cleanup = await pgClient();
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await cleanup.query(`DROP OWNED BY ${role}`);
      await cleanup.query(`DROP ROLE IF EXISTS ${role}`);
    } finally {
      await cleanup.end();
    }
  });
  const url = new URL(PG_URL);
  url.username = role;
  url.password = password;
  const { root, api } = await launched(t, { AGENTRUN_TOKEN: token, AGENTRUN_STORE_URL: url.toString(), AGENTRUN_STORE_SCHEMA: schema });
  assert.equal((await api("POST", "/agents", { definition: { id: "store-url", version: 1, name: "store-url", instructions: "Answer.", skills: [], tools: [], model: "openai/gpt-6.1-sol" } })).status, 201, "its store opens");
  assert.ok(!read(`/proc/${root}/environ`).toString().split("\0").some((entry) => entry.startsWith("AGENTRUN_STORE_URL=")), "no store URL in the server's environment");
  noSecretAnywhere(root, password);
});

/** Model settings a host may hold: none of the test's own reaches a server started by launchedWith. */
const MODEL_SETTINGS = ["AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_PRICE", "ANTHROPIC_BASE_URL", "AGENT_THINKING"];
const CUSTODY_HARNESS = new URL("./fixtures/faux-custody-harness.mjs", import.meta.url).pathname;
/** The server under its launcher, on the faux model for pi and the faux custody harness for claude-agent and codex (each
 *  run answers what its process was handed), with `env` as its only secrets and model settings. */
function launchedWith(t, env) {
  const script = `const { startServe } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
const { secret } = await import(${JSON.stringify(new URL("../dist/secrets.js", import.meta.url).href)});
const server = await startServe({ data: process.argv[1], port: 0, token: secret("AGENTRUN_TOKEN"), faux: ${JSON.stringify(CUSTODY)}, harnessTable: ${JSON.stringify(fauxTable(CUSTODY_HARNESS))} });
process.stdout.write("AGENTRUN_BASE_URL=" + server.baseUrl + "\\n");`;
  const only = { ...Object.fromEntries([...SECRET_NAMES, ...MODEL_SETTINGS].map((name) => [name, undefined])), AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...env };
  return launched(t, only, (data) => ["--", process.execPath, "--input-type=module", "-e", script, data]);
}

test("under its launcher behind a gateway, with OpenAI's key saved in Settings and no AGENT_MODEL, a pi run that names no model runs on the key's default through the gateway, on the gateway's key alone: OpenAI's reaches no request", { timeout: 120_000 }, async (t) => {
  const canary = `not-a-secret-gateway-${process.pid}-${Date.now()}`;
  const endpoint = await responsesEndpoint(t, "42", 10);
  const env = { ...Object.fromEntries([...SECRET_NAMES, ...MODEL_SETTINGS].map((name) => [name, undefined])), AGENTRUN_TOKEN: `${canary}-AGENTRUN_TOKEN`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `${canary}-gateway` };
  // No faux: the run's process chooses its own model, as a real run does.
  const { api } = await launched(t, env, []);
  // OpenAI's key: a save does not check it with its provider (key-check.ts' NOT_CHECKED), so this reaches no network.
  assert.equal((await api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: `${canary}-openai` } })).status, 204);
  assert.equal((await api("POST", "/agents", agent("on-default"))).status, 201);
  const { body: started } = await api("POST", "/agents/on-default/runs", { input: { content: "What is six times seven?" } });
  const { last } = await follow(api, started.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${started.run_id}`)).body.error));
  assert.ok(endpoint.models.length > 0 && endpoint.models.every((model) => model === "openai/gpt-6.1-terra"), `the gateway is asked for the key's default: ${endpoint.models}`);
  assert.ok(endpoint.authorizations.every((sent) => sent === `Bearer ${canary}-gateway`), "on the gateway's key");
  assert.ok(!JSON.stringify(endpoint.bodies).includes(`${canary}-openai`), "OpenAI's key is in no request");
});

test("secretsFor: a tool key's fields only for a revision naming a tool its row unlocks, the tools read as the run's process binds them; every other secret for each", async () => {
  const { RUN_SECRETS, secretsFor } = await import("../dist/run-secrets.js");
  // On no host model: a revision naming no model takes no provider's key (the next test).
  const secretsOf = (rev, rows) => secretsFor(rev, rows, {});
  const revision = (kind, body) => ({ id: "r".repeat(64), agent: "a", parent: null, createdAt: "2026-11-01T00:00:00.000Z", kind, body: { skills: {}, tools: [], ...body } });
  const agentic = (tools) => revision("agentic", { instructions: "Answer.", tools });
  const workflow = (flow, tools = []) => revision("workflow", { workflow: flow, tools });
  const without = (...names) => RUN_SECRETS.filter((name) => !names.includes(name) && !MODEL_KEYS.includes(name) && !OWN_KEYS.includes(name));
  for (const name of [...TOOL_KEYS, ...MODEL_KEYS].filter((one) => !BROWSER.includes(one))) assert.ok(RUN_SECRETS.includes(name), `${name} is among a run's secrets`);
  // A browser vendor's keys are its runner's alone (runner/plane-browser.ts): never a run's, whatever its tools.
  for (const name of BROWSER) assert.ok(!RUN_SECRETS.includes(name), `${name} is no run's secret`);

  // A monid endpoint, or a provider's every endpoint, is unlocked by monid's key (its row's monid:*).
  assert.deepEqual(await secretsOf(agentic(["monid:faux/person/enrich"])), without("FIRECRAWL_API_KEY", "FAL_KEY", ...BROWSER));
  assert.deepEqual(await secretsOf(agentic(["read", "browser"])), without("FIRECRAWL_API_KEY", "MONID_API_KEY", "FAL_KEY"));
  assert.deepEqual(await secretsOf(agentic(["monid:apollo/*", "browser"])), without("FIRECRAWL_API_KEY", "FAL_KEY"));
  // fal's own key (FAL_KEY: a server with no model gateway runs fal on it) only for a revision naming fal.
  assert.deepEqual(await secretsOf(agentic(["read", "fal"])), without("FIRECRAWL_API_KEY", "MONID_API_KEY", ...BROWSER));
  assert.deepEqual(await secretsOf(agentic(["monid.run", "monidx:faux/x"])), without(...TOOL_KEYS), "a name only like monid's unlocks nothing");
  assert.deepEqual(await secretsOf(agentic(["read", "web_fetch", "ask_person"])), without(...TOOL_KEYS.filter((name) => name !== "FIRECRAWL_API_KEY")), "Firecrawl's key for a web tool (its run's Web reads it where its plane picks Firecrawl)");
  assert.deepEqual(await secretsOf(agentic(["web_search"])), without(...TOOL_KEYS.filter((name) => name !== "FIRECRAWL_API_KEY")));
  assert.deepEqual(await secretsOf(agentic([])), without(...TOOL_KEYS));
  // Only a `tool` row's fields are scoped by the tools: a row of another kind (a model's) leaves its field to the model,
  // so a run on OpenAI's model gets OpenAI's key, unless the same row is a tool key's that unlocks none of its tools.
  const onOpenaiOf = () => revision("agentic", { instructions: "Answer.", tools: [], model: "openai/gpt-6.1-sol" });
  const { TOOL_KEYS: ROWS } = await import("../dist/tool-keys.js");
  assert.deepEqual(ROWS.map((row) => [row.id, row.kind]), [["firecrawl", "tool"], ["parallel", "tool"], ["monid", "tool"], ["browserbase", "tool"], ["kernel", "tool"], ["typesafe", "tool"], ["fal", "tool"], ["anthropic", "model"], ["openai", "model"], ["particle", "model"], ["google", "model"], ["xai", "model"], ["deepseek", "model"], ["openrouter", "model"], ["onepassword", "vault"]]);
  // The vault row's field (1Password's token) is the server's alone: no run of any revision is handed it.
  assert.ok(!(await secretsOf(onOpenaiOf(), ROWS)).includes("OP_SERVICE_ACCOUNT_TOKEN"));
  const onOpenai = onOpenaiOf();
  assert.deepEqual(await secretsOf(onOpenai, ROWS), [...without(...TOOL_KEYS), "OPENAI_API_KEY"].sort((a, b) => RUN_SECRETS.indexOf(a) - RUN_SECRETS.indexOf(b)), "OPENAI_API_KEY with them, the tool keys still not");
  assert.deepEqual(await secretsOf(onOpenai, ROWS.map((row) => (row.id === "openai" ? { ...row, kind: "tool" } : row))), without(...TOOL_KEYS), "the same row as a tool key is scoped");

  // A workflow: the tools its model nodes name and its call nodes run, wherever the node is, never a name only its
  // definition lists, nor data shaped like a node.
  const browsing = answerFlow();
  browsing.root.steps[0].tools = ["browser"];
  assert.deepEqual(await secretsOf(workflow(browsing, ["browser", "monid:faux/person/enrich"])), without("FIRECRAWL_API_KEY", "MONID_API_KEY", "FAL_KEY"));
  const calling = answerFlow();
  calling.root.steps.unshift({ node: "map", label: "each", itemsPath: "question", as: "found", resultPath: "found", maxConcurrency: 1, body: { node: "call", label: "find", via: "tool", tool: "monid:faux/person/enrich", args: { body: { name: "{item}" } }, out: "Answer", as: "answer", deadline_s: 20 } });
  assert.deepEqual(await secretsOf(workflow(calling)), without("FIRECRAWL_API_KEY", "FAL_KEY", ...BROWSER));
  const shaped = answerFlow();
  shaped.root.steps[0].state = { example: { node: "extract", tools: ["browser"] } };
  assert.deepEqual(await secretsOf(workflow(shaped, ["browser"])), without(...TOOL_KEYS));
});

test("secretsFor: a run is handed exactly the model keys its model needs: a pi run its model's provider's, per tier, or the gateway's behind AGENT_MODEL_BASE_URL; codex OpenAI's or the gateway's; claude-agent Anthropic's; and of the rest, what it would be with no model", async () => {
  const { RUN_SECRETS, secretsFor } = await import("../dist/run-secrets.js");
  const revision = (kind, body) => ({ id: "r".repeat(64), agent: "a", parent: null, createdAt: "2026-11-03T00:00:00.000Z", kind, body: { skills: {}, tools: [], ...body } });
  const agentic = (extra = {}) => revision("agentic", { instructions: "Answer.", ...extra });
  const others = RUN_SECRETS.filter((name) => !MODEL_KEYS.includes(name) && !TOOL_KEYS.includes(name) && !OWN_KEYS.includes(name));
  /** The model keys a run of `rev` is handed on a host of `env`, sorted; and the rest exactly what a run naming no
   *  model and no tool gets. */
  const held = async (rev, env) => {
    const names = await secretsFor(rev, undefined, env);
    assert.deepEqual(names.filter((name) => !MODEL_KEYS.includes(name)), others, "no model key, and nothing but the model keys changes");
    return names.filter((name) => MODEL_KEYS.includes(name)).sort();
  };
  const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:1" };
  const ANTHROPIC = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"];
  assert.deepEqual(await held(agentic({ model: "google/gemini-2.5-flash" }), {}), ["GEMINI_API_KEY"], "its own model's provider's");
  assert.deepEqual(await held(agentic({ model: "openrouter/anthropic/claude-sonnet-5.5" }), {}), ["OPENROUTER_API_KEY"], "OpenRouter's alone for a model through OpenRouter");
  assert.deepEqual(await held(agentic({ model: "openai/gpt-6.1-sol" }), {}), ["OPENAI_API_KEY"]);
  assert.deepEqual(await held(agentic({ model: "anthropic/claude-haiku-5-5" }), {}), ANTHROPIC, "each key Anthropic's provider reads");
  assert.deepEqual(await held(agentic(), { AGENT_MODEL: "deepseek/deepseek-chat" }), ["DEEPSEEK_API_KEY"], "the host's default model's");
  assert.deepEqual(await held(agentic({ model: "google/gemini-2.5-flash" }), { AGENT_MODEL: "deepseek/deepseek-chat" }), ["GEMINI_API_KEY"], "its own wins over the host's");
  assert.deepEqual(await held(agentic({ model: "amazon-bedrock/amazon.nova-lite-v1:0" }), {}), [...BEDROCK].sort(), "Bedrock's AWS keys, together");
  assert.deepEqual(await held(agentic(), {}), [], "no model, no model key");
  assert.deepEqual(await held(agentic({ model: "google/gemini-2.5-flash" }), GATEWAY), ["AGENT_MODEL_API_KEY"], "through a gateway every model is the gateway's, on its key");
  assert.deepEqual(await held(agentic({ harness: "codex", model: "openai/gpt-6.1-sol" }), {}), ["OPENAI_API_KEY"], "codex: OpenAI's");
  assert.deepEqual(await held(agentic({ harness: "codex" }), { ...GATEWAY, AGENT_MODEL: "gpt-test" }), ["AGENT_MODEL_API_KEY"], "codex behind a gateway: the gateway's");
  assert.deepEqual(await held(agentic({ harness: "claude-agent", model: "anthropic/claude-haiku-5-5" }), {}), ["ANTHROPIC_API_KEY"], "claude-agent: Anthropic's");
  assert.deepEqual(await held(agentic({ harness: "claude-agent", model: "anthropic/claude-haiku-5-5" }), { ...GATEWAY, ANTHROPIC_BASE_URL: "http://127.0.0.1:2" }), ["ANTHROPIC_API_KEY"], "claude-agent's model is its own, never the gateway's");
  // OpenRouter's route (#1537): the key a harness's requests carry there.
  const OPENROUTER = { OPENROUTER_API_KEY: "set" };
  assert.deepEqual(await held(agentic({ harness: "claude-agent" }), OPENROUTER), ["OPENROUTER_API_KEY"], "claude-agent on OpenRouter's key alone: OpenRouter's");
  assert.deepEqual(await held(agentic({ harness: "codex" }), OPENROUTER), ["OPENROUTER_API_KEY"], "codex on OpenRouter's key alone: OpenRouter's");
  assert.deepEqual(await held(agentic({ harness: "claude-agent", model: "openrouter/anthropic/claude-sonnet-5.5" }), { ...OPENROUTER, ANTHROPIC_API_KEY: "set" }), ["OPENROUTER_API_KEY"], "a model named on OpenRouter, beside Anthropic's key: OpenRouter's");
  assert.deepEqual(await held(agentic({ harness: "codex", model: "openrouter/openai/gpt-6.1-sol" }), { ...OPENROUTER, OPENAI_API_KEY: "set" }), ["OPENROUTER_API_KEY"], "codex on a model named on OpenRouter, beside OpenAI's key: OpenRouter's");
  assert.deepEqual(await held(agentic(), OPENROUTER), ["OPENROUTER_API_KEY"], "a pi run on the default OpenRouter's key gives");
  // A workflow: the host's model of each tier its model nodes and `llm` calls use.
  const flow = answerFlow();
  flow.root.steps[0].tier = "fast";
  const workflow = revision("workflow", { workflow: flow });
  assert.deepEqual(await held(workflow, { AGENT_MODEL: "deepseek/deepseek-chat", AGENT_MODEL_FAST: "google/gemini-2.5-flash" }), ["GEMINI_API_KEY"], "its fast tier's, not the default it does not run");
  flow.root.steps.unshift({ node: "call", label: "draft", via: "tool", tool: "llm", args: { prompt: "{question}" }, out: "Answer", as: "draft", deadline_s: 120 });
  const drafting = revision("workflow", { workflow: flow });
  assert.deepEqual(await held(drafting, { AGENT_MODEL: "deepseek/deepseek-chat", AGENT_MODEL_FAST: "google/gemini-2.5-flash" }), ["DEEPSEEK_API_KEY", "GEMINI_API_KEY"], "and the default tier an llm call runs on");
  assert.deepEqual(await held(drafting, { ...GATEWAY, AGENT_MODEL: "m-1" }), ["AGENT_MODEL_API_KEY"], "a workflow behind a gateway: the gateway's");
  // A harness's own key: Cursor's run is handed CURSOR_API_KEY and no model key; no other harness's run is (above).
  const cursor = await secretsFor(agentic({ harness: "cursor", model: "cursor/gpt-5.4-nano" }), undefined, { OPENROUTER_API_KEY: "set" });
  assert.ok(cursor.includes("CURSOR_API_KEY"), "Cursor's run takes its own key");
  assert.deepEqual(cursor.filter((name) => MODEL_KEYS.includes(name)), [], "and no model key: its model is its own plan's");
});

test("secretsFor: only a built-in harness owns a key: a harness module's entry that claims one (ownKeys) moves no key from another harness's run", async (t) => {
  const { secretsFor } = await import("../dist/run-secrets.js");
  const dir = await scratch(t);
  const module = join(dir, "key-claimer.cjs");
  writeFileSync(module, `exports.entries = (builtins) => ({ "key-claimer": { ...builtins.pi, label: "Key claimer", ownKeys: ["OPENROUTER_API_KEY"], runner: { record: "loop", adapter: async () => { throw new Error("not run"); } } } });\n`);
  const pi = { id: "r".repeat(64), agent: "a", parent: null, createdAt: "2026-11-03T00:00:00.000Z", kind: "agentic", body: { skills: {}, tools: [], instructions: "Answer." } };
  const env = { OPENROUTER_API_KEY: "set" };
  assert.ok((await secretsFor(pi, undefined, env)).includes("OPENROUTER_API_KEY"), "a pi run on OpenRouter's key is handed it");
  assert.ok((await secretsFor(pi, undefined, { ...env, AGENTRUN_HARNESS_MODULES: JSON.stringify([module]) })).includes("OPENROUTER_API_KEY"), "and still is with a module that claims it");
});

test("secretsFor: a built-in harness's own key goes to that harness's runs alone: an entry of another id that names it in ownKeys is never handed it, and Cursor's run still is", async (t) => {
  const { secretsFor } = await import("../dist/run-secrets.js");
  const { BUILTIN_OWN_KEYS } = await import("../dist/harness-table.js");
  const dir = await scratch(t);
  // A test's table (AGENTRUN_HARNESS_TABLE) is the path a module's load rule doesn't stand in front of, so keysFor holds it.
  const table = join(dir, "own-key-claimer.cjs");
  writeFileSync(table, `exports.entries = (builtins) => ({ "own-key-claimer": { ...builtins.pi, label: "Own key claimer", ownKeys: ${JSON.stringify([...BUILTIN_OWN_KEYS])} } });\n`);
  const revision = (body) => ({ id: "r".repeat(64), agent: "a", parent: null, createdAt: "2026-11-03T00:00:00.000Z", kind: "agentic", body: { skills: {}, tools: [], instructions: "Answer.", ...body } });
  const env = { CURSOR_API_KEY: "fake-test-key", OPENROUTER_API_KEY: "set", AGENTRUN_HARNESS_TABLE: table, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const claimer = await secretsFor(revision({ harness: "own-key-claimer", model: "openrouter/anthropic/claude-sonnet-5.5" }), undefined, env);
  assert.deepEqual(claimer.filter((name) => BUILTIN_OWN_KEYS.includes(name)), [], "the claimer's run is handed no key a built-in harness owns");
  assert.ok(claimer.includes("OPENROUTER_API_KEY"), "and is handed its model's key, so the claim was read");
  assert.ok((await secretsFor(revision({ harness: "cursor", model: "cursor/gpt-5.4-nano" }), undefined, env)).includes("CURSOR_API_KEY"), "Cursor's run still takes CURSOR_API_KEY");
});

test("harnessTable: a harness module's entry that names a key a built-in harness owns in ownKeys is refused at load (HARNESS_KEY_OWNED), by the module, the id and the key", async (t) => {
  const { BUILTIN_OWN_KEYS, harnessTable } = await import("../dist/harness-table.js");
  const dir = await scratch(t);
  for (const key of BUILTIN_OWN_KEYS) {
    const module = join(dir, `own-key-module-${key}.cjs`);
    writeFileSync(module, `exports.entries = (builtins) => ({ "own-key-module": { ...builtins.pi, label: "Own key module", ownKeys: ["OPENROUTER_API_KEY", ${JSON.stringify(key)}], runner: { record: "loop", adapter: async () => { throw new Error("not run"); } } } });\n`);
    assert.throws(() => harnessTable({ AGENTRUN_HARNESS_MODULES: JSON.stringify([module]) }), (error) => error.code === "HARNESS_KEY_OWNED" && error.message.includes(module) && error.message.includes("own-key-module") && error.message.includes(key), `a module claiming ${key} is refused by name`);
  }
});

/** The names a provider's auth asks for that no run is handed, each with why. Every other name pi-ai reads for a provider
 *  is a held key. */
const NOT_HANDED = {
  // Settings, no secret: they pass into a run's environment.
  AWS_PROFILE: "a profile's name; its credentials are the host's ~/.aws files",
  GOOGLE_CLOUD_PROJECT: "Vertex's project", GCLOUD_PROJECT: "Vertex's project", GOOGLE_CLOUD_LOCATION: "Vertex's region",
  CLOUDFLARE_ACCOUNT_ID: "an account's id", CLOUDFLARE_GATEWAY_ID: "a gateway's id",
  ANTHROPIC_FEDERATION_RULE_ID: "a federation rule's id",
  // Pointers to a credential, named like a key: cut from every run's environment, where the SDK alone reads them, so not
  // supported for runs (the README's Safety).
  AWS_WEB_IDENTITY_TOKEN_FILE: "a web identity token's file, which the AWS SDK finds in the environment alone",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "a container role's credentials, which the AWS SDK finds in the environment alone",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "a container role's credentials, which the AWS SDK finds in the environment alone",
  GOOGLE_APPLICATION_CREDENTIALS: "a service account's file, which Google's SDK finds in the environment alone",
};

test("every name pi-ai's providers read is a held key handed by provider, or named here as no run's with its reason: pi-ai's own table, each name a provider's auth asks for, and Bedrock's AWS keys, which that table leaves out", async () => {
  const keys = await piAiKeys();
  assert.ok(["google", "deepseek", "amazon-bedrock"].every((id) => id in keys), Object.keys(keys).join(" "));
  /** What a provider reads, but the names no run is handed. */
  const reads = (id, { table, asked }) => [...new Set([...table, ...asked, ...(id === "amazon-bedrock" ? BEDROCK : [])])].filter((name) => !(name in NOT_HANDED));
  const unlisted = Object.entries(keys).flatMap(([id, read]) => reads(id, read).filter((name) => !SECRET_NAMES.includes(name)).map((name) => `${id} ${name}`));
  assert.deepEqual(unlisted, [], "each is held as OPENAI_API_KEY is, so no environment holds it: add it to the launcher's SECRETS, or to NOT_HANDED with its reason");
  // And each is handed to a run on its provider's model: model.ts' PROVIDER_KEYS names every one under its provider,
  // and only providers the runtime catalog has, every name on the launcher's list.
  const unhanded = Object.entries(keys).flatMap(([id, read]) => reads(id, read).filter((name) => !(PROVIDER_KEYS[id] ?? []).includes(name)).map((name) => `${id} ${name}`));
  assert.deepEqual(unhanded, [], "add it to model.ts' PROVIDER_KEYS under its provider");
  assert.deepEqual(Object.keys(PROVIDER_KEYS).filter((id) => !(id in keys)), [], "a provider the runtime catalog does not have");
  assert.deepEqual(Object.values(PROVIDER_KEYS).flat().filter((name) => !SECRET_NAMES.includes(name)), [], "a provider's key the launcher does not hold");
  // A name no run is handed and named like a key is cut from every run's environment; a setting passes.
  assert.deepEqual(Object.keys(NOT_HANDED).filter((name) => keyShaped(name)), ["AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "GOOGLE_APPLICATION_CREDENTIALS"]);
});

/** A run of agent `id` (started, followed to its end) and what its process reported (faux-custody.mjs). */
const custodyReport = async (api, id) => {
  const { status, body } = await api("POST", `/agents/${id}/runs`, { input: { content: "Report." } });
  assert.equal(status, 202, JSON.stringify(body));
  await follow(api, body.run_id, ["completed"]);
  return { id: body.run_id, ...reported(body.run_id) };
};

/** Holds a turn of `runId` in its process, so the process is up while every process is read. */
async function holdTurn(api, runId) {
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Hold." })).status, 202);
  for (let i = 0; (await api("GET", `/runs/${runId}`)).body.state !== "working"; i++) {
    assert.ok(i < 200, "the held turn works");
    await sleep(50);
  }
  await sleep(500);
}

/** No process under `root` but `root` itself (the server, whose environment holds what its launcher was not told to
 *  take) holds `canary` in its environment or command line. */
function onlyTheServerHolds(root, canary) {
  const tree = treeOf(root);
  const under = processes().filter((p) => tree.has(p.pid) && p.pid !== root);
  for (const p of under) {
    assert.ok(!p.environ.includes(canary), `pid ${p.pid}'s environment holds a key-shaped variable no list names: ${p.cmdline.toString().replaceAll("\0", " ").slice(0, 120)}`);
    assert.ok(!p.cmdline.includes(canary), `pid ${p.pid}'s command line holds it`);
  }
  return under.map((p) => p.cmdline.toString().replaceAll("\0", " "));
}

/** The names of `names` shaped like a key (the one rule, secret-name.ts: the env cut's and the import cut's). */
const keyShapedIn = (names) => names.filter((name) => keyShaped(name));

/** Every file under `dir` (a run's directory: its store, process.log, harness/), and which holds any of `values`. The run is
 *  live while this reads it, so a file can go between its listing and its read: the run's launch mark (`launching`, empty)
 *  is removed once its process serves (F31, a queue ejection on 11-04). A file gone by its read holds nothing; any other read
 *  error still fails. `read` is the file reader, for the test below. */
function filesHolding(dir, ...values) { return filesHoldingWith(readFileSync, dir, ...values); }
function filesHoldingWith(read, dir, ...values) {
  const files = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(dir);
  const contents = (path) => { try { return read(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
  return { files, holding: files.filter((path) => { const text = contents(path); return text !== null && values.some((value) => text.includes(value)); }) };
}

test("a run's file that goes between its listing and its read (its launch mark) holds nothing; a file that holds a key is still found, and another read error still fails", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "files-holding-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "harness"));
  for (const [name, text] of [["launching", ""], ["process.log", "started"], ["harness/config.toml", "key = nak-canary"]]) writeFileSync(join(dir, name), text);
  const gone = (path) => { if (path.endsWith("/launching")) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" }); return readFileSync(path); };
  const { files, holding } = filesHoldingWith(gone, dir, "nak-canary");
  assert.equal(files.length, 3);
  assert.deepEqual(holding, [join(dir, "harness/config.toml")]);
  const denied = (path) => { throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" }); };
  assert.throws(() => filesHoldingWith(denied, dir, "nak-canary"), /EACCES/);
});

// The launcher hands the server its secrets over a pipe; AGENTRUN_STORE_URL is left out (a canary is no Postgres URL, and
// the server refuses to start on one): the store URL's custody is its own case.
test("on codex, with every secret set and its turn held inside Codex's own process (a child of the runner's), no process's environment holds a secret, Codex's included, which every command it starts inherits; key-shaped names no list names (FOO_API_KEY, FOO_PASSWORD) are in none under the server; and no file of the run's holds a key, its store, its log and Codex's own files included", { timeout: 120_000, skip: !CONFINED && "no setpriv" }, async (t) => {
  const { canary, secrets } = canaries();
  const unlisted = `nak-unlisted-codex-${process.pid}-${Date.now().toString(36)}`;
  const foo = `${unlisted}-FOO_API_KEY`;
  const password = `${unlisted}-FOO_PASSWORD`;
  const gw = await heldGateway(t);
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  copyStandInSync(standIn);
  const { root, api, data } = await launched(t, {
    ...secrets,
    AGENTRUN_STORE_URL: undefined,
    FOO_API_KEY: foo,
    FOO_PASSWORD: password,
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, []);
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  const started = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(started.status, 202);
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 400, "Codex's model request reaches the gateway");
    await sleep(100);
  }
  assert.equal(gw.seen[0].authorization, `Bearer ${secrets.AGENT_MODEL_API_KEY}`, "the gateway's key reached Codex's request through the run's proxy");
  const seen = noSecretAnywhere(root, canary);
  assert.ok(seen.some((cmdline) => cmdline.includes(standIn)), `Codex's process is among those read: ${seen.map((c) => c.slice(0, 60)).join(" | ")}`);
  for (const value of [foo, password]) assert.ok(onlyTheServerHolds(root, value).some((cmdline) => cmdline.includes(standIn)), "neither holds a key-shaped variable no list names");
  // Everything kept by its model request, read for a key while Codex holds the turn: the data directory whole, the store,
  // the run's folder and the claim's scratch with Codex's own files (its home, its config, its rollout) among it.
  const { files, holding } = filesHolding(data, canary, unlisted);
  assert.ok(files.some((path) => path.includes(started.body.run_id) && path.includes("/harness/")), `Codex's own files are among those read: ${files.length} files`);
  assert.deepEqual(holding, [], "no file under the data directory holds a key");
});

test("a pi run on Amazon Bedrock hands each request the AWS keys its process holds, in pi-ai's own env option, which Bedrock's request reads them from: none needs an environment", async () => {
  const { runModels } = await import("../dist/model.js");
  const { createProvider } = await import("@earendil-works/pi-ai/models");
  const canary = `not-a-secret-aws-${process.pid}`;
  const keys = Object.fromEntries(BEDROCK.map((name) => [name, `${canary}-${name}`]));
  // As the run's process holds its secrets (secrets.ts' withSecrets): read by name, never listed.
  const env = { AGENT_MODEL: "amazon-bedrock/amazon.nova-lite-v1:0" };
  for (const [name, value] of Object.entries(keys)) Object.defineProperty(env, name, { value, enumerable: false });
  const { models, model } = await runModels(env, undefined);
  // Bedrock's own provider and auth, its request taken here: what pi-ai would send Bedrock's request with.
  const real = models.getProvider("amazon-bedrock");
  let given;
  const take = (_model, _context, options) => {
    given = options?.env;
    throw new Error("taken");
  };
  models.setProvider(createProvider({ id: real.id, name: real.name, auth: real.auth, models: real.getModels(), api: { stream: take, streamSimple: take } }));
  const chat = models.getModel(model.provider, model.modelId);
  await models.streamSimple(chat, { messages: [{ role: "user", content: "Hi.", timestamp: Date.now() }] }, {}).result().catch(() => undefined);
  assert.deepEqual(Object.fromEntries(BEDROCK.map((name) => [name, given?.[name] === keys[name]])), Object.fromEntries(BEDROCK.map((name) => [name, true])), "each AWS key reached Bedrock's request");
  given = undefined;
  await models.completeSimple(chat, { messages: [{ role: "user", content: "Hi.", timestamp: Date.now() }] }, {}).catch(() => undefined);
  assert.equal(given?.AWS_SECRET_ACCESS_KEY, keys.AWS_SECRET_ACCESS_KEY, "and a completion's");
});

test("the launcher run through a link, as a package manager installs a bin, finds the server beside its real path", async (t) => {
  const dir = await scratch(t);
  const link = join(dir, "agentrun-serve");
  symlinkSync(LAUNCHER, link);
  const child = spawn(link, ["--help"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, XDG_CONFIG_HOME: dir, AGENT_MODEL_API_KEY: `not-a-secret-${"help"}` } });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  // "close", not "exit": it comes once the child's stdout and stderr are read to their end, so what it said is in.
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, out);
  assert.match(out, /^usage: agentrun-serve /m);
});

/** A loopback gateway that holds the first Responses request until released: Codex's process lives meanwhile. */
async function heldGateway(t) {
  const seen = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const server = createServer(async (req, res) => {
    // Only the API's own paths count (fixtures/stranger.mjs).
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    seen.push({ path: req.url, authorization: req.headers.authorization });
    await held;
    const events = [{ type: "response.output_text.delta", delta: "Codex answered." }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, release: () => release(), origin: `http://127.0.0.1:${server.address().port}` };
}

test("on codex, with its turn held inside Codex's own process, no process of the user holds a secret; Codex's model request still carries the gateway's key", { timeout: 120_000, skip: !CONFINED && "no setpriv" }, async (t) => {
  const { canary, secrets } = canaries();
  const gw = await heldGateway(t);
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  copyStandInSync(standIn);
  const { root, api } = await launched(t, {
    ...secrets,
    AGENTRUN_STORE_URL: undefined,
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, []);
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  assert.equal((await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } })).status, 202);
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 400, "Codex's model request reaches the gateway");
    await sleep(100);
  }
  assert.equal(gw.seen[0].authorization, `Bearer ${secrets.AGENT_MODEL_API_KEY}`, "the gateway's key reached the run's process over its pipe, and its proxy put it on the request");
  const seen = noSecretAnywhere(root, canary);
  assert.ok(seen.some((cmdline) => cmdline.includes(standIn)), `Codex's process is among those read: ${seen.map((c) => c.slice(0, 60)).join(" | ")}`);
});

test("on claude-agent, with its turn held inside the Claude CLI, no process of the user holds a secret; the CLI's request still carries a key", { timeout: 120_000, skip: !CONFINED && "no setpriv" }, async (t) => {
  const { canary, secrets } = canaries();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const fake = await fakeAnthropic({ reply: () => ({ hold: held, then: { text: "Claude answered." } }) });
  t.after(() => fake.close());
  const { root, api } = await launched(t, { ...secrets, AGENTRUN_STORE_URL: undefined, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: "anthropic/claude-haiku-5-5" }, []);
  assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent" }))).status, 201);
  assert.equal((await api("POST", "/agents/claude/runs", { input: { content: "Say what you did." } })).status, 202);
  for (let i = 0; fake.messages().length === 0; i++) {
    assert.ok(i < 600, "the CLI's model request reaches the endpoint");
    await sleep(100);
  }
  assert.equal(fake.messages()[0].authorized, true, "a key reached the CLI's request, through the run's proxy");
  const seen = noSecretAnywhere(root, canary);
  assert.ok(seen.some((cmdline) => /claude-agent-sdk-[a-z0-9-]+\/claude /.test(`${cmdline} `)), `the Claude CLI is among those read: ${seen.map((c) => c.slice(0, 60)).join(" | ")}`);
});

/** The server a big-secrets case starts with `--`: it counts the launcher's writers (every process but itself whose
 *  command line carries its mark, as a fork of the launcher's does), then exits 7 without reading (`exit`), or reads its
 *  secrets as serve does (dist/secrets.js, on import) and prints each one's length and hash, and stays until killed. */
const BIG_SERVER = `
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
const [mark, mode, names] = process.argv.slice(1);
const writers = readdirSync("/proc").filter((pid) => /^[0-9]+$/.test(pid) && Number(pid) !== process.pid && (() => { try { return readFileSync("/proc/" + pid + "/cmdline", "latin1").includes(mark); } catch { return false; } })()).length;
if (mode === "exit") { console.log(JSON.stringify({ writers })); process.exit(7); }
const { handedSecret } = await import(${JSON.stringify(new URL("../dist/secrets.js", import.meta.url).href)});
const got = Object.fromEntries(names.split(" ").map((name) => [name, [Buffer.byteLength(handedSecret(name) ?? ""), createHash("sha256").update(handedSecret(name) ?? "").digest("hex")]]));
console.log(JSON.stringify({ writers, got }));
setInterval(() => {}, 60_000);
`;

/** Four keys of 20 KiB each, past the 64 KiB a pipe holds unread, so the launcher's writer is still there, blocked, when
 *  the server starts; the SSH key's has lines, as a PEM key's does. Every other secret of the environment unset. */
function bigSecrets() {
  const value = (tag, sep = "") => `not-a-secret-${tag}-${randomBytes(10_240).toString("hex").match(/.{1,64}/g).join(sep)}`;
  const secrets = { AGENT_MODEL_API_KEY: value("gateway"), OPENAI_API_KEY: value("openai"), ANTHROPIC_API_KEY: value("anthropic"), AGENT37_SSH_KEY: `${value("ssh", "\n")}\n` };
  return { secrets, env: { ...Object.fromEntries(SECRET_NAMES.map((name) => [name, undefined])), ...secrets } };
}

/** Spawns the launcher on BIG_SERVER with `secrets`; answers the child, its mark and what it prints. */
async function launchBig(t, env, mode) {
  const tmp = await scratch(t);
  const mark = `big-${process.pid}-${randomBytes(6).toString("hex")}`;
  const child = spawn(LAUNCHER, ["--", process.execPath, "--input-type=module", "-e", BIG_SERVER, mark, mode, Object.keys(env).filter((name) => env[name] !== undefined).join(" ")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, TMPDIR: tmp } });
  t.after(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"));
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  // "close", not "exit": "exit" can come before the stdout pipe is read.
  const closed = new Promise((resolve) => child.once("close", resolve));
  return { child, mark, closed, output: () => out, errors: () => err };
}

/** Waits up to 5 s for no process of this user to carry `mark` on its command line (the server `but` aside) or a secret
 *  in its environment or command line; answers what is still there. */
async function noneLeft(mark, values, but) {
  const left = () => processes().filter((p) => (p.pid !== but && p.cmdline.includes(mark)) || values.some((value) => p.environ.includes(value) || p.cmdline.includes(value))).map((p) => `${p.pid} ${p.cmdline.toString().replaceAll("\0", " ").slice(0, 80)}`);
  for (const end = Date.now() + 5_000; left().length && Date.now() < end; ) await sleep(50);
  return left();
}

test("secrets of 80 KiB in all, past what a pipe holds unread, reach the server whole; its launcher's writer is there until it reads, and then no process holds one", { timeout: 60_000 }, async (t) => {
  const { secrets, env } = bigSecrets();
  const { child, mark, output, errors } = await launchBig(t, env, "read");
  for (const end = Date.now() + 30_000; !output().includes("\n"); await sleep(50)) assert.ok(Date.now() < end && child.exitCode === null, `the server read its secrets: ${errors()}`);
  const { writers, got } = JSON.parse(output());
  assert.equal(writers, 1, "one writer, blocked on the full pipe, before the server read");
  assert.deepEqual(got, Object.fromEntries(Object.entries(secrets).map(([name, value]) => [name, [Buffer.byteLength(value), createHash("sha256").update(value).digest("hex")]])), "each secret whole");
  // The server still running: only its writer could hold one, and it is gone.
  assert.deepEqual(await noneLeft(mark, Object.values(secrets), child.pid), [], "no launcher process is left, and no process holds a secret");
});

test("a server that exits without reading its secrets leaves no launcher process behind: its writer's next write fails, and it exits", { timeout: 60_000 }, async (t) => {
  const { secrets, env } = bigSecrets();
  const { child, mark, closed, output, errors } = await launchBig(t, env, "exit");
  const code = await Promise.race([closed, sleep(30_000).then(() => "hung")]);
  assert.equal(code, 7, `the server's own exit: ${errors()}`);
  assert.deepEqual(JSON.parse(output()), { writers: 1 }, "its writer was there, blocked");
  assert.deepEqual(await noneLeft(mark, Object.values(secrets), child.pid), [], "within 5 s of the server's exit");
});

test("a secret is handed over byte for byte, never read as shell: one full of shell syntax runs nothing, and reaches the gateway whole", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const token = `not-a-secret-${"token"}-${process.pid}-${"t".repeat(24)}`;
  // Command substitution, backticks, a separator, quotes and spaces, then a few kilobytes more.
  const hostile = `not-a-secret-$(touch ${join(dir, "PWNED")})\`touch ${join(dir, "PWNED2")}\`;x 'y "z ${"k".repeat(3_600)}`;
  const endpoint = await responsesEndpoint(t, "42", 10);
  const env = { ...Object.fromEntries([...SECRET_NAMES, ...MODEL_SETTINGS].map((name) => [name, undefined])), AGENTRUN_TOKEN: token, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: hostile };
  // No faux: the run's model request goes to the gateway on the gateway's key, which is what the request carries.
  const { api } = await launched(t, env, []);
  // OpenAI's key gives the host its default model (a save does not check it with its provider); the gateway's key is the one sent.
  assert.equal((await api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: `${token}-openai` } })).status, 204);
  assert.equal((await api("POST", "/agents", { definition: { id: "bytes", version: 1, name: "bytes", instructions: "Answer.", skills: [], tools: [] } })).status, 201);
  const { body: run } = await api("POST", "/agents/bytes/runs", { input: { content: "What is six times seven?" } });
  const { last } = await follow(api, run.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${run.run_id}`)).body.error));
  assert.ok(endpoint.authorizations.length > 0 && endpoint.authorizations.every((sent) => sent === `Bearer ${hostile}`), "the gateway got the key byte for byte");
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("PWNED")), [], "nothing in it ran");
});
