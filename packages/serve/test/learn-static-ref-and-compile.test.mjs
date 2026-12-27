import assert from "node:assert/strict";
import { test } from "node:test";
import * as dsl from "@parcha/agentrun-dsl";
import { added, DRAFT_PATH, README_PATH, readme } from "./learn-format-support.mjs";

const {
  CAPS,
  answerTierProblems,
  checkDraft,
  compactStateProblems,
  hasStaticReferenceCalls,
  quoteCheckProblems,
  repickSiteOf,
} = await import("../dist/learn/check.js");
const { repickRewrite } = await import("../dist/learn/repick.js");
const compile = await import("../dist/learn/compile.js");
const { LEARNED_MODEL_CONCURRENCY, STATIC_REF_STATE_MAX_CHARS, runLearned } = await import("../dist/learned-workflow.js");
const { runnableDecisionProvidersIn } = await import("../dist/decisions.js");

const QUOTES_NESTED = { predicate: "quote_missing", path: "decision.answer.evidence", field: "quote", pages: ["page"] };

function wrapperRefDraft({ refArgs = {}, padChars = 0 } = {}) {
  const pad = padChars > 0 ? ` ${"x".repeat(padChars)}` : "";
  return {
    v: 2,
    name: "classify-item",
    schemas: {
      Input: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      Page: { type: "object" },
      Catalog: { type: "object" },
      Facts: { type: "object", properties: { summary: { type: "string" }, quotes: { type: "array", items: { type: "object", properties: { url: { type: "string" }, quote: { type: "string" } }, required: ["url", "quote"] } } }, required: ["summary", "quotes"] },
      Evidence: { type: "object", properties: { url: { type: "string" }, quote: { type: "string" } }, required: ["url", "quote"] },
      Answer: { type: "object", properties: { category: { type: "string" }, evidence: { type: "array", items: { $ref: "#/definitions/Evidence" } } }, required: ["category", "evidence"] },
      Decision: { type: "object", properties: { answer: { $ref: "#/definitions/Answer" }, escalate: { type: "boolean" }, escalate_reason: { type: "string" } }, required: ["answer", "escalate", "escalate_reason"] },
    },
    input: { schemaId: "Input" },
    output: { schemaId: "Answer", path: "decision.answer" },
    root: {
      node: "chain",
      steps: [
        { node: "call", label: "fetch_page", via: "tool", tool: "web_fetch", args: { url: "{url}" }, out: "Page", as: "page", deadline_s: 30 },
        { node: "call", label: "load_catalog", via: "tool", tool: "mcp:ref/list_codes", args: refArgs, out: "Catalog", as: "catalog", deadline_s: 30 },
        { node: "extract", label: "facts", instructions: `Copy compact facts and verbatim quotes from the page.${pad}`, state: { page: "{page}" }, out: "Facts", as: "facts", tier: "fast" },
        {
          node: "loop",
          label: "repick",
          maxIters: 2,
          until: { predicate: "not", of: QUOTES_NESTED },
          body: {
            node: "decide",
            label: "answer",
            instructions: "Choose category directly from catalog using facts; set escalate true if genuinely ambiguous. If draft is not null, fix quotes.",
            state: { facts: "{facts}", catalog: "{catalog}", draft: "{decision?}" },
            out: "Decision",
            as: "decision",
          },
        },
        { node: "escalate", label: "quotes", when: QUOTES_NESTED, kind: "quote_missing", stage: "answer", summary: "Quote not found in fetched page." },
        { node: "escalate", label: "uncertain", when: { predicate: "field_true", path: "decision.escalate" }, kind: "needs_review", stage: "answer", summary: "Uncertain: {decision.escalate_reason}" },
      ],
    },
  };
}

