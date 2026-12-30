// Text the process layer cuts for a model ends at a whole character, and its marker counts all that was left out. A
// character outside the basic plane (an emoji, say) is two UTF-16 units: a cut between them leaves half of one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDrive } from "../dist/kernel/index.js";
import { clip, failureText, placeSubmissions, recoveryNote, toolBridge } from "../dist/process/index.js";
import { memorySessionStore } from "../dist/testing.js";

const FACE = "\u{1F600}";

test("clip drops a character its limit would split, counts it as left out, and keeps one that ends at the limit", () => {
  assert.equal(clip(`aaaa${FACE}bbb`, 5), "aaaa… [5 more characters]", "split: dropped whole");
  assert.equal(clip(`aaa${FACE}bbb`, 5), `aaa${FACE}… [3 more characters]`, "ends at the limit: kept");
  assert.equal(clip(`aaaaa${FACE}bbb`, 5), "aaaaa… [5 more characters]", "starts at the limit: not in it");
  assert.equal(clip(`aaa${FACE}`, 5), `aaa${FACE}`, "a text that fits is not cut");
});

test("an interrupted call's partial output ends at a whole character", () => {
  const said = failureText({ message: "cut off", interrupted: true, partial: [`aaaa${FACE}bbb`] }, 5);
  assert.equal(said, "cut off\nPartial output before the interruption:\naaaa… [5 more characters]");
});

test("a recovery note's prompt and tool output end at whole characters", async () => {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open("cut"), signal: new AbortController().signal });
  await first.submit({ id: "s1", kind: "prompt", text: `${'p'.repeat(998)}${FACE}qqq` });
  await placeSubmissions(first, [first.pending()[0]]);
  const read = { name: "read_page", description: "read", inputSchema: { type: "object" }, replay: "safe", execute: async () => `oooo${FACE}rrr` };
  await toolBridge(first, [read], { live: false }).call("read_page", {}, "c1");
  const next = await openDrive({ writer: await store.open("cut"), signal: new AbortController().signal });
  const { text } = recoveryNote(next.state(), { clipChars: 5, prompts: true, maxBytes: 2_000 });
  assert.ok(text.isWellFormed(), JSON.stringify(text));
  assert.match(text, /> p{998}… \[5 more characters\]/);
  assert.match(text, /oooo… \[5 more characters\]/);
});

test("a recovery note says whose each message is when the user did not write it", async () => {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open("whose"), signal: new AbortController().signal });
  const outside = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
  await first.submit({ id: "s1", kind: "prompt", text: "a new order", origin: outside });
  await placeSubmissions(first, [first.pending()[0]]);
  await first.submit({ id: "s2", kind: "followUp", text: "the cap was raised", origin: { kind: "server", reason: "cap_raised" } });
  await first.submit({ id: "s3", kind: "followUp", text: "count the herons" });
  const next = await openDrive({ writer: await store.open("whose"), signal: new AbortController().signal });
  const { text } = recoveryNote(next.state(), { prompts: true, maxBytes: 2_000 });
  assert.ok(text.includes("The messages in that turn:\n(brought by a trigger, not the user's words:)\n> a new order\n"), text);
  assert.ok(text.endsWith("New messages since then:\n(from the host, not the user's words:)\n> the cap was raised\n> count the herons"), text);
});
