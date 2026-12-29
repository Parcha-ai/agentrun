// A fal job charged at its quote is lowered once to the units fal billed on every collect, the one made in the turn
// and one made later by its request id, through the real chain: the adapter loop, the runner, the store and the fal
// tool, against a fal fake whose queue timing the row sets and the tool's injected clock. Two pricing modes are rows:
// the operator's flat entry (whose receipt carries the rate from fal's quote read before admission) and fal's list
// price with no operator entry (an exact quote at submit). flux/schnell, 14142×14142 × 4: quoted 764 megapixels at
// $0.003, charged $2.292, and fal bills 16, so every collect books $0.048, once.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { falTool, FAL_PRICING_PATH } from "../dist/fal-gateway.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { SAMPLES } from "./fixtures/media-samples.mjs";

after(closeOpenSessions);
const FLUX = "fal-ai/flux/schnell";
const PIN = { prompt: "a lighthouse at dusk", image_size: { width: 14142, height: 14142 }, num_images: 4 };
const request_id = "00000000-0000-4000-8000-000000000001";
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
let bases = 0;
const PRICED = { flat: () => ({ prices: new Map([[FLUX, 0.35]]) }), exact: () => ({ prices: new Map() }) };

/** One run whose model calls fal once for PIN. `priced`: "flat" (the operator's $0.35 entry) or "exact" (fal's list
 *  price). `ready`: when fal's queue says the job completed, in seconds of the tool's clock (it waits 600 s at most in
 *  the turn). `collects`: how many times the turn collects the job by its request id after it went pending. */
async function falRun(t, { priced, ready, collects = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "fal-collect-later-"));
  const db = await stores({ runners: 1, time: () => Date.now() });
  await queue(db.server, "run-1");
  const requests = [];
  const calls = [];
  const answers = [];
  const prices = PRICED[priced]();
  const readyMs = ready * 1000;
  // Its own gateway, so no price read by another row is kept for it.
  const gateway = `https://gateway-${(bases += 1)}.invalid`;
  let now = 0;
  const spec = piAdapterSpec({ script: [{ call: "fal" }, { say: "done" }], tools: { fal: { name: "fal", run() { assert.fail(); } } }, hooks }, { requests });
  const createLoop = createAdapterLoop(async (claim, run) => {
    const base = await spec(claim, run);
    const deps = {
      runId: claim.runId, base: gateway, key: () => "fixture",
      models: [FLUX], prices, work: localWorkspace(dir), workspace: "original", now: () => now,
      wait: async () => { now = Math.min(readyMs, 600_000); },
      fetch: async (url, init = {}) => {
        const { method = "GET", signal } = init;
        signal?.throwIfAborted();
        calls.push({ method, url: String(url) });
        if (String(url).includes(FAL_PRICING_PATH)) return Response.json({ prices: [{ endpoint_id: FLUX, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false });
        if (method === "POST") return Response.json({ request_id }, { headers: { "x-litellm-response-cost": "2.292" } });
        if (String(url).endsWith("/status")) return Response.json({ status: now >= readyMs ? "COMPLETED" : "IN_PROGRESS" });
        return Response.json({ file: { content_type: "video/mp4", url: "https://v3.fal.media/files/out.mp4" } }, { headers: { "x-fal-billable-units": "16" } });
      },
      guard: { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(SAMPLES.mp4.bytes, { headers: { "content-type": "video/mp4" } }) },
    };
    const tool = falTool(() => deps, [FLUX], "gateway", prices, undefined, false, false, run.falDelivery);
    const call = async (_, context) => {
      const result = await tool.execute({ model: FLUX, input: PIN }, { callId: context.callId }, { abortSignal: context.signal });
      answers.push(result.details);
      for (let n = 0; n < collects && result.details?.pending; n++) {
        now = readyMs;
        answers.push((await tool.execute({ model: FLUX, request_id }, { callId: `collect-${n}` }, { abortSignal: context.signal })).details);
      }
      return { text: JSON.stringify(result.details) };
    };
    return { ...base, modelKey: { fresh: async () => {}, everHeld: () => true }, release: async () => {}, session: { ...base.session, tools: [{ ...base.session.tools[0], call }] } };
  }, { now: () => now });
  const runner = startRunner({ store: db.runners[0], createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 20 });
  t.after(async () => {
    await runner.close();
    await release(db);
    rmSync(dir, { recursive: true, force: true });
  });
  await until(async () => {
    const row = await db.server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
  }, "settled run", 40_000);
  const usage = await runUsageOverStore(db.server, "run-1");
  const lines = (usage?.lines ?? []).filter((l) => l.meter === "tools");
  const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".mp4")).length;
  return { lines, total: usage?.total?.usd ?? null, files, answers, posts: calls.filter((c) => c.method === "POST").length, reads: calls.filter((c) => c.url.includes(FAL_PRICING_PATH)).length };
}

for (const priced of ["flat", "exact"]) {
  test(`${priced}: a job collected in its turn is booked at the 16 units fal billed, $0.048`, async (t) => {
    const run = await falRun(t, { priced, ready: 599 });
    assert.equal(run.answers[0].ok, true, JSON.stringify(run.answers[0]));
    assert.equal(run.lines.length, 1);
    near(run.lines[0].usd, 0.048, "its line");
    near(run.total, 0.048, "the run's total");
    assert.equal(run.files, 1);
    assert.equal(run.posts, 1);
  });

  test(`${priced}: a job collected later by its request id, after it went pending, is lowered to $0.048 once`, async (t) => {
    const run = await falRun(t, { priced, ready: 601, collects: 1 });
    assert.equal(run.answers[0].pending, true, JSON.stringify(run.answers[0]));
    assert.equal(run.answers[1].ok, true, JSON.stringify(run.answers[1]));
    near(run.answers[1].usd, 0.048, "the collect's answer");
    assert.equal(run.lines.length, 1);
    near(run.lines[0].usd, 0.048, "its line");
    near(run.total, 0.048, "the run's total");
    assert.equal(run.files, 1);
    assert.equal(run.posts, 1, "one job made");
    assert.equal(run.reads, 1, "fal's price read once, before the job was admitted: none at collect");
  });

  test(`${priced}: collected twice later, it is lowered once and never again, down or up`, async (t) => {
    const run = await falRun(t, { priced, ready: 601, collects: 2 });
    near(run.answers[1].usd, 0.048, "the first collect");
    assert.equal(run.answers[2].ok, true, JSON.stringify(run.answers[2]));
    assert.ok(run.answers[2].usd === undefined || run.answers[2].usd === 0.048, `the second collect states no other figure than the one booked: ${run.answers[2].usd}`);
    assert.equal(run.lines.length, 1);
    near(run.total, 0.048, "the run's total");
    assert.equal(run.posts, 1);
  });
}
