// A runner's shutdown keeps the run's computer for the next claim, as a park does (spec-holds.ts, ParkCause "shutdown"),
// through the runner, the pi spec and the adapter loop as they really run: a desktop run whose model request is in
// flight when runner-a closes is handed back with its desktop kept, nothing on it ended; runner-b's claim takes the
// same desktop back (no create, said to be the same one) and the run ends there, which lets it go.
//
// The desktop is --faux's machine behind a loopback vendor that keeps its computers across claims, as a vendor's account
// does (runner-park-keeps-computer.test.mjs): any runner reaches it, so it is not pinned.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { acpAdapter, acpFacts } from "@parcha/agentrun-harness-acp";
import { fakeEvents, fakeRecipe } from "../../run-adapters-acp/test/helpers.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { keptKeyOf, readKept } = await import("../dist/workspace/computer-kept.js");
const { sweepKeptComputers } = await import("../dist/workspace/computer-janitor.js");
const { takeLeft } = await import("../dist/workspace/computer-left.js");
const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { usageLinesOf } = await import("../dist/run-usage.js");
const { stopRunWith } = await import("../dist/paid-calls.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { sendCommand } = await import("../dist/runner/commands.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const FAUX = fauxComputers();
const SAME = "It's the same desktop, as the wait left it.";
after(closeOpenSessions);

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A vendor of --faux's desktops that keeps them across claims; every create and release recorded, with what ran on the
 *  desktop when it was deleted. */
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
      computers.set(id, { id, labels: { ...spec.labels }, desk: await FAUX.launch(entry, { kind: "desktop", keys: {} }), running: [] });
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      calls.push(["attach", id, ...(computers.get(id)?.running ?? [])]);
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
      calls.push(["release", ref.id, how, ...(computers.get(ref.id)?.running ?? [])]);
      if (how === "delete") {
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls };
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const releases = (vendor) => vendor.calls.filter(([verb]) => verb === "release");

/** run-1, a desktop run on the pi spec, and its runners: runner-a's model request is in flight until its stop cuts it;
 *  a later runner's answers. With `cli`, the fake ACP agent takes the same turns. `clock` drives the computer meter. */
async function rig(t, { wrapLoop, cli, clock } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-shutdown-keeps-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: DESKTOP, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
  await server.flush?.();
  const answer = scriptedOrigin([{ say: "done" }], []);
  const state = { inFlight: false };
  const fetch = (url, init) => {
    if (runners.length > 1) return answer(url, init);
    state.inFlight = true;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true }));
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = {
    kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, check: { readBackOf },
    spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", ...(clock ? { cpus: 1 } : {}) }),
    ...(clock ? { now: () => clock.now } : {}),
  };
  const env = clock ? { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.01" } : {};
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  const runner = (name) => {
    const spec = async (given, claim, run) => {
      const base = await adapterRunSpecFromLaunch(given, run, deps, claim);
      if (clock && runners.length > 1) clock.now += 3_000;
      if (!cli) return base;
      // Keep the desktop and release hooks, with a real CLI session that leaves its turn open on SIGTERM.
      const script = runners.length === 1 ? [{ hang: true }] : [{ say: "done" }];
      const recipe = fakeRecipe(dir, { script });
      state.agent = recipe;
      const adapter = acpAdapter({ recipe, sessionsDir: join(dir, name) });
      const open = adapter.open.bind(adapter);
      adapter.open = (session, io) => open(session, { ...io, hostCloses: async () => {
        state.closing = await io.hostCloses();
        await cli.afterClose?.(run);
        state.specShutdown = run.shutDown();
        return state.closing;
      } });
      return { ...base, adapter, facts: acpFacts(recipe.id), record: "loop" };
    };
    const inner = createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (harness, given) => (harness === "pi" ? createAdapterLoop((claim, run) => spec(given, claim, run)) : undefined) });
    const one = startRunner({ store, name, leaseMs: 30_000, stopMarginMs: 5_000, drainMs: cli ? 15_000 : 0, createLoop: (made) => {
      const loop = inner(cli ? {
        ...made,
        closesUnder: async () => {
          const closing = await made.closesUnder();
          await cli.beforeClose?.();
          return closing;
        },
        ...(cli.lost ? { claimLost: () => state.lost, stillHolds: () => !state.lost } : {}),
      } : made);
      return wrapLoop ? wrapLoop(loop) : loop;
    } });
    runners.push(one);
    return one;
  };
  return { server, vendor, state, runner, runners, computerDeps, env };
}

