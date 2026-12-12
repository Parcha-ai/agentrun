// Two forms of a held value the redactor missed: a key written with JSON's \uXXXX escapes (every character or some),
// and a key split across two strings of a web call's JSON (a property name among them), each string redacted on its own.
// Both withhold the text: in a calls read's result, the row's preview, and the answer the runner stores.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets, valueMatcher } from "../dist/redact/secrets.js";
import { redacted, redactedAnswer, redactedCall, withheldWhole } from "../dist/key-refusal.js";
import { answersCut } from "../dist/runner/adapter-run-spec.js";
import { answersCutInside } from "../dist/tools.js";
import { secretRedactor } from "../dist/runner/redact.js";
import { CALL_RESULT_CHARS, scrubUrls, timelineOf, webShownOf, webWithin } from "../dist/timeline/index.js";
import { webHeld } from "../dist/timeline/web-calls.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

// A held value of 32 characters in no secret's shape, made at runtime, and its two halves.
const [HEAD, REST] = [["Zq8V", "bN3x", "LmT6", "pR2w"].join(""), ["Yk9H", "sD4f", "Gj7A", "c5Ue"].join("")];
const KEY = `${HEAD}${REST}`;

/** `text` as JSON writes it with every character escaped, its hex digits in lower or upper case. */
const escaped = (text, upper = false) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")[upper ? "toUpperCase" : "toLowerCase"]()}`).join("");

test("a held value written as JSON \\uXXXX escapes, every character or some, withholds the text", () => {
  const all = `{"note":"${escaped(KEY)}"}`;
  assert.equal(valueMatcher([KEY])(all), true);
  assert.equal(redactSecrets(all, [KEY]), "[redacted]");
  assert.equal(redactSecrets(`{"note":"${escaped(KEY, true)}"}`, [KEY]), "[redacted]");
  const some = `{"note":"${HEAD}${escaped(REST.slice(0, 3))}${REST.slice(3)}"}`;
  assert.equal(redactSecrets(some, [KEY]), "[redacted]");
  assert.equal(redactedAnswer(`the result: ${all} done`, [KEY]), "[redacted]");
  assert.equal(redactedCall(`the result: ${all} done`, [KEY], CALL_RESULT_CHARS), "[redacted]");
  // Other escapes, and a held value's escapes cut short, are text.
  const other = `{"note":"\\u00e9t\\u00e9 ${escaped(KEY.slice(0, 7))}"}`;
  assert.equal(redactSecrets(other, [KEY]), other);
});

test("valueLeft maps each \\uXXXX escape to its six raw characters: a value escaped wholly inside a cut is not left, one split by the cut's edge is", async () => {
  const { valueLeft } = await import("../dist/redact/secrets.js");
  const text = `see ${escaped(KEY)} ok`;
  const [start, end] = [4, 4 + escaped(KEY).length];
  assert.equal(valueLeft(text, [KEY], []), true);
  assert.equal(valueLeft(text, [KEY], [[start, end]]), false);
  // The cut ends three raw characters into the last escape: that character's source is not all inside it.
  assert.equal(valueLeft(text, [KEY], [[start, end - 3]]), true);
  // It ends on the last escape's edge before it: the value's last character is outside.
  assert.equal(valueLeft(text, [KEY], [[start, end - 6]]), true);
});

/** A call's tool_result row as a served read shows it (run-timeline-served.ts): the rows' redactor, the strings' join read
 *  (`holds`), and with `calls` redactedCall per string. */
const resultRowOf = (text, secrets, tool, calls = true) => {
  const options = { redact: (part) => redacted(part, secrets), holds: (joined) => withheldWhole(joined, secrets), ...(calls ? { calls: { result: CALL_RESULT_CHARS, redact: (part) => redactedCall(part, secrets, CALL_RESULT_CHARS, scrubUrls) } } : {}) };
  const rows = timelineOf([user("Run it."), assistant([call("c1", tool, { query: "q" })]), result("c1", tool, text)], options);
  return rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "c1");
};
const resultTextOf = (text, secrets, tool) => resultRowOf(text, secrets, tool).tool_result_text;
const search = (title, snippet, url = "https://h.example/a") => JSON.stringify({ query: "q", results: [{ url, title, snippet }] });
/** A calls read's per-string redaction, as the served one makes it. */
const callEach = (secrets) => (part) => scrubUrls(redactedCall(part, secrets, CALL_RESULT_CHARS, scrubUrls));

