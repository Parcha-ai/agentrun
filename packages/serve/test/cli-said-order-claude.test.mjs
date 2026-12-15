// claude-agent's record keeps the order its model said things in: on the real pinned Claude CLI against a fake Anthropic
// endpoint, a turn of text, then a call, then text has the call's start on the record between the two model messages,
// for a host tool and for a call of the CLI's own (its WebSearch) alike, so a turn's answer is told by what it said
// after its last call.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, follow, journalOf, serve } from "./support.mjs";

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";
const skip = !existsSync("/usr/bin/setpriv") && "no setpriv here";

async function claudeServe(t, fake) {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` });
  return serve(t, { faux: undefined });
}

/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";

/** The root's record as the said-nothing rule reads it: model messages (with their text), call starts, turn bounds. */
const recordOf = (entries) =>
  entries
    .filter((e) => e.conversationId === entries[0]?.conversationId)
    .map((e) => (e.kind === "agentrun.message" ? `message:${e.data?.role}:${JSON.stringify(String(e.data?.text ?? "").trim())}` : e.kind === "agentrun.call.start" ? `call:${e.data?.tool}` : e.kind === "agentrun.turn.start" ? "turn" : e.kind === "agentrun.turn.end" ? "end" : undefined))
    .filter(Boolean);

/** A record's first turn, up to its end, without the model messages that say nothing (the rule reads past them). */
const firstTurn = (record) => record.slice(0, record.indexOf("end") + 1).filter((entry) => entry !== 'message:model:""');

test("a claude-agent turn of text, a host tool's call, then text keeps that order on the run's record", { timeout: 180_000, skip }, async (t) => {
  let step = 0;
  const fake = await fakeAnthropic({
    reply: (request) => {
      const reader = request.tools.find((name) => name.endsWith("read_skill_file"));
      if (step === 0 && reader) {
        step = 1;
        return { text: "Let me check.", tool: { name: reader, input: { skill: "cite", path: "reference/sources.md" } } };
      }
      return { text: "Primary sources first." };
    },
  });
  t.after(() => fake.close());
  const { api, data } = await claudeServe(t, fake);
  const skills = { "cite/SKILL.md": "---\nname: cite\ndescription: How to cite.\n---\nRead reference/sources.md.\n", "cite/reference/sources.md": "primary first\n" };
  assert.equal((await api("POST", "/agents", { ...agent("reader", { harness: "claude-agent", model: `anthropic/${MODEL}`, skills: ["cite"] }), skills })).status, 201);
  const run = await api("POST", "/agents/reader/runs", { input: { content: "Check, then answer." } });
  await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const entries = journalOf(data, run.body.run_id);
  assert.deepEqual(recordOf(entries), ['message:person:"Check, then answer."', "turn", 'message:model:"Let me check."', "call:read_skill_file", 'message:model:"Primary sources first."', "end"]);
  // The host's own start, not one of the CLI's own: a host tool's call never nests.
  const start = entries.find((e) => e.kind === "agentrun.call.start" && e.data?.tool === "read_skill_file");
  assert.equal(start?.data?.nests, undefined, `the host tool's start is the host's: ${JSON.stringify(start?.data)}`);
});

test("a claude-agent turn of text, the CLI's own WebSearch, then text has the search's call on the run's record between the two texts, and on its Timeline", { timeout: 180_000, skip }, async (t) => {
  let step = 0;
  const fake = await fakeAnthropic({
    reply: (request) => {
      if (request.tools.includes("web_search")) return { search: { query: "capital of France", results: [{ title: "Paris", url: "https://example.com/paris" }], text: "Paris is the capital." } };
      if (step === 0 && request.tools.includes("WebSearch")) {
        step = 1;
        return { text: "Let me search.", tool: { name: "WebSearch", input: { query: "capital of France" } } };
      }
      return { text: "Paris." };
    },
  });
  t.after(() => fake.close());
  const { api, data } = await claudeServe(t, fake);
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  assert.equal((await api("POST", "/agents", agent("searcher", { harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["web_search"] }))).status, 201);
  const run = await api("POST", "/agents/searcher/runs", { input: { content: "Search, then answer." } });
  const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  assert.ok(fake.messages().some((m) => m.tools.includes("web_search")), "the CLI's WebSearch ran its search");
  assert.deepEqual(recordOf(journalOf(data, run.body.run_id)), ['message:person:"Search, then answer."', "turn", 'message:model:"Let me search."', "call:web_search", 'message:model:"Paris."', "end"]);
  const call = rows.find((row) => row.kind === "tool_use" && row.tool_name === "web_search");
  assert.ok(call, `the search is on the Timeline: ${JSON.stringify(rows.map((row) => [row.kind, row.tool_name]))}`);
  const result = rows.find((row) => row.kind === "tool_result" && row.tool_use_id === call.tool_use_id);
  assert.match(JSON.stringify(result ?? null), /example\.com\/paris/, "with its end, and what the search found");
});

test("a claude-agent turn of text, the CLI's own WebSearch, then nothing is asked once to go on, and fails with no answer when it says nothing again", { timeout: 180_000, skip }, async (t) => {
  let step = 0;
  const fake = await fakeAnthropic({
    reply: (request) => {
      if (request.tools.includes("web_search")) return { search: { query: "capital of France", results: [{ title: "Paris", url: "https://example.com/paris" }], text: "Paris is the capital." } };
      if (step === 0 && request.tools.includes("WebSearch")) {
        step = 1;
        return { text: "Let me search.", tool: { name: "WebSearch", input: { query: "capital of France" } } };
      }
      // After the search, and in the turn the server asks to go on: nothing.
      return { text: "" };
    },
  });
  t.after(() => fake.close());
  const { api, data } = await claudeServe(t, fake);
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  assert.equal((await api("POST", "/agents", agent("searcher", { harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["web_search"] }))).status, 201);
  const started = await api("POST", "/agents/searcher/runs", { input: { content: "Search, then answer." } });
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const record = recordOf(journalOf(data, started.body.run_id));
  assert.deepEqual(firstTurn(record), ['message:person:"Search, then answer."', "turn", 'message:model:"Let me search."', "call:web_search", "end"], `the line, then the search, then the turn's end: ${JSON.stringify(record)}`);
  assert.deepEqual([run.status, run.error?.code, run.error?.details], ["failed", "run_failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 1, "asked once to go on");
});
