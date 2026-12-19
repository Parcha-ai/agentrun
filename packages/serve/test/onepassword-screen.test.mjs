// What a pane is shown, cut of the values its commands were granted (src/onepassword/screen-mask.ts): a command's
// output as the tool bridge streams it to the CLI, the bytes a terminal pane draws for its viewers and its kept screen,
// and pi's RPC lines. Each value is put as `*`s of its own length, a value split across chunks too.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { byteMask, bytesHold, dialogAnswer, lineMask, streamMask } from "../dist/onepassword/screen-mask.js";

const made = () => `tok_${randomBytes(12).toString("hex")}`;
const stars = (text) => "*".repeat(text.length);

test("a value is put as *s of its length wherever it comes: whole, split across chunks at any point, more than once", () => {
  const value = made();
  for (let cut = 0; cut <= value.length; cut++) {
    const mask = streamMask(() => [value]);
    const shown = mask(`before ${value.slice(0, cut)}`) + mask(`${value.slice(cut)} after`);
    // A head shorter than MIN_SECRET (8) that ends a chunk is shown; every other character of it is masked.
    const head = cut < 8 ? value.slice(0, cut) : stars(value.slice(0, cut));
    assert.equal(shown, `before ${head}${stars(value.slice(cut))} after`, `cut at ${cut}`);
  }
  // Split in three, the middle all value.
  const three = streamMask(() => [value]);
  assert.equal(three(`a ${value.slice(0, 9)}`) + three(value.slice(9, 20)) + three(`${value.slice(20)} b`), `a ${stars(value)} b`);
  assert.equal(streamMask(() => [value])(`${value}\n${value}`), `${stars(value)}\n${stars(value)}`);
});

test("a head shorter than MIN_SECRET at a chunk's end is shown, as the journal's cut leaves one, and the rest is masked; a head that goes on with other text is shown whole", () => {
  const value = made();
  const mask = streamMask(() => [value]);
  assert.equal(mask(`x ${value.slice(0, 4)}`), `x ${value.slice(0, 4)}`);
  assert.equal(mask(`${value.slice(4)} y`), `${stars(value.slice(4))} y`);
  const other = streamMask(() => [value]);
  assert.equal(other(`x ${value.slice(0, 10)}`), `x ${stars(value.slice(0, 10))}`, "ten characters of it are masked already");
  assert.equal(other(" and other text"), " and other text", "what follows is not the rest of it");
});

test("a value a terminal UI colours, wraps or indents is still found: escapes, line breaks and a line's leading spaces pass through unmasked", () => {
  const value = made();
  const coloured = `\x1b[1m${value.slice(0, 9)}\x1b[22m\x1b[38;5;2m${value.slice(9)}\x1b[0m`;
  assert.equal(streamMask(() => [value])(coloured), `\x1b[1m${stars(value.slice(0, 9))}\x1b[22m\x1b[38;5;2m${stars(value.slice(9))}\x1b[0m`);
  const wrapped = `  ⎿  ${value.slice(0, 15)}\r\n     ${value.slice(15)}\r\n`;
  assert.equal(streamMask(() => [value])(wrapped), `  ⎿  ${stars(value.slice(0, 15))}\r\n     ${stars(value.slice(15))}\r\n`);
  // An escape split across chunks, inside the value.
  const mask = streamMask(() => [value]);
  assert.equal(mask(`${value.slice(0, 12)}\x1b[3`) + mask(`8;5;2m${value.slice(12)}`), `${stars(value.slice(0, 12))}\x1b[38;5;2m${stars(value.slice(12))}`);
  // A title (OSC) holding it is passed over, never read as text.
  assert.equal(streamMask(() => [value])(`\x1b]0;title\x07ok`), `\x1b]0;title\x07ok`);
});

test("nothing granted, nothing changed; a value granted later is masked from then on; values shorter than MIN_SECRET are never granted and never masked", () => {
  const value = made();
  const granted = [];
  const mask = streamMask(() => granted);
  assert.equal(mask(`plain ${value}`), `plain ${value}`);
  granted.push(value);
  assert.equal(mask(`now ${value}`), `now ${stars(value)}`);
  assert.equal(streamMask(() => ["short"])("a short word"), "a short word");
});

