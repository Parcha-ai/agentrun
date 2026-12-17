// A run in a process of its own (run-child-host.ts childLoops) that is granted a monid endpoint is handed no monid key:
// not on its pipe of keys, not in its environment, not among the secrets its process holds. Its runner holds the key and
// makes each call of the run's monid tools for it, over the run's channel (held.ts monidCall), booked on the run's one
// ledger as before. The fake monid files each call with the process that sent it and whether it came on the key, so the
// test reads that every call came from the runner, on the key, and none from the run's process.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { KEY } from "./fixtures/faux-monid.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const SECRETS = pathToFileURL(new URL("../dist/secrets.js", import.meta.url).pathname).href;
const ENRICH = "monid:faux/person/enrich";

/** A faux model, run in the run's own process: it calls the monid tool once, then answers what its process holds of the
 *  monid key (its environment, its secrets) and what the tool said, with its pid. */
const MODEL = `const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default async function reply(context, faux) {
  const last = context.messages.at(-1);
  if (last?.role !== "toolResult") return faux.message(faux.toolCall("monid__faux__person__enrich", { body: { name: "Ada" } }), { stopReason: "toolUse" });
  const { handedSecret } = await import(${JSON.stringify(SECRETS)});
  return faux.message(JSON.stringify({ pid: process.pid, inEnv: Object.hasOwn(process.env, "MONID_API_KEY"), held: handedSecret("MONID_API_KEY") !== undefined, said: textOf(last), isError: last.isError === true }));
}
`;

test("a run's process granted a monid endpoint holds no monid key, and its monid calls are made by its runner on the runner's key", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "child-monid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const model = join(dir, "faux-monid-model.mjs");
  writeFileSync(model, MODEL);
  const log = join(dir, "monid-calls.ndjson");
  writeFileSync(log, "");
  withEnv(t, { MONID_API_KEY: KEY, AGENTRUN_TEST_FAUX_MONID_CALLS: log });
  const lines = [];
  const server = await serve(t, { faux: model, fauxMonid: FAUX_MONID, childRuns: { log: (line) => void lines.push(line) } });
  const { api } = server;
  assert.equal((await api("PUT", "/settings/tools", { "monid:faux/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("monid-child", { tools: [ENRICH] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const saveCalls = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  const started = await whenFree(() => api("POST", "/agents/monid-child/runs", { input: { content: "Enrich Ada." }, max_cost_usd: 1 }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  const answer = (await api("GET", `/runs/${runId}`)).body.result?.final_answer;
  let said;
  try {
    said = JSON.parse(answer);
  } catch {
    assert.fail(`no answer from the run's process: ${answer}; ${JSON.stringify(rows.filter((row) => row.kind === "phase" || row.kind === "error").map((row) => row.summary ?? row.text))}; ${lines.join("\n")}`);
  }
  assert.notEqual(said.pid, process.pid, "the model ran in the run's own process");
  assert.equal(said.inEnv, false, "no monid key in the run's process's environment");
  assert.equal(said.held, false, "no monid key among the secrets the run's process was handed (its fd 3 pipe)");
  // The call still answers as monid answered it.
  assert.equal(said.isError, false, said.said);
  assert.match(said.said, /"status":"COMPLETED"/, said.said);
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).slice(saveCalls);
  assert.ok(calls.some((call) => call.path === "/v1/run"), `the run's call reached monid: ${JSON.stringify(calls)}`);
  for (const call of calls) {
    assert.equal(call.authorized, true, `sent on the server's monid key: ${JSON.stringify(call)}`);
    assert.equal(call.pid, process.pid, `sent by the runner, never the run's process: ${JSON.stringify(call)}`);
  }
  // Booked on the run's one ledger, as before.
  const charge = rows.find((row) => row.kind === "phase" && row.tool_name === ENRICH);
  assert.equal(charge?.usage?.usd, 0.003, JSON.stringify(rows.filter((row) => row.kind === "phase")));
});

test("the runner's monid seam sends only an endpoint of the pin it reads itself, and no key crosses the run's channel", { timeout: 60_000 }, async (t) => {
  const { duplexPair } = await import("node:stream");
  const { storeOn } = await import("./store-helpers.mjs");
  const { calls } = await import("./fixtures/faux-monid.mjs");
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_MONID_ENV } = await import("../dist/monid.js");
  const { store } = await storeOn(t);
  const pin = { [ENRICH]: { description: "faux /person/enrich.", input: { type: "object" }, usd: 0.003 } };
  await store.agents.create({ id: "agent-m", name: "agent-m" }, { id: "rev-m", kind: "agentic", body: { instructions: "Enrich.", tools: [ENRICH] }, monidPin: pin });
  await store.runs.create({ id: "run-m", agentId: "agent-m", revisionId: "rev-m" }, { body: launchBody({ input: { content: "Enrich." }, title: "Enrich", place: { mode: "runner" } }) });
  const claim = await store.claim("run-m", "runner-1", { leaseMs: 60_000 });
  const claimed = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, MONID_API_KEY: KEY };
  const cut = heldRedactor((text) => text);
  cut.hold([KEY]);
  const reads = { claim, run: { agentId: "agent-m", revisionId: "rev-m", signInHanded: null }, launch: { input: { content: "Enrich." } }, revision: { kind: "agentic", body: { tools: [ENRICH], toolSettings: { [ENRICH]: { permission: "allow" } } } }, claimed };
  const side = heldFor({ store, sealKey: Buffer.alloc(32, 9), env: {}, data: "/nonexistent-data" }, reads, cut, () => {});
  const [runnerEnd, childEnd] = duplexPair();
  const frames = [];
  for (const end of [runnerEnd, childEnd]) {
    const write = end.write.bind(end);
    end.write = (chunk, ...rest) => (frames.push(Buffer.from(chunk)), write(chunk, ...rest));
  }
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  const held = child.remote("held");
  const before = calls.length;
  // An endpoint the pin does not hold, though monid lists it: refused unsent.
  const other = JSON.parse((await held.monidCall("monid:faux/person/lookup", { body: { name: "Ada" } }, {})).json);
  assert.match(other.error, /not a monid endpoint this run was granted/);
  // A granted endpoint asked outside any tool call (no ledger to book it on): refused unsent, as in the run's own process.
  const unbooked = JSON.parse((await held.monidCall(ENRICH, { body: { name: "Ada" } }, {})).json);
  assert.match(unbooked.error, /no run to book its price under/);
  assert.equal(calls.length, before, "monid was sent nothing");
  const text = Buffer.concat(frames).toString("latin1");
  assert.ok(!text.includes(KEY) && !text.includes(Buffer.from(KEY).toString("base64")), "the key never crossed the channel");
});

