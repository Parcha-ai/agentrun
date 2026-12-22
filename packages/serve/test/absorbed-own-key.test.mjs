// Absorbing (AGENTRUN_ABSORBED_PROVIDERS) goes by a provider's name, and a run that holds its own model key pays for its
// model requests, and for fal through the gateway, on that key. So once a claim has held one, its cap absorbs only the
// providers that never bill that key (prices.ts absorbedOffKey): every other listed name counts, once, before and after
// live usage samples it. A run with no key of its own is unchanged.
//
// The first rows drive a real store, a real journal, the server's own sample and each kind of run's cap; the last ones the
// headless loop itself (adapter-loop.ts), which reads the claim's key holder at each admission.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { claimAbsorbed } from "../dist/absorbed.js";
import { servedProviderOfHost } from "../dist/model-charger.js";
import { absorbedOffKey, capAbsorbs } from "../dist/prices.js";
import { launchBody } from "../dist/run-launch.js";
import { usageJournalSample } from "../dist/run-usage.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { paneCap } from "../dist/runner/pane-loop.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { capRun, quiet, SONNET, specCap } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { storeOn } from "./store-helpers.mjs";
import { withEnv } from "./support.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";

after(closeOpenSessions);
const CAP = 5;
const GATEWAY = { AGENT_MODEL_BASE_URL: "https://gateway.example.com" };
const listing = (t, absorbed) => withEnv(t, { ...GATEWAY, AGENTRUN_ABSORBED_PROVIDERS: absorbed });

/** A claimed run on a $5 cap, its journal's sessions as its kind of loop reads them, and `cap(everHeld)`: its cap on a
 *  claim whose key holder answers `everHeld`. */
async function started(t, pane, { rate = 1, allowances } = {}) {
  const { store } = await storeOn(t, { clock: { now: Date.parse("2026-01-01T00:00:00Z") } });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": rate },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", ...(pane ? { pane: "codex" } : {}),
      hostScope: { source: "example", kind: "session", id: "reader", version: "1" } }),
  });
  const claim = await store.claim("run", "runner-a", { leaseMs: 180_000 });
  const cut = await evidence(store, "run", 5);
  await store.usageSnapshots.recordTimeSample({ runId: "run", turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
    revision: 6, complete: true, observedThrough: cut.observedThrough, lines: [cpu("one", 0)] });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => {}));
  const journal = journalSessions(harness, ctx, store);
  let sessions = journal, book;
  if (pane) {
    const root = await harness.root(ctx);
    let paidOpen = false;
    const rootRecords = async () => (await journalRecords(store.readJournal("run"), ctx)).entries
      .filter((e) => String(e.conversationId) === String(ROOT_CONVERSATION_ID) && ["runner.request", "runner.turn", "runner.charge"].includes(e.kind))
      .map((e) => ({ kind: e.kind, data: e.data ?? null }));
    sessions = {
      keys: async () => (paidOpen || (await journal.keys()).includes(TOOL_SESSION) ? ["pane", TOOL_SESSION] : ["pane"]),
      read: async (key) => (key === TOOL_SESSION ? journal.read(TOOL_SESSION) : rootRecords()),
      open: async (key) => { paidOpen = true; return journal.open(key); },
    };
    book = (records) => harness.commit(async (tx) => { for (const e of records) await tx.appendEntry(root.id, e); }, ctx);
  } else {
    const writer = await journal.open("root");
    book = (records) => writer.append(records);
  }
  const cap = (everHeld) => {
    const options = { capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim), rateOf: () => rate, servedBy: servedProviderOfHost, ...(allowances && { allowances: () => allowances }) };
    return pane ? paneCap(options, new Set(), { everHeld }) : runCap({ ...options, absorbs: capAbsorbs(claimAbsorbed(process.env, undefined), process.env, everHeld) });
  };
  return { store, sessions, book, cap };
}

async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  assert.equal(await store.usageSnapshots.recordSource(await usageJournalSample(store, "run", Date.parse(previous.observedThrough))), "stored");
}

