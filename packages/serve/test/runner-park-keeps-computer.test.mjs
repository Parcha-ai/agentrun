// A run on a desktop that parks for a tool's approval keeps its desktop (computer-kept.ts), through the runner, the pi
// spec and the adapter loop as they really run: the park says the desktop is kept for 10 minutes; an approval within
// them resumes the run on the same desktop (no second create, no replaced row, no server note to the model); one after
// them resumes on a new desktop, said once with why, the kept one let go; a stop while parked lets it go at once; one a
// deny turned off before the park is let go at it, never said to be kept.
//
// The desktop is --faux's machine (faux-computers.ts) behind a loopback vendor that keeps its computers across claims,
// as a vendor's account does: nothing is rented. The clock the keep is read by is the test's, the stores' and the runner's alike.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { KEEP_MS, keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { momentOverStore, viewOverStore } = await import("../dist/store-view.js");
const { message, messageCapOf } = await import("../dist/runs-over-store.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const FAUX = fauxComputers();
after(closeOpenSessions);

const HOLD = "The desktop is kept for 10 minutes while you decide.";
const SAME = "It's the same desktop, as the wait left it.";
const LAPSED = "The time to keep the desktop has expired.";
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
 *  claim's spec was built and its desktop started. `priced`: the desktop's time costs $0.0001 a second while a claim
 *  holds it. */
async function parkedRun(t, { asks, views, turnOff, capped, live, priced } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-park-keeps-"));
  // The keep's end is stamped and judged on the store's clock, so the test moves the stores' clock and the runner's together.
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const schema = onPostgres ? await freshSchema() : undefined;
  const open = (role) => (schema ? openPostgresStore({ url: PG_URL, schema, role, testClock: now }) : openSqliteStore({ dataDir: dir, role, now }));
  const server = await open("server");
  const store = await open("runner");
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    if (schema) await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: DESKTOP, ...(asks?.body ?? { tools: ["read"], ...(capped ? {} : { toolSettings: { desktop: { permission: "ask" } } }) }) } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", ...(capped ? { max_cost_usd: 0.5 } : {}), ...(live ? { host_scope: { source: "example", kind: "session", id: "opaque", version: "01" }, features: { live_usage_v1: true } } : {}), model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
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
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch, price: () => (capped ? capped.usd ?? 0.3 : 0), cost: { input: 0, output: capped ? 4000 : 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", ...(priced ? { cpus: 2 } : {}), lifetimeMs: 600_000, network: "open" }), check: { readBackOf }, now,...(views ? { openComputerView: async () => { const closes = []; views.push(closes); return { ok: true, view: { close: (why) => void closes.push(why) } }; } } : {}) };
  const deps = { env: priced ? { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.00005" } : {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => (capped?.output === undefined ? route : { ...route, cost: { ...route.cost, output: capped.output } }), computerForClaim: claimComputer, computerDeps };
  runner = startRunner({
    store, name: "runner-a", runEnded: runEndComputers({ store, computers: computerDeps, env: {}, sealKey: SEAL_KEY, log: () => {} }), ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) }),
  });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  assert.equal(row.state, "parked", JSON.stringify(row));
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const [ask] = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data);
  if (!asks && !capped) assert.ok(ask, "parked on the screenshot's ask");
  return { server, vendor, clock, requests, ask, entries: records.entries };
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

test("a desktop run parked on a tool's approval and approved within 10 minutes goes on on the same desktop: no second create, not called a new one, no note to the model", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  assert.deepEqual(creates(one.vendor), ["d1"]);
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  assert.ok(await one.server.settings.get(keptKeyOf(RUN)), "its keep is on the server");
  one.clock.offset = 60_000;
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "the same desktop: no create at the resume");
  await deleted(one.vendor, ["d1"], "let go at the run's end");
  assert.equal(said.filter((summary) => summary === HOLD).length, 1, `the park said it is kept: ${JSON.stringify(said)}`);
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, "the resume said it is the same one");
  assert.deepEqual(said.filter((summary) => summary.startsWith("AgentRun: Your computer")), [], "no replaced row");
  assert.deepEqual(notes(one.requests).filter(Boolean), [], "no server note to the model");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
});