// The runner confirms its close. Deliver a stop before hostCloses records that answer or a cancel just after.
async function signalCli(t, { race, clock } = {}) {
  let dispatch;
  const command = async () => {
    const row = await sendCommand(setup.server, RUN, { kind: race });
    void dispatch.stop({ kind: "command", commandId: row.id, ...(race === "cancel" ? { cancel: true } : {}) });
  };
  const cli = {
    beforeClose: race === "stop" ? command : undefined,
    lost: race === "claim-lost",
    async afterClose(run) {
      if (race === "cancel") return command();
      if (race === "cap") return stopRunWith(run.ledger.pause)("The run reached its spend cap.");
      if (race === "claim-lost") {
        state.lost = true;
        void dispatch.stop({ kind: "claim-lost" });
      }
    },
  };
  const stops = [];
  const setup = await rig(t, { cli, clock, wrapLoop(loop) {
    dispatch = loop;
    const stop = loop.stop.bind(loop);
    loop.stop = (reason) => {
      stops.push(reason.kind);
      return stop(reason);
    };
    return loop;
  } });
  const { state, vendor, runner } = setup;
  const first = runner("runner-a");
  const agent = await until(() => state.agent && fakeEvents(state.agent).find((event) => event.type === "hang"), "the CLI in its turn", 20_000);
  vendor.computers.get("d1").running.push("dev-server");
  if (clock) clock.now += 2_000;
  process.kill(agent.pid, "SIGTERM");
  await first.close();
  assert.equal(state.closing, true, "the runner confirmed the handover");
  const expected = { stop: ["command"], cancel: ["command"], "claim-lost": ["claim-lost"] };
  assert.deepEqual(stops, expected[race] ?? [], "the runner never sent the loop a shutdown stop");
  return setup;
}

test("a CLI signalled as its runner closes hands the same desktop and its running programs to the next claim", { timeout: 120_000 }, async (t) => {
  const { server, vendor, runner, state } = await signalCli(t);
  assert.equal(state.specShutdown, true, "the folder claim sees the CLI handover as a shutdown");
  const handed = await server.runs.get(RUN);
  assert.deepEqual([handed.state, handed.runner], ["running", null]);
  assert.deepEqual(releases(vendor), [], "the handover left the desktop running");
  assert.equal((await readKept(server.settings, RUN))?.id, "d1");

  await resumeCli(server, runner);
  assert.deepEqual(creates(vendor), ["d1"]);
  assert.deepEqual(vendor.calls.filter(([verb]) => verb === "attach"), [["attach", "d1", "dev-server"]]);
  // The run reads ended before its end lets the computer go.
  await until(async () => releases(vendor).length > 0 && (await readKept(server.settings, RUN)) === undefined, "the ended run lets the desktop go", 10_000);
  assert.deepEqual(releases(vendor), [["release", "d1", "delete", "dev-server"]]);
  assert.equal(await readKept(server.settings, RUN), undefined);
});

async function resumeCli(server, runner) {
  runner("runner-b");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the CLI resumes and ends");
  assert.equal(row.state, "ended", JSON.stringify(row));
}

for (const race of ["stop", "cancel", "cap"]) {
  test(`a ${race} when the CLI receives SIGTERM during shutdown lets the desktop go`, { timeout: 120_000 }, async (t) => {
    const { server, vendor, state } = await signalCli(t, { race });
    assert.equal(state.specShutdown, false, "the folder claim sees the competing stop");
    assert.equal(await readKept(server.settings, RUN), undefined);
    assert.deepEqual(releases(vendor), [["release", "d1", "delete", "dev-server"]]);
  });
}

test("a claim lost during CLI shutdown leaves the desktop to the usual lost-claim cleanup", { timeout: 120_000 }, async (t) => {
  const { server, vendor, runners } = await signalCli(t, { race: "claim-lost" });
  const row = await server.runs.get(RUN);
  const next = { runId: RUN, server: await serverIdOf(server), startedAt: row.startedAt, epoch: row.epoch + 1 };
  const left = takeLeft(next, { runner: "runner-a", incarnation: runners[0].incarnation }, DESKTOP);
  try {
    assert.equal(await readKept(server.settings, RUN), undefined);
    assert.deepEqual(releases(vendor), []);
    assert.equal(left?.id, "d1", "left to the lost claim's normal cleanup");
  } finally {
    await left?.drop();
  }
});

test("the two CLI claims book adjacent stretches on the same computer exactly once", { timeout: 120_000 }, async (t) => {
  const start = Date.now();
  const { server, runner } = await signalCli(t, { clock: { now: start } });
  assert.deepEqual((await server.computerIntervals.forRun(RUN)).map((one) => one.bookedMs), [2_000]);
  await resumeCli(server, runner);
  const { entries } = await journalRecords(server.readJournal(RUN), ctx);
  const booked = entries.filter(({ kind, data }) => kind === "runner.request" && data.tool === "compute" && !data.hold);
  assert.deepEqual(booked.map(({ data }) => data.ref), [
    `compute:faux-desktop:d1:vcpu@${start}-${start + 2_000}`,
    `compute:faux-desktop:d1:vcpu@${start + 2_000}-${start + 5_000}`,
  ]);
  assert.deepEqual((await server.computerIntervals.forRun(RUN)).map((one) => one.bookedMs), [5_000]);
  assert.deepEqual(await server.computerIntervals.owedForRun(RUN), []);
});