test("CAPS.file is 48 KB so rich workflows and host repick rewrites past 16 KB pass checks", () => {
  assert.equal(CAPS.file, 49_152);
  const doc = wrapperRefDraft({ padChars: 18_000 });
  const text = JSON.stringify(doc);
  assert.ok(Buffer.byteLength(text) > 16_384 && Buffer.byteLength(text) < CAPS.file);
  const tools = ["web_fetch", "mcp:ref/list_codes"];
  assert.deepEqual(checkDraft({ changes: [added(DRAFT_PATH, text), added(README_PATH, readme)], tools, dsl }), []);
  const rewritten = repickRewrite(doc, repickSiteOf(doc), 150_000);
  assert.ok(rewritten, "repickRewrite handles nested output.path decision.answer");
  const rwText = JSON.stringify(rewritten);
  assert.ok(Buffer.byteLength(rwText) > 16_384 && Buffer.byteLength(rwText) < CAPS.file);
  assert.deepEqual(checkDraft({ changes: [added(DRAFT_PATH, rwText), added(README_PATH, readme)], tools, dsl, repick: true }), []);
});

test("compactStateProblems allows constant-argument static reference calls directly in off-fast-tier state maps while still refusing per-run, mapped, looped, or quoted calls", () => {
  const doc = wrapperRefDraft({ refArgs: { version: "v1" } });
  assert.equal(hasStaticReferenceCalls(doc), true);
  assert.deepEqual(compactStateProblems(doc), []);
  assert.deepEqual(answerTierProblems(doc), []);
  assert.deepEqual(quoteCheckProblems(doc), []);

  // Any placeholder in args makes it a per-run fetch -> refused off fast tier.
  const dynamicRef = wrapperRefDraft({ refArgs: { group: "{url}" } });
  assert.equal(hasStaticReferenceCalls(dynamicRef), false);
  assert.equal(compactStateProblems(dynamicRef).length, 1);
  assert.match(compactStateProblems(dynamicRef)[0], /"\{catalog\}"/);

  // A constant-arg call named in quote_missing.pages is treated as a page -> refused off fast tier.
  const quotedRef = wrapperRefDraft({ refArgs: {} });
  quotedRef.root.steps[3].until.of.pages = ["page", "catalog"];
  quotedRef.root.steps[4].when.pages = ["page", "catalog"];
  assert.equal(hasStaticReferenceCalls(quotedRef), false);
  assert.equal(compactStateProblems(quotedRef).length, 1);
  assert.match(compactStateProblems(quotedRef)[0], /"\{catalog\}"/);

  // A constant-arg call inside a map or loop is NOT a static reference call -> refused off fast tier.
  const mappedRef = {
    v: 2, name: "m", schemas: {}, output: { schemaId: "V", path: "verdict" },
    root: {
      node: "chain",
      steps: [
        { node: "map", label: "each", itemsPath: "items", as: "catalog", body: { node: "call", label: "c", via: "tool", tool: "mcp:ref/list_codes", args: {}, out: "C", as: "one", deadline_s: 30 } },
        { node: "decide", label: "answer", instructions: "Decide.", state: { catalog: "{catalog}" }, out: "V", as: "verdict" },
      ],
    },
  };
  assert.equal(hasStaticReferenceCalls(mappedRef), false);
  assert.equal(compactStateProblems(mappedRef).length, 1);

  const loopedRef = {
    v: 2, name: "l", schemas: {}, output: { schemaId: "V", path: "verdict" },
    root: {
      node: "chain",
      steps: [
        { node: "loop", label: "poll", maxIters: 2, until: { predicate: "field_true", path: "verdict.done" }, body: { node: "chain", steps: [
          { node: "call", label: "c", via: "tool", tool: "mcp:ref/list_codes", args: {}, out: "C", as: "catalog", deadline_s: 30 },
          { node: "decide", label: "answer", instructions: "Decide.", state: { catalog: "{catalog}" }, out: "V", as: "verdict" },
        ] } },
      ],
    },
  };
  assert.equal(hasStaticReferenceCalls(loopedRef), false);
  assert.equal(compactStateProblems(loopedRef).length, 1);

  // Composed child workflows inherit repeated context: allowed at top level, refused inside map or loop.
  const childWorkflow = {
    v: 2, name: "child", schemas: {}, output: { schemaId: "V", path: "verdict" },
    root: {
      node: "chain",
      steps: [
        { node: "call", label: "c", via: "tool", tool: "mcp:ref/list_codes", args: {}, out: "C", as: "catalog", deadline_s: 30 },
        { node: "decide", label: "answer", instructions: "Decide.", state: { catalog: "{catalog}" }, out: "V", as: "verdict" },
      ],
    },
  };
  const topChild = {
    v: 2, name: "parent-top", schemas: {}, output: { schemaId: "V", path: "out" },
    root: { node: "workflow", label: "sub", workflow: childWorkflow, input: {}, as: "out" },
  };
  assert.equal(hasStaticReferenceCalls(topChild), true);
  assert.deepEqual(compactStateProblems(topChild), []);

  const mappedChild = {
    v: 2, name: "parent-map", schemas: {}, output: { schemaId: "V", path: "out" },
    root: {
      node: "map", label: "each", itemsPath: "items", as: "out",
      body: { node: "workflow", label: "sub", workflow: childWorkflow, input: {}, as: "one" },
    },
  };
  assert.equal(hasStaticReferenceCalls(mappedChild), false);
  assert.equal(compactStateProblems(mappedChild).length, 1);
  assert.match(compactStateProblems(mappedChild)[0], /"\{catalog\}"/);

  const loopedChild = {
    v: 2, name: "parent-loop", schemas: {}, output: { schemaId: "V", path: "out" },
    root: {
      node: "loop", label: "poll", maxIters: 2, until: { predicate: "field_true", path: "out.done" },
      body: { node: "workflow", label: "sub", workflow: childWorkflow, input: {}, as: "out" },
    },
  };
  assert.equal(hasStaticReferenceCalls(loopedChild), false);
  assert.equal(compactStateProblems(loopedChild).length, 1);
  assert.match(compactStateProblems(loopedChild)[0], /"\{catalog\}"/);

  // Reading the whole state (no state map) while a real per-run page exists is still refused.
  const noStateMap = wrapperRefDraft({ refArgs: {} });
  delete noStateMap.root.steps[3].body.state;
  assert.equal(compactStateProblems(noStateMap).length, 1);
  assert.match(compactStateProblems(noStateMap)[0], /the whole run state/);
});

