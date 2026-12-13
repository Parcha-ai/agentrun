// A learned workflow's call nodes are held to the run's tool policy, which every run must give (#2153): its type makes
// `policy` and `denyFrom` required (test/learned-workflow-policy.types.ts holds that to the typecheck), and a run that
// reaches it with none anyway (a caller past the types) runs nothing, saying why, with no node of it run (`nodes` empty,
// `refused`: the call counts on no side of the money rule): never a tool on a default of allow.
import assert from "node:assert/strict";
import { test } from "node:test";

const { runLearned } = await import("../dist/learned-workflow.js");

/** One call node: web_fetch on the input's url. */
const FETCH = { v: 2, name: "fetch-one", schemas: { In: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }, Page: { type: "object" } }, input: { schemaId: "In" }, output: { schemaId: "Page", path: "page" }, root: { node: "call", label: "fetch", via: "tool", tool: "web_fetch", args: { url: "{url}" }, out: "Page", as: "page", deadline_s: 30 } };
const flow = { name: "fetch-one", description: "Fetches a page", workflow: JSON.stringify(FETCH) };
const run = { workflows: [flow], granted: ["web_fetch"], env: {}, work: "/nonexistent", models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined };

test("a learned workflow run with no tool policy runs nothing and says why; never a call node on a default of allow", async () => {
  for (const missing of [{}, { policy: () => "allow" }, { denyFrom: () => "default" }]) {
    const out = await runLearned({ ...run, ...missing }, flow, { url: "http://127.0.0.1:9/" });
    assert.deepEqual(out, { text: "The learned workflow fetch-one was not run: its run gave no tool policy for its call nodes", isError: true, nodes: [], ended: "failed", refused: true }, JSON.stringify(Object.keys(missing)));
  }
});

test("with its policy given, a tool set to deny is refused in the gate's words", async () => {
  const out = await runLearned({ ...run, policy: () => "deny", denyFrom: () => "agent" }, flow, { url: "http://127.0.0.1:9/" });
  assert.equal(out.isError, true);
  assert.match(out.text, /web_fetch, which is set to deny for this agent/);
});

test("a learned fetch uses the run redactor before the shadow page guard", async () => {
  const { pages } = await import("./fixtures/faux-guard-page.mjs");
  const { CANARY } = await import("./fixtures/faux-jev-web.mjs");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { secretRedactor } = await import("../dist/runner/redact.js");
  const env = {
    AGENTRUN_SERVE_FAUX: "1",
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-guard-page.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
    TYPESAFE_API_KEY: CANARY,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_fetch: "kernel" }),
  };
  const redact = secretRedactor(["Plain notes", "notes.txt"]);
  const out = await runLearned({ ...run, env, redact, policy: () => "allow", denyFrom: () => "default" }, flow, { url: "http://public.example/notes.txt" });
  assert.equal(out.isError, false);
  assert.deepEqual(pages.map(p => [p.url, p.text]), [["http://public.example/[redacted]", "[redacted]."]]);
});
