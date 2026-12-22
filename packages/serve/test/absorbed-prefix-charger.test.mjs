// A place the server and the run's cap read under different chargers never turns an absorbed figure into credit, the
// bill keeps every charge, and a provider absorbed only after the sample is never left out of the room (run-usage.ts
// JournalPrefixes, store/turn-limits.ts). The real store, the server's sample and claim budget, and the kernel's runCap
// with the loop's options (absorbs, rateOf 1, servedBy the deployment table).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { journalSessions } from "../dist/runner/sessions.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { launchBody } from "../dist/run-launch.js";
import { runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore, usageJournalSample } from "../dist/run-usage.js";
import { servedProviderOfHost } from "../dist/model-charger.js";
import { claimAbsorbed } from "../dist/absorbed.js";
import { decisionKeysFor, jevRoute } from "../dist/decisions.js";
import { storeOn } from "./store-helpers.mjs";
import { commitWrites } from "@earendil-works/pi-durable/testing";
const { decisionKey } = await import("../dist/workflow/decisions.js");
import { cpu, evidence } from "./turn-evidence.mjs";
import { withEnv } from "./support.mjs";

const CAP = 5;
const LEASE = 180_000;
const MODEL = "openai/gpt-5";
const ANT = "anthropic/claude-sonnet-4-5";

async function started(t, { pane, tools }) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", ...(tools ? { tools } : {}) } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": 1 },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", ...(pane ? { pane: "codex" } : {}),
      hostScope: { source: "example", kind: "session", id: "reader", version: "1" } }),
  });
  const claim = await store.claim("run", "runner-a", { leaseMs: LEASE });
  const cut = await evidence(store, "run", 5);
  await store.usageSnapshots.recordTimeSample({ runId: "run", turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
    revision: 6, complete: true, observedThrough: cut.observedThrough, lines: [cpu("one", 0)] });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => {}));
  return { store, claim, harness };
}

async function shaped(harness, store, pane) {
  const journal = journalSessions(harness, ctx, store);
  if (!pane) {
    const writer = await journal.open("root");
    return { book: (records) => writer.append(records), sessions: journal, journal };
  }
  const root = await harness.root(ctx);
  let paidOpen = false;
  const rootRecords = async () => (await journalRecords(store.readJournal("run"), ctx)).entries
    .filter((e) => String(e.conversationId) === String(ROOT_CONVERSATION_ID) && (e.kind === "runner.request" || e.kind === "runner.turn" || e.kind === "runner.charge"))
    .map((e) => ({ kind: e.kind, data: e.data ?? null }));
  const sessions = {
    keys: async () => (paidOpen || (await journal.keys()).includes(TOOL_SESSION) ? ["pane", TOOL_SESSION] : ["pane"]),
    read: async (key) => (key === TOOL_SESSION ? journal.read(TOOL_SESSION) : rootRecords()),
    open: async (key) => { paidOpen = true; return journal.open(key); },
  };
  return { book: (records) => harness.commit(async (tx) => { for (const e of records) await tx.appendEntry(root.id, e); }, ctx), sessions, journal };
}

async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(s), "stored");
  return s;
}

const request = (turn, model, heldUsd, chargedBy, more = {}) => ({ kind: "runner.request", data: { turn, model, heldUsd, ...(chargedBy ? { charged_by: chargedBy } : {}), ...more } });
const answer = (turn, usd, more = {}) => ({ kind: "runner.turn", data: { turn, usd, ...more } });

let asked = 0;
/** Kernel: absorbs `absorbed` (a Set), servedBy the deployment table unless `served` is false. */
async function loopAt(store, claim, sessions, usd, absorbed = new Set(["openai"]), served = true) {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim), absorbs: (p) => absorbed.has(p), rateOf: () => 1, ...(served ? { servedBy: servedProviderOfHost } : {}) });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const result = await paid.admit({ id, name: "Test search", chargedBy: "parallel", holdUsd: usd, basis: "a test's price" }).catch((error) => error);
  if (result instanceof Error) return result.code === "spend_cap_reached" ? "refused" : result.name;
  await paid.settle(id, 0, { givenBack: true });
  return "admitted";
}
/** A paid step booked on the paid-tools session at `usd`, charged to `by`. */
async function paidStep(store, claim, sessions, by, usd, absorbed) {
  const cap = runCap({ capUsd: () => 100, modelOf: () => undefined, sessions, absorbs: (p) => absorbed.has(p), rateOf: () => 1, servedBy: servedProviderOfHost });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `step${++asked}`;
  await paid.admit({ id, name: `mcp:${by}/search`, chargedBy: by, holdUsd: usd, basis: "owner's price" });
  await paid.settle(id, usd);
}
const lines = (s) => JSON.stringify(s.lines.filter((l) => l.meter === "tokens" || l.meter === "tools").map((l) => [l.meter, l.charged_by, l.providerMicros]));
const sizes = async (store, claim, sessions, list, absorbed, served) => {
  const got = {};
  for (const usd of list) got[usd] = await loopAt(store, claim, sessions, usd, absorbed, served);
  return got;
};
const OPENAI = new Set(["openai"]);

