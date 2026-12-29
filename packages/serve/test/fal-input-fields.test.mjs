// A fal job's input is checked against the input fields its model's OpenAPI states before any hold or charge: a field
// the model does not take (fal drops it unread) or a required one left out is refused unsent, with the model's fields
// listed, so a reference-to-video job sent image_urls is not paid for and then failed by fal.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { falJob } from "../dist/fal-gateway.js";
import { falInputFieldsOf, falInputSchemaOf, falLengthRules } from "../dist/fal-length-rule.js";

const BASE = "https://gw.example";
const KEY = "sk-run-key-1";
const REF = "alibaba/happy-wan/prime/reference-to-video";
const FLUX = "fal-ai/flux/schnell";
const REQ = "0a1b2c3d-1111-2222-3333-444455556666";

/** fal's OpenAPI for a reference-to-video endpoint, as fal serves it: no field required, references in their own lists. */
const refDocument = {
  info: { "x-fal-metadata": { endpointId: REF, category: "image-to-video" } },
  paths: { [`/${REF}`]: { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/RefInput" } } } } } } },
  components: {
    schemas: {
      RefInput: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The text prompt describing the video." },
          reference_image_urls: { type: "array", items: { type: "string" }, description: "Reference images for the video, up to 50." },
          reference_video_urls: { type: "array", items: { type: "string" } },
          duration: { $ref: "#/components/schemas/Duration" },
        },
      },
      Duration: { type: "integer", description: "Length in seconds." },
    },
  },
};

