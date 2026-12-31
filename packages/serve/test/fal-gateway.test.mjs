// fal on the model gateway (fal-gateway.ts): one fal job through the gateway at AGENT_MODEL_BASE_URL on the run's own
// model key, as a model request goes, or, on a server that names no gateway, on fal's own queue with its own FAL_KEY. The tool submits to the model's own route (<gateway>/fal-submit/<model>), polls its
// app's request routes (built from the model and the request id, never from the URLs fal answers), and saves each output
// into the run's folder through web_save's guard. It books the job once on the run's ledger at the agent's price for the
// model (tool_settings.fal.models), marked on the run's model key. The gateway is a recording fake; the files' host is a
// table network (no socket).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { FAL_ANSWER_MAX_BYTES, FAL_PRICING, FAL_QUEUE_DIRECT, FAL_TOOL, FAL_UNPRICED_HOLD_USD, falJob, falNoServerKey, falRouteOf, falToolOf } from "../dist/fal-gateway.js";
import { missingEnv, needsWords, toolOf } from "../dist/tools.js";
import { SAMPLES } from "./fixtures/media-samples.mjs";
import { layGatewayRunKey } from "../dist/runner/claim-secrets.js";
import { createAgent, getAgent } from "../dist/agents-store.js";
import { storeOn } from "./store-helpers.mjs";

const BASE = "https://gw.example";
const KEY = "sk-run-key-1";
const MODEL = "fal-ai/flux/schnell";
const MODELS = { [MODEL]: 0.003, "fal-ai/kling-video/v2.1/standard/text-to-video": 0.28 };
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff)]);
const CDN = "https://v3.fal.media/files/zebra/out-1.png";

/** A table network for the downloads: every name public, each URL from `answers`. */
function network(answers) {
  const dialled = [];
  return {
    dialled,
    guard: {
      lookup: async () => ["93.184.216.34"],
      fetchImpl: async (url, init) => {
        dialled.push({ url: url.href, headers: Object.fromEntries(new Headers(init?.headers ?? {})) });
        const answer = answers[url.href];
        return answer ? answer() : new Response("Not here.", { status: 404, headers: { "content-type": "text/plain" } });
      },
    },
  };
}
const png = () => network({ [CDN]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) });

/** A recording gateway: each request's method, URL, key, redirect mode and body; each route answered from `routes`. */
/** The gateway's answers by route. `calls`: every request but fal's price, which a job priced by the operator's flat
 *  entry reads before admission (fal-operator-quote-hold.test.mjs), kept apart in `reads`. */
function gateway(routes) {
  const calls = [];
  const reads = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers ?? {});
    (url.startsWith(`${BASE}/fal-pricing?`) ? reads : calls).push({ method: init.method ?? "GET", url, auth: headers.get("authorization"), redirect: init.redirect, body: init.body === undefined ? undefined : String(init.body) });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    if (!answer) return new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
    return answer();
  };
  return { calls, reads, fetch };
}
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** fal's answers for a job that completes with one image; its submit names URLs on another host, which are never used. */
const completes = (result = { images: [{ url: CDN, content_type: "image/png", width: 512, height: 512 }], seed: 7 }) => ({
  [`POST ${BASE}/fal-submit/${MODEL}`]: json({ request_id: REQ, status_url: `https://elsewhere.example/status/${REQ}`, response_url: `https://elsewhere.example/r/${REQ}`, cancel_url: `https://elsewhere.example/c/${REQ}` }),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: json(result),
});

/** A run ledger that records each admit and settle; `refuse` makes admit throw it. */
function ledger(refuse) {
  const admits = [];
  const settles = [];
  return {
    admits,
    settles,
    paid: {
      admit: async (request) => {
        admits.push(request);
        if (refuse) throw refuse;
        return {};
      },
      settle: async (id, usd, options) => void settles.push([id, usd, options?.givenBack === true]),
    },
  };
}

function work() {
  const dir = mkdtempSync(join(tmpdir(), "fal-gw-"));
  return { dir, ws: localWorkspace(dir) };
}
/** A job's deps: `models` given as {id: USD} is the agent's ids and the operator's prices of them (AGENT_FAL_PRICES), as a
 *  gateway server's config sets them; a list is the agent's ids alone. */
/** fal's OpenAPI as these tests read it: no default image size, so a job naming none is refused, and nothing is fetched
 *  (fal-default-image-size.test.mjs covers the default). */
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };
const deps = (over = {}) => {
  const models = over.models ?? MODELS;
  const ids = Array.isArray(models) ? models : Object.keys(models);
  const prices = over.prices ?? (Array.isArray(models) ? undefined : { prices: new Map(Object.entries(models)) });
  return { base: BASE, key: () => KEY, wait: async () => {}, lengths: NO_DEFAULT, ...over, models: ids, prices };
};
const run = (book, args, given) => bookedIn({ call: "call-1", paid: book.paid }, () => falJob(args, given));

test("one job: submitted on the run's key to the model's own route, polled on its app's routes, saved, booked once at the agent's price", async () => {
  const gw = gateway(completes());
  const net = png();
  const book = ledger();
  const { dir, ws } = work();
  const answer = await run(book, { model: MODEL, input: { prompt: "a zebra", num_images: 1 } }, deps({ fetch: gw.fetch, work: ws, guard: net.guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(gw.calls.map((c) => `${c.method} ${c.url}`), [
    `POST ${BASE}/fal-submit/${MODEL}`,
    `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`,
    `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`,
  ], "the gateway alone, on routes built from the model and the request id: never the URLs fal named");
  for (const call of gw.calls) {
    assert.equal(call.auth, `Bearer ${KEY}`, "each request carries the run's own key");
    assert.equal(call.redirect, "error", "a redirect is an error, never followed with the key");
  }
  assert.deepEqual(JSON.parse(gw.calls[0].body), { prompt: "a zebra", num_images: 1 }, "the input as given");
  assert.deepEqual(book.admits.map((a) => ({ holdUsd: a.holdUsd, chargedBy: a.chargedBy, tool: a.tool, onModelKey: a.onModelKey, call: a.call })), [{ holdUsd: 0.003, chargedBy: "fal", tool: FAL_TOOL, onModelKey: true, call: "call-1" }]);
  assert.deepEqual(book.settles.map(([, usd, back]) => [usd, back]), [[0.003, false]], "settled once, at the route's price, when the submit was taken");
  assert.equal(answer.request_id, REQ);
  assert.equal(answer.files.length, 1);
  const [file] = answer.files;
  assert.match(file.path, /^media\/.+\.png$/);
  assert.equal(file.content_type, "image/png");
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, file.path))), PNG);
  assert.deepEqual(net.dialled.map((d) => d.url), [CDN], "the output from fal's file host, through the public guard");
  assert.ok(!JSON.stringify(net.dialled).includes(KEY), "the key never goes to the file host");
  assert.ok(!JSON.stringify(answer).includes(KEY), "nor into the answer");
  assert.equal(answer.result.seed, 7, "fal's answer, for the model to read");
});

