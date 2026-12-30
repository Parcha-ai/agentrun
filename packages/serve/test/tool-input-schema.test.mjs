// A call node's tool that declares the args it takes serves them as `input_schema` in capabilities.tools, so an editor
// can draw a call's args as a form rather than a JSON box. Only pdf_pages and llm declare one. Each schema takes the
// args the tool takes, and its bounds are the tool's own (the check reads the same constants): pinned here at each
// bound, a value just inside taken by both and one just outside refused by both.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { schemaCheck } from "../dist/answer-json.js";
import { openapiDocument } from "../dist/openapi.js";
import { completer } from "../dist/llm.js";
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
  if (skipIfMissing(pdfPrograms, t)) return;
  const compiled = schemaCheck(byName().pdf_pages.input_schema);
  const dir = await scratch(t);
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${join(dir, "a.pdf")}`, "-"], { input: "%!PS\nshowpage\n" });
  const work = localWorkspace(dir);
  for (const args of [{ path: "a.pdf", maxPages: 0 }, { path: "a.pdf", maxPages: 51 }, { path: "a.pdf", dpi: 35 }, { path: "a.pdf", dpi: 301 }, { path: "a.pdf", dpi: 1.5 }]) {
    assert.notDeepEqual(compiled.misses(args), [], JSON.stringify(args));
    await assert.rejects(pdfPages(args, { work }), /pdf_pages: (maxPages|dpi) is an integer/, JSON.stringify(args));
  }
  // Each bound the schema takes, pdf_pages takes too.
  for (const args of [{ path: "a.pdf", maxPages: 1, dpi: 36 }, { path: "a.pdf", maxPages: 50, dpi: 300 }, { path: "a.pdf" }]) {
    assert.deepEqual(compiled.misses(args), [], JSON.stringify(args));
    assert.equal((await pdfPages(args, { work })).pageCount, 1, JSON.stringify(args));
  }
  assert.notDeepEqual(compiled.misses({ maxPages: 1 }), [], "path is required");
  // A blank path is refused by both: the tool names no file by it.
  for (const path of ["", "  "]) {
    assert.notDeepEqual(compiled.misses({ path }), [], JSON.stringify(path));
    await assert.rejects(pdfPages({ path }, { work }), /pdf_pages: path is a file name/);
  }
});

test("llm's input_schema takes what llm takes and refuses what it refuses, at each bound", async () => {
  const compiled = schemaCheck(byName().llm.input_schema);
  // A completer on a model that answers "yes", so llm's own check is all that can refuse.
  const models = { getModel: () => ({}), completeSimple: async () => ({ content: [{ type: "text", text: "yes" }] }) };
  const complete = completer(models, () => ({ provider: "p", modelId: "m" }), "off");
  const signal = new AbortController().signal;
  for (const args of [{ prompt: "Say yes.", system: "Be brief.", maxTokens: 1, tier: "fast" }, { prompt: "x", maxTokens: 64000, tier: "default" }, { prompt: "x", tier: "strong" }]) {
    assert.deepEqual(compiled.misses(args), [], JSON.stringify(args));
    assert.equal((await complete(args, signal)).text, "yes", JSON.stringify(args));
  }
  for (const args of [{ prompt: "" }, { prompt: " \n " }, { prompt: "x", tier: "huge" }, { prompt: "x", maxTokens: 0 }, { prompt: "x", maxTokens: 64001 }, { prompt: "x", maxTokens: 1.5 }, {}]) {
    assert.notDeepEqual(compiled.misses(args), [], JSON.stringify(args));
    await assert.rejects(complete(args, signal), /^Error: llm: /, JSON.stringify(args));
  }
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
