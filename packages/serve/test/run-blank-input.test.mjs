// A run a caller starts with an input that says nothing (its content empty, or spaces and line breaks alone, and no other
// field or file) is refused 422 at input.content before anything is held or launched: it has no message to work on. The
// Claude CLI sends the model "(no content)" for an empty one, a gateway that drops an empty message then sends its
// provider none ("messages: at least one message is required"), and a blank one makes no model call at all and ends with
// no answer. A trigger's target may keep an empty content, since its firing adds its own line, and so may a pane, a session
// a person types into (agent-workspace.test.mjs starts panes with one).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blankInputIssue } from "../dist/validate.js";
import { agent, scratch, serve, withEnv } from "./support.mjs";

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

test("the hosted per-member Codex agent starts blank: its definition, `agentrun codex`'s own (ownAgent) under a workspace-prefixed id, is no native job", { timeout: 60_000 }, async (t) => {
  // A `docker` first on PATH that answers the server's probe, so a Docker sandbox is the server's default place, as a
  // hosted server's sandbox is.
  const bin = join(await scratch(t), "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 27.0.0-fake; exit 0; fi\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), PATH: `${bin}:${process.env.PATH}` }, ["AGENTRUN_BOXES", "AGENTRUN_DOCKER_IMAGE"]);
  const { api } = await serve(t, { runner: false });
  // As `agentrun codex` makes it (lib/pane.mjs ownAgent): the server's default sandbox place, unattended, read, write and
  // bash, and no `native`; its id prefixed with the member's workspace, as a hosted front door makes a create's id.
  const given = (await api("GET", "/capabilities")).body?.places?.default_place;
  assert.equal(given?.mode, "sandbox", JSON.stringify(given));
  const definition = { id: "w1000000001-codex-0123456789ab", name: "codex", instructions: "You are the caller's Codex agent.", harness: "codex", place: { mode: "sandbox", box: given.box }, approvals: "never", tools: ["read", "write", "bash"] };
  const made = await api("POST", "/agents", { definition });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  // `agentrun codex`'s blank start: no task, so an empty content; the run then waits for its first terminal.
  const started = await api("POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.ok(!["failed", "cancelled"].includes(run.status), `started, not refused: ${run.status}`);
});
