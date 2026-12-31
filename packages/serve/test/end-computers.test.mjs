// `agentrun-serve end-computers` (src/end-computers.ts): a server's own computers are ended before it is taken down, and
// no other computer is.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ownerLabels, runHash } from "@parcha/agentrun-computer";
import { endComputersMain } from "../dist/end-computers.js";
import { openSqliteStore } from "../dist/store/index.js";
import { agentComputerHoldKey, agentComputerRecordKey } from "../dist/store/store.js";
import { FOLDER_SYNC_FAILED } from "../dist/timeline/index.js";
import { serverIdOf } from "../dist/workspace/agent-computer.js";
import { nicknameOf } from "../dist/workspace/archil-mount-credential.js";
import { startJanitor } from "../dist/workspace/computer-janitor.js";
import { keptKeyOf, readKept, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { archilControlFetch } from "./archil-control-fake.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SINCE = "2026-06-01T00:00:00Z";
const BEFORE = new Date("2026-05-01T00:00:00Z");
const AFTER = new Date("2026-07-01T00:00:00Z");
const OTHER = "ffffffffffff";

/** A provider over `computers` ({ name, labels, createdAt?, state?, mount?, owner? }). `refuses`: the names whose delete it
 *  refuses; `stays`: whose delete it answers and then still lists as it was; `stops`: whose delete leaves it listed, stopped. */
function provider(computers, { id = "daytona", refuses = [], stays = [], stops = [], onRelease } = {}) {
  const released = [];
  let lists = 0;
  return {
    released,
    computers,
    get lists() { return lists; },
    made: {
      id, version: "1",
      capabilities: () => ({ lifetime: "vendor", listing: "bulk", maxLifetimeMs: 24 * 60 * 60_000 }),
      check: () => [],
      async list() {
        lists++;
        return { ok: true, value: computers.map(({ name, createdAt = AFTER, state = "running", ...rest }) => ({ ref: { id: name, name }, state, network: "none", ...(createdAt ? { createdAt } : {}), ...rest })) };
      },
      async release(ref, how) {
        released.push([ref.name, how]);
        await onRelease?.(ref);
        if (refuses.includes(ref.name)) return { ok: false, error: { code: "refused", message: "the vendor said no" } };
        const at = computers.findIndex((one) => one.name === ref.name);
        if (stops.includes(ref.name)) computers[at].state = "stopped";
        else if (!stays.includes(ref.name)) computers.splice(at, 1);
        return { ok: true, value: undefined };
      },
    },
  };
}

function computersOf(providers) {
  const PROVIDERS = providers.map(({ made }) => ({ id: made.id, label: made.id, mounts: ["sync", "bind", "archil"], keys: [{ name: `${made.id.toUpperCase()}_KEY`, option: "apiKey", required: true }] }));
  return {
    kinds: { PROVIDERS },
    providers: Object.fromEntries(providers.map(({ made }) => [made.id, async () => made])),
    keyOf: async () => "fake-key",
    keyTable: { keys: Object.fromEntries(PROVIDERS.map((entry) => [entry.id, entry.keys])), labels: {} },
  };
}

/** A server's store with one agent, and its id. */
async function server(t) {
  const data = mkdtempSync(join(tmpdir(), "end-computers-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => (await store.close(), rmSync(data, { recursive: true, force: true })));
  await store.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  return { store, data, id: await serverIdOf(store) };
}

/** Run `id`: ended, or open (queued), with no runner. */
async function run(store, id, { over = true } = {}) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
  if (over) assert.deepEqual(await store.runs.failUnclaimed("ended for the test"), [id]);
}

/** A run's computer's labels. */
const of = (runId, serverId, epoch = 1) => ({ "agentrun.run": runId, "agentrun.run.server": serverId, "agentrun.epoch": String(epoch) });

/** The command, with `args` after --made-since, over `store` and `providers`. */
async function command(store, providers, args = ["--made-since", SINCE], { env = { AGENTRUN_END_OWN_COMPUTERS: "1" }, runEnv = {}, mountControl, wrap = (one) => one, wait = async () => {} } = {}) {
  const out = [], err = [];
  let opened = 0;
  const code = await endComputersMain(args, "usage", {
    out: (line) => out.push(line), err: (line) => err.push(line), env,
    open: async () => (opened++, { store: wrap(store), computers: computersOf(providers), env: runEnv, sealKey: undefined, callMs: 2_000, wait, ...(mountControl ? { mountControl } : {}), close: async () => {} }),
  });
  return { code, out, err, opened, last: out.at(-1) };
}

const names = (made) => made.computers.map((one) => one.name);

test("without the setting nothing is listed or ended", async (t) => {
  const { store, id } = await server(t);
  const account = provider([{ name: "mine", labels: of("run-1", id) }]);
  for (const env of [{}, { AGENTRUN_END_OWN_COMPUTERS: "0" }]) {
    const said = await command(store, [account], undefined, { env });
    assert.equal(said.code, 1);
    assert.equal(said.opened, 0);
    assert.match(said.err.join("\n"), /nothing was listed or ended/);
  }
  assert.equal(account.lists, 0);
  assert.deepEqual(account.released, []);
});

test("without a time, or with one that has no zone, it is refused", async (t) => {
  const { store, id } = await server(t);
  const account = provider([{ name: "mine", labels: of("run-1", id) }]);
  for (const args of [[], ["--even-unsaved"], ["--made-since", "2026-06-01"], ["--made-since", "2026-06-01T00:00:00"], ["--made-since", SINCE, "--all"], ["--made-since", SINCE, "mine"]]) {
    const said = await command(store, [account], args);
    assert.equal(said.code, 2, args.join(" "));
    assert.equal(said.opened, 0, args.join(" "));
  }
  assert.equal(account.lists, 0);
});

test("of two servers on one account only this one's end; no label, hash only and unread labels are left and counted", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const account = provider([
    { name: "mine", labels: of("run-1", id) },
    { name: "theirs", labels: of("run-1", OTHER) },
    { name: "unlabelled", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" } },
    { name: "hash-only", labels: { "agentrun.run.hash": runHash("run-1") } },
    { name: "packed", labels: { "agentrun.packed": `run-1|${id}` } },
    { name: "their-agents", labels: ownerLabels({ agent: "agent-1", server: OTHER }) },
  ]);
  const said = await command(store, [account]);
  assert.equal(said.code, 0, said.err.join("\n"));
  assert.deepEqual(account.released, [["mine", "delete"]]);
  assert.equal(said.last, "ended 1, left 5, failed 0 (left: 2 of another server, 3 with no server's label that can be read)");
});

test("a copied store: what was made before the time is left, and so is what says no making, also with --even-unsaved", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1", { over: false });
  const account = provider([
    { name: "originals", labels: of("run-1", id), createdAt: BEFORE, mount: { kind: "sync" } },
    { name: "undated", labels: of("run-1", id), createdAt: null },
  ]);
  const said = await command(store, [account], ["--made-since", SINCE, "--even-unsaved"]);
  assert.equal(said.code, 0, said.err.join("\n"));
  assert.deepEqual(account.released, []);
  assert.equal(said.last, "ended 0, left 2, failed 0 (left: 1 made before --made-since, 1 whose making can't be read)");
});

test("the store's own record of the making dates a computer its list does not, and the earlier of the two wins", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const row = { runId: "run-1", provider: "daytona", kind: "sandbox", gpuType: null, gpuCount: 0, cpus: 1, memoryMb: 1024, diskGb: 1 };
  await store.computerIntervals.opened({ ...row, providerId: "recorded", startedAt: AFTER.getTime() });
  await store.computerIntervals.opened({ ...row, providerId: "restarted", startedAt: BEFORE.getTime() });
  const account = provider([{ name: "recorded", labels: of("run-1", id), createdAt: null }, { name: "restarted", labels: of("run-1", id) }]);
  const said = await command(store, [account]);
  assert.deepEqual(account.released, [["recorded", "delete"]], said.err.join("\n"));
  assert.equal(said.last, "ended 1, left 1, failed 0 (left: 1 made before --made-since)");
});

