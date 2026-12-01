// A parked run's computer under its cap and its budgets, through the runner, the pi spec and the adapter loop as they
// really run, on a desktop priced at $0.002 a second (--faux's machine behind a loopback vendor). A park for money (the
// cap's, or a paid call's refusal) ends the computer, on every capped run, with limits or not: nothing is kept. Any other
// park first holds the keep (10 minutes of the desktop's time) on the budgets its time draws on: held, the desktop is
// kept, and the time it was kept is booked when the run takes it back; not held, nothing is kept and the desktop goes
// at the park.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { KEEP_MS, keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { keptAtEnd } = await import("../dist/workspace/park-keep.js");
const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const RUN = "run-1";
/** --faux's desktop priced at $0.001 a vCPU-second; its spec asks two: $0.002 a second, $0.60 a stretch, $1.20 a keep. */
const PRICED = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.001" };
const RATE = 0.002;
const SEAL_KEY = Buffer.alloc(32, 7);
const DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const FAUX = fauxComputers();
after(closeOpenSessions);

const HOLD = "The desktop is kept for 10 minutes while you decide.";
const SAME = "It's the same desktop, as the wait left it.";
const LAPSED = "The desktop wasn't kept: 10 minutes passed.";
const ROW = "AgentRun: Your computer was replaced. The earlier one is gone, with its screen and refs. Look at the screen again before acting.";
const NOTES = /AgentRun server note: your computer was replaced[^<]*/g;

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A vendor of --faux's desktops that keeps them across claims: create starts one under the spec's labels, attach and
 *  connect find it, delete ends it. Every create and release is recorded. */
function fauxVendor() {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  const calls = [];
  let made = 0;
  const provider = {
    id: "faux-desktop",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `d${++made}`;
      calls.push(["create", id]);
      computers.set(id, { id, labels: { ...spec.labels }, desk: await FAUX.launch(entry, { kind: "desktop", keys: {} }) });
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      if (!computers.has(id)) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      return { ok: true, value: { id, name: id, spec: { image: "faux", user: "1000:1000", network: "open" } } };
    },
    async connect({ id }) {
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: one.desk.client, hello: one.desk.hello, close: async () => {} } };
    },
    async watch() {
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } };
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      if (how === "delete") {
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls };
}

/** run-1 on a desktop whose tools ask (the `desktop` key), run by a runner on the pi spec with a scripted model: a
 *  screenshot, then an answer. Rests parked on the screenshot's ask. With `asks`, the agent's body and the script that
 *  parks it instead (an ask_person). `views`: each live view the claims open, by the closes it gets (a stand-in for
 *  computer-live.ts openComputerView). `turnOff`: once the model's first answer is made, and before the call in it is
 *  decided, the owner sets the desktop to deny, so that call turns the desktop off for the rest of the run, after the
 *  claim's spec was built and its desktop started. `ends`: the runner books a parked run's held keep at an end with no
 *  loop (keptAtEnd) and deletes what the run's computers left at its end (runEndComputers), as the runner's main does.
 *  `refuseResume`: the spec of a claim that takes the parked run back is refused (ClaimRefused), as a handed sign-in
 *  that won't read back refuses it. */
async function parkedRun(t, { asks, views, turnOff, money, ends, refuseResume } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-park-keeps-"));
  // The keep's end is stamped and judged on the store's clock, so the test moves the stores' clock and the runner's together.
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const store = await openSqliteStore({ dataDir: dir, role: "runner", now });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: DESKTOP, ...(asks?.body ?? { tools: ["read"], toolSettings: { desktop: { permission: "ask" } } }) } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, ...(money ?? {}) } });
  // Someone can answer an ask (server-approvers.ts APPROVERS_KEY), so it parks.
  await server.settings.put("approvers", { approvers: true });
  await server.flush?.();
  const requests = [];
  const origin = scriptedOrigin(asks?.script ?? [{ call: "computer_screenshot", args: {} }, { say: "done" }], requests);
  let denyNext = turnOff === true;
  const fetch = async (url, init) => {
    const answer = await origin(url, init);
    if (denyNext) {
      denyNext = false;
      await server.settings.put("tool-settings", { desktop: { permission: "deny" } });
      await server.flush?.();
    }
    return answer;
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", cpus: 2 }), check: { readBackOf }, now,...(views ? { openComputerView: async () => { const closes = []; views.push(closes); return { ok: true, view: { close: (why) => void closes.push(why) } }; } } : {}) };
  const deps = { env: { ...PRICED }, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim, computerDeps };
  // `ended`: settles once the run's end has done its work (runEnded, which the runner calls once the run's row is final):
  // its computers deleted and the keep's row gone.
  let endDone;
  const ended = new Promise((resolve) => (endDone = resolve));
  const endComputers = ends && runEndComputers({ store, computers: { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider } }, env: PRICED, sealKey: SEAL_KEY, log: () => {} });
  runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    ...(ends ? { keptAtEnd: keptAtEnd({ store, env: PRICED, log: () => {} }), runEnded: (claim) => endComputers(claim).finally(endDone) } : {}),
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => (refuseResume && claim.from === "parked" ? Promise.reject(new ClaimRefused("The run's sign-in would not read back.")) : adapterRunSpecFromLaunch(given, run, deps, claim))) : undefined) }),
  });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  assert.equal(row.state, "parked", JSON.stringify(row));
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const [ask] = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data);
  if (!asks) assert.ok(ask, "parked on the screenshot's ask");
  const read = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY, now });
  return { server, vendor, clock, requests, ask, entries: records.entries, read, ended };
}

