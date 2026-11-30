// Every MCP tool call passes the run's one tool gate on the CLI harnesses, claude-agent, codex and opencode, through the
// API: each gets the run's MCP tools as host tools on its own channel for them (Claude Code `mcp__hands__<wire>`, Codex
// a dynamic tool `mcp_<server>__<tool>`, OpenCode `hands_<wire>`). With the server's mcp:fake/* set to deny the call is
// refused and the fake MCP server sees nothing; with no setting it asks, parks, and the owner's allow runs it exactly
// once (or, set to allow while it waits, the setting's allow, the flip waking the run); set to allow it runs once with
// no one asked; with the server's allow_reads its read-only add runs once with no one asked, and (claude-agent and codex)
// a destructive tool still parks, marked destructive, its allow refused without confirm_destructive. The same holds
// through a codemode script (claude-agent) and tools_call (codex). pi's rows are mcp-gate.test.mjs's (deny by key and by mcp:fake/*, the ask, allow by key and by mcp:fake/*).
// claude-agent runs the pinned Agent SDK and Claude CLI against a scripted Messages endpoint; codex the stand-in for
// Codex's app-server, its "model" the turn's text said through serve's gateway; opencode the stand-in for `opencode
// serve`, its model a scripted Responses endpoint. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { withToolSearch } from "./fixtures/claude-tool-search.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { agent, call, clientOwnerSession, follow, scratch, serve as serveOf, whenFree, withEnv } from "./support.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const TOKEN = `not-a-secret-${"mcp-gate-wired-0123"}`;
const json = { "content-type": "application/json" };
const HARNESSES = [...(existsSync("/usr/bin/setpriv") ? ["claude-agent"] : []), "codex", "opencode"];
const OPENCODE = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));
const calls = (fake) => fake.log.filter((entry) => entry.method === "tools/call");

/** The last tool result a Messages conversation holds, as its text; undefined when it holds none. */
function resultIn(messages) {
  const results = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
  const content = results.at(-1)?.content;
  if (results.length === 0) return undefined;
  return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
}

/** serve's gateway on loopback for codex's stand-in: each Responses request answered with the text it carries; `seen`
 *  is those texts, in order. */
async function echoGateway(t) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    const text = JSON.parse(body || "{}").input?.[0]?.content?.[0]?.text ?? "";
    seen.push(text);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

/** serve's gateway on loopback for opencode's stand-in, a Responses model: a request with the add tool and no call's
 *  output yet calls it; one with an output says what the tool said; any other says "Noted.". */