test("a command's output as bytes: a value's UTF-8 bytes put as *s, other bytes (binary, multibyte text) untouched, split across chunks too", () => {
  const value = `clé-${made()}`;
  const mask = byteMask(() => [value]);
  const bytes = Buffer.from(`été ${value} \u{1F600}`, "utf8");
  const at = bytes.indexOf(Buffer.from(value, "utf8"));
  const shown = Buffer.concat([mask(bytes.subarray(0, at + 12)), mask(bytes.subarray(at + 12))]);
  assert.equal(shown.length, bytes.length, "the same bytes' length");
  assert.equal(shown.toString("utf8"), `été ${"*".repeat(Buffer.byteLength(value))} \u{1F600}`);
  const binary = Buffer.from([0, 255, 128, 10, 27, 91]);
  assert.equal(byteMask(() => [value])(binary), binary, "the same buffer, when nothing is cut");
});

test("a held value printed raw, JSON-escaped, base64, base64url, upper or lower hex, or inside a longer base64 blob is masked on every view, whole or split across chunks", () => {
  // Bytes that make base64 use + and / and base64url use - and _, so the two alphabets differ.
  const value = "??>??/" + made() + '"\\';
  const raw = Buffer.from(value);
  const forms = {
    raw: value,
    json: JSON.stringify(value).slice(1, -1),
    base64: raw.toString("base64"),
    base64url: raw.toString("base64url"),
    hexLower: raw.toString("hex"),
    hexUpper: raw.toString("hex").toUpperCase(),
  };
  assert.notEqual(forms.base64, forms.base64url);
  for (const [name, form] of Object.entries(forms)) {
    const line = `out ${form} end`;
    const shown = `out ${stars(form)} end`;
    // A command's bytes (the bridge, the Codex relay and front), whole and split in two and three chunks.
    assert.equal(byteMask(() => [value])(Buffer.from(line)).toString(), shown, `${name}: bytes`);
    // Each split leaves at least MIN_SECRET (8) characters of the form before it: a shorter head is shown before the
    // rest arrives, as this module's header says.
    for (const cuts of [[13], [13, 25]]) {
      const bytes = byteMask(() => [value]);
      const parts = [];
      let from = 0;
      for (const at of [...cuts, line.length]) (parts.push(line.slice(from, at)), (from = at));
      assert.equal(Buffer.concat(parts.map((part) => bytes(Buffer.from(part)))).toString(), shown, `${name}: bytes split at ${cuts}`);
    }
    // A terminal screen, split in two.
    const screen = streamMask(() => [value]);
    assert.equal(screen(line.slice(0, 14)) + screen(line.slice(14)), shown, `${name}: screen`);
    // pi's RPC lines: a tool's result, a streamed delta split in two, and an editor's prefill and its answer.
    const result = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: line }] } });
    assert.equal(JSON.parse(lineMask(() => [value])(result)).result.content[0].text, shown, `${name}: pi result`);
    const pi = lineMask(() => [value]);
    const delta = (text) => JSON.parse(pi(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }))).assistantMessageEvent.delta;
    assert.equal(delta(line.slice(0, 14)) + delta(line.slice(14)), shown, `${name}: pi deltas`);
    const editor = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill: line });
    const prefill = JSON.parse(lineMask(() => [value])(editor)).prefill;
    assert.equal(prefill, shown, `${name}: editor prefill`);
    assert.equal(dialogAnswer(editor, { value: prefill }, [value]).value, line, `${name}: editor answer keeps the file's bytes`);
  }
  // Inside a longer base64 blob (a file of which the value is a part), at each of the three byte alignments.
  for (const lead of ["", "a", "ab"]) {
    const blob = Buffer.from(`${lead}${value}tail`).toString("base64");
    assert.match(byteMask(() => [value])(Buffer.from(blob)).toString(), /\*{20,}/, `aligned after ${lead.length} bytes`);
  }
});