test("runtime defense-in-depth caps off-fast-tier state to STATIC_REF_STATE_MAX_CHARS when a workflow uses static reference calls", async () => {
  assert.equal(STATIC_REF_STATE_MAX_CHARS, 120_000);
  const flowDoc = {
    v: 2, name: "ref-cap",
    schemas: {
      In: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      Ref: { type: "object", properties: { blob: { type: "string" } }, required: ["blob"] },
      Out: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Out", path: "answer" },
    root: {
      node: "chain",
      steps: [
        { node: "call", label: "ref", via: "tool", tool: "mcp:ref/huge", args: {}, out: "Ref", as: "ref", deadline_s: 30 },
        { node: "decide", label: "answer", instructions: "Return ok.", state: { q: "{q}", ref: "{ref}" }, out: "Out", as: "answer" },
      ],
    },
  };
  let seenUser = "";
  const fakeModel = { id: "faux", provider: "faux", api: "anthropic-messages", name: "faux", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };
  const result = await runLearned(
    {
      work: process.cwd(),
      granted: ["mcp:ref/huge"],
      policy: () => "allow",
      denyFrom: () => "default",
      env: {},
      redact: (t) => t,
      workflows: [],
      mcpTools: new Map([["mcp:ref/huge", "mcp:ref/huge"]]),
      modelOf: () => ({ provider: "faux", modelId: "faux" }),
      models: {
        getModel: () => fakeModel,
        getModels: () => [fakeModel],
        completeSimple: async (_m, ctx) => {
          const msg = ctx.messages.findLast((m) => m.role === "user") ?? ctx.messages.at(-1);
          seenUser = typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.text ?? "").join("");
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc1", name: "submit", arguments: { value: { ok: true } } }],
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            timestamp: Date.now(),
          };
        },
      },
    },
    { name: "ref-cap", description: "test", workflow: JSON.stringify(flowDoc) },
    { q: "hello" },
    undefined,
    undefined,
    [],
    {
      memo: async (_k, fn) => fn(),
      call: async () => ({ fresh: true, text: JSON.stringify({ blob: "A".repeat(200_000) }) }),
    },
  );
  assert.equal(result.ended, "complete", result.text);
  assert.ok(seenUser.length <= STATIC_REF_STATE_MAX_CHARS + 500, `expected capped state, got ${seenUser.length} chars`);
  assert.match(seenUser, /\[cut at \d+ of 200000 characters\]/);
});

