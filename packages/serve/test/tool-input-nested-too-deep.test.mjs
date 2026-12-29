// A tool call whose arguments nest deeper than a model request can carry them back fails that call alone, and the run
// goes on (runner/tool-input-depth.ts). Every request replays the calls before it, and the session's model proxy refuses
// a body nested past STRICT_JSON_MAX_DEPTH: one such call in the history failed every request after it, so the whole
// run, whether the run had a process of its own or ran in its runner's. Now its arguments are replaced by a one-level
// marker before the answer is stored, so the history replayed and the journal both carry the marker, and its result is
// the words "arguments nested too deeply", an error the model reads.
//
// The runs below are driven by a gateway speaking Anthropic's Messages API (fixtures/deep-tool-gateway.mjs), which
// streams the arguments as input_json_delta pieces: pi-ai reads them with its own parser, at any depth. (pi-ai's faux
// provider copies each answer with structuredClone, which overflows past about 1,650 levels, so it cannot make the deep
// rows.) Each run's later requests pass the session's proxy before the gateway gets them: a request the gateway saw is
// one the proxy let through.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { capRun, quiet } from "./adapter-pi-cap-support.mjs";
import { deepToolGateway } from "./fixtures/deep-tool-gateway.mjs";
import { ended } from "./run-death-support.mjs";
import { agent, serve, whenFree, withEnv } from "./support.mjs";

