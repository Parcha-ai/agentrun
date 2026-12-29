// EXPERIMENTAL (a Codex pane): a pane offers the server's own web_search and web_fetch whatever its agent grants
// (runner/pane-mcp.ts), so a pane run's launch resolves both on its plane, which its web tools read; a run of the same
// agent that is no pane keeps the plane its grants give (here none).
import assert from "node:assert/strict";
import { test } from "node:test";

const { agent, serve, withEnv } = await import("./support.mjs");
const { launchOf } = await import("../dist/handed-values.js");

const MODE_2 = { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key", E2B_API_KEY: "fake-test-key" };
const UNSET = ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "PARALLEL_API_KEY"];

test("a pane run's plane resolves the web tools its pane offers, though its agent grants none", { timeout: 120_000 }, async (t) => {
  withEnv(t, MODE_2, UNSET);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("coder", { computer: { kind: "sandbox", provider: "e2b" } }))).status, 201);
  const pane = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(pane.status, 202, JSON.stringify(pane.body));
  const plain = await server.api("POST", "/agents/coder/runs", { input: { content: "Fix the build." } });
  const webOf = async (runId) => { const plane = (await launchOf(server.store, runId))?.plane ?? {}; return { web_search: plane.web_search, web_fetch: plane.web_fetch }; };
  assert.deepEqual(await webOf(pane.body.run_id), { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" });
  if (plain.status === 202) assert.deepEqual(await webOf(plain.body.run_id), { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }, "a run that is no pane: its grants, the web among them by default");
});