test("a runner still up, and a claim's hold that has not run out, each refuse; nothing is listed", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1", { over: false });
  const account = provider([{ name: "mine", labels: of("run-1", id) }]);

  await store.runners.put({ runner: "runner-up", incarnation: "one", refused: null });
  const up = await command(store, [account]);
  assert.equal(up.code, 1);
  assert.match(up.err.join("\n"), /nothing was ended: 1 runner\(s\) of this store are still there/);
  await store.runners.remove("runner-up", "one");

  await store.runs.claimMany("runner-gone", 1, { leaseMs: 600_000 });
  const held = await command(store, [account]);
  assert.equal(held.code, 1);
  assert.match(held.err.join("\n"), /nothing was ended: a claim's hold on 1 run\(s\) has not run out yet/);
  assert.equal(account.lists, 0);
});

test("a run handed back and still open: a copied folder's computer is counted and left, a mounted one's is ended", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1", { over: false });
  const [claim] = await store.runs.claimMany("runner-gone", 1, { leaseMs: 600_000 });
  await store.release(claim, { state: "parked" });
  const computers = () => [{ name: "copied", labels: of("run-1", id), mount: { kind: "sync" } }, { name: "mounted", labels: of("run-1", id), mount: { kind: "bind" } }];
  const account = provider(computers());
  const said = await command(store, [account]);
  assert.equal(said.code, 0, said.err.join("\n"));
  assert.deepEqual(account.released, [["mounted", "delete"]]);
  assert.equal(said.out[0], "2 computer(s) of this server: 1 with unsaved files (left; --even-unsaved ends them too), 0 agents' own (left; --agents-own ends them too); ending 1");
  assert.equal(said.last, "ended 1, left 1, failed 0 (left: 1 with unsaved files)");

  const all = provider(computers());
  // A run's second computer holds copies alone: never unsaved, whatever the run.
  const second = provider([{ name: "offload", labels: { ...of("run-1", id), "agentrun.run.role": "offload" } }]);
  const offload = await command(store, [second]);
  assert.deepEqual(second.released, [["offload", "delete"]], offload.err.join("\n"));

  const forced = await command(store, [all], ["--made-since", SINCE, "--even-unsaved"]);
  assert.deepEqual(all.released.map(([name]) => name), ["copied", "mounted"], forced.err.join("\n"));
  assert.match(forced.out[0], /1 with unsaved files \(ended with the rest, their files lost\), 0 agents' own .*; ending 2$/);
});