test("compilePrompt teaches static reference lookups, per-source map extraction, full-output legwork, calibrated uncertainty escalation, anti-overfitting revise, and preserves large current workflows", () => {
  const ref = compile.compileReference(dsl, { tools: ["web_fetch"], judges: false });
  assert.match(ref, /constant-argument call/i);
  assert.match(ref, /uncertain\/ambiguous/i);
  assert.match(ref, /per source/i);
  assert.match(ref, /maxConcurrency: 2/);
  assert.match(ref, /compact evidence summary/i);
  assert.match(ref, /cheap plain reads/i);
  assert.match(ref, /next_offset/i);
  assert.match(ref, /absence\/missing flag/i);
  assert.match(ref, /ad-hoc exclusions/i);

  const bigCurrent = JSON.stringify({ v: 2, pad: "p".repeat(36_000) });
  const prompt = compile.compilePrompt({
    mode: "revise",
    workflow: "answer",
    current: bigCurrent,
    held: {
      workflow: "answer",
      digest: "0123456789abcdef",
      reason: "held",
      check: { n: 20, compile_after: 20, alone: 20, agreed: 14, alone_min: 0.7, agree_min: 0.8, attempt: 1, of: [] },
    },
    reference: ref,
    traces: [],
    tools: ["web_fetch"],
    judges: false,
  });
  assert.match(prompt, /says the known answer/);
  assert.match(prompt, /never add narrow example-specific override rules/i);
  assert.doesNotMatch(prompt, /changed so it answers these inputs alone/);
  assert.ok(prompt.includes("p".repeat(36_000)), "36 KB current workflow is not truncated at old 32 KB limit");
});

test("runnableDecisionProvidersIn omits gateway-only Jev when the run carries no per-run model_key, keeping keyed and direct routes", async () => {
  const gwEnv = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9421/v1" };
  assert.equal(await runnableDecisionProvidersIn(gwEnv, false), undefined, "gateway Jev with no run key is not advertised to compile");
  const keyed = await runnableDecisionProvidersIn(gwEnv, true);
  assert.ok(keyed?.providers.jev, "gateway Jev with a per-run model_key is advertised");
  const direct = await runnableDecisionProvidersIn({ ...gwEnv, TYPESAFE_API_KEY: "fake-test-key" }, false);
  assert.ok(direct?.providers.jev, "direct TYPESAFE_API_KEY Jev works without a per-run model_key");
  const parallel = await runnableDecisionProvidersIn({ ...gwEnv, PARALLEL_API_KEY: "fake-test-key" }, false);
  assert.equal(parallel?.providers.jev, undefined, "gateway Jev omitted when unkeyed");
  assert.ok(parallel?.providers.parallel, "direct Parallel provider preserved");
});