test("live masks recognize distinct base64 alphabets, padding and mixed-case hex across chunks", () => {
  const value = "??>??/" + made() + "!";
  const raw = Buffer.from(value);
  const b64 = raw.toString("base64");
  const url = raw.toString("base64url");
  assert.match(b64, /[+/].*=$/);
  assert.match(url, /[-_]/);
  const mixed = raw.toString("hex").replace(/[a-c]/g, (ch) => ch.toUpperCase());
  for (const form of [b64, url, mixed]) {
    const bytes = byteMask(() => [value]);
    const cut = [form.slice(0, 13), form.slice(13)].map((part) => bytes(Buffer.from(part)));
    assert.equal(Buffer.concat(cut).toString(), stars(form));
    assert.equal(streamMask(() => [value])(form), stars(form));
    assert.equal(JSON.parse(lineMask(() => [value])(JSON.stringify({ text: form }))).text, stars(form));
  }
});

/** `text` cut into lines of `width` characters, each ended by a line break, as `base64` (76) and `xxd -p` (60) print. */
const wrapAt = (text, width) => text.match(new RegExp(`.{1,${width}}`, "g")).map((line) => `${line}\n`).join("");

test("an encoding a tool wraps across lines (base64 at 76 characters, xxd -p at 60) is masked on every view, over and under the wrap, its line breaks kept", () => {
  // made() is 28 bytes: one is under both wraps, three (84 bytes) over both.
  for (const [tool, width, encode] of [["base64", 76, (bytes) => bytes.toString("base64")], ["xxd -p", 60, (bytes) => bytes.toString("hex")]]) {
    for (const value of [made(), made() + made() + made()]) {
      const form = encode(Buffer.from(value));
      const printed = wrapAt(form, width);
      const over = form.length > width;
      assert.equal(printed.split("\n").length - 1, over ? Math.ceil(form.length / width) : 1, `${tool}: the rows of the case`);
      const line = `out\n${printed}end`;
      const shown = `out\n${printed.replace(/[^\n]/g, "*")}end`;
      const name = `${tool} ${over ? "over" : "under"} the wrap`;
      assert.equal(byteMask(() => [value])(Buffer.from(line)).toString(), shown, `${name}: bytes`);
      assert.equal(streamMask(() => [value])(line), shown, `${name}: screen`);
      const result = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: line }] } });
      assert.equal(JSON.parse(lineMask(() => [value])(result)).result.content[0].text, shown, `${name}: pi result`);
      assert.equal(lineMask(() => [value])(line), shown, `${name}: a pi line that is not JSON`);
      const editor = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill: line });
      assert.equal(JSON.parse(lineMask(() => [value])(editor)).prefill, shown, `${name}: editor prefill`);
    }
  }
});

test("pi's RPC lines: a value as is and inside a JSON string, each masked", () => {
  const value = `${made()}"\\q`;
  const line = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: `out ${value}\n` }] } });
  const shown = lineMask(() => [value])(line);
  assert.equal(shown.includes(JSON.stringify(value).slice(1, -1)), false);
  assert.doesNotThrow(() => JSON.parse(shown), "still a JSON line");
  assert.equal(lineMask(() => [])(line), line);
});

test("pi masks the JSON-escaped spelling of a held value inside a decoded RPC string", () => {
  const value = made() + '"\\\nend';
  const escaped = JSON.stringify(value).slice(1, -1);
  const mask = lineMask(() => [value]);
  const line = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: "out " + escaped + "\n" }] } });
  assert.equal(JSON.parse(mask(line)).result.content[0].text, "out " + stars(escaped) + "\n");
  const request = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill: escaped });
  const shown = JSON.parse(mask(request)).prefill;
  assert.equal(shown, stars(escaped));
  assert.equal(dialogAnswer(request, { value: shown }, [value]).value, escaped);
});