test("an ended run whose last copy failed is unsaved: by its kept computer's note, or by its journal's", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-kept");
  await run(store, "run-noted");
  const kept = { provider: "daytona", kind: "sandbox", id: "kept", name: "kept", epoch: 1, until: Date.now() + 600_000, folder: "sync" };
  await store.settings.put(keptKeyOf("run-kept"), kept);
  await store.settings.put(unsavedKeepKeyOf("agent-1", "run-kept"), { id: "kept", epoch: 1, until: kept.until });
  const journalOf = (items) => ({ conversation: async () => ({}), scanEntries: async () => ({ items }), close: async () => {} });
  const wrap = (real) => new Proxy(real, { get: (into, key) => (key === "readJournal" ? (runId, ...rest) => (runId === "run-noted" ? journalOf([{ kind: FOLDER_SYNC_FAILED, data: { computer: "noted" } }]) : into.readJournal(runId, ...rest)) : typeof into[key] === "function" ? into[key].bind(into) : into[key]) });
  const account = provider([{ name: "kept", labels: of("run-kept", id), mount: { kind: "sync" } }, { name: "noted", labels: of("run-noted", id), mount: { kind: "sync" } }]);
  const said = await command(store, [account], undefined, { wrap });
  assert.deepEqual(account.released, [], said.err.join("\n"));
  assert.equal(said.last, "ended 0, left 2, failed 0 (left: 2 with unsaved files)");
  assert.equal((await readKept(store.settings, "run-kept")).ended, undefined);

  const forced = await command(store, [account], ["--made-since", SINCE, "--even-unsaved"], { wrap });
  assert.equal(forced.code, 0, forced.err.join("\n"));
  assert.equal(forced.last, "ended 2, left 0, failed 0");
  assert.equal((await readKept(store.settings, "run-kept")).ended, true);
  assert.equal(await store.settings.get(unsavedKeepKeyOf("agent-1", "run-kept")), undefined);
});

test("a delete the provider refuses, or answers and does not do, fails the command; the rest ends", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const account = provider([{ name: "refused", labels: of("run-1", id) }, { name: "stays", labels: of("run-1", id) }, { name: "goes", labels: of("run-1", id) }], { refuses: ["refused"], stays: ["stays"] });
  const said = await command(store, [account]);
  assert.equal(said.code, 1);
  assert.equal(said.last, "ended 1, left 0, failed 2");
  assert.match(said.err.join("\n"), /computer refused: the vendor said no/);
  assert.match(said.err.join("\n"), /computer stays: it is still running after its delete/);
  assert.deepEqual(names(account), ["refused", "stays"]);
});

