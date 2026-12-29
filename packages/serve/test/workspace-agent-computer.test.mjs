// An agent's own computer (serve/src/workspace/agent-computer.ts, and the claim's owned path in computer-for-claim.ts):
// a persistent setting makes the computer once under the agent's owner (this server's id and the agent's), detaches it at
// the run's end, attaches it again at the next run, refuses a second run while one still holds it, and makes a new one
// (said on the timeline) when the one this server kept is gone. Archiving the agent or turning persistent off deletes it;
// the janitor's ownerGone never counts another server's owner, nor an agent that still wants its computer. The setting's
// persistent is refused (422) where the provider's configuration keeps none. Every provider is a loopback fake over the
// computer package's real registry (Orgo's Linux desktop declares persistence).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ownerLabels, readBackOf } from "@parcha/agentrun-computer";
import { computerIssues } from "../dist/computer-setting.js";
import { putSealedKey } from "../dist/server-keys.js";
import { deleteUnderHold, holdAgentComputer } from "../dist/workspace/agent-computer.js";
import { agentComputerOf, agentComputerView, computerForClaim, localWorkspace, ownerGoneOf, reconcileAgentComputer, serverIdOf, sweepServerComputers } from "../dist/workspace/index.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";
import { storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-agent-computer-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}

const PERSISTENT = { kind: "desktop", provider: "orgo", persistent: true };
/** Each run's row's start (runs.started_at), whose run a claim's computer is with the server's id. */
const STARTED = 1_764_547_200_000;
/** The label a run's computer, and the agent's own while a run holds it, carries that run's start in. */
const START = "agentrun.run.start";
const KEYS = { ORGO_API_KEY: "fake-test-key", ORGO_WORKSPACE_ID: "ws-fake" };
const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys"];

/** The store parts the claim, the reconcile and the janitor read, in memory: one agent whose current revision has
 *  `setting`, its settings rows, the run rows by id, sealed keys and a ledger. */
function memoryStore(setting = PERSISTENT) {
  const keys = new Map();
  const rows = new Map();
  const agents = new Map([["agent-1", { id: "agent-1", archivedAt: null, currentRevision: "rev-1" }]]);
  const revisions = new Map([["rev-1", { id: "rev-1", body: { computer: setting } }]]);
  const runs = new Map();
  return {
    rows,
    // Runs.workspace: the run's own, else its agent's; neither is in one here, and an unknown run reads undefined.
    runs: { get: async (id) => runs.get(id), workspace: async (id) => (runs.has(id) ? null : undefined), set: (id, state) => runs.set(id, { id, state }) },
    agents: {
      get: async (id) => agents.get(id),
      revision: async (id) => revisions.get(id),
      archive: (id) => void (agents.get(id).archivedAt = 1),
      setComputer: (computer) => revisions.set("rev-1", { id: "rev-1", body: { computer } }),
    },
    settings: {
      get: async (key) => rows.get(key),
      put: async (key, value) => void rows.set(key, structuredClone(value)),
      agentComputerRecordText: async (agent) => JSON.stringify(rows.get(`agent_computer:${agent}`)),
      async moveAgentComputerRecord(agent, expected, change) {
        if (JSON.stringify(rows.get(`agent_computer_hold:${agent}`)) !== expected) return false;
        const key = `agent_computer:${agent}`;
        if (change.kind !== "publish" && JSON.stringify(rows.get(key)) !== change.expected) return false;
        if (change.kind === "remove") return rows.delete(key);
        await this.put(key, change.value);
        return true;
      },
      putIfAbsent: async (key, value) => (rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value)),
      // A compare-and-set on the JSON text, as the store's: the row as read gives the same text back.
      replaceIf: async (key, was, value) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && (rows.set(key, structuredClone(value)), true),
      removeIf: async (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && rows.delete(key),
      remove: async (key) => void rows.delete(key),
      // The rows under a prefix, in key order, as the store's: the janitor reads the kept rows this way.
      all: async ({ prefix } = { prefix: "" }) =>
        [...rows].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => ({ key, value: structuredClone(value), updatedAt: 0 })),
    },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async (name) => void keys.delete(name), all: async () => [...keys].map(([name]) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: memoryIntervals(),
  };
}

/** A provider that keeps an agent's computers, as Orgo's Linux desktop does: create with an owner, list by owner labels,
 *  attach under a claim (resumes a detached one), detach (keeps it, stopped), delete. `computers` is the vendor's side. */
function keeperProvider(root, computers, calls) {
  const computer = fakeComputer(root);
  let made = 0;
  return {
    id: "orgo",
    version: "0",
    capabilities: () => ({ kind: "desktop", groups: DESKTOP_GROUPS, lifetime: "janitor", maxLifetimeMs: 86_400_000, persistence: { keepsState: true, resume: true }, release: ["delete"], network: ["none"] }),
    check: () => [],
    async list(labels = {}) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.name }, labels: { ...one.labels }, deadline: undefined, state: one.state, network: "none", ...(one.owned ? { owned: true } : {}), ...(one.detachedAt ? { detachedAt: one.detachedAt } : {}) })) };
    },
    async create(spec) {
      calls.push(["create", spec]);
      made += 1;
      const id = `c-${computers.size + made}`;
      computers.set(id, { id, name: `computer-${id}`, labels: { ...spec.labels, ...ownerLabels(spec.owner) }, state: "running", owned: true });
      return { ok: true, value: { id, name: `computer-${id}` } };
    },
    async attach({ id }, { claim } = {}) {
      calls.push(["attach", id, claim]);
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      one.state = "running";
      delete one.detachedAt;
      // Taken under the claim, as Orgo's: its run, its epoch and its run's start (none where the claim names none).
      if (claim) {
        delete one.labels["agentrun.run.start"];
        Object.assign(one.labels, { "agentrun.run": claim.run, "agentrun.epoch": String(claim.epoch), ...(claim.start === undefined ? {} : { "agentrun.run.start": String(claim.start) }) });
      }
      return { ok: true, value: { id, name: one.name, spec: { image: "linux", user: "2510:2510", network: "none" } } };
    },
    async connect({ id }) {
      if (computers.get(id)?.state !== "running") return { ok: false, error: { code: "refused", message: `${id} is not running` } };
      return { ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "desktop", arch: "amd64", groups: DESKTOP_GROUPS }, close: async () => {} } };
    },
    async release(ref, how, { claim } = {}) {
      calls.push(["release", ref.id, how, ...(claim ? [claim] : [])]);
      const one = computers.get(ref.id);
      // A delete under a claim, as Orgo's: only while the computer carries exactly that claim's run, epoch and start.
      if (how === "delete" && claim && one && (one.labels["agentrun.run"] !== claim.run || one.labels["agentrun.epoch"] !== String(claim.epoch) || one.labels["agentrun.run.start"] !== (claim.start === undefined ? undefined : String(claim.start)))) {
        return { ok: false, error: { code: "refused", message: `fenced: ${one.name} carries run "${one.labels["agentrun.run"]}" at epoch ${one.labels["agentrun.epoch"]}, not this claim's` } };
      }
      if (how === "delete") {
        computers.delete(ref.id);
        return { ok: true, value: undefined };
      }
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      one.state = "stopped";
      one.detachedAt = new Date();
      return { ok: true, value: undefined };
    },
  };
}

const SPEC = () => ({ image: "linux", lifetimeMs: 60_000, network: "none" });