test("a value of many lines (a private key) is found as it is printed or read back, across chunks and in pi's lines, its line breaks kept", () => {
  const lines = [made(), made(), made()];
  const key = `-----BEGIN KEY-----\n${lines.join("\n")}\n-----END KEY-----`;
  const masked = (text) => text.replace(/[^\n]/g, "*");
  assert.equal(streamMask(() => [key])(`out:\n${key}\n`), `out:\n${masked(key)}\n`);
  // As a terminal draws it, its lines ending \r\n, split in two chunks mid-line.
  const drawn = `${key.replaceAll("\n", "\r\n")}\r\n`;
  const mask = streamMask(() => [key]);
  const cut = drawn.indexOf(lines[1]) + 10;
  assert.equal(mask(drawn.slice(0, cut)) + mask(drawn.slice(cut)), drawn.replace(/[^\r\n]/g, "*"));
  const bytes = Buffer.from(`${key}\n`, "utf8");
  assert.equal(byteMask(() => [key])(bytes).toString("utf8"), `${masked(key)}\n`);
  // pi's lines: a string that holds it whole, and a line that is not JSON, keep its line breaks too.
  const result = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: `out:\n${key}\n` }] } });
  assert.equal(JSON.parse(lineMask(() => [key])(result)).result.content[0].text, `out:\n${masked(key)}\n`, "pi result");
  assert.equal(lineMask(() => [key])(`out:\n${key}\n`), `out:\n${masked(key)}\n`, "a pi line that is not JSON");
});

test("a value with a carriage return and a tab in it keeps them on every view, its other characters masked", () => {
  const value = `${made()}\r\n${made()}\t${made()}`;
  const shown = value.replace(/[^\r\n\t]/g, "*");
  assert.equal(streamMask(() => [value])(`out ${value} end`), `out ${shown} end`, "screen");
  assert.equal(byteMask(() => [value])(Buffer.from(`out ${value} end`)).toString(), `out ${shown} end`, "bytes");
  const result = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: `out ${value} end` }] } });
  assert.equal(JSON.parse(lineMask(() => [value])(result)).result.content[0].text, `out ${shown} end`, "pi result");
  assert.equal(lineMask(() => [value])(`out ${value} end`), `out ${shown} end`, "a pi line that is not JSON");
});

test("base64 written with its slashes escaped (\\/), as some JSON writers put it, is masked on every view, standalone and inside a longer blob", () => {
  // ? is 0x3f: its base64 is full of slashes.
  const value = `??????${made()}`;
  const standalone = Buffer.from(value).toString("base64");
  const blob = Buffer.from(`ab${value}cd`).toString("base64");
  assert.ok(standalone.includes("/") && blob.includes("/"));
  for (const [name, form] of [["standalone", standalone], ["in a blob", blob]]) {
    const escaped = form.replaceAll("/", "\\/");
    const line = `{"k":"${escaped}"}`;
    // The value's bytes are in the middle of a blob's base64: none of that middle may come through.
    const core = form.slice(4, -4).replaceAll("/", "\\/");
    for (const [view, out] of [
      ["screen", streamMask(() => [value])(line)],
      ["bytes", byteMask(() => [value])(Buffer.from(line)).toString()],
      ["a pi line that is not JSON", lineMask(() => [value])(`out ${line}`)],
      ["pi result", JSON.parse(lineMask(() => [value])(JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: line }] } }))).result.content[0].text],
    ]) assert.equal(out.includes(core), false, `${name}: ${view}: ${out}`);
  }
  // A value with a slash in it, as such a writer puts it in a JSON string.
  const path = `${made()}/${made()}`;
  const json = `{"k":"${path.replace("/", "\\/")}"}`;
  const shown = `{"k":"${stars(path.replace("/", "\\/"))}"}`;
  assert.equal(streamMask(() => [path])(json), shown, "a value's own slash: screen");
  assert.equal(byteMask(() => [path])(Buffer.from(json)).toString(), shown, "a value's own slash: bytes");
  assert.equal(lineMask(() => [path])(`out ${json}`), `out ${shown}`, "a value's own slash: a pi line that is not JSON");
});

test("a split the longest head would miss: a value whose start repeats, ended part way twice, is still caught in the next chunk", () => {
  // The chunk ends in two heads of the value: "abcabc" (6) and "abc" (3). The next chunk completes the shorter one.
  const value = "abcabcXYZzz";
  const mask = streamMask(() => [value]);
  const shown = mask("abcabc") + mask("abcXYZzz");
  assert.equal(shown.includes(value), false, JSON.stringify(shown));
  assert.equal(shown, "abcabc********", "the value's head under MIN_SECRET is shown, the rest masked");
  const bytes = byteMask(() => [value]);
  assert.equal(Buffer.concat([bytes(Buffer.from("abcabc")), bytes(Buffer.from("abcXYZzz"))]).toString(), "abcabc********");
});

