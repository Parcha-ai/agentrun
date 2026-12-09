// Serve tells the workflow engine which built-in call tools only read (read-tools.ts builtInEffect, handed to the DSL as
// WorkflowDeps.effectOf): web_fetch, web_search, pdf_pages and llm. A read a sibling's failure cuts is abandoned, never an
// effect of unknown outcome, so the run's failure does not say its siblings' effects are uncertain. Every other tool
// stays a write: cut in flight, it is still counted uncertain. In a learned workflow an MCP tool reads only when the run's
// own pin lists it readOnlyHint and not destructiveHint (learn/replay-calls.ts toolClassOf); else it is a write too.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TOOLS } from "../dist/tools.js";
import { pinAnnotations, READ_TOOLS as REPLAY_READS } from "../dist/learn/replay-calls.js";
import { runLearned } from "../dist/learned-workflow.js";
import { flowAgent, follow, scratch, serve } from "./support.mjs";

const UNCERTAIN = /uncertain|reconcile/i;
const LLM = { type: "object", required: ["text"], properties: { text: { type: "string" } } };

test("builtInEffect: web_fetch, web_search, pdf_pages and llm read; every other built-in, an MCP tool and no tool write", async () => {
  // Imported here, so the end-to-end tests below run (and fail on their own) without it.
  const { READ_TOOLS, builtInEffect } = await import("../dist/read-tools.js");
  assert.deepEqual([...READ_TOOLS].sort(), ["llm", "pdf_pages", "web_fetch", "web_search"]);
  assert.equal(REPLAY_READS, READ_TOOLS, "replay-calls re-exports the one list");
  for (const tool of Object.keys(TOOLS)) assert.equal(builtInEffect(tool), READ_TOOLS.includes(tool) ? "read" : "write", tool);
  for (const tool of ["write", "bash", "web_save", "email_send"]) assert.equal(builtInEffect(tool), "write", tool);
  for (const tool of [undefined, null, 7, "mcp:x/y", "mcp:fake/web_fetch", "LLM"]) assert.equal(builtInEffect(tool), "write", String(tool));
});

/** A parallel of two `llm` calls on the faux model (fixtures/faux-model.mjs): the first fails once the second, which
 *  marks `started` as it starts and answers only after a minute, is in flight. */
const cutRead = (started) => ({
  v: 2, name: "cut-read",
  schemas: { In: { type: "object", additionalProperties: true }, Llm: LLM, Any: {} },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "slow" },
  root: { node: "parallel", label: "both", branches: [
    { node: "call", label: "fails", via: "tool", tool: "llm", args: { prompt: `Fail once ${started} exists.` }, out: "Llm", as: "fast", deadline_s: 60 },
    { node: "call", label: "slow read", via: "tool", tool: "llm", args: { prompt: `Take your time, and mark ${started} as you start.` }, out: "Llm", as: "slow", deadline_s: 60 },
  ] },
});

test("a served run whose branch fails while a sibling llm call is in flight fails without calling that read uncertain", async (t) => {
  const started = join(await scratch(t), "started");
  const { api } = await serve(t);
  const workflow = cutRead(started);
  assert.equal((await api("POST", "/agents", flowAgent(workflow.name, workflow, { tools: ["llm"] }))).status, 201);
  const run = await api("POST", `/agents/${workflow.name}/runs`, { input: {} });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await follow(api, id, ["completed", "failed", "stopped"], { deadlineMs: 60_000 });
  const ended = (await api("GET", `/runs/${id}`)).body;
  assert.equal(ended.status, "failed", JSON.stringify(ended));
  assert.ok(existsSync(started), "the slow read was in flight when its sibling failed");
  assert.match(JSON.stringify(ended), /the provider refused the request/, "the run says why it failed");
  assert.doesNotMatch(JSON.stringify(ended), UNCERTAIN, JSON.stringify(ended));
});

/** A learned workflow's parallel: `held` (a call that answers only once it is cut), then an `llm` call that fails once
 *  the held one is in flight. */