async function setup(setting = PERSISTENT, keys = KEYS, store = memoryStore(setting)) {
  const root = scratch();
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(keys)) await putSealedKey(store, sealKey, name, value);
  const computers = new Map();
  const calls = [];
  const notes = [];
  const provider = keeperProvider(root, computers, calls);
  const providers = { orgo: () => provider };
  // Whose each run is (computer-for-claim.ts ClaimIdentity): this server's id, and the run row's start.
  const whose = { server: await serverIdOf(store), startedAt: STARTED };
  const claim = (runId, epoch = 1, extra = {}, launch = {}) =>
    computerForClaim({ runId, epoch, ...whose, agentId: "agent-1", computer: setting, ...launch }, store, { mode: 1, kinds: KINDS, sealKey, providers, spec: SPEC, workspace: localWorkspace(root), check: { readBackOf, epoch }, onComputerNote: (words) => notes.push(words), ...extra });
  return { store, computers, calls, notes, provider, claim };
}

test("a persistent setting's first run makes the agent's computer under its owner, with no lifetime; its end detaches it, never deletes it", async () => {
  const { store, computers, calls, notes, claim } = await setup();
  const first = await claim("run-1");
  const [[verb, spec]] = calls;
  assert.equal(verb, "create");
  const server = await serverIdOf(store);
  assert.deepEqual(spec.owner, { agent: "agent-1", server });
  assert.equal(spec.lifetimeMs, undefined, "an agent's computer has no run deadline");
  assert.deepEqual(spec.labels, { "agentrun.run": "run-1", "agentrun.epoch": "1", "agentrun.run.server": server, [START]: String(STARTED) });
  assert.match(notes[0], /^Made this agent's own computer computer-c-1/);
  assert.deepEqual(agentComputerView(await agentComputerOf(store, "agent-1")), { provider: "orgo", image: "linux", id: "c-1", name: "computer-c-1", state: "held", run_id: "run-1", since: agentComputerView(await agentComputerOf(store, "agent-1")).since });
  await first.release();
  assert.deepEqual(calls.at(-1), ["release", "c-1", "detach"]);
  assert.equal(computers.get("c-1").state, "stopped", "kept, stopped");
  assert.equal((await agentComputerOf(store, "agent-1")).state, "detached");
  assert.equal(store.computerIntervals.rows.size, 0, "the agent's own computer outlives every run: no run's interval");
});

test("the agent's next run attaches the same computer under its claim, and says so on the timeline", async () => {
  const { store, calls, notes, claim } = await setup();
  await (await claim("run-1")).release();
  const second = await claim("run-2");
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1, "one computer, made once");
  assert.deepEqual(calls.find(([verb]) => verb === "attach"), ["attach", "c-1", { run: "run-2", epoch: 1, start: STARTED }]);
  assert.equal(notes[1], "Attached this agent's computer computer-c-1, kept from its last run.");
  const record = await agentComputerOf(store, "agent-1");
  assert.deepEqual([record.id, record.state, record.run], ["c-1", "held", "run-2"]);
  await second.release();
});

test("a vendor whose list ignores the owner filter: the agent's claim never attaches another agent's computer, nor another server's agent's of the same id, and makes its own", async () => {
  const { store, computers, calls, claim, provider } = await setup();
  const server = await serverIdOf(store);
  const other = "ba9876543210";
  computers.set("c-a", { id: "c-a", name: "computer-c-a", labels: { ...ownerLabels({ agent: "agent-0", server }) }, state: "stopped", owned: true });
  computers.set("c-b", { id: "c-b", name: "computer-c-b", labels: { ...ownerLabels({ agent: "agent-1", server: other }) }, state: "stopped", owned: true });
  computers.set("c-x", { id: "c-x", name: "computer-c-x", labels: { "agentrun.run": "run-0", "agentrun.epoch": "1", "agentrun.run.server": server }, state: "running" });
  const ignoring = { ...provider, list: async () => provider.list({}) };
  const first = await claim("run-1", 1, { providers: { orgo: () => ignoring } });
  assert.deepEqual(calls.filter(([verb]) => verb === "attach"), [], "no other owner's computer is attached");
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1, "the agent's own is made");
  const record = await agentComputerOf(store, "agent-1");
  assert.ok(!["c-a", "c-b", "c-x"].includes(record.id), `the record names the one made: ${record.id}`);
  await first.release();
  assert.deepEqual(["c-a", "c-b", "c-x"].map((id) => computers.get(id)?.state), ["stopped", "stopped", "running"], "the others are left as they were");
  // Its next run attaches its own, through the same list.
  const second = await claim("run-2", 1, { providers: { orgo: () => ignoring } });
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").map(([, id]) => id), [record.id]);
  await second.release();
});

test("a run made again under a freed id: the old run's hold of the agent's computer at a later epoch (10) never fences the new run's claims, which take that computer under their own start", async () => {
  const { computers, calls, claim } = await setup();
  // The old run-1 held the agent's computer at its tenth claim, and its row was removed with the computer still on it.
  await claim("run-1", 10);
  const held = { ...computers.get("c-1").labels };
  // Run-1 made again, a minute later: its first claim to reach a computer is its second (its first lost before it).
  const later = { startedAt: STARTED + 60_000 };
  const second = await claim("run-1", 2, {}, later);
  assert.deepEqual([held["agentrun.epoch"], held[START]], ["10", String(STARTED)], "the old run held it at epoch 10, under its start");
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1, "the agent's one computer, never made again");
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").at(-1), ["attach", "c-1", { run: "run-1", epoch: 2, start: later.startedAt }], "attached under the new run's claim and start");
  assert.equal(computers.get("c-1").labels[START], String(later.startedAt), "it carries the new run's start now");
  await second.release();
  // The new run's next claim takes it again from its own epoch 2.
  const third = await claim("run-1", 3, {}, later);
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").at(-1), ["attach", "c-1", { run: "run-1", epoch: 3, start: later.startedAt }]);
  await third.release();
});

test("a hold keeps its epoch fence when a runner or the stored row lacks the run start", async () => {
  for (const [heldStart, nextStart] of [[undefined, STARTED], [STARTED, undefined]]) {
    const store = memoryStore();
    const key = "agent_computer_hold:agent-1";
    const live = async () => true;
    const held = await holdAgentComputer(store, "agent-1", "run-1", live, { epoch: 3, started: heldStart });
    const row = store.rows.get(key);
    await assert.rejects(holdAgentComputer(store, "agent-1", "run-1", live, { epoch: 2, started: nextStart }), /epoch 3/);
    assert.deepEqual(store.rows.get(key), row, "the hold remains with its current claim");
    const next = await holdAgentComputer(store, "agent-1", "run-1", live, { epoch: 4, started: nextStart });
    await held.letGo();
    assert.equal(store.rows.get(key).epoch, 4, "a later claim can still resume the run");
    await next.letGo();
  }
});

test("the agent's own computer is not kept by a run's park (computer-kept.ts): its park detaches it as the run's end does, with no kept row", async () => {
  const { store, computers, calls, claim } = await setup();
  const first = await claim("run-1", 2);
  assert.equal(first.keeps, undefined);
  assert.equal(await first.park(), false);
  assert.deepEqual(calls.at(-1), ["release", "c-1", "detach"]);
  assert.equal(computers.get("c-1").state, "stopped");
  assert.deepEqual([...store.rows.keys()].filter((key) => key.startsWith("computer_kept:")), []);
});