for (const pane of [false, true]) {
  // The server labels openai (absorbed) and the cap books to openrouter. True non-absorbed $4.
  test(`a charge the server absorbs by its label and the cap books to another provider still counts, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [1, 1.01, 1.5, 4.5]);
    assert.equal(got[1], "admitted");
    assert.notEqual(got[1.01], "admitted"); assert.notEqual(got[4.5], "admitted");
  });

  // Beside an ordinary place: label openai/by openrouter $4 + label anthropic/by anthropic $0.50. True $4.50.
  test(`the same beside an ordinary place, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4), request(2, ANT, 0.5, "anthropic"), answer(2, 0.5)]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [0.5, 0.51, 1]);
    assert.equal(got[0.5], "admitted"); assert.notEqual(got[0.51], "admitted");
  });

  // Admitted against openai (absorbed), served by anthropic, on a kernel with no servedBy: the server's whole $4, by its
  // label and by the cap, so a $5 cap keeps $5.
  test(`an absorbed admission answered elsewhere leaves the cap whole with no servedBy, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4, { servedHost: "api.anthropic.com" })]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [5, 5.01], OPENAI, false);
    assert.equal(got[5], "admitted"); assert.notEqual(got[5.01], "admitted");
  });

  // R8: request anthropic, served by api.openai.com (absorbed both sides) $4; turn 2 openai in flight at the sample,
  // answered after it $4 served by anthropic. True $4.
  test(`a place served by an absorbed deployment, then a late re-served answer, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, ANT, 0.5, "anthropic"), answer(1, 4, { servedHost: "api.openai.com" }), request(2, MODEL, 0.5, "openai")]);
    const s = await sample(store);
    await book([answer(2, 4, { servedHost: "api.anthropic.com" })]);
    const got = await sizes(store, claim, sessions, [1, 1.01]);
    assert.notEqual(got[1.01], "admitted");
  });

  // Reviewer case R1: turn 1 openai $4 (absorbed both), turn 2 openai in flight, answered after the sample $4 served by
  // anthropic. True $4.
  test(`an in-flight absorbed request answered later by another deployment, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 4, "openai"), answer(1, 4), request(2, MODEL, 0.5, "openai")]);
    const s = await sample(store);
    await book([answer(2, 4, { servedHost: "api.anthropic.com" })]);
    const got = await sizes(store, claim, sessions, [1, 1.01, 4.5]);
    assert.notEqual(got[1.01], "admitted"); assert.notEqual(got[4.5], "admitted");
  });

  // Turn 1 openai $4, turn 2 admitted against openai and served by anthropic, $4: both the server's, so a $5 cap keeps $5.
  test(`a re-served answer stays the absorbed provider's it was admitted against, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4), request(2, MODEL, 0.5, "openai"), answer(2, 4, { servedHost: "api.anthropic.com" })]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [5, 5.01]);
    assert.equal(got[5], "admitted"); assert.notEqual(got[5.01], "admitted", "never past the cap");
  });

  // An owner's MCP server named like an absorbed provider (typesafe), granted on the revision: its $3 step is the run's.
  // Kernel own (claimAbsorbed leaves typesafe out): true $3, $2 fits, $2.01 not.
  test(`an owner's MCP server named like an absorbed provider stays capped, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "typesafe,jev" });
    const { store, claim, harness } = await started(t, { pane, tools: ["mcp:typesafe/search"] });
    const { sessions } = await shaped(harness, store, pane);
    const kernel = new Set(["jev"]);
    await paidStep(store, claim, sessions, "typesafe", 3, kernel);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [2, 2.01], kernel);
    assert.equal(got[2], "admitted"); assert.notEqual(got[2.01], "admitted");
  });

  // The same step where the server absorbs typesafe (not granted, not saved) but the kernel counts it (its claim lists
  // the server): mismatch with the kernel's set smaller. Must still count $3.
  test(`the server absorbs a provider the cap counts, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "typesafe,jev" });
    const { store, claim, harness } = await started(t, { pane });
    const { sessions } = await shaped(harness, store, pane);
    const kernel = new Set(["jev"]);
    await paidStep(store, claim, sessions, "typesafe", 3, kernel);
    await sessions.open("root").catch(() => undefined);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [2, 2.01], kernel);
    assert.notEqual(got[2.01], "admitted");
  });

  // Server counts typesafe (granted) but the kernel absorbs it: fail-closed (the server's $3 stays in the room).
  test(`the server counts a provider the cap absorbs, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "typesafe,jev" });
    const { store, claim, harness } = await started(t, { pane, tools: ["mcp:typesafe/search"] });
    const { sessions } = await shaped(harness, store, pane);
    const kernel = new Set(["jev", "typesafe"]);
    await paidStep(store, claim, sessions, "typesafe", 3, kernel);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [2, 2.01], kernel);
    assert.notEqual(got[2.01], "admitted");
  });

  // Mid-run absorbed-set change: the sample is taken with nothing absorbed; the server and the kernel then absorb
  // openai (a deploy adds it). The server labels openai and the cap books openrouter. True $4: $1.01 must not fit.
  test(`a provider absorbed only after the sample is not left out of the room, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    const s = await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    const got = await sizes(store, claim, sessions, [1, 1.01, 4.5]);
    assert.notEqual(got[1.01], "admitted", "overspend: stale rated credits a figure the room now leaves out");
  });

  // The server flips (openai absorbed) while the runner's kernel still has the old set (counts openai). Plain openai place.
  test(`the server absorbs a provider after the sample, the cap not yet, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4)]);
    const s = await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    const got = await sizes(store, claim, sessions, [1, 1.01, 4.5], new Set());
    assert.notEqual(got[1.01], "admitted", "overspend: stale rated credits a figure the room now leaves out");
  });

  // The opposite flip (openai stops being absorbed): safe direction. True (kernel's new view) $4.
  test(`a provider no longer absorbed after the sample, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4)]);
    const s = await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "";
    const got = await sizes(store, claim, sessions, [1, 1.01], new Set());
    assert.notEqual(got[1.01], "admitted");
  });

  // Bridged reservation: turn 1 anthropic $1 (counted both); turn 2 charged openai (absorbed), lost at the sample with
  // a kept $0.50 charge (the admission projection bridges it), answered after the sample $4 served by anthropic. True $5
  // by the kernel's view: nothing more fits.
  test(`a bridged absorbed reservation, then a re-served answer, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, ANT, 1, "anthropic", { ledgerId: "first" }), answer(1, 1), request(2, MODEL, 0.5, "openai", { ledgerId: "lost" })]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: { first: { turnId: "one", micros: 1_000_000 }, lost: { turnId: "one", micros: 500_000 } } });
    const s = await sample(store);
    await book([answer(2, 3, { servedHost: "api.anthropic.com" })]);
    const b = await store.runs.turnBudget(claim);
    const got = await sizes(store, claim, sessions, [3.5, 4, 4.01]);
    // Only turn 1's $1 is the run's: turn 2 was admitted against openai, so its $3 is the server's.
    assert.equal(got[3.5], "admitted"); assert.notEqual(got[4.01], "admitted", "money: past the cap");
  });

  // Bridged reservation charged anthropic (counted), lost at the sample, its kept $0.50 bridging; answered after it $3
  // served by api.openai.com (absorbed by the kernel). Turn 1 MA-shaped $3 (label openai, kernel openrouter). True $3.
  test(`a bridged counted reservation the cap later absorbs, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 1, "openrouter", { ledgerId: "first" }), answer(1, 3), request(2, ANT, 0.5, "anthropic", { ledgerId: "lost" })]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: { first: { turnId: "one", micros: 3_000_000 }, lost: { turnId: "one", micros: 500_000 } } });
    const s = await sample(store);
    await book([answer(2, 3, { servedHost: "api.openai.com" })]);
    const got = await sizes(store, claim, sessions, [1.5, 2, 2.01]);
    assert.notEqual(got[2.01], "admitted");
  });
}

