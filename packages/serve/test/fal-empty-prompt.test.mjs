// A fal job whose model requires a prompt, given an empty one or only whitespace, is refused before anything is held or
// sent, in the fal tool and in a media program alike: fal makes a job of it anyway (an image of nothing asked for). The
// refusal says the prompt is empty and nothing about price. A model whose schema leaves the prompt optional runs as before,
// and a job the gateway took is booked at the figure the gateway states for it, $0 included.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { falJob } from "../dist/fal-gateway.js";
import { driveMediaJob } from "../dist/runner/media-job.js";

const BASE = "https://gw.example";
const FLUX = "fal-ai/flux/schnell";
const OPTIONAL = "fal-ai/some-upscaler";
const REQ = "0a1b2c3d-1111-2222-3333-444455556666";
const EMPTY = ["", "  \n\t "];
const PRICE_WORDS = /\$|charg|price|cost|paid|hold/i;

/** fal's input fields, as its OpenAPI states them: flux/schnell requires its prompt; the upscaler's is optional. */
const FIELDS = {
  [FLUX]: { fields: [{ name: "prompt", required: true, type: "string" }, { name: "image_size", required: false }], open: false },
  [OPTIONAL]: { fields: [{ name: "image_url", required: true, type: "string" }, { name: "prompt", required: false, type: "string" }], open: false },
};
const inputs = async (model) => FIELDS[model] ?? { why: "not in this test" };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };

const json = (body, headers = {}) => () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
/** The gateway's routes for a job of `model`, its submit answered with `cost` as the charge it states. */
const routesOf = (model, cost) => {
  const app = model.split("/").slice(0, 2).join("/");
  return {
    [`POST ${BASE}/fal-submit/${model}`]: json({ request_id: REQ }, cost === undefined ? {} : { "x-litellm-response-cost": cost }),
    [`GET ${BASE}/fal-requests/${app}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${BASE}/fal-requests/${app}/requests/${REQ}`]: json({ seed: 1 }),
  };
};
function gateway(routes = {}) {
  const posts = [];
  const fetch = async (input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "POST") posts.push(String(input));
    const answer = routes[`${method} ${new URL(String(input)).origin}${new URL(String(input)).pathname}`] ?? routes[`${method} ${String(input)}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { posts, fetch };
}
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push([id, usd]) } };
}
const deps = (model, gw) => ({ base: BASE, key: () => "sk-run", wait: async () => {}, lengths: NO_DEFAULT, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-empty-"))), models: [model], prices: { prices: new Map([[model, 0.003]]) }, inputs, fetch: gw.fetch });
/** A job of the fal tool: `model` with `input`. */
const toolJob = (book, model, input, gw) => bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model, input }, deps(model, gw)));
/** A media program's job (media.run): `model` with `input`, on its first claim. */
const mediaJob = (book, model, input, gw) => driveMediaJob({
  model, runId: "run-1", index: 1, digest: "d", signal: new AbortController().signal,
  input: async () => input, persist: async () => {}, paid: book.paid,
  gateway: { route: "gateway", ...deps(model, gw) },
});

test("the fal tool: an empty or whitespace prompt a model requires is refused before anything is held or sent", async () => {
  for (const prompt of EMPTY) {
    const gw = gateway(routesOf(FLUX, "0.003"));
    const book = ledger();
    const answer = await toolJob(book, FLUX, { prompt }, gw);
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.match(answer.refused, /^refused: fal-ai\/flux\/schnell needs a prompt .*the prompt is empty/);
    assert.doesNotMatch(answer.refused, PRICE_WORDS);
    assert.deepEqual(gw.posts, [], "nothing sent");
    assert.deepEqual([book.admits.length, book.settles.length], [0, 0], "nothing held");
  }
});

test("a media program: an empty or whitespace prompt a model requires ends the run before anything is held or sent", async () => {
  for (const prompt of EMPTY) {
    const gw = gateway(routesOf(FLUX, "0.003"));
    const book = ledger();
    await assert.rejects(mediaJob(book, FLUX, { prompt }, gw), (error) => {
      assert.match(error.message, /the prompt is empty/);
      assert.doesNotMatch(error.message, PRICE_WORDS);
      assert.equal(error.reason?.kind, "prompt_empty");
      return true;
    });
    assert.deepEqual(gw.posts, [], "nothing sent");
    assert.deepEqual([book.admits.length, book.settles.length], [0, 0], "nothing held");
  }
});

test("a model whose schema leaves the prompt optional runs with an empty one, in the fal tool and a media program", async () => {
  const gw = gateway(routesOf(OPTIONAL, "0.003"));
  const answer = await toolJob(ledger(), OPTIONAL, { image_url: "https://v3.fal.media/files/cat.png", prompt: "" }, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.posts.length, 1, "sent");

  const media = gateway(routesOf(OPTIONAL, "0.003"));
  const parked = await mediaJob(ledger(), OPTIONAL, { image_url: "https://v3.fal.media/files/cat.png", prompt: " " }, media);
  assert.equal(parked.state, "parked", JSON.stringify(parked));
  assert.equal(media.posts.length, 1, "sent");
});

test("a job with a prompt the gateway took is booked at the figure the gateway states for it, $0 included", async () => {
  for (const [cost, usd] of [["0", 0], ["0.003", 0.003]]) {
    const gw = gateway(routesOf(FLUX, cost));
    const book = ledger();
    const answer = await toolJob(book, FLUX, { prompt: "a zebra" }, gw);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.usd, usd);
    assert.equal(book.admits.length, 1, "held once");
    assert.deepEqual(book.settles.map(([, booked]) => booked), [usd], "booked as the gateway stated");
  }
});