test("the agent's own computer at a later claim of the run is never called a new one: it is the same computer, kept", async () => {
  const { claim } = await setup();
  const first = await claim("run-1", 1);
  assert.equal(first.made, undefined, "never recorded as the run's own computer");
  assert.equal(first.fresh, undefined, "never one the claim started, even made new: every run of the agent shares it");
  await first.release();
  const said = [];
  const asked = [];
  const resumed = await claim("run-1", 2, { hadComputer: async () => (asked.push(1), true), onConnected: (one) => void said.push(one) });
  assert.equal(resumed.replaced, undefined);
  assert.equal(resumed.made, undefined);
  assert.equal(resumed.fresh, undefined);
  assert.deepEqual(asked, [], "the journal is not asked for the agent's own computer");
  assert.deepEqual(said.map((one) => one.replaced), [undefined]);
  await resumed.release();
});

test("a computer gone at the vendor is made again, and the timeline names the one that is gone", async () => {
  const { computers, calls, notes, claim } = await setup();
  await (await claim("run-1")).release();
  computers.delete("c-1");
  await claim("run-2");
  assert.equal(calls.filter(([verb]) => verb === "create").length, 2);
  assert.match(notes[1], /^This agent's computer computer-c-1 is gone \(deleted outside this server\): made a new one, computer-c-/);
});

test("a second run while the first still holds the computer is refused at its start, naming the run; one a finished run left is taken over", async () => {
  const { store, calls, claim } = await setup();
  await claim("run-1");
  store.runs.set("run-1", "running");
  await assert.rejects(claim("run-2"), (error) => error.code === "computer_unavailable" && /held by run run-1, which is still going/.test(error.message));
  assert.equal(calls.filter(([verb]) => verb === "attach" || verb === "create").length, 1, "nothing attached or made for run-2");
  store.runs.set("run-1", "failed");
  await claim("run-2");
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").at(-1).slice(0, 2), ["attach", "c-1"], "taken over under run-2's claim");
});

test("two runs of one agent that claim at once: the store's hold lets one make the computer, and refuses the other naming it", async () => {
  const { store, computers, calls, claim } = await setup();
  store.runs.set("run-1", "running");
  store.runs.set("run-2", "running");
  const [one, two] = await Promise.allSettled([claim("run-1"), claim("run-2")]);
  const won = one.status === "fulfilled" ? "run-1" : "run-2";
  const lost = one.status === "fulfilled" ? two : one;
  assert.equal([one, two].filter(({ status }) => status === "fulfilled").length, 1, "one run has the computer");
  assert.equal(lost.reason.code, "computer_unavailable");
  assert.match(lost.reason.message, new RegExp(`held by run ${won}, which is still going`));
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1, "one computer made, never two");
  assert.equal(computers.size, 1);
  await (one.status === "fulfilled" ? one.value : two.value).release();
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false, "the hold goes at the run's end");
  await (await claim("run-3")).release();
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1, "the next run attaches the one computer");
});

test("two runs that find the same ended holder at once: one takes it over and attaches, the other is refused naming it", async () => {
  const { store, calls, claim } = await setup();
  await claim("run-0");
  store.runs.set("run-0", "failed");
  store.runs.set("run-1", "running");
  store.runs.set("run-2", "running");
  const [one, two] = await Promise.allSettled([claim("run-1"), claim("run-2")]);
  assert.equal([one, two].filter(({ status }) => status === "fulfilled").length, 1);
  const won = one.status === "fulfilled" ? "run-1" : "run-2";
  assert.match((one.status === "rejected" ? one : two).reason.message, new RegExp(`held by run ${won}, which is still going`));
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").map(([, id, claimed]) => [id, claimed.run]), [["c-1", won]]);
  assert.equal(calls.filter(([verb]) => verb === "create").length, 1);
  assert.equal(store.rows.get("agent_computer_hold:agent-1").run, won);
});

// The provider list's last start (provider-last-start.ts): the agent's own computer is a start of its provider's too,
// made or attached; one its provider refuses is kept failed in serve's words, and a run refused by the hold keeps nothing.
test("the agent's own computer's start is kept as its provider's last start: made, attached, refused by its provider; the hold's refusal keeps nothing", async () => {
  const { store, provider, claim } = await setup();
  const KEY = "computer.last_start.orgo";
  const kept = () => {
    const row = store.rows.get(KEY);
    return row && { ...row, at: typeof row.at };
  };
  const first = await claim("run-1");
  assert.deepEqual(kept(), { at: "number", ok: true }, "made");
  store.runs.set("run-1", "running");
  store.rows.set(KEY, { at: 1, ok: true });
  await assert.rejects(claim("run-2"), /held by run run-1/);
  assert.deepEqual(store.rows.get(KEY), { at: 1, ok: true }, "the hold's refusal is serve's own: nothing kept");
  await first.release();
  store.runs.set("run-1", "ended");
  const attach = provider.attach;
  provider.attach = async () => ({ ok: false, error: { code: "vendor", message: "Orgo answered 402" } });
  await assert.rejects(claim("run-3"), /out of quota or credit/);
  assert.deepEqual(kept(), { at: "number", ok: false, words: "Orgo says the account is out of quota or credit. Check the Orgo account's plan and billing, then try again.", class: "quota" });
  provider.attach = attach;
  await (await claim("run-4")).release();
  assert.deepEqual(kept(), { at: "number", ok: true }, "attached");
});

test("an agent's own computer whose create throws as it is (an SDK's raw throw) is kept as its provider's failed start", async () => {
  const { store, provider, claim } = await setup();
  store.rows.set("computer.last_start.orgo", { at: 1, ok: true });
  const raw = new TypeError("fetch failed");
  provider.create = async () => { throw raw; };
  await assert.rejects(claim("run-1"), /Orgo could not start a desktop computer/);
  const row = store.rows.get("computer.last_start.orgo");
  assert.equal(row?.ok, false, JSON.stringify(row));
  assert.ok(row.at > 1, "the stale ok replaced");
  assert.doesNotMatch(row.words, /fetch failed/, "serve's sentence, never the provider's words");
});

test("an agent's own computer whose connect throws as it is is kept as its provider's failed start, through the claim's cleanup", async () => {
  const { store, provider, claim } = await setup();
  store.rows.set("computer.last_start.orgo", { at: 1, ok: true });
  provider.connect = async () => { throw new TypeError("socket hang up"); };
  await assert.rejects(claim("run-1"));
  const row = store.rows.get("computer.last_start.orgo");
  assert.equal(row?.ok, false, JSON.stringify(row));
  assert.doesNotMatch(row.words, /socket hang up/, "serve's sentence, never the provider's words");
});

test("keys saved after the claim read its keys, before its start: the old keys' refusal does not undo the clear", async () => {
  const { store, provider, claim } = await setup();
  const KEY = "computer.last_start.orgo";
  let clock = 10;
  provider.create = async () => ({ ok: false, error: { code: "denied", message: "Orgo answered 401" } });
  // The provider is made with the keys read at 10; the keys are saved (the row cleared at 15) before its start begins.
  const providers = { orgo: () => {
    clock = 15;
    store.rows.set(KEY, { at: 15, cleared: true });
    clock = 30;
    return provider;
  } };
  await assert.rejects(claim("run-1", 1, { providers, now: () => clock }));
  assert.deepEqual(store.rows.get(KEY), { at: 15, cleared: true }, "a start under the keys read before the save is not kept");
});