test("the runner holds a run's monid call to the run's tool settings: an endpoint set to ask, called with no person's approval, is refused unsent whatever ledger the process carries", async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { duplexPair } = await import("node:stream");
  const { calls } = await import("./fixtures/faux-monid.mjs");
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_MONID_ENV } = await import("../dist/monid.js");
  const { store } = await storeOn(t);
  const pin = { [ENRICH]: { description: "faux /person/enrich.", input: { type: "object" }, usd: 0.003 } };
  const body = { instructions: "Enrich.", tools: [ENRICH], toolSettings: { [ENRICH]: { permission: "ask" } } };
  await store.agents.create({ id: "agent-a", name: "agent-a" }, { id: "rev-a", kind: "agentic", body, monidPin: pin });
  await store.runs.create({ id: "run-a", agentId: "agent-a", revisionId: "rev-a" }, { body: launchBody({ input: { content: "Enrich." }, title: "Enrich", place: { mode: "runner" } }) });
  const claim = await store.claim("run-a", "runner-1", { leaseMs: 60_000 });
  const claimed = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, MONID_API_KEY: KEY };
  const reads = { claim, run: { agentId: "agent-a", revisionId: "rev-a", signInHanded: null }, launch: { input: { content: "Enrich." } }, revision: { kind: "agentic", body }, claimed };
  const side = heldFor({ store, sealKey: Buffer.alloc(32, 9), env: {}, data: "/nonexistent-data" }, reads, heldRedactor((text) => text), () => {});
  const host = await import("../dist/runner/run-child-host.js");
  const [runnerEnd, childEnd] = duplexPair();
  const runner = host.runChannel(runnerEnd, () => {}, undefined, { ledger: side.ledger });
  // A ledger of the process's own making, that admits everything: without the runner's check the call would go.
  const child = new Channel(childEnd, { context: () => ({ call: "forged", paid: { admit: async () => ({}), settle: async () => null } }) });
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  const before = calls.length;
  const answer = JSON.parse((await child.remote("held").monidCall(ENRICH, { body: { name: "Ada" } }, { callId: "enrich-1" })).json);
  assert.match(answer.error, /needs a person's approval/);
  assert.equal(calls.length, before, "monid was sent nothing");
});