test("no model key of the run's own: refused in words, nothing sent, nothing booked, never a key of the server's", async () => {
  for (const key of [undefined, () => undefined, () => " "]) {
    const gw = gateway(completes());
    const book = ledger();
    const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ key, fetch: gw.fetch, work: work().ws, guard: png().guard }));
    assert.equal(answer.ok, false);
    assert.match(answer.refused, /model key/);
    assert.equal(gw.calls.length, 0);
    assert.equal(book.admits.length, 0);
  }
});

test("a model the agent prices no fal job for is refused unsent, naming the ones it does", async () => {
  for (const models of [MODELS, {}, undefined]) {
    const gw = gateway(completes());
    const book = ledger();
    const answer = await run(book, { model: "fal-ai/flux/dev", input: { prompt: "x" } }, deps({ models, fetch: gw.fetch, work: work().ws, guard: png().guard }));
    assert.equal(answer.ok, false);
    assert.match(answer.refused, /fal-ai\/flux\/dev/);
    if (models === MODELS) assert.match(answer.refused, /fal-ai\/flux\/schnell/, "names the agent's models");
    assert.equal(gw.calls.length, 0);
    assert.equal(book.admits.length, 0);
  }
});

test("a model id that could reach another route is refused unsent, even where the agent's table names it", async () => {
  const shapes = ["fal-ai/flux/schnell%2F..%2Fdev", "fal-ai/flux/schnell%2f%2e%2e%2fdev", "fal-ai/flux/../dev", "fal-ai/flux/./schnell", "fal-ai//flux", "fal-ai/flux/schnell/", "/fal-ai/flux/schnell", "fal-ai/flux/schnell?x=1", "fal-ai/flux/schnell#x", "fal-ai", "fal-ai/flux/requests/abc", "https://queue.fal.run/fal-ai/flux", "fal-ai/flux\\dev", "fal-ai/flux/schnell dev", ""];
  for (const model of shapes) {
    const gw = gateway(completes());
    const book = ledger();
    const answer = await run(book, { model, input: { prompt: "x" } }, deps({ models: { ...MODELS, [model]: 0.001 }, fetch: gw.fetch, work: work().ws, guard: png().guard }));
    assert.equal(answer.ok, false, model);
    assert.ok(answer.refused, `${model}: refused`);
    assert.equal(gw.calls.length, 0, `${model}: nothing sent`);
    assert.equal(book.admits.length, 0, `${model}: nothing booked`);
  }
});

for (const status of [400, 402, 422, 429]) test(`the gateway refuses the key for its spent budget (${status}): no job, nothing charged, in words, nothing more sent`, async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: json({ error: { message: "Budget has been exceeded! Current cost: 2.1, Max budget: 2.0", type: "budget_exceeded" } }, status) });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.match(answer.refused, /budget/);
  assert.equal(gw.calls.length, 1);
  assert.deepEqual(book.settles.map(([, usd]) => usd), [0], "a refused submit charged nothing");
});

test("fal refuses the input (a 4xx): nothing charged, fal's words given", async () => {
  const gw = gateway({ [`POST ${BASE}/fal-submit/${MODEL}`]: json({ detail: [{ loc: ["body", "prompt"], msg: "field required" }] }, 422) });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: {} }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /field required/);
  assert.deepEqual(book.settles.map(([, usd]) => usd), [0]);
});

test("a submit whose answer is lost is booked at its hold and never sent again", async () => {
  const gw = gateway({});
  const lost = async (input, init) => {
    await gw.fetch(input, init);
    throw new TypeError("fetch failed: socket hang up");
  };
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: lost, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /not sent again/);
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1, "one submit, never repeated");
  assert.deepEqual(book.settles.map(([, usd]) => usd), [null], "at its hold: it may have been charged");
});

test("the run's cap refuses the job: nothing sent, the cap's words", async () => {
  const gw = gateway(completes());
  const refusal = Object.assign(new Error("spend cap reached: this job would take the run past its $1.00"), { code: "spend_cap_reached", forGood: true });
  const book = ledger(refusal);
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.match(answer.refused, /spend cap/);
  assert.equal(gw.calls.length, 0);
});

test("no run ledger to book on: refused unsent", async () => {
  const gw = gateway(completes());
  const answer = await falJob({ model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.ok(answer.refused);
  assert.equal(gw.calls.length, 0);
});

test("a job collected by its request_id: polled and saved, never submitted again, nothing new booked", async () => {
  const gw = gateway(completes());
  const book = ledger();
  const answer = await run(book, { model: MODEL, request_id: REQ }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 0);
  assert.equal(book.admits.length, 0);
  assert.equal(answer.files.length, 1);
  for (const bad of ["../x", "4b9c/../../x", "a b", "%2e%2e", ""]) {
    const refused = await run(ledger(), { model: MODEL, request_id: bad }, deps({ fetch: gateway(completes()).fetch, work: work().ws, guard: png().guard }));
    assert.equal(refused.ok, false, bad);
  }
});

test("a job still running at the deadline answers its request_id to collect later, charged once", async () => {
  const gw = gateway({ ...completes(), [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "IN_PROGRESS" }) });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard, deadlineMs: 0 }));
  assert.equal(answer.ok, false);
  assert.equal(answer.pending, true);
  assert.equal(answer.request_id, REQ);
  assert.match(answer.words, /request_id/);
  assert.deepEqual(book.settles.map(([, usd]) => usd), [0.003]);
});

test("a job fal failed: its words, the submit's charge stands", async () => {
  const gw = gateway({ ...completes(), [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: json({ detail: "Internal error while generating" }, 500) });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, false);
  assert.equal(answer.request_id, REQ);
  assert.match(answer.error, /Internal error while generating/);
  assert.deepEqual(book.settles.map(([, usd]) => usd), [0.003]);
});

const PRIVATE_IP = "10.0.0.5"; // key-gate: denylist an address the public guard must refuse
test("an output the guard refuses is named, never fetched another way; the other outputs are saved", async () => {
  const other = `http://${PRIVATE_IP}/files/x.png`;
  const gw = gateway(completes({ images: [{ url: other, content_type: "image/png" }, { url: CDN, content_type: "image/png" }] }));
  const net = network({ [CDN]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) });
  net.guard.lookup = async (host) => (host === PRIVATE_IP ? [PRIVATE_IP] : ["93.184.216.34"]);
  const answer = await run(ledger(), { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: net.guard }));
  assert.equal(answer.files.length, 1);
  assert.equal(answer.unsaved.length, 1);
  assert.equal(answer.unsaved[0].url, other);
  assert.ok(!net.dialled.some((d) => d.url.includes(PRIVATE_IP)), "the private address is never dialled");
});