test("a launch that fails lets go of the hold, so the agent's next run is not refused", async () => {
  const { store, provider, claim } = await setup();
  const create = provider.create;
  provider.create = async () => ({ ok: false, error: { code: "vendor", message: "Orgo answered 402" } });
  await assert.rejects(claim("run-1"), /: Orgo says the account is out of quota or credit\. Check the Orgo account's plan and billing, then try again\.$/);
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false);
  provider.create = create;
  store.runs.set("run-1", "running");
  await (await claim("run-2")).release();
});

test("a contender that read an ended holder never replaces the hold a later run took since: it reads again and is refused naming that run", async () => {
  const { store, calls, claim } = await setup();
  await claim("run-0");
  store.runs.set("run-0", "failed");
  store.runs.set("run-2", "running");
  store.runs.set("run-3", "running");
  // run-2 reads run-0's ended hold; before it replaces it, run-0 lets go and run-3 takes the hold.
  const putIfAbsent = store.settings.putIfAbsent;
  let stale = true;
  store.settings.putIfAbsent = async (key, value) => {
    const read = await putIfAbsent(key, value);
    if (stale && key === "agent_computer_hold:agent-1") {
      stale = false;
      store.rows.set(key, { v: 1, run: "run-3", at: new Date().toISOString() });
    }
    return read;
  };
  await assert.rejects(claim("run-2"), (error) => error.code === "computer_unavailable" && /held by run run-3, which is still going/.test(error.message));
  assert.equal(store.rows.get("agent_computer_hold:agent-1").run, "run-3", "run-3's hold stands");
  assert.equal(calls.filter(([verb]) => verb === "attach").length, 0, "run-2 attached nothing");
});

test("an ended run whose end comes after another run took its hold over leaves the computer to that run: it detaches nothing", async () => {
  const { store, computers, calls, claim } = await setup();
  const first = await claim("run-1");
  store.runs.set("run-1", "failed");
  store.runs.set("run-2", "running");
  const second = await claim("run-2");
  await first.release();
  assert.equal(calls.filter(([verb, , how]) => verb === "release" && how === "detach").length, 0, "run-1's end detaches nothing");
  assert.equal(computers.get("c-1").state, "running");
  assert.equal(store.rows.get("agent_computer_hold:agent-1").run, "run-2");
  const record = await agentComputerOf(store, "agent-1");
  assert.deepEqual([record.state, record.run], ["held", "run-2"]);
  await second.release();
  assert.equal(computers.get("c-1").state, "stopped", "run-2's end detaches it");
});

test("while an ended run detaches the computer, a new run is refused in words; once it lets go, the new run attaches it", async () => {
  const { store, calls, provider, claim } = await setup();
  const first = await claim("run-1");
  store.runs.set("run-1", "failed");
  store.runs.set("run-2", "running");
  const release = provider.release;
  let detached;
  const detaching = new Promise((resolve) => (detached = resolve));
  let started;
  const inDetach = new Promise((resolve) => (started = resolve));
  provider.release = async (ref, how) => {
    if (how === "detach") {
      started();
      await detaching;
    }
    return release(ref, how);
  };
  const ending = first.release();
  await inDetach;
  await assert.rejects(claim("run-2"), (error) => error.code === "computer_unavailable" && /being detached by run run-1: start this run again in a moment/.test(error.message));
  detached();
  await ending;
  await (await claim("run-2")).release();
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").map(([, id, claimed]) => [id, claimed.run]), [["c-1", "run-2"]]);
});

test("a resume (the run's claim at a higher epoch) that lands between a claim's hold and its cleanup takes the hold over: the older claim's end detaches nothing and leaves the newer's hold; a lower epoch is fenced", async () => {
  const { store, computers, calls, claim } = await setup();
  const detaches = () => calls.filter(([verb, , how]) => verb === "release" && how === "detach").length;
  const older = await claim("run-1", 1);
  const resumed = await claim("run-1", 2);
  const before = detaches();
  await older.release();
  assert.equal(detaches(), before, "the epoch-1 claim's end detaches nothing");
  assert.equal(computers.get("c-1").state, "running", "the resumed claim's computer runs on");
  assert.deepEqual([store.rows.get("agent_computer_hold:agent-1").run, store.rows.get("agent_computer_hold:agent-1").epoch], ["run-1", 2], "the epoch-2 hold stands");
  const record = await agentComputerOf(store, "agent-1");
  assert.deepEqual([record.state, record.run], ["held", "run-1"]);
  await assert.rejects(claim("run-1", 1), (error) => error.code === "computer_unavailable" && /fenced: .* epoch 2, above this claim's 1/.test(error.message));
  assert.equal(store.rows.get("agent_computer_hold:agent-1").epoch, 2, "the fenced claim changed nothing");
  await resumed.release();
  assert.equal(computers.get("c-1").state, "stopped", "the epoch-2 claim's end detaches it");
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false);
});

test("a resume that lands while an older claim attaches fences that claim before it records the computer; one that lands while it detaches waits until it lets go", async () => {
  const { store, computers, calls, provider, claim } = await setup();
  await (await claim("run-0")).release();
  // The epoch-2 claim takes the hold over while the epoch-1 claim's attach is under way.
  const attach = provider.attach;
  let resumed;
  provider.attach = async (ref, context) => {
    const attached = await attach(ref, context);
    if (context?.claim?.epoch === 1 && resumed === undefined) resumed = await claim("run-1", 2);
    return attached;
  };
  await assert.rejects(claim("run-1", 1), (error) => /fenced: .* taken over by a later claim while run run-1's claim at epoch 1 attached it/.test(error.message));
  provider.attach = attach;
  assert.equal(store.rows.get("agent_computer_hold:agent-1").epoch, 2, "the epoch-1 claim's failure let go of nothing");
  assert.equal(computers.get("c-1").state, "running");
  // While the epoch-2 claim detaches at its end, an epoch-3 resume is refused in words; once it lets go, it attaches.
  const release = provider.release;
  let detached;
  const detaching = new Promise((resolve) => (detached = resolve));
  let started;
  const inDetach = new Promise((resolve) => (started = resolve));
  provider.release = async (ref, how) => {
    if (how === "detach") {
      started();
      await detaching;
    }
    return release(ref, how);
  };
  const ending = resumed.release();
  await inDetach;
  await assert.rejects(claim("run-1", 3), (error) => error.code === "computer_unavailable" && /being detached by run run-1/.test(error.message));
  detached();
  await ending;
  provider.release = release;
  await (await claim("run-1", 3)).release();
  assert.deepEqual(calls.filter(([verb]) => verb === "attach").map(([, , claimed]) => claimed.epoch), [1, 2, 3]);
});

const RECORD_KEY = "agent_computer:agent-1";
const HOLD_KEY = "agent_computer_hold:agent-1";

async function publishFixture(t) {
  const { store, file, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: { computer: PERSISTENT } });
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const reader = await raw(file);
  t.after(() => reader.close());
  const read = (key = RECORD_KEY) => reader.get("SELECT value, updated_at FROM settings WHERE key = ?", key);
  const replaceRecordText = (value) => reader.run("UPDATE settings SET value = ? WHERE key = ?", value, RECORD_KEY);
  return { ...await setup(PERSISTENT, KEYS, store), other, clock, read, replaceRecordText };
}

function gate() {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  return {
    entered: entered.promise,
    resume: resume.resolve,
    pause: async () => {
      entered.resolve();
      await resume.promise;
    },
  };
}