let asked = 0;
async function step(run, cap, by, usd, more = {}) {
  const paid = await cap.tools(await run.sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const refused = await paid.admit({ id, name: "Test step", chargedBy: by, holdUsd: usd, basis: "a test's price", ...more }).then(() => undefined, (error) => error);
  if (refused) {
    assert.equal(refused.code, "spend_cap_reached", String(refused));
    return undefined;
  }
  return { settle: (cost, how) => paid.settle(id, cost, how) };
}
/** The cap's room is exactly `usd`, asked of a provider this server does not absorb. */
async function roomIs(run, cap, usd, what) {
  assert.equal(await step(run, cap, "unlisted", usd + 0.01), undefined, `${what}: $${usd + 0.01} is refused`);
  const fits = await step(run, cap, "unlisted", usd);
  assert.ok(fits, `${what}: $${usd} fits`);
  await fits.settle(0, { givenBack: true });
}
/** Books `usd` on `by`: a fal job on the run's model key (or a paid step), or a model answer. */
async function spend(run, cap, by, usd, turn = 1) {
  if (by === "fal" || by === "parallel") {
    const job = await step(run, cap, by, usd, { tool: by, ...(by === "fal" ? { onModelKey: true } : {}) });
    assert.ok(job, `the $${usd} ${by} step fits`);
    return job.settle(usd);
  }
  return run.book([{ kind: "runner.request", data: { turn, model: `${by}/a-model`, heldUsd: usd, charged_by: by } }, { kind: "runner.turn", data: { turn, usd } }]);
}

for (const pane of [false, true]) {
  const where = pane ? "pane" : "headless";
  // A gateway id can carry any vendor's name, so the last one is on none of this server's lists.
  for (const by of ["fal", "openai", "some-vendor"]) {
    test(`${where}, own key: $4 on ${by}, which the server lists, leaves $1 of a $5 cap, before and after a sample`, async (t) => {
      listing(t, by);
      const run = await started(t, pane);
      const cap = run.cap(() => true);
      await spend(run, cap, by, 4);
      await roomIs(run, cap, 1, "before a sample");
      await sample(run.store);
      await roomIs(run, run.cap(() => true), 1, "after a sample");
      assert.equal(await step(run, cap, by, 4), undefined, `another $4 on ${by} is refused`);
    });
    test(`${where}, no own key: the same $4 on ${by} stays absorbed, before and after a sample`, async (t) => {
      listing(t, by);
      const run = await started(t, pane);
      const cap = run.cap(() => false);
      await spend(run, cap, by, 4);
      await roomIs(run, cap, 5, "before a sample");
      await sample(run.store);
      await roomIs(run, run.cap(() => false), 5, "after a sample");
    });
  }

  test(`${where}, own key: a web engine on the server's key stays absorbed`, async (t) => {
    listing(t, "parallel");
    const run = await started(t, pane);
    const cap = run.cap(() => true);
    await spend(run, cap, "parallel", 4);
    await roomIs(run, cap, 5, "before a sample");
    await sample(run.store);
    await roomIs(run, run.cap(() => true), 5, "after a sample");
  });

  test(`${where}: the run's first key counts from the next admission of the same cap`, async (t) => {
    listing(t, "openai");
    const run = await started(t, pane);
    let held = false;
    const cap = run.cap(() => held);
    await spend(run, cap, "openai", 4);
    await roomIs(run, cap, 5, "on the server's key");
    held = true;
    await roomIs(run, cap, 1, "once it holds its own");
  });

  test(`${where}, own key: counted once on a run with turn rates, before and after a sample`, async (t) => {
    listing(t, "openai");
    const run = await started(t, pane, { rate: 2 });
    await spend(run, run.cap(() => true), "openai", 2);
    await roomIs(run, run.cap(() => true), 0.5, "$2 at twice its price, before a sample");
    await sample(run.store);
    await roomIs(run, run.cap(() => true), 0.5, "after a sample");
  });

  test(`${where}, own key: counted once on a run with allowances, before and after a sample`, async (t) => {
    listing(t, "openai");
    const run = await started(t, pane, { allowances: [{ provider: "openai", usd: 1 }] });
    await spend(run, run.cap(() => true), "openai", 4);
    await roomIs(run, run.cap(() => true), 1, "before a sample");
    await sample(run.store);
    await roomIs(run, run.cap(() => true), 1, "after a sample");
  });

  test(`${where}, own key: spend after the sample counts too, and a request still open holds its room once`, async (t) => {
    listing(t, "openai");
    const run = await started(t, pane);
    await spend(run, run.cap(() => true), "openai", 2);
    await sample(run.store);
    await spend(run, run.cap(() => true), "openai", 2, 2);
    await roomIs(run, run.cap(() => true), 1, "$2 sampled, $2 not yet");
    await run.book([{ kind: "runner.request", data: { turn: 3, model: "openai/a-model", heldUsd: 0.5, charged_by: "openai" } }]);
    await roomIs(run, run.cap(() => true), 0.5, "with $0.50 held");
  });

  test(`${where}: on the list jev,typesafe the run's key changes nothing`, async (t) => {
    listing(t, "jev,typesafe");
    for (const by of ["fal", "openai"]) for (const own of [true, false]) await t.test(`${by}, own key ${own}`, async (t) => {
      const run = await started(t, pane);
      await spend(run, run.cap(() => own), by, 4);
      await roomIs(run, run.cap(() => own), 1, "before a sample");
      await sample(run.store);
      await roomIs(run, run.cap(() => own), 1, "after a sample");
    });
  });
}

test("on a run's own key only what never bills it stays absorbed: a model's provider is out even where another list names it", () => {
  const listed = new Set(["jev", "typesafe", "parallel", "exa", "firecrawl", "monid", "fal", "openai", "anthropic", "azure", "openrouter", "google", "some-vendor"]);
  assert.deepEqual([...absorbedOffKey(listed, {})], ["jev", "typesafe", "parallel", "exa", "firecrawl", "monid"]);
});

/** Runs `script` through the headless loop on a $0.01 cap no request fits, the model's provider listed. */
async function loopRun(t, script, modelKey, onSent = () => {}) {
  listing(t, "anthropic");
  const specOf = (sent) => {
    const origin = scriptedOrigin(script, sent);
    const base = piAdapterSpec({ script, tools: { look: { name: "look", replaySafe: true, run: async () => "seen" } }, hooks: quiet }, { fetch: async (...args) => { const answer = await origin(...args); onSent(); return answer; } });
    return async (claim, run) => ({ ...(await base(claim, run)), ...(modelKey && { modelKey }) });
  };
  return capRun(t, { script, specOf, cap: specCap(0.01), runCap: { capUsd: () => 0.01, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }) } });
}
const holder = (everHeld) => ({ fresh: async () => {}, everHeld });

test("the headless loop: a request on the run's own key is held to its cap though the server lists its provider", async (t) => {
  const { row, sent } = await loopRun(t, [{ say: "never sent" }], holder(() => true));
  assert.equal(sent.length, 0);
  assert.equal(row.state, "parked", JSON.stringify(row));
});
for (const [who, key] of [["whose key holder never held one", holder(() => false)], ["on a server with no gateway", undefined]]) {
  test(`the headless loop: a run ${who} keeps its listed provider absorbed`, async (t) => {
    const { row, sent } = await loopRun(t, [{ say: "sent" }], key);
    assert.equal(sent.length, 1);
    assert.equal(row.state, "ended", JSON.stringify(row));
  });
}
test("the headless loop: a first key that comes mid-claim counts from the next request", async (t) => {
  let held = false;
  const { row, sent } = await loopRun(t, [{ call: "look", args: {} }, { say: "never sent" }], holder(() => held), () => (held = true));
  assert.equal(sent.length, 1, "the first request went on the server's key");
  assert.equal(row.state, "parked", JSON.stringify(row));
});
