import assert from "node:assert/strict";
import test from "node:test";

// Pin: real fal's two-step shape (probe, 2026-11-28): submit_job accepts
// the job (JSON in a text item: status "submitted", request_id, has_result false), and the content-policy refusal arrives
// later in wait_for_jobs' per-job entry. All values synthetic; get_pricing is faked; no live fal call.
// Copied into this package from the pin: the import path, and F1's calls in the shape the meter settles a submitted job
// by (its submit's reply leaves the job open, quote.openOf; wait_for_jobs' answer says it ended, meter.ended; the open
// job's chargeOf that entry), and F1's and F2's expected figure: the job's price where the pin wrote 0 (both read fal's
// content_policy refusal, and a content policy refusal is billed at the job's price).
// wait_for_jobs stays an unbilled tool: the submit's step is the one booked.
const load = () => import("../dist/fal-price.js");

const ENDPOINT = "fal-ai/nano-banana-pro";
const REQ = "00000000-0000-4000-8000-000000000094";
const job = { endpoint_id: ENDPOINT, input: { prompt: "synthetic refused prompt" } };
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const submitted = text({ status: "submitted", request_id: REQ, has_result: false });
const refusedEntry = {
  request_id: REQ, status: "failed", job_outcome: "failed", rejection: "content_policy", http_status: 422,
  field_errors: [{ path: ["body", "prompt"], type: "content_policy_violation" }],
  error: "The model's safety system declined this request (content_policy_violation). No output was produced.",
};
const waitReply = text({ jobs: [refusedEntry] });
const ask = async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "images", unit_price: 0.15, currency: "USD" }] } };
};
const signal = new AbortController().signal;

test("F1: a job submit_job accepted and wait_for_jobs reports refused (content_policy) ends booked at the job's price", async () => {
  const { falMeter } = await load();
  const meter = falMeter();
  const quote = await meter.quote("submit_job", job, ask, signal);
  assert.ok(quote.holdUsd > 0, `held: ${quote.holdUsd}`);
  // The gateway used to book chargeOf(the submitting call's reply) once (mcp-gateway.ts paidStep). Now the submit's reply
  // leaves the job open, and wait_for_jobs' entry for it settles it.
  const open = quote.openOf?.(submitted);
  const booked = open ? open.find((one) => one.requestId === REQ)?.chargeOf(meter.ended?.("wait_for_jobs", waitReply).find((one) => one.requestId === REQ)?.entry ?? {}) : quote.chargeOf(submitted);
  // A content policy refusal is billed at the job's price: 1 image at $0.15.
  assert.equal(booked, 0.15, `booked at ${booked} (the hold ${quote.holdUsd}), with wait_for_jobs billed=${meter.bills("wait_for_jobs")}, the submit left open=${open !== undefined}`);
  assert.equal(meter.bills("wait_for_jobs"), false, "wait_for_jobs is no billed tool");
});

test("F2: even read as a job's reply, fal's refused entry (it carries the request_id) books the job's price", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("submit_job", job, ask, signal);
  const got = quote.chargeOf(text(refusedEntry));
  // A content policy refusal is billed at the job's price: 1 image at $0.15.
  assert.equal(got, 0.15, `booked at ${got}: chargeOfJob's $0 rule needs no request_id, and fal's refusal names the job`);
});

test("P control: a refusal at submit time with no request_id books $0", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("submit_job", job, ask, signal);
  const { request_id, ...noId } = refusedEntry;
  assert.equal(quote.chargeOf(text({ ...noId, status: "rejected" })), 0);
});