const nextRecord = (id) => ({
  v: 1, provider: "orgo", image: "linux", id, name: "successor's computer", state: "held", run: "run-1", at: "2026-11-08T05:00:02Z",
});

for (const [name, attach, epoch, publish] of [
  ["an older create cannot replace the successor's record", false, 2, true],
  ["a same-epoch attach cannot replace the successor's record", true, 1, true],
  ["an older claim cannot publish into an empty record after takeover", false, 2, false],
]) test(name, { timeout: 15_000 }, async (t) => {
  const { store, other, claim, read, provider } = await publishFixture(t);
  if (attach) await (await claim("seed")).release();
  const connects = t.mock.method(provider, "connect");
  const pending = gate();
  const move = store.settings.moveAgentComputerRecord;
  t.mock.method(store.settings, "moveAgentComputerRecord", async (...args) => {
    if (args[0] === "agent-1" && args[2].kind === "publish" && args[2].value.state === "held") await pending.pause();
    return move(...args);
  });
  const attempt = claim("run-1").then((answer) => ({ answer }), (error) => ({ error }));
  try {
    await Promise.race([pending.entered, attempt.then(({ error }) => { throw error ?? new Error("publication did not wait"); })]);
    await holdAgentComputer(other, "agent-1", "run-1", async () => false, { epoch });
    if (publish) await other.settings.put(RECORD_KEY, nextRecord(attach ? "c-1" : "c-next"));
    const record = await read();
    const hold = await read(HOLD_KEY);
    pending.resume();
    const settled = await attempt;
    assert.deepEqual(await read(), record, "the stale held publication leaves the record byte-identical");
    assert.deepEqual(await read(HOLD_KEY), hold, "the stale cleanup leaves the successor's hold");
    assert.match(settled.error?.message ?? "", /fenced: .*taken over by a later claim/);
    assert.equal(connects.mock.callCount(), 0, "the stale claim never connects");
  } finally {
    pending.resume();
    await attempt;
  }
});

test("a late detach cannot replace the successor's held record", { timeout: 15_000 }, async (t) => {
  const { other, claim, provider, computers, calls, clock, read } = await publishFixture(t);
  t.mock.method(Date, "now", () => clock.now);
  const first = await claim("run-1");
  const pending = gate();
  const release = provider.release;
  t.mock.method(provider, "release", async (...args) => {
    const result = await release(...args);
    if (args[1] === "detach") await pending.pause();
    return result;
  });
  const ending = first.release();
  ending.catch(() => {});
  try {
    await Promise.race([pending.entered, ending.then(() => { throw new Error("detach did not wait"); })]);
    clock.now = Date.parse(JSON.parse((await read(HOLD_KEY)).value).until) + 1;
    const successor = await holdAgentComputer(other, "agent-1", "run-1", async () => false, { epoch: 2 });
    await other.settings.put(RECORD_KEY, nextRecord("c-next"));
    const record = await read();
    const hold = await read(HOLD_KEY);
    pending.resume();
    await ending;
    assert.deepEqual(await read(), record, "the stale detach leaves the successor's record byte-identical");
    assert.deepEqual(await read(HOLD_KEY), hold, "the stale release leaves the successor's hold");
    await successor.letGo();
    const first = computers.get("c-1");
    computers.set("c-next", { ...first, id: "c-next", name: "new computer", labels: { ...first.labels } });
    const resumed = await claim("run-1", 3);
    assert.equal(calls.filter(([verb]) => verb === "attach").at(-1)?.[1], "c-next",
      "the next claim prefers the recorded machine over the first listed machine");
    await resumed.release();
  } finally {
    pending.resume();
    await ending;
  }
});

test("a claim that loses its hold to a resume while it makes the computer deletes the one it made, under its claim; one the resume found and took is left to the resume", async () => {
  // The resume lands while the epoch-1 claim's create is under way: it finds no computer and makes its own; the epoch-1
  // claim's, made after, is a second desktop, deleted.
  {
    const { store, computers, calls, provider, claim } = await setup();
    const create = provider.create;
    let resumed;
    provider.create = async (spec) => {
      if (spec.labels["agentrun.epoch"] === "1" && resumed === undefined) resumed = await claim("run-1", 2);
      return create(spec);
    };
    await assert.rejects(claim("run-1", 1), (error) => /fenced: .* taken over by a later claim while run run-1's claim at epoch 1 made it; .*computer-c-3, which this claim made, was deleted/.test(error.message));
    assert.deepEqual(calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id, , claimed]) => [id, claimed]), [["c-3", { run: "run-1", epoch: 1, start: STARTED }]], "exactly the desktop it made, under its claim");
    assert.deepEqual([...computers.keys()], ["c-1"], "the resume's desktop alone is left");
    assert.equal(computers.get("c-1").state, "running");
    const record = await agentComputerOf(store, "agent-1");
    assert.deepEqual([record.id, record.state], ["c-1", "held"], "the resume's record stands");
    assert.equal(store.rows.get("agent_computer_hold:agent-1").epoch, 2);
    await resumed.release();
  }
  // The resume lands once the epoch-1 claim's create is done: its owner's listing finds that desktop and takes it under
  // epoch 2, so the epoch-1 claim's delete is fenced and the desktop runs on, the resume's.
  {
    const { store, computers, provider, claim } = await setup();
    const create = provider.create;
    let resumed;
    provider.create = async (spec) => {
      const made = await create(spec);
      if (spec.labels["agentrun.epoch"] === "1" && resumed === undefined) resumed = await claim("run-1", 2);
      return made;
    };
    // The delete's refusal is the provider's (its fence): named, never quoted, beside serve's own words.
    await assert.rejects(claim("run-1", 1), (error) => /computer-c-1, which this claim made, was not deleted: its provider failed$/.test(error.message) && !error.message.includes("carries run"));
    assert.deepEqual([[...computers.keys()], computers.get("c-1").state, computers.get("c-1").labels["agentrun.epoch"]], [["c-1"], "running", "2"]);
    assert.deepEqual([(await agentComputerOf(store, "agent-1")).id, (await agentComputerOf(store, "agent-1")).state], ["c-1", "held"]);
    await resumed.release();
    assert.equal(computers.get("c-1").state, "stopped");
  }
});

test("a launch whose record cannot be saved lets go of exactly what it acquired: a desktop it made is deleted, one it attached is detached; the hold goes", async () => {
  const { store, computers, calls, claim } = await setup();
  const put = store.settings.put;
  let fails = 1;
  store.settings.put = async (key, value) => {
    if (key === "agent_computer:agent-1" && value.state === "held" && fails-- > 0) throw new Error("the store is down");
    return put(key, value);
  };
  await assert.rejects(claim("run-1"), (error) => /the store is down; computer-c-1, which this claim made, was deleted/.test(error.message));
  assert.deepEqual(calls.filter(([verb]) => verb === "release").map(([, id, how, claimed]) => [id, how, claimed]), [["c-1", "delete", { run: "run-1", epoch: 1, start: STARTED }]]);
  assert.equal(computers.size, 0, "no desktop left running");
  assert.equal(await agentComputerOf(store, "agent-1"), undefined);
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false, "the hold goes");
  // The next run makes one and keeps it; the one after attaches it, and its save fails: the desktop is detached again.
  await (await claim("run-2")).release();
  fails = 1;
  await assert.rejects(claim("run-3"), /the store is down/);
  const [kept] = [...computers.values()];
  assert.equal(kept.state, "stopped", "detached, not left running");
  assert.equal((await agentComputerOf(store, "agent-1")).state, "detached");
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false);
});