/** Until the run ends; its row and its timeline's summaries. */
async function ends(one, state = "ended") {
  const row = await until(async () => {
    const now = await one.server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run ends");
  assert.equal(row.state, state, JSON.stringify(row));
  return (await runTimeline(one.server, RUN, ctx)).map((entry) => entry.summary ?? "");
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const deletes = (vendor) => vendor.calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id]) => id);
const notes = (requests) => requests.map((body) => (JSON.stringify(body).match(NOTES) ?? []).length);
/** The vendor's deletes, once they are `want`: the run's row reads ended before its claim's release has answered. */
async function deleted(vendor, want, what) {
  await until(async () => deletes(vendor).length >= want.length, what, 10_000).catch(() => undefined);
  assert.deepEqual(deletes(vendor), want, what);
}


/** What the run's computer time booked, in dollars: its paid tools' bookings of `compute` time. */
async function computeBooked(server) {
  const row = await server.runs.get(RUN);
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const requests = new Map();
  let usd = 0;
  for (const entry of records.entries) {
    const data = entry.data ?? {};
    if (entry.kind === "runner.request" && data.tool === "compute" && data.hold !== true) requests.set(`${entry.conversationId}:${data.turn}`, data);
    if (entry.kind === "runner.turn" && requests.has(`${entry.conversationId}:${data.turn}`)) usd += data.usd ?? 0;
  }
  return usd;
}

test("an approval park whose keep its time budget holds keeps the desktop, and the time it was kept is booked at the resume", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { money: { max_cost_usd: 11, limits: { time_usd: 10, other_usd: 1, allowances: [] } } });
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  assert.ok(await one.server.settings.get(keptKeyOf(RUN)), "its keep is on the server");
  one.clock.offset = 60_000;
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "the same desktop");
  const booked = await computeBooked(one.server);
  assert.ok(booked >= 60 * RATE - 1e-9 && booked < 60 * RATE + 0.05, `the minute it was kept is booked: $${booked}`);
});

test("an approval park whose keep its time budget can't hold keeps nothing: the desktop goes at the park", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { money: { max_cost_usd: 2, limits: { time_usd: 1, other_usd: 1, allowances: [] } } });
  await deleted(one.vendor, ["d1"], "let go at the park");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "no keep on the server");
  const said = (await runTimeline(one.server, RUN, ctx)).map((entry) => entry.summary ?? "");
  assert.deepEqual(said.filter((summary) => summary.includes(HOLD)), [], `the park says nothing of keeping it: ${JSON.stringify(said)}`);
});

test("a held keep that ran out before a cancel books its 10 minutes once, on the time budget, before the end; nothing after", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { money: { max_cost_usd: 11, limits: { time_usd: 10, other_usd: 1, allowances: [] } }, ends: true });
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  const atPark = await computeBooked(one.server);
  const timeOf = (view) => view.cost.budgets?.find((line) => line.budget === "time")?.used_usd;
  assert.ok(Math.abs(timeOf(await one.read()) - atPark) < 1e-9, "the time budget used what the desktop ran before the park");
  // Past its keep with no janitor: still parked, and nothing of the keep booked yet.
  one.clock.offset = KEEP_MS + 300_000;
  assert.equal(await computeBooked(one.server), atPark, "nothing booked while parked");
  await one.server.command(RUN, { kind: "cancel" });
  // The run's end did its work: the desktop deleted, then the keep's row (read ended once its booking landed) gone.
  await one.ended;
  assert.deepEqual(deletes(one.vendor), ["d1"], "deleted at that end");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
  // The keep's own 10 minutes at $0.002 a second ($1.20), never the 5 minutes past it, on the time budget the keep held.
  const kept = (await computeBooked(one.server)) - atPark;
  assert.ok(kept >= ((KEEP_MS - 1_000) / 1000) * RATE && kept <= ((KEEP_MS + 30_000) / 1000) * RATE, `the keep booked up to its end: $${kept}`);
  const view = await one.read();
  assert.equal(view.status, "cancelled");
  assert.ok(Math.abs(timeOf(view) - (atPark + kept)) < 1e-6, `the time budget holds the keep: ${JSON.stringify(view.cost.budgets)}`);
  one.clock.offset = KEEP_MS + 1_200_000;
  assert.equal(await computeBooked(one.server), atPark + kept, "nothing booked after the end");
  assert.deepEqual((await one.read()).cost.budgets, view.cost.budgets);
});

test("a held keep whose resume's spec is refused books the minute it was kept, on the time budget, before the failed end", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { money: { max_cost_usd: 11, limits: { time_usd: 10, other_usd: 1, allowances: [] } }, ends: true, refuseResume: true });
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  const atPark = await computeBooked(one.server);
  one.clock.offset = 60_000;
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  await one.ended;
  const view = await one.read();
  assert.equal(view.status, "failed");
  const kept = (await computeBooked(one.server)) - atPark;
  // The stores' clock is the real clock plus the test's offset, so the kept time is the offset's minute plus the real
  // time the park and the resume took: up to about 30 s more, never less than the minute.
  assert.ok(kept >= 59 * RATE - 1e-9 && kept <= 90 * RATE, `the minute it was kept is booked: $${kept}`);
  const time = view.cost.budgets?.find((line) => line.budget === "time")?.used_usd;
  assert.ok(Math.abs(time - (atPark + kept)) < 1e-6, `the time budget holds the keep: ${JSON.stringify(view.cost.budgets)}`);
});

test("a cap park on a run with no limits ends the desktop: nothing is kept", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { money: { max_cost_usd: 0.5 }, asks: { body: { tools: ["read"], toolSettings: { desktop: { permission: "allow" } } }, script: [{ call: "computer_screenshot", args: {} }, { say: "done" }] } });
  assert.ok(one.entries.some((entry) => entry.kind === "agentrun.budget"), "parked at its cap");
  await deleted(one.vendor, ["d1"], "let go at the park");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "no keep on the server");
});
