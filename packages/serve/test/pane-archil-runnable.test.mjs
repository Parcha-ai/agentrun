// EXPERIMENTAL (AGENTRUN_PANE_SANDBOX=archil, a Mode 2 server): a pane's commands run in the agent's own Archil sandbox
// (runner/pane-loop.ts), never on the computer its definition names. So a pane start is not refused for that computer
// (an E2B sandbox whose key this server lacks, the computer `agentrun codex` gives a new agent), while every other run
// of the agent, which does run there, still is; and with the switch off, a pane runs on that computer and is refused.
import assert from "node:assert/strict";
import { test } from "node:test";

const { agent, serve, withEnv } = await import("./support.mjs");

const MODE_2 = { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" };
const UNSET = ["E2B_API_KEY", "AGENTRUN_PANE_SANDBOX", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"];
const onE2b = (id) => agent(id, { computer: { kind: "sandbox", provider: "e2b" } });
const pane = { input: { content: "" }, pane: "codex" };

test("a pane on a server that runs panes in the agent's Archil sandbox is not refused for the agent's own computer", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ...MODE_2, AGENTRUN_PANE_SANDBOX: "archil" }, UNSET);
  const server = await serve(t, { runner: false });
  const made = await server.api("POST", "/agents", onE2b("coder"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await server.api("POST", "/agents/coder/runs", pane);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const plain = await server.api("POST", "/agents/coder/runs", { input: { content: "Fix the build." } });
  assert.equal(plain.status, 409, `a run that is no pane runs on the agent's computer: ${JSON.stringify(plain.body)}`);
  assert.match(plain.body.error.message, /E2B_API_KEY/);
});

test("with the switch off, a pane runs on the agent's computer and is refused for it", { timeout: 120_000 }, async (t) => {
  withEnv(t, MODE_2, UNSET);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", onE2b("coder"))).status, 201);
  const refused = await server.api("POST", "/agents/coder/runs", pane);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /E2B_API_KEY/);
});