test("the runner's monid seam stops a run its launch bounds when a call priced by usage ends with its charge unknown: a cap, or no cap held to its turn's guard", async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { duplexPair } = await import("node:stream");
  const { heldFor, runChannel } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_MONID_ENV } = await import("../dist/monid.js");
  const SEARCH = "monid:faux/person/search";
  const pin = { [SEARCH]: { description: "faux /person/search.", input: { type: "object" }, usd: null } };
  const body = { instructions: "Search.", tools: [SEARCH], toolSettings: { [SEARCH]: { permission: "allow" } } };
  const words = `monid may have charged for ${SEARCH} and did not say how much, so this run's cap can't be kept; the run stopped`;
  const before = process.env.AGENTRUN_TEST_FAUX_MONID_DOWN;
  process.env.AGENTRUN_TEST_FAUX_MONID_DOWN = "1";
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_TEST_FAUX_MONID_DOWN : (process.env.AGENTRUN_TEST_FAUX_MONID_DOWN = before)));
  t.mock.method(console, "error", () => {});
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-u", name: "agent-u" }, { id: "rev-u", kind: "agentic", body, monidPin: pin });
  // The guarded run's turn counter, as its ledger reads it to admit a step (store/turn-limits.ts readClaimBudget): a
  // fresh turn, nothing spent. This store keeps no usage cut to read one from.
  const turnBudget = store.runs.turnBudget.bind(store.runs);
  store.runs.turnBudget = async (claim) => claim.runId === "run-guarded"
    ? { turnId: "turn-1", baselineSequence: 0, heldByFlight: {}, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 }
    : turnBudget(claim);
  /** What run `id`, launched as `launch`, was stopped in after its monid search's charge came back unknown. */
  const stopsOf = async (id, launch) => {
    await store.runs.create({ id, agentId: "agent-u", revisionId: "rev-u" }, { body: launchBody({ input: { content: "Search." }, title: "Search", place: { mode: "runner" } }) });
    const claim = await store.claim(id, "runner-1", { leaseMs: 60_000 });
    const claimed = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, MONID_API_KEY: KEY };
    const reads = { claim, run: { agentId: "agent-u", revisionId: "rev-u", signInHanded: null }, launch: { input: { content: "Search." }, ...launch }, revision: { kind: "agentic", body }, claimed };
    const side = heldFor({ store, sealKey: Buffer.alloc(32, 9), env: {}, data: "/nonexistent-data" }, reads, heldRedactor((text) => text), () => {});
    const [runnerEnd, childEnd] = duplexPair();
    const runner = runChannel(runnerEnd, () => {}, undefined, { ledger: side.ledger });
    const stops = [];
    // The call's ledger as the run's process carries it: the runner books on its own (side.ledger) over it, and the run's
    // pause is where a stop lands.
    const child = new Channel(childEnd, { context: () => ({ call: "search-1", paid: { admit: async () => ({}), settle: async () => null }, pause: async (refusal) => void stops.push(refusal) }) });
    runner.expose("held", (method, args) => side.held[method](...args));
    t.after(() => (runner.close(), child.close()));
    await child.remote("held").monidCall(SEARCH, { body: { name: "Ada", limit: 3 } }, { callId: "search-1" });
    return stops.map((stop) => [stop.refuse, stop.forGood]);
  };
  assert.deepEqual(await stopsOf("run-capped", { maxCostUsd: 1 }), [[words, true]], "a capped run, as before");
  assert.deepEqual(await stopsOf("run-guarded", { features: { turn_budget_v1: true } }), [[words, true]], "no cap, held to its turn's guard");
  assert.deepEqual(await stopsOf("run-free", {}), [], "bound by neither: the call's answer says it, and the run goes on");
});