test("a held value split across two strings of a web call's JSON withholds the call's result; one whole in a string is cut in place", () => {
  const split = search(`see ${HEAD}`, `${REST} more`);
  assert.equal(resultTextOf(split, [KEY], "web_search"), "[redacted]");
  const page = JSON.stringify({ ok: true, url: "https://h.example/page", title: `A page ${HEAD}`, text: `${REST} and on` });
  assert.equal(resultTextOf(page, [KEY], "web_fetch"), "[redacted]");
  // Across the JSON and the lines after it too.
  assert.equal(resultTextOf(`${search("t", `the end ${HEAD}`)}\n${REST} after`, [KEY], "web_search"), "[redacted]");
  // Whole in one string, cut in place: the result is still its JSON, every url whole.
  const whole = resultTextOf(search(`see ${KEY}`, `${REST} more`), [KEY], "web_search");
  assert.deepEqual(JSON.parse(whole).results, [{ url: "https://h.example/a", title: "see [redacted]", snippet: `${REST} more` }]);
  // webShownOf reads each string alone; webHeld reads them joined.
  assert.ok(webWithin(webShownOf("web_search", split), 1000).includes(HEAD));
  assert.equal(webHeld("web_search", split, (joined) => withheldWhole(joined, [KEY])), true);
});

// The base's web check read a web call's strings decoded and joined through every view the whole text has: "+" as a
// space among them (form encoding), and JSON's escaped quote as a quote. The join of the strings keeps both readings, so
// a "+" at the end of one string's half, or a held value's own quote, still reads the value whole across two strings.
test("a held value split across two strings of a web call's JSON, a \"+\" after its head, withholds the call's result, its preview and the stored answer", async () => {
  const split = search(`see ${HEAD}+`, `${REST} more`);
  assert.equal(resultTextOf(split, [KEY], "web_search"), "[redacted]");
  assert.equal(resultRowOf(split, [KEY], "web_search", false).tool_result_preview, "[redacted]");
  const context = { callId: "c1", signal: new AbortController().signal };
  const tool = { name: "web_search", description: "", inputSchema: {}, replay: "safe", call: async () => ({ text: split }) };
  assert.equal((await answersCut(tool, secretRedactor([KEY])).call({}, context)).text, "[redacted]");
  // Control: a "+" between two strings with no held value split there is served.
  assert.deepEqual(JSON.parse(resultTextOf(search("see a+", "b more"), [KEY], "web_search")).results[0].title, "see a+");
});

test("a held value with a quote of its own, split across two strings of a web call's JSON, withholds the call's result and the stored answer; whole in one string, it is cut in place", async () => {
  const QUOTED = `${HEAD}"${REST}`;
  const split = search(`see ${HEAD}"${REST.slice(0, 8)}`, `${REST.slice(8)} more`);
  assert.equal(resultTextOf(split, [QUOTED], "web_search"), "[redacted]");
  assert.equal(resultRowOf(split, [QUOTED], "web_search", false).tool_result_preview, "[redacted]");
  const context = { callId: "c1", signal: new AbortController().signal };
  const tool = { name: "web_search", description: "", inputSchema: {}, replay: "safe", call: async () => ({ text: split }) };
  assert.equal((await answersCut(tool, secretRedactor([QUOTED])).call({}, context)).text, "[redacted]");
  // Control: whole in one string, cut in place, the JSON still parsing.
  const whole = resultTextOf(search(`see ${QUOTED}`, "more"), [QUOTED], "web_search");
  assert.deepEqual(JSON.parse(whole).results[0], { url: "https://h.example/a", title: "see [redacted]", snippet: "more" });
});

