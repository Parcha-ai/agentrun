// The computer janitor (workspace/computer-janitor.ts): at the runner's start, then on its interval, it ends each computer
// The computer janitor verifies a run’s scope and deadline before it releases a computer.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allowed, container, fakeDocker, idOf, proxyReport } from "../../computer/test/fake-docker.mjs";
import { ofStore, startRunnerProcess } from "../dist/runner/main.js";
import { ownerLabels, releaseOlder, runHash, runHashOf } from "@parcha/agentrun-computer";
import { BrowserbaseProvider } from "@parcha/agentrun-computer/browserbase";
import { KernelProvider } from "@parcha/agentrun-computer/kernel";
import { RenderProvider } from "@parcha/agentrun-computer/render";
import { openSqliteStore } from "../dist/store/index.js";
import { launchBody } from "../dist/run-launch.js";
import { SERVER_ID_KEY, serverIdOf } from "../dist/workspace/agent-computer.js";
import { startJanitor, sweepServerComputers } from "../dist/workspace/computer-janitor.js";
import { releaseBoundMs } from "../dist/runner/loop-contract.js";
import { keptKeyOf, readKept } from "../dist/workspace/computer-kept.js";
import { runEndComputers } from "../dist/workspace/run-end-computers.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { fauxLoops, until } from "./runner-support.mjs";
import { withEnv } from "./support.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";

const NOW = 1_800_000_000_000;
const PAST = new Date(NOW - 60_000);
/** How far past its deadline another server's computer, or one with no server label, is left (computer-janitor.ts
 *  DEADLINE_SKEW_MS): its deadline is on its maker's clock, which may be behind this one. */
const SKEW_MS = 15 * 60_000;
/** A deadline that passed longer ago than that. */
const SKEWED_PAST = new Date(NOW - SKEW_MS);
/** A deadline a day ahead: a computer some run may still use. */
const AHEAD = new Date(NOW + 23 * 60 * 60_000);
/** This server's id (its settings' server_id, serverIdOf), and another's on the same vendor account. */
const SERVER = "0123456789ab";
const ANOTHER_SERVER = "ffffffffffff";
/** The server's settings, holding its id. */
const SETTINGS = { putIfAbsent: async () => ({ v: 1, id: SERVER }), get: async () => undefined, all: async () => [] };

/** A provider whose computers are `computers` ({ name, labels, deadline }), ended by release; `failing` makes its list
 *  fail in words, `hanging` makes it never answer, whatever its signal. Its lifetime is the janitor's unless `lifetime`
 *  says otherwise. `listing` declares how the provider can list its machines across runs. */
function provider(id, computers, { failing, hanging, lifetime = "janitor", listing, persistence } = {}) {
  const released = [];
  return {
    released,
    computers,
    made: {
      id, version: "1",
      capabilities: () => ({ lifetime, listing, persistence, maxLifetimeMs: 24 * 60 * 60_000 }),
      check: () => [],
      async list() {
        if (hanging) return new Promise(() => {});
        if (failing) return { ok: false, error: { code: "unreachable", message: `${id}'s vendor did not answer` } };
        return { ok: true, value: computers.map((one) => ({ ref: { id: one.name, name: one.name }, labels: one.labels, deadline: one.deadline, state: "running", network: "none" })) };
      },
      async release(ref, how) {
        released.push([ref.name, how]);
        computers.splice(computers.findIndex((one) => one.name === ref.name), 1);
        return { ok: true, value: undefined };
      },
    },
  };
}

/** When the store below made each of its runs (their rows' startedAt), and an earlier start of the same ids: a run
 *  removed and made again under its id. */
const START = NOW - 3_600_000;
const EARLIER = START - 86_400_000;

/** A run's computer's labels, as its claim made it: its run, its epoch, its server's id (this one's unless given) and
 *  its run's start (the store's rows' unless given). */
const labels = (run, epoch, server = SERVER, start = START) => ({ "agentrun.run": run, "agentrun.epoch": String(epoch), "agentrun.run.server": server, "agentrun.run.start": String(start) });
/** The run hash a provider that keeps only that keeps (runHashOf), with this server's id and the run's start unless given. */
const hashOf = (run, server = SERVER, start = START) => runHashOf(run, server, String(start));

/** This server's runs: one ended (its computer left by a crashed runner); one held by a claim at epoch 3; one a crashed
 *  runner left parked under its name at epoch 2, its claim run out. `held` is what the store says of each claim now, by
 *  its own clock (runs.heldAt); the rows' claimedUntil, read on this process's clock, would say otherwise. */
/** When run-mine ended: past its release's bound (releaseBoundMs, 35 s), so its release is over and the sweep may recover
 *  its computers. */
const ENDED = NOW - 10 * 60_000;
const RUNS = {
  "run-mine": { id: "run-mine", state: "ended", epoch: 1, endedAt: ENDED, runner: null, claimedUntil: null, held: undefined, purgedAt: null, importedFrom: null, startedAt: START },
  "run-live": { id: "run-live", state: "running", epoch: 3, runner: "runner-b", claimedUntil: NOW - 60_000, held: 3, purgedAt: null, importedFrom: null, startedAt: START },
  "run-parked": { id: "run-parked", state: "parked", epoch: 2, runner: "runner-c", claimedUntil: NOW + 60_000, held: undefined, purgedAt: null, importedFrom: null, startedAt: START },
};
const store = (runs = RUNS) => ({ runs: { get: async (id) => runs[id], list: async () => Object.values(runs), heldAt: async (id) => runs[id]?.held }, computerLedger: {}, settings: SETTINGS, sealedKeys: { clock: async () => NOW } });

/** The computers as the runner composed them: a registry of `providers`, each with a key named <ID>_KEY, and the key
 *  reader answering the keys in `keys`; a key named in `unreadable` throws as a store that can't be read. */
function computers(providers, keys, unreadable = []) {
  const PROVIDERS = providers.map(({ made }) => ({ id: made.id, label: made.id, keys: [{ name: `${made.id.toUpperCase()}_KEY`, option: "apiKey", required: true }] }));
  return {
    kinds: { PROVIDERS },
    providers: Object.fromEntries(providers.map(({ made }) => [made.id, async () => made])),
    keyOf: async (name) => {
      if (unreadable.includes(name)) throw new Error(`the store could not open ${name}`);
      return keys[name];
    },
    keyTable: { keys: Object.fromEntries(PROVIDERS.map((entry) => [entry.id, entry.keys])), labels: {} },
  };
}

const HERE = "0123456789ab";
const THERE = "fedcba987654";
const stamped = (run, epoch, server, start = START) => labels(run, epoch, server, start);
const settingsFor = (server) => ({ get: async () => undefined, putIfAbsent: async () => ({ v: 1, id: server }) });

function sharedAccount(id, foreignEpoch = 1, options) {
  const run = "run-mine";
  const ownStore = (server, row) => {
    const base = store({ [run]: row });
    return {
      ...base,
      settings: settingsFor(server),
      runs: { ...base.runs, launch: async () => ({ body: {} }) },
      agents: { revision: async () => ({ body: { computer: { kind: "desktop", provider: id } } }) },
    };
  };
  const here = ownStore(HERE, { ...RUNS[run], revisionId: "rev" });
  const there = ownStore(THERE, { ...RUNS["run-live"], id: run, epoch: foreignEpoch, held: foreignEpoch });
  const account = provider(id, [
    { name: "local", labels: stamped(run, 1, HERE), deadline: PAST },
    { name: "foreign", labels: stamped(run, foreignEpoch, THERE), deadline: PAST },
    { name: "legacy", labels: { "agentrun.run": run, "agentrun.epoch": "1" }, deadline: PAST },
  ], options);
  return { run, here, there, account, configured: computers([account], { [`${id.toUpperCase()}_KEY`]: "k" }) };
}

