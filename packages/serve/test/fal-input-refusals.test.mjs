import assert from "node:assert/strict";
import { test } from "node:test";
import { FAL_PRICING, FAL_QUEUE_DIRECT, falJob, falText } from "../dist/fal-gateway.js";
import { bookedIn } from "../dist/paid-calls.js";
import { driveMediaJob } from "../dist/runner/media-job.js";
import { mediaRunError } from "../dist/runner/media-failure.js";

const base = "https://gateway.example";
const model = "fal-ai/flux/schnell";
const input = { prompt: "a chair" };
const submit = base + "/fal-submit/" + model;
const step = "a".repeat(64);
const request_id = "0a1b2c3d-1111-2222-3333-444455556666";
const results = base + "/fal-requests/fal-ai/flux/requests/" + request_id;
const key = "sk-run-private";
const refusals = [
  [422, "moderation_blocked", "Grep's content policy refused this input. Do not reword or retry it. Tell the user what was refused."],
  [422, "input_media_unreadable", "Use an https link to a supported image or video."],
  [503, "moderation_unavailable", "This input could not be checked right now. Nothing was sent or charged. Try again in a minute."],
];

function fixture(status, type, message, cost = "0") {
  const calls = [], admits = [], settles = [];
  const paid = {
    admit: async request => { admits.push(request); },
    settle: async (id, usd, options) => { settles.push({ id, usd, givenBack: options?.givenBack }); },
  };
  const gateway = {
    base, route: "gateway", key: () => key, models: [model], wait: async () => {},
    prices: { prices: new Map([[model, 0.5]]) },
    lengths: { sizeFor: async () => ({ why: "no default" }), ruleFor: async () => ({ why: "no rule" }) },
    fetch: async (url, { method }) => {
      if (method === "GET" && url === base + "/fal-pricing?endpoint_id=" + encodeURIComponent(model)) return Response.json({ prices: [] });
      calls.push(method + " " + url);
      if (url === results + "/status") return Response.json({ status: "COMPLETED" });
      if (url === results) return Response.json({ seed: 1 });
      const headers = { "x-litellm-response-cost": cost, ...(status === 503 && { "Retry-After": "30" }) };
      return Response.json(type ? { error: { type, code: type, message, param: null } } : { request_id }, { status, headers });
    },
  };
  const run = durable => bookedIn({ call: "test", paid }, () =>
    falJob({ model, input }, { ...gateway, ...(durable && { submitOnly: { step } }) }));
  return { paid, gateway, calls, admits, settles, run };
}

function released(f) {
  assert.equal(f.admits.length, 1);
  assert.equal(f.admits[0].holdUsd, 0.5);
  assert.deepEqual(f.settles, [{ id: f.admits[0].id, usd: 0, givenBack: true }]);
}

for (const durable of [false, true]) {
  const path = durable ? "media_step" : "ordinary";
  const post = "POST " + submit + (durable ? "?media_step=" + step : "");
  for (const [status, type, words] of refusals) {
    test(path + " gives the hold back and shows the gateway guidance for " + type, async () => {
      const f = fixture(status, type, words + " " + key);
      const answer = JSON.parse(falText(await f.run(durable)));
      assert.deepEqual(f.calls, [post], "one gateway submit, no fal call, resubmit or lookup");
      assert.equal(answer.ok, false);
      released(f);
      assert.ok(answer.refused?.includes(words), JSON.stringify(answer));
      assert.doesNotMatch(answer.refused, /sk-run-private|booked at|may have been made/);
      assert.match(answer.refused, /nothing was charged/i);
      assert.equal(answer.retryable === true, status === 503);
    });
  }
  test(path + " still books a taken job at the gateway's stated price", async () => {
    const f = fixture(200, undefined, undefined, "0.27");
    const answer = await f.run(durable);
    assert.equal(answer.request_id, request_id);
    assert.equal(answer.usd, 0.27);
    assert.deepEqual(f.settles, [{ id: f.admits[0].id, usd: 0.27, givenBack: undefined }]);
    assert.deepEqual(f.calls, durable ? [post] : [post, "GET " + results + "/status", "GET " + results]);
  });
}

for (const [status, type, words] of refusals) {
  test("media run returns only host guidance and never reconciles " + type, async () => {
    const f = fixture(status, type, "private vendor text");
    await assert.rejects(driveMediaJob({
      model, runId: "run", index: 1, digest: "d", signal: new AbortController().signal,
      input: async () => input, persist: async () => {}, paid: f.paid, gateway: f.gateway,
    }), error => {
      const end = mediaRunError(error.reason);
      assert.ok(end?.message.includes(words), error.message);
      assert.doesNotMatch(end.message, /private vendor text/);
      assert.equal(end.retryable, status === 503);
      return true;
    });
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].startsWith("POST " + submit + "?media_step="));
    released(f);
  });
}

test("an unrelated 503 with a zero header still leaves the hold counted", async () => {
  const f = fixture(503, "upstream_error", "Try later.");
  assert.match((await f.run(false)).error, /booked at its price/);
  assert.equal(f.settles[0].usd, null);
});

test("a conflicting cost or a different status is no proof of an unsent 503", async () => {
  for (const [status, cost] of [[503, "0.25"], [502, "0"]]) {
    const f = fixture(status, "moderation_unavailable", "Try again.", cost);
    assert.match((await f.run(false)).error, /booked at its price/);
    assert.equal(f.settles[0].usd, null);
  }
});

test("a direct reply cannot give back the hold with a gateway error type", async () => {
  const f = fixture(503, "moderation_unavailable", "Try again.");
  const fetch = (url, init) => String(url).startsWith(FAL_PRICING)
    ? Response.json({ prices: [{ endpoint_id: model, unit_price: 0.003, unit: "megapixels", currency: "USD" }] })
    : f.gateway.fetch(url, init);
  const answer = await bookedIn({ call: "test", paid: f.paid }, () => falJob(
    { model, input: { ...input, image_size: "square_hd", num_images: 1 } },
    { ...f.gateway, route: "direct", base: FAL_QUEUE_DIRECT, fetch },
  ));
  assert.match(answer.error, /booked at its price/);
  assert.equal(f.settles[0].usd, null);
});
