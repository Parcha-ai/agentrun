// Serve tells the workflow engine which built-in call tools only read (read-tools.ts builtInEffect, handed to the DSL as
// WorkflowDeps.effectOf): web_fetch, web_search, pdf_pages and llm. A read a sibling's failure cuts is abandoned, never an
// effect of unknown outcome, so the run's failure does not say its siblings' effects are uncertain. Every other tool
// stays a write: cut in flight, it is still counted uncertain. In a learned workflow an MCP tool reads only when the run's
// own pin lists it readOnlyHint and not destructiveHint (learn/replay-calls.ts toolClassOf); else it is a write too. A
// served run declares reads only once its run journal can take one back (the recovery driver's `retracts`): until then a
// cut read stays uncertain, as a later claim reads it. A read its deadline cut and that is retried answers from its retry:
// the cut attempt records nothing.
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
  // The list names the tools by their own constants' values (read-tools.ts imports none of them).
  const [{ WEB_FETCH_TOOL }, { WEB_SEARCH_TOOL }, { PDF_PAGES_TOOL }, { LLM_TOOL }] = await Promise.all(["web-fetch", "web-search", "pdf-pages", "llm"].map((m) => import(`../dist/${m}.js`)));
  assert.deepEqual(READ_TOOLS, [WEB_FETCH_TOOL, WEB_SEARCH_TOOL, PDF_PAGES_TOOL, LLM_TOOL]);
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