async function callingGateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || "{}");
    const output = (request.input ?? []).find((item) => item.type === "function_call_output")?.output;
    const tool = (request.tools ?? []).find((each) => each.name === "hands_mcp__fake__add");
    const text = output !== undefined ? `The tool said: ${output}` : "Noted.";
    const item = output === undefined && tool
      ? { type: "function_call", id: "fc_add", call_id: "call_add", name: tool.name, arguments: JSON.stringify({ a: 2, b: 3 }), status: "completed" }
      : { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const events = [
      ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: text }] : []),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 10 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}` };
}

/** A server for `harness` with the fake MCP server saved, an owner who can answer approvals, and the run's prompt: its
 *  model calls the fake's `tool` (add by default; claude-agent and codex only for another) with `args`, directly or
 *  `via` tools_call (codex; with 21 more read-only tools granted, so it is offered) or a codemode script (claude-agent). */
async function setup(t, harness, { tool = "add", args = { a: 2, b: 3 }, via, hostApprovals = false } = {}) {
  const viaInput = via === "tools_call" ? { name: `mcp__fake__${tool}`, args } : via === "codemode" ? { script: `return await tools.mcp__fake__${tool}(${JSON.stringify(args)});` } : args;
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  let extra;
  let content;
  if (harness === "claude-agent") {
    const anthropic = await fakeAnthropic({
      // A model that answers from the call's result wherever the conversation holds it: on a resume the CLI goes on
      // past the parked call's result (written into its transcript before it starts) with a turn of its own. The MCP tool
      // is deferred behind the CLI's ToolSearch: the model finds it first (withToolSearch).
      reply: withToolSearch((request) => {
        const said = resultIn(request.messages);
        if (said !== undefined) return { text: `The tool said: ${said}` };
        const name = via ? `mcp__hands__${via}` : `mcp__hands__mcp__fake__${tool}`;
        return request.tools.includes(name) ? { tool: { name, input: viaInput } } : { text: "Noted." };
      }),
    });
    t.after(() => anthropic.close());
    const saved = { ...process.env };
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    delete process.env.AGENT_MODEL_BASE_URL;
    Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: anthropic.url, AGENT_MODEL: "anthropic/claude-haiku-4-5" });
    extra = { harness: "claude-agent", model: "anthropic/claude-haiku-4-5" };
    content = "Add 2 and 3 with the add tool.";
  }
  let model;
  if (harness === "codex") {
    const standIn = join(await scratch(t), "codex-stand-in.mjs");
    await copyStandIn(standIn);
    model = await echoGateway(t);
    withEnv(t, {
      AGENTRUN_CODEX_STANDIN: "1",
      AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
      AGENT_MODEL_BASE_URL: model.url,
      AGENT_MODEL: "gpt-test",
      AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
    }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
    extra = { harness: "codex" };
    content = via === "tools_call" ? `call tools_call ${JSON.stringify({ name: `mcp_fake__${tool}`, args })}` : `call mcp_fake__${tool} ${JSON.stringify(args)}`;
  }
  if (harness === "opencode") {
    const standIn = join(await scratch(t), "opencode-stand-in.mjs");
    await copyFile(OPENCODE, standIn);
    const gateway = await callingGateway(t);
    withEnv(t, {
      AGENTRUN_OPENCODE_STANDIN: "1",
      AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn] }),
      AGENT_MODEL_BASE_URL: gateway.url,
      AGENT_MODEL: "gpt-test",
      AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
    }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
    extra = { harness: "opencode" };
    content = "Add 2 and 3 with the add tool.";
  }
  const server = await serveOf(t, { faux: undefined, accounts: !hostApprovals, hostApprovals, openSetup: !hostApprovals });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  // tools_call is offered only past 20 catalog tools (#2759): 21 read-only ones beside the tool called, all granted.
  const idle = via === "tools_call" ? Array.from({ length: 21 }, (_, index) => `idle_${index}`) : [];
  for (const name of idle) fake.tools[name] = { description: `Idle tool ${name}.`, input: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true }, run: () => ({ content: [{ type: "text", text: "idle" }] }) };
  const saved = await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // The owner's session the test client holds (its one owner on this server), as the console sends an answer.
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = (runId, approvalId, body) => call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(approvalId)}`, headers: { ...json, ...(hostApprovals ? { authorization: `Bearer ${server.token}` } : { cookie, origin }) }, body });
  const answer = async (runId, approvalId, body) => (await answered(runId, approvalId, body)).status;
  const run = async (id) => {
    const made = await whenFree(() => server.api("POST", "/agents", agent(id, { tools: [`mcp:fake/${tool}`, ...idle.map((name) => `mcp:fake/${name}`)], ...extra })));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await whenFree(() => server.api("POST", `/agents/${id}/runs`, { input: { content } }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  return { api: server.api, fake, answer, answered, run, model };
}

const answerOf = async (api, runId) => (await api("GET", `/runs/${runId}`)).body.result?.final_answer ?? "";

/** The resumed call's answer reached the model. Codex's resume runs the parked call again under its own id
 *  (`callId`), hands Codex its result and nudges the turn on (its stand-in only echoes the nudge): its result row reads 5
 *  under that id. Every other harness's model answers from the result. */
async function answered(api, runId, rows, callId) {
  if (callId === undefined) return assert.match(await answerOf(api, runId), /5/);
  const results = rows.filter((row) => row.kind === "tool_result" && row.tool_name === "mcp:fake/add");
  assert.deepEqual(results.map((row) => [row.tool_use_id, row.tool_result_preview]), [[callId, "5"]], JSON.stringify(results));
}

for (const harness of HARNESSES) {
  test(`${harness}: mcp:fake/* set to deny refuses the call, and the MCP server sees nothing`, { timeout: 240_000 }, async (t) => {
    const { api, fake, run } = await setup(t, harness);
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "deny" } })).status, 200);
    const runId = await run(`deny-${harness}`);
    const { last } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 180_000 });
    assert.equal(last.status, "completed");
    assert.match(await answerOf(api, runId), /denied|deny/i);
    assert.equal(calls(fake).length, 0, "nothing was sent");
  });

  test(`${harness}: with no setting the call asks and parks, the MCP server sees nothing, and the owner's allow runs it exactly once`, { timeout: 240_000 }, async (t) => {
    const { api, fake, answer, run, model } = await setup(t, harness);
    const runId = await run(`ask-${harness}`);
    const { rows } = await follow(api, runId, ["input_required"], { deadlineMs: 180_000 });
    const pending = (await api("GET", `/runs/${runId}`)).body.pending;
    assert.deepEqual([pending?.kind, pending?.tool], ["approval", "mcp:fake/add"], JSON.stringify(pending));
    assert.equal(calls(fake).length, 0, "nothing sent while it waits");
    if (harness === "codex") {
      // What parks is Codex's own call id (its dynamicToolCall item's id), the one its Timeline rows carry, by the host's name.
      assert.match(pending.call_id, /^call_[0-9a-f]{20}$/);
      assert.deepEqual([...new Set(rows.filter((row) => row.tool_name === "mcp:fake/add").map((row) => row.tool_use_id))], [pending.call_id], JSON.stringify(rows.filter((row) => row.kind.startsWith("tool"))));
      // The turn ended at the parked result: the stand-in's next request (its answer after the call) never left.
      assert.deepEqual(model.seen, ["Calling mcp_fake__add."]);
    }
    assert.equal(await answer(runId, pending.id, { decision: "allow" }), 204);
    const after = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
    await answered(api, runId, after.rows, harness === "codex" ? pending.call_id : undefined);
    assert.equal(calls(fake).length, 1, "run exactly once");
  });

  test(`${harness}: a call parked on its person, its tool then set to allow, is answered by the setting, the flip alone waking the run: it runs once and its approval row reads allowed by the setting`, { timeout: 240_000 }, async (t) => {
    const { api, fake, run } = await setup(t, harness);
    const runId = await run(`flip-${harness}`);
    await follow(api, runId, ["input_required"], { deadlineMs: 180_000 });
    const pending = (await api("GET", `/runs/${runId}`)).body.pending;
    assert.equal(pending?.kind, "approval", "parked on the call's approval");
    assert.equal(calls(fake).length, 0, "nothing sent while it waits");
    // No one answers: the flip wakes the run, and its claim finds the setting at allow.
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
    const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
    await answered(api, runId, rows, harness === "codex" ? pending.call_id : undefined);
    assert.equal(calls(fake).length, 1, "run exactly once");
    const shown = JSON.stringify(rows.map((r) => `${r.kind}: ${r.summary}`));
    assert.deepEqual(rows.filter((r) => r.kind === "tool_approval_requested").map((r) => r.summary.split(":")[0]), ["Allowed by the tool's setting"], shown);
  });

  if (harness === "claude-agent") test(`${harness}: a read parked under ask, then Allow reads turned on, runs with no one's answer: the save alone wakes the run, and its approval row reads allowed by the setting`, { timeout: 240_000 }, async (t) => {
    const { api, fake, run } = await setup(t, harness);
    const runId = await run(`reads-wake-${harness}`);
    await follow(api, runId, ["input_required"], { deadlineMs: 180_000 });
    assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.tool, "mcp:fake/add");
    assert.equal(calls(fake).length, 0, "nothing sent while it waits");
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { allow_reads: true } })).status, 200);
    const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
    assert.match(await answerOf(api, runId), /5/);
    assert.equal(calls(fake).length, 1, "run exactly once");
    const shown = JSON.stringify(rows.map((r) => `${r.kind}: ${r.summary}`));
    assert.deepEqual(rows.filter((r) => r.kind === "tool_approval_requested").map((r) => r.summary.split(":")[0]), ["Allowed by the tool's setting"], shown);
  });

  test(`${harness}: mcp:fake/* with allow_reads runs the read-only add (its pin's mark) once with no one asked`, { timeout: 240_000 }, async (t) => {
    const { api, fake, run } = await setup(t, harness);
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { allow_reads: true } })).status, 200);
    const runId = await run(`reads-${harness}`);
    const { last } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 180_000 });
    assert.equal(last.status, "completed", "no one was asked");
    assert.match(await answerOf(api, runId), harness === "codex" ? /^mcp_fake__add returned: 5/ : /The tool said: 5/);
    assert.equal(calls(fake).length, 1);
  });

  // A destructive tool on a CLI harness (opencode's scripted model calls add alone; pi's row is mcp-allow-reads.test.mjs's).
  if (harness !== "opencode") for (const hostApprovals of [false, true]) test(`${harness} (${hostApprovals ? "delegated host" : "owner"}): a destructive MCP tool (its pin's mark) parks with pending.destructive, an allow without confirm_destructive is 422 and sends nothing, and a confirmed allow runs it once`, { timeout: 240_000 }, async (t) => {
    const { api, fake, answer, answered, run } = await setup(t, harness, { tool: "delete_thing", args: { id: "x1" }, hostApprovals });
    // allow_reads lifts no destructive tool: it still asks.
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { allow_reads: true } })).status, 200);
    const runId = await run(`destructive-${harness}`);
    await follow(api, runId, ["input_required"], { deadlineMs: 180_000 });
    const pending = (await api("GET", `/runs/${runId}`)).body.pending;
    assert.deepEqual([pending?.kind, pending?.tool, pending?.destructive], ["approval", "mcp:fake/delete_thing", true], JSON.stringify(pending));
    const unconfirmed = await answered(runId, pending.id, { decision: "allow" });
    assert.equal(unconfirmed.status, 422, unconfirmed.text);
    assert.match(unconfirmed.text, /confirm_destructive/);
    assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.id, pending.id, "the call still waits");
    assert.equal(calls(fake).length, 0, "nothing sent on an unconfirmed allow");
    assert.equal(await answer(runId, pending.id, { decision: "allow", confirm_destructive: true }), 204);
    const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
    assert.equal(last.status, "completed");
    assert.deepEqual(calls(fake).map((entry) => entry.tool), ["delete_thing"], "run exactly once");
  });

  // Through a codemode script (claude-agent; Codex keeps its own code mode) and tools_call (codex; Claude Code defers MCP
  // tools behind its own ToolSearch, so it is never offered tools_call, #2759): each nested call is held to its tool's
  // mark as a direct call is.
  const via = harness === "claude-agent" ? "codemode" : "tools_call";
  if (harness !== "opencode") {
    test(`${harness}: under allow_reads the read-only add called through ${via} runs once with no one asked`, { timeout: 240_000 }, async (t) => {
      const { api, fake, run } = await setup(t, harness, { via });
      assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { allow_reads: true } })).status, 200);
      const runId = await run(`reads-${via}-${harness}`);
      const { last, rows } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 180_000 });
      assert.equal(last.status, "completed", "no one was asked");
      assert.deepEqual(rows.filter((row) => row.kind === "tool_approval_requested"), [], "no approval row");
      assert.match(await answerOf(api, runId), /5/);
      assert.deepEqual(calls(fake).map((entry) => entry.tool), ["add"]);
    });
  }
  if (harness !== "opencode") {
    test(`${harness}: under allow_reads a write called through ${via} parks unmarked, and a destructive one parks with pending.destructive and refuses an allow without confirm_destructive; denied, neither is sent`, { timeout: 240_000 }, async (t) => {
      for (const [tool, args, destructive] of [["slow_write", { line: "x", seconds: 0 }, undefined], ["delete_thing", { id: "x1" }, true]]) {
        const { api, fake, answer, answered, run } = await setup(t, harness, { tool, args, via });
        assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { allow_reads: true } })).status, 200);
        const runId = await run(`via-${tool}-${harness}`);
        await follow(api, runId, ["input_required"], { deadlineMs: 180_000 });
        const pending = (await api("GET", `/runs/${runId}`)).body.pending;
        assert.deepEqual([pending?.kind, pending?.tool, pending?.destructive], ["approval", `mcp:fake/${tool}`, destructive], JSON.stringify(pending));
        if (destructive) assert.equal((await answered(runId, pending.id, { decision: "allow" })).status, 422);
        assert.equal(await answer(runId, pending.id, { decision: "deny" }), 204);
        await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
        assert.equal(calls(fake).length, 0, `${tool}: never sent`);
      }
    });
  }

  test(`${harness}: mcp:fake/* set to allow runs the call once with no one asked`,{ timeout: 240_000 }, async (t) => {
    const { api, fake, run } = await setup(t, harness);
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
    const runId = await run(`allow-${harness}`);
    const { last } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 180_000 });
    assert.equal(last.status, "completed");
    assert.match(await answerOf(api, runId), harness === "codex" ? /^mcp_fake__add returned: 5/ : /The tool said: 5/);
    assert.equal(calls(fake).length, 1);
  });
}
