// Text the process layer cuts for a model ends at a whole character, and its marker counts all that was left out. A
// character outside the basic plane (an emoji, say) is two UTF-16 units: a cut between them leaves half of one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDrive } from "../dist/kernel/index.js";
import { clip, contextNote, failureText, NativeJournal, placeSubmissions, recoveryNote, toolBridge } from "../dist/process/index.js";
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
  await first.submit({ id: "s1", kind: "prompt", text: `${'p'.repeat(995)}${FACE}qqq` });
  await placeSubmissions(first, [first.pending()[0]]);
  const read = { name: "read_page", description: "read", inputSchema: { type: "object" }, replay: "safe", execute: async () => `oooo${FACE}rrr` };
  await toolBridge(first, [read], { live: false }).call("read_page", {}, "c1");
  const next = await openDrive({ writer: await store.open("cut"), signal: new AbortController().signal });
  const { text } = recoveryNote(next.state(), { clipChars: 5, prompts: true, maxBytes: 2_000 });
  assert.ok(text.isWellFormed(), JSON.stringify(text));
  assert.match(text, /> p{995}… \[5 more characters\]/);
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
  assert.ok(text.endsWith("New messages since then:\n(from the host, not the user's words:)\n> the cap was raised\n(from the user:)\n> count the herons"), text);
});

test("a recovery note sets each message under its own writer, and names none when the user wrote them all", async () => {
  const outside = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
  const mixed = [["the cap was raised", { kind: "server", reason: "cap_raised" }], ["count the herons"], ["a new order", outside], ["and the storks"]];
  const told = [
    "(from the host, not the user's words:)\n> the cap was raised",
    "(from the user:)\n> count the herons",
    "(brought by a trigger, not the user's words:)\n> a new order",
    "(from the user:)\n> and the storks",
  ].join("\n");
  const noteOf = async (id, messages) => {
    const store = memorySessionStore();
    const first = await openDrive({ writer: await store.open(id), signal: new AbortController().signal });
    for (const [n, [text, origin]] of messages.entries()) await first.submit({ id: `placed-${n}`, kind: n ? "followUp" : "prompt", text, ...(origin && { origin }) });
    await placeSubmissions(first, first.pending());
    for (const [n, [text, origin]] of messages.entries()) await first.submit({ id: `since-${n}`, kind: "followUp", text, ...(origin && { origin }) });
    const next = await openDrive({ writer: await store.open(id), signal: new AbortController().signal });
    return recoveryNote(next.state(), { prompts: true, maxBytes: 4_000 }).text;
  };
  const text = await noteOf("mixed", mixed);
  assert.ok(text.includes(`The messages in that turn:\n${told}\n\n`), text);
  assert.ok(text.endsWith(`New messages since then:\n${told}`), text);
  const own = await noteOf("own", [["count the herons"], ["and the storks"]]);
  assert.ok(own.includes("The user's message in that turn:\n> count the herons\n> and the storks\n\n"), own);
  assert.ok(own.endsWith("New messages since then:\n> count the herons\n> and the storks"), own);
});

test("a note of many short messages between long results stays within its bound, what it says is left out counted", async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open("many"), signal: new AbortController().signal });
  const read = { name: "read_page", description: "read", inputSchema: { type: "object" }, replay: "safe", execute: async () => "o".repeat(1_900) };
  const tools = toolBridge(drive, [read], { live: false });
  for (let i = 0; i < 600; i++) {
    await drive.submit({ id: `s${i}`, kind: "prompt", text: `short ${i}.` });
    await placeSubmissions(drive, [drive.pending()[0]]);
    await tools.call("read_page", {}, `c${i}`);
  }
  const journal = new NativeJournal(drive);
  journal.message({ type: "turn", status: "completed" });
  await journal.flush();
  const note = contextNote(drive.state());
  assert.ok(Buffer.byteLength(note) <= 81_000, `${Buffer.byteLength(note)} bytes`);
  assert.ok(note.includes("- user: short 0.\n") && note.includes("- user: short 599."), "the first and the newest are there");
});

test("a recovery note keeps its bound with very many short messages in the open turn", async () => {
  const outside = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open("many"), signal: new AbortController().signal });
  const texts = Array.from({ length: 600 }, (_, n) => `message ${n}: ${"heron ".repeat(30)}end ${n}`);
  for (const [n, text] of texts.entries()) await first.submit({ id: `m-${n}`, kind: n ? "followUp" : "prompt", text, ...(n % 2 && { origin: outside }) });
  await placeSubmissions(first, first.pending());
  const next = await openDrive({ writer: await store.open("many"), signal: new AbortController().signal });
  for (const maxBytes of [8_000, 40_000]) {
    const { text } = recoveryNote(next.state(), { prompts: true, maxBytes });
    assert.ok(Buffer.byteLength(text) <= maxBytes, `${Buffer.byteLength(text)} of ${maxBytes}`);
    for (const kept of [texts[0], texts[599], texts[598]]) assert.ok(text.includes(`> ${kept}\n`), kept);
    const left = [...text.matchAll(/^\((\d+) messages? of that turn left out here\)$/gm)].reduce((sum, [, n]) => sum + Number(n), 0);
    assert.equal(left + texts.filter((each) => text.includes(`> ${each}\n`)).length, 600);
  }
});

test("a recovery note's room for the messages it cannot tell whole goes to the user's own first", async () => {
  const outside = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open("own-first"), signal: new AbortController().signal });
  const mine = `count the herons${", then the storks".repeat(40)}`;
  const sent = [["the task"], [mine], ...Array.from({ length: 300 }, (_, n) => [`event ${n}: ${"stork ".repeat(30)}`, outside])];
  for (const [n, [text, origin]] of sent.entries()) await first.submit({ id: `m-${n}`, kind: n ? "followUp" : "prompt", text, ...(origin && { origin }) });
  await placeSubmissions(first, first.pending());
  const next = await openDrive({ writer: await store.open("own-first"), signal: new AbortController().signal });
  const { text } = recoveryNote(next.state(), { prompts: true, maxBytes: 8_000 });
  assert.ok(text.includes(`(from the user:)\n> ${mine}\n`), text);
  assert.ok(Buffer.byteLength(text) <= 8_000);
});
