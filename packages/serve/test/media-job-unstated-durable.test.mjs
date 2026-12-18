// A durable media step on the model gateway whose result states no price evidence stays unknown at its hold, however it
// was submitted: an unpriced submit that stated no charge or $0, a lost submit the gateway's lookup reconciled, a priced
// step recovered at no figure. An empty result is no proof that the provider charged nothing: the gateway bills the run's
// key for the job, and only that meter, or the key-metered close behind the server's switch, settles it. A field a
// gateway's lookup or an earlier state carries (`unpriced`, `receiptUnpriced`) is never read as evidence. A result that
// states its cost books it once; billed units with no rate stay unknown; a read not ready parks. One submit throughout.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { driveMediaJob } from "../dist/runner/media-job.js";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";

mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

const model = "fal-ai/flux/schnell";
const request_id = "request-12345";
const CAP = 1;
const EVIDENCE_FREE = () => Response.json({ seed: 17 });

/** One durable step of run "example" on the gateway. `submit`: the submit's answer: "none" (no cost header), "zero" (a 0
 *  header: no price on the gateway), "lost" (thrown after the gateway took it), or a header value (priced by the
 *  gateway). `priced`: the operator's price for the model (else none: unpriced). `lookup`: what the gateway's receipt
 *  lookup adds to the receipt it answers (`usd` null by default). `result`: each result read's answer, in turn (the last
 *  one repeats). Returns the step's claims, its session and its persisted state. */
function step({ submit = "none", priced, lookup = {}, result = [EVIDENCE_FREE] } = {}) {
  let now = 100;
  let log;
  let submits = 0;
  let reads = 0;
  const store = memorySessionStore();
  const open = async () => runCap({ sessions: store, capUsd: () => CAP, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const job = {
    model, runId: "example", index: 2, digest: "normalized", signal: new AbortController().signal,
    input: async () => ({ prompt: "a pine tree" }),
    persist: async (state) => void (log = structuredClone(state)),
    gateway: {
      route: "gateway", base: "https://gateway.example", key: () => "run-key", now: () => now, models: [model], estimate: false,
      ...(priced === undefined ? {} : { prices: { prices: new Map([[model, priced]]) } }),
      lengths: { sizeFor: async () => ({ why: "no default" }) },
      fetch: async (url, init) => {
        const at = new URL(url);
        if (at.pathname === "/fal-pricing") return Response.json({ prices: [], has_more: false });
        if (init.method === "POST") {
          submits += 1;
          if (submit === "lost") throw new Error("connection lost");
          const headers = submit === "none" ? {} : { "x-litellm-response-cost": submit === "zero" ? "0" : submit };
          return Response.json({ request_id }, { headers });
        }
        if (at.pathname === "/fal-requests/media-receipts/" + log.step) return Response.json({ step: log.step, request_id, model, usd: null, ...lookup });
        const path = "/fal-requests/fal-ai/flux/requests/" + request_id;
        if (at.pathname === path + "/status") return Response.json({ status: "COMPLETED" });
        assert.equal(at.pathname, path);
        return result[Math.min(reads++, result.length - 1)]();
      },
    },
  };
  return {
    store,
    state: () => structuredClone(log),
    setState: (next) => void (log = structuredClone(next)),
    submits: () => submits,
    claim: async (at = now) => {
      now = at;
      job.paid = await open();
      return driveMediaJob({ ...job, prior: log === undefined ? undefined : structuredClone(log) });
    },
    spent: async () => sessionSpendOf(await store.read(TOOL_SESSION)).spentUsd,
    charges: async () => (await store.read(TOOL_SESSION)).filter((e) => e.kind === "runner.charge").map((e) => e.data.usd),
  };
}

/** Claims `s` past its submit at each of `ats`, every one after its last wake. */
async function collect(s, ats = [7000, 9500, 12000]) {
  const outcomes = [];
  for (const at of ats) outcomes.push((await s.claim(at)).state);
  return outcomes;
}

for (const [what, submit] of [["states no charge", "none"], ["states $0 (no price on the gateway)", "zero"]]) {
  test(`an unpriced durable submit that ${what}, collected with no price evidence: unknown at its hold, never $0; one submit`, async () => {
    const s = step({ submit });
    assert.equal((await s.claim()).state, "parked");
    assert.equal(s.state().usd, null);
    assert.equal("unpriced" in s.state(), false, "the step's state carries no claim of its own");
    assert.equal(await s.spent(), CAP, "unknown at its submit, counted at its hold");
    assert.deepEqual(await collect(s), ["complete", "complete", "complete"]);
    assert.deepEqual(await s.charges(), [], "no booking: an empty result is no evidence of $0");
    assert.equal(await s.spent(), CAP, "still counted at its hold");
    assert.equal(s.submits(), 1);
  });
}

test("a durable step whose result states its cost: the unknown at its hold is amended by that evidence once; reclaims book nothing more", async () => {
  const s = step({ result: [() => Response.json({ seed: 17, usage: { cost: 0.2 } })] });
  await s.claim();
  assert.equal(await s.spent(), CAP, "unknown at its submit, counted at its hold");
  assert.deepEqual(await collect(s), ["complete", "complete", "complete"]);
  assert.deepEqual(await s.charges(), [0.2], "booked once, at the stated cost");
  assert.equal(await s.spent(), 0.2);
  assert.equal(s.submits(), 1);
});

test("a durable step whose result bills units with no rate stays unknown at its hold", async () => {
  const s = step({ result: [() => Response.json({ seed: 17 }, { headers: { "x-fal-billable-units": "3" } })] });
  await s.claim();
  await collect(s);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), CAP);
});

test("a durable step whose first read is not ready parks, and the later evidence-free result stays unknown", async () => {
  const s = step({ result: [() => new Response(null, { status: 202 }), EVIDENCE_FREE] });
  await s.claim();
  assert.equal((await s.claim(7000)).state, "parked");
  assert.deepEqual(await collect(s, [20000, 40000]), ["complete", "complete"]);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), CAP);
  assert.equal(s.submits(), 1);
});

test("a lost submit reconciled by the gateway's lookup at no figure stays unknown at its hold", async () => {
  const s = step({ submit: "lost" });
  assert.equal((await s.claim()).state, "parked");
  await collect(s);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), CAP);
  assert.equal(s.submits(), 1);
});

test("fields a gateway's lookup supplies (`unpriced`, `receiptUnpriced`) are never read: the step stays unknown", async () => {
  const s = step({ submit: "lost", lookup: { unpriced: true, receiptUnpriced: true } });
  await s.claim();
  assert.equal("unpriced" in s.state(), false);
  await collect(s);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), CAP);
});

test("a priced durable step recovered at no figure keeps its hold", async () => {
  const s = step({ submit: "lost", priced: 0.25 });
  await s.claim();
  const held = await s.spent();
  assert.ok(held > 0);
  await collect(s);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), held);
});

test("a state that carries `unpriced: true` is no evidence: an evidence-free result stays unknown at its hold", async () => {
  const s = step();
  await s.claim();
  s.setState({ ...s.state(), unpriced: true });
  await collect(s);
  assert.deepEqual(await s.charges(), []);
  assert.equal(await s.spent(), CAP);
});
