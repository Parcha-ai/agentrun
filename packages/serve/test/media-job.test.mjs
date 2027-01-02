import { mock, test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import assert from "node:assert/strict";
import { driveMediaJob, recoverMediaTurn } from "../dist/runner/media-job.js";

import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

const model = "fal-ai/flux/schnell";
const request_id = "request-12345";

function fixture() {
  let now = 100;
  let log;
  let lookup;
  const events = [];
  const actions = [];
  const job = {
    model, runId: "example", index: 2, digest: "normalized", signal: new AbortController().signal,
    input: async () => { events.push("stage"); return { prompt: "a pine tree" }; },
    persist: async (state) => {
      log = structuredClone(state);
      events.push(state.request_id ? "receipt" : "intent");
    },
    paid: {
      admit: async (fee) => { events.push("admit"); actions.push(fee); return {}; },
      settle: async (id, usd) => { events.push("settle"); actions.push({ id, usd }); },
    },
    gateway: {
      route: "gateway", base: "https://gateway.example", key: () => "run-key",
      now: () => now, prices: { prices: new Map([[model, 0.25]]) }, models: [model],
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization, "Bearer run-key");
        assert.equal(init.redirect, "error");
        const at = new URL(url);
        if (init.method === "POST") {
          events.push("submit");
          assert.equal(at.pathname, "/fal-submit/" + model);
          assert.equal(at.searchParams.get("media_step"), log.step);
          assert.deepEqual(JSON.parse(init.body), { prompt: "a pine tree" });
          lookup = { step: log.step, request_id, model, usd: 0.125 };
          return Response.json({ request_id }, { headers: { "x-litellm-response-cost": "0.125" } });
        }
        assert.equal(init.method, "GET");
        if (at.pathname === "/fal-requests/media-receipts/" + log.step) {
          events.push("lookup");
          return lookup ? Response.json(lookup) : new Response(null, { status: 404 });
        }
        const result = "/fal-requests/fal-ai/flux/requests/" + request_id;
        if (at.pathname === result + "/status") {
          events.push("status");
          return Response.json({ status: now < 6000 ? "IN_QUEUE" : "COMPLETED" });
        }
        assert.equal(at.pathname, result);
        events.push("result");
        return Response.json({ seed: 17 });
      },
    },
  };
  return {
    job, events, actions,
    prior: () => structuredClone(log),
    claim: (at = now) => { now = at; return driveMediaJob({ ...job, prior: structuredClone(log) }); },
  };
}

for (const [read, pricing] of [
  ["no_answer", () => { throw new Error("lost"); }],
  ["error", () => new Response("private error", { status: 403 })],
  ["unreadable", () => Response.json(null)],
  ["other_shape", () => Response.json({})],
  ["not_listed", () => Response.json({ prices: [] })],
  ["zero", () => Response.json({ prices: [{ endpoint_id: model, unit_price: 0, currency: "USD", unit: "images" }] })],
]) test(`gateway unpriced admission and booking with read=${read}`, async (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line.replace(/^at=\S+ /, "")));
  const f = fixture();
  const gateway = f.job.gateway;
  delete gateway.prices;
  gateway.estimate = false;
  const fetch = gateway.fetch;
  gateway.fetch = (url, init) => new URL(url).pathname === "/fal-pricing" ? pricing() : fetch(url, init);
  assert.equal((await f.claim()).state, "parked");
  assert.equal(f.actions[0].holdUsd, 3);
  assert.deepEqual(f.actions[1], { id: f.actions[0].id, usd: 0.125 });
  assert.deepEqual(lines, [`event=fal_unpriced run=example route=gateway jobs=1 model=${model} reason=no_price_read read=${read}`]);
});

