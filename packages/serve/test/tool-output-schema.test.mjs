// A call node's tool that declares the shape of what it returns serves it as `output_schema` in capabilities.tools, so
// an editor can give the node's `out` that schema and later steps keep reading the result's fields (pdf_pages's `text`
// and `pages`). Only pdf_pages and llm declare one; no other tool is given one it does not have. Each declared schema
// takes the tool's real result, and is open, so a field the tool adds later never fails a run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { schemaCheck } from "../dist/answer-json.js";
import { openapiDocument } from "../dist/openapi.js";
import { pdfPages } from "../dist/pdf-pages.js";
import { capabilities } from "../dist/server.js";
import { toolsView } from "../dist/tools.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { scratch } from "./support.mjs";

const byName = () => Object.fromEntries(toolsView({}).map((tool) => [tool.name, tool]));

test("capabilities.tools: pdf_pages and llm serve their output_schema; no other tool has one", () => {
  const tools = byName();
  for (const name of ["pdf_pages", "llm"]) {
    const schema = tools[name]?.output_schema;
    assert.equal(schema?.type, "object", `${name} serves an object schema`);
    assert.notEqual(schema.additionalProperties, false, `${name}'s schema is open`);
    assert.ok(!("why" in schemaCheck(schema)), `${name}'s schema compiles`);
  }
  assert.deepEqual(tools.pdf_pages.output_schema.required, ["name", "pageCount", "dpi", "pages", "text"]);
  assert.deepEqual(tools.llm.output_schema.required, ["text", "model", "usage", "cost_usd"]);
  const declared = Object.values(tools).filter((tool) => "output_schema" in tool).map((tool) => tool.name).sort();
  assert.deepEqual(declared, ["llm", "pdf_pages"]);
});

test("GET /v2/capabilities's tools carry the same output_schema", async () => {
  const served = Object.fromEntries((await capabilities({})).tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(served.pdf_pages.output_schema, byName().pdf_pages.output_schema);
  assert.deepEqual(served.llm.output_schema, byName().llm.output_schema);
  assert.equal("output_schema" in served.read, false);
});

test("pdf_pages's output_schema takes what pdf_pages returns for a real PDF", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const dir = await scratch(t);
  const work = join(dir, "work");
  await mkdir(work);
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${join(work, "coi.pdf")}`, "-"], {
    input: "%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (CERTIFICATE) show\nshowpage\n",
  });
  const result = await pdfPages({ path: "coi.pdf", maxPages: 1, dpi: 40 }, { work: localWorkspace(work) });
  const compiled = schemaCheck(byName().pdf_pages.output_schema);
  assert.deepEqual(compiled.misses(result), [], JSON.stringify(result));
  assert.deepEqual(compiled.misses({ ...result, dpi: null }), [], "a drawn image's dpi is null");
  assert.notDeepEqual(compiled.misses({ ...result, text: 1 }), [], "a wrong type is refused");
});

test("llm's output_schema takes an answer with usage and price, and one with neither", () => {
  const compiled = schemaCheck(byName().llm.output_schema);
  assert.deepEqual(compiled.misses({ text: "yes", model: "m", usage: { input_tokens: 3, output_tokens: 1, cached_input_tokens: 0 }, cost_usd: 0.0001 }), []);
  assert.deepEqual(compiled.misses({ text: "yes", model: "m", usage: null, cost_usd: null }), []);
  assert.notDeepEqual(compiled.misses({ model: "m", usage: null, cost_usd: null }), [], "text is required");
});

test("openapi: capabilities.tools[] declares output_schema, an optional object", () => {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.properties && ["summary", "nodes", "calls", "available"].every((key) => Object.hasOwn(node.properties, key))) found.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(openapiDocument(() => undefined));
  assert.ok(found.length > 0, "the capabilities tool schema is found");
  for (const schema of found) {
    assert.equal(schema.properties.output_schema?.type, "object", JSON.stringify(Object.keys(schema.properties)));
    assert.equal((schema.required ?? []).includes("output_schema"), false, "optional: most tools declare none");
  }
});
