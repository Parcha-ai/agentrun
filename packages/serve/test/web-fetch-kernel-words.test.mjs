// web_fetch's `kernel` is AgentRun's own guarded direct fetch (tool-plane.ts DIRECT_FETCH): its fetch says `via: direct`.
// browser's `kernel` is Kernel's hosted browser, on a Kernel key set in the server's environment or saved as a key. The same word names both, so the provider field each
// tool's settings take says which it is, where an agent's definition.tool_settings and the server's settings pick it:
// a builder who picks web_fetch kernel to reach Kernel reads that it never does.
import assert from "node:assert/strict";
import { test } from "node:test";

const { openapiDocument } = await import("../dist/openapi.js");

/** Each provider field over the tool settings maps the document holds, by where it is. */
function providerFields(doc) {
  const found = [];
  const visit = (node, at) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((one, i) => visit(one, `${at}[${i}]`));
    for (const tool of ["web_fetch", "browser"]) {
      const provider = node.properties?.[tool]?.properties?.provider;
      if (provider?.enum?.includes("kernel")) found.push({ at, tool, description: provider.description ?? "" });
    }
    for (const [key, value] of Object.entries(node)) visit(value, `${at}.${key}`);
  };
  visit(doc, "$");
  return found;
}

test("web_fetch's provider field says kernel is the guarded direct fetch, never Kernel's browser; browser's says kernel is Kernel's hosted browser", () => {
  const fields = providerFields(openapiDocument(() => undefined));
  const fetches = fields.filter((one) => one.tool === "web_fetch");
  const browsers = fields.filter((one) => one.tool === "browser");
  assert.ok(fetches.length > 0 && browsers.length > 0, JSON.stringify(fields.map((one) => one.at)));
  for (const { at, description } of fetches) {
    assert.match(description, /kernel[^.]*guarded direct fetch/, `${at}: ${description}`);
    assert.match(description, /via[^.]*direct/, `${at}: the fetch's own word for it`);
    assert.match(description, /not Kernel's hosted browser/, `${at}: ${description}`);
    // Pages are read from the host that runs the run, a runner apart from the server included.
    assert.match(description, /host that runs the run/, `${at}: ${description}`);
    assert.doesNotMatch(description, /this server/, `${at}: ${description}`);
  }
  for (const { at, description } of browsers) {
    assert.match(description, /kernel[^.]*Kernel's hosted browser/, `${at}: ${description}`);
    // The key is the server's environment's or one saved as a key, either.
    assert.match(description, /set in the server's environment or saved/, `${at}: ${description}`);
  }
});