test("an endpoint can return a different queue app for live and recovered receipts", async () => {
  for (const lost of [false, true]) {
    const f = fixture();
    const requests = [];
    f.job.gateway.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      // fal's price, read before admission: none here, so the job is held at the operator's price.
      if (path === "/fal-pricing") return new Response(null, { status: 404 });
      requests.push(path);
      if (init.method === "POST") {
        if (lost) throw new Error("lost");
        return Response.json({ request_id, status_url: `https://queue.fal.run/demo/art/v2/requests/${request_id}/status` },
          { headers: { "x-litellm-response-cost": "0.125" } });
      }
      if (path.includes("/media-receipts/")) {
        return Response.json({ model, request_id, usd: 0.125, app: "demo/art/v2", step: f.prior().step });
      }
      return Response.json(path.endsWith("/status") ? { status: "COMPLETED" } : { seed: 17 });
    };
    const first = await f.claim();
    assert.equal((await f.claim(first.wakeAt)).state, "complete");
    assert.equal(requests[0], "/fal-submit/fal-ai/flux/schnell");
    const result = "/fal-requests/demo/art/v2/requests/" + request_id;
    assert.deepEqual(requests.slice(-2), [result + "/status", result]);
    assert.equal(JSON.stringify(f.prior()).includes("https:"), false);
  }
});