// A launch that fails, whose letting go its provider fails too: the caller's words name the provider's failure, never
// quote it, and the provider's reason goes to one runner log line, its keys cut from it.
test("a failed launch whose delete (or detach) its provider also fails logs the provider's reason on one runner log line, its key cut; the caller's words stay as they were", async () => {
  /** The provider's key: opaque, no secret's shape, so only the keys the claim was given cut it. */
  const OPAQUE = "plain-orgo-key-for-tests-0001";
  const { store, provider, claim } = await setup(PERSISTENT, { ...KEYS, ORGO_API_KEY: OPAQUE });
  const lines = [];
  const log = (line) => void lines.push(line);
  const put = store.settings.put;
  let fails = 1;
  store.settings.put = async (key, value) => {
    if (key === "agent_computer:agent-1" && value.state === "held" && fails-- > 0) throw new Error("the store is down");
    return put(key, value);
  };
  const release = provider.release;
  let refuses;
  provider.release = async (ref, how, options) => (how === refuses ? { ok: false, error: { code: "vendor", message: `the desktop's disk is locked by a snapshot (${how}); account key ${OPAQUE}` } } : release(ref, how, options));

  // A desktop this claim made, whose delete fails.
  refuses = "delete";
  const made = await claim("run-1", 1, { log }).then(() => undefined, (thrown) => thrown);
  assert.ok(made, "the claim fails");
  assert.match(made.message, /the store is down; computer-c-1, which this claim made, was not deleted: its provider failed$/);
  for (const words of [made.message, ...lines]) assert.ok(!words.includes(OPAQUE), `no key in ${JSON.stringify(words)}`);
  assert.ok(!made.message.includes("locked by a snapshot"), "the provider's reason is the log's");
  const deleted = lines.filter((line) => line.includes("locked by a snapshot (delete)"));
  assert.equal(deleted.length, 1, `one runner log line holds the delete's reason: ${JSON.stringify(lines)}`);
  assert.ok(deleted[0].startsWith("run run-1 claim-delete: other: "), deleted[0]);

  // A desktop this claim attached, whose detach fails.
  refuses = undefined;
  store.runs.set("run-1", "failed");
  store.runs.set("run-2", "running");
  await (await claim("run-2")).release();
  refuses = "detach";
  fails = 1;
  lines.length = 0;
  const attached = await claim("run-3", 1, { log }).then(() => undefined, (thrown) => thrown);
  assert.ok(attached, "the claim fails");
  assert.match(attached.message, /the store is down; and computer-c-\d+ could not be detached: its provider failed$/);
  for (const words of [attached.message, ...lines]) assert.ok(!words.includes(OPAQUE), `no key in ${JSON.stringify(words)}`);
  assert.ok(!attached.message.includes("locked by a snapshot"), "the provider's reason is the log's");
  const detached = lines.filter((line) => line.includes("locked by a snapshot (detach)"));
  assert.equal(detached.length, 1, `one runner log line holds the detach's reason: ${JSON.stringify(lines)}`);
  assert.ok(detached[0].startsWith("run run-3 claim-detach: other: "), detached[0]);
});

test("an archive or an edit while a run holds the computer deletes nothing then, nor does the janitor; the run's end detaches it, then deletes it", async () => {
  const { store, computers, calls, provider, claim } = await setup();
  const run = await claim("run-1");
  store.runs.set("run-1", "running");
  store.agents.archive("agent-1");
  assert.equal(await reconcileAgentComputer(store, "agent-1", async () => provider), undefined, "a run still going holds it");
  assert.equal(computers.get("c-1").state, "running");
  assert.equal(calls.some(([verb, , how]) => verb === "release" && how === "delete"), false);
  const server = await serverIdOf(store);
  assert.equal(await ownerGoneOf(store, server, "orgo")({ agent: "agent-1", server }), false, "the janitor leaves it to the run too");
  await run.release();
  assert.deepEqual(calls.slice(-2), [["release", "c-1", "detach"], ["release", "c-1", "delete"]]);
  assert.equal(await agentComputerOf(store, "agent-1"), undefined);
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false);
});

test("a record written while a delete was under way (a replacement) is never erased or overwritten by that delete", async () => {
  for (const outcome of ["deleted", "failed"]) {
    const { store, claim } = await setup();
    await (await claim("run-1")).release();
    store.agents.archive("agent-1");
    const replacement = { v: 1, provider: "orgo", image: "linux", id: "c-9", name: "computer-c-9", state: "detached", at: new Date().toISOString() };
    const slow = {
      release: async () => {
        store.rows.set("agent_computer:agent-1", replacement);
        return outcome === "deleted" ? { ok: true, value: undefined } : { ok: false, error: { code: "vendor", message: "Orgo answered 503" } };
      },
    };
    const done = await reconcileAgentComputer(store, "agent-1", async () => slow);
    assert.deepEqual(done, outcome === "deleted" ? { deleted: "computer-c-1" } : { failed: "Orgo answered 503" }, outcome);
    assert.deepEqual(store.rows.get("agent_computer:agent-1"), replacement, outcome);
  }
});

test("failed launch cleanup preserves a successor's record of the same machine", { timeout: 15_000 }, async (t) => {
  const { other, claim, provider, read } = await publishFixture(t);
  const paused = gate();
  t.mock.method(provider, "connect", async () => ({ ok: false, error: { code: "vendor", message: "could not connect" } }));
  const release = provider.release;
  t.mock.method(provider, "release", async (...args) => {
    const result = await release(...args);
    if (args[1] === "delete") await paused.pause();
    return result;
  });
  const failed = assert.rejects(claim("run-1"), /Orgo could not start a desktop computer/);
  try {
    await Promise.race([paused.entered, failed.then(() => { throw new Error("launch cleanup did not wait"); })]);
    await holdAgentComputer(other, "agent-1", "run-1", async () => false, { epoch: 2 });
    await other.settings.put(RECORD_KEY, nextRecord("c-1"));
    const record = await read();
    const hold = await read(HOLD_KEY);
    paused.resume();
    await failed;
    assert.deepEqual(await read(), record, "failed launch cleanup preserves the successor's exact record");
    assert.deepEqual(await read(HOLD_KEY), hold);
  } finally {
    paused.resume();
    await failed;
  }
});

for (const [name, janitor, moved, succeeded] of [
  ["janitor completion preserves a same-machine record under a different hold", true, true, true],
  ["janitor completion compares the record from before the provider call", true, false, true],
  ["reconcile completion cannot remove a record after the hold moves", false, true, true],
  ["reconcile failure cannot update a record after the hold moves", false, true, false],
  ["reconcile completion preserves a replacement under its still-current hold", false, false, true],
  ["reconcile failure preserves a replacement under its still-current hold", false, false, false],
]) test(name, { timeout: 15_000 }, async (t) => {
  const { store, other, claim, clock, read } = await publishFixture(t);
  t.mock.method(Date, "now", () => clock.now);
  await (await claim("run-1")).release();
  await store.agents.archive("agent-1", true);
  const paused = gate();
  const release = async () => {
    await paused.pause();
    return succeeded ? { ok: true, value: undefined } : { ok: false, error: { code: "vendor", message: "provider unavailable" } };
  };
  const deletion = janitor
    ? deleteUnderHold(store, "agent-1", "c-1", async () => true, release)
    : reconcileAgentComputer(store, "agent-1", async () => ({ release }));
  try {
    await Promise.race([paused.entered, deletion.then(() => { throw new Error("provider delete did not wait"); })]);
    if (moved) {
      clock.now = Date.parse(JSON.parse((await read(HOLD_KEY)).value).until) + 1;
      await holdAgentComputer(other, "agent-1", "run-1", async () => false, { epoch: 2 });
    }
    if (janitor || !moved) await other.settings.put(RECORD_KEY, nextRecord("c-1"));
    const record = await read();
    const hold = await read(HOLD_KEY);
    paused.resume();
    await deletion;
    assert.deepEqual(await read(), record, "delete bookkeeping leaves the exact record after a crossing");
    if (moved) assert.deepEqual(await read(HOLD_KEY), hold);
  } finally {
    paused.resume();
    await deletion;
  }
});

