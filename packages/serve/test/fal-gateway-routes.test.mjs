// The model gateway's fal routes: a job is submitted at <gateway>/fal-submit/<model> and its status and result read at
// <gateway>/fal-requests/<app>/requests/<id>, built from the model and the request id, never from the URLs fal's answer
// names (they name fal's own queue). For one release, a gateway without those routes is still served: a submit its
// /fal-submit answers 404 goes once to its queue route (/fal-queue/<model>), and that job is read there too. One paid
// step either way, charged once.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_QUEUE_PATH, FAL_REQUESTS_PATH, FAL_SUBMIT_MS, FAL_SUBMIT_PATH, falJob } from "../dist/fal-gateway.js";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

const BASE = "https://gw-routes.example";
const KEY = "sk-run-key-routes";
const MODEL = "fal-ai/flux/schnell";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = json({ detail: "Not Found" }, 404);

/** The gateway's answers by route. `calls`: every route asked but fal's price, which an operator-priced job reads
 *  before admission (fal-operator-quote-hold.test.mjs), kept apart in `reads`. */
function gateway(routes) {
  const calls = [];
  const reads = [];
  const fetch = async (input, init = {}) => {
    const line = `${init.method ?? "GET"} ${String(input)}`;
    (line.startsWith(`GET ${BASE}/fal-pricing?`) ? reads : calls).push(line);
    return (routes[line] ?? notFound)();
  };
  return { calls, reads, fetch };
}
/** fal's answers on `prefix`: a submit whose URLs name fal's own queue (never used), a completed status, a result. */
const job = (prefix, submitPrefix = prefix) => ({
  [`POST ${BASE}${submitPrefix}/${MODEL}`]: json({ request_id: REQ, status_url: `https://queue.fal.run/fal-ai/flux/requests/${REQ}/status`, response_url: `https://queue.fal.run/fal-ai/flux/requests/${REQ}` }),
  [`GET ${BASE}${prefix}/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${BASE}${prefix}/fal-ai/flux/requests/${REQ}`]: json({ seed: 7 }),
});
function run(fetch, args = { model: MODEL, input: { prompt: "a zebra" } }) {
  const settles = [];
  const admits = [];
  const paid = { admit: async (request) => (admits.push(request), {}), settle: async (_id, usd) => void settles.push(usd) };
  const deps = { base: BASE, key: () => KEY, wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-routes-"))), models: [MODEL], prices: { prices: new Map([[MODEL, 0.003]]) } };
  return bookedIn({ call: "call-1", paid }, () => falJob(args, deps)).then((answer) => ({ answer, settles, admits }));
}

test("a job goes to the gateway's submit route and is read on its request routes, never at the URLs fal's answer names", async () => {
  const gw = gateway(job(FAL_REQUESTS_PATH, FAL_SUBMIT_PATH));
  const { answer, settles } = await run(gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(gw.calls, [
    `POST ${BASE}/fal-submit/${MODEL}`,
    `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`,
    `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`,
  ]);
  assert.deepEqual(settles, [0.003]);
});

test("a gateway without the submit route (404): the job goes once to its queue route and is read there, charged once", async () => {
  const gw = gateway(job(FAL_QUEUE_PATH));
  const { answer, settles, admits } = await run(gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(gw.calls, [
    `POST ${BASE}/fal-submit/${MODEL}`,
    `POST ${BASE}/fal-queue/${MODEL}`,
    `GET ${BASE}/fal-queue/fal-ai/flux/requests/${REQ}/status`,
    `GET ${BASE}/fal-queue/fal-ai/flux/requests/${REQ}`,
  ]);
  assert.equal(admits.length, 1, "one paid step");
  assert.deepEqual(settles, [0.003], "charged once");
});

test("a submit refused for another reason (422) is never sent again on the queue route", async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: json({ detail: "field required: prompt" }, 422) });
  const { answer, settles } = await run(gw.fetch);
  assert.equal(answer.ok, false);
  assert.deepEqual(gw.calls, [`POST ${BASE}/fal-submit/${MODEL}`]);
  assert.deepEqual(settles, [0]);
});

test("a model no route of the gateway serves (404 on both) is answered not served, nothing charged", async () => {
  const gw = gateway({});
  const { answer, settles } = await run(gw.fetch);
  assert.match(answer.error, /^the gateway answered 404: Not Found\. The model gateway does not serve fal-ai\/flux\/schnell/);
  assert.deepEqual(gw.calls, [`POST ${BASE}/fal-submit/${MODEL}`, `POST ${BASE}/fal-queue/${MODEL}`]);
  assert.deepEqual(settles, [0]);
});