/** A binary glTF file's bytes: its 12-byte header (magic "glTF", version 2, length) and some of its body. */
const GLB = Uint8Array.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0, 0, 0, 0x4c, 0, 0, 0, ...Array.from({ length: 64 }, (_, i) => (i * 29) & 0xff)]);

test("images and .glb models save while JSON keeps its URL and is never written", async () => {
  const mesh = "https://v3.fal.media/files/zebra/model.glb";
  const data = "https://v3.fal.media/files/zebra/meta.json";
  const gw = gateway(completes({ images: [{ url: CDN, content_type: "image/png" }], model_mesh: { url: mesh, content_type: "model/gltf-binary" }, meta: { url: data, content_type: "application/json" } }));
  const net = network({ [CDN]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }), [mesh]: () => new Response(GLB, { status: 200, headers: { "content-type": "model/gltf-binary" } }) });
  const answer = await run(ledger(), { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: net.guard }));
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.files.map((f) => f.content_type).sort(), ["image/png", "model/gltf-binary"]);
  assert.ok(answer.files.some((f) => f.path.endsWith(".glb") && f.bytes === GLB.length), "the mesh saved whole, as .glb");
  assert.deepEqual(answer.unsaved.map((u) => u.url), [data]);
  assert.match(answer.unsaved[0].refused, /\.glb.*\.fbx.*\.obj.*\.stl.*\.ply.*\.usdz.*\.gltf.*\.mtl.*\.bvh/);
  assert.deepEqual(net.dialled.map((d) => d.url).sort(), [CDN, mesh].sort(), "the JSON is never downloaded");
});

test("an output fal calls a .glb whose bytes are not binary glTF is refused unsaved, and the rest still save", async () => {
  const mesh = "https://v3.fal.media/files/zebra/model.glb";
  const gw = gateway(completes({ images: [{ url: CDN, content_type: "image/png" }], model_mesh: { url: mesh, content_type: "model/gltf-binary" } }));
  const net = network({ [CDN]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }), [mesh]: () => new Response("<html>not a mesh</html>", { status: 200, headers: { "content-type": "model/gltf-binary" } }) });
  const answer = await run(ledger(), { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: net.guard }));
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.files.map((f) => f.content_type), ["image/png"]);
  assert.equal(answer.unsaved.length, 1);
  assert.match(answer.unsaved[0].refused, /bytes are not model\/gltf-binary/);
});

test("an output whose URL does not parse is named unsaved: the answer keeps its request_id and the outputs saved before it", async () => {
  const gw = gateway(completes({ images: [{ url: CDN, content_type: "image/png" }, { url: "https://[", file_name: "image.png" }] }));
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.request_id, REQ);
  assert.equal(answer.files.length, 1, "the parseable output is saved");
  assert.equal(answer.unsaved.length, 1);
  assert.equal(answer.unsaved[0].url, "https://[");
  assert.ok(answer.unsaved[0].error || answer.unsaved[0].refused, "named, with why");
});

test("collecting a job again keeps the outputs an earlier collection saved and saves the rest, under the job's whole id", async () => {
  const second = "https://v3.fal.media/files/zebra/out-2.png";
  const result = { images: [{ url: CDN, content_type: "image/png" }, { url: second, content_type: "image/png" }] };
  const { dir, ws } = work();
  // The first collection saves one output; the other's host is down.
  const first = await run(ledger(), { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gateway(completes(result)).fetch, work: ws, guard: png().guard }));
  assert.deepEqual(first.files.map((f) => f.path), [`media/fal-${REQ}-1.png`]);
  assert.equal(first.unsaved.length, 1);
  const both = network({ [CDN]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }), [second]: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) });
  const again = await run(ledger(), { model: MODEL, request_id: REQ }, deps({ fetch: gateway(completes(result)).fetch, work: ws, guard: both.guard }));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(again.files.map((f) => [f.path, f.kept === true]), [[`media/fal-${REQ}-1.png`, true], [`media/fal-${REQ}-2.png`, false]]);
  assert.equal(again.unsaved, undefined, "nothing refused as already there");
  assert.deepEqual(both.dialled.map((d) => d.url), [second], "the kept output is not fetched again");
  assert.equal(again.files[0].bytes, PNG.length);
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, again.files[1].path))), PNG);
});

test("a gateway answer past the most the tool reads is never read whole: the job's id and words, the charge as it stands", async () => {
  const huge = "x".repeat(FAL_ANSWER_MAX_BYTES + 1);
  // Declared too large: refused from its length. Undeclared: cut while it is read.
  for (const declared of [true, false]) {
    const answerOf = () => {
      const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(`{"images":[],"pad":"${huge}"}`)); controller.close(); } });
      return new Response(body, { status: 200, headers: { "content-type": "application/json", ...(declared ? { "content-length": String(huge.length + 30) } : {}) } });
    };
    const gw = gateway({ ...completes(), [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: answerOf });
    const book = ledger();
    const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard }));
    assert.equal(answer.ok, false);
    assert.equal(answer.request_id, REQ, "the job's id, to find it by");
    assert.match(answer.error, /MiB/);
    assert.ok(JSON.stringify(answer).length < 2_000, "none of it in the answer");
    assert.deepEqual(book.settles.map(([, usd]) => usd), [0.003], "the submit's charge stands");
  }
});


// Direct mode: a self-hosted server that names no model gateway runs the same job straight on fal's queue on its own fal
// key (FAL_KEY), as fal names it. A server that names a gateway (every hosted one) never reads that key.
const FAL_KEY = "fal-server-key-1";
const DIRECT = FAL_QUEUE_DIRECT;
/** fal's pricing API's answer for the model: flux/schnell at $0.003 a megapixel, as fal's get_pricing states it. */
const PRICING = `${FAL_PRICING}?endpoint_id=${encodeURIComponent(MODEL)}`;
const priceList = (status = 200) => json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false }, status);
const completesDirect = (pricing = priceList()) => ({
  [`GET ${PRICING}`]: pricing,
  [`POST ${DIRECT}/${MODEL}`]: json({ request_id: REQ, status_url: `https://elsewhere.example/status/${REQ}` }),
  [`GET ${DIRECT}/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${DIRECT}/fal-ai/flux/requests/${REQ}`]: json({ images: [{ url: CDN, content_type: "image/png" }], seed: 7 }),
});
/** A flux/schnell input fal can price: its size and count named. */
const SIZED = { prompt: "a zebra", image_size: "square_hd", num_images: 1 };
const near = (actual, expected) => typeof actual === "number" && Math.abs(actual - expected) < 1e-9;

