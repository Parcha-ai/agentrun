// The fields each route's JSON body takes are the ones its handler lets through (src/body-fields.ts BODY_FIELDS, the
// list its unknownFields check reads) and the ones the served document's request body schema lists: neither drifts
// from the other. A route whose closed body no one list states is in UNTIED, with why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_FIELDS, UNTIED } from "../dist/body-fields.js";
import { serve } from "./support.mjs";

const METHODS = ["get", "put", "post", "delete", "patch"];

async function servedDocument(t) {
  const { baseUrl } = await serve(t);
  const res = await fetch(`${baseUrl}/openapi.json`);
  assert.equal(res.status, 200);
  return res.json();
}

/** A request body schema's top-level fields, and whether it is closed (it refuses any other), through `$ref`,
 *  `allOf` (closed when any part is) and `oneOf`/`anyOf` (closed when every branch is). */
function shapeOf(doc, schema) {
  while (schema?.$ref) schema = schema.$ref.split("/").slice(1).reduce((at, key) => at[key], doc);
  const fields = new Set(Object.keys(schema.properties ?? {}));
  let closed = schema.additionalProperties === false || schema.unevaluatedProperties === false;
  for (const part of (schema.allOf ?? []).map((one) => shapeOf(doc, one))) {
    part.fields.forEach((field) => fields.add(field));
    closed ||= part.closed;
  }
  const branches = [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])].map((one) => shapeOf(doc, one));
  branches.forEach((branch) => branch.fields.forEach((field) => fields.add(field)));
  if (branches.length && branches.every((branch) => branch.closed)) closed = true;
  return { fields, closed };
}

test("each closed JSON body's fields are the ones its handler takes, and each is listed once", async (t) => {
  const doc = await servedDocument(t);
  const bodies = new Map();
  for (const item of Object.values(doc.paths)) for (const method of METHODS) {
    const schema = item[method]?.requestBody?.content?.["application/json"]?.schema;
    if (schema) bodies.set(item[method].operationId, shapeOf(doc, schema));
  }
  const closed = [...bodies].filter(([, shape]) => shape.closed).map(([id]) => id);
  assert.ok(closed.length > 60, `the document has its closed bodies (${closed.length})`);

  const tied = Object.keys(BODY_FIELDS), untied = Object.keys(UNTIED);
  assert.deepEqual(tied.filter((id) => Object.hasOwn(UNTIED, id)), [], "an operation is tied or untied, not both");
  assert.deepEqual(closed.filter((id) => !Object.hasOwn(BODY_FIELDS, id) && !Object.hasOwn(UNTIED, id)), [], "a closed body is in BODY_FIELDS (its handler's list) or in UNTIED, with why");
  assert.deepEqual([...tied, ...untied].filter((id) => !bodies.get(id)?.closed), [], "every entry names an operation with a closed JSON body");
  for (const [id, why] of Object.entries(UNTIED)) assert.ok(why.length > 20, `${id} says why its body is checked no other way`);

  const drift = tied.flatMap((id) => {
    const listed = new Set(BODY_FIELDS[id]), documented = bodies.get(id).fields;
    return [
      ...[...listed].filter((field) => !documented.has(field)).map((field) => `${id}: the handler takes ${field}, the schema does not list it`),
      ...[...documented].filter((field) => !listed.has(field)).map((field) => `${id}: the schema lists ${field}, the handler refuses it`),
    ];
  });
  assert.deepEqual(drift, []);
});

test("a run's create documents the revision it pins, and an inline run's does not take one", async (t) => {
  const doc = await servedDocument(t);
  assert.equal(doc.components.schemas.RunCreate.properties.revision.type, "string");
  assert.equal(doc.components.schemas.RunCreateInline.properties.revision, undefined);
  assert.ok(BODY_FIELDS.createRun.includes("revision") && !BODY_FIELDS.createInlineRun.includes("revision"));
});