test("tool-free learned workflow nodes tell the model submit is its only tool and run fast-tier nodes at low thinking by default", async () => {
  const flowDoc = {
    v: 2, name: "tier-thinking",
    schemas: {
      In: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      Mid: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
      Out: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Out", path: "answer" },
    root: {
      node: "chain",
      steps: [
        { node: "extract", label: "fast_step", instructions: "Extract x.", state: { q: "{q}" }, out: "Mid", as: "mid", tier: "fast" },
        { node: "decide", label: "strong_step", instructions: "Return ok.", state: { mid: "{mid}" }, out: "Out", as: "answer" },
      ],
    },
  };
  const seen = [];
  const fakeModel = { id: "faux", provider: "faux", api: "anthropic-messages", name: "faux", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };
  const result = await runLearned(
    {
      work: process.cwd(),
      granted: [],
      policy: () => "allow",
      denyFrom: () => "default",
      env: {},
      redact: (t) => t,
      workflows: [],
      modelOf: () => ({ provider: "faux", modelId: "faux" }),
      models: {
        getModel: () => fakeModel,
        getModels: () => [fakeModel],
        completeSimple: async (_m, ctx, opts) => {
          const allText = `${String(ctx.systemPrompt ?? "")}\n${(ctx.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? "").join(""))).join("\n")}`;
          seen.push({ system: allText, reasoning: opts?.reasoning });
          const val = seen.length === 1 ? { x: "ok" } : { ok: true };
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: `tc${seen.length}`, name: "submit", arguments: { value: val } }],
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            timestamp: Date.now(),
          };
        },
      },
    },
    { name: "tier-thinking", description: "test", workflow: JSON.stringify(flowDoc) },
    { q: "hello" },
  );
  assert.equal(result.ended, "complete", result.text);
  assert.equal(seen.length, 2);
  assert.match(seen[0].system, /`submit` is your only tool/);
  assert.equal(seen[0].reasoning, "low", "fast-tier legwork defaults to low thinking");
  assert.equal(seen[1].reasoning, "medium", "strong-tier answering defaults to medium thinking");
});

test("learnedHost teaches compact workflow size and avoids tight intermediate schema bounds; workflow runner formats submit validation errors concisely", async () => {
  const host = compile.learnedHost({ tools: ["fetch_page"], judges: false });
  const joined = host.rules.join("\n");
  assert.match(joined, /15-30 KB.*48 KB file cap/);
  assert.match(joined, /avoid tight `maxLength` or `maxItems` bounds/);

  const { createPiRunner } = await import("../dist/workflow/runner.js");
  const seenResults = [];
  const fakeModel = { id: "faux", provider: "faux", api: "anthropic-messages", name: "faux", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };
  const runNode = createPiRunner({
    model: fakeModel,
    sessionFactory: async (prepared) => {
      const submitTool = prepared.customTools.find((t) => t.name === "submit");
      let turn = 0;
      const listeners = new Set();
      return {
        session: {
          subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          prompt: async () => {
            turn++;
            for (const fn of listeners) fn({ type: "turn_start" });
            const val = turn === 1 ? { note: "x".repeat(500) } : { note: "short" };
            const res = await submitTool.execute(`tc-${turn}`, { value: val });
            seenResults.push(res.content[0].text);
            for (const fn of listeners) fn({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });
          },
          abort: async () => {},
          dispose: () => {},
        },
      };
    },
  });
  const out = await runNode({
    label: "extract_step",
    system: [],
    user: "Write note.",
    tools: [],
    schema: { type: "object", properties: { note: { type: "string", maxLength: 10 } }, required: ["note"] },
  });
  assert.deepEqual(out, { note: "short" });
  assert.equal(seenResults.length, 2);
  assert.match(seenResults[0], /\/note: must not have more than 10 characters/);
  assert.ok(!seenResults[0].includes("x".repeat(100)), "concise rejection omits raw long value payload");
});