test("a desktop run approved after 10 minutes goes on on a new desktop: the kept one let go, said once with why, the model told once", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  one.clock.offset = KEEP_MS + 1_000;
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1", "d2"], "a new desktop");
  await deleted(one.vendor, ["d1", "d2"], "the kept one let go before it, the new one at the end");
  assert.equal(said.filter((summary) => summary.includes(`${LAPSED} It's a new desktop`)).length, 1, `said once, with why: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary.startsWith("AgentRun: Your computer")), [ROW], "the replaced row once");
  assert.deepEqual(notes(one.requests).filter(Boolean), [1], "the model told once");
});

test("a stop while parked lets the kept desktop go at once", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  await one.server.command(RUN, { kind: "stop" });
  await ends(one, "stopped");
  assert.deepEqual(creates(one.vendor), ["d1"]);
  await deleted(one.vendor, ["d1"], "let go by the stop's claim");
  await until(async () => one.vendor.computers.size === 0, "nothing left running", 10_000);
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined);
});

test("a denial while parked goes on on the same desktop, the call refused: the run's end then lets it go", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  await one.server.command(RUN, { kind: "deny", body: { approval: one.ask.callId, note: "not now" } });
  const said = await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "no new desktop");
  await deleted(one.vendor, ["d1"], "let go at the run's end");
  assert.deepEqual(said.filter((summary) => summary.startsWith("AgentRun: Your computer")), []);
});

/** The one close of the parking claim's view: parked for `cause`, kept until about 10 minutes from the park. */
function parkedClose(views, cause, from) {
  assert.equal(views.length, 1, "one view opened before the park");
  assert.equal(views[0].length, 1, `closed once at the park: ${JSON.stringify(views[0])}`);
  const [why] = views[0];
  assert.equal(why.parked, cause, `the view's end says the run waits for its ${cause}, never "ended": ${JSON.stringify(why)}`);
  assert.ok(why.until >= from + KEEP_MS && why.until <= Date.now() + KEEP_MS, `kept until 10 minutes from the park: ${why.until - from}`);
}

test("a park on a tool's approval closes the desktop's live view saying it waits for approval and is kept; the resume in time reopens it on the same desktop", { timeout: 120_000 }, async (t) => {
  const views = [];
  const from = Date.now();
  const one = await parkedRun(t, { views });
  parkedClose(views, "approval", from);
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "the same desktop");
  assert.equal(views.length, 2, "the resume opened the view again");
  assert.ok(views[1].every((why) => typeof why === "string"), `the resumed view closed at the run's end, not parked: ${JSON.stringify(views[1])}`);
});

test("a park on ask_person closes the desktop's live view saying it waits for an answer and is kept", { timeout: 120_000 }, async (t) => {
  const views = [];
  const from = Date.now();
  const one = await parkedRun(t, { views, asks: { body: { tools: ["ask_person"] }, script: [{ call: "ask_person", args: { question: "Which tab?" } }, { say: "done" }] } });
  parkedClose(views, "answer", from);
  await one.server.command(RUN, { kind: "steer", body: { text: "the first" } });
  await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "the same desktop");
  assert.equal(views.length, 2, "the resume opened the view again");
});

// The pi spec's kept words are read at the park, never fixed when the spec is built: here the desktop is on when the
// claim builds the spec, and a deny of one of its calls turns it off before the run parks in the same claim.
test("a desktop turned off by a deny after its claim started it, then parked on ask_person, is let go at the park, which says nothing of keeping it", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { turnOff: true, asks: { body: { tools: ["ask_person"] }, script: [{ call: "computer_screenshot", args: {} }, { call: "ask_person", args: { question: "Which tab?" } }, { say: "done" }] } });
  assert.deepEqual(creates(one.vendor), ["d1"], "the claim started the desktop before the deny");
  assert.deepEqual(one.entries.filter((entry) => entry.kind === "agentrun.computer.off").map((entry) => entry.data), [{ computer: "desktop" }], "the deny turned the desktop off");
  const said = (await runTimeline(one.server, RUN, ctx)).map((entry) => entry.summary ?? "");
  assert.deepEqual(said.filter((summary) => summary.includes(HOLD)), [], `the park says nothing of keeping it: ${JSON.stringify(said)}`);
  await deleted(one.vendor, ["d1"], "let go at the park, as at the run's end");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "no keep on the server");
});

test("a stop of a run parked at its cap keeps its desktop: the follow-up that raises the cap goes on on the same one, and the run's end lets it go", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { capped: true });
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  await one.server.command(RUN, { kind: "stop" });
  await until(async () => (await one.server.runs.get(RUN)).state === "stopped" && (await one.server.runs.get(RUN)).runner === null, "stopped");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(deletes(one.vendor), [], "kept through the stop");
  assert.equal(one.vendor.computers.size, 1);
  one.clock.offset = 60_000;
  await one.server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on." } });
  await one.server.command(RUN, { kind: "raise", body: { capUsd: 100 } });
  const said = await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "no second desktop");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `the resume said it is the same one: ${JSON.stringify(said)}`);
  assert.ok(JSON.stringify(one.requests.at(-1)).includes("Go on."), "the follow-up reaches the model");
  assert.deepEqual(notes(one.requests).filter(Boolean), [], "no server note of a new computer");
  await deleted(one.vendor, ["d1"], "let go at the run's end");
});