test("a value inside an escape sequence's payload (a terminal link's URL) is masked in the bytes too, the link kept", () => {
  const value = made();
  const link = `\x1b]8;;https://example.com/?t=${value}\x1b\\open\x1b]8;;\x1b\\\n`;
  const expected = link.replace(value, stars(value));
  assert.equal(streamMask(() => [value])(link), expected);
  assert.equal(byteMask(() => [value])(Buffer.from(link)).toString(), expected);
  // Split across chunks inside the URL.
  const mask = byteMask(() => [value]);
  const cut = link.indexOf(value) + 11;
  assert.equal(Buffer.concat([mask(Buffer.from(link.slice(0, cut))), mask(Buffer.from(link.slice(cut)))]).toString(), expected);
});

test("pi's lines stay JSON whatever the value: one that starts with a quote, matched where a string begins, is masked inside the string", () => {
  const value = `"${made()}`;
  const line = JSON.stringify({ type: "message_update", text: value.slice(1), other: `x ${value} y` });
  const shown = lineMask(() => [value])(line);
  const parsed = JSON.parse(shown);
  assert.equal(parsed.other, `x ${stars(value)} y`);
  assert.equal(parsed.text, value.slice(1), "the string that only holds the value's rest is left as it is");
  assert.equal(lineMask(() => [value])("not json " + value), `not json ${stars(value)}`);
});

test("a person's answer to a dialog that went out masked goes back with what the mask hid: a select's option as offered, an editor's runs of *s as the values its prefill held", () => {
  const value = made();
  const other = made(); // the same length as `value`
  const longer = `${made()}xyz`;
  const select = JSON.stringify({ type: "extension_ui_request", id: "d1", method: "select", title: "Resume", options: [`paste ${value} here`, "plain", `* ${longer}`] });
  const shown = JSON.parse(lineMask(() => [value, longer])(select));
  assert.deepEqual(shown.options, [`paste ${stars(value)} here`, "plain", `* ${stars(longer)}`]);
  for (const [i, option] of shown.options.entries()) {
    assert.deepEqual(dialogAnswer(select, { type: "extension_ui_response", id: "d1", value: option }, [value, longer]), { type: "extension_ui_response", id: "d1", value: JSON.parse(select).options[i] });
  }
  // An option picked as offered (shown before the value was granted), a cancel, a confirm: as sent.
  const asOffered = { type: "extension_ui_response", id: "d1", value: `paste ${value} here` };
  assert.equal(dialogAnswer(select, asOffered, [value]), asOffered);
  const cancel = { type: "extension_ui_response", id: "d1", cancelled: true };
  assert.equal(dialogAnswer(select, cancel, [value]), cancel);
  // An editor: the person's text, each run of *s as long as one value the prefill held put back; runs as long as two
  // values the prefill held go back by their order while the answer keeps the prefill's runs, and stay once it does
  // not (which of the two the person kept could not be told), as does a run the person typed of another length.
  const editor = JSON.stringify({ type: "extension_ui_request", id: "d2", method: "editor", title: "Edit", prefill: `a=${value}\nb=${longer}` });
  assert.deepEqual(dialogAnswer(editor, { type: "extension_ui_response", id: "d2", value: `a=${stars(value)}\nb=${stars(longer)}\nc=***` }, [value, longer]).value, `a=${value}\nb=${longer}\nc=***`);
  const both = JSON.stringify({ type: "extension_ui_request", id: "d3", method: "editor", title: "Edit", prefill: `${value} ${other}` });
  const kept = { type: "extension_ui_response", id: "d3", value: `${stars(value)} ${stars(other)}` };
  assert.equal(dialogAnswer(both, kept, [value, other]).value, `${value} ${other}`);
  const one = { type: "extension_ui_response", id: "d3", value: `${stars(value)} gone` };
  assert.equal(dialogAnswer(both, one, [value, other]), one);
  // An input's text, and a request that is not JSON: as sent.
  const input = JSON.stringify({ type: "extension_ui_request", id: "d4", method: "input", title: "Name", placeholder: value });
  const typed = { type: "extension_ui_response", id: "d4", value: stars(value) };
  assert.equal(dialogAnswer(input, typed, [value]), typed);
  assert.equal(dialogAnswer("not json", typed, [value]), typed);
});

