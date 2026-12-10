// GET /v2/capabilities and POST /v2/agents agree on what an agent may grant. A client that builds its agent form or SDK
// call from capabilities' `tools` offers each tool available on the harness it picked, and the save takes every one of
// them. The two kinds capabilities lists that no agent names are flagged there: `meta` (a host tool over the run's own
// tools, set in Settings → Tools) and `call_only` (a workflow call node's). The save refuses those in words that say
// why, never "is not a tool here", which is only for a name capabilities does not list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve } from "./support.mjs";

test("every tool capabilities lists as available on a harness saves on that harness; a meta or call-only one is refused saying why, never as no tool here", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  const caps = await api("GET", "/capabilities");
  assert.equal(caps.status, 200, JSON.stringify(caps.body));
  const harnesses = caps.body.harnesses.map((h) => h.id);
  assert.ok(harnesses.includes("codex"), `capabilities lists codex: ${harnesses.join(", ")}`);
  const listed = caps.body.tools.filter((tool) => tool.available);
  assert.ok(listed.some((tool) => tool.name === "codemode" && tool.meta === true), "capabilities lists codemode, flagged meta");
  let n = 0;
  const checked = [];
  for (const harness of harnesses) {
    for (const tool of listed.filter((one) => one.harnesses.includes(harness))) {
      const id = `grant-${n++}`;
      const saved = await api("POST", "/agents", agent(id, { harness, tools: [tool.name] }));
      const refusals = saved.status === 422 ? saved.body.error.fields.filter((f) => f.field === "definition.tools[0]") : [];
      const at = `${tool.name} on ${harness}: ${saved.status} ${JSON.stringify(saved.body)}`;
      if (tool.meta || tool.call_only) {
        assert.equal(saved.status, 422, at);
        assert.equal(refusals.length, 1, at);
        assert.equal(refusals[0].reason, "not_an_option", at);
        assert.doesNotMatch(refusals[0].message, /is not a tool here/, at);
        assert.match(refusals[0].message, tool.meta ? /Settings → Tools/ : /workflow's call node/, at);
        assert.equal(refusals[0].fix, `Remove "${tool.name}" from definition.tools.`, at);
      } else {
        assert.deepEqual(refusals, [], at);
      }
      checked.push(`${harness}:${tool.name}`);
    }
  }
  assert.ok(checked.includes("codex:codemode"), `codemode on codex is checked: ${checked.join(" ")}`);
  assert.ok(checked.includes("codex:read"), `read on codex is checked: ${checked.join(" ")}`);
  assert.ok(checked.includes("pi:pdf_pages"), `a call_only tool (pdf_pages on pi) is checked: ${checked.join(" ")}`);
});
