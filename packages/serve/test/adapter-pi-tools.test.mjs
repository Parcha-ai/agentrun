// pi on the runner offers its model the session's tools: through the real loop and the session's model proxy, the request
// the provider gets carries each of the host's tools by its own name, and the proxy's policy reads that request as the
// turn's answer request (an answer request's content-filter stop ends the turn; a side call's does not).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { capRun, quiet } from "./adapter-pi-cap-support.mjs";

const { piAdapter, piPolicy } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
after(closeOpenSessions);

const provider = { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` };
const tools = {
  note: { name: "note", replaySafe: true, run: async () => "noted" },
  read: { name: "read", replaySafe: true, run: async () => "read" },
};

test("pi's tool definitions reach the provider: the request the provider gets offers each of the session's tools by its own name, and it is the turn's answer request", async (t) => {
  const sent = [];
  const { row } = await capRun(t, {
    specOf: () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider, fetch: scriptedOrigin([{ call: "note" }, { say: "done" }], sent), price: () => 0 }),
      session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
      input: "Follow the script.",
      hooks: quiet,
      gate: () => "allow",
    }),
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(sent.length, 2, "the call's round and the answer's");
  for (const [i, body] of sent.entries()) {
    assert.deepEqual((body.tools ?? []).map((tool) => tool.name).sort(), ["codemode", "note", "read"], `request ${i} offers the session's tools and codemode, and no tools_search or tools_call: a run with no catalog tools lists every tool`);
  }
  // The session's own policy, on the very body the provider got: the turn's request, never a side call.
  assert.equal(piPolicy(MODEL, ["note", "read"]).answers(sent[0]), true, "the turn's answer request");
});

// A model may name an edit's one replacement as another edit tool does, or send it beside the path: pi checks a call
// against the tool's schema before it runs, so the repair comes before that check.
for (const args of [{ path: "a.txt", old_string: "two", new_string: "2" }, { path: "a.txt", oldText: "two", newText: "2" }]) {
  test(`pi runs an edit whose replacement is named ${Object.keys(args)[1]} beside the path`, async (t) => {
    const ran = [];
    const edit = {
      ...hostTools({ edit: { name: "edit", run: async () => "edited" } })[0],
      inputSchema: { type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"] } } }, required: ["path", "edits"] },
      call: async (given) => (ran.push(given), { text: "edited" }),
    };
    const { row } = await capRun(t, {
      specOf: () => (_claim, run) => ({
        adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider, fetch: scriptedOrigin([{ call: "edit", args }, { say: "done" }]), price: () => 0 }),
        session: { key: "root", label: "root", system: ["Follow the script."], tools: [edit], context: "fresh" },
        input: "Follow the script.",
        hooks: quiet,
        gate: () => "allow",
      }),
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    });
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.deepEqual(ran, [{ path: "a.txt", edits: [{ oldText: "two", newText: "2" }] }]);
  });
}