test("pi's editor restores the exact encoded prefill and never substitutes a raw value of the same length", () => {
  const value = "??>??/" + made();
  const bytes = Buffer.from(value);
  for (const form of [bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex").toUpperCase()]) {
    const prefill = `key=${form}`;
    const request = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill });
    const shown = JSON.parse(lineMask(() => [value])(request)).prefill;
    assert.equal(shown, `key=${stars(form)}`);
    assert.equal(dialogAnswer(request, { value: shown + " edited" }, [value]).value, prefill + " edited");
    const other = "x".repeat(form.length);
    const both = JSON.stringify({ method: "editor", prefill: `${prefill} other=${other}` });
    const answer = { value: JSON.parse(lineMask(() => [value, other])(both)).prefill };
    // The prefill's runs, in order: each goes back as the text it stood for, a literal run of stars as itself.
    assert.equal(dialogAnswer(both, answer, [value, other]).value, `${prefill} other=${other}`);
    assert.equal(dialogAnswer(both.replace(other, stars(form)), answer, [value]).value, `${prefill} other=${stars(form)}`);
    // One run left of two alike in length: which one could not be told, so it stays.
    const one = { value: `key=${stars(form)}` };
    assert.equal(dialogAnswer(both, one, [value, other]), one);
    assert.equal(dialogAnswer(both.replace(other, stars(form)), one, [value]), one);
  }
});

test("pi's editor: an answer whose runs of *s are the prefill's, in order, goes back with each as the text it hid, when two hid texts are alike in length", () => {
  // 36 bytes, so base64 has no padding and base64url is as long; ? and > make the two differ.
  const value = `??>??/${made()}xx`;
  const bytes = Buffer.from(value);
  assert.notEqual(bytes.toString("base64"), bytes.toString("base64url"));
  assert.equal(bytes.toString("base64").length, bytes.toString("base64url").length);
  // 84 bytes: its hex, as xxd -p prints it, is two rows of 60 and one of 48.
  const long = made() + made() + made();
  const hex = Buffer.from(long).toString("hex");
  for (const [name, held, prefill] of [
    ["base64 and base64url", value, `a=${bytes.toString("base64")}\nb=${bytes.toString("base64url")}\n`],
    ["xxd -p rows", long, `${hex.slice(0, 60)}\n${hex.slice(60, 120)}\n${hex.slice(120)}\n`],
  ]) {
    const request = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill });
    const shown = JSON.parse(lineMask(() => [held])(request)).prefill;
    assert.equal(shown, prefill.replace(/(?<=^|\n)(?:[ab]=)?[^\n]+/g, (line) => line.replace(/^([ab]=)?(.*)$/, (_, key = "", rest) => key + stars(rest))), `${name}: shown`);
    assert.equal(dialogAnswer(request, { value: shown }, [held]).value, prefill, `${name}: unchanged`);
    assert.equal(dialogAnswer(request, { value: `${shown}more\n` }, [held]).value, `${prefill}more\n`, `${name}: edited past its runs`);
    // As many runs as the prefill's, of other lengths: typed, never put back.
    const typed = { value: shown.split("\n").map((line) => (line ? "a=***" : line)).join("\n") };
    assert.equal(dialogAnswer(request, typed, [held]), typed, `${name}: runs of other lengths stay`);
  }
});

test("a value beyond ASCII with a slash in it, written in JSON with \\/, is cut from a command's bytes, and a file holding it so is held", () => {
  const value = `${made()}é/ü`;
  const escaped = value.replaceAll("/", "\\/");
  const text = `{"k":"${escaped}"}`;
  assert.equal(byteMask(() => [value])(Buffer.from(text)).toString(), `{"k":"${"*".repeat(Buffer.byteLength(escaped))}"}`);
  assert.equal(bytesHold([value], Buffer.from(text)), true);
});