const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function gateway(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push([id, usd]) } };
}
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };
const deps = (over) => ({ base: BASE, key: () => KEY, wait: async () => {}, lengths: NO_DEFAULT, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-in-"))), ...over });
const run = (book, args, given) => bookedIn({ call: "call-1", paid: book.paid }, () => falJob(args, given));
const fieldsOf = (document) => async (model) => falInputFieldsOf(document, model);

test("the input fields of a submit request are read from fal's OpenAPI: names, required, types through refs, descriptions", () => {
  const read = falInputFieldsOf(refDocument, REF);
  assert.ok(!("why" in read), JSON.stringify(read));
  assert.equal(read.open, false);
  assert.deepEqual(read.fields.map((field) => field.name), ["prompt", "reference_image_urls", "reference_video_urls", "duration"]);
  assert.ok(read.fields.every((field) => field.required === false), "fal requires none of them");
  assert.deepEqual(read.fields.find((field) => field.name === "duration"), { name: "duration", required: false, type: "integer", about: "Length in seconds." });
  const open = structuredClone(refDocument);
  open.components.schemas.RefInput.additionalProperties = true;
  open.components.schemas.RefInput.required = ["prompt"];
  const opened = falInputFieldsOf(open, REF);
  assert.equal(opened.open, true);
  assert.equal(opened.fields.find((field) => field.name === "prompt").required, true);
  assert.match(falInputFieldsOf({ paths: {} }, REF).why, /states no input schema/);
});

test("a reference-to-video job sent image_urls is refused unsent and unheld, naming reference_image_urls among the model's fields", async () => {
  const gw = gateway({});
  const book = ledger();
  const answer = await run(book, { model: REF, input: { prompt: "a cat walks", image_urls: ["https://v3.fal.media/files/cat.png"] } }, deps({ fetch: gw.fetch, models: [REF], prices: { prices: new Map([[REF, 0.34]]) }, inputs: fieldsOf(refDocument) }));
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.match(answer.refused, /^refused: alibaba\/happy-wan\/prime\/reference-to-video takes no input field "image_urls" \(its OpenAPI on fal\)\. Its input fields: prompt string: .*reference_image_urls array: Reference images/);
  assert.match(answer.refused, /Nothing was sent and nothing was charged/);
  assert.equal(gw.calls.length, 0, "nothing sent");
  assert.equal(book.admits.length, 0, "nothing held");
});

test("a required field left out is refused unsent; an open schema takes fields it does not name", async () => {
  const strict = structuredClone(refDocument);
  strict.components.schemas.RefInput.required = ["prompt", "reference_image_urls"];
  const gw = gateway({});
  const answer = await run(ledger(), { model: REF, input: { prompt: "x" } }, deps({ fetch: gw.fetch, models: [REF], prices: { prices: new Map([[REF, 0.34]]) }, inputs: fieldsOf(strict) }));
  assert.match(answer.refused, /needs "reference_image_urls", which input leaves out/);
  assert.match(answer.refused, /reference_image_urls \(required\) array/);
  assert.equal(gw.calls.length, 0);

  const open = structuredClone(refDocument);
  open.components.schemas.RefInput.additionalProperties = true;
  const sent = gateway({});
  const passed = await run(ledger(), { model: REF, input: { prompt: "x", image_urls: ["https://v3.fal.media/files/cat.png"] } }, deps({ fetch: sent.fetch, models: [REF], prices: { prices: new Map([[REF, 0.34]]) }, inputs: fieldsOf(open) }));
  assert.equal(passed.refused, undefined, JSON.stringify(passed));
  assert.ok(sent.calls.some((call) => call.method === "POST"), "sent");
});

test("input in the model's fields is sent, and a schema that can't be read never stops a job", async () => {
  const routes = {
    [`POST ${BASE}/fal-submit/${FLUX}`]: json({ request_id: REQ }),
    [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: json({ seed: 1 }),
  };
  const fluxFields = async () => ({ fields: [{ name: "prompt", required: true, type: "string" }, { name: "image_size", required: false }], open: false });
  for (const inputs of [fluxFields, async () => ({ why: "could not be read (fal answered 503)" }), async () => { throw new Error("boom"); }]) {
    const gw = gateway(routes);
    const answer = await run(ledger(), { model: FLUX, input: { prompt: "a cat" } }, deps({ fetch: gw.fetch, models: [FLUX], prices: { prices: new Map([[FLUX, 0.003]]) }, inputs }));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(gw.calls.some((call) => call.method === "POST" && call.url.endsWith(`/fal-submit/${FLUX}`)), "submitted");
  }
});

test("the kept readings carry each endpoint's input fields from the one OpenAPI read", async () => {
  let reads = 0;
  const rules = falLengthRules({ read: async () => (reads++, refDocument) });
  const signal = new AbortController().signal;
  const first = await rules.inputFor(REF, signal);
  await rules.ruleFor(REF, signal);
  assert.ok(first.fields.some((field) => field.name === "reference_image_urls"));
  assert.equal(reads, 1, "one read serves the rule and the fields");
  const failed = falLengthRules({ read: async () => { throw new Error("offline"); } });
  assert.match((await failed.inputFor(REF, signal)).why, /could not be read \(offline\)/);
});

// A media run stages a named model's file fields by its input schema, read from the same OpenAPI document (one read, kept
// with the fields) where fal's catalog has no row for the model; its references resolve from the schema itself.
test("the input schema fal's OpenAPI states is read with the fields, its references kept resolvable", async () => {
  const read = falInputSchemaOf(refDocument, REF);
  assert.deepEqual(read, {
    schema: {
      type: "object",
      properties: refDocument.components.schemas.RefInput.properties,
      required: [],
      components: { schemas: refDocument.components.schemas },
    },
  });
  assert.match(falInputSchemaOf({ paths: {} }, REF).why, /no input schema/);

  let reads = 0;
  const rules = falLengthRules({ read: async () => (reads += 1, refDocument) });
  const signal = new AbortController().signal;
  assert.deepEqual(await rules.schemaFor(REF, signal), read);
  assert.equal((await rules.inputFor(REF, signal)).fields.length, 4);
  assert.equal(reads, 1);
  const failed = falLengthRules({ read: async () => { throw new Error("offline"); } });
  assert.match((await failed.schemaFor(REF, signal)).why, /could not be read \(offline\)/);
});