test("a held value split where a call's read stops, its rest past \\uXXXX escapes of whitespace, shows none of it; other escapes count as one character each", () => {
  // The matcher decodes each escape, so the value reads whole across escaped whitespace: the read past the stop counts
  // an escape as the character it decodes to, so padding of them up to a piece never hides the rest.
  // 300 escapes, past the 208 characters (6 * 32 + 16) the read holds: counted as one character each, they would hide it.
  for (const pad of ["\\u0020".repeat(300), "\\u000a".repeat(300), "\\u3000".repeat(300), `${" ".repeat(3000)}${"\\u0020".repeat(300)}`]) {
    const text = `${"y ".repeat(59_940)}${HEAD}\n${pad}${REST}${"z".repeat(9000)} end`;
    const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
    assert.ok(!shown.includes(HEAD.slice(0, 8)), `${pad.slice(0, 7)}: ${shown.slice(-60)}`);
  }
  // A value written as escapes after the stop is read as its 32 characters, not its 192 raw ones.
  const written = `${"y ".repeat(59_940)}${HEAD}\n${"\\u0020".repeat(30)}${escaped(REST)}${"z".repeat(9000)} end`;
  assert.ok(!redactedCall(written, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS).includes(HEAD.slice(0, 8)));
  // Padding of escapes longer than a piece is more than the read past the stop reads: the text is withheld.
  assert.equal(redactedCall(`${"y ".repeat(59_940)}${HEAD}${"\\u0020".repeat(1400)}${REST} end`, [KEY], CALL_RESULT_CHARS), "[redacted]");
  // The same text with no held value split there is served, cut where the read stopped.
  const plain = `${"y ".repeat(59_940)}${"q".repeat(16)}\n${"\\u0020".repeat(300)}${"z".repeat(9000)} end`;
  assert.ok(redactedCall(plain, [KEY], CALL_RESULT_CHARS).startsWith("y y "));
});

test("a held value split across two strings of a web call's JSON withholds the row's preview too, with or without calls", () => {
  const split = search(`see ${HEAD}`, `${REST} more`);
  for (const calls of [true, false]) {
    const row = resultRowOf(split, [KEY], "web_search", calls);
    assert.equal(row.tool_result_preview, "[redacted]", `calls ${calls}: ${row.tool_result_preview}`);
    assert.ok(!row.summary.includes(HEAD) && !row.summary.includes(REST), row.summary);
  }
  const page = JSON.stringify({ ok: true, url: "https://h.example/page", title: `A page ${HEAD}`, text: `${REST} and on` });
  assert.equal(resultRowOf(page, [KEY], "web_fetch", false).tool_result_preview, "[redacted]");
  // A value whole in one string is cut in place: the preview is its JSON, the value cut.
  const whole = resultRowOf(search(`see ${KEY}`, `${REST} more`), [KEY], "web_search", false).tool_result_preview;
  assert.ok(whole.startsWith('{"query":"q"') && whole.includes("[redacted]") && !whole.includes(HEAD), whole);
});

test("the runner stores a web answer with a held value split across two of its strings as \"[redacted]\"; one whole in a string is cut in place", async () => {
  const context = { callId: "c1", signal: new AbortController().signal };
  const tool = (text, name = "web_search") => ({ name, description: "", inputSchema: {}, replay: "safe", call: async () => ({ text }) });
  const split = search(`see ${HEAD}`, `${REST} more`);
  assert.equal((await answersCut(tool(split), secretRedactor([KEY])).call({}, context)).text, "[redacted]");
  const page = JSON.stringify({ ok: true, url: "https://h.example/page", title: `A page ${HEAD}`, text: `${REST} and on` });
  assert.equal((await answersCut(tool(page, "web_fetch"), secretRedactor([KEY])).call({}, context)).text, "[redacted]");
  // A redactor that does not know its values: the join is read through it, withheld when it withholds the join whole.
  const plain = (text) => redactedAnswer(text, [KEY]);
  assert.equal((await answersCut(tool(split), plain).call({}, context)).text, "[redacted]");
  const whole = (await answersCut(tool(search(`see ${KEY}`, `${REST} more`)), secretRedactor([KEY])).call({}, context)).text;
  assert.deepEqual(JSON.parse(whole).results[0], { url: "https://h.example/a", title: "see [redacted]", snippet: `${REST} more` });
});

test("a workflow node's web answer with a held value split across two of its strings is \"[redacted]\" before the model reads it; one whole in a string is cut in place", async () => {
  const tool = (text, name = "web_search") => ({ name, execute: async () => ({ content: [{ type: "text", text }], details: {} }) });
  const read = async (text, cut, name) => (await answersCutInside(tool(text, name), cut).execute("c1", {}, new AbortController().signal)).content[0].text;
  assert.equal(await read(search(`see ${HEAD}`, `${REST} more`), secretRedactor([KEY])), "[redacted]");
  const page = JSON.stringify({ ok: true, url: "https://h.example/page", title: `A page ${HEAD}`, text: `${REST} and on` });
  assert.equal(await read(page, secretRedactor([KEY]), "web_fetch"), "[redacted]");
  // A redactor that does not know its values: the join is read through it.
  assert.equal(await read(search(`see ${HEAD}`, `${REST} more`), (text) => redactedAnswer(text, [KEY])), "[redacted]");
  const whole = await read(search(`see ${KEY}`, `${REST} more`), secretRedactor([KEY]));
  assert.deepEqual(JSON.parse(whole).results[0], { url: "https://h.example/a", title: "see [redacted]", snippet: `${REST} more` });
});