test("pi's editor: runs go back by their order only while the text between them is the prefill's; moved lines with values alike in length stay as *s", () => {
  const one = made();
  const two = made();
  const prefill = `a=${one}\nb=${two}\n`;
  const request = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill });
  const shown = JSON.parse(lineMask(() => [one, two])(request)).prefill;
  assert.equal(shown, `a=${stars(one)}\nb=${stars(two)}\n`);
  assert.equal(dialogAnswer(request, { value: shown }, [one, two]).value, prefill, "unchanged");
  assert.equal(dialogAnswer(request, { value: `top\n${shown}more\n` }, [one, two]).value, `top\n${prefill}more\n`, "edited before the first run and after the last");
  const swapped = { value: `b=${stars(two)}\na=${stars(one)}\n` };
  assert.equal(dialogAnswer(request, swapped, [one, two]), swapped, "lines swapped: which value went where could not be told");
  const between = { value: `a=${stars(one)}\nc=${stars(two)}\n` };
  assert.equal(dialogAnswer(request, between, [one, two]), between, "text between the runs edited: alike in length, they stay");
});

test("pi's editor: three values alike in length, their lines in any other order, each line keeps its own value or stays as *s, never another's", () => {
  const values = [made(), made(), made()];
  const prefill = values.map((value, i) => `k${i}=${value}\n`).join("");
  const request = JSON.stringify({ type: "extension_ui_request", method: "editor", prefill });
  for (const order of [[0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const sent = order.map((i) => `k${i}=${stars(values[i])}\n`).join("");
    const lines = dialogAnswer(request, { value: sent }, values).value.split("\n");
    order.forEach((i, row) => assert.ok([`k${i}=${values[i]}`, `k${i}=${stars(values[i])}`].includes(lines[row]), `order ${order}: ${lines[row]}`));
  }
});

test("a select's options that the mask makes alike stay apart: a later twin gets its count, past a text already offered, and a pick goes back as the option it was", () => {
  const value = made();
  const other = made(); // the same length as `value`, so both lines mask alike
  const offered = [`deploy ${value}`, `deploy ${other}`, `deploy ${stars(value)} (2)`, "plain"];
  const select = JSON.stringify({ type: "extension_ui_request", id: "d6", method: "select", title: "Tree", options: offered });
  const shown = JSON.parse(lineMask(() => [value, other])(select));
  assert.deepEqual(shown.options, [`deploy ${stars(value)}`, `deploy ${stars(value)} (3)`, `deploy ${stars(value)} (2)`, "plain"]);
  for (const [i, option] of shown.options.entries()) {
    const back = dialogAnswer(select, { type: "extension_ui_response", id: "d6", value: option }, [value, other]);
    assert.equal(back.value, offered[i], `pick ${i}`);
  }
  // A line pi offered as it reads masked, beside one the mask makes so: each pick is the one the person saw there.
  const alike = JSON.stringify({ type: "extension_ui_request", id: "d7", method: "select", title: "Tree", options: [`deploy ${value}`, `deploy ${stars(value)}`] });
  const two = JSON.parse(lineMask(() => [value])(alike)).options;
  assert.deepEqual(two, [`deploy ${stars(value)}`, `deploy ${stars(value)} (2)`]);
  assert.equal(dialogAnswer(alike, { type: "extension_ui_response", id: "d7", value: two[0] }, [value]).value, `deploy ${value}`);
  assert.equal(dialogAnswer(alike, { type: "extension_ui_response", id: "d7", value: two[1] }, [value]).value, `deploy ${stars(value)}`);
});

test("pi's streamed deltas: a value split across a block's text_delta events, at any point, never comes whole to a client that appends them; blocks are kept apart, and a tool call's JSON arguments too", () => {
  const value = made();
  const update = (type, contentIndex, delta) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type, contentIndex, ...(delta === undefined ? {} : { delta }) } });
  const deltasOf = (lines) => lines.map((line) => JSON.parse(line).assistantMessageEvent?.delta ?? "").join("");
  const text = `the key is ${value}, kept`;
  for (let cut = 1; cut < text.length; cut++) {
    const mask = lineMask(() => [value]);
    const sent = [update("text_start", 0), update("text_delta", 0, text.slice(0, cut)), update("text_delta", 0, text.slice(cut))].map(mask);
    for (const line of sent) JSON.parse(line);
    const drawn = deltasOf(sent);
    assert.equal(drawn.includes(value), false, `cut at ${cut}: ${drawn}`);
    assert.equal(drawn.length, text.length, "the same length: *s of the value's");
  }
  // Two blocks streaming at once (thinking and text): each block's deltas are matched on their own.
  const mask = lineMask(() => [value]);
  const half = value.length / 2;
  const both = [
    update("thinking_delta", 0, `x ${value.slice(0, half)}`),
    update("text_delta", 1, "plain "),
    update("thinking_delta", 0, `${value.slice(half)} y`),
  ].map(mask);
  const thinking = both.filter((line) => JSON.parse(line).assistantMessageEvent.contentIndex === 0).map((line) => JSON.parse(line).assistantMessageEvent.delta).join("");
  assert.equal(thinking.includes(value), false, thinking);
  assert.equal(JSON.parse(both[1]).assistantMessageEvent.delta, "plain ");
  // A tool call's arguments, streamed as serialized JSON: the value as JSON writes it, split.
  const args = JSON.stringify({ command: `echo "${value}"` });
  const at = args.indexOf(value) + 5;
  const call = [update("toolcall_delta", 2, args.slice(0, at)), update("toolcall_delta", 2, args.slice(at))].map(lineMask(() => [value]));
  assert.equal(deltasOf(call).includes(value), false, deltasOf(call));
  // A block's end carries its whole content: masked as any string.
  const end = lineMask(() => [value])(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } }));
  assert.equal(end.includes(value), false);
});

