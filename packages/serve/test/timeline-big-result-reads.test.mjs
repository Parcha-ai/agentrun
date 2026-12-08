// A result's row says how big the result is (tool_result_size_bytes), counted on every read of its run (its view, its
// Timeline, its spend), and a tool result can be megabytes. It is counted natively where it can be (serve), else by
// UTF-16 unit (the console's browser), and either count is the one the character loop made, lone surrogates (3 bytes
// each, as UTF-8 writes them) included.
import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineOf } from "../dist/timeline/timeline.js";
import { utf8BytesByUnit } from "../dist/timeline/util.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const resultRow = (text) =>
  timelineOf([user("Run it."), assistant([call("c1", "bash", { command: "cat out.txt" })]), result("c1", "bash", text)], { settled: true }).find((one) => one.kind === "tool_result");

/** The byte count the character loop made: 1 to 4 bytes per code point, a lone surrogate 3. */
const loopBytes = (text) => {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
};

const sized = ["", "plain", "café", "价格", "emoji 😀 here", "lone \ud800 high", "lone \udc00 low", "pair 😀 then \ud83d", "\udbff", "\ud800𐀀", "\udc00\ud800", "x".repeat(4096) + "é😀\ud800"];

test("a result's byte size is what the character loop counted, lone surrogates included", () => {
  for (const text of sized.filter(Boolean)) {
    assert.equal(resultRow(text).tool_result_size_bytes, loopBytes(text), JSON.stringify(text.slice(-24)));
  }
});

test("the count a browser makes, by UTF-16 unit, is the character loop's", () => {
  for (const text of sized) assert.equal(utf8BytesByUnit(text), loopBytes(text), JSON.stringify(text.slice(-24)));
});