for (const cli of [false, true]) {
  test(`an unclaimed desktop after ${cli ? "the CLI's signal" : "an ordinary shutdown"} is swept once with only its claimed seconds booked`, { timeout: 120_000 }, async (t) => {
    const start = Date.now();
    const clock = { now: start };
    const { server, state, runner, vendor, computerDeps, env } = cli ? await signalCli(t, { clock }) : await rig(t, { clock });
    if (!cli) {
      const first = runner("runner-a");
      await until(() => state.inFlight, "the first turn");
      clock.now += 2_000;
      await first.close();
    }
    const kept = await readKept(server.settings, RUN);
    assert.equal(kept?.id, "d1");
    assert.deepEqual(releases(vendor), []);
    const now = () => kept.until + 1;
    const store = { ...server, sealedKeys: { ...server.sealedKeys, clock: async () => now() } };
    const sweep = () => sweepKeptComputers({ store, computers: computerDeps, env, sealKey: SEAL_KEY, now, only: RUN });
    assert.deepEqual((await sweep()).ended, ["d1"]);
    assert.deepEqual((await sweep()).ended, []);
    assert.deepEqual(releases(vendor).map((call) => call.slice(0, 3)), [["release", "d1", "delete"]]);
    const intervals = await server.computerIntervals.forRun(RUN);
    assert.equal(intervals.length, 1);
    const [one] = intervals;
    assert.deepEqual([one.startedAt, one.endedAt, one.bookedMs], [start, now(), 2_000]);
    // The run is still open. Read its bookings directly, as the final usage view waits for the run to end.
    const { entries } = await journalRecords(server.readJournal(RUN), ctx);
    const usage = usageLinesOf(entries, undefined, new Map(), { rows: [one], at: now() });
    const cpu = usage.lines.filter((line) => line.meter === "compute_time" && line.resource === "vcpu");
    assert.equal(cpu.reduce((sum, line) => sum + line.usd, 0), 0.02);
    assert.equal(cpu.reduce((sum, line) => sum + line.unheld_quantity, 0), (now() - start - 2_000) / 1000);
  });
}

test("a runner's shutdown mid-turn keeps the run's desktop, nothing on it ended, and the next runner's claim takes it back with what runs on it: no create, said to be the same desktop, let go at the run's end", { timeout: 120_000 }, async (t) => {
  const { server, vendor, state, runner } = await rig(t);
  const a = runner("runner-a");
  await until(() => state.inFlight && creates(vendor).length === 1, "runner-a's turn in flight on its desktop");
  // What the run started on the desktop before the shutdown (a dev server), as the vendor's machine holds it.
  vendor.computers.get("d1").running.push("dev-server");
  await a.close();
  const handed = await server.runs.get(RUN);
  assert.deepEqual([handed.state, handed.runner], ["running", null], "handed back still running");
  assert.deepEqual(releases(vendor), [], "the desktop neither deleted nor paused at the shutdown");
  const kept = await readKept(server.settings, RUN);
  assert.deepEqual([kept?.id, kept?.runner], ["d1", undefined], "kept for any runner's claim");

  runner("runner-b");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run ends on runner-b");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(creates(vendor), ["d1"], "the same desktop: no create at the resume");
  await until(() => releases(vendor).length > 0, "let go at the run's end", 10_000);
  assert.deepEqual(releases(vendor), [["release", "d1", "delete", "dev-server"]], "deleted once, at the run's end, what ran on it before the shutdown still running then");
  const said = (await runTimeline(server, RUN, ctx)).map((entry) => entry.summary ?? "");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `the resume said it is the same one: ${JSON.stringify(said)}`);
  assert.equal(await server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
});

// A person's stop is the run's end: a shutdown that comes after it, to the same loop, keeps nothing (the release window's
// cause reads the loop's first stop, never its later one).
test("a person's stop, then a shutdown stop of the same loop: nothing kept, the desktop deleted as at the run's end", { timeout: 120_000 }, async (t) => {
  const stops = [];
  const { server, vendor, state, runner } = await rig(t, { wrapLoop: (loop) => {
    const stop = loop.stop.bind(loop);
    loop.stop = (reason) => {
      stops.push(reason.kind);
      const stopped = stop(reason);
      if (reason.kind === "command") {
        stops.push("shutdown");
        void stop({ kind: "shutdown" });
      }
      return stopped;
    };
    return loop;
  } });
  runner("runner-a");
  await until(() => state.inFlight && creates(vendor).length === 1, "runner-a's turn in flight");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(() => stops.includes("shutdown"), "both stops reached the loop");
  await until(async () => (await server.runs.get(RUN)).runner === null, "the claim let go", 20_000);
  await until(() => releases(vendor).length > 0, "the desktop let go", 10_000);
  assert.equal(await server.settings.get(keptKeyOf(RUN)), undefined, "no keep");
  assert.deepEqual(releases(vendor).map(([, id, how]) => [id, how]), [["d1", "delete"]], "deleted, never kept");
});
