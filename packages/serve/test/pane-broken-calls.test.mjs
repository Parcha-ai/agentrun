// A terminal's model proxy does not count broken tool calls: a person sees them and can stop them, and the pane is not
// told when they write again, so a count would refuse every later request of the session. The pinned CLIs are not run:
// their policies on a real proxy, the provider made up. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startModelProxy } from "@parcha/agentrun-kernel/host";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { codexPolicy } from "@parcha/agentrun-harness-codex";

const { claudePanePolicy } = await import("../dist/runner/claude-attach.js");
const { codexPanePolicy } = await import("../dist/runner/codex-attach.js");

const KEY = "session-key-for-tests";
const CUT = '{"command":"echo a; echo b';
const CLAUDE = "claude-sonnet-5-5";
const CODEX = "gpt-5.5";

const claudeBody = (tries, again) => ({
  model: CLAUDE, max_tokens: 1024, stream: true,
  tools: [{ name: "Bash", description: "Runs a command.", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
  messages: [
    { role: "user", content: "go" },
    ...Array.from({ length: tries }, (_, i) => [
      { role: "assistant", content: [{ type: "tool_use", id: `toolu_${i}`, name: "Bash", input: { __unparsedToolInput: { raw: CUT } } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: "not run", is_error: true }] },
    ]).flat(),
    ...(again ? [{ role: "user", content: again }] : []),
  ],
});
const message = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const codexBody = (tries, again) => ({
  model: CODEX, stream: true, store: false,
  tools: [{ type: "function", name: "shell", description: "Runs a command.", parameters: { type: "object", properties: { command: { type: "string" } } } }],
  input: [message("go"), ...Array.from({ length: tries }, (_, i) => [{ type: "function_call", call_id: `call_${i}`, name: "shell", arguments: CUT }, { type: "function_call_output", call_id: `call_${i}`, output: "not run" }]).flat(), ...(again ? [message(again)] : [])],
});

const PANES = {
  "Claude Code": {
    path: "/v1/messages", auth: { authorization: `Bearer ${KEY}`, "anthropic-version": "2023-06-01" }, body: claudeBody, model: CLAUDE,
    pane: () => claudePanePolicy({ model: CLAUDE, provider: { origin: "https://provider.invalid", credential: () => "k", auth: "x-api-key" } }, ["Bash"]),
    run: () => anthropicPolicy({ model: CLAUDE, tools: [], builtins: ["Bash"], auth: "x-api-key" }),
  },
  Codex: {
    path: "/v1/responses", auth: { authorization: `Bearer ${KEY}` }, body: codexBody, model: CODEX,
    pane: () => codexPanePolicy(codexPolicy, { model: CODEX })(["shell"]),
    run: () => codexPolicy({ model: CODEX, tools: ["shell"] }),
  },
};

/** What a proxy on `policy` answers requests with none to five broken calls behind them, then a person's next message. */
async function asked(t, { path, auth, body, model }, policy) {
  let sent = 0;
  const proxy = await startModelProxy({
    policy, model, origin: "https://provider.invalid", credential: () => "secret", price: () => 0.01, log: () => {},
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    fetch: async () => (sent++, new Response("{}", { status: 200, headers: { "content-type": "application/json" } })),
  }, KEY);
  t.after(() => proxy.close());
  const answers = [];
  for (const [tries, again] of [[0], [1], [2], [3], [4], [5], [5, "another message"]]) {
    const answer = await fetch(`${proxy.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body(tries, again)) });
    answers.push(answer.status === 200 ? 200 : `${answer.status} ${await answer.text()}`);
  }
  return { answers, sent };
}

for (const [name, pane] of Object.entries(PANES)) {
  test(`${name}'s terminal: after five broken tool calls the next request and a person's next message are sent`, async (t) => {
    assert.deepEqual(await asked(t, pane, await pane.pane()), { answers: Array(7).fill(200), sent: 7 });
  });
  test(`${name}'s run, whose host says when a message comes, still refuses the sixth`, async (t) => {
    const { answers, sent } = await asked(t, pane, pane.run());
    assert.deepEqual([answers.slice(0, 5), sent], [Array(5).fill(200), 5]);
    assert.match(String(answers[5]), /kept sending an incomplete tool call/);
  });
  test(`${name}'s terminal and run side by side: only the run counts`, async (t) => {
    const [terminal, run] = await Promise.all([asked(t, pane, await pane.pane()), asked(t, pane, pane.run())]);
    assert.deepEqual([terminal.sent, run.sent], [7, 5]);
    assert.deepEqual(terminal.answers, Array(7).fill(200));
  });
}