for (const [name, detach, moved] of [
  ["reconcile cannot mark deleting after its janitor hold moves", false, true],
  ["reconcile cannot mark deleting after its releasing hold moves", true, true],
  ["reconcile cannot mark a byte-changed record deleting under its still-current hold", false, false],
]) test(name, { timeout: 15_000 }, async (t) => {
  const { store, other, claim, provider, clock, read, replaceRecordText } = await publishFixture(t);
  t.mock.method(Date, "now", () => clock.now);
  const run = await claim("run-1");
  if (!detach) await run.release();
  await store.agents.archive("agent-1", true);
  const paused = gate();
  const move = store.settings.moveAgentComputerRecord;
  t.mock.method(store.settings, "moveAgentComputerRecord", async (agent, expected, change) => {
    if (agent === "agent-1" && change.kind === "replace" && change.value.state === "deleting") await paused.pause();
    return move(agent, expected, change);
  });
  const releases = t.mock.method(provider, "release");
  const deletion = detach ? run.release() : reconcileAgentComputer(store, "agent-1", async () => provider);
  try {
    await Promise.race([paused.entered, deletion.then(() => { throw new Error("deleting mark did not wait"); })]);
    if (moved) {
      clock.now = Date.parse(JSON.parse((await read(HOLD_KEY)).value).until) + 1;
      await holdAgentComputer(other, "agent-1", "run-1", async () => false, { epoch: 2 });
    } else {
      await replaceRecordText((await read()).value.replace('{"v":1,', '{ "v":1.0, '));
    }
    const record = await read();
    paused.resume();
    await deletion;
    assert.deepEqual(await read(), record, "reconcile leaves the exact record when its deleting mark loses");
    assert.equal(releases.mock.calls.filter(({ arguments: [, how] }) => how === "delete").length, 0);
  } finally {
    paused.resume();
    await deletion;
  }
});

test("reconcile accepts an exact record with noncanonical JSON", async (t) => {
  const { store, claim, provider, replaceRecordText, read } = await publishFixture(t);
  await (await claim("run-1")).release();
  const { value } = await read();
  await replaceRecordText(value.replace('{"v":1,', '{ "v":1.0, '));
  await store.agents.archive("agent-1", true);
  assert.deepEqual(await reconcileAgentComputer(store, "agent-1", async () => provider), { deleted: "computer-c-1" },
    "reconcile compares the observed record text rather than encoding a parsed record");
  assert.equal(await read(), undefined);
});

test("a persistent run needs its agent: without one it is refused in words, with nothing made", async () => {
  const { store, calls } = await setup();
  const root = scratch();
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(KEYS)) await putSealedKey(store, sealKey, name, value);
  await assert.rejects(
    computerForClaim({ runId: "run-1", epoch: 1, server: await serverIdOf(store), startedAt: STARTED, computer: PERSISTENT }, store, { mode: 1, kinds: KINDS, sealKey, providers: { orgo: () => keeperProvider(root, new Map(), calls) }, spec: SPEC, workspace: localWorkspace(root), check: { readBackOf, epoch: 1 } }),
    (error) => error.code === "computer_unavailable" && /persistent off/.test(error.message),
  );
  assert.deepEqual(calls, []);
});

test("archiving the agent, or turning persistent off, deletes its computer and forgets it; one it still wants is kept", async () => {
  for (const change of ["archive", "off", "other image"]) {
    const { store, computers, calls, provider, claim } = await setup();
    await (await claim("run-1")).release();
    assert.equal(await reconcileAgentComputer(store, "agent-1", async () => provider), undefined, "still wanted: nothing done");
    if (change === "archive") store.agents.archive("agent-1");
    else if (change === "off") store.agents.setComputer({ ...PERSISTENT, persistent: false });
    else store.agents.setComputer({ ...PERSISTENT, image: "windows" });
    assert.deepEqual(await reconcileAgentComputer(store, "agent-1", async () => provider), { deleted: "computer-c-1" }, change);
    assert.deepEqual(calls.at(-1), ["release", "c-1", "delete"], change);
    assert.equal(computers.size, 0, change);
    assert.equal(await agentComputerOf(store, "agent-1"), undefined, change);
  }
});

test("a saved size change is as an image change: the agent's computer of the old size is deleted and forgotten, so its next run makes one of the new size; the same size is kept", async () => {
  const SIZED = { ...PERSISTENT, cpus: 2, memory_mb: 8192 };
  const { store, computers, calls, provider, claim } = await setup(SIZED);
  await (await claim("run-1")).release();
  const record = await agentComputerOf(store, "agent-1");
  assert.deepEqual([record.cpus, record.memory_mb], [2, 8192], "the record keeps the size its setting asked");
  assert.equal(calls.find(([verb]) => verb === "create")[1].cpus, 2, "made at the size asked");
  store.agents.setComputer({ ...SIZED });
  assert.equal(await reconcileAgentComputer(store, "agent-1", async () => provider), undefined, "the same size: kept");
  store.agents.setComputer({ ...SIZED, cpus: 4, memory_mb: 16384 });
  assert.deepEqual(await reconcileAgentComputer(store, "agent-1", async () => provider), { deleted: "computer-c-1" });
  assert.deepEqual(calls.at(-1), ["release", "c-1", "delete"]);
  assert.equal(computers.size, 0);
  assert.equal(await agentComputerOf(store, "agent-1"), undefined);
});

test("a delete that fails keeps the record as deleting, with the provider's words", async () => {
  const { store, provider, claim } = await setup();
  await (await claim("run-1")).release();
  store.agents.archive("agent-1");
  const refusing = { release: async () => ({ ok: false, error: { code: "vendor", message: "Orgo answered 503" } }) };
  assert.deepEqual(await reconcileAgentComputer(store, "agent-1", async () => refusing), { failed: "Orgo answered 503" });
  const record = await agentComputerOf(store, "agent-1");
  assert.deepEqual([record.state, record.why], ["deleting", "Orgo answered 503"]);
  assert.deepEqual(await reconcileAgentComputer(store, "agent-1", async () => provider), { deleted: "computer-c-1" }, "the next reconcile deletes it");
});

test("a run that ends after its agent was archived detaches, then deletes the computer it no longer has a use for", async () => {
  const { store, computers, calls, claim } = await setup();
  const run = await claim("run-1");
  store.agents.archive("agent-1");
  await run.release();
  assert.deepEqual(calls.slice(-2), [["release", "c-1", "detach"], ["release", "c-1", "delete"]]);
  assert.equal(computers.size, 0);
  assert.equal(await agentComputerOf(store, "agent-1"), undefined);
});