test("a served run whose branch fails while a sibling llm call is in flight fails in its sibling's words", async (t) => {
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
  // A guard, not a change: serve's run journal cannot take back a read yet, so withRecovery keeps no effectOf and a served
  // run is as it was. Whether the cut call is also counted uncertain depends on when its adapter settles after the cut
  // (one that settles at once is a settled failure), so it is not asserted here: the DSL's own case (recovery-read-effects,
  // "on a journal without retract a read is no read") pins the gate with an adapter whose settle it controls.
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

/** A learned workflow of one `llm` read, cut at its deadline and retried once on the timeout. */
const lateFlow = { name: "late", description: "One read, retried", workflow: JSON.stringify({
  v: 2, name: "late",
  schemas: { In: { type: "object", additionalProperties: true }, Llm: LLM },
  input: { schemaId: "In" },
  output: { schemaId: "Llm", path: "said" },
  root: { node: "call", label: "say", via: "tool", tool: "llm", args: { prompt: "Say." }, out: "Llm", as: "said", deadline_s: 0.5, retry: { attempts: 2, on: ["timeout"], backoff_s: 0 } },
}) };

test("a learned workflow's read cut at its deadline and retried answers from its retry: the cut attempt's late answer is never recorded, nor read by a rerun", async () => {
  // The first attempt answers LATE 50 ms after its deadline cuts it, while the retry is still out; the retry answers FRESH
  // 150 ms in, so the late answer would be stored first.
  let calls = 0;
  const answer = (text) => ({ text, model: "m", usage: null, cost_usd: null });
  const complete = async (_args, signal) => {
    calls += 1;
    if (calls === 1) return new Promise((resolve) => signal.addEventListener("abort", () => setTimeout(() => resolve(answer("LATE")), 50), { once: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    return answer("FRESH");
  };
  // The nested call's memo as a served one keeps it (runner/adapters/pi.ts): read; else run, and the first answer stored wins.
  const memo = new Map();
  const nested = {
    memo: async (key, work) => { if (memo.has(key)) return memo.get(key); const value = await work(); if (!memo.has(key)) memo.set(key, value); return memo.get(key); },
    call: async () => { throw new Error("no MCP call here"); },
  };
  const run = {
    workflows: [], granted: ["llm"], env: {}, work: "/nonexistent", complete,
    models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined,
    policy: () => "allow", denyFrom: () => "default",
  };
  const out = await runLearned(run, lateFlow, {}, undefined, undefined, [], nested);
  assert.equal(out.ended, "complete", JSON.stringify(out));
  assert.match(out.text, /FRESH/, out.text);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([...memo.values()].map((box) => box?.value?.text), ["FRESH"], `only the retry's answer is recorded: ${JSON.stringify([...memo])}`);
  // A rerun (after a park) reads the same answer at the same key and calls nothing.
  const again = await runLearned(run, lateFlow, {}, undefined, undefined, [], nested);
  assert.match(again.text, /FRESH/, again.text);
  assert.equal(calls, 2, "the rerun sent nothing");
});

/** A learned workflow of one MCP read (`mcp:fake/hold`, its pin listing readOnlyHint), cut at its deadline and retried
 *  once on the timeout. */
const lateMcpFlow = { name: "late-mcp", description: "One MCP read, retried", workflow: JSON.stringify({
  v: 2, name: "late-mcp",
  schemas: { In: { type: "object", additionalProperties: true }, Any: {} },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "said" },
  root: { node: "call", label: "look", via: "tool", tool: "mcp:fake/hold", args: {}, out: "Any", as: "said", deadline_s: 0.5, retry: { attempts: 2, on: ["timeout"], backoff_s: 0 } },
}) };

test("a learned workflow's MCP read cut at its deadline and retried answers from its retry, and a rerun reads the retry's answer, never the cut attempt's", async () => {
  // Nested calls as a served run keeps them (NestedCalls): each recorded under its key once it answers, a recorded key
  // answered from its record (fresh: false). The first attempt answers LATE 50 ms after its deadline cuts it, while the
  // retry is out; the retry answers FRESH 150 ms in.
  const records = new Map();
  const memos = new Map();
  let sent = 0;
  const nested = {
    memo: async (key, value) => { if (memos.has(key)) return memos.get(key); const v = typeof value === "function" ? await value() : value; if (!memos.has(key)) memos.set(key, v); return memos.get(key); },
    call: async (_name, _args, key, signal) => {
      if (records.has(key)) return { ...records.get(key), fresh: false };
      sent += 1;
      const text = sent === 1
        ? await new Promise((resolve) => signal.addEventListener("abort", () => setTimeout(() => resolve(JSON.stringify({ said: "LATE" })), 50), { once: true }))
        : await new Promise((resolve) => setTimeout(() => resolve(JSON.stringify({ said: "FRESH" })), 150));
      if (!records.has(key)) records.set(key, { text });
      return { text, fresh: true };
    },
  };
  const run = {
    workflows: [], granted: [], env: {}, work: "/nonexistent",
    models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined,
    policy: () => "allow", denyFrom: () => "default", mcpTools: new Map([["mcp:fake/hold", "mcp__fake__hold"]]),
    mcpAnnotations: pinAnnotations(pinOf({ readOnlyHint: true })),
  };
  const out = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.equal(out.ended, "complete", JSON.stringify(out));
  assert.match(out.text, /FRESH/, out.text);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // A rerun (after a park) reads the same records in the same order: it sends nothing and answers as the run did.
  const again = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.equal(again.ended, "complete", JSON.stringify(again));
  assert.match(again.text, /FRESH/, `the rerun answers as the run did: ${again.text}`);
  assert.equal(sent, 2, "the rerun sent nothing");
});

/** Nested calls as a served run keeps them (NestedCalls), the first send answering by `first(signal)` and later ones
 *  FRESH 150 ms in; `sent()` counts sends. */
const nestedOf = (first, { holdKeptMs = 0 } = {}) => {
  const records = new Map();
  const memos = new Map();
  const writing = new Set();
  let sent = 0;
  return {
    records, memos, sent: () => sent,
    memo: async (key, value) => {
      // As the kernel's drive does (an effect of its own per key): a second write of a key still being written is refused.
      if (writing.has(key)) throw new Error(`effect nested:${key} is already running in this drive`);
      if (memos.has(key)) return memos.get(key);
      const v = typeof value === "function" ? await value() : value;
      writing.add(key);
      try {
        if (!memos.has(key)) memos.set(key, v);
        // A kept mark's commit that the deadline outlasts: recorded, then answered only after the cut.
        if (holdKeptMs && key.startsWith("cut:") && v === false) await new Promise((resolve) => setTimeout(resolve, holdKeptMs));
      } finally {
        writing.delete(key);
      }
      return memos.get(key);
    },
    call: async (_name, _args, key, signal) => {
      if (records.has(key)) return { ...records.get(key), fresh: false };
      sent += 1;
      const text = sent === 1 ? await first(signal) : await new Promise((resolve) => setTimeout(() => resolve(JSON.stringify({ said: "FRESH" })), 150));
      if (!records.has(key)) records.set(key, { text });
      return { text, fresh: true };
    },
  };
};
const mcpRun = (annotations) => ({
  workflows: [], granted: [], env: {}, work: "/nonexistent",
  models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined,
  policy: () => "allow", denyFrom: () => "default", mcpTools: new Map([["mcp:fake/hold", "mcp__fake__hold"]]),
  mcpAnnotations: pinAnnotations(pinOf(annotations)),
});

test("a learned workflow's MCP write that answers as its deadline cuts it is never sent again on a timeout retry: it may have landed", async () => {
  // The write answers in its abort handler: settled after the cut, before the engine reads it.
  const nested = nestedOf((signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(JSON.stringify({ said: "LANDED" })), { once: true })));
  const out = await runLearned(mcpRun({ destructiveHint: true }), lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.notEqual(out.ended, "complete", JSON.stringify(out));
  assert.equal(nested.sent(), 1, `the write was sent once, never retried: ${JSON.stringify(out)}`);
});

test("a learned workflow's MCP read that answered, its kept mark lost to a crash, keeps its answer on the rerun: nothing went on from a retry", async () => {
  const nested = nestedOf(async () => JSON.stringify({ said: "ONLY" }));
  const run = mcpRun({ readOnlyHint: true });
  const out = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.match(out.text, /ONLY/, out.text);
  // The process stopped between the answer's record and its mark: drop the mark.
  const mark = [...nested.memos.keys()].find((key) => key.startsWith("cut:"));
  assert.ok(mark && nested.memos.get(mark) === false, `the run marked its answer kept: ${JSON.stringify([...nested.memos])}`);
  nested.memos.delete(mark);
  const from = Date.now();
  const again = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.equal(again.ended, "complete", JSON.stringify(again));
  assert.match(again.text, /ONLY/, `the rerun keeps the recorded answer: ${again.text}`);
  assert.equal(nested.sent(), 1, "the rerun sent nothing");
  assert.ok(Date.now() - from < 400, "never waited out a deadline it was not cut by");
});

test("a learned workflow's MCP read marked kept as its deadline cuts it is answered by its retry from its own record: the run and its rerun answer alike", async () => {
  // The answer is recorded and marked kept, and that mark's commit outlasts the 0.5 s deadline: the engine reads the
  // answer cut and retries.
  const nested = nestedOf((signal) => new Promise((resolve) => setTimeout(() => resolve(JSON.stringify({ said: "ONLY" })), 300)), { holdKeptMs: 400 });
  const run = mcpRun({ readOnlyHint: true });
  const out = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.equal(out.ended, "complete", JSON.stringify(out));
  assert.match(out.text, /ONLY/, `the retry answers from the kept attempt's record: ${out.text}`);
  assert.equal(nested.sent(), 1, "the retry sent nothing");
  const again = await runLearned(run, lateMcpFlow, {}, undefined, undefined, [], nested);
  assert.match(again.text, /ONLY/, `the rerun answers as the run did: ${again.text}`);
  assert.equal(nested.sent(), 1, "the rerun sent nothing");
});