test("nothing there, and a store that made no server id", async (t) => {
  const { store } = await server(t);
  const none = await command(store, [provider([])]);
  assert.deepEqual([none.code, none.last], [0, "ended 0, left 0, failed 0"]);

  const data = mkdtempSync(join(tmpdir(), "end-computers-"));
  const fresh = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => (await fresh.close(), rmSync(data, { recursive: true, force: true })));
  const account = provider([{ name: "theirs", labels: of("run-1", OTHER) }]);
  const said = await command(fresh, [account]);
  assert.equal(said.code, 0);
  assert.match(said.last, /no server id/);
  assert.equal(account.lists, 0);
  assert.equal(await fresh.settings.get("server_id"), undefined, "the command makes no id");
});

test("an agent's own computer is counted and left without --agents-own, also with --even-unsaved; with it, it ends and its record goes", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const record = { v: 1, provider: "daytona", id: "own", name: "own", state: "detached", at: AFTER.toISOString() };
  await store.settings.put(agentComputerRecordKey("agent-1"), record);
  const account = provider([{ name: "own", labels: ownerLabels({ agent: "agent-1", server: id }), state: "stopped" }, { name: "runs", labels: of("run-1", id) }]);
  for (const args of [["--made-since", SINCE], ["--made-since", SINCE, "--even-unsaved"]]) {
    const said = await command(store, [account], args);
    assert.equal(said.code, 0, said.err.join("\n"));
    assert.match(said.out[0], /, 1 agents' own \(left; --agents-own ends them too\); ending/, args.join(" "));
    assert.match(said.last, /left 1, failed 0 \(left: 1 agents' own\)$/, args.join(" "));
    assert.deepEqual(names(account), ["own"], args.join(" "));
    assert.deepEqual(await store.settings.get(agentComputerRecordKey("agent-1")), record);
  }
  const said = await command(store, [account], ["--made-since", SINCE, "--agents-own"]);
  assert.deepEqual([said.code, said.last], [0, "ended 1, left 0, failed 0"], said.err.join("\n"));
  assert.match(said.out[0], /1 agents' own \(ended with the rest, what is on their disks lost\); ending 1$/);
  assert.equal(await store.settings.get(agentComputerRecordKey("agent-1")), undefined);
  assert.equal(await store.settings.get(agentComputerHoldKey("agent-1")), undefined);
});

test("one that was stopped before its delete and is still listed, stopped, failed: its records are kept", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const row = { provider: "daytona", kind: "sandbox", id: "kept", name: "kept", epoch: 1, until: Date.now() + 600_000, folder: "bind" };
  await store.settings.put(keptKeyOf("run-1"), row);
  await store.computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: "kept", kind: "sandbox", gpuType: null, gpuCount: 0, cpus: 1, memoryMb: 1024, diskGb: 1, startedAt: AFTER.getTime() });
  const record = { v: 1, provider: "daytona", id: "own", name: "own", state: "detached", at: AFTER.toISOString() };
  await store.settings.put(agentComputerRecordKey("agent-1"), record);
  const account = provider([{ name: "kept", labels: of("run-1", id), state: "stopped" }], { stays: ["kept", "own"] });
  const waited = [];
  const wait = async (ms) => void waited.push(ms);
  const said = await command(store, [account], undefined, { wait });
  assert.deepEqual([said.code, said.last], [1, "ended 0, left 0, failed 1"], said.err.join("\n"));
  assert.match(said.err.join("\n"), /computer kept: it was stopped before its delete and is still listed/);
  assert.equal(waited.length, 1, "one more look");
  assert.ok(waited[0] >= 1_000, `seconds later: ${waited}`);
  account.computers.push({ name: "own", labels: ownerLabels({ agent: "agent-1", server: id }), state: "stopped" });
  const both = await command(store, [account], ["--made-since", SINCE, "--agents-own"], { wait });
  assert.deepEqual([both.code, both.last], [1, "ended 0, left 0, failed 2"], both.err.join("\n"));
  assert.equal((await readKept(store.settings, "run-1")).ended, undefined);
  assert.equal((await store.computerIntervals.forRun("run-1"))[0].endedAt, null);
  assert.deepEqual(await store.settings.get(agentComputerRecordKey("agent-1")), record);
});

