// A monid answer the runner makes for a run in a process of its own (held.ts monidCall) crosses the run's channel in
// pieces when it is long, so an answer bigger than one channel message still reaches the run, which files it whole in
// its own files (monid.ts monidText) and hands the model its first part. The channel here carries at most 6 MiB a
// message; the answer is about 10 MB, more than one message holds.
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { KEY } from "./fixtures/faux-monid.mjs";
import { withEnv } from "./support.mjs";

const { heldFor, runChannel } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { launchBody } = await import("../dist/run-launch.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { FAUX_MONID_ENV } = await import("../dist/monid.js");
const { setHeld } = await import("../dist/runner/held.js");
const { monidWhereHeld } = await import("../dist/runner/monid-run.js");
const { bookedIn, carriedLedger } = await import("../dist/paid-calls.js");

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const HUGE = "monid:faux/huge";
const CHARS = 10_000_000;
const FRAME = 6 * 1024 * 1024;

test("a monid answer longer than one channel message reaches the run's process whole, in pieces, and is filed there", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_TEST_FAUX_MONID_HUGE_CHARS: String(CHARS) });
  const { store } = await storeOn(t);
  const pin = { [HUGE]: { description: "faux /huge.", input: { type: "object" }, usd: 0.003 } };
  await store.agents.create({ id: "agent-h", name: "agent-h" }, { id: "rev-h", kind: "agentic", body: { instructions: "Read.", tools: [HUGE] }, monidPin: pin });
  await store.runs.create({ id: "run-h", agentId: "agent-h", revisionId: "rev-h" }, { body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" } }) });
  const claim = await store.claim("run-h", "runner-1", { leaseMs: 60_000 });
  const claimed = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, MONID_API_KEY: KEY };
  const reads = { claim, run: { agentId: "agent-h", revisionId: "rev-h", signInHanded: null }, launch: { input: { content: "Read." } }, revision: { kind: "agentic", body: { tools: [HUGE], toolSettings: { [HUGE]: { permission: "allow" } } } }, claimed };
  const side = heldFor({ store, sealKey: Buffer.alloc(32, 9), env: {}, data: "/nonexistent-data" }, reads, heldRedactor((text) => text), () => {});
  const [runnerEnd, childEnd] = duplexPair();
  // As the runner wires it: the booking the process carries is used behind the runner's own ledger of the claim.
  const runner = runChannel(runnerEnd, () => {}, undefined, { maxFrame: FRAME, ledger: side.ledger });
  const child = new Channel(childEnd, { context: carriedLedger, maxFrame: FRAME });
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  setHeld(child.remote("held"));
  t.after(() => setHeld(undefined));
  const filed = new Map();
  const work = { write: async (path, text) => void filed.set(path, text) };
  const { tools: [tool] } = monidWhereHeld(pin, {}, () => work, { sealKey: undefined, runId: "run-h" });
  const booked = [];
  const paid = { admit: async (request) => (booked.push(["admit", request.holdUsd]), {}), settle: async (_id, usd) => void booked.push(["settle", usd]) };
  const result = await bookedIn({ call: "c1", paid }, () => tool.call({}, { callId: "c1", signal: new AbortController().signal }));
  assert.equal(result.isError, undefined, result.text.slice(0, 300));
  assert.match(result.text, /the whole answer is in the run's files at evidence\/monid\//);
  const [[, whole]] = [...filed];
  assert.equal(JSON.parse(whole).output.length, CHARS, "filed whole");
  assert.deepEqual(booked[0], ["admit", 0.003], "held at its pinned price on the run's ledger");
});