test("traceFrom keeps up to 50 calls (head+tail when over) and full 2400-char structured answers; traceText preserves answer and feedback under TRACE_MAX", async () => {
  const { traceFrom } = await import("../dist/runner/learning-end.js");
  const timeline = [
    { kind: "user_message", text: "Classify Acme", summary: "Classify Acme", agent_label: null, conversation_id: 1, seq: 1 },
    ...Array.from({ length: 58 }, (_, i) => ({
      kind: "tool_use",
      tool_name: "fetch_page",
      tool_use_id: `tu-${i + 1}`,
      tool_input_preview: `{"url":"https://example.test/page-${i + 1}","offset":${i * 1000}}`,
      agent_label: null,
      conversation_id: 1,
      seq: i + 2,
    })),
    { kind: "final_answer", text: JSON.stringify({ code: "5734", tier: "medium", flags: ["subscription", "digital_goods"], pad: "z".repeat(1_400), tailMarker: "END_OK" }), agent_label: null, conversation_id: 1, seq: 90 },
    { kind: "user_message", text: "Good job, keep the refund rule.", summary: "Good job", agent_label: null, conversation_id: 1, seq: 91 },
  ];
  const trace = traceFrom(timeline, []);
  assert.equal(trace.calls.length, 51, "keeps 30 head + 1 omitted marker + 20 tail calls");
  assert.match(trace.calls[0].input, /page-1"/);
  assert.match(trace.calls[29].input, /page-30"/);
  assert.equal(trace.calls[30].tool, "(omitted)");
  assert.match(trace.calls[30].input, /8 middle tool call\(s\) omitted/);
  assert.match(trace.calls[50].input, /page-58"/);
  assert.match(trace.answer, /END_OK/, "preserves trailing fields of long structured answers");
  assert.deepEqual(trace.feedback, ["Good job, keep the refund rule."]);

  // Even with oversized call inputs exceeding TRACE_MAX, compilePrompt preserves Answered and feedback.
  const hugeTrace = {
    input: "Classify Big",
    calls: Array.from({ length: 45 }, (_, i) => ({ tool: "fetch_page", input: `{"url":"https://example.test/p${i}","extra":"${"x".repeat(350)}"}` })),
    answer: '{"code":"5734","tail":"KEEP_ANSWER"}',
    feedback: ["KEEP_FEEDBACK"],
  };
  const prompt = compile.compilePrompt({
    mode: "new",
    reference: compile.compileReference(dsl, { tools: ["fetch_page"], judges: false }),
    traces: [hugeTrace],
    tools: ["fetch_page"],
    judges: false,
  });
  assert.match(prompt, /KEEP_ANSWER/);
  assert.match(prompt, /KEEP_FEEDBACK/);
  assert.match(prompt, /tool call\(s\) omitted for length/);
});

test("compactStateProblems accepts two-map per-source extraction (raw pages kept for quote_missing, compact notes read by off-fast-tier answer)", () => {
  const doc = {
    v: 2,
    name: "per-source",
    schemas: {},
    output: { schemaId: "A", path: "answer" },
    root: {
      node: "chain",
      steps: [
        { node: "call", label: "codes", via: "tool", tool: "mcp:ref/codes", args: {}, out: "C", as: "codes", deadline_s: 30 },
        { node: "map", label: "fetch_r1", itemsPath: "urls", as: "r1_pages", onItemFailure: "collect", failedAs: "r1_failed",
          body: { node: "call", label: "fetch_one", via: "tool", tool: "mcp:web/fetch_page", args: { url: "{item}" }, out: "P", as: "page", deadline_s: 30 } },
        { node: "map", label: "note_r1", itemsPath: "r1_pages", as: "r1_notes", onItemFailure: "collect", failedAs: "r1_notes_failed",
          body: { node: "extract", label: "note_one", tier: "fast", instructions: "Extract per-source notes.", state: { page: "{item}" }, out: "N", as: "note" } },
        { node: "decide", label: "answer", instructions: "Decide from per-source notes.", state: { notes: "{r1_notes}", codes: "{codes}" }, out: "A", as: "answer" },
      ],
    },
  };
  assert.equal(hasStaticReferenceCalls(doc), true);
  assert.deepEqual(compactStateProblems(doc), []);
});

test("runLearned bounds concurrent model-node invocations per run to LEARNED_MODEL_CONCURRENCY even across parallel maps and honors abort while queued", async () => {
  assert.equal(LEARNED_MODEL_CONCURRENCY, 2);
  const flowDoc = {
    v: 2,
    name: "bounded-model-concurrency",
    schemas: {
      In: { type: "object", properties: { a: { type: "array", items: { type: "string" } }, b: { type: "array", items: { type: "string" } } }, required: ["a", "b"] },
      Note: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
      Out: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Out", path: "answer" },
    root: {
      node: "chain",
      steps: [
        {
          node: "parallel",
          label: "both",
          branches: [
            { node: "map", label: "m1", itemsPath: "a", maxConcurrency: 4, as: "n1", body: { node: "extract", label: "e1", tier: "fast", instructions: "Copy item.", state: { x: "{item}" }, out: "Note", as: "note" } },
            { node: "map", label: "m2", itemsPath: "b", maxConcurrency: 4, as: "n2", body: { node: "extract", label: "e2", tier: "fast", instructions: "Copy item.", state: { x: "{item}" }, out: "Note", as: "note" } },
          ],
        },
        { node: "decide", label: "answer", instructions: "Count notes.", state: { n1: "{n1}", n2: "{n2}" }, out: "Out", as: "answer" },
      ],
    },
  };
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const fakeModel = { id: "faux", provider: "faux", api: "anthropic-messages", name: "faux", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };
  const makeRun = (delayMs) => ({
    work: process.cwd(),
    granted: [],
    policy: () => "allow",
    denyFrom: () => "default",
    env: {},
    redact: (t) => t,
    workflows: [],
    modelOf: () => ({ provider: "faux", modelId: "faux" }),
    models: {
      getModel: () => fakeModel,
      getModels: () => [fakeModel],
      completeSimple: async (_m, ctx, opts) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls++;
        const n = calls;
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            opts?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(opts.signal.reason ?? new Error("aborted")); }, { once: true });
          });
          const userText = (ctx.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? "").join(""))).join("");
          const val = userText.includes('"n1"') ? { count: 6 } : { v: `ok-${n}` };
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: `tc-${n}`, name: "submit", arguments: { value: val } }],
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            timestamp: Date.now(),
          };
        } finally {
          inFlight--;
        }
      },
    },
  });

  const result = await runLearned(
    makeRun(25),
    { name: "bounded-model-concurrency", description: "test", workflow: JSON.stringify(flowDoc) },
    { a: ["a1", "a2", "a3"], b: ["b1", "b2", "b3"] },
  );
  assert.equal(result.ended, "complete", result.text);
  assert.equal(calls, 7);
  assert.equal(maxInFlight, LEARNED_MODEL_CONCURRENCY, `expected peak concurrency ${LEARNED_MODEL_CONCURRENCY}, got ${maxInFlight}`);

  // Aborting while 4 items are queued behind 2 active slots stops cleanly without hanging.
  inFlight = 0;
  maxInFlight = 0;
  calls = 0;
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("stop-test")), 15);
  try {
    const aborted = await runLearned(
      makeRun(500),
      { name: "bounded-model-concurrency", description: "test", workflow: JSON.stringify(flowDoc) },
      { a: ["a1", "a2", "a3"], b: ["b1", "b2", "b3"] },
      ac.signal,
    );
    assert.notEqual(aborted.ended, "complete");
  } catch (err) {
    assert.match(String(err), /stop-test|abort/i);
  }
  assert.ok(maxInFlight <= LEARNED_MODEL_CONCURRENCY);
});