for (const foreignEpoch of [1, 3]) {
  test(`server-scoped releaseOlder leaves the other server's computer at epoch ${foreignEpoch}, and one with no server label`, async () => {
    const { account, run } = sharedAccount("daytona", foreignEpoch);
    const result = await releaseOlder(account.made, run, 2, { serverId: HERE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(account.released, [["local", "delete"]]);
    assert.deepEqual(account.computers.map((one) => one.name), ["foreign", "legacy"]);
  });
}

test("server-scoped releaseOlder leaves the other server's leftover parts, and those with no server label", async () => {
  const { account, run } = sharedAccount("docker");
  const parts = account.computers.map(({ name, labels: held }) => ({ name, held }));
  account.made.sweepLeftovers = async ({ mine }) => {
    const removed = [];
    for (const { name, held } of parts) if (!mine || await mine(held)) removed.push(name);
    return { ok: true, value: removed };
  };
  const result = await releaseOlder(account.made, run, 2, { serverId: HERE });
  assert.deepEqual(result.value?.leftovers, ["local"]);
});

test("server-scoped run end leaves the other store's live computer on a shared account", async () => {
  const { account, configured, run, here, there } = sharedAccount("daytona", 1, { lifetime: "vendor" });
  assert.equal((await there.runs.get(run)).state, "running");
  const log = [];
  await runEndComputers({ store: here, computers: configured, log: (line) => log.push(line), timeoutMs: 500, retryMs: 5 })({ runId: run, epoch: 1, startedAt: START });
  assert.deepEqual(account.released, [["local", "delete"]], log.join("\n"));
  assert.deepEqual(account.computers.map((one) => one.name), ["foreign", "legacy"]);
});

test("server-scoped janitor leaves the other store's expired computer on a shared account", async () => {
  const { account, configured, here } = sharedAccount("orgo");
  await sweepServerComputers({ store: here, computers: configured, now: () => NOW });
  assert.deepEqual(account.released, [["local", "delete"]]);
  assert.deepEqual(account.computers.map((one) => one.name), ["foreign", "legacy"]);
});

test("the stand-alone Archil sweep finds an unparked box in the previous region after a change", async () => {
  const { KINDS } = await import("./workspace-kinds-fixture.mjs");
  const east = "aws-us-east-1", west = "aws-us-west-2";
  const previous = provider("archil", [
    { name: "left", labels: labels("run-mine", 1), deadline: AHEAD },
    { name: "held", labels: labels("run-live", 3), deadline: AHEAD },
  ]);
  const current = provider("archil", []);
  const made = [];
  const env = { AGENTRUN_COMPUTER_ARCHIL_REGION: west, ARCHIL_API_KEY_AWS_US_EAST_1: "fake-east",
    ARCHIL_API_KEY_AWS_US_WEST_2: "unused-west", ARCHIL_API_KEY_GCP_US_CENTRAL1: "unused-gcp" };
  const result = await sweepServerComputers({ store: store(), now: () => NOW, env,
    computers: { kinds: KINDS, keyOf: async () => "fake-default", providers: { archil: options => {
      made.push([options.region, options.apiKey]);
      return options.region === east ? previous.made : current.made;
    } } },
  });
  assert.deepEqual(previous.released, [["left", "delete"]], JSON.stringify(result));
  assert.deepEqual(made.sort(), [[east, "fake-east"], [west, "fake-default"]]);
  assert.ok(result.every(entry => entry.swept.ok));
});

test("a sweep leaves a computer with no server label, and makes no server identity for it without an agents store", async (t) => {
  const server = await sweptStore(t);
  const account = provider("orgo", [{ name: "legacy", labels: { "agentrun.run": "run-mine", "agentrun.epoch": "1" }, deadline: SKEWED_PAST }]);
  await sweepServerComputers({ store: over(server, { agents: undefined, runs: store().runs }), computers: computers([account], { ORGO_KEY: "k" }), now: () => NOW });
  assert.deepEqual(account.released, []);
  assert.equal(await server.settings.get(SERVER_ID_KEY), undefined);
});

for (const hasAgents of [false, true]) {
  test(`server-scoped janitor's agent cleanup ${hasAgents ? "uses the agents store" : "requires an agents store"}`, async (t) => {
    const server = await sweptStore(t);
    await server.settings.put("server_id", { v: 1, id: HERE });
    const owner = { "agentrun.owner": "agent:agent-1", "agentrun.owner-server": HERE, "agentrun.idle-ttl-ms": "1000" };
    const account = provider("orgo", [{ name: "owned", labels: owner, deadline: PAST }]);
    const capabilities = account.made.capabilities;
    account.made.capabilities = () => ({ ...capabilities(), persistence: { keepsState: true, resume: false } });
    const list = account.made.list;
    account.made.list = async () => {
      const found = await list();
      // The case without agents has passed its idle TTL. With agents the ownerGone check alone makes it due.
      return { ok: true, value: found.value.map((one) => hasAgents ? one : { ...one, detachedAt: PAST }) };
    };
    account.made.sweepLeftovers = async ({ mine }) => ({ ok: true, value: (await mine(owner)) ? ["owner-part"] : [] });
    const [result] = await sweepServerComputers({
      store: hasAgents ? server : over(server, { agents: undefined }),
      computers: computers([account], { ORGO_KEY: "k" }),
      now: () => NOW,
    });
    assert.equal(result.swept.ok, true, JSON.stringify(result));
    assert.deepEqual(account.released, hasAgents ? [["owned", "delete"]] : []);
    assert.deepEqual(result.swept.value.leftovers, hasAgents ? ["owner-part"] : []);
  });
}

test("server-scoped janitor leaves the other store's leftover parts", async () => {
  const { account, configured, here } = sharedAccount("orgo");
  const parts = account.computers.splice(0);
  account.made.sweepLeftovers = async ({ mine }) => {
    const removed = [];
    for (const { name, labels: held } of parts) if (await mine(held)) removed.push(name);
    return { ok: true, value: removed };
  };
  const [swept] = await sweepServerComputers({ store: here, computers: configured, now: () => NOW });
  assert.deepEqual(swept.swept.value?.leftovers, ["local"]);
});

// "other-server": another server's computer on the same vendor account, of a run whose id is one of this store's too.
const theThree = () => [
  { name: "mine-late", labels: labels("run-mine", 1), deadline: PAST },
  { name: "other-server", labels: labels("run-mine", 1, ANOTHER_SERVER), deadline: AHEAD },
  { name: "live-held", labels: labels("run-live", 3), deadline: PAST },
];

test("a sweep ends only this server's computer past its deadline: never another server's before its deadline (of a run of the same id), never one a live claim holds", async () => {
  const orgo = provider("orgo", theThree());
  const swept = await sweepServerComputers({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW });
  assert.deepEqual(swept, [{ provider: "orgo", swept: { ok: true, value: { deleted: ["mine-late"], kept: 0 } } }]);
  assert.deepEqual(orgo.released, [["mine-late", "delete"]]);
  assert.deepEqual(orgo.computers.map((one) => one.name), ["other-server", "live-held"]);
});

test("a claimed run's computer of an older epoch is a lost claim's, and is swept; one with no readable epoch is kept, and so is one of no run", async () => {
  const docker = provider("docker", [
    { name: "older-epoch", labels: labels("run-live", 2), deadline: PAST },
    { name: "no-epoch", labels: { "agentrun.run": "run-live", "agentrun.run.server": SERVER, "agentrun.run.start": String(START) }, deadline: PAST },
    { name: "no-run", labels: {}, deadline: PAST },
  ]);
  await sweepServerComputers({ store: store(), computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.deepEqual(docker.released, [["older-epoch", "delete"]]);
});

test("whether a claim holds a run is the store's to say, never this process's clock: a held claim keeps its computer, and a parked run whose crashed runner's claim ran out does not (review)", async () => {
  const docker = provider("docker", [
    { name: "held-by-store", labels: labels("run-live", 3), deadline: PAST },
    { name: "parked-run-out", labels: labels("run-parked", 2), deadline: PAST },
  ]);
  await sweepServerComputers({ store: store(), computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.deepEqual(docker.released, [["parked-run-out", "delete"]]);
});

test("a computer of a run that is over is swept before its deadline: a later claim that failed before its computer left an earlier claim's running; a parked run's and a live run's older claim's wait for theirs", async () => {
  const FUTURE = new Date(NOW + 23 * 60 * 60_000);
  const docker = provider("docker", [
    { name: "ended-run-early", labels: labels("run-mine", 1), deadline: FUTURE },
    { name: "parked-early", labels: labels("run-parked", 2), deadline: FUTURE },
    { name: "live-older-early", labels: labels("run-live", 2), deadline: FUTURE },
    { name: "other-server-early", labels: labels("run-mine", 1, ANOTHER_SERVER), deadline: FUTURE },
  ]);
  const swept = await sweepServerComputers({ store: store(), computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.deepEqual(swept, [{ provider: "docker", swept: { ok: true, value: { deleted: ["ended-run-early"], kept: 2 } } }]);
  assert.deepEqual(docker.computers.map((one) => one.name), ["parked-early", "live-older-early", "other-server-early"]);
});

test("a provider that keeps only the run's hash (Orgo's names) is swept by it: the hash of this store's run with this server's id, and never another server's run of the same id, nor one hashed with no server, before its deadline (review)", async () => {
  const orgo = provider("orgo", [
    { name: "mine-by-hash", labels: { "agentrun.run.hash": hashOf("run-mine"), "agentrun.epoch": "1" }, deadline: PAST },
    { name: "other-by-hash", labels: { "agentrun.run.hash": hashOf("run-mine", ANOTHER_SERVER), "agentrun.epoch": "1" }, deadline: AHEAD },
    { name: "unscoped-by-hash", labels: { "agentrun.run.hash": runHash("run-mine"), "agentrun.epoch": "1" }, deadline: AHEAD },
    // This server's run of the same id hashed with no start, or with an earlier one (a run removed and made again).
    { name: "no-start-by-hash", labels: { "agentrun.run.hash": runHashOf("run-mine", SERVER), "agentrun.epoch": "1" }, deadline: AHEAD },
    { name: "earlier-by-hash", labels: { "agentrun.run.hash": hashOf("run-mine", SERVER, EARLIER), "agentrun.epoch": "1" }, deadline: AHEAD },
    { name: "held-by-hash", labels: { "agentrun.run.hash": hashOf("run-live"), "agentrun.epoch": "3" }, deadline: PAST },
  ]);
  const swept = await sweepServerComputers({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW });
  assert.deepEqual(swept, [{ provider: "orgo", swept: { ok: true, value: { deleted: ["mine-by-hash"], kept: 0 } } }]);
  assert.deepEqual(orgo.released, [["mine-by-hash", "delete"]]);
});

// Two servers on one vendor account, each with a run of the same id: each server's sweep holds to its own computers. Only
// the other server knows whether a run of its own still holds one, so no deadline ends it here; it is counted instead.
test("a sweep never ends another server's computer, one with no server label or one whose hash is of no run here, however late, and counts them; one that names this server and a run it no longer has goes past its deadline and the clocks' skew", async () => {
  const docker = provider("docker", [
    { name: "other-late", labels: labels("run-live", 3, ANOTHER_SERVER), deadline: SKEWED_PAST },
    { name: "other-ahead", labels: labels("run-mine", 1, ANOTHER_SERVER), deadline: AHEAD },
    { name: "other-just-late", labels: labels("run-mine", 1, ANOTHER_SERVER), deadline: PAST },
    { name: "unlabelled-late", labels: { "agentrun.run": "run-mine", "agentrun.epoch": "1" }, deadline: SKEWED_PAST },
    { name: "unlabelled-ahead", labels: { "agentrun.run": "run-mine", "agentrun.epoch": "1" }, deadline: AHEAD },
    { name: "unlabelled-just-late", labels: { "agentrun.run": "run-mine", "agentrun.epoch": "1" }, deadline: PAST },
    { name: "other-hash-late", labels: { "agentrun.run.hash": hashOf("run-live", ANOTHER_SERVER), "agentrun.epoch": "3" }, deadline: SKEWED_PAST },
    { name: "other-hash-just-late", labels: { "agentrun.run.hash": hashOf("run-live", ANOTHER_SERVER), "agentrun.epoch": "3" }, deadline: PAST },
    { name: "no-deadline", labels: labels("run-mine", 1, ANOTHER_SERVER), deadline: undefined },
    { name: "live-held", labels: labels("run-live", 3), deadline: PAST },
    // An earlier run of this server's under a held run's id (removed, then made again): its claims never hold it, at any
    // epoch, so it goes at its deadline and the skew; and one of an ended run's id is not ended early for that run's end.
    { name: "earlier-late", labels: labels("run-live", 3, SERVER, EARLIER), deadline: SKEWED_PAST },
    { name: "earlier-ahead", labels: labels("run-mine", 1, SERVER, EARLIER), deadline: AHEAD },
    { name: "earlier-just-late", labels: labels("run-live", 3, SERVER, EARLIER), deadline: PAST },
    { name: "no-start-ahead", labels: { "agentrun.run": "run-mine", "agentrun.epoch": "1", "agentrun.run.server": SERVER }, deadline: AHEAD },
    // A run of this server's that its store no longer has: no other server would end its computer.
    { name: "gone-late", labels: labels("run-gone", 1), deadline: SKEWED_PAST },
    { name: "gone-just-late", labels: labels("run-gone", 1), deadline: PAST },
  ]);
  const lines = [];
  const swept = await sweepServerComputers({ store: store(), computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW, log: (line) => lines.push(line) });
  assert.deepEqual(swept, [{ provider: "docker", swept: { ok: true, value: { deleted: ["earlier-late", "gone-late"], kept: 0 } } }]);
  assert.deepEqual(docker.computers.map((one) => one.name), ["other-late", "other-ahead", "other-just-late", "unlabelled-late", "unlabelled-ahead", "unlabelled-just-late", "other-hash-late", "other-hash-just-late", "no-deadline", "live-held", "earlier-ahead", "earlier-just-late", "no-start-ahead", "gone-just-late"]);
  const left = lines.filter((line) => line.includes("computers_left"));
  assert.equal(left.length, 1, left.join());
  assert.ok(left[0].endsWith("computers_left provider=docker other_server=1 no_run_known=1"), left[0]);
});

test("the margin past a deadline before a computer of a run this server no longer has is ended is 15 minutes (DEADLINE_SKEW_MS)", async () => {
  const { DEADLINE_SKEW_MS } = await import("../dist/workspace/computer-janitor.js");
  assert.equal(DEADLINE_SKEW_MS, SKEW_MS);
});

test("a key that can't be read fails that provider alone: the others are swept (review)", async () => {
  const modal = provider("modal", theThree());
  const orgo = provider("orgo", theThree());
  const swept = await sweepServerComputers({ store: store(), computers: computers([modal, orgo], { ORGO_KEY: "k" }, ["MODAL_KEY"]), now: () => NOW });
  assert.deepEqual(swept.map(({ provider, swept }) => [provider, swept.ok]), [["modal", false], ["orgo", true]]);
  assert.match(swept[0].swept.error.message, /could not open MODAL_KEY/);
  assert.deepEqual(orgo.released, [["mine-late", "delete"]]);
});

test("a provider whose sweep is stuck is cut at its bound and said as a timeout, and the next provider is still swept (review)", async () => {
  const stuck = provider("docker", theThree(), { hanging: true });
  const orgo = provider("orgo", theThree());
  const swept = await sweepServerComputers({ store: store(), computers: computers([stuck, orgo], { DOCKER_KEY: "k", ORGO_KEY: "k" }), now: () => NOW, providerMs: 50 });
  assert.deepEqual(swept.map(({ provider, swept }) => [provider, swept.ok ? "ok" : swept.error.code]), [["docker", "timeout"], ["orgo", "ok"]]);
  assert.deepEqual(orgo.released, [["mine-late", "delete"]]);
});

test("closing the janitor never waits on a stuck vendor call past its bound (review)", async () => {
  const stuck = provider("docker", theThree(), { hanging: true });
  const janitor = startJanitor({ store: store(), computers: computers([stuck], { DOCKER_KEY: "k" }), env: {}, log: () => {}, closeMs: 50, now: () => NOW });
  const started = Date.now();
  await janitor.close();
  assert.ok(Date.now() - started < 5_000, `close returned in ${Date.now() - started} ms`);
});

test("vendor recovery uses listing capabilities and leaves persistent vendors out", async () => {
  const keyless = provider("orgo", theThree());
  const scoped = provider("daytona", theThree(), { lifetime: "vendor", listing: "scoped" });
  const mine = { name: "mine-late", labels: stamped("run-mine", 1, HERE), deadline: PAST };
  const bulk = provider("bulk-vendor", [mine], { lifetime: "vendor", listing: "bulk" });
  const persistent = provider("persistent-vendor", [mine], { lifetime: "vendor", listing: "bulk", persistence: { keepsState: true, resume: false } });
  const unknown = provider("browserbase", theThree(), { lifetime: "vendor" });
  const configured = computers([keyless, scoped, bulk, persistent, unknown], { DAYTONA_KEY: "k", "BULK-VENDOR_KEY": "k", "PERSISTENT-VENDOR_KEY": "k", BROWSERBASE_KEY: "k" });
  const swept = await sweepServerComputers({ store: { ...store(), settings: settingsFor(HERE) }, computers: configured, now: () => NOW });
  assert.deepEqual(swept.map(({ provider }) => provider), ["bulk-vendor"]);
  assert.deepEqual(bulk.released, [["mine-late", "delete"]]);
  assert.deepEqual([keyless.released, scoped.released, persistent.released, unknown.released], [[], [], [], []]);
});

test("vendor recovery leaves the other store's live computer and the unmarked computer on a shared account", async () => {
  const { account, configured, run, here, there } = sharedAccount("daytona", 1, { lifetime: "vendor", listing: "bulk" });
  assert.equal((await here.runs.get(run)).state, "ended");
  assert.equal((await there.runs.get(run)).state, "running");
  const [swept] = await sweepServerComputers({ store: here, computers: configured, now: () => NOW });
  assert.equal(swept.swept.ok, true, JSON.stringify(swept));
  assert.deepEqual(account.released, [["local", "delete"]]);
  assert.deepEqual(account.computers.map(({ name }) => name), ["foreign", "legacy"]);
});

test("vendor recovery leaves all computers when the store identity is unreadable", async () => {
  const { account, configured, here } = sharedAccount("daytona", 1, { lifetime: "vendor", listing: "bulk" });
  const settings = { ...here.settings, putIfAbsent: async () => { throw new Error("identity unavailable"); } };
  await sweepServerComputers({ store: { ...here, agents: undefined, settings }, computers: configured, now: () => NOW });
  assert.deepEqual(account.released, []);
});

test("scoped recovery visits two terminal runs per pass and releases one matching session", async () => {
  const { account, configured, here } = sharedAccount("kernel", 1, { lifetime: "vendor", listing: "scoped" });
  const rows = [
    { ...await here.runs.get("run-mine"), startedAt: 30 },
    { ...RUNS["run-mine"], id: "run-next", state: "stopped", startedAt: 20 },
    { ...RUNS["run-mine"], id: "run-later", state: "failed", startedAt: 10 },
  ];
  const runs = {
    ...here.runs,
    get: async (id) => rows.find((run) => run.id === id),
    list: async ({ state, before, limit }) => {
      assert.equal(limit, 8);
      return rows.filter((run) => run.state === state && (!before || run.startedAt < before.startedAt)).slice(0, limit);
    },
  };
  const get = account.made.list;
  const visits = [];
  account.made.list = async () => assert.fail("scoped recovery never uses the generic list");
  account.made.listForRecovery = async (runId) => {
    visits.push(runId);
    // A vendor that returns another run's rows cannot turn them into candidates.
    return get();
  };
  const [mine, next, later] = rows;
  account.computers.find(({ name }) => name === "local").labels = stamped(mine.id, 1, HERE, mine.startedAt);
  account.computers.unshift(
    { name: "wrong-run", labels: stamped(later.id, 1, HERE, later.startedAt) },
    { name: "newer", labels: stamped(mine.id, 2, HERE, mine.startedAt) },
    { name: "owner", labels: { ...stamped(mine.id, 1, HERE, mine.startedAt), ...ownerLabels({ agent: "agent-1" }) } },
  );
  account.computers.push({ name: "next", labels: stamped(next.id, 1, HERE, next.startedAt) });
  const release = account.made.release;
  account.made.release = async (ref, how, context) => {
    assert.equal(context.oneAttempt, true);
    return release(ref, how);
  };
  const deps = { store: { ...here, runs }, computers: configured, now: () => NOW };
  const cursor = { state: 0, before: {} };
  await sweepServerComputers(deps, undefined, cursor);
  assert.deepEqual(visits, ["run-mine", "run-next"]);
  assert.deepEqual(account.released, [["local", "delete"]]);
  assert.deepEqual(account.computers.map(({ name }) => name), ["wrong-run", "newer", "owner", "foreign", "legacy", "next"]);
  visits.length = 0;
  await sweepServerComputers(deps, undefined, cursor);
  assert.deepEqual(visits, ["run-next", "run-later"]);
  assert.deepEqual(account.released, [["local", "delete"], ["next", "delete"]]);
});

test("scoped recovery wraps past the lifetime window and visits a newly ended run", async () => {
  const account = provider("kernel", [], { lifetime: "vendor", listing: "scoped" });
  const cutoff = NOW - account.made.capabilities().maxLifetimeMs;
  const row = (id, startedAt, endedAt) => ({ ...RUNS["run-mine"], id, startedAt, endedAt });
  const older = Array.from({ length: 120 }, (_, i) => row(`old-${i}`, cutoff - i - 1, cutoff - i - 1));
  const boundary = row("on-boundary", cutoff, cutoff);
  const rows = [row("recent", ENDED, ENDED), boundary, ...older];
  const db = store();
  db.runs.get = async (id) => rows.find((run) => run.id === id);
  db.runs.list = async ({ state, before, limit }) => rows.filter((run) => run.state === state && (!before || run.startedAt < before.startedAt)).slice(0, limit);
  const visits = [];
  const list = account.made.list;
  account.made.listForRecovery = async (runId) => {
    visits.push(runId);
    return list();
  };
  const deps = { store: { ...db, settings: settingsFor(HERE) }, computers: computers([account], { KERNEL_KEY: "fake" }), now: () => NOW };
  const cursor = { state: 0, before: {} };
  await sweepServerComputers(deps, undefined, cursor);
  assert.deepEqual(visits, ["recent", "on-boundary"]);
  rows.unshift(row("fresh", ENDED + 1, ENDED + 1));
  account.computers.push({ name: "fresh-session", labels: stamped("fresh", 1, HERE, ENDED + 1) });
  for (let pass = 0; pass < 3 && account.released.length === 0; pass++) await sweepServerComputers(deps, undefined, cursor);
  assert.deepEqual(account.released, [["fresh-session", "delete"]], "the fresh session is found within three passes");
  assert.deepEqual(visits.filter((id) => id.startsWith("old-")), [], "no old run reaches the vendor");
});

for (const first of ["short", "long"]) test(`scoped recovery uses each provider's horizon with the ${first} provider first`, async () => {
  const hour = 60 * 60_000;
  const short = provider("browserbase", [], { lifetime: "vendor", listing: "scoped" });
  const long = provider("kernel", [], { lifetime: "vendor", listing: "scoped" });
  short.made.recoveryLookbackMs = 24 * hour;
  const visits = { browserbase: [], kernel: [] };
  for (const [account, maxLifetimeMs] of [[short, 6 * hour], [long, 72 * hour]]) {
    const capabilities = account.made.capabilities;
    account.made.capabilities = () => ({ ...capabilities(), maxLifetimeMs });
    account.made.listForRecovery = async (runId) => {
      visits[account.made.id].push(runId);
      return { ok: true, value: [] };
    };
  }
  const recent = { ...RUNS["run-mine"], startedAt: NOW - 12 * hour, endedAt: NOW - 12 * hour };
  const older = { ...recent, id: "run-older", startedAt: NOW - 30 * hour, endedAt: NOW - 30 * hour };
  const db = store({ [recent.id]: recent, [older.id]: older });
  db.runs.list = async ({ state }) => state === "ended" ? [recent, older] : [];
  const configured = computers(first === "short" ? [short, long] : [long, short], { BROWSERBASE_KEY: "fake", KERNEL_KEY: "fake" });
  await sweepServerComputers({ store: { ...db, settings: settingsFor(HERE) }, computers: configured, now: () => NOW });
  assert.deepEqual(visits, { browserbase: [recent.id], kernel: [recent.id, older.id] });
});

test("a rate-limited scoped list ends the provider's pass without a release", async () => {
  const { account, configured, here } = sharedAccount("kernel", 1, { lifetime: "vendor", listing: "scoped" });
  const first = { ...await here.runs.get("run-mine"), startedAt: 2 };
  const second = { ...first, id: "run-second", startedAt: 1 };
  const calls = [];
  account.made.listForRecovery = async (run) => {
    calls.push(run);
    return { ok: false, error: { code: "limit", message: "too many requests" } };
  };
  const rows = [first, second];
  const runs = { ...here.runs, get: async (id) => rows.find((run) => run.id === id), list: async ({ state }) => state === "ended" ? rows : [] };
  const [result] = await sweepServerComputers({ store: { ...here, runs }, computers: configured, now: () => NOW });
  assert.deepEqual(calls, ["run-mine"]);
  assert.equal(result.swept.error.code, "limit");
  assert.deepEqual(account.released, []);
});

test("a Kernel sweep uses at most four list pages, one release and seven confirmation reads", async () => {
  const calls = [];
  let active = 0;
  let peak = 0;
  let confirms = 0;
  const made = new KernelProvider({
    apiKey: "fake", sleep: async () => {},
    fetch: async (input, { method }) => {
      const url = new URL(input);
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        if (url.pathname === "/browsers") {
          const run = url.searchParams.get("tags[agentrun.run]");
          const offset = url.searchParams.get("offset");
          assert.equal(url.searchParams.get("status"), "active");
          calls.push([method, run, offset]);
          const rows = offset === "0" ? [] : [{ session_id: run, tags: stamped(run, 1, HERE, run === "run-mine" ? first.startedAt : second.startedAt) }];
          return Response.json(rows, { headers: offset === "0" ? { "x-has-more": "true", "x-next-offset": "100" } : {} });
        }
        calls.push([method, url.pathname]);
        if (method === "DELETE") return new Response(null, { status: 204 });
        return ++confirms < 7 ? Response.json({ session_id: "run-mine" }) : new Response(null, { status: 404 });
      } finally {
        active--;
      }
    },
  });
  const first = { ...RUNS["run-mine"], startedAt: 2 };
  const second = { ...first, id: "run-second", startedAt: 1 };
  const db = store({ [first.id]: first, [second.id]: second });
  db.runs.list = async ({ state }) => state === "ended" ? [first, second] : [];
  const [result] = await sweepServerComputers({ store: { ...db, settings: settingsFor(HERE) }, computers: computers([{ made }], { KERNEL_KEY: "fake" }), now: () => NOW });
  assert.deepEqual(calls, [
    ["GET", first.id, "0"], ["GET", first.id, "100"], ["GET", second.id, "0"], ["GET", second.id, "100"],
    ["DELETE", "/browsers/run-mine"], ...Array.from({ length: 7 }, () => ["GET", "/browsers/run-mine"]),
  ]);
  assert.equal(peak, 1);
  assert.deepEqual(result.swept.value.deleted, ["run-mine"]);
});

test("a Browserbase sweep uses at most four status reads, one release and seven confirmation reads", async () => {
  const calls = [];
  let active = 0;
  let peak = 0;
  const projectId = "fixture-project";
  const made = new BrowserbaseProvider({
    apiKey: "fake", projectId, confirm: { polls: 12, intervalMs: 1 }, sleep: async () => {},
    fetch: async (input, { method, body }) => {
      const url = new URL(input);
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        if (url.pathname === "/v1/sessions") {
          const q = url.searchParams.get("q");
          const run = /^user_metadata\['agentrun_run'\]:'([^']+)'$/.exec(q)?.[1];
          const status = url.searchParams.get("status");
          calls.push([method, run, status]);
          return Response.json(status === "RUNNING" ? [{ id: run, projectId, status, userMetadata: { agentrun_run: run, agentrun_epoch: "1", agentrun_run_server: HERE, agentrun_run_start: String(run === "run-mine" ? first.startedAt : second.startedAt) } }] : []);
        }
        calls.push([method, url.pathname]);
        if (method === "POST") {
          assert.deepEqual(JSON.parse(body), { projectId, status: "REQUEST_RELEASE" });
          return new Response(null, { status: 204 });
        }
        return Response.json({ id: "run-mine", status: "RUNNING" });
      } finally {
        active--;
      }
    },
  });
  const first = { ...RUNS["run-mine"], startedAt: 2 };
  const second = { ...first, id: "run-second", startedAt: 1 };
  const db = store({ [first.id]: first, [second.id]: second });
  db.runs.list = async ({ state }) => state === "ended" ? [first, second] : [];
  const [result] = await sweepServerComputers({ store: { ...db, settings: settingsFor(HERE) }, computers: computers([{ made }], { BROWSERBASE_KEY: "fake" }), now: () => NOW });
  assert.deepEqual(calls, [
    ["GET", first.id, "PENDING"], ["GET", first.id, "RUNNING"], ["GET", second.id, "PENDING"], ["GET", second.id, "RUNNING"],
    ["POST", "/v1/sessions/run-mine"], ...Array.from({ length: 7 }, () => ["GET", "/v1/sessions/run-mine"]),
  ]);
  assert.equal(peak, 1);
  assert.equal(result.swept.error.code, "timeout");
});

test("a Render sweep recovers only its marked terminal sandbox and bounds reads to the candidate", async () => {
  const run = "run-mine";
  const legacy = (name) => `${name}-r${runHash(run)}-e1`;
  const versioned = (name, runId, server) => `${name}-v3-${hashOf(runId, server)}-1-${BigInt(`0x${server}`).toString(36)}`;
  const names = Array.from({ length: 5 }, (_, i) => `computer-${String(i + 1).padStart(12, "0")}`);
  const rows = [versioned(names[0], run, HERE), versioned(names[1], run, THERE), legacy(names[2]), legacy(names[3]), versioned(names[4], "run-live", HERE)]
    .map((name, i) => ({ id: `sbx-${i + 1}`, name, status: "running", plan: "1c-2g" }));
  const calls = [];
  let active = 0;
  let peak = 0;
  let denyList = false;
  const made = new RenderProvider({
    apiKey: "fake", ownerId: "tea-test", timeouts: { pollMs: 1 },
    fetch: async (input, { method }) => {
      const url = new URL(input);
      calls.push(`${method} ${url.pathname}`);
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        if (url.pathname === "/v1/sandboxes") {
          assert.deepEqual([...url.searchParams], [["ownerId", "tea-test"], ["limit", "100"]]);
          if (denyList) return Response.json({ message: "not allowed" }, { status: 401 });
          return Response.json(rows.filter(({ status }) => status === "running").map((sandbox) => ({ sandbox, cursor: sandbox.id })));
        }
        const id = url.pathname.split("/")[3] ?? url.hostname.split(".")[0];
        const row = rows.find((one) => one.id === id);
        assert.ok(row, `unexpected request for ${id}`);
        if (url.pathname.endsWith("/runs/sync/token")) return Response.json({ token: "fixture-token", uri: `https://${id}.fixture.example/runs/sync` });
        if (url.pathname === "/runs/sync") {
          const labels = row.id === "sbx-4" ? stamped(run, 1, HERE) : { ...stamped(run, 1, THERE), "agentrun.computer.name": names[0] };
          return Response.json({ stdout: JSON.stringify(labels), stderr: "", exit_code: 0 });
        }
        if (url.pathname.endsWith("/terminate")) {
          row.status = "terminated";
          return new Response(null, { status: 204 });
        }
        return Response.json(row);
      } finally { active--; }
    },
  });
  const registry = computers([{ made }], { RENDER_KEY: "fake" });
  const ours = { ...store(), settings: settingsFor(HERE) };
  const foreign = { ...store({ [run]: { ...RUNS["run-live"], id: run } }), settings: settingsFor(THERE) };
  const deps = { store: ours, computers: registry, now: () => NOW };
  const [result] = await sweepServerComputers(deps);
  assert.deepEqual(result?.swept.value?.deleted, [names[0]]);
  assert.deepEqual(calls, ["GET /v1/sandboxes", "GET /v1/sandboxes/sbx-1", "POST /v1/sandboxes/sbx-1/runs/sync/token", "POST /runs/sync",
    "GET /v1/sandboxes/sbx-1", "POST /v1/sandboxes/sbx-1/terminate", "GET /v1/sandboxes/sbx-1", "GET /v1/sandboxes/sbx-1"]);
  assert.equal(peak, 1);
  calls.length = 0;
  await sweepServerComputers(deps);
  await sweepServerComputers({ ...deps, store: foreign });
  await sweepServerComputers({ ...deps, store: { ...ours, settings: { putIfAbsent: async () => { throw Error("unreadable"); } } } });
  assert.deepEqual(calls, ["GET /v1/sandboxes"]);
  calls.length = 0;
  denyList = true;
  const [denied] = await sweepServerComputers(deps);
  assert.equal(denied.swept.error?.code, "denied");
  assert.deepEqual(calls, ["GET /v1/sandboxes"]);
  assert.deepEqual(rows.slice(1).map(({ status }) => status), Array(4).fill("running"));
});

for (const listing of ["bulk", "scoped"]) test(`the ${listing} vendor sweep recovers a terminal run's computer after its end could not release it`, async () => {
  const stamp = (run, epoch) => stamped(run, epoch, HERE);
  const daytona = provider("daytona", [{ name: "ended", labels: stamp("run-mine", 1), deadline: new Date(NOW + 60_000) }], { lifetime: "vendor", listing });
  if (listing === "scoped") daytona.made.listForRecovery = daytona.made.list;
  const release = daytona.made.release;
  let attempts = 0;
  daytona.made.release = async () => ({ ok: false, error: { code: ++attempts < 3 ? "unreachable" : "refused", message: "the vendor did not release the computer" } });
  assert.equal((await daytona.made.release({ id: "ended", name: "ended" }, "delete")).ok, false);
  const testStore = store({
    ...RUNS,
    "run-mine": { ...RUNS["run-mine"], revisionId: "rev" },
    "run-purged": { ...RUNS["run-mine"], id: "run-purged", purgedAt: NOW },
    "run-imported": { ...RUNS["run-mine"], id: "run-imported", importedFrom: { source: "codex", session: "session" } },
    "run-held": { ...RUNS["run-mine"], id: "run-held", held: 1 },
  });
  const list = testStore.runs.list;
  testStore.runs.list = async ({ state } = {}) => (await list()).filter((run) => !state || state === run.state);
  const deps = {
    store: { ...testStore, settings: settingsFor(HERE) },
    computers: computers([daytona], { DAYTONA_KEY: "k" }),
    now: () => NOW,
  };
  const log = [];
  await runEndComputers({
    store: { ...deps.store, runs: { ...deps.store.runs, launch: async () => ({ body: {} }) }, agents: { revision: async () => ({ body: { computer: { kind: "desktop", provider: "daytona" } } }) } },
    computers: { ...deps.computers, launch() {}, launches: () => false },
    log: (line) => log.push(line), retryMs: 1,
  })({ runId: "run-mine", epoch: 1, startedAt: START });
  assert.equal(attempts, 3, "the claim release and both run-end attempts failed");
  assert.match(log.join("\n"), /its computers could not be let go/);
  assert.deepEqual(daytona.released, []);

  daytona.made.release = release;
  const controls = [
    { name: "live", labels: stamp("run-live", 2), deadline: PAST },
    { name: "parked", labels: stamp("run-parked", 2) },
    { name: "unknown-run", labels: stamp("run-elsewhere", 1), deadline: PAST },
    { name: "newer", labels: stamp("run-mine", 2) },
    { name: "unknown-epoch", labels: { "agentrun.run": "run-mine", "agentrun.run.server": HERE }, deadline: PAST },
    { name: "hash-only", labels: { "agentrun.run.hash": runHash("run-mine"), "agentrun.run.server": HERE, "agentrun.epoch": "1" }, deadline: PAST },
    { name: "hash-mismatch", labels: { ...stamp("run-mine", 1), "agentrun.run.hash": runHash("run-elsewhere") }, deadline: PAST },
    { name: "purged", labels: stamp("run-purged", 1), deadline: PAST },
    { name: "imported", labels: stamp("run-imported", 1), deadline: PAST },
    { name: "agent-owned", labels: { ...stamp("run-mine", 1), ...ownerLabels({ agent: "agent-1", server: HERE, idleTtlMs: 1_000 }) }, deadline: PAST },
    { name: "held", labels: stamp("run-held", 1), deadline: PAST },
  ];
  daytona.computers.push(...controls);
  await sweepServerComputers(deps);
  await sweepServerComputers(deps);
  assert.deepEqual(daytona.released, [["ended", "delete"]]);
  assert.deepEqual(daytona.computers, controls);
});

test("the vendor sweep rechecks the terminal run after marking a kept computer", async (t) => {
  const real = await openSqliteStore({ dataDir: dataDir(t), role: "server" });
  t.after(() => real.close());
  const kept = { provider: "daytona", kind: "sandbox", id: "kept", name: "kept", epoch: 1, until: NOW + 60_000 };
  await real.settings.put(keptKeyOf("run-mine"), kept);
  await real.settings.put(SERVER_ID_KEY, { v: 1, id: HERE });
  const daytona = provider("daytona", [{ name: "kept", labels: stamped("run-mine", 1, HERE) }], { lifetime: "vendor", listing: "bulk" });
  const db = store();
  const get = db.runs.get;
  db.runs.get = async (id) => (await readKept(real.settings, id))?.ending ? { ...await get(id), purgedAt: NOW } : get(id);
  const [one] = await sweepServerComputers({ store: { ...db, settings: real.settings }, computers: computers([daytona], { DAYTONA_KEY: "k" }), now: () => NOW });
  assert.equal((await readKept(real.settings, "run-mine")).ending, true);
  assert.equal(one.swept.ok, false);
  assert.deepEqual(daytona.released, []);
});

test("the vendor sweep leaves a replacement keep for the same computer untouched", async (t) => {
  const real = await openSqliteStore({ dataDir: dataDir(t), role: "server" });
  t.after(() => real.close());
  const kept = { provider: "daytona", kind: "sandbox", id: "kept", name: "kept", epoch: 1, until: NOW + 60_000 };
  const replacement = { ...kept, epoch: 2, until: NOW + 120_000 };
  const key = keptKeyOf("run-mine");
  await real.settings.put(key, kept);
  await real.settings.put(SERVER_ID_KEY, { v: 1, id: HERE });
  let replaced = false;
  const settings = {
    ...real.settings,
    async replaceIf(key, was, value) {
      if (!replaced) {
        await real.settings.put(key, replacement);
        replaced = true;
      }
      return real.settings.replaceIf(key, was, value);
    },
  };
  const daytona = provider("daytona", [{ name: "kept", labels: stamped("run-mine", 1, HERE) }], { lifetime: "vendor", listing: "bulk" });
  const db = store();
  db.runs.get = async (id) => replaced ? { ...RUNS[id], state: "parked", epoch: replacement.epoch } : RUNS[id];

  const [one] = await sweepServerComputers({ store: { ...db, settings }, computers: computers([daytona], { DAYTONA_KEY: "k" }), now: () => NOW });
  assert.equal(replaced, true);
  assert.equal(one.swept.ok, false);
  assert.deepEqual(daytona.released, []);
  assert.deepEqual(await real.settings.get(key), replacement);
});

const east = "aws-us-east-1", west = "aws-us-west-2";
const eastKey = "fake-east", westKey = "fake-west";
const diskEnv = { AGENTRUN_ARCHIL_PLACEMENT: `agent=${east}`, AGENTRUN_ARCHIL_REGION: west, ARCHIL_API_KEY: westKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey };

async function unusedDisk(settings, diskId, region = east, scope = { kind: "agent", id: "agent-1" }) {
  const key = `archil.unused-disk.${region}.${diskId}`;
  await settings.put(key, { diskId, region, scope });
  return key;
}

test("without placement the janitor never scans unused Archil disks", async t => {
  const db = await sweptStore(t);
  const prefixes = [];
  const settings = over(db.settings, { all: options => {
    prefixes.push(options?.prefix);
    return db.settings.all(options);
  } });
  const janitor = startJanitor({ store: { ...db, settings }, computers: computers([], {}),
    env: { AGENTRUN_ARCHIL_REGION: west, ARCHIL_API_KEY: westKey }, log: assert.fail });
  await janitor.first;
  await janitor.close();
  assert.ok(!prefixes.includes("archil.unused-disk."));
});

test("the janitor retries unused Archil disks in their own accounts and clears only confirmed deletes and 404s", async t => {
  const db = await sweptStore(t);
  const id = "dsk-1000000000000001", gone = "dsk-1000000000000002", published = "dsk-1000000000000003";
  const agent = await unusedDisk(db.settings, id);
  const workspace = await unusedDisk(db.settings, gone, west, { kind: "workspace", id: null });
  await db.settings.put("archil.agent.agent-1", { diskId: published });
  await db.settings.put("archil.workspace-disk", { diskId: published, region: east });
  let refuse = true;
  const old = archilControlFetch({ region: east, strict: true, disks: [{ id }], answer: () =>
    refuse ? { status: 503, body: { error: "try later" } } : undefined });
  const home = archilControlFetch({ region: west, strict: true });
  const log = [];
  const fetch = (url, init) => (new URL(url).host.includes("us-east-1") ? old : home).fetch(url, init);
  const pass = async (env) => {
    const janitor = startJanitor({ store: db, computers: computers([], {}), env, mountControl: { fetch }, log: line => log.push(line) });
    await janitor.first;
    await janitor.close();
  };
  await pass(diskEnv);
  assert.equal(await db.settings.get(workspace), undefined, "404 is already gone");
  assert.equal(home.requests[0].authorization, `Bearer ${westKey}`);
  assert.equal((await db.settings.get(agent)).diskId, id, "503 is retried");
  assert.match(log.join("\n"), /try later/);
  refuse = false;
  // Removing the placement rule leaves both accounts and their outstanding deletes.
  const { AGENTRUN_ARCHIL_PLACEMENT, ...keysOnly } = diskEnv;
  await pass(keysOnly);
  assert.ok(!old.disks.has(id));
  assert.equal(await db.settings.get(agent), undefined);
  assert.deepEqual(old.requests.map(r => [r.method, r.authorization]), [["DELETE", `Bearer ${eastKey}`], ["DELETE", `Bearer ${eastKey}`]]);
});

test("the janitor leaves a published Archil disk alone and preserves a cleanup row replaced during delete", async t => {
  const db = await sweptStore(t);
  const published = "dsk-1000000000000001", other = "dsk-2000000000000002";
  const obsolete = await unusedDisk(db.settings, published);
  const key = await unusedDisk(db.settings, other);
  await db.settings.put("archil.agent.agent-1", { diskId: published, pending: true });
  const control = archilControlFetch({ region: east, strict: true, disks: [{ id: published }, { id: other }] });
  const replacement = { diskId: other, region: east, scope: { kind: "agent", id: "another" } };
  const fetch = async (url, init) => {
    const result = await control.fetch(url, init);
    if (url.endsWith(other)) await db.settings.put(key, replacement);
    return result;
  };
  const janitor = startJanitor({ store: db, computers: computers([], {}), env: diskEnv, mountControl: { fetch }, log: () => {} });
  await janitor.first;
  await janitor.close();
  assert.deepEqual([...control.disks.keys()], [published]);
  assert.equal(await db.settings.get(obsolete), undefined, "a later publish cancels the stale cleanup");
  assert.deepEqual(await db.settings.get(key), replacement);
});

test("the janitor cancels unused disk cleanup for a launch binding or a run that named the disk", async t => {
  const db = await sweptStore(t);
  const bound = "dsk-1000000000000001", named = "dsk-2000000000000002", purged = "dsk-3000000000000003";
  const ids = [bound, named, purged];
  await db.settings.put("archil.agent.agent-1", { diskId: "dsk-4000000000000004" });
  for (const id of ids) await unusedDisk(db.settings, id);
  await db.settings.put(`archil.launch.${bound}`, { workspace: "team-b" });
  for (const [id, diskId] of [["using", named], ["past", purged]]) {
    const body = launchBody({ input: { content: "Work." }, title: "t", place: { mode: "runner" }, archilDisk: { kind: "launch", diskId } });
    await db.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body });
  }
  await db.runs.update(await db.claim("past", "runner-a"), { state: "ended", costUsd: 0 });
  await db.runs.purge("past", { meters: null, spend: { usd: 0 }, learning: null });
  const control = archilControlFetch({ region: east, strict: true, disks: ids.map(id => ({ id })) });
  const janitor = startJanitor({ store: db, computers: computers([], {}), env: diskEnv, mountControl: { fetch: control.fetch }, log: () => {} });
  await janitor.first;
  await janitor.close();
  assert.deepEqual([...control.disks.keys()], ids);
  assert.deepEqual(control.requests, []);
  assert.deepEqual(await db.settings.all({ prefix: "archil.unused-disk." }), []);
  assert.deepEqual(await db.settings.get(`archil.launch.${bound}`), { workspace: "team-b" });
});

test("the janitor reports an error if an agent publishes the disk during its deletion", async t => {
  const db = await sweptStore(t);
  const id = "dsk-1000000000000001", other = "dsk-2000000000000002";
  await db.settings.put("archil.agent.agent-1", { diskId: "dsk-3000000000000003" });
  await unusedDisk(db.settings, id);
  await unusedDisk(db.settings, other);
  const control = archilControlFetch({ region: east, strict: true, disks: [{ id }, { id: other }] });
  const fetch = async (url, init) => {
    if (init.method === "DELETE" && url.endsWith(id)) await db.settings.put("archil.agent.agent-1", { diskId: id });
    return control.fetch(url, init);
  };
  const log = [];
  const janitor = startJanitor({ store: db, computers: computers([], {}), env: diskEnv, mountControl: { fetch }, log: line => log.push(line) });
  await janitor.first;
  await janitor.close();
  assert.equal(control.disks.size, 0);
  assert.deepEqual(await db.settings.get("archil.agent.agent-1"), { diskId: id });
  assert.deepEqual(await db.settings.all({ prefix: "archil.unused-disk." }), []);
  assert.deepEqual(log.map(line => line.replace(/^at=\S+ /, "")), [`event=archil_published_disk_deleted diskId=${id} region=${east} level=error`]);
});

test("a failed owner read after deletion is reported without scheduling the disk for deletion again", async t => {
  const db = await sweptStore(t);
  const id = "dsk-1000000000000001";
  const key = await unusedDisk(db.settings, id);
  await db.settings.put("archil.agent.agent-1", { diskId: "dsk-2000000000000002" });
  const control = archilControlFetch({ region: east, strict: true, disks: [{ id }] });
  const settings = over(db.settings, { get: async name => {
    if (name === "archil.agent.agent-1" && !control.disks.has(id)) throw new Error("store offline");
    return db.settings.get(name);
  } });
  const log = [];
  const janitor = startJanitor({ store: over(db, { settings }), computers: computers([], {}), env: diskEnv,
    mountControl: { fetch: control.fetch }, log: line => log.push(line) });
  await janitor.first;
  await janitor.close();
  assert.equal(control.disks.size, 0);
  assert.equal(await db.settings.get(key), undefined);
  assert.deepEqual(log.map(line => line.replace(/^at=\S+ /, "")), [`event=archil_disk_delete_check_failed diskId=${id} region=${east} level=error`]);
});

test("a missing disk owner is logged once per key until the cleanup record expires after seven days", async t => {
  const db = await sweptStore(t);
  const ids = ["dsk-1000000000000001", "dsk-2000000000000002"];
  const keys = [await unusedDisk(db.settings, ids[0]), await unusedDisk(db.settings, ids[1], east, { kind: "workspace", id: null })];
  const rows = () => db.settings.all({ prefix: "archil.unused-disk." });
  const expires = (await rows()).map(row => row.updatedAt + 7 * 24 * 60 * 60_000);
  let now = Math.min(...expires) - 1, scans = 0;
  const settings = over(db.settings, { all: async filter => {
    if (filter.prefix === "archil.unused-disk.") scans++;
    return db.settings.all(filter);
  } });
  const store = over(db, { settings, sealedKeys: over(db.sealedKeys, { clock: async () => now }) });
  const control = archilControlFetch({ region: east, strict: true, disks: ids.map(id => ({ id })) });
  const log = [];
  const janitor = startJanitor({ store, computers: computers([], {}), env: diskEnv, mountControl: { fetch: control.fetch },
    everyMs: 20, log: line => log.push(line) });
  t.after(() => janitor.close());
  await janitor.first;
  await until(async () => scans >= 3, "two full sweeps with the same missing owners");
  assert.equal((await rows()).length, 2);
  for (const key of keys) assert.equal(log.filter(line => line.includes(key)).length, 1);
  now = Math.max(...expires);
  await until(async () => (await rows()).length === 0, "the expired cleanup records to go");
  for (const key of keys) {
    const lines = log.filter(line => line.includes(key));
    assert.equal(lines.length, 2);
    assert.match(lines[0], /owner row is missing/);
    assert.match(lines[1], /7 days.*kept the disk/);
  }
  assert.deepEqual(control.requests, []);
  assert.deepEqual([...control.disks.keys()], ids);
});

test("an already expired cleanup record with no owner is dropped once even with Archil off", async t => {
  const db = await sweptStore(t);
  const key = await unusedDisk(db.settings, "dsk-1000000000000001");
  const now = (await db.sealedKeys.clock()) + 8 * 24 * 60 * 60_000;
  const store = over(db, { sealedKeys: over(db.sealedKeys, { clock: async () => now }) });
  const log = [];
  const janitor = startJanitor({ store, computers: computers([], {}), env: { AGENTRUN_ARCHIL_PLACEMENT: `agent=${east}` }, log: line => log.push(line) });
  await janitor.first;
  await janitor.close();
  assert.equal(await db.settings.get(key), undefined);
  assert.equal(log.length, 1);
  assert.ok(log[0].includes(key));
  assert.match(log[0], /7 days.*kept the disk/);
});

test("expiry keeps cleanup records with a damaged owner or a concurrent replacement", async t => {
  const db = await sweptStore(t);
  const damaged = await unusedDisk(db.settings, "dsk-1000000000000001");
  await db.settings.put("archil.agent.agent-1", { diskId: "unreadable" });
  const diskId = "dsk-2000000000000002";
  const key = await unusedDisk(db.settings, diskId, east, { kind: "workspace", id: null });
  const replacement = { diskId, region: east, scope: { kind: "workspace", id: "other" } };
  const settings = over(db.settings, { removeIf: async (name, value) => {
    if (name === key) await db.settings.put(key, replacement);
    return db.settings.removeIf(name, value);
  } });
  const now = (await db.sealedKeys.clock()) + 8 * 24 * 60 * 60_000;
  const store = over(db, { settings, sealedKeys: over(db.sealedKeys, { clock: async () => now }) });
  const control = archilControlFetch({ region: east, strict: true });
  const log = [];
  const janitor = startJanitor({ store, computers: computers([], {}), env: diskEnv, mountControl: { fetch: control.fetch }, log: line => log.push(line) });
  await janitor.first;
  await janitor.close();
  assert.ok(await db.settings.get(damaged));
  assert.deepEqual(await db.settings.get(key), replacement);
  assert.deepEqual(control.requests, []);
  assert.equal(log.length, 1);
  assert.ok(log[0].includes(damaged));
});

test("the janitor limits unused disk retries and never substitutes a default key for a missing region", async t => {
  const db = await sweptStore(t);
  const missing = await unusedDisk(db.settings, "dsk-0000000000000000");
  await db.settings.put("archil.agent.agent-1", { diskId: "dsk-9999999999999999" });
  for (let i = 1; i <= 20; i++) await unusedDisk(db.settings, `dsk-${String(i).padStart(16, "0")}`, west);
  const control = archilControlFetch({ region: west, strict: true });
  const log = [];
  const janitor = startJanitor({ store: db, computers: computers([], {}), env: { AGENTRUN_ARCHIL_REGION: west, ARCHIL_API_KEY: westKey, AGENTRUN_ARCHIL_PLACEMENT: `agent=${east}` },
    mountControl: { fetch: control.fetch }, log: line => log.push(line) });
  await janitor.first;
  await janitor.close();
  assert.match(log.join("\n"), /ARCHIL_API_KEY_AWS_US_EAST_1/);
  assert.ok(await db.settings.get(missing));
  assert.ok(control.requests.length > 0 && control.requests.length < 20);
  assert.ok(!control.requests.some(r => r.path.endsWith("dsk-0000000000000000")));
  assert.equal((await db.settings.all({ prefix: "archil.unused-disk." })).length, 21 - control.requests.length);
});

test("the janitor bounds unused Archil disk cleanup as a whole and starts after a stalled delete next time", { timeout: 10_000 }, async t => {
  const db = await sweptStore(t);
  const stuck = "dsk-1000000000000001", later = "dsk-2000000000000002";
  const stalled = await unusedDisk(db.settings, stuck);
  const next = await unusedDisk(db.settings, later);
  await db.settings.put("archil.agent.agent-1", { diskId: "dsk-3000000000000003" });
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, signal: init.signal });
    if (url.endsWith(stuck)) return new Promise(() => {});
    return new Response(null, { status: 204 });
  };
  const janitor = startJanitor({ store: db, computers: computers([], {}), env: diskEnv, mountControl: { fetch },
    deleteMs: 100, everyMs: 250, log: () => {} });
  t.after(() => janitor.close());
  await janitor.first;
  assert.equal(calls.length, 1);
  assert.ok(calls[0].signal.aborted);
  await until(async () => await db.settings.get(next) === undefined, "the next sweep to pass the stalled row");
  assert.ok(calls[1].url.endsWith(later));
  assert.equal((await db.settings.get(stalled)).diskId, stuck);
});