// The bill keeps the $4 line the cap booked to openrouter: the prefix's amount changes no charge.
test("the bill keeps every charge", async (t) => {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
  const { store, harness } = await started(t, { pane: false });
  const { book } = await shaped(harness, store, false);
  await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4), request(2, ANT, 0.5, "anthropic"), answer(2, 0.5, { servedHost: "api.anthropic.com" })]);
  const s = await sample(store);
  const tokens = s.lines.filter((l) => l.meter === "tokens").map((l) => [l.charged_by, l.providerMicros, l.billable, l.absorbed ?? null]);
  assert.equal(tokens.reduce((sum, [, micros]) => sum + micros, 0), 4_500_000, "every charge stays on the usage lines");
  assert.ok(tokens.every(([, , billable]) => billable === true));
});

for (const pane of [false, true]) {
  // Admitted against anthropic (absorbed), answered by openai's deployment, $4: the server's, whole. Beside $1 of openai's
  // own, $1 is spent on a $5 cap: $4 fits, $4.01 does not.
  test(`a request admitted against an absorbed provider stays the server's when another deployment answers, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "anthropic" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, ANT, 0.5, "anthropic"), answer(1, 4, { servedHost: "api.openai.com" }), request(2, MODEL, 0.5, "openai"), answer(2, 1)]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [4, 4.01], new Set(["anthropic"]));
    assert.deepEqual([got[4], got[4.01] !== "admitted"], ["admitted", true], JSON.stringify(got) + lines(s));
  });

  // On the gateway route a decision, and a web ranking, go out on the run's own model key, whose meter the customer is
  // billed by, whoever the server absorbs: $4 of a $5 cap leaves $1.
  // A gateway saved in Settings is on the claim's environment alone, so the process reads no route: the same. Beside the
  // server's OpenRouter key, a run with web tools alone is handed no key of the server's and ranks on its own: the same.
  for (const kind of ["decision", "ranking"]) for (const route of ["the environment's gateway", "a saved gateway", "a gateway beside the server's OpenRouter key"]) test(`a ${kind} the run's own model key pays stays inside its cap, on ${route}, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe", ...(route !== "a saved gateway" && { AGENT_MODEL_BASE_URL: "https://gateway.example.com" }), ...(route.includes("OpenRouter") && { OPENROUTER_API_KEY: "k" }) },
      ["AGENTRUN_ABSORBED_PROVIDERS", "AGENT_MODEL_BASE_URL", "TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_JEV_ROUTE"]);
    assert.equal(jevRoute(process.env), route === "a saved gateway" ? undefined : route.includes("OpenRouter") ? "openrouter" : "gateway");
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    const absorbed = claimAbsorbed(process.env, undefined);
    if (kind === "ranking") await paidStep(store, claim, sessions, "typesafe", 4, absorbed);
    else {
      await book([request(1, "decision:d1", 0.5, "typesafe"), answer(1, 4)]);
      const journal = store.journal(claim);
      const doc = async (name, value, key) => ({ type: "document.create", record: { id: await journal.mintId(), kind: name, scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key && { key }) }, content: { kind: "base", version: 1, value } });
      await commitWrites(journal, [await doc("agentrun.decisions.count", { count: 1 }), await doc("agentrun.decisions", { decision_id: "d1", provider: "jev", model: "jev-1.14.0" }, decisionKey(0))], ctx);
    }
    const before = await sizes(store, claim, sessions, [1, 1.01], absorbed);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [1, 1.01, 5], absorbed);
    assert.deepEqual([before[1.01] !== "admitted", got[1], got[1.01] !== "admitted"], [true, "admitted", true], JSON.stringify({ before, got }) + JSON.stringify(s.lines.filter((l) => l.meter !== "compute_time").map((l) => [l.meter, l.provider, l.charged_by, l.billable, l.providerMicros])));
  });
}