for (const [version, mode, settings, hold, charge] of [
  ["v2.6", "text", {}, 1.4, 0.7],
  ["v2.6", "text", { generate_audio: true }, 1.4, 0.7],
  ["v2.6", "text", { generate_audio: false }, 0.7, 0.35],
  ["v2.6", "image", { generate_audio: true, voice_ids: ["voice"] }, 3, 0.84],
  ["v2.6", "image", { generate_audio: false, voice_ids: ["voice"] }, 3, null],
  ["v2.5-turbo", "text", {}, 3, 0.35],
]) {
  test(`Kling ${version} ${mode} ${JSON.stringify(settings)} uses the sent settings on collection and after a wake`, async () => {
    const { falJob } = await import("../dist/fal-gateway.js");
    const { bookedIn } = await import("../dist/paid-calls.js");
    const { falLengthRules } = await import("../dist/fal-length-rule.js");
    const { readFileSync } = await import("node:fs");
    const docs = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
    const f = fixture();
    const endpoint = `fal-ai/kling-video/${version}/pro/${mode}-to-video`;
    const input = { duration: "abc", ...settings };
    const store = memorySessionStore();
    const open = async () => runCap({ sessions: store, capUsd: () => 5, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
    f.job.model = endpoint;
    f.job.input = async () => input;
    Object.assign(f.job.gateway, {
      prices: undefined, estimate: false, models: [endpoint],
      lengths: falLengthRules({ read: async (id) => docs[id] }),
      fetch: async (url, init) => {
        const headers = { "x-litellm-response-cost": "0" };
        if (new URL(url).pathname === "/fal-pricing") return Response.json({ prices: [{ endpoint_id: endpoint, unit: "seconds", unit_price: 0.07, currency: "USD" }] });
        if (init.method === "POST") return Response.json({ request_id }, { headers });
        if (url.endsWith("/status")) return Response.json({ status: "COMPLETED" });
        assert.ok(url.endsWith(request_id));
        return Response.json({ duration: 5 }, { headers: { ...headers, "x-fal-billable-units": "5" } });
      },
    });
    const expected = charge ?? hold;
    f.job.paid = await open();
    assert.equal((await f.claim()).state, "parked");
    assert.equal(f.job.paid.spentUsd(), hold);
    f.job.paid = await open();
    assert.equal((await f.claim(7000)).state, "complete");
    assert.equal(sessionSpendOf(await store.read(TOOL_SESSION)).spentUsd, expected);
    assert.equal((await store.read(TOOL_SESSION)).some((r) => r.kind === "runner.charge"), charge !== null);

    const sessions = memorySessionStore();
    const paid = await runCap({ sessions, capUsd: () => 5, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const answer = await bookedIn({ call: "render", paid }, () => falJob({ model: endpoint, input }, f.job.gateway));
    assert.ok(answer.ok);
    assert.equal(sessionSpendOf(await sessions.read(TOOL_SESSION)).spentUsd, expected);
  });
}

for (const [body, stated, expected, replyKind = "intact"] of [
  [{ usage: { cost: 0.125 } }, undefined, 0.125],
  [{ usage: { cost: 1.25 } }, undefined, 1.25],
  [{ usage: { cost: "0.125" } }, undefined, null],
  [{}, undefined, null],
  [{ usage: { cost: 0.125 } }, "0.4", 0.4],
  [{ usage: { cost: 0.9 } }, "0.42", 0.42, "cut"],
  [{ usage: { cost: 0.9 } }, undefined, 0.9, "cut"],
  [{ usage: { cost: 4.2 } }, undefined, 4.2, "cut"],
  [{ usage: { cost: "bad" } }, "0.42", 0.42, "cut"],
  [{ usage: { cost: "bad" } }, undefined, null, "cut"],
  [{ usage: { cost: 0.9 } }, undefined, 0.9, "lost"],
]) {
  test(`wake after ${replyKind} submit (${stated ?? "unknown"}) with ${JSON.stringify(body)} books once across claims`, async (t) => {
    const lines = [];
    t.mock.method(console, "error", (line) => lines.push(line.replace(/^at=\S+ /, "")));
    const f = fixture();
    const store = memorySessionStore();
    const cap = replyKind === "intact" ? 1 : 3;
    const open = async () => runCap({ sessions: store, capUsd: () => cap, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
    const gateway = f.job.gateway;
    delete gateway.prices;
    gateway.estimate = false;
    gateway.lengths = { sizeFor: async () => ({ why: "no default" }) };
    const fetch = gateway.fetch;
    gateway.fetch = async (url, init) => {
      if (new URL(url).pathname === "/fal-pricing") return Response.json({ prices: [], has_more: false });
      if (url.endsWith(request_id)) return Response.json(body, { headers: { "x-litellm-response-cost": "0", "x-fal-billable-units": "3" } });
      const reply = await fetch(url, init);
      if (url.includes("/media-receipts/")) return Response.json({ ...await reply.json(), usd: null });
      if (init.method !== "POST") return reply;
      if (replyKind === "lost") throw new Error("connection lost");
      if (replyKind === "cut") return new Response(new ReadableStream({ pull(c) { c.error(new Error("cut")); } }),
        { headers: stated ? { "x-litellm-response-cost": stated } : {} });
      if (!stated && !body.usage) reply.headers.delete("x-litellm-response-cost");
      else reply.headers.set("x-litellm-response-cost", stated ?? "0");
      return reply;
    };
    f.job.paid = await open();
    assert.equal((await f.claim()).state, "parked");
    assert.equal(f.job.paid.spentUsd(), stated ? Number(stated) : cap);
    assert.equal((await store.read(TOOL_SESSION)).find((e) => e.kind === "runner.turn").data.usd, stated ? Number(stated) : null);
    for (const at of [7000, 9500, 12000]) {
      f.job.paid = await open();
      assert.equal((await f.claim(at)).state, "complete");
      assert.ok(Math.abs(f.job.paid.spentUsd() - (expected ?? cap)) < 1e-12);
      body.usage = { cost: expected === null ? null : 9 };
    }
    const records = await store.read(TOOL_SESSION);
    assert.equal(sessionSpendOf(records).spentUsd, expected ?? cap);
    assert.equal(records.filter((e) => e.kind === "runner.turn").length, 1);
    const charges = records.filter((e) => e.kind === "runner.charge");
    assert.equal(charges.length, stated || expected === null ? 0 : 1);
    if (charges.length) assert.equal(charges[0].data.usd, expected);
    if (expected > cap) assert.ok(Math.abs(charges[0].data.overHoldUsd - (expected - cap)) < 1e-12);
    assert.equal(f.events.filter((e) => e === "submit").length, 1);
    assert.deepEqual(lines, [`event=fal_unpriced run=example route=gateway jobs=1 model=${model} reason=no_price_read read=not_listed`]);
  });
}

test("one admission and receipt, then each wake uses only the recorded request", async () => {
  const f = fixture();
  const first = await f.claim();
  assert.deepEqual(first, { state: "parked", wakeAt: 2100 });
  assert.deepEqual(f.events, ["stage", "intent", "admit", "submit", "settle", "receipt"]);
  assert.equal(f.prior().usd, 0.125);
  assert.equal(f.actions[0].call, "media-" + f.prior().step);
  assert.equal(f.actions[0].holdUsd, 0.25);
  assert.equal(f.actions[0].onModelKey, true);
  assert.deepEqual(f.actions[1], { id: f.actions[0].id, usd: 0.125 });
  assert.equal(JSON.stringify(f.prior()).includes("pine tree"), false);
  assert.deepEqual(await f.claim(2000), first);
  const second = await f.claim(first.wakeAt);
  assert.deepEqual(second, { state: "parked", wakeAt: 6100 });
  const done = await f.claim(second.wakeAt);
  assert.equal(done.state, "complete");
  assert.equal(done.receipt.usd, 0.125);
  assert.equal(done.receipt.request_id, request_id);
  assert.deepEqual(done.answer.result, { seed: 17 });
  assert.deepEqual(f.events.slice(6), ["status", "receipt", "status", "result"]);
  assert.equal(f.actions.length, 2);
});

test("a claim lost after POST reconciles before any other action, including file staging", async () => {
  const f = fixture();
  const commit = f.job.persist;
  f.job.persist = async (state) => {
    if (state.request_id) throw new Error("lost claim");
    await commit(state);
  };
  await assert.rejects(f.claim(), /lost claim/);
  f.job.persist = commit;
  await f.claim();
  assert.equal(f.prior().request_id, request_id);
  assert.equal((await f.claim(9000)).state, "complete");
  assert.deepEqual(f.events, ["stage", "intent", "admit", "submit", "settle", "lookup", "receipt", "status", "result"]);
});

test("a gateway that took the job but lost its reply can still return the receipt", async () => {
  const f = fixture();
  const send = f.job.gateway.fetch;
  f.job.gateway.fetch = async (...args) => {
    const response = await send(...args);
    if (args[1].method === "POST") throw new Error("interrupted");
    return response;
  };
  await f.claim();
  assert.equal(f.prior().request_id, request_id);
  assert.equal(f.actions.length, 2);
  assert.deepEqual(f.events.slice(-3), ["lookup", "settle", "receipt"]);
  assert.deepEqual(f.actions[1], { id: f.actions[0].id, usd: 0.125 });
});

test("a new process can finish the original tool turn before cut recovery, exactly once", async () => {
  const f = fixture();
  await f.claim();
  const prior = f.prior();
  const request = { kind: "runner.request", data: {
    turn: 1, model: "paid:fal", heldUsd: 0.25, paid: true, call: f.actions[0].call, on_model_key: true,
  } };
  const rows = [request];
  const writer = { key: "tools", read: async () => [...rows], append: async (added) => { rows.push(...added); }, sync: async () => {} };
  const { step, index, model, digest } = prior;
  await recoverMediaTurn(writer, f.job, { step, index, model, digest });
  await recoverMediaTurn(writer, f.job, prior);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].kind, "runner.turn");
  assert.equal(rows[1].data.turn, 1);
  assert.equal(rows[1].data.usd, 0.125);
  assert.equal(f.events.filter((e) => e === "lookup").length, 1);
});

test("temporary status and result failures retain one receipt through bounded retries", async () => {
  const f = fixture();
  await f.claim();
  const send = f.job.gateway.fetch;
  const failures = [429, 503];
  f.job.gateway.fetch = async (...args) => {
    if (failures.length) return new Response(null, { status: failures.shift() });
    return send(...args);
  };
  for (const at of [6500, 20000]) assert.equal((await f.claim(at)).state, "parked");
  assert.equal((await f.claim(50000)).state, "complete");
  assert.equal(f.actions.length, 2);
});

test("a missing or wrong receipt never permits another submit, including on a legacy gateway", async () => {
  for (const answer of [new Response(null, { status: 404 }), Response.json({ step: "other", request_id, model, usd: 0 }), new Response("x".repeat(3000))]) {
    const f = fixture();
    const requests = [];
    f.job.gateway.fetch = async (url, init) => {
      // fal's price, read before admission: none here, so the job is held at the operator's price.
      if (new URL(url).pathname === "/fal-pricing") return new Response(null, { status: 404 });
      requests.push(init.method);
      return init.method === "POST" ? new Response(null, { status: 503 }) : answer.clone();
    };
    await assert.rejects(f.claim(), /outcome unknown/);
    await assert.rejects(f.claim(), /outcome unknown/);
    assert.deepEqual(requests, ["POST", "GET", "GET"]);
  }
});

test("cancellation, failed staging and failed fencing prevent the admission", async () => {
  for (const change of [
    { signal: AbortSignal.abort() },
    { input: async () => { throw new Error("expired"); } },
    { persist: async () => { throw new Error("lost claim"); } },
    { gateway: { route: "direct" } },
  ]) {
    const f = fixture();
    Object.assign(f.job, change);
    await assert.rejects(f.claim());
    assert.equal(f.actions.length, 0);
    assert.equal(f.events.includes("submit"), false);
  }
});

test("an identical second paid call has its own admission and can be stopped at the cap", async () => {
  const f = fixture();
  await f.claim();
  const prior = f.prior();
  await f.claim(6500);
  const job = { ...f.job, index: 3 };
  job.paid.admit = async (fee) => {
    assert.notEqual(fee.call, f.actions[0].call);
    throw Object.assign(new Error("cap"), { code: "spend_cap_reached" });
  };
  await assert.rejects(driveMediaJob(job), /refused/);
  assert.notEqual(f.prior().step, prior.step);
  assert.equal(f.events.filter((x) => x === "submit").length, 1);
});

test("a changed program or another run cannot resume a receipt", async () => {
  const f = fixture();
  await f.claim();
  for (const change of [{ digest: "new" }, { model: "another" }, { runId: "other" }, { index: 1 }]) {
    await assert.rejects(driveMediaJob({ ...f.job, prior: f.prior(), ...change }), /diverged/);
  }
  assert.equal(f.events.length, 6);
});

test("fal safety on a durable submission logs the run once across wakes", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line.replace(/^at=\S+ /, "")));
  const f = fixture();
  f.job.input = async () => ({ prompt: "a pine tree", disable_safety_checker: true });
  const posts = [];
  const fetch = f.job.gateway.fetch;
  f.job.gateway.fetch = async (url, init) => {
    if (init.method !== "POST") return fetch(url, init);
    posts.push(JSON.parse(init.body));
    return Response.json({ request_id });
  };
  const first = await f.claim();
  assert.equal(first.state, "parked");
  assert.equal((await f.claim(7000)).state, "complete");
  assert.deepEqual(posts, [{ prompt: "a pine tree" }]);
  assert.deepEqual(lines, ["event=moderation_safety_override_stripped run=example endpoint=fal-ai/flux/schnell keys=disable_safety_checker"]);
});

test("a priced durable submit reconciled at an unknown cost is never booked $0 by a result with no price evidence", async () => {
  const f = fixture();
  const store = memorySessionStore();
  const open = async () => runCap({ sessions: store, capUsd: () => 1, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const send = f.job.gateway.fetch;
  f.job.gateway.fetch = async (url, init) => {
    const response = await send(url, init);
    if (init.method === "POST") throw new Error("interrupted");
    if (url.includes("/media-receipts/")) return Response.json({ ...await response.json(), usd: null });
    return response;
  };
  f.job.paid = await open();
  await f.claim();
  assert.equal((await store.read(TOOL_SESSION)).find((e) => e.kind === "runner.turn").data.usd, null, "reconciled at an unknown cost");
  const held = f.job.paid.spentUsd();
  assert.ok(held > 0, `its hold is counted: ${held}`);
  for (const at of [9000, 12000]) {
    f.job.paid = await open();
    await f.claim(at);
  }
  assert.deepEqual((await store.read(TOOL_SESSION)).filter((e) => e.kind === "runner.charge").map((e) => e.data.usd), [], "no $0 for a job priced at $0.25");
  assert.equal(f.job.paid.spentUsd(), held, "still unknown, counted at its hold");
});

// A durable step on the gateway whose status says COMPLETED, but whose result reads answer that the result is not ready
// yet: each parks the step, keeping its receipt open, and the result a later claim reads books it once. `reads`: how many
// not-ready answers come first (a durable step fails after 5 ordinary failed reads in a row, and pending ones are not
// failures). The submit states $0 (no price), so the result's 0.2 books it; the envelope's 0.98 never does.
const BIG = 4 * 1024 * 1024 + 1;
const NOT_READY = {
  "a 202 IN_PROGRESS": () => Response.json({ status: "IN_PROGRESS", usage: { cost: 0.98 } }, { status: 202 }),
  "an empty 202": () => new Response(null, { status: 202 }),
  "a 202 whose body is cut": () => new Response(new ReadableStream({ pull(c) { c.error(new Error("cut")); } }), { status: 202 }),
  "a 202 past the answer limit": () => new Response("a".repeat(BIG), { status: 202 }),
  "a 200 IN_PROGRESS envelope": () => Response.json({ status: "IN_PROGRESS", usage: { cost: 0.98 } }),
  "a 200 IN_QUEUE envelope": () => Response.json({ status: "IN_QUEUE", usage: { cost: 0.98 } }),
};
function notReadyStep(first, reads) {
  const f = fixture();
  const store = memorySessionStore();
  const open = async () => runCap({ sessions: store, capUsd: () => 1, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const g = f.job.gateway;
  delete g.prices;
  g.estimate = false;
  g.lengths = { sizeFor: async () => ({ why: "no default" }) };
  const send = g.fetch;
  let n = 0;
  g.fetch = async (url, init) => {
    if (new URL(url).pathname === "/fal-pricing") return Response.json({ prices: [], has_more: false });
    if (url.endsWith(request_id)) return n++ < reads ? first() : Response.json({ seed: 17, usage: { cost: n > reads + 1 ? 0.9 : 0.2 } });
    const answer = await send(url, init);
    return init.method === "POST" ? Response.json({ request_id }, { headers: { "x-litellm-response-cost": "0" } }) : answer;
  };
  return { f, store, open };
}
for (const [what, first] of Object.entries(NOT_READY)) {
  for (const reads of what.includes("envelope") || what.includes("limit") ? [1] : [1, 6]) {
    test(`a durable step whose result read is ${what} (${reads} in a row) parks, and a later claim books its result once, one submit`, async () => {
      const { f, store, open } = notReadyStep(first, reads);
      f.job.paid = await open();
      assert.equal((await f.claim()).state, "parked");
      const step = f.prior().step;
      assert.ok(step);
      let parked = { wakeAt: 7000 };
      for (let k = 0; k < reads; k++) {
        f.job.paid = await open();
        parked = await f.claim(parked.wakeAt);
        assert.equal(parked.state, "parked", `read ${k + 1}: no result yet, no failure`);
      }
      assert.equal(f.prior().step, step);
      assert.equal(f.job.paid.spentUsd(), 1, "still unknown, counted at its hold");
      assert.equal((await store.read(TOOL_SESSION)).filter((e) => e.kind === "runner.charge").length, 0);
      f.job.paid = await open();
      const done = await f.claim(parked.wakeAt);
      assert.equal(done.state, "complete");
      assert.equal(done.answer.result.seed, 17, "the result, not an envelope");
      f.job.paid = await open();
      await f.claim(parked.wakeAt + 5000);
      const records = await store.read(TOOL_SESSION);
      assert.deepEqual(records.filter((e) => e.kind === "runner.charge").map((e) => e.data.usd), [0.2], "once, at the result's cost");
      assert.equal(f.events.filter((e) => e === "submit").length, 1);
      assert.equal(sessionSpendOf(records).spentUsd, 0.2);
    });
  }
}

test("a durable step whose result is a 200 past the answer limit still fails: a size error, not a result not ready", async () => {
  const { f, open } = notReadyStep(() => new Response("a".repeat(BIG), { status: 200 }), 1);
  f.job.paid = await open();
  assert.equal((await f.claim()).state, "parked");
  f.job.paid = await open();
  await assert.rejects(f.claim(7000), /Media collection failed/);
});