test("the janitor sweeps at its start and then on its interval; a failing provider is said once and the others are swept", async (t) => {
  const failing = provider("modal", theThree(), { failing: true });
  const orgo = provider("orgo", theThree());
  const said = [];
  const janitor = startJanitor({ store: store(), computers: computers([failing, orgo], { MODAL_KEY: "k", ORGO_KEY: "k" }), env: {}, log: (line) => said.push(line), everyMs: 20, now: () => NOW });
  t.after(() => janitor.close());
  await janitor.first;
  assert.deepEqual(orgo.released, [["mine-late", "delete"]], "the start's sweep ended this server's late computer");
  assert.deepEqual(said, ["the computer janitor could not sweep modal's computers: modal's vendor did not answer", "the computer janitor ended orgo's computers past their deadline: mine-late"]);

  // A computer of this server that is late now: the interval's sweep ends it.
  orgo.computers.push({ name: "mine-later", labels: labels("run-mine", 1), deadline: PAST });
  await until(async () => orgo.released.length === 2, "the interval's sweep");
  assert.deepEqual(orgo.released.at(-1), ["mine-later", "delete"]);
  assert.equal(said.filter((line) => line.includes("modal")).length, 1, "the same failure is said once");
  assert.deepEqual(orgo.computers.map((one) => one.name), ["other-server", "live-held"]);
});