test("a stopped one gone at the second look ended; a running one that reads stopped after its delete ended", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const account = provider([{ name: "slow", labels: of("run-1", id), state: "stopped" }, { name: "halted", labels: of("run-1", id) }], { stays: ["slow"], stops: ["halted"] });
  const wait = async () => void account.computers.splice(account.computers.findIndex((one) => one.name === "slow"), 1);
  const said = await command(store, [account], undefined, { wait });
  assert.deepEqual([said.code, said.last], [0, "ended 2, left 0, failed 0"], said.err.join("\n"));
});

test("one that stopped between the list and its delete must be missing too", async (t) => {
  const { store, id } = await server(t);
  await run(store, "run-1");
  const account = provider([{ name: "first", labels: of("run-1", id) }, { name: "dozes", labels: of("run-1", id) }], { stays: ["dozes"], onRelease: (ref) => { if (ref.name === "first") account.computers[1].state = "stopped"; } });
  const said = await command(store, [account]);
  assert.deepEqual([said.code, said.last], [1, "ended 1, left 0, failed 1"], said.err.join("\n"));
});

test("a copied folder's computer whose run the store does not know is unsaved; a mounted one's is not", async (t) => {
  const { store, id } = await server(t);
  const account = provider([{ name: "copied", labels: of("run-unknown", id), mount: { kind: "sync" } }, { name: "mounted", labels: of("run-unknown", id), mount: { kind: "bind" } }]);
  const said = await command(store, [account]);
  assert.equal(said.code, 0, said.err.join("\n"));
  assert.deepEqual(account.released, [["mounted", "delete"]]);
  assert.equal(said.last, "ended 1, left 1, failed 0 (left: 1 with unsaved files)");
  const forced = await command(store, [account], ["--made-since", SINCE, "--even-unsaved"]);
  assert.deepEqual([forced.code, forced.last], [0, "ended 1, left 0, failed 0"], forced.err.join("\n"));
});

test("the command's help says it is for a server that is taken down for good", async () => {
  const cli = join(HERE, "..", "dist", "cli.js");
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "end-computers", "--help"], { env: { PATH: process.env.PATH } });
  assert.match(stdout.replace(/\s+/g, " "), /It is for a server that is being taken down for good, not for use beside a server that goes on\./);
  assert.match(stdout, /--agents-own/);
});