test("the janitor's ownerGone: another server's owner is never gone here; this server's is gone once its agent has no use for a computer of this provider", async () => {
  const store = memoryStore();
  const server = await serverIdOf(store);
  const gone = ownerGoneOf(store, server, "orgo");
  assert.equal(await gone({ agent: "agent-1", server: "aaaaaaaaaaaa" }), false, "another server's");
  assert.equal(await gone({ agent: "agent-1" }), false, "no server named: no agent of this server's");
  assert.equal(await gone({ agent: "agent-1", server }), false, "wanted");
  assert.equal(await ownerGoneOf(store, server, "docker")({ agent: "agent-1", server }), true, "wanted on another provider");
  assert.equal(await gone({ agent: "agent-9", server }), true, "no such agent");
  store.agents.archive("agent-1");
  assert.equal(await gone({ agent: "agent-1", server }), true, "archived");
});

test("the server's janitor sweeps an agent's own computer by its owner: kept while its agent wants it, whatever the time; deleted once archived; another server's never touched", async () => {
  const { store, computers, provider, claim } = await setup();
  await (await claim("run-1")).release();
  // Another server's agent of the same id, on the same vendor account: listed too, never this server's.
  computers.set("c-other", { id: "c-other", name: "computer-c-other", labels: { "agentrun.owner": "agent:agent-1", "agentrun.owner-server": "ffffffffffff" }, state: "stopped", owned: true });
  const janitor = (now) =>
    sweepServerComputers({ store: { ...store, runs: { ...store.runs, list: async () => [], heldAt: async () => undefined }, computerLedger: store.computerLedger }, computers: { kinds: KINDS, providers: { orgo: () => provider }, keyOf: async (name) => KEYS[name] }, now: () => now });
  assert.deepEqual((await janitor(Date.now() + 1e10)).find((one) => one.provider === "orgo").swept, { ok: true, value: { deleted: [], kept: 1 } });
  assert.equal(computers.size, 2);
  store.agents.archive("agent-1");
  assert.deepEqual((await janitor(Date.now())).find((one) => one.provider === "orgo").swept, { ok: true, value: { deleted: ["computer-c-1"], kept: 0 } });
  assert.deepEqual([...computers.keys()], ["c-other"], "another server's agent's computer is left");
});

test("an agent that wants its computer back after the janitor judged its owner gone keeps it: the janitor asks again under the hold, and deletes nothing", async () => {
  const { store, computers, provider, claim } = await setup();
  await (await claim("run-1")).release();
  store.agents.archive("agent-1");
  // The agent is unarchived just as the janitor takes its delete hold: after ownerGone said gone, before the delete.
  const putIfAbsent = store.settings.putIfAbsent;
  store.settings.putIfAbsent = async (key, value) => {
    if (key === "agent_computer_hold:agent-1" && value.run.startsWith("delete:")) (await store.agents.get("agent-1")).archivedAt = null;
    return putIfAbsent(key, value);
  };
  const swept = await sweepServerComputers({ store: { ...store, runs: { ...store.runs, list: async () => [], heldAt: async () => undefined }, computerLedger: store.computerLedger }, computers: { kinds: KINDS, providers: { orgo: () => provider }, keyOf: async (name) => KEYS[name] }, now: () => Date.now() });
  store.settings.putIfAbsent = putIfAbsent;
  const orgo = swept.find((one) => one.provider === "orgo").swept;
  assert.equal(orgo.ok, false);
  assert.match(orgo.error.message, /wants its computer again, so it is kept/);
  assert.equal(computers.get("c-1").state, "stopped", "kept, as it was");
  assert.equal((await agentComputerOf(store, "agent-1")).state, "detached", "its record stands");
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false, "the janitor's hold is let go");
});

test("a janitor sweep that deletes an agent's computer an earlier delete failed on clears the agent's record of it", async () => {
  const { store, computers, provider, claim } = await setup();
  await (await claim("run-1")).release();
  store.agents.archive("agent-1");
  const refusing = { release: async () => ({ ok: false, error: { code: "vendor", message: "Orgo answered 503" } }) };
  await reconcileAgentComputer(store, "agent-1", async () => refusing);
  assert.equal((await agentComputerOf(store, "agent-1")).state, "deleting");
  const swept = await sweepServerComputers({ store: { ...store, runs: { ...store.runs, list: async () => [], heldAt: async () => undefined }, computerLedger: store.computerLedger }, computers: { kinds: KINDS, providers: { orgo: () => provider }, keyOf: async (name) => KEYS[name] }, now: () => Date.now() });
  assert.deepEqual(swept.find((one) => one.provider === "orgo").swept, { ok: true, value: { deleted: ["computer-c-1"], kept: 0 } });
  assert.equal(computers.size, 0);
  assert.equal(await agentComputerOf(store, "agent-1"), undefined, "the view shows no computer");
  assert.equal(store.rows.has("agent_computer_hold:agent-1"), false, "the janitor's hold is let go");
});

test("computer.persistent: a boolean, refused (422 not_allowed) where the selected configuration keeps no computer", () => {
  assert.deepEqual(computerIssues(PERSISTENT, "computer"), []);
  assert.deepEqual(computerIssues({ ...PERSISTENT, image: "linux" }, "computer"), []);
  assert.deepEqual(computerIssues({ ...PERSISTENT, persistent: false }, "computer"), []);
  const [docker] = computerIssues({ kind: "sandbox", provider: "docker", persistent: true }, "computer");
  assert.deepEqual([docker.field, docker.reason], ["computer.persistent", "not_allowed"]);
  assert.match(docker.message, /keeps no computer for an agent between runs/);
  // Archil's sandbox can be kept (its provider declares persistence), but no sandbox takes each run's folder in turn yet.
  const [archil] = computerIssues({ kind: "sandbox", provider: "archil", persistent: true }, "computer");
  assert.deepEqual([archil.field, archil.reason], ["computer.persistent", "not_allowed"]);
  assert.match(archil.message, /^Archil's sandbox is not kept for an agent here yet: each run's folder is mounted on a sandbox for that run alone$/);
  assert.deepEqual(computerIssues({ kind: "sandbox", provider: "archil" }, "computer"), [], "a run's own Archil sandbox is unchanged");
  const [shape] = computerIssues({ ...PERSISTENT, persistent: "yes" }, "computer");
  assert.deepEqual([shape.field, shape.reason], ["computer.persistent", "wrong_type"]);
  assert.deepEqual(computerIssues({ kind: "none", persistent: true }, "computer").map(({ reason }) => reason), ["not_allowed"], "no computer keeps nothing");
});

test("the claim refuses a persistent setting on a configuration that keeps none, in words, with nothing made", async () => {
  const { calls } = await setup();
  const root = scratch();
  const store = memoryStore({ kind: "sandbox", provider: "docker", persistent: true });
  await assert.rejects(
    computerForClaim({ runId: "run-1", epoch: 1, server: await serverIdOf(store), startedAt: STARTED, agentId: "agent-1", computer: { kind: "sandbox", provider: "docker", persistent: true } }, store, { mode: 1, kinds: KINDS, sealKey: randomBytes(32), providers: {}, spec: SPEC, workspace: localWorkspace(root), check: { readBackOf, epoch: 1 } }),
    (error) => error.code === "computer_unavailable" && /keeps no computer for an agent between runs/.test(error.message),
  );
  assert.deepEqual(calls, []);
});