test("under --faux the janitor never sweeps", async () => {
  const orgo = provider("orgo", theThree());
  const janitor = startJanitor({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), env: { AGENTRUN_SERVE_FAUX: "/faux.mjs" }, log: () => {}, everyMs: 5, now: () => NOW });
  await janitor.first;
  await new Promise((resolve) => setTimeout(resolve, 30));
  await janitor.close();
  assert.deepEqual(orgo.released, []);
});

/** When a real store made its run `run` (its row's startedAt), which that run's computers carry. */
const startOf = async (store, run) => (await store.runs.get(run)).startedAt;

function dataDir(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-janitor-data-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("runs.heldAt is the store's word on a claim, by its own clock: the claim's epoch while it holds, nothing once its lease runs out", async (t) => {
  let clock = NOW;
  const server = await openSqliteStore({ dataDir: dataDir(t), role: "server", now: () => clock });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  assert.equal(await server.runs.heldAt("run-1"), undefined, "queued: no claim holds it");
  const [claim] = await server.runs.claimMany("runner-a", 1, { leaseMs: 1_000 });
  assert.equal(await server.runs.heldAt("run-1"), claim.epoch);
  clock += 2_000;
  const row = await server.runs.get("run-1");
  assert.equal(row.runner, "runner-a", "the row still names its runner");
  assert.equal(await server.runs.heldAt("run-1"), undefined, "its lease ran out on the store's clock: nothing holds it");
  assert.equal(await server.runs.heldAt("no-such-run"), undefined);
});

test("the runner process sweeps at its start when asked, with the computers its loop composed; without asking it never does", async (t) => {
  const dir = dataDir(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const env = { ...process.env, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
  delete env.AGENTRUN_SERVE_FAUX;
  const id = await serverIdOf(server);
  for (const janitor of [false, true]) {
    // run-1 is this store's; its computer's deadline has passed (the real clock: the runner's own).
    const orgo = provider("orgo", [{ name: "late", labels: labels("run-1", 0, id, await startOf(server, "run-1")), deadline: new Date(Date.now() - 60_000) }]);
    const faux = fauxLoops();
    const made = ofStore(() => ({ createLoop: faux.createLoop, computers: computers([orgo], { ORGO_KEY: "k" }), env }));
    const runner = await startRunnerProcess({ dataDir: dir, name: `runner-${janitor}`, env, createLoop: made, janitor, warn: () => {} });
    if (janitor) await until(async () => orgo.released.length === 1, "the start's sweep");
    await runner.close();
    assert.deepEqual(orgo.released, janitor ? [["late", "delete"]] : [], janitor ? "asked: swept" : "not asked: never swept");
  }
});

// The Docker computer's daemon file, which the computer package's build:daemon makes with Go (CI's build job does): the
// runner's Docker provider is made only where it is there. The fake docker never runs it.
const DAEMON = fileURLToPath(new URL("../../computer/dist/computerd-linux-amd64", import.meta.url));

test("the runner's own composition sweeps Docker past a labelled container made with no --mount: this server's late computer ends, the other is kept", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const dir = dataDir(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  // The docker CLI on PATH is the computer package's fake, which runs a --format template as Docker does (a key the
  // inspect lacks fails the call). Beside this server's late computer, one made by hand with the computer label and no
  // --mount, of a run this store doesn't have, its deadline ahead: Docker leaves HostConfig.Mounts out of its inspect.
  const PAST_ISO = new Date(Date.now() - 60_000).toISOString();
  const bare = container({ name: "computer-0000000000dd", labels: { "agentrun.run": "run-of-another-server" }, deadline: new Date(Date.now() + 3_600_000).toISOString() });
  delete bare.HostConfig.Mounts;
  bare.Mounts = [];
  const fake = fakeDocker({ containers: [container({ name: "computer-0000000000aa", labels: labels("run-1", 0, await serverIdOf(server), await startOf(server, "run-1")), deadline: PAST_ISO }), bare] });
  withEnv(t, { PATH: `${dirname(fake.program)}${delimiter}${process.env.PATH}`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SERVE_FAUX"]);
  const said = [];
  const runner = await startRunnerProcess({ dataDir: dir, name: "runner-docker", janitor: true, warn: (line) => said.push(line) });
  t.after(() => runner.close());
  await until(async () => said.some((line) => line.includes("docker's computers")), "the start's sweep of docker");
  // The one made by hand names a run and no server, so the sweep counts it.
  assert.deepEqual(said.filter((line) => line.includes("docker")).map((line) => line.replace(/^at=\S+ /, "")), ["event=computers_without_server provider=docker computers=1 past_deadline=0", "the computer janitor ended docker's computers past their deadline: computer-0000000000aa"]);
  assert.deepEqual(fake.names(), ["computer-0000000000dd"]);
});

test("the runner's start removes the egress proxies and volumes this server's runs left with no computer: never another server's, never a live computer's, never a held run's", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const dir = dataDir(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  // run-done: this store's, ended, so no claim holds it.
  await server.runs.create({ id: "run-done", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual(await server.runs.failUnclaimed("ended for the test"), ["run-done"]);
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  // Another runner holds run-1 at its claim's epoch, working on its computer D; E is an earlier claim's.
  const [claim] = await server.runs.claimMany("runner-other", 1, { leaseMs: 600_000 });
  const PAST_ISO = new Date(Date.now() - 60_000).toISOString();
  // Each proxy and volume as create made them, with the computer's spec labels (its run, epoch and server). B: this
  // server's ended run, its computer gone (a teardown that ended before its proxy). C: the same, of another server's run
  // of the same id on this Docker host. D: this server's live computer, with its proxy. E: this server's computer past
  // its deadline, which the sweep ends as before (its line says the start's sweep ran). H: run-1's, its computer gone: a
  // claim holds run-1, so it stays until no claim does (what may be deleted, 3).
  const id = await serverIdOf(server);
  const started = { "run-done": await startOf(server, "run-done"), "run-1": await startOf(server, "run-1") };
  const partsOf = (name, run, of = id) => {
    const made = allowed({ name, allow: ["pypi.org"], labels: labels(run, 1, of, started[run]) });
    return { containers: made.containers.filter((one) => one.Name !== `/${name}`), volumes: made.volumes };
  };
  const B = partsOf("computer-0000000000bb", "run-done");
  const H = partsOf("computer-0000000000b9", "run-1");
  const C = partsOf("computer-0000000000cc", "run-done", ANOTHER_SERVER);
  const D = allowed({ name: "computer-0000000000dd", allow: ["pypi.org"], labels: labels("run-1", claim.epoch, id, started["run-1"]) });
  const fake = fakeDocker({
    containers: [...B.containers, ...C.containers, ...D.containers, ...H.containers, container({ name: "computer-0000000000ee", labels: labels("run-1", 0, id, started["run-1"]), deadline: PAST_ISO })],
    volumes: [...B.volumes, ...C.volumes, ...D.volumes, ...H.volumes],
  });
  withEnv(t, { PATH: `${dirname(fake.program)}${delimiter}${process.env.PATH}`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SERVE_FAUX"]);
  const said = [];
  const runner = await startRunnerProcess({ dataDir: dir, name: "runner-docker", janitor: true, warn: (line) => said.push(line) });
  t.after(() => runner.close());
  await until(async () => said.some((line) => line.includes("past their deadline: computer-0000000000ee")), "the start's sweep of docker", 30_000).catch((error) => assert.fail(`${error.message}; said: ${said.join(" | ")}`));
  await until(async () => goneFrom(fake, "computer-0000000000bb"), "the start's sweep of docker's leftovers", 30_000);
  assert.deepEqual(fake.names().sort(), ["computer-0000000000b9-egress", "computer-0000000000cc-egress", "computer-0000000000dd", "computer-0000000000dd-egress"]);
  assert.deepEqual(fake.volumeNames().sort(), ["computer-0000000000b9-egress", "computer-0000000000cc-egress", "computer-0000000000dd-egress"]);
});

test("the leftover sweep is asked for this server's alone: a run of this store that no claim holds (by its label or its hash), or an agent's whose owner names this server; never a held run's, another server's (whatever its run id), one with no server label, an owner it can't read, nor this store's run under another server's owner", async () => {
  const orgo = provider("orgo", []);
  const asked = [];
  orgo.made.sweepLeftovers = async ({ mine }) => {
    const parts = {
      "run-label": labels("run-mine", 1),
      "run-hash": { "agentrun.run.hash": hashOf("run-parked") },
      // A claim holds run-live: its runner may be making the computer this part is of.
      "held-run": labels("run-live", 3),
      "held-hash": { "agentrun.run.hash": hashOf("run-live") },
      // An earlier run of this store's run's id (removed, then made again), by its label and by its hash.
      "earlier-run": labels("run-mine", 1, SERVER, EARLIER),
      "earlier-hash": { "agentrun.run.hash": hashOf("run-parked", SERVER, EARLIER) },
      // An owner naming another server wins over a run label of this store.
      "mine-run-other-owner": { ...labels("run-mine", 1), "agentrun.owner": "agent:agent-1", "agentrun.owner-server": "ba9876543210" },
      "other-run": labels("run-of-another-server", 1, ANOTHER_SERVER),
      "other-hash": { "agentrun.run.hash": hashOf("run-of-another-server", ANOTHER_SERVER) },
      // Another server's run of this store's run's id, by its label and by its hash.
      "same-id-other-server": labels("run-mine", 1, ANOTHER_SERVER),
      "same-id-other-hash": { "agentrun.run.hash": hashOf("run-parked", ANOTHER_SERVER) },
      // Made before computers carried a server label.
      "no-server": { "agentrun.run": "run-mine", "agentrun.epoch": "1" },
      "no-server-hash": { "agentrun.run.hash": runHash("run-parked") },
      "agent-here": { "agentrun.owner": "agent:agent-1", "agentrun.owner-server": "0123456789ab" },
      "agent-there": { "agentrun.owner": "agent:agent-1", "agentrun.owner-server": "ba9876543210" },
      "agent-unread": { "agentrun.owner": "not-an-agent", "agentrun.run": "run-mine" },
      unlabelled: {},
    };
    const removed = [];
    for (const [name, of] of Object.entries(parts)) if (await mine(of)) removed.push(name);
    asked.push(removed);
    return { ok: true, value: removed };
  };
  const agents = { get: async () => undefined, list: async () => [] };
  const swept = await sweepServerComputers({ store: { ...store(), settings: SETTINGS, agents }, computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW });
  assert.deepEqual(swept, [{ provider: "orgo", swept: { ok: true, value: { deleted: [], kept: 0, leftovers: ["run-label", "run-hash", "agent-here"] } } }]);
  assert.equal(asked.length, 1);
});

/** Parts of Docker computer `name` with its computer gone, made long ago, each carrying `labels`: a leftover by every
 *  rule but whose it is. */
const leftoverOf = (name, labels, deadline) => {
  const made = allowed({ name, allow: ["pypi.org"], labels, deadline });
  return { containers: made.containers.filter((one) => one.Name !== `/${name}`), volumes: made.volumes };
};
/** A container and a volume named as computer `name`'s proxy, without the egress label: `labels` alone. */
const lookalikeOf = (name, labels = {}) => ({ containers: [proxyReport({ id: idOf(`${name}-egress`), name: `${name}-egress`, labels, cmd: [] })], volumes: [{ Name: `${name}-egress`, Labels: labels }] });
const ownedBy = (server) => ({ "agentrun.owner": "agent:agent-1", "agentrun.owner-server": server });
/** What may be deleted (1) and (2), with `server` this server's id and `start` its run's start: none of these is this
 *  server's. */
const notMine = (run, server, start = START) => ({
  bare: leftoverOf("computer-0000000000a1", {}),
  lookalike: lookalikeOf("computer-0000000000a2"),
  // This store's run label, on parts that never had the egress label: not a computer's, whatever their name says.
  lookalikeOfMyRun: lookalikeOf("computer-0000000000a7", labels(run, 1, server, start)),
  otherRun: leftoverOf("computer-0000000000a3", { ...labels("run-of-another-server", 1, ANOTHER_SERVER), ...ownedBy(ANOTHER_SERVER) }),
  myRunOtherOwner: leftoverOf("computer-0000000000a4", { ...labels(run, 1, server, start), ...ownedBy(ANOTHER_SERVER) }),
  // Another server's run of this store's run's id.
  myRunOtherServer: leftoverOf("computer-0000000000a8", labels(run, 1, ANOTHER_SERVER, start)),
  // An earlier run of this store's run's id, removed before the run was made again.
  myRunEarlier: leftoverOf("computer-0000000000a9", labels(run, 1, server, start - 86_400_000)),
});
const KEPT = ["computer-0000000000a1-egress", "computer-0000000000a2-egress", "computer-0000000000a3-egress", "computer-0000000000a4-egress", "computer-0000000000a7-egress", "computer-0000000000a8-egress", "computer-0000000000a9-egress"];
/** Whether computer `name`'s proxy and volume are both gone from the fake host. */
const goneFrom = (fake, name) => !fake.names().includes(`${name}-egress`) && !fake.volumeNames().includes(`${name}-egress`);
const partsOfAll = (...sets) => ({ containers: sets.flatMap((one) => one.containers), volumes: sets.flatMap((one) => one.volumes) });

test("the Docker janitor cleans up legacy orphans after their deadline and clock allowance", async () => {
  const legacy = { "agentrun.run": "run-mine", "agentrun.epoch": "1" };
  const oldDeadline = new Date(NOW - SKEW_MS).toISOString();
  const recentDeadline = new Date(NOW - SKEW_MS + 1).toISOString();
  const expired = "computer-0000000000d1";
  const withinSkew = "computer-0000000000d2";
  const foreign = "computer-0000000000d3";
  const malformed = "computer-0000000000d4";
  const withoutStart = "computer-0000000000d5";
  const fake = fakeDocker(partsOfAll(
    leftoverOf(expired, legacy, oldDeadline),
    leftoverOf(withinSkew, legacy, recentDeadline),
    leftoverOf(foreign, labels("run-mine", 1, ANOTHER_SERVER), oldDeadline),
    leftoverOf(malformed, legacy, "unreadable"),
    leftoverOf(withoutStart, { ...legacy, "agentrun.run.server": SERVER }, oldDeadline),
  ));
  const result = await sweepServerComputers({ store: store(), computers: computers([{ made: fake.provider }], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.equal(result[0]?.swept.ok, true);
  assert.ok(goneFrom(fake, expired));
  assert.ok(goneFrom(fake, withoutStart));
  const remaining = [withinSkew, foreign, malformed].map((name) => `${name}-egress`);
  assert.deepEqual(fake.names().sort(), remaining);
  assert.deepEqual(fake.volumeNames().sort(), remaining);
});

test("what may be deleted (1, 2): the runner's start never removes a part with neither label, one named like a proxy without ours, another server's run (one of this store's run's id too), or this store's run under another server's owner", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const dir = dataDir(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  // run-over: this store's, ended, so no claim will take it; its own orphan shows the start's sweep ran.
  await server.runs.create({ id: "run-over", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual(await server.runs.failUnclaimed("ended for the test"), ["run-over"]);
  const id = await serverIdOf(server);
  const start = await startOf(server, "run-over");
  const others = notMine("run-over", id, start);
  const fake = fakeDocker(partsOfAll(...Object.values(others), leftoverOf("computer-0000000000a5", labels("run-over", 1, id, start))));
  withEnv(t, { PATH: `${dirname(fake.program)}${delimiter}${process.env.PATH}`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SERVE_FAUX"]);
  const said = [];
  const runner = await startRunnerProcess({ dataDir: dir, name: "runner-docker", janitor: true, warn: (line) => said.push(line) });
  t.after(() => runner.close());
  await until(async () => goneFrom(fake, "computer-0000000000a5"), "the start's sweep of docker", 30_000).catch((error) => assert.fail(`${error.message}; said: ${said.join(" | ")}`));
  assert.deepEqual(fake.names().sort(), KEPT);
  assert.deepEqual(fake.volumeNames().sort(), KEPT);
});

test("what may be deleted (1, 2): the janitor's interval sweeps never remove them either", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const fake = fakeDocker(partsOfAll(...Object.values(notMine("run-mine", SERVER)), leftoverOf("computer-0000000000a5", labels("run-mine", 1))));
  const agents = { get: async () => undefined, list: async () => [] };
  const said = [];
  const janitor = startJanitor({ store: { ...store(), agents }, computers: computers([{ made: fake.provider }], { DOCKER_KEY: "k" }), env: {}, log: (line) => said.push(line), everyMs: 20, now: () => NOW });
  t.after(() => janitor.close());
  await janitor.first;
  await until(async () => goneFrom(fake, "computer-0000000000a5"), "the start's sweep", 30_000);
  assert.ok(goneFrom(fake, "computer-0000000000a5"), `the start's sweep removed this server's orphan; said: ${said.join(" | ")}`);
  // Another orphan of this server's run, left after the start: the interval's sweep removes it, and nothing else.
  fake.add(...Object.values(leftoverOf("computer-0000000000a6", labels("run-mine", 1))));
  await until(async () => goneFrom(fake, "computer-0000000000a6"), "the interval's sweep", 30_000);
  // And one more interval after it.
  // Each sweep lists the volumes once, by its own filters; a release's list names its computer.
  const sweeps = () => fake.calls().filter((args) => args[0] === "volume" && args[1] === "ls" && !args.some((arg) => arg.includes("egress=computer-"))).length;
  const seen = sweeps();
  await until(async () => sweeps() > seen, "one more interval", 30_000);
  assert.deepEqual(fake.names().sort(), KEPT);
  assert.deepEqual(fake.volumeNames().sort(), KEPT);
});

/** A real store for a janitor's sweep: agent-1, and run-over, ended (so its orphan shows the sweep ran). */
async function sweptStore(t) {
  const server = await openSqliteStore({ dataDir: dataDir(t), role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-over", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual(await server.runs.failUnclaimed("ended for the test"), ["run-over"]);
  return server;
}
/** `target` with each method bound to it, and `over`'s in their place. */
const over = (target, replaced) => new Proxy(target, { get: (into, key) => (Object.hasOwn(replaced, key) ? replaced[key] : typeof into[key] === "function" ? into[key].bind(into) : into[key]) });

test("what may be deleted (3): a live claim's proxy is never a leftover while its computer is not made yet, however old the proxy", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const server = await sweptStore(t);
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  // Another runner holds run-1 and is making its computer: the proxy is made, the computer not yet (a slow create).
  const [claim] = await server.runs.claimMany("runner-other", 1, { leaseMs: 600_000 });
  assert.equal(claim.runId, "run-1");
  const id = await serverIdOf(server);
  const fake = fakeDocker(partsOfAll(leftoverOf("computer-0000000000b1", labels("run-1", claim.epoch, id, await startOf(server, "run-1"))), leftoverOf("computer-0000000000b2", labels("run-over", 1, id, await startOf(server, "run-over")))));
  const said = [];
  const janitor = startJanitor({ store: server, computers: computers([{ made: fake.provider }], { DOCKER_KEY: "k" }), env: {}, log: (line) => said.push(line), everyMs: 3_600_000 });
  t.after(() => janitor.close());
  await janitor.first;
  assert.ok(goneFrom(fake, "computer-0000000000b2"), `the sweep ran and removed run-over's orphan; said: ${said.join(" | ")}`);
  assert.deepEqual(fake.names(), ["computer-0000000000b1-egress"], "the live claim's proxy stays");
  assert.deepEqual(fake.volumeNames(), ["computer-0000000000b1-egress"]);
});

test("what may be deleted (3): a create that finishes and parks (claim released, computer kept) just as the leftover sweep reads its run keeps its proxy: the claim is read before the computer", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const server = await sweptStore(t);
  await server.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" });
  const [claim] = await server.runs.claimMany("runner-other", 1, { leaseMs: 600_000 });
  assert.equal(claim.runId, "run-2");
  // Another runner's create under way: its proxy made long ago, its computer not yet.
  const id = await serverIdOf(server);
  const made = allowed({ name: "computer-0000000000c1", allow: ["pypi.org"], labels: labels("run-2", claim.epoch, id, await startOf(server, "run-2")) });
  const computer = made.containers.find((one) => one.Name === "/computer-0000000000c1");
  const fake = fakeDocker(partsOfAll({ containers: made.containers.filter((one) => one !== computer), volumes: made.volumes }, leftoverOf("computer-0000000000c2", labels("run-over", 1, id, await startOf(server, "run-over")))));
  // Inside the leftover sweep, at its first read of run-2 and before that read answers, the create finishes and the run
  // parks, keeping its computer: the worst order for the sweep.
  let sweeping = false;
  let raced = false;
  const race = async () => {
    if (!sweeping || raced) return;
    raced = true;
    fake.add([computer]);
    await server.release(claim, { state: "parked" });
  };
  const runs = over(server.runs, {
    get: async (id, ...rest) => (id === "run-2" && (await race()), server.runs.get(id, ...rest)),
    heldAt: async (id, ...rest) => (id === "run-2" && (await race()), server.runs.heldAt(id, ...rest)),
  });
  const docker = over(fake.provider, { sweepLeftovers: async (context) => ((sweeping = true), fake.provider.sweepLeftovers(context)) });
  const said = [];
  const janitor = startJanitor({ store: over(server, { runs }), computers: computers([{ made: docker }], { DOCKER_KEY: "k" }), env: {}, log: (line) => said.push(line), everyMs: 3_600_000 });
  t.after(() => janitor.close());
  await janitor.first;
  assert.ok(goneFrom(fake, "computer-0000000000c2"), `the sweep ran and removed run-over's orphan; said: ${said.join(" | ")}`);
  assert.ok(raced, "the create and the park raced the leftover sweep");
  assert.equal(await server.runs.heldAt("run-2"), undefined, "no claim holds run-2 now");
  assert.deepEqual(fake.names().sort(), ["computer-0000000000c1", "computer-0000000000c1-egress"], "the kept computer and its proxy stay");
  assert.deepEqual(fake.volumeNames(), ["computer-0000000000c1-egress"]);
});

test("a computer the sweep deleted ends its run's interval at the sweep's time; one whose delete failed stays open (computer-intervals.ts)", async () => {
  const docker = provider("docker", [
    { name: "mine-late", labels: labels("run-mine", 1), deadline: PAST },
    { name: "parked-run-out", labels: labels("run-parked", 2), deadline: PAST },
  ]);
  // The vendor refuses the second delete: nothing proves it ended.
  const release = docker.made.release;
  docker.made.release = async (ref, how) => (ref.name === "parked-run-out" ? { ok: false, error: { code: "unavailable", message: "the vendor did not answer" } } : release(ref, how));
  const intervals = memoryIntervals();
  const opened = (providerId, runId) => intervals.opened({ runId, provider: "docker", providerId, kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, startedAt: NOW - 3_600_000 });
  await opened("mine-late", "run-mine");
  await opened("parked-run-out", "run-parked");
  await sweepServerComputers({ store: { ...store(), computerIntervals: intervals }, computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.deepEqual((await intervals.forRun("run-mine")).map((row) => [row.providerId, row.endedAt]), [["mine-late", NOW]]);
  assert.deepEqual((await intervals.forRun("run-parked")).map((row) => [row.providerId, row.endedAt]), [["parked-run-out", null]]);
});

test("the provider sweep marks a kept machine's row ending before it deletes the machine, whichever runner kept it; a row a claim is taking back is left, and its machine with it", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-janitor-kept-"));
  const real = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await real.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // run-mine is over. Its park's machine is pinned to runner-a, whose kept pass leaves the row while runner-a is there,
  // and whose end never ran (it died first): this server's provider sweep ends the machine.
  const kept = { provider: "docker", kind: "sandbox", id: "kept-2", name: "kept-2", epoch: 2, until: NOW + 600_000, runner: "runner-a", incarnation: "inc-a" };
  for (const row of [kept, { ...kept, taking: 3 }]) {
    await real.settings.put(keptKeyOf("run-mine"), row);
    const docker = provider("docker", [{ name: "kept-2", labels: labels("run-mine", 2, await serverIdOf(real)), deadline: new Date(NOW + 3_600_000) }]);
    /** The row as the sweep's delete finds it. */
    let atDelete;
    const release = docker.made.release;
    docker.made.release = async (ref, how) => ((atDelete = await readKept(real.settings, "run-mine")), release(ref, how));
    const swept = await sweepServerComputers({ store: { ...store(), settings: real.settings }, computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
    if (row.taking === undefined) {
      assert.deepEqual(atDelete, { ...kept, ending: true }, "its row reads ending before the sweep deletes its machine, so no claim takes it back mid-delete");
      assert.deepEqual(docker.released, [["kept-2", "delete"]]);
    } else {
      assert.deepEqual(docker.released, [], "a claim is taking it back: the sweep leaves its machine");
      assert.deepEqual(await readKept(real.settings, "run-mine"), row, "and its row as that claim marked it");
      assert.match(swept[0].swept.ok ? "" : swept[0].swept.error.message, /kept-2: .*a claim is taking it back/, "said in the sweep's words");
    }
  }
});

test("Tensorlake: a sandbox another process made whose labels can't be read (suspended, or its file unreadable) is this server's by the run hash in its name, and swept: its run over, or its deadline past; never one a claim holds, another server's, one whose name has no run hash, or one whose hash doesn't parse (review)", async () => {
  const { TensorlakeProvider } = await import("@parcha/agentrun-computer/tensorlake");
  const { API_URL, KEY, fakeRest } = await import("../../computer/test/fake-tensorlake.mjs");
  const rest = fakeRest();
  const tensorlake = new TensorlakeProvider({ apiKey: KEY, ssh2: { Client: class {} }, fetch: rest.fetch, WebSocket: class {}, apiUrl: API_URL, timeouts: { pollMs: 1 } });
  const past = Date.now() - 60_000;
  const later = Date.now() + 3_600_000;
  /** A sandbox made on the fake straight, as another server process made it, named as src/tensorlake.ts names one. */
  const made = async (computer, { run, epoch = 1, deadline = later, status = "suspended", rawRun } = {}) => {
    const runPart = rawRun ?? (run === undefined ? undefined : hashOf(run));
    const name = `${computer}${runPart === undefined ? "" : `-r${runPart}`}-e${epoch.toString(36)}-d${deadline.toString(36)}`;
    const answer = await rest.fetch(`${API_URL}/sandboxes`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ name, image: "tensorlake/ubuntu-minimal", wait: false }) });
    const { sandbox_id: id } = await answer.json();
    const one = rest.sandboxes.get(id);
    one.sandbox.status = status;
    one.file = JSON.stringify({ "agentrun.computer": "1", "agentrun.computer.name": computer, "agentrun.computer.deadline": new Date(deadline).toISOString(), "agentrun.epoch": String(epoch), ...(run === undefined ? {} : labels(run, epoch)) });
    return { computer, id };
  };
  const sweptAway = [
    await made("computer-0000000000a1", { run: "run-mine" }),
    await made("computer-0000000000a2", { run: "run-mine", status: "running" }),
    await made("computer-0000000000a3", { run: "run-parked", epoch: 2, deadline: past }),
  ];
  const left = [
    await made("computer-0000000000b1", { run: "run-parked", epoch: 2 }),
    await made("computer-0000000000b2", { run: "run-live", epoch: 3, deadline: past }),
    await made("computer-0000000000b3", { run: "run-of-another-server", deadline: past }),
    await made("computer-0000000000b7", { rawRun: hashOf("run-mine", ANOTHER_SERVER), deadline: past }),
    await made("computer-0000000000b8", { rawRun: hashOf("run-mine", SERVER, EARLIER), deadline: past }),
    await made("computer-0000000000b9", { rawRun: runHash("run-mine"), deadline: past }),
    await made("computer-0000000000b4", { deadline: past }),
    await made("computer-0000000000b5", { rawRun: "abcdefghijklmn0p", deadline: past }),
    await made("computer-0000000000b6", { rawRun: `${runHash("run-mine")}a`, deadline: past }),
  ];
  const unreadable = sweptAway[1].id;
  rest.proxy.script = (_body, one) => (one.sandbox.id === unreadable ? new Response("boom", { status: 500 }) : undefined);
  const providers = { made: tensorlake };
  const swept = await sweepServerComputers({ store: store(), computers: computers([providers], { TENSORLAKE_KEY: "k" }), now: () => Date.now() });
  assert.equal(swept.length, 1);
  assert.equal(swept[0].swept.ok, true, JSON.stringify(swept[0].swept.error));
  assert.deepEqual([...swept[0].swept.value.deleted].sort(), sweptAway.map(({ computer }) => computer), "its run over (suspended, or its file unreadable), or its deadline past");
  const status = ({ id }) => rest.sandboxes.get(id).sandbox.status;
  assert.deepEqual(sweptAway.map(status), ["terminated", "terminated", "terminated"]);
  assert.deepEqual(left.map(status), left.map(() => "suspended"), "before its deadline, held, another server's, no run hash, or a hash that doesn't parse: left");
});

// A run's end is written before its release lets its computers go: the release then makes a synced folder's final sync
// and deletes the computer. A terminal run that ended within the release's bound may still be in that release, so the
// vendor sweep leaves its computer; once the bound has passed, the sweep recovers it as before.
for (const listing of ["bulk", "scoped"]) test(`the ${listing} vendor sweep leaves a terminal run's computer while its release may still be under way`, async () => {
  const ended = NOW - 1_000;
  const run = { ...RUNS["run-mine"], endedAt: ended };
  const account = provider("daytona", [{ name: "releasing", labels: stamped("run-mine", 1, HERE) }], { lifetime: "vendor", listing });
  if (listing === "scoped") account.made.listForRecovery = account.made.list;
  const db = store({ "run-mine": run });
  db.runs.list = async ({ state } = {}) => (state && state !== run.state ? [] : [run]);
  const at = { now: NOW };
  const deps = { store: { ...db, settings: settingsFor(HERE) }, computers: computers([account], { DAYTONA_KEY: "k" }), now: () => at.now };
  await sweepServerComputers(deps, undefined, { state: 0, before: {} });
  assert.deepEqual(account.released, [], "a run that ended a second ago may still be syncing its folder: its computer is left");
  at.now = ended + releaseBoundMs() + 1;
  await sweepServerComputers(deps, undefined, { state: 0, before: {} });
  assert.deepEqual(account.released, [["releasing", "delete"]], "past the release's bound the sweep recovers it");
});

// A terminal run with no end time has no release the grace could wait for: its computer is recovered as any terminal
// run's, on either listing, never left for good.
for (const listing of ["bulk", "scoped"]) test(`the ${listing} vendor sweep recovers a terminal run's computer when the run has no end time`, async () => {
  const run = { ...RUNS["run-mine"], endedAt: null };
  const account = provider("daytona", [{ name: "unended", labels: stamped("run-mine", 1, HERE) }], { lifetime: "vendor", listing });
  if (listing === "scoped") account.made.listForRecovery = account.made.list;
  const db = store({ "run-mine": run });
  db.runs.list = async ({ state } = {}) => (state && state !== run.state ? [] : [run]);
  const deps = { store: { ...db, settings: settingsFor(HERE) }, computers: computers([account], { DAYTONA_KEY: "k" }), now: () => NOW };
  await sweepServerComputers(deps, undefined, { state: 0, before: {} });
  assert.deepEqual(account.released, [["unended", "delete"]], "recovered: no end time is no release under way");
});

test("a sweep says a provider's prepaid credit in one line, a failed read in one of its own with no words of the vendor, and sweeps the same either way", async () => {
  const reads = [
    [async () => ({ ok: true, value: { cents: 1234 } }), "provider_credit provider=orgo cents=1234"],
    [async () => ({ ok: true, value: { cents: -12 } }), "provider_credit provider=orgo cents=-12"],
    [async () => ({ ok: false, error: { code: "denied", message: "the vendor's own words" } }), "provider_credit_unread provider=orgo code=denied"],
    [async () => { throw new Error("the vendor's own words"); }, "provider_credit_unread provider=orgo code=unreachable"],
    [undefined, undefined],
  ];
  for (const [credit, line] of reads) {
    const orgo = provider("orgo", theThree());
    if (credit) orgo.made.credit = credit;
    const lines = [];
    const swept = await sweepServerComputers({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW, log: (said) => lines.push(said) });
    assert.deepEqual(swept, [{ provider: "orgo", swept: { ok: true, value: { deleted: ["mine-late"], kept: 0 } } }]);
    const said = lines.filter((one) => one.includes("credit"));
    assert.equal(said.length, line === undefined ? 0 : 1, said.join());
    if (line !== undefined) assert.ok(said[0].includes(line), said[0]);
    assert.ok(!said.join().includes("own words"));
  }
});

test("a sweep says in one line how many listed computers name a run but no server and how many of them are past their deadline, and nothing when there is none", async () => {
  const noServer = { "agentrun.run": "run-secret", "agentrun.epoch": "1" };
  const unlabelled = [
    { name: "box-ahead", labels: noServer, deadline: AHEAD },
    { name: "box-late", labels: noServer, deadline: PAST },
    { name: "box-unread", labels: noServer, deadline: undefined },
  ];
  // Each has a server its labels prove, or names no run: none of them is counted.
  const others = () => [
    ...theThree(),
    { name: "by-hash", labels: { "agentrun.run.hash": hashOf("run-live"), "agentrun.epoch": "3" }, deadline: PAST },
    { name: "owned", labels: { ...noServer, ...ownerLabels({ agent: "agent-1", server: SERVER }) }, deadline: PAST },
    { name: "no-run", labels: {}, deadline: PAST },
  ];
  for (const lifetime of ["janitor", "vendor"]) {
    for (const [listed, line] of [[[...others(), ...unlabelled], "computers_without_server provider=orgo computers=3 past_deadline=1"], [others(), undefined]]) {
      const orgo = provider("orgo", listed, { lifetime, listing: lifetime === "vendor" ? "bulk" : undefined });
      const { list } = orgo.made;
      let lists = 0;
      orgo.made.list = async (...asked) => { lists += 1; return list(...asked); };
      const lines = [];
      const swept = await sweepServerComputers({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW, log: (said) => lines.push(said) });
      assert.equal(swept[0].swept.ok, true, JSON.stringify(swept));
      assert.equal(lists, 1);
      const said = lines.filter((one) => one.includes("computers_without_server"));
      assert.equal(said.length, line === undefined ? 0 : 1, said.join());
      if (line !== undefined) assert.ok(said[0].endsWith(line), said[0]);
      assert.ok(!said.join().includes("run-secret") && !said.join().includes("box-"));
    }
  }
});

test("no credit is read where nobody reads the log, nor of a provider with no key here", async () => {
  let asked = 0;
  const orgo = provider("orgo", theThree());
  orgo.made.credit = async () => { asked += 1; return { ok: true, value: { cents: 1 } }; };
  await sweepServerComputers({ store: store(), computers: computers([orgo], { ORGO_KEY: "k" }), now: () => NOW });
  await sweepServerComputers({ store: store(), computers: computers([orgo], {}), now: () => NOW, log: () => {} });
  assert.equal(asked, 0);
});

test("terminal recovery leaves a kept computer to its row and deletes the run's and the borrowed one", async () => {
  const account = provider("modal", ["own", "offload", "keep"].map(name => ({
    name, deadline: new Date(NOW + 60_000),
    labels: { ...stamped("run-mine", 1, HERE), ...(name === "own" ? {} : { "agentrun.run.role": name }) },
  })), { lifetime: "vendor", listing: "bulk" });
  await sweepServerComputers({ store: { ...store(), settings: settingsFor(HERE) }, computers: computers([account], { MODAL_KEY: "k" }), now: () => NOW });
  assert.deepEqual(account.released.sort(), [["offload", "delete"], ["own", "delete"]]);
});

for (const mode of ["save", "stopped_at_once", "purged", "agent"]) test(`a sweep observes the folder release for ${mode}`, async () => {
  const docker = provider("docker", [{ name: "box", labels: labels("run-mine", 1), deadline: PAST }]);
  const row = { ...RUNS["run-mine"], agentId: "a", epoch: 2, purgedAt: mode === "purged" ? NOW : null };
  const db = store({ "run-mine": row });
  const { atOnceKey } = await import("../dist/store/store.js");
  db.settings = { ...SETTINGS, get: async key => key === atOnceKey(row.id) ? { started: START, epoch: 1, asked: mode === "stopped_at_once" }
    : key === "agent.purging.a" && mode === "agent" ? true : undefined };
  const writes = [], calls = [];
  db.runs.releaseNote = async (claim, note, held) => (writes.push([claim, note.computer, note.code, held]), true);
  docker.made.release = async (ref, how, context) => {
    calls.push([ref.id, how, context?.withoutSave]);
    context.onUnsaved({ code: context.withoutSave ? "stopped_at_once" : "refused", left: false });
    return { ok: true };
  };
  await sweepServerComputers({ store: db, computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW });
  assert.deepEqual(calls, [["box", "delete", mode === "save" ? undefined : true]]);
  assert.deepEqual(writes, ["agent", "purged"].includes(mode) ? [] : [[{ runId: row.id, epoch: 1 }, "box", mode === "stopped_at_once" ? "stopped_at_once" : "refused", false]]);
});

for (const which of ["run", "agent", "gone"]) test(`a standing computer is accounted for once after deletion of its ${which === "gone" ? "machine" : which}`, async t => {
  const { standingKey } = await import("../dist/workspace/release-folder.js");
  const real = await openSqliteStore({ dataDir: dataDir(t), role: "server" });
  t.after(() => real.close());
  const runId = "run-mine";
  const owner = { runId, startedAt: START };
  await real.settings.put(SERVER_ID_KEY, { v: 1, id: SERVER });
  const key = standingKey(owner, "docker", "old");
  await real.settings.put(key, { ...owner, provider: "docker", id: "old", since: NOW - 90_000, deadline: which === "gone" ? NOW - 30_000 : AHEAD.getTime() });
  const db = store(which === "agent" ? {} : { [runId]: { ...RUNS[runId], purgedAt: which === "run" ? NOW : null } });
  db.settings = real.settings;
  const docker = provider("docker", [
    { name: "foreign", labels: labels(runId, 1, ANOTHER_SERVER), deadline: AHEAD },
    ...(which === "gone" ? [] : [{ name: "old", labels: labels(runId, 1), deadline: AHEAD }]),
  ]);
  const calls = [], log = [], release = docker.made.release;
  docker.made.release = (ref, how, context) => {
    calls.push([ref.id, how, context?.withoutSave]);
    context.onUnsaved({ code: "stopped_at_once", left: false });
    return release(ref, how);
  };
  for (let i = 0; i < 2; i++) await sweepServerComputers({ store: db, computers: computers([docker], { DOCKER_KEY: "k" }), now: () => NOW, log: line => log.push(line) });
  assert.deepEqual(calls, which === "gone" ? [] : [["old", "delete", true]]);
  assert.equal(await real.settings.get(key), undefined);
  assert.equal(await real.settings.get("folder_unsaved:" + runId), undefined);
  const ended = log.filter(line => line.includes("unsaved_computer_ended"));
  assert.equal(ended.length, 1);
  assert.match(ended[0], which === "gone" ? /seconds=60/ : /seconds=90/);
});

async function refusingJanitor(t, deadline, others = []) {
  const box = provider("slow", [{ name: "late", labels: labels("run-mine", 1), deadline }]);
  const { release, list } = box.made;
  box.made.release = async () => ({ ok: false, error: { code: "refused", message: "busy" } });
  const lines = [];
  let now = NOW;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const job = startJanitor({
    store: store(), computers: computers([box, ...others], { SLOW_KEY: "one", FAST_KEY: "two" }),
    env: {}, log: line => lines.push(line), everyMs: 1, now: () => now,
  });
  t.after(job.close);
  await job.first;
  return {
    box, release, list, lines,
    overdue: () => lines.filter(line => line.includes("event=computers_overdue")).map(line => line.replace(/^at=\S+ /, "")),
    async tick() {
      now += 600_000;
      t.mock.timers.tick(1);
      await new Promise(setImmediate);
    },
  };
}

const overdueLine = seconds => `event=computers_overdue provider=slow computers=${seconds === null ? 0 : 1} oldest_seconds=${seconds ?? 0}`;

test("each sweep reports the oldest refused delete, the failure once and recovery once", async t => {
  const job = await refusingJanitor(t, PAST);
  await job.tick();
  await job.tick();
  assert.deepEqual(job.overdue(), [60, 660, 1260].map(overdueLine));
  assert.equal(job.lines.filter(line => line.includes("could not sweep slow's computers") && line.includes("busy")).length, 1);
  job.box.made.release = job.release;
  await job.tick();
  await job.tick();
  assert.deepEqual(job.overdue(), [60, 660, 1260, null].map(overdueLine));
});

test("only the provider with a refused delete reports overdue computers", async t => {
  const fast = provider("fast", [{ name: "late", labels: labels("run-mine", 1), deadline: PAST }]);
  const job = await refusingJanitor(t, PAST, [fast]);
  assert.deepEqual(fast.released, [["late", "delete"]]);
  assert.deepEqual(job.overdue(), [overdueLine(60)]);
});

test("an unreadable deadline ages from the first refusal across a failed list until the computer disappears", async t => {
  const job = await refusingJanitor(t, new Date(NaN));
  job.box.made.list = async () => ({ ok: false, error: { code: "unreachable", message: "offline" } });
  await job.tick();
  assert.deepEqual(job.overdue(), [overdueLine(0)]);
  job.box.made.list = job.list;
  await job.tick();
  job.box.computers.length = 0;
  await job.tick();
  await job.tick();
  assert.deepEqual(job.overdue(), [0, 1200, null].map(overdueLine));
});

test("scoped recovery keeps a refused session's age across skipped runs and the one-delete limit", async t => {
  const rows = ["first", "stuck", "next", "last"].map((id, i) => ({ ...RUNS["run-mine"], id, startedAt: START - i }));
  const db = store(Object.fromEntries(rows.map(row => [row.id, row])));
  db.runs.list = async ({ state, before, limit }) =>
    rows.filter(row => row.state === state && (!before || row.startedAt < before.startedAt)).slice(0, limit);
  const session = row => ({ name: row.id, labels: labels(row.id, 1, SERVER, row.startedAt) });
  const account = provider("kernel", [session(rows[1])], { lifetime: "vendor", listing: "scoped" });
  const visits = [], attempts = [], lines = [];
  account.made.listForRecovery = async id => {
    visits.push(id);
    return account.made.list();
  };
  const release = account.made.release;
  account.made.release = async (ref, how) => {
    attempts.push(ref.name);
    if (ref.name === "first") return release(ref, how);
    return { ok: false, error: { code: "refused", message: "busy" } };
  };
  let now = NOW;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const job = startJanitor({
    store: db, computers: computers([account], { KERNEL_KEY: "one" }), env: {},
    now: () => now, everyMs: 1, log: line => lines.push(line),
  });
  t.after(job.close);
  await job.first;
  const tick = async () => {
    now += 600_000;
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
  };
  const overdue = () => lines.filter(line => line.includes("event=computers_overdue")).map(line => line.replace(/^at=\S+ /, ""));
  const count = seconds => `event=computers_overdue provider=kernel computers=1 oldest_seconds=${seconds}`;
  await tick();
  await tick();
  assert.deepEqual(visits, ["first", "stuck", "next", "last", "first", "stuck"]);
  assert.deepEqual(attempts, ["stuck", "stuck"]);
  assert.deepEqual(overdue(), [0, 600, 1200].map(count));

  account.computers.unshift(session(rows[0]));
  await tick();
  await tick();
  assert.deepEqual(attempts, ["stuck", "stuck", "first"]);
  assert.deepEqual(overdue(), [0, 600, 1200, 1800, 2400].map(count));
  account.computers.length = 0;
  await tick();
  await tick();
  assert.deepEqual(overdue().slice(5), [count(3000), "event=computers_overdue provider=kernel computers=0 oldest_seconds=0"]);
});

function refusedSession() {
  const run = RUNS["run-mine"];
  const rows = { [run.id]: run };
  const db = store(rows);
  db.runs.list = async ({ state }) => Object.values(rows).filter(row => row.state === state);
  const short = provider("browserbase", [{ name: "session", labels: labels(run.id, 1) }], { lifetime: "vendor", listing: "scoped" });
  short.made.recoveryLookbackMs = 15 * 60_000;
  // The shared scan still covers the run after it leaves Browserbase's recovery window.
  const long = provider("kernel", [], { lifetime: "vendor", listing: "scoped" });
  long.made.listForRecovery = long.made.list;
  const visits = [], lines = [];
  short.made.listForRecovery = async id => {
    visits.push(id);
    return short.made.list();
  };
  short.made.release = async () => ({ ok: false, error: { code: "refused", message: "busy" } });
  const configured = computers([short, long], { BROWSERBASE_KEY: "one", KERNEL_KEY: "two" });
  const history = new Map();
  const cursor = { state: 0, before: {} };
  return {
    db, rows, visits, lines,
    async pass(at) {
      const results = await sweepServerComputers({
        store: db, computers: configured, now: () => at,
        log: line => { if (line.includes("event=computers_overdue")) lines.push(line.replace(/^at=\S+ /, "")); },
      }, undefined, cursor, undefined, history);
      return results.find(result => result.provider === "browserbase").swept;
    },
  };
}

for (const [reason, deleted] of [["passes the provider's lookback", false], ["is deleted", true]]) {
  test(`scoped recovery reports zero once when a refused session's run ${reason}`, async () => {
    const { pass, rows, visits, lines } = refusedSession();
    assert.equal((await pass(NOW)).error.code, "refused");
    if (deleted) delete rows["run-mine"];
    const later = NOW + (deleted ? 60_000 : 600_000);
    await pass(later);
    await pass(later + 60_000);
    assert.deepEqual(visits, ["run-mine"]);
    assert.deepEqual(lines, [
      "event=computers_overdue provider=browserbase computers=1 oldest_seconds=0",
      "event=computers_overdue provider=browserbase computers=0 oldest_seconds=0",
    ]);
  });
}

test("a failed store read keeps the refused session's age and the scoped sweep's answer", async () => {
  const { pass, db, visits, lines } = refusedSession();
  assert.equal((await pass(NOW)).error.code, "refused");
  const { get, list } = db.runs;
  db.runs.list = async () => [];
  let reads = 0;
  db.runs.get = async () => { reads++; throw new Error("store unavailable"); };
  assert.deepEqual(await pass(NOW + 60_000), { ok: true, value: { deleted: [], kept: 0 } });
  assert.equal(reads, 1);
  assert.deepEqual(visits, ["run-mine"]);
  Object.assign(db.runs, { get, list });
  assert.equal((await pass(NOW + 120_000)).error.code, "refused");
  assert.deepEqual(lines, [0, 60, 120].map(age => `event=computers_overdue provider=browserbase computers=1 oldest_seconds=${age}`));
});