test("a web call's join is read as it came: one string's cut taking the value's head in place still withholds its rest's neighbour", () => {
  // The url's cut (its query value elided, the head redacted in place) takes the head; read as shown, the join no longer
  // holds it and the title's rest would show.
  const text = search(`${REST} more`, "s", `https://h.example/a?token=${HEAD}`);
  assert.equal(webHeld("web_search", text, (joined) => withheldWhole(joined, [KEY])), true);
  assert.equal(resultTextOf(text, [KEY], "web_search"), "[redacted]");
});

test("a web call's property names are read: a held value in one is cut (two cut to one name both kept, the later numbered), one split across a name and its value withholds the result", () => {
  const holds = (joined) => withheldWhole(joined, [KEY]);
  const named = JSON.stringify({ query: "q", results: [{ url: "https://h.example/a", title: "t", [KEY]: "x", [Buffer.from(KEY).toString("hex")]: "y" }] });
  assert.equal(webHeld("web_search", named, holds), false);
  const shown = JSON.parse(webWithin(webShownOf("web_search", named, callEach([KEY])), 1000));
  assert.deepEqual(shown.results[0], { url: "https://h.example/a", title: "t", "[redacted]": "x", "[redacted] (2)": "y" });
  const split = JSON.stringify({ query: "q", results: [{ url: "https://h.example/a", [`n ${HEAD}`]: `${REST} v` }] });
  assert.equal(webHeld("web_search", split, holds), true);
});

test("a held value split where a call's read stops, its rest past JSON's one-character escapes of whitespace or quotes (one level and two) or past characters that render as nothing, shows none of it; escaped backslashes count as one character each", () => {
  // The JSON view decodes "\n", "\t", "\r" (and "\\n", JSON in JSON) to whitespace, and an escaped quote ("\"", or
  // "\\\"" in JSON in JSON) to nothing, where a string in a string ends: the value reads whole across them, and the read
  // past the stop counts each as what the views keep of it, nothing. Counted as their raw characters (2 or 4 each), 300
  // of them are more than the read past the stop reads, and the rest is never read. The views drop characters that
  // render as nothing too: a zero-width space or a soft hyphen, written as it is, counts as nothing, so 500 of them
  // (more than the read reads at one each) never hide the rest either. Nor do 400 of them percent-encoded (%E2%80%8B):
  // the percent view decodes each to a zero-width space and drops it.
  const B = String.fromCharCode(92);
  const [ZWSP, SHY] = [0x200b, 0xad].map((code) => String.fromCharCode(code));
  for (const pad of [`${B}n`.repeat(300), `${B}t`.repeat(300), `${B}r`.repeat(300), `${B}r${B}n`.repeat(150), `${B}${B}n`.repeat(300), `${B}${B}t${B}${B}r`.repeat(150), `${B}"`.repeat(300), `${B}${B}${B}"`.repeat(300), ZWSP.repeat(500), SHY.repeat(500), "%E2%80%8B".repeat(400)]) {
    const text = `${"y ".repeat(59_940)}${HEAD}\n${pad}${REST}${"z".repeat(9000)} end`;
    const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
    assert.ok(!shown.includes(HEAD.slice(0, 8)), `${pad.slice(0, 6)}: ${shown.slice(-60)}`);
  }
  // Control: an escaped backslash decodes to a character the view keeps, so 300 of them stand between the head and the
  // rest, no held value reads across them, and the text is served, the head in it as written.
  for (const pad of [`${B}${B}`.repeat(300)]) {
    const text = `${"y ".repeat(59_940)}${HEAD}\n${pad}${REST}${"z".repeat(9000)} end`;
    const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
    assert.ok(shown.startsWith("y y ") && shown.includes(HEAD), `${pad.slice(0, 4)}: ${shown.slice(-60)}`);
  }
});