test("Jev is absorbed only where the server is known to pay for it", () => {
  const listed = { AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe,fal" }, base = "https://gateway.example.com";
  const of = (env) => [...claimAbsorbed({ ...listed, ...env }, undefined)].sort();
  const all = ["fal", "jev", "typesafe"];
  assert.deepEqual(of({ AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: base }), all);
  assert.deepEqual(of({ TYPESAFE_API_KEY: "k" }), ["fal"], "secrets.ts takes the key off the process's environment");
  assert.deepEqual(of({ AGENTRUN_JEV_ROUTE: "operator_gateway" }), ["fal"], "no gateway of the server's: one saved in Settings may be in force");
  assert.deepEqual(of({}), ["fal"]);
  assert.deepEqual(of({ AGENT_MODEL_BASE_URL: base }), ["fal"]);
  assert.deepEqual(of({ AGENTRUN_JEV_ROUTE: "run_gateway", AGENT_MODEL_BASE_URL: base }), ["fal"]);
  // A run with web tools alone is handed no OpenRouter key: its rankings go to the gateway on its own.
  const server = { OPENROUTER_API_KEY: "k", AGENT_MODEL_BASE_URL: base };
  const handed = decisionKeysFor(server, { providers: [], parallelWeb: false, jevWeb: true });
  assert.equal(jevRoute({ AGENT_MODEL_BASE_URL: base, ...handed }), "gateway");
  assert.deepEqual(of(server), ["fal"]);
});