/** How many times `run` encodes bytes as hex: formsOf does so once for each value each time it builds the forms. */
function hexEncodings(run) {
  const toString = Buffer.prototype.toString;
  let count = 0;
  Buffer.prototype.toString = function (encoding, ...rest) {
    if (encoding === "hex") count++;
    return toString.call(this, encoding, ...rest);
  };
  try {
    run();
  } finally {
    Buffer.prototype.toString = toString;
  }
  return count;
}

test("each mask builds the encoded forms once per distinct set of values, not once per chunk or line, and again when the values change", () => {
  const first = made();
  const second = made();
  let held = [first];
  // A new array on every call, as a grant's values come: the forms follow the values' contents, not the array.
  const values = () => [...held];
  const update = (type, contentIndex, delta) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type, contentIndex, delta } });
  const result = (text) => JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text }] } });
  const pi = lineMask(values);
  const lines = (value) => [
    result(`out ${value}`),
    update("text_delta", 0, `the key ${value.slice(0, 9)}`),
    update("text_delta", 0, `${value.slice(9)} again`),
    update("thinking_delta", 1, `and ${value}`),
    `not json ${value}`,
    result("nothing held here"),
  ];
  let shown = [];
  assert.equal(hexEncodings(() => (shown = lines(first).map(pi))), 1, "one value: built once for every line and block");
  assert.equal(shown.some((line) => line.includes(first)), false, shown.join("\n"));
  held = [first, second];
  assert.equal(hexEncodings(() => (shown = lines(second).map(pi))), 2, "a value granted later: built again, once, for both");
  assert.equal(shown.some((line) => line.includes(second)), false, shown.join("\n"));
  held = [first];
  assert.equal(hexEncodings(() => (shown = lines(first).map(pi))), 1, "a value taken back: built again, once");
  assert.equal(hexEncodings(() => lines(first).map(pi)), 0, "the same values again: nothing built");
  for (const [name, mask, chunk] of [
    ["screen", streamMask(values), (text) => text],
    ["bytes", byteMask(values), (text) => Buffer.from(text)],
  ]) {
    held = [first];
    let out = "";
    assert.equal(hexEncodings(() => {
      for (const part of ["a ", first.slice(0, 10), first.slice(10), " b", " c"]) out += mask(chunk(part)).toString();
    }), 1, `${name}: built once for every chunk`);
    assert.equal(out, `a ${stars(first)} b c`, name);
    held = [first, second];
    assert.equal(hexEncodings(() => mask(chunk(`x ${second}`))), 2, `${name}: built again when the values change`);
  }
});