test("collecting a job made before reads its request routes, and on a gateway without them (404) its queue route", async () => {
  const current = gateway(job(FAL_REQUESTS_PATH, FAL_SUBMIT_PATH));
  const made = await run(current.fetch, { model: MODEL, request_id: REQ });
  assert.equal(made.answer.ok, true, JSON.stringify(made.answer));
  assert.deepEqual(current.calls, [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`, `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]);
  const legacy = gateway(job(FAL_QUEUE_PATH));
  const old = await run(legacy.fetch, { model: MODEL, request_id: REQ });
  assert.equal(old.answer.ok, true, JSON.stringify(old.answer));
  assert.deepEqual(legacy.calls, [
    `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`,
    `GET ${BASE}/fal-queue/fal-ai/flux/requests/${REQ}/status`,
    `GET ${BASE}/fal-queue/fal-ai/flux/requests/${REQ}`,
  ]);
  assert.equal(old.admits.length + made.admits.length, 0, "collecting charges nothing");
  // A job unknown on both answers the queue route's 404, once: no loop.
  const neither = gateway({});
  const lost = await run(neither.fetch, { model: MODEL, request_id: REQ });
  assert.equal(lost.answer.ok, false);
  assert.equal(neither.calls.length, 2);
});

// The gateway sent the job to fal but fal's answer was lost (a read timeout, a dropped connection after the body went):
// it answers 202 with error type fal_answer_lost and still charges the key, stating the charge in x-litellm-response-cost.
// The job may have run: it is booked as charged, never sent again, and the agent is told in plain words.
const lost = (headers = {}) => () => new Response(JSON.stringify({ error: { type: "fal_answer_lost", message: "fal's answer was lost after the job was sent" } }), { status: 202, headers: { "content-type": "application/json", ...headers } });

test("a 202 fal_answer_lost: charged at the gateway's stated cost, never resubmitted, the agent told the job may have run", async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: lost({ [FAL_COST_HEADER]: "0.0031" }) });
  const { answer, settles } = await run(gw.fetch);
  assert.equal(answer.ok, false);
  assert.match(answer.error, /may have run/);
  assert.match(answer.error, /charged \$0\.0031/);
  // Catches: a lost answer that names a charge as the run's bill, where a hosted bill can add a margin to it.
  assert.match(answer.error, /the price this server booked for it; the run's bill for it can be higher where a margin is added/);
  assert.match(answer.error, /result was lost/);
  assert.match(answer.error, /not sent again/);
  assert.equal(answer.request_id, undefined);
  assert.deepEqual(gw.calls, [`POST ${BASE}/fal-submit/${MODEL}`], "one submit, no poll, no resend");
  assert.deepEqual(settles, [0.0031]);
});

test("a 202 fal_answer_lost with no stated cost is charged at the hold", async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: lost() });
  const { answer, settles } = await run(gw.fetch);
  assert.match(answer.error, /charged \$0\.003\b/);
  assert.deepEqual(settles, [0.003]);
  assert.equal(gw.calls.length, 1);
});

test("a submit waits at least as long as the gateway's 180 s on a queue submission", () => {
  assert.ok(FAL_SUBMIT_MS >= 180_000, String(FAL_SUBMIT_MS));
});

test("a taken submit whose answer is cut while its body is read keeps the charge the gateway stated: booked at it, never resent", async () => {
  const cut = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"request_')); controller.error(new Error("socket hang up")); } }), { status: 200, headers: { "content-type": "application/json", [FAL_COST_HEADER]: "0.0042" } });
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: cut });
  const { answer, settles } = await run(gw.fetch);
  assert.equal(answer.ok, false);
  assert.match(answer.error, /answer was lost/);
  assert.match(answer.error, /not sent again/);
  assert.deepEqual(gw.calls, [`POST ${BASE}/fal-submit/${MODEL}`]);
  assert.deepEqual(settles, [0.0042], "the gateway's stated charge, not the hold");
});

test("a submit cut before any answer is booked at its hold", async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: () => { throw new Error("connection reset"); } });
  const { settles } = await run(gw.fetch);
  assert.deepEqual(settles, [null]);
});
