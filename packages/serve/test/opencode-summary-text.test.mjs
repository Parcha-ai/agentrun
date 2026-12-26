// OpenCode's summary request, its conversation one text, read as items and written back (harness-opencode/host/summary-text.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { asksForSummary, isPriorSummary, summaryItems } from "../dist/harness-opencode/host/summary-text.js";

const conversation = "[User]: Write it.\n[Attached image/png: a.png]\n\n[Assistant reasoning]: hm\n[Assistant]: I write.\n\n\nTwo lines above.\n[Assistant tool call]: write({\"file\":1})\n[Tool result]: ok\n[Assistant tool call]: read({})\n[Tool error]: none\n[Assistant tool call]: open({})\n\n[System update]: rules\n\n[Synthetic context]: words\n\n[Shell]: ls\na\nb";
const text = (prior) => `Here is the conversation so far:\n\n<conversation>\n${conversation}\n</conversation>\n\n${prior ? `Here is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\n${prior}\n</prior-summary>\n\nCombine.` : "Create a new summary."}`;
const inputOf = (prior, content = [{ type: "input_text", text: text(prior) }]) => [{ role: "system", content: "You summarize." }, { role: "user", content }];

test("the text's pieces, and the same text again", () => {
  for (const prior of [undefined, "## Objective\n- it", "a\n</prior-summary>\nb"]) {
    for (const input of [inputOf(prior), inputOf(prior, text(prior))]) {
      const view = summaryItems(input);
      assert.deepEqual(view.input(view.items), input);
      assert.equal(view.items.filter(isPriorSummary)[0]?.content, prior);
    }
  }
  const items = summaryItems(inputOf()).items;
  assert.deepEqual(items.map((item) => item.role ?? `${item.type} ${item.call_id}`), ["system", "developer", "user", "assistant", "assistant", "custom_tool_call 1", "custom_tool_call_output 1", "custom_tool_call 2", "custom_tool_call_output 2", "custom_tool_call 3", "developer", "custom_tool_call_output ", "custom_tool_call_output ", "developer"]);
});

test("a line in the place of calls left out is a message of its own", () => {
  const view = summaryItems(inputOf());
  const items = view.items.toSpliced(5, 2, { type: "message", role: "user", content: [{ type: "input_text", text: "[... 1 call ...]" }] });
  assert.match(view.input(items)[1].content[0].text, /Two lines above\.\n\n\[\.\.\. 1 call \.\.\.\]\n\[Assistant tool call\]: read/);
});

test("only OpenCode's own request for a summary is one", () => {
  assert.ok(asksForSummary({ input: inputOf() }));
  assert.ok(asksForSummary({ input: inputOf(), tools: [] }));
  assert.ok(!asksForSummary({ input: inputOf(), tools: [{ type: "function", name: "write" }] }));
  assert.ok(!asksForSummary({ input: [{ role: "user", content: "Here is the conversation so far" }] }));
  assert.equal(summaryItems([{ role: "user", content: "hello" }]), undefined);
});