const heldFlow = (held) => ({ name: "held", description: "Two branches", workflow: JSON.stringify({
  v: 2, name: "held",
  schemas: { In: { type: "object", additionalProperties: true }, Any: {}, Llm: LLM },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "held" },
  root: { node: "parallel", label: "both", branches: [
    { node: "call", label: "held", via: "tool", tool: held, args: held === "llm" ? { prompt: "Hold." } : {}, out: "Any", as: "held", deadline_s: 60 },
    { node: "call", label: "fails", via: "tool", tool: "llm", args: { prompt: "Fail." }, out: "Llm", as: "fast", deadline_s: 60 },
  ] },
}) });

/** runLearned on heldFlow(`held`): the held call settles only 200 ms after its signal is aborted (an adapter that does
 *  not stop at once, as a served call that writes its node log first); the failing call throws once the held one began.
 *  `pin`: the run's MCP pin, whose listing of `mcp:fake/hold` is the annotations its learned workflow reads. */
async function learnedCut(held, pin) {
  let began;
  const inFlight = new Promise((resolve) => { began = resolve; });
  const hold = (signal) => (began(), new Promise((_resolve, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(signal.reason), 200), { once: true })));
  const complete = async (args, signal) => {
    if (args.prompt === "Hold.") return hold(signal);
    await inFlight;
    throw new Error("the provider refused the request");
  };
  const nested = { memo: (_key, work) => work(), call: (_name, _args, _key, signal) => hold(signal) };
  const run = {
    workflows: [], granted: ["llm"], env: {}, work: "/nonexistent", complete,
    models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined,
    policy: () => "allow", denyFrom: () => "default", mcpTools: new Map([["mcp:fake/hold", "mcp__fake__hold"]]),
    ...(pin ? { mcpAnnotations: pinAnnotations(pin) } : {}),
  };
  return runLearned(run, heldFlow(held), {}, undefined, undefined, [], nested);
}

test("a learned workflow whose branch fails while a sibling llm call is in flight does not call that read uncertain", async () => {
  const out = await learnedCut("llm");
  assert.equal(out.ended, "failed", JSON.stringify(out));
  assert.match(out.text, /the provider refused the request/, out.text);
  assert.doesNotMatch(out.text, UNCERTAIN, out.text);
});

test("the control: an MCP call in flight when its sibling fails, with no pin to read, is a write, still uncertain", async () => {
  const out = await learnedCut("mcp:fake/hold");
  assert.equal(out.ended, "failed", JSON.stringify(out));
  assert.match(out.text, /1 sibling effect is uncertain/, out.text);
});

/** A run's MCP pin of server `fake` listing `hold` with `annotations` (none: listed with none). */
const pinOf = (annotations) => ({ fake: { url: "http://127.0.0.1:1/mcp", tools: [{ name: "hold", inputSchema: { type: "object" }, ...(annotations ? { annotations } : {}) }] } });

test("an MCP call its run's pin lists readOnlyHint, in flight when its sibling fails, is an abandoned read: not uncertain", async () => {
  const out = await learnedCut("mcp:fake/hold", pinOf({ readOnlyHint: true }));
  assert.equal(out.ended, "failed", JSON.stringify(out));
  assert.match(out.text, /the provider refused the request/, out.text);
  assert.doesNotMatch(out.text, UNCERTAIN, out.text);
});

test("the controls: an MCP call its pin lists unmarked, read-only and destructive, or not at all is a write, still uncertain", async () => {
  const other = { fake: { url: "http://127.0.0.1:1/mcp", tools: [{ name: "other", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } };
  for (const [what, pin] of [["unmarked", pinOf(undefined)], ["empty annotations", pinOf({})], ["read-only and destructive", pinOf({ readOnlyHint: true, destructiveHint: true })], ["not pinned", other]]) {
    const out = await learnedCut("mcp:fake/hold", pin);
    assert.equal(out.ended, "failed", `${what}: ${JSON.stringify(out)}`);
    assert.match(out.text, /1 sibling effect is uncertain/, `${what}: ${out.text}`);
  }
});