test("a stop of a run with live usage parked at its cap ends its desktop at once, so no open computer holds up its delete", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { capped: true, live: true });
  assert.deepEqual(deletes(one.vendor), [], "kept at the park");
  await one.server.command(RUN, { kind: "stop" });
  await until(async () => (await one.server.runs.get(RUN)).state === "stopped" && (await one.server.runs.get(RUN)).runner === null, "stopped");
  await deleted(one.vendor, ["d1"], "let go at the stop");
  // The interval's end is written after the vendor's delete returns.
  await until(async () => (await one.server.computerIntervals.forRun(RUN)).every((row) => row.endedAt !== null), "the interval ended");
  assert.equal((await one.server.computerIntervals.forRun(RUN)).length, 1);
});

test("a run stopped at its cap holds a message with a lower cap, and the next after a Stop, on the same desktop, each keeping it 10 minutes from its own park and booking none of the kept time", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t, { capped: true, priced: true });
  const deps = { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY };
  const rest = async (state) => {
    await until(async () => {
      const now = await one.server.runs.get(RUN);
      return now.state === state && now.runner === null;
    }, state);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  };
  const read = async () => ({
    kept: (await one.server.settings.get(keptKeyOf(RUN))).until,
    computers: (await one.server.computerIntervals.forRun(RUN)).map((row) => [row.providerId, row.kept, row.endedAt, row.bookedMs]),
    view: await viewOverStore(one.server, RUN, deps),
  });
  // The one door a lower cap has: a message to a stopped run. The claim that takes it up finds no room and parks again.
  const send = async (text, cap) => {
    const setCap = await messageCapOf(one.server, await one.server.runs.get(RUN), await viewOverStore(one.server, RUN, deps), cap);
    await message(one.server, await momentOverStore(one.server, RUN, deps), text, { setCap });
    await rest("parked");
  };
  const stop = async () => {
    await one.server.command(RUN, { kind: "stop" });
    await rest("stopped");
  };
  await stop();
  const first = await read();
  const asked = one.requests.length;
  const cap = (first.view.cost.usd + first.view.cost.cap_usd) / 2;
  assert.ok(cap < first.view.cost.cap_usd, JSON.stringify(first.view.cost));
  // Five minutes of kept time pass before each message: $0.03 each, were it booked.
  one.clock.offset = 300_000;
  await send("Go on.", cap);
  const second = await read();
  // Parked on the first, the run takes no second message: nothing restarts.
  await assert.rejects(async () => message(one.server, await momentOverStore(one.server, RUN, deps), "Are you there?"), { code: "budget_reached" });
  assert.equal((await read()).kept, second.kept, "a refused message keeps nothing longer");
  await stop();
  const stopped = await read();
  assert.equal(stopped.kept, second.kept, "the Stop alone keeps nothing longer");
  one.clock.offset = 600_000;
  await send("And then this.", cap - 0.01);
  const third = await read();
  assert.equal(third.view.cost.cap_usd, cap - 0.01);
  assert.deepEqual((await one.server.commands(RUN, 0)).filter((command) => command.kind === "steer").map((command) => [command.body.text, command.takenAt === null, command.refused === null]), [["Go on.", false, false], ["And then this.", true, true]], "the Stop withdrew the first, the second is untaken");
  assert.equal(one.requests.length, asked, "no model request");
  assert.deepEqual(creates(one.vendor), ["d1"], "no second desktop");
  assert.deepEqual(deletes(one.vendor), [], "kept while the messages wait");
  // Each held message's park writes the keep anew: 10 minutes from that park, never what was left of the one before.
  assert.ok(second.kept - first.kept >= 300_000 && third.kept - second.kept >= 300_000, `until moves with each held message: ${[first.kept, second.kept, third.kept]}`);
  assert.equal(third.computers.length, 1);
  assert.deepEqual(third.computers[0].slice(0, 3), ["d1", true, null], "its interval stays open, marked kept");
  assert.ok(third.view.cost.usd - first.view.cost.usd < 0.01, `only the claims' own seconds are booked: ${first.view.cost.usd} to ${third.view.cost.usd}`);
  await one.server.command(RUN, { kind: "raise", body: { capUsd: 100, after_message_id: third.view.after_message_id } });
  const said = await ends(one);
  assert.deepEqual(creates(one.vendor), ["d1"], "no second desktop");
  assert.ok(said.some((summary) => summary.endsWith(SAME)), `the resume said it is the same one: ${JSON.stringify(said)}`);
  const last = JSON.stringify(one.requests.at(-1));
  assert.deepEqual([last.split("Go on.").length - 1, last.split("And then this.").length - 1], [0, 1], "the message still waiting reaches the model once, the withdrawn one never");
  assert.doesNotMatch(JSON.stringify(one.requests), /The cap was raised to/, "no raise line beside the message");
  assert.deepEqual(notes(one.requests).filter(Boolean), [], "no server note of a new computer");
  await deleted(one.vendor, ["d1"], "let go at the run's end");
});