const { STRICT_JSON_MAX_DEPTH } = await import("@parcha/agentrun-kernel/host");
const { nestedPast, NESTED_TOO_DEEPLY, omitNestedArguments, omittedArguments, OMITTED_ARGUMENTS, TOOL_INPUT_MAX_DEPTH } = await import("../dist/runner/tool-input-depth.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
after(closeOpenSessions);

/** The bound, written out: what the runs below expect never moves with the code's own constant. */
const BOUND = 59;

/** A value whose deepest value sits `levels` levels below it (it at 0): `levels - 1` objects in it, a number at the bottom. */
const nested = (levels) => {
  let value = 1;
  for (let i = 0; i < levels - 1; i++) value = { a: value };
  return { a: value };
};

test("the bound is the proxy's own limit less the tool_use envelope: 64 - 5 = 59 levels below a call's arguments", () => {
  assert.equal(STRICT_JSON_MAX_DEPTH, 64);
  assert.equal(TOOL_INPUT_MAX_DEPTH, STRICT_JSON_MAX_DEPTH - 5);
  assert.equal(TOOL_INPUT_MAX_DEPTH, BOUND);
  assert.equal(nestedPast({}), false);
  assert.equal(nestedPast(nested(TOOL_INPUT_MAX_DEPTH)), false, "exactly the bound: kept");
  assert.equal(nestedPast(nested(TOOL_INPUT_MAX_DEPTH + 1)), true, "one past it: too deep");
  assert.equal(nestedPast([[[1]]], 3), false);
  assert.equal(nestedPast([[[1]]], 2), true, "arrays count as objects do, the scalar at the bottom too");
});

test("the depth is counted without recursion: arguments 100,000 levels deep are too deep, never a stack overflow", () => {
  assert.equal(nestedPast(nested(100_000)), true);
});

test("an answer's calls nested too deeply get the marker in place, the others are kept as they were", () => {
  const kept = { path: "a.txt", extra: nested(TOOL_INPUT_MAX_DEPTH - 1) };
  const message = { role: "assistant", content: [{ type: "text", text: "Writing." }, { type: "toolCall", id: "deep", name: "write", arguments: { path: "b.txt", extra: nested(TOOL_INPUT_MAX_DEPTH) } }, { type: "toolCall", id: "fine", name: "write", arguments: kept }] };
  assert.deepEqual(omitNestedArguments(message), ["deep"]);
  assert.deepEqual(message.content[1].arguments, { omitted: "arguments nested too deeply" });
  assert.equal(message.content[2].arguments, kept);
  assert.equal(omittedArguments(message.content[1].arguments), true);
  assert.equal(omittedArguments({ ...OMITTED_ARGUMENTS, path: "x" }), false);
  assert.equal(omittedArguments({ omitted: "something else" }), false);
  assert.match(NESTED_TOO_DEEPLY, /^arguments nested too deeply: /);
});

test("pi never runs a call whose arguments nested too deeply, even a tool whose schema takes the marker: its result is the words, and the next call runs", async (t) => {
  const sent = [];
  const ran = [];
  const tools = { note: { name: "note", replaySafe: true, run: async (args) => (ran.push(args), "noted") } };
  const provider = { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` };
  const { row } = await capRun(t, {
    specOf: () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider, fetch: scriptedOrigin([{ call: "note", args: { extra: nested(TOOL_INPUT_MAX_DEPTH) } }, { call: "note", args: { said: "again" } }, { say: "done" }], sent), price: () => 0 }),
      session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
      input: "Follow the script.",
      hooks: quiet,
      gate: () => "allow",
    }),
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(ran, [{ said: "again" }], "the tool ran once, for the second call: never with the marker");
  assert.equal(sent.length, 3, "every request reached the provider through the proxy");
  const replayed = sent[1].messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.deepEqual(replayed.find((block) => block.type === "tool_use").input, { omitted: "arguments nested too deeply" });
  const result = replayed.find((block) => block.type === "tool_result");
  assert.equal(result.is_error, true);
  assert.equal(JSON.stringify(result.content).includes(NESTED_TOO_DEEPLY.slice(0, 60)), true, JSON.stringify(result.content));
});

/** One run of an agent with the write tool on `gateway`, in a process of its own or in its runner's: its view, what the
 *  gateway saw, and its journal's entries as JSON text. */
async function deepRun(t, levels, own, model = "anthropic/claude-sonnet-5-5") {
  const gateway = await deepToolGateway(t, levels);
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.base, AGENT_MODEL_API_KEY: "not-a-secret" });
  const server = await serve(t, { faux: undefined, harnesses: false, ...(own ? { childRuns: {} } : {}) });
  const id = `deep-${levels}-${own ? "own" : "runner"}-${model.split("/")[0]}`;
  const made = await whenFree(() => server.api("POST", "/agents", agent(id, { tools: ["write"], learning: false, model })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => server.api("POST", `/agents/${id}/runs`, { input: { content: "Write the note." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const view = await ended(server.api, run.body.run_id, 120_000);
  const { entries } = await journalRecords(server.store.readJournal(run.body.run_id), BACKGROUND_CONTEXT);
  return { view, seen: gateway.seen, paths: gateway.paths, journal: JSON.stringify(entries) };
}

// Each row is how far below the call's arguments its deepest value sits (the arguments at 0, every value one level below
// its container), as the bound counts. 59 is the bound exactly, and 60 the first past it. 990 and 1,010 sit each side of
// the store's own JSON limit (1,000); 1,700 and 5,000 are past what v8 serializes in one piece.
for (const own of [true, false]) {
  for (const levels of [56, 58, 59, 60, 990, 1_010, 1_700, 5_000]) {
    const past = levels > BOUND;
    test(`a call whose arguments nest ${levels} levels deep, in a run ${own ? "with its own process" : "in its runner's process"}: ${past ? "that call fails alone, its arguments the marker in the history and the journal" : "runs, and the next request carries it through the proxy"}; the next call runs and the run completes`, { timeout: 150_000 }, async (t) => {
      const { view, seen, journal } = await deepRun(t, levels, own);
      assert.equal(view.status, "completed", JSON.stringify(view));
      assert.equal(view.result.final_answer, "Done: Successfully wrote to second.txt");
      assert.equal(seen.length, 2, "both later requests passed the proxy and reached the model");
      const [after] = seen;
      if (past) {
        assert.deepEqual(after.results, [NESTED_TOO_DEEPLY], "the call's result: the words alone");
        assert.deepEqual(after.first, { omitted: "arguments nested too deeply" }, "the history replays the marker");
        assert.ok(journal.includes('"omitted":"arguments nested too deeply"'), "the journal keeps the marker");
        assert.ok(!journal.includes('"extra"'), "and nothing of the arguments");
      } else {
        assert.deepEqual(after.results, ["Successfully wrote to note.txt"], "the call ran");
        assert.deepEqual(after.first, { extra: "nested" }, "the history replays the arguments whole, and the proxy took them");
        assert.ok(journal.includes('"extra"') && !journal.includes('"omitted"'), "the journal keeps them");
      }
    });
  }
}

// The Responses API carries a call's arguments as a string, so the proxy takes them at any depth. The bound holds there
// all the same, on purpose: a run's history must replay on any model, and a later request on Anthropic's Messages (a
// fallback, a model changed mid-run) would carry a deeper call into the 64-level proxy and fail the whole run.
test("on the Responses API, a call whose arguments nest 60 levels deep fails alone as on every wire, its arguments the marker in the history and the journal; the next call runs and the run completes", { timeout: 150_000 }, async (t) => {
  const { view, seen, paths, journal } = await deepRun(t, BOUND + 1, true, "openai/gpt-6.1-sol");
  assert.deepEqual(paths, ["/v1/responses", "/v1/responses", "/v1/responses"], "every request went on the Responses API");
  assert.equal(view.status, "completed", JSON.stringify(view));
  assert.equal(view.result.final_answer, "Done: Successfully wrote to second.txt");
  assert.equal(seen.length, 2, "both later requests passed the proxy and reached the model");
  const [after] = seen;
  assert.deepEqual(after.results, [NESTED_TOO_DEEPLY], "the call's result: the words alone");
  assert.deepEqual(after.first, { omitted: "arguments nested too deeply" }, "the history replays the marker");
  assert.ok(journal.includes('"omitted":"arguments nested too deeply"'), "the journal keeps the marker");
  assert.ok(!journal.includes('"extra"'), "and nothing of the arguments");
});