test("a held hex identifier split where a call's read stops, its rest past dots or dashes, shows none of it: the read past the stop counts separators as nothing when a held value folds", () => {
  // The fold view drops "-", "_", ":" and "." however many stand in a row, so a held UUID reads whole across 300 dots
  // (the #3626 review's text). Counted as one each, they were more than the read past the stop reads (hold, 232 for a
  // UUID), the rest was never read, and the head showed while withheldWhole withheld the same text.
  const U = ["3f9a1c2e", "7b4d", "4e8f", "9a01", "b2c3d4e5f607"].join("-");
  for (const pad of [".".repeat(300), "-".repeat(300)]) {
    const text = `${"y ".repeat(59_940)}${U.slice(0, 18)}\n${pad}${U.slice(18)}${"z".repeat(9000)} end`;
    assert.equal(withheldWhole(text, [U]), true);
    const shown = redactedCall(text, [U], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
    assert.ok(!shown.includes(U.slice(0, 8)), `${pad[0]}: ${shown.slice(-60)}`);
  }
  // Control: a held value with no hex identifier in it folds nowhere, so no view reads it across the dashes; they count
  // one each, and the text is served, the head in it as written.
  const text = `${"y ".repeat(59_940)}${HEAD}\n${"-".repeat(300)}${REST}${"z".repeat(9000)} end`;
  const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
  assert.ok(shown.startsWith("y y ") && shown.includes(HEAD), shown.slice(-60));
});

test("a held value split where a call's read stops, its rest past character references to a space, shows none of it: the read past the stop counts a reference as the character it stands for", () => {
  // The views decode "&#32;" and "&#x20;" to a space, which they drop. Counted as their five or six raw characters, 300
  // of them were more than the read past the stop reads, and the rest was never read.
  for (const pad of ["&#32;".repeat(300), "&#x20;".repeat(300)]) {
    const text = `${"y ".repeat(59_940)}${HEAD}\n${pad}${REST}${"z".repeat(9000)} end`;
    const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
    assert.ok(!shown.includes(HEAD.slice(0, 8)), `${pad.slice(0, 6)}: ${shown.slice(-60)}`);
  }
});

test("a held value split across two strings where a call's read stops, empty strings between, shows none of it: the read past the stop counts quotes and JSON's punctuation as nothing", () => {
  // The join view reads a JSON text's strings joined and drops its quotes and punctuation, so ["<H>", "", "", ..., "<R>"]
  // reads the value whole. The read stops right after the head's string; counted as one each, 900 characters of empty
  // strings were more than the read past the stop reads, and the rest was never read.
  const text = `${"y ".repeat(59_990)}["${HEAD}",\n${'"",'.repeat(300)}"${REST}"]${"z".repeat(9000)} end`;
  const shown = redactedCall(text, [KEY], CALL_RESULT_CHARS).slice(0, CALL_RESULT_CHARS);
  assert.ok(!shown.includes(HEAD.slice(0, 8)), shown.slice(-60));
});

test("a held value split by combining marks past U+FFFF, its head ending the piece before a run too long to read and its rest in that run, shows none of its head in a call's result", () => {
  // 500 U+1D165 marks (a combining mark written as two UTF-16 units, or as two \uXXXX escapes) between the head and the
  // rest: the views drop each whole, so the value reads whole across them. "y " x 4085 puts a piece's edge right after
  // the head and its space, and the run after it is too long to read: the read of the run's head counts each mark as
  // the views do, nothing, so it reaches the rest. Counted one per UTF-16 unit, 500 marks are more than it reads.
  const B = String.fromCharCode(92);
  const runsOf = (shown) => Array.from({ length: HEAD.length - 7 }, (_, i) => HEAD.slice(i, i + 8)).filter((run) => shown.includes(run));
  for (const [what, marks] of [["as they are", String.fromCodePoint(0x1d165).repeat(500)], ["as \\uXXXX escapes", `${B}ud834${B}udd65`.repeat(500)]]) {
    const text = `${"y ".repeat(4085)}${HEAD} ${marks}${REST}${"a".repeat(9000)} end`;
    assert.equal(withheldWhole(text, [KEY]), true, what);
    const shown = resultTextOf(text, [KEY], "bash");
    assert.deepEqual(runsOf(shown), [], `${what}: ${shown.slice(-60)}`);
    // Control: with no held value in the text, the same layout shows, its head as written and the run as "[redacted]".
    assert.ok(resultTextOf(text, ["not-in-this-text-0123456789abcdef"], "bash").endsWith(`${HEAD} [redacted] end`), what);
  }
});
