// A run a caller starts with an input that says nothing (its content empty, or spaces and line breaks alone, and no other
// field or file) is refused 422 at input.content before anything is held or launched: it has no message to work on. The
// Claude CLI sends the model "(no content)" for an empty one, a gateway that drops an empty message then sends its
// provider none ("messages: at least one message is required"), and a blank one makes no model call at all and ends with
// no answer. A trigger's target may keep an empty content, since its firing adds its own line, and so may a pane, a session
// a person types into (agent-workspace.test.mjs starts panes with one).
import assert from "node:assert/strict";
import { test } from "node:test";
import { blankInputIssue } from "../dist/validate.js";
import { agent, serve, withEnv } from "./support.mjs";

test("an input whose content is blank and that gives no other field says nothing; any other input says something", () => {
  for (const input of [{ content: "" }, { content: "   " }, { content: "\n\t \n" }, {}, { content: "", other: undefined }]) {
    assert.deepEqual(blankInputIssue(input), { field: "input.content", reason: "missing", message: "input.content is empty: a run needs a message to work on", fix: "Send the run's message in input.content." }, JSON.stringify(input));
  }
  for (const input of [{ content: "hi" }, { content: " . " }, { content: "", company: "Stripe" }, { company: "Stripe" }, { content: "", limit: 0 }]) {
    assert.equal(blankInputIssue(input), undefined, JSON.stringify(input));
  }
});

test("POST /agents/{id}/runs refuses a blank input 422 at input.content and starts no run; a run with a message starts", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("alpha"))).status, 201);
  for (const content of ["", "  ", "\n"]) {
    const refused = await api("POST", "/agents/alpha/runs", { input: { content } });
    assert.equal(refused.status, 422, `${JSON.stringify(content)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error.code, "input_invalid");
    assert.deepEqual(refused.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]]);
  }
  assert.equal((await api("GET", "/runs?agent=alpha")).body.runs.length, 0, "no run was started");
  const started = await api("POST", "/agents/alpha/runs", { input: { content: "Say hi." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
});

test("a run on a harness whose sessions take a TUI (Codex's, claude-agent's) starts blank: its first turn is its first client's message; any other harness's is refused", { timeout: 60_000 }, async (t) => {
  // A gateway every harness can run on (runner: false, so nothing runs): each agent below is runnable here.
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` });
  const { api } = await serve(t, { runner: false });
  for (const [id, harness] of [["coder", "codex"], ["claude", "claude-agent"], ["plain", undefined]]) assert.equal((await api("POST", "/agents", agent(id, harness ? { harness } : {}))).status, 201);
  for (const id of ["coder", "claude"]) {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "" } });
    assert.equal(started.status, 202, `${id}: ${JSON.stringify(started.body)}`);
  }
  assert.equal((await api("POST", "/agents/plain/runs", { input: { content: "" } })).status, 422);
});

test("a native job on one of those harnesses is refused blank: its source's own session runs it, with no front a terminal attaches to", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` });
  const server = await serve(t, { runner: false });
  for (const [id, runtime, harness] of [["native-claude", "claude-code", "claude-agent"], ["native-codex", "codex", "codex"]]) {
    const native = { runtime, project: "/fixture/project", selector: { kind: "project" }, machine_id: "machine-1", fingerprint: "f", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true }, connected: true };
    await server.store.agents.create({ id, name: id }, { id: `${id}-rev`, kind: "agentic", body: { instructions: "Work in the project.", harness, native } });
    const refused = await server.api("POST", `/agents/${id}/runs`, { input: { content: "" } });
    assert.equal(refused.status, 422, `${id}: ${JSON.stringify(refused.body)}`);
    assert.deepEqual(refused.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]], id);
  }
  assert.equal((await server.api("GET", "/runs?agent=native-claude")).body.runs.length, 0, "no run was started");
});