test("direct: one job on fal's own queue with the server's fal key, priced from its input at fal's list price, booked as a tool's paid step, never on the run's model key", async () => {
  const fal = gateway(completesDirect());
  const net = png();
  const book = ledger();
  // 1536x1024, not SIZED's square_hd: square_hd is one fal megapixel, $0.003, the same as the agent's price for one
  // job, so this size (1.5 fal megapixels, billed as 2) keeps fal's price and the agent's apart.
  const answer = await run(book, { model: MODEL, input: { ...SIZED, image_size: { width: 1536, height: 1024 } } }, deps({ route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: net.guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(fal.calls.map((c) => `${c.method} ${c.url}`), [
    `GET ${PRICING}`,
    `POST ${DIRECT}/${MODEL}`,
    `GET ${DIRECT}/fal-ai/flux/requests/${REQ}/status`,
    `GET ${DIRECT}/fal-ai/flux/requests/${REQ}`,
  ], "fal's price for the model, then its own model, status and result routes, built from the model and the request id");
  for (const call of fal.calls) {
    assert.equal(call.auth, `Key ${FAL_KEY}`, "fal's key as fal names it");
    assert.equal(call.redirect, "error");
  }
  // 1536x1024 is 1.5 of fal's megapixels (1024x1024 pixels), billed as 2 (fal-price.ts): $0.006, not the agent's
  // $0.003 for one job.
  assert.deepEqual(book.admits.map((a) => ({ chargedBy: a.chargedBy, tool: a.tool, onModelKey: a.onModelKey === true })), [{ chargedBy: "fal", tool: FAL_TOOL, onModelKey: false }], "the run's tools_usd counts it: no gateway bills a model key for it");
  assert.ok(near(book.admits[0].holdUsd, 0.006), `held at fal's price for its input: ${book.admits[0].holdUsd}`);
  assert.match(book.admits[0].basis, /fal's price for fal-ai\/flux\/schnell: \$0\.003 per megapixel/);
  assert.ok(book.settles.length === 1 && near(book.settles[0][1], 0.006), JSON.stringify(book.settles));
  assert.ok(!JSON.stringify(net.dialled).includes(FAL_KEY), "the key never goes to the file host");
  assert.ok(!JSON.stringify(answer).includes(FAL_KEY), "nor into the answer");
});

test("direct, on a run never to be raised: a job its fal allowance has no room for is answered in words that name no raise, nothing sent, nothing paused; without raises it pauses as before", async () => {
  const step = { name: `fal ${MODEL}`, holdUsd: 0.003, basis: `this agent's price for one ${MODEL} job, made on this server's own fal key` };
  const room = () =>
    Object.assign(new Error(`spend_cap_reached: Not sent: fal's allowance has $0 left, and the next step, ${step.name}, could cost up to $0.003 (${step.basis}). Raise the cap to at least $0.01 to continue.`), {
      code: "spend_cap_reached",
      forGood: false,
      spentUsd: 0,
      figures: { spentUsd: 0, heldUsd: 0, needsUsd: 0.003, leastCapUsd: 0.01, step, allowance: { provider: "fal", allowanceLeftUsd: 0, poolLeftUsd: 0 } },
    });
  const tries = [];
  for (const raises of ["never", undefined]) {
    const fal = gateway(completesDirect());
    const book = ledger(room());
    let paused = 0;
    const answer = await bookedIn({ call: "call-1", paid: book.paid, pause: async () => void paused++, ...(raises ? { raises } : {}) }, () =>
      falJob({ model: MODEL, input: SIZED }, deps({ route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: png().guard })),
    );
    assert.deepEqual(fal.calls.map((c) => `${c.method} ${c.url}`), [`GET ${PRICING}`], "fal's price read, no job sent");
    assert.deepEqual(book.admits.map((a) => [a.chargedBy, a.onModelKey === true]), [["fal", false]], "held as fal's own paid step, the allowance's provider");
    tries.push({ raises, ok: answer.ok, refused: answer.refused, paused });
  }
  const [never, before] = tries;
  assert.equal(never.ok, false);
  assert.match(never.refused, new RegExp(`Nothing was sent or charged, and this run's budget will not be raised: go on without fal ${MODEL.replaceAll("/", "\\/")}\\.$`), never.refused);
  assert.equal(never.paused, 0);
  assert.equal(before.ok, false);
  assert.doesNotMatch(before.refused ?? "", /will not be raised/);
  assert.equal(before.paused, 1, "without raises the run pauses for a raise, as before");
});

test("direct: a job its input asks more of is held at what fal bills for it, never at the agent's one price per job", async () => {
  // Two square_hd images: 1 megapixel each (1024x1024, fal's megapixel) at $0.003, $0.006 (fal-meter.test.mjs prices
  // the same job the same).
  const fal = gateway(completesDirect());
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { ...SIZED, num_images: 2 } }, deps({ route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(near(book.admits[0]?.holdUsd, 0.006), `held at $0.006: ${book.admits[0]?.holdUsd}`);
  assert.ok(near(book.settles[0]?.[1], 0.006), "booked at it");
});

test("direct: unknown units send one job and record unknown cost on the server's own key", async () => {
  const fal = gateway(completesDirect());
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "a zebra" } }, deps({ route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: png().guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(fal.calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(book.admits.length, 1);
  assert.ok(!book.admits[0].onModelKey);
  assert.equal(book.settles[0][1], null);
  assert.match(book.admits[0].basis, /image_size/);
  assert.ok(!book.admits[0].basis.includes(FAL_KEY));
  assert.equal(answer.usd, undefined);
});

test("direct: no USD price still sends the job once and records unknown cost", async () => {
  for (const pricing of [priceList(500), json({ prices: [] }), json({ prices: [{ endpoint_id: MODEL, unit_price: 0, unit: "megapixels", currency: "USD" }] })]) {
    const fal = gateway(completesDirect(pricing));
    const book = ledger();
    const answer = await run(book, { model: MODEL, input: SIZED }, deps({ route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: png().guard }));
    assert.ok(answer.ok);
    assert.equal(fal.calls.filter((c) => c.method === "POST").length, 1);
    assert.equal(answer.usd, undefined);
    assert.equal(book.admits.length, 1);
  }
});

test("direct: a job fal bills by its input media's length is priced from that media on fal's own storage, read through the job's download guard; media elsewhere or unreadable leaves it unpriced", async () => {
  // speech-to-text at $0.03 a minute of its audio (fal-meter.test.mjs prices the same job the same). Its page states no
  // fractional or per-second billing, so the 2 s WAV is held as a whole minute: $0.03.
  const STT = "fal-ai/elevenlabs/speech-to-text";
  const VOICE = "https://v3.fal.media/files/voice.wav";
  const routes = {
    [`GET ${FAL_PRICING}?endpoint_id=${encodeURIComponent(STT)}`]: json({ prices: [{ endpoint_id: STT, unit_price: 0.03, unit: "minutes", currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${DIRECT}/${STT}`]: json({ request_id: REQ }),
    [`GET ${DIRECT}/fal-ai/elevenlabs/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${DIRECT}/fal-ai/elevenlabs/requests/${REQ}`]: json({ text: "hello" }),
  };
  const fal = gateway(routes);
  const net = network({ [VOICE]: () => new Response(SAMPLES.wav.bytes, { status: 200, headers: { "content-type": "audio/wav" } }) });
  const book = ledger();
  const answer = await run(book, { model: STT, input: { audio_url: VOICE } }, deps({ models: { ...MODELS, [STT]: 0.01 }, route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: fal.fetch, work: work().ws, guard: net.guard }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(net.dialled.map((d) => d.url), [VOICE], "the audio read through the public guard, before the job");
  assert.ok(!JSON.stringify(net.dialled).includes(FAL_KEY), "the server's fal key never goes to the media's host");
  assert.ok(near(book.admits[0]?.holdUsd, 0.03), `held at 2 s of audio, a whole minute: ${book.admits[0]?.holdUsd}`);
  assert.ok(near(book.settles[0]?.[1], 0.03), "booked at it");

  // An MP3 whose Info header states 1 frame, uploaded to fal.media: whoever sends the job made the file, so its length
  // is the 86 frames of 36 ms it plays, never the count its header states.
  const forged = Uint8Array.from(SAMPLES.mp3Info.bytes);
  const info = forged.findIndex((_, at) => String.fromCharCode(...forged.subarray(at, at + 4)) === "Info");
  new DataView(forged.buffer).setUint32(info + 8, 1);
  const FORGED = "https://v3.fal.media/files/forged.mp3";
  const played = ledger();
  const short = await run(played, { model: STT, input: { audio_url: FORGED } }, deps({ models: { ...MODELS, [STT]: 0.01 }, route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: gateway(routes).fetch, work: work().ws, guard: network({ [FORGED]: () => new Response(forged, { status: 200, headers: { "content-type": "audio/mpeg" } }) }).guard }));
  assert.equal(short.ok, true, JSON.stringify(short));
  assert.ok(near(played.admits[0]?.holdUsd, 0.03), `held at the 3.096 s it plays, a whole minute: ${played.admits[0]?.holdUsd}`);
  assert.match(played.admits[0]?.basis ?? "", /its input media's length, 3\.096 s read before the call/, "the frames it plays, not the 1 its header states");

  // A file whose length only its header states (an mp4's movie header): unpriced.
  const CLIP = "https://v3.fal.media/files/clip.mp4";
  const iso = gateway(routes);
  const clip = await run(ledger(), { model: STT, input: { audio_url: CLIP } }, deps({ models: { ...MODELS, [STT]: 0.01 }, route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: iso.fetch, work: work().ws, guard: network({ [CLIP]: () => new Response(SAMPLES.mp4.bytes, { status: 200, headers: { "content-type": "video/mp4" } }) }).guard }));
  assert.ok(clip.ok);
  assert.equal(clip.usd, undefined);
  assert.equal(iso.calls.filter((c) => c.method === "POST").length, 1);

  // Audio that isn't there: its length can't be read.
  const lost = gateway(routes);
  const missing = await run(ledger(), { model: STT, input: { audio_url: "https://v3.fal.media/files/gone.wav" } }, deps({ models: { ...MODELS, [STT]: 0.01 }, route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: lost.fetch, work: work().ws, guard: network({}).guard }));
  assert.ok(missing.ok);
  assert.equal(missing.usd, undefined);
  assert.equal(lost.calls.filter((c) => c.method === "POST").length, 1);

  // Audio on a host of the caller's choosing: it could be read short here and fetched long by fal, on this server's key.
  // The pricer never reads it. The job still goes to fal.
  for (const audio_url of ["https://media.example/voice.wav", "https://fal.media.example/voice.wav", "http://v3.fal.media/files/voice.wav", "https://V3.FAL.MEDIA/files/voice.wav"]) {
    const off = gateway(routes);
    const elsewhere = network({ [audio_url]: () => new Response(SAMPLES.wav.bytes, { status: 200, headers: { "content-type": "audio/wav" } }) });
    const book = ledger();
    const answer = await run(book, { model: STT, input: { audio_url } }, deps({ models: { ...MODELS, [STT]: 0.01 }, route: "direct", base: DIRECT, key: () => FAL_KEY, fetch: off.fetch, work: work().ws, guard: elsewhere.guard }));
    assert.ok(answer.ok, audio_url);
    assert.equal(answer.usd, undefined);
    assert.deepEqual(elsewhere.dialled, [], `${audio_url} never read`);
    assert.equal(off.calls.filter((c) => c.method === "POST").length, 1);
    assert.equal(book.admits.length, 1);
  }
});

test("direct with no fal key of the server's: refused in words, nothing sent, nothing booked", async () => {
  for (const key of [undefined, () => undefined, () => " "]) {
    const fal = gateway(completesDirect());
    const book = ledger();
    const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ route: "direct", base: DIRECT, key, fetch: fal.fetch, work: work().ws, guard: png().guard }));
    assert.deepEqual([answer.ok, answer.refused], [false, falNoServerKey]);
    assert.equal(fal.calls.length, 0);
    assert.equal(book.admits.length, 0);
  }
});

test("a server that names a model gateway reaches fal through it alone: never on FAL_KEY, not even where the gateway's name is not one a key may go to", () => {
  const hosted = falRouteOf({ AGENT_MODEL_BASE_URL: "https://gw.example/v1", FAL_KEY });
  assert.deepEqual([hosted.route, hosted.base], ["gateway", "https://gw.example"]);
  assert.notEqual(hosted.key?.(), FAL_KEY, "the run's model key reader, never the server's fal key");
  const broken = falRouteOf({ AGENT_MODEL_BASE_URL: "ftp://gw.example", FAL_KEY });
  assert.deepEqual([broken.route, broken.base], ["gateway", undefined], "each job refused unsent: no fall back to fal directly");
  const own = falRouteOf({ FAL_KEY: ` ${FAL_KEY} ` });
  assert.deepEqual([own.route, own.base, own.key()], ["direct", DIRECT, FAL_KEY]);
  assert.equal(falRouteOf({}), undefined);
  assert.equal(falRouteOf({ FAL_KEY: " " }), undefined);
});

test("the tool runs on a gateway or on a fal key: either is enough, and with neither both are named, each in its own words, joined by or", () => {
  const fal = toolOf(FAL_TOOL);
  assert.deepEqual(missingEnv(fal, { AGENT_MODEL_BASE_URL: "https://gw.example" }), []);
  assert.deepEqual(missingEnv(fal, { FAL_KEY }), []);
  const missing = missingEnv(fal, {});
  assert.deepEqual(missing, ["AGENT_MODEL_BASE_URL", "FAL_KEY"]);
  assert.equal(needsWords(fal, missing), "AGENT_MODEL_BASE_URL, set where the server starts; or a fal key: save one in Settings → API Keys (or set FAL_KEY where the server starts)");
});

test("the bound tool tells the model how its server reaches fal", () => {
  const bound = (env) => falToolOf({ env, toolSettings: { fal: { models: MODELS } } }, () => work().ws, async () => ({})).description;
  assert.match(bound({ FAL_KEY }), /with this server's own fal key/);
  assert.match(bound({ AGENT_MODEL_BASE_URL: "https://gw.example", FAL_KEY }), /model gateway, on the run's own model key/);
});

// The price of a job on the gateway is the operator's (AGENT_FAL_PRICES, the server's own config), never the agent's: an
// agent names the models its tool may use, and a price written beside one (the old {id: price} shape) is read as its id.
/** The fal tool as a run binds it on the gateway: `models` the agent's setting, `prices` the operator's, the run's key laid. */
async function boundJob(models, prices, args = { model: MODEL, input: { prompt: "a zebra" } }) {
  const env = { AGENT_MODEL_BASE_URL: BASE, ...(prices === undefined ? {} : { AGENT_FAL_PRICES: typeof prices === "string" ? prices : JSON.stringify(prices) }) };
  layGatewayRunKey(env, { origin: BASE, key: () => KEY });
  const tool = falToolOf({ env, where: { ref: { id: "model-run" } }, toolSettings: { fal: { models } } }, () => work().ws, async () => png().guard);
  const gw = gateway(completes());
  const book = ledger();
  const was = globalThis.fetch;
  globalThis.fetch = gw.fetch;
  try {
    const out = await bookedIn({ call: "call-1", paid: book.paid }, () => tool.execute(args, undefined, {}));
    return { answer: out.details, book, gw, tool };
  } finally {
    globalThis.fetch = was;
  }
}

test("gateway: a job is held and booked at the operator's price for its model; an agent's $0 beside the id never reaches the hold", async () => {
  const { answer, book } = await boundJob({ [MODEL]: 0 }, { [MODEL]: 0.003 });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(book.admits.length, 1);
  assert.ok(near(book.admits[0].holdUsd, 0.003), `held at the operator's price: ${book.admits[0].holdUsd}`);
  assert.match(book.admits[0].basis, /the operator's price for one fal-ai\/flux\/schnell job \(AGENT_FAL_PRICES\)/);
  assert.ok(book.settles.length === 1 && near(book.settles[0][1], 0.003), JSON.stringify(book.settles));
});

test("gateway: an operator price list that does not read refuses every job unsent, nothing booked", async () => {
  const { answer, book, gw } = await boundJob([MODEL], "{not json");
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.match(answer.refused, /^refused: this server's price list for fal jobs does not read \(AGENT_FAL_PRICES is not JSON/);
  assert.equal(gw.calls.length, 0, "nothing sent");
  assert.equal(book.admits.length, 0, "nothing booked");
});

test("gateway: a model the operator prices no job of (none set, or a list without it) is priced at fal's price, read through the gateway; one it can't price is sent at the unpriced hold, never refused", async () => {
  for (const prices of [undefined, { "fal-ai/flux/dev": 0.025 }]) {
    // This gateway serves no price for the model: the read fails, and the job is sent all the same, held at the unpriced
    // hold and booked at the gateway's stated charge (none here: its submit answers 404, which makes no job).
    const { book, gw } = await boundJob([MODEL], prices);
    assert.ok(gw.calls.some((call) => call.method === "POST" && call.url.includes("/fal-submit/")), JSON.stringify(gw.calls));
    assert.equal(book.admits.length, 1, "held once");
    assert.equal(book.admits[0].holdUsd, FAL_UNPRICED_HOLD_USD);
    assert.match(book.admits[0].basis, /^fal's price for this fal-ai\/flux\/schnell job could not be worked out here/);
  }
});

test("gateway: a model the agent does not list that fal's catalog does not have is refused unsent, whatever the operator prices", async () => {
  // The bound tool looks the model up in fal's catalog (falFind); this fetch answers that lookup 404, so fal has none.
  const { answer, gw, book } = await boundJob(["fal-ai/flux/dev"], { [MODEL]: 0.003, "fal-ai/flux/dev": 0.025 });
  assert.match(answer.refused, /^refused: fal-ai\/flux\/schnell is not one of this agent's fal models, and fal's catalog has no such model\. Search fal's catalog \(\{ search \}\) for a model this server can price\. Nothing was sent\.$/);
  assert.ok(gw.calls.every((call) => call.method === "GET" && call.url.startsWith("https://api.fal.ai/v1/models?")), "only the catalog lookup");
  assert.equal(book.admits.length, 0);
});

test("gateway: a job made before is collected by its request_id with no operator price for its model: collecting submits and charges nothing", async () => {
  const { answer, book, gw } = await boundJob([MODEL], {}, { model: MODEL, request_id: REQ });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(book.admits.length, 0, "nothing booked");
  assert.ok(gw.calls.every((call) => call.method === "GET"), "polled and read, never submitted");
});

test("a caller passing models as anything but a list of ids gets a refusal, never a throw, and nothing is sent", async () => {
  for (const models of [{ [MODEL]: 0.01 }, "fal-ai/flux", null, 7]) {
    const gw = gateway(completes());
    const answer = await falJob({ model: MODEL, input: { prompt: "a zebra" } }, { base: BASE, key: () => KEY, wait: async () => {}, fetch: gw.fetch, models, prices: { prices: new Map([[MODEL, 0.01]]) } });
    assert.equal(answer.ok, false, JSON.stringify(models));
    assert.match(answer.refused, /this agent lists no fal models .* Nothing was sent\./);
    assert.equal(gw.calls.length, 0, "nothing sent");
  }
});

// only_listed (an agent's own, tool_settings.fal.only_listed): its fal tool makes jobs on its listed models alone, on
// the gateway too, where a model it does not list would otherwise be looked up in fal's catalog and made. A package that
// promises one cheap model (a starter held to FLUX.1 schnell) keeps that promise on a hosted server.
test("gateway, only_listed: a model the agent does not list is refused unsent, fal's catalog never asked, nothing booked; a listed one still makes its job", async () => {
  const env = { AGENT_MODEL_BASE_URL: BASE, AGENT_FAL_PRICES: JSON.stringify({ [MODEL]: 0.003, "fal-ai/flux/dev": 0.025 }) };
  layGatewayRunKey(env, { origin: BASE, key: () => KEY });
  const bound = (settings) => falToolOf({ env, toolSettings: { fal: settings } }, () => work().ws, async () => png().guard);
  const callWith = async (tool, args) => {
    const gw = gateway(completes());
    const book = ledger();
    const was = globalThis.fetch;
    globalThis.fetch = gw.fetch;
    try {
      const out = await bookedIn({ call: "call-1", paid: book.paid }, () => tool.execute(args, undefined, {}));
      return { answer: out.details, book, gw };
    } finally {
      globalThis.fetch = was;
    }
  };
  const strict = bound({ models: ["fal-ai/flux/dev"], only_listed: true });
  for (const args of [{ model: MODEL, input: { prompt: "a zebra" } }, { model: MODEL, request_id: REQ }]) {
    const { answer, book, gw } = await callWith(strict, args);
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.equal(answer.refused, `refused: ${MODEL} is not one of this agent's fal models: fal-ai/flux/dev. Nothing was sent.`);
    assert.equal(gw.calls.length, 0, "nothing sent, the catalog never asked");
    assert.equal(book.admits.length, 0, "nothing booked");
  }
  assert.match(strict.description, /only these models/);
  const listed = await callWith(bound({ models: [MODEL], only_listed: true }), { model: MODEL, input: { prompt: "a zebra" } });
  assert.equal(listed.answer.ok, true, JSON.stringify(listed.answer));
  assert.equal(listed.book.admits.length, 1);
});

// The run's host binds fal on the revision body's tool settings (adapter-run-spec.ts, cli-run-spec.ts: body.toolSettings),
// so only_listed holds only where the save keeps it: an agent saved through the store, read back, still refuses a model it
// does not list on the gateway, its fal tool never asking fal's catalog.
test("gateway, only_listed saved on an agent: the stored revision's settings still hold its fal tool to its listed models", async (t) => {
  const { store } = await storeOn(t);
  await createAgent(store, { definition: { id: "held", name: "Held", instructions: "Make it.", tools: ["read", FAL_TOOL], tool_settings: { fal: { models: ["fal-ai/flux/dev"], only_listed: true } } } });
  const read = await getAgent(store, "held");
  const env = { AGENT_MODEL_BASE_URL: BASE, AGENT_FAL_PRICES: JSON.stringify({ [MODEL]: 0.003, "fal-ai/flux/dev": 0.025 }) };
  layGatewayRunKey(env, { origin: BASE, key: () => KEY });
  const tool = falToolOf({ env, toolSettings: read.revision.body.toolSettings }, () => work().ws, async () => png().guard);
  const gw = gateway(completes());
  const book = ledger();
  const was = globalThis.fetch;
  globalThis.fetch = gw.fetch;
  let answer;
  try {
    answer = (await bookedIn({ call: "call-1", paid: book.paid }, () => tool.execute({ model: MODEL, input: { prompt: "a zebra" } }, undefined, {}))).details;
  } finally {
    globalThis.fetch = was;
  }
  assert.equal(answer.refused, `refused: ${MODEL} is not one of this agent's fal models: fal-ai/flux/dev. Nothing was sent.`, JSON.stringify(answer));
  assert.equal(gw.calls.length, 0, "nothing sent, the catalog never asked");
  assert.equal(book.admits.length, 0, "nothing booked");
  assert.match(tool.description, /only these models/);
});

test("fal safety on the bound gateway tool changes the posted input and logs the run", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line.replace(/^at=\S+ /, "")));
  const input = Object.freeze({ ...SIZED, enable_safety_checker: false, disable_safety_checker: true });
  const { gw, answer } = await boundJob([MODEL], { [MODEL]: 0.003 }, { model: MODEL, input });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.calls.find((call) => call.method === "POST").body, JSON.stringify({ ...SIZED, enable_safety_checker: true }));
  assert.deepEqual(lines, ["event=moderation_safety_override_stripped run=model-run endpoint=fal-ai/flux/schnell keys=enable_safety_checker,disable_safety_checker"]);
  assert.doesNotMatch(JSON.stringify(answer), /safety/);
});

test("fal safety on the direct queue checks and prices the same input it posts", async () => {
  const fal = gateway(completesDirect());
  const book = ledger();
  const input = { ...SIZED, safety_filter_level: "none", safety_tolerance: 5 };
  const inputs = async () => ({ fields: [...Object.keys(SIZED), "safety_tolerance"].map((name) => ({ name, required: true })) });
  const answer = await run(book, { model: MODEL, input }, deps({ route: "direct", base: DIRECT, fetch: fal.fetch, work: work().ws, guard: png().guard, inputs }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(fal.calls.find((call) => call.method === "POST").body, JSON.stringify({ ...SIZED, safety_tolerance: 2 }));
  assert.equal(book.admits[0].holdUsd, 0.003);
});

const STATUS = `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`;
const RESULT = `GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`;
const INPUT = { model: MODEL, input: { prompt: "a zebra", num_images: 1 } };

// The run's own signal ends the call (a stop, a runner going down): the job is submitted and not collected, so it is
// pending, and its collect later books nothing.
for (const [where, last, stopped] of [
  ["in the wait", "IN_PROGRESS", (cut) => ({ wait: async () => { cut.abort(); throw cut.signal.reason; } })],
  ["in a status read", "SUBMITTED", (cut) => ({ routes: { [STATUS]: () => { cut.abort(); throw cut.signal.reason; } } })],
  ["in the result read", "COMPLETED", (cut) => ({ routes: { [RESULT]: () => { cut.abort(); throw cut.signal.reason; } } })],
]) {
  test(`a submitted job stopped ${where} answers pending, and collecting it by request_id later charges it once in total`, async () => {
    const cut = new AbortController();
    const { routes = {}, ...over } = stopped(cut);
    const gw = gateway({ ...completes(), ...(over.wait ? { [STATUS]: json({ status: "IN_PROGRESS" }) } : {}), ...routes });
    const book = ledger();
    const { ws } = work();
    const answer = await run(book, INPUT, deps({ fetch: gw.fetch, work: ws, guard: png().guard, signal: cut.signal, ...over }));
    assert.deepEqual([answer.ok, answer.pending, answer.status, answer.request_id], [false, true, last, REQ], JSON.stringify(answer));
    assert.match(answer.words, /stopped .*call fal again with \{ model: ".*", request_id: ".*" \} to collect it, at no new charge/);
    const later = gateway(completes());
    const collected = await run(book, { model: MODEL, request_id: REQ }, deps({ fetch: later.fetch, work: ws, guard: png().guard }));
    assert.equal(collected.ok, true, JSON.stringify(collected));
    assert.deepEqual([book.admits.length, book.settles.length, [...gw.calls, ...later.calls].filter((c) => c.method === "POST").length], [1, 1, 1], "one submit, one charge");
  });
}

test("a status or result read that fails while the run goes on is an error, never pending", async () => {
  for (const route of [STATUS, RESULT]) {
    const gw = gateway({ ...completes(), [route]: () => { throw new Error("socket hang up"); } });
    const answer = await run(ledger(), INPUT, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard, signal: new AbortController().signal }));
    assert.deepEqual([answer.ok, "pending" in answer, answer.request_id], [false, false, REQ], JSON.stringify(answer));
    assert.match(answer.error, /could not be read/);
  }
});

test("collecting FBX and OBJ twice keeps the same downloads and their types", async () => {
  const clip = "https://cdn.example/clip.FBX?part=1";
  const mesh = "https://cdn.example/download";
  const fbx = Buffer.from("Kaydara FBX Binary  \0\x1a\0\xff", "latin1");
  const obj = Buffer.from("v 0 0 0\nv 1 1 1\n");
  const result = { motion: { url: clip, content_type: "application/x-fbx" }, mesh: { url: mesh, file_name: "model.obj", content_type: "text/plain" } };
  const net = network({ [clip]: () => new Response(fbx), [mesh]: () => new Response(obj, { headers: { "content-type": "text/plain" } }) });
  const { dir, ws } = work();
  const collect = () => run(ledger(), { model: MODEL, request_id: REQ }, deps({ fetch: gateway(completes(result)).fetch, work: ws, guard: net.guard }));
  const expected = [
    { url: clip, path: `media/fal-${REQ}-1.fbx`, bytes: fbx.length, content_type: "application/octet-stream" },
    { url: mesh, path: `media/fal-${REQ}-2.obj`, bytes: obj.length, content_type: "application/octet-stream" },
  ];
  assert.deepEqual((await collect()).files, expected);
  assert.deepEqual((await collect()).files, expected.map((file) => ({ ...file, kept: true })));
  assert.deepEqual(net.dialled.map(({ url }) => url), [clip, mesh]);
  assert.deepEqual(readFileSync(join(dir, expected[0].path)), fbx);
  assert.deepEqual(readFileSync(join(dir, expected[1].path)), obj);
});

test("a page in place of an FBX is refused and a ZIP stays at its URL", async () => {
  const url = "https://cdn.example/motion.fbx";
  const zip = "https://cdn.example/archive.zip";
  const net = network({ [url]: () => new Response("<html>expired</html>", { headers: { "content-type": "application/octet-stream" } }) });
  const { ws } = work();
  const gw = gateway(completes({ files: [{ url }, { url: zip, content_type: "application/octet-stream" }] }));
  const answer = await run(ledger(), { model: MODEL, request_id: REQ }, deps({ fetch: gw.fetch, work: ws, guard: net.guard }));
  assert.deepEqual(answer.files, []);
  assert.deepEqual(answer.unsaved.map((f) => f.url), [url, zip]);
  assert.match(answer.unsaved[0].refused, /HTML/);
  assert.match(answer.unsaved[1].refused, /\.fbx.*\.obj/);
  assert.deepEqual(net.dialled.map((d) => d.url), [url]);
  assert.equal(await ws.stat(`media/fal-${REQ}-1.fbx`), undefined);
});

const CAP_WORDS = "This job costs at least $2.40. The run's limit is $2.00: a limit of $2.45 would do.";
const SPENT_SENTENCE = "refused: the model gateway refused this run's model key, whose budget is spent: no job was made and nothing was charged. No other key is tried.";
const KEY_SPENT_WORDS = "Budget has been exceeded! Current cost: 1.2, Max budget: 1.0";
const MARKED = { "x-fal-refused": "cap", "x-litellm-response-cost": "0" };
/** One submit answered 400 with `message`, `type` and `headers`, on the gateway or on fal's own queue. */
async function refusedSubmit({ message = CAP_WORDS, type = "budget_exceeded", headers = MARKED, direct = false } = {}) {
  const url = direct ? `${FAL_QUEUE_DIRECT}/${MODEL}` : `${BASE}/fal-submit/${MODEL}`;
  const gw = gateway({ [`POST ${url}`]: () => new Response(JSON.stringify({ error: { message, type } }), { status: 400, headers: { "content-type": "application/json", ...headers } }) });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: { prompt: "x" } }, deps({ fetch: gw.fetch, work: work().ws, guard: png().guard, ...(direct ? { route: "direct", base: FAL_QUEUE_DIRECT } : {}) }));
  assert.equal(answer.ok, false);
  return { answer, gw, book };
}

test("a refusal marked as the run's limit, at no cost and budget_exceeded: the gateway's words, one submit, nothing booked", async () => {
  const { answer, gw, book } = await refusedSubmit();
  assert.equal(answer.refused, `refused: ${CAP_WORDS}`);
  assert.equal(gw.calls.length, 1);
  assert.deepEqual(book.settles.map(([, usd]) => usd), [0]);
});

test("budget_exceeded without the mark: the fixed sentence, none of the key's figures", async () => {
  const { answer } = await refusedSubmit({ message: KEY_SPENT_WORDS, headers: { "x-litellm-response-cost": "0" } });
  assert.equal(answer.refused, SPENT_SENTENCE);
});

test("the mark without a stated cost of 0, or with another type: the gateway's words are not passed on as the refusal", async () => {
  for (const cost of [{}, { "x-litellm-response-cost": "0.1" }]) {
    const { answer } = await refusedSubmit({ message: KEY_SPENT_WORDS, headers: { "x-fal-refused": "cap", ...cost } });
    assert.equal(answer.refused, SPENT_SENTENCE);
  }
  const spent = await refusedSubmit({ message: KEY_SPENT_WORDS, type: "invalid_request_error" });
  assert.equal(spent.answer.refused, SPENT_SENTENCE);
  const other = await refusedSubmit({ type: "invalid_request_error" });
  assert.equal(other.answer.refused, undefined);
  assert.ok(other.answer.error.startsWith(`the gateway answered 400: ${CAP_WORDS.replace(/\.$/, "")}.`), other.answer.error);
});

test("the run's key inside the limit's words is cut out, also across the clip", async () => {
  const inside = await refusedSubmit({ message: `Key ${KEY} is limited.` });
  assert.equal(inside.answer.refused, "refused: Key [the run's key] is limited.");
  const across = await refusedSubmit({ message: `${"a".repeat(1_995)}${KEY} and more` });
  assert.ok(across.answer.refused.startsWith(`refused: ${"a".repeat(1_995)}[`), across.answer.refused.slice(-60));
  assert.ok(!across.answer.refused.includes(KEY.slice(0, 4)), across.answer.refused.slice(-60));
});

test("over-long words of the limit are clipped", async () => {
  const { answer } = await refusedSubmit({ message: "b".repeat(10_000) });
  assert.ok(answer.refused.startsWith(`refused: ${"b".repeat(1_000)}`));
  assert.ok(answer.refused.length <= "refused: ".length + 2_000, String(answer.refused.length));
});

test("on fal's own queue the mark says nothing", async () => {
  const { answer } = await refusedSubmit({ direct: true });
  assert.equal(answer.refused, undefined);
  assert.match(answer.error, /^fal answered 400: /);
});
