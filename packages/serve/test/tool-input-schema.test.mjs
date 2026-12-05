// A call node's tool that declares the args it takes serves them as `input_schema` in capabilities.tools, so an editor
// can draw a call's args as a form rather than a JSON box. Only pdf_pages and llm declare one. Each schema takes the
// args the tool takes, and its bounds are the tool's own: a value it refuses is one the schema refuses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { schemaCheck } from "../dist/answer-json.js";
import { openapiDocument } from "../dist/openapi.js";
import { pdfPages } from "../dist/pdf-pages.js";
import { capabilities } from "../dist/server.js";
import { toolsView } from "../dist/tools.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { scratch } from "./support.mjs";

const byName = () => Object.fromEntries(toolsView({}).map((tool) => [tool.name, tool]));

test("capabilities.tools: pdf_pages and llm serve their input_schema; no other tool has one", async () => {
  const tools = byName();
  assert.deepEqual(tools.pdf_pages.input_schema?.required, ["path"]);
  assert.deepEqual(Object.keys(tools.pdf_pages.input_schema.properties), ["path", "maxPages", "dpi"]);
  assert.deepEqual(tools.llm.input_schema?.required, ["prompt"]);
  assert.deepEqual(Object.keys(tools.llm.input_schema.properties), ["prompt", "system", "maxTokens", "tier"]);
  for (const name of ["pdf_pages", "llm"]) assert.ok(!("why" in schemaCheck(tools[name].input_schema)), `${name}'s schema compiles`);
  const declared = Object.values(tools).filter((tool) => "input_schema" in tool).map((tool) => tool.name).sort();
  assert.deepEqual(declared, ["llm", "pdf_pages"]);
  const served = Object.fromEntries((await capabilities({})).tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(served.pdf_pages.input_schema, tools.pdf_pages.input_schema);
  assert.equal("input_schema" in served.read, false);
});

test("pdf_pages's input_schema refuses the args pdf_pages refuses, and takes the ones it takes", async (t) => {
  const compiled = schemaCheck(byName().pdf_pages.input_schema);
  const dir = await scratch(t);
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${join(dir, "a.pdf")}`, "-"], { input: "%!PS\nshowpage\n" });
  const work = localWorkspace(dir);
  for (const args of [{ path: "a.pdf", maxPages: 0 }, { path: "a.pdf", maxPages: 51 }, { path: "a.pdf", dpi: 35 }, { path: "a.pdf", dpi: 301 }, { path: "a.pdf", dpi: 1.5 }]) {
    assert.notDeepEqual(compiled.misses(args), [], JSON.stringify(args));
    await assert.rejects(pdfPages(args, { work }), /pdf_pages: (maxPages|dpi) is an integer/, JSON.stringify(args));
  }
  assert.deepEqual(compiled.misses({ path: "a.pdf", maxPages: 50, dpi: 36 }), []);
  assert.notDeepEqual(compiled.misses({ maxPages: 1 }), [], "path is required");
});

test("llm's input_schema takes a prompt with its options, and refuses a tier the tool refuses", () => {
  const compiled = schemaCheck(byName().llm.input_schema);
  assert.deepEqual(compiled.misses({ prompt: "Say yes.", system: "Be brief.", maxTokens: 64000, tier: "fast" }), []);
  for (const args of [{ prompt: "" }, { prompt: "x", tier: "huge" }, { prompt: "x", maxTokens: 0 }, { prompt: "x", maxTokens: 64001 }, {}]) assert.notDeepEqual(compiled.misses(args), [], JSON.stringify(args));
});

test("openapi: capabilities.tools[] declares input_schema, an optional object", () => {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.properties && ["summary", "nodes", "calls", "available"].every((key) => Object.hasOwn(node.properties, key))) found.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(openapiDocument(() => undefined));
  assert.ok(found.length > 0, "the capabilities tool schema is found");
  for (const schema of found) {
    assert.equal(schema.properties.input_schema?.type, "object", JSON.stringify(Object.keys(schema.properties)));
    assert.equal((schema.required ?? []).includes("input_schema"), false, "optional: most tools declare none");
  }
});
