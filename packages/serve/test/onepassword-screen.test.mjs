// What a pane is shown, cut of the values its commands were granted (src/onepassword/screen-mask.ts): a command's
// output as the tool bridge streams it to the CLI, and the bytes a terminal pane draws for its viewers and its kept
// screen. Each value is put as `*`s of its own length, a value split across chunks too.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { byteMask, bytesHold, streamMask } from "../dist/onepassword/screen-mask.js";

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
    }
  }
});

test("a value of many lines (a private key) is found as it is printed or read back, across chunks, its line breaks kept", () => {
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
});

test("a value with a carriage return and a tab in it keeps them on every view, its other characters masked", () => {
  const value = `${made()}\r\n${made()}\t${made()}`;
  const shown = value.replace(/[^\r\n\t]/g, "*");
  assert.equal(streamMask(() => [value])(`out ${value} end`), `out ${shown} end`, "screen");
  assert.equal(byteMask(() => [value])(Buffer.from(`out ${value} end`)).toString(), `out ${shown} end`, "bytes");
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
    ]) assert.equal(out.includes(core), false, `${name}: ${view}: ${out}`);
  }
  // A value with a slash in it, as such a writer puts it in a JSON string.
  const path = `${made()}/${made()}`;
  const json = `{"k":"${path.replace("/", "\\/")}"}`;
  const shown = `{"k":"${stars(path.replace("/", "\\/"))}"}`;
  assert.equal(streamMask(() => [path])(json), shown, "a value's own slash: screen");
  assert.equal(byteMask(() => [path])(Buffer.from(json)).toString(), shown, "a value's own slash: bytes");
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

test("a value beyond ASCII with a slash in it, written in JSON with \\/, is cut from a command's bytes, and a file holding it so is held", () => {
  const value = `${made()}é/ü`;
  const escaped = value.replaceAll("/", "\\/");
  const text = `{"k":"${escaped}"}`;
  assert.equal(byteMask(() => [value])(Buffer.from(text)).toString(), `{"k":"${"*".repeat(Buffer.byteLength(escaped))}"}`);
  assert.equal(bytesHold([value], Buffer.from(text)), true);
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
    held = [first];
    assert.equal(hexEncodings(() => mask(chunk(`y ${first}`))), 1, `${name}: a value taken back: built again, once`);
    assert.equal(hexEncodings(() => mask(chunk(`z ${first}`))), 0, `${name}: the same values again: nothing built`);
  }
});