/** A Mode 2 server with a run's computer kept on Archil, its mount credential still on the disk. */
async function kept(t) {
  const made = await server(t);
  await run(made.store, "run-1");
  await made.store.settings.put(keptKeyOf("run-1"), { provider: "daytona", kind: "sandbox", id: "kept", name: "kept", epoch: 1, until: Date.now() + 600_000, folder: "archil", disk: "dsk-one", region: "aws-us-east-1" });
  await made.store.computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: "kept", kind: "sandbox", gpuType: null, gpuCount: 0, cpus: 1, memoryMb: 1024, diskGb: 1, startedAt: AFTER.getTime() });
  const control = archilControlFetch({ disks: [{ id: "dsk-one" }], existing: [{ type: "token", identifier: "mount-1", nickname: nicknameOf("run-1", 1), token: "fake-token", disk: "dsk-one" }] });
  const options = { runEnv: { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" }, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  return { ...made, control, options, account: provider([{ name: "kept", labels: of("run-1", made.id), state: "paused" }]) };
}

test("a kept computer ends with its records and its disk key; the server started again finds nothing to do", async (t) => {
  const { store, control, options, account } = await kept(t);
  const said = await command(store, [account], undefined, options);
  assert.deepEqual([said.code, said.last], [0, "ended 1, left 0, failed 0"], said.err.join("\n"));
  assert.equal((await readKept(store.settings, "run-1")).ended, true);
  assert.equal(control.users.has("mount-1"), false, "the key to the disk is gone");
  assert.notEqual((await store.computerIntervals.forRun("run-1"))[0].endedAt, null);
  assert.deepEqual(await store.settings.all({ prefix: "computer_ending:" }), []);

  const log = [];
  const janitor = startJanitor({ store, computers: computersOf([account]), env: options.runEnv, mountControl: options.mountControl, log: (line) => log.push(line), everyMs: 3_600_000 });
  t.after(() => janitor.close());
  await janitor.first;
  assert.deepEqual(account.released, [["kept", "delete"]], log.join("\n"));
  assert.doesNotMatch(log.join("\n"), /kept|could not/);
});

test("ended half way and run again: the records of what is gone are finished, and the rest ends", async (t) => {
  const { store, id, control, options, account } = await kept(t);
  await store.settings.put(agentComputerRecordKey("agent-1"), { v: 1, provider: "daytona", id: "own", name: "own", state: "detached", at: AFTER.toISOString() });
  account.computers.push({ name: "own", labels: ownerLabels({ agent: "agent-1", server: id }) }, { name: "later", labels: of("run-1", id) });
  // Cut right after the first delete landed: the store stops taking the command's writes of records.
  let cut = false;
  account.made.release = ((release) => async (ref, how) => {
    const done = await release(ref, how);
    cut = true;
    return done;
  })(account.made.release.bind(account.made));
  const stops = (settings) => new Proxy(settings, { get: (into, key) => (cut && ["put", "replaceIf", "remove", "removeIf"].includes(key) ? async () => { throw new Error("cut"); } : typeof into[key] === "function" ? into[key].bind(into) : into[key]) });
  const wrap = (real) => new Proxy(real, { get: (into, key) => (key === "settings" ? stops(into.settings) : typeof into[key] === "function" ? into[key].bind(into) : into[key]) });
  const first = await command(store, [account], ["--made-since", SINCE, "--agents-own"], { ...options, wrap });
  assert.equal(first.code, 1, first.err.join("\n"));

  // The second delete never got as far as its record: its hold and its journal row are what a killed process leaves.
  await store.settings.put("computer_ending:daytona:own", { provider: "daytona", id: "own", agentId: "agent-1" });
  await store.settings.put(agentComputerHoldKey("agent-1"), { v: 1, run: "delete:cut", id: "own", at: new Date().toISOString(), until: new Date(Date.now() + 600_000).toISOString() });
  account.computers.splice(account.computers.findIndex((one) => one.name === "own"), 1);
  cut = false;

  const second = await command(store, [account], ["--made-since", SINCE, "--agents-own"], options);
  assert.deepEqual([second.code, second.err], [0, []]);
  assert.deepEqual(names(account), []);
  assert.equal((await readKept(store.settings, "run-1")).ended, true);
  assert.equal(control.users.has("mount-1"), false);
  assert.equal(await store.settings.get(agentComputerRecordKey("agent-1")), undefined);
  assert.equal(await store.settings.get(agentComputerHoldKey("agent-1")), undefined);
  assert.deepEqual(await store.settings.all({ prefix: "computer_ending:" }), []);
});

test("the program: end-computers is refused without the setting, and no deployed server's template sets it", async (t) => {
  const { data } = await server(t);
  const cli = join(HERE, "..", "dist", "cli.js");
  // No program on the PATH: a provider whose program is not on this machine is not asked (this machine's Docker, if any).
  const env = { PATH: data, HOME: data, AGENTRUN_SEAL_KEY: Buffer.alloc(32, 7).toString("base64") };
  const refused = await promisify(execFile)(process.execPath, [cli, "end-computers", "--made-since", SINCE, "--data", data], { env }).catch((error) => error);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /nothing was listed or ended/);
  const allowed = await promisify(execFile)(process.execPath, [cli, "end-computers", "--made-since", SINCE, "--data", data], { env: { ...env, AGENTRUN_END_OWN_COMPUTERS: "1" } }).catch((error) => error);
  assert.equal(allowed.stdout, "0 computer(s) of this server: 0 with unsaved files (left; --even-unsaved ends them too), 0 agents' own (left; --agents-own ends them too); ending 0\nended 0, left 0, failed 0\n", allowed.stderr);

  const root = join(HERE, "..", "..", "..");
  const { stdout } = await promisify(execFile)("git", ["-C", root, "ls-files", "deploy", "render.yaml", "compose*.yaml", "docker-compose*.yml", "Dockerfile*", "**/Dockerfile*", "**/*.env.example"]);
  const files = stdout.split("\n").filter(Boolean);
  assert.ok(files.length > 0);
  assert.deepEqual(files.filter((file) => readFileSync(join(root, file), "utf8").includes("AGENTRUN_END_OWN_COMPUTERS")), []);
});
