// The cut of a run's model requests (runner/redact.ts requestCut) reads what a reader gets back by decoding a request
// string: its percent-encoded runs and its base64 runs (at each of a run's 4 alignments, so a run glued to a path or a
// word is read too), each decoded read decoded again until nothing new comes back, and each read with the full matcher
// (valueMatcher: blanks, JSON and \u escapes, entities, zero-width, hex in any case, folded hex ids), not as the value
// stands. A string whose reads hold a held value is sent as "[redacted]" whole. The oracle here decodes harder than the
// cut (percent with and without "+" as a space, base64 and base64url at each alignment, up to 6 layers, any order) and
// reads each layer with the full matcher: a row fails when what is sent gives a value back. Fake canaries only.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heldRedactor, requestCut, secretRedactor } = await import("../dist/runner/redact.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");

const C = "not-a-secret-canary-reads-1";
const C2 = 'not-a-secret-canary-reads-2/"q+&=';
const H = "4242a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b"; // a hex identifier: the full matcher folds it (any case, dashes moved)
const S = "not-a-secret canary-reads-5"; // holds a space
const VALUES = [C, C2, H, S];
const full = valueMatcher(VALUES);

const pctRun = /(?:%[0-9A-Fa-f]{2})+/g;
const unpct = (text, plus) => {
  const spaced = plus ? text.replace(/\+/g, " ") : text;
  if (!/%[0-9A-Fa-f]{2}/.test(spaced)) return spaced === text ? undefined : spaced;
  return spaced.replace(pctRun, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
};
const unb64 = (text) => {
  const out = [];
  // A run wrapped onto lines (MIME, PEM) is one run.
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]{8,}(?:\r?\n[A-Za-z0-9+/_-]+)*={0,2}/g)) {
    const joined = run.replace(/[\r\n]/g, "");
    for (let at = 0; at < 4; at++) {
      const part = joined.slice(at).replace(/=+$/, "");
      if (part.length >= 8) out.push(Buffer.from(part, "base64").toString("utf8"));
    }
  }
  return out.length ? out.join("\n") : undefined;
};
/** How a reader gets a held value back from `text`, or "no". */
function recovered(text, depth = 6) {
  const seen = new Set([text]);
  let level = [text];
  for (let round = 0; round <= depth && level.length; round++) {
    const next = [];
    for (const read of level) {
      if (full(read) || VALUES.some((value) => read.includes(value))) return round === 0 ? "as sent" : `after ${round} decodes`;
      for (const decoded of [unpct(read, false), unpct(read, true), unb64(read)]) {
        if (decoded !== undefined && !seen.has(decoded)) {
          seen.add(decoded);
          next.push(decoded);
        }
      }
    }
    level = next.slice(0, 64);
  }
  return "no";
}

const pct = (text) => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
const pctMixed = (text) => [...Buffer.from(text)].map((byte, at) => `%${byte.toString(16).padStart(2, "0")[at % 2 ? "toUpperCase" : "toLowerCase"]()}`).join("");
const uri = (text) => encodeURIComponent(text);
const form = (text) => new URLSearchParams({ k: text }).toString().slice(2);
const b64 = (text) => Buffer.from(text).toString("base64");
const b64np = (text) => b64(text).replace(/=+$/, "");
const b64url = (text) => Buffer.from(text).toString("base64url");
const nest = (text, ...steps) => steps.reduce((done, step) => step(done), text);

/** The names of `rows` whose text, as the cut sends it, gives a value back; each row's text gives one back as made. */
function sentBack(rows) {
  const cut = requestCut(heldRedactor(secretRedactor(VALUES)));
  for (const [name, text] of rows) assert.notEqual(recovered(text), "no", `${name} gives a value back as made`);
  return rows.filter(([, text]) => {
    const sent = cut(text);
    return sent !== "[redacted]" && recovered(sent) !== "no";
  }).map(([name, text]) => `${name}: ${JSON.stringify(cut(text)).slice(0, 80)}`);
}

test("a value encoded four or more times over (percent, base64, either order) is not sent: the reads go on until nothing new comes back", () => {
  // MUTATION: decodedReads stopped at 3 decodes sends each of these.
  const rows = [
    ["pct x4", [pct, pct, pct, pct]], ["pct x5", [pct, pct, pct, pct, pct]], ["b64 x4", [b64, b64, b64, b64]], ["b64 x5", [b64, b64, b64, b64, b64]],
    ["b64(pct x3)", [pct, pct, pct, b64]], ["pct(b64 x3)", [b64, b64, b64, pct]], ["b64,pct,b64,pct", [b64, pct, b64, pct]], ["pct,b64,pct,b64", [pct, b64, pct, b64]],
    ["first letter %25252525 (5 levels)", [(text) => `%${"25".repeat(4)}${text.charCodeAt(0).toString(16).toUpperCase()}${text.slice(1)}`]],
  ].map(([name, steps]) => [name, `?key=${nest(C, ...steps)}`]);
  assert.deepEqual(sentBack(rows), []);
});

test("a decoded read is read with the full matcher: a form it finds at the top level is found one layer down too", () => {
  // MUTATION: each decoded read checked with `includes` (the value as it stands) sends most of these.
  const forms = [
    ["H uppercased", H.toUpperCase()], ["H dashes dropped", H.replace(/-/g, "")], ["H dashes moved", H.replace(/-/g, "").replace(/(.{4})/g, "$1-").slice(0, -1)],
    ["C newline inside", `${C.slice(0, 13)}\n${C.slice(13)}`], ["C space inside", `${C.slice(0, 13)} ${C.slice(13)}`], ["C tab inside", `${C.slice(0, 13)}\t${C.slice(13)}`],
    ["C zero-width inside", `${C.slice(0, 13)}​${C.slice(13)}`], ["C soft hyphen inside", `${C.slice(0, 13)}­${C.slice(13)}`],
    ["C as \\u escapes", [...C].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")], ["C as HTML entities", [...C].map((ch) => `&#${ch.charCodeAt(0)};`).join("")],
    ["C fullwidth", [...C].map((ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0)).join("")],
    ["hex of C", Buffer.from(C).toString("hex")], ["hex of C uppercase", Buffer.from(C).toString("hex").toUpperCase()],
    ["S form-encoded", form(S)], ["C base64 wrapped at 16", b64(C).replace(/(.{16})/g, "$1\n")],
  ];
  const rows = [];
  for (const [name, made] of forms) {
    rows.push([`${name}: as is`, made]);
    for (const [wrap, steps] of [["pct", [pct]], ["uri", [uri]], ["b64", [b64]], ["b64url", [b64url]], ["pct x2", [pct, pct]], ["b64(pct)", [pct, b64]]]) rows.push([`${name}: ${wrap}`, nest(made, ...steps)]);
  }
  assert.deepEqual(sentBack(rows), []);
});

test("a base64 run glued to a path or a word is read at each of its 4 alignments", () => {
  // MUTATION: each run decoded from its first character alone sends the misaligned ones.
  const rows = [
    ["path /v1/ + b64(pct C)", `https://h.invalid/v1/${b64(pct(C))}`], ["path /api/ + b64(pct C)", `https://h.invalid/api/${b64(pct(C))}`],
    ["path /files/ + b64(pct C)", `https://h.invalid/files/${b64(pct(C))}`], ["path /api/ + b64(b64 C)", `https://h.invalid/api/${b64(b64(C))}`],
    ["path /ab/ + b64url(pct C)", `https://h.invalid/ab/${b64url(pct(C))}`], ["path /a/ + b64(pct C)", `https://h.invalid/a/${b64(pct(C))}`],
    ["Bearer + b64(pct C)", `Bearer${b64(pct(C))}`], ["data_ + b64(pct C)", `data_${b64(pct(C))}`], ["x + b64(b64 C)", `x${b64(b64(C))}`],
    ["b64url(pct C)", b64url(pct(C))], ["b64 unpadded(pct C)", b64np(pct(C))], ["b64url(b64 C)", b64url(b64(C))], ["b64np(b64np C)", b64np(b64np(C))],
    ["b64(pct C) wrapped at 76", b64(pct(C)).replace(/(.{76})/g, "$1\r\n")], ["b64(pct C) wrapped at 64", b64(pct(C)).replace(/(.{64})/g, "$1\n")], ["b64(b64 C) wrapped at 16", b64(b64(C)).replace(/(.{16})/g, "$1\n")],
  ];
  assert.deepEqual(sentBack(rows), []);
});

test("percent with mixed case, with + for a space, and percent of a form-encoded value are not sent", () => {
  const rows = [
    ["pct mixed case", pctMixed(C)], ["pct mixed case x2", pctMixed(pctMixed(C))], ["pct lower x2", pct(pct(C)).toLowerCase()],
    ["form(S)", form(S)], ["form x2 (S)", form(form(S))], ["uri(form S)", uri(form(S))], ["b64(form S)", b64(form(S))],
    ["S with %20, x2", pct(S.replace(" ", "%20"))], ["S as pct, space as +", pct(S).replace("%20", "+")],
  ];
  assert.deepEqual(sentBack(rows), []);
});

test("a hex id sent uppercased with one letter percent-encoded is sent as [redacted]: the whole-text matcher reads ids folded", () => {
  // MUTATION: the whole-text matcher without its folded needles (valueMatcher fold: false) sends each of these.
  const cut = requestCut(heldRedactor(secretRedactor(VALUES)));
  const upper = H.toUpperCase();
  const at = upper.indexOf("A");
  const oneLetter = `${upper.slice(0, at)}%41${upper.slice(at + 1)}`;
  for (const text of [oneLetter, `https://h.invalid/ctx/${oneLetter}`, oneLetter.replace(/-/g, ""), `id=${oneLetter.replace(/-/g, ":")}`]) assert.equal(cut(text), "[redacted]", text);
});

test("binary bytes holding the base64 of a held value of the shortest length (8 characters: 12 of base64) between unprintable bytes are not sent", () => {
  // MUTATION: decoded binary read only for printable runs of 16 bytes or more (whatever the held values' length) sends
  // these: the 12 characters of base64 stand alone, short of the floor, and the base64 of the bytes is sent as it came.
  const short = "ns-a1b2c"; // 8 characters, the shortest value a redactor holds
  const cut = requestCut(heldRedactor(secretRedactor([short])));
  for (const at of [0, 1, 2, 4097]) {
    const bytes = Buffer.alloc(8 * 1024, 0xff);
    Buffer.from(`\0${b64(short)}\0`).copy(bytes, at);
    const text = bytes.toString("base64");
    assert.equal(cut(text), "[redacted]", `the 8 KiB of bytes with the base64 at ${at}`);
    assert.equal(cut(`{"data":"${text}"}`), "[redacted]", `the same in JSON, at ${at}`);
  }
  // Values whose every form is 16 characters or more keep that floor: a 12-character printable run is not read.
  const clean = Buffer.alloc(8 * 1024, 0xff);
  Buffer.from(`\0${b64("abcdefgh")}\0`).copy(clean, 100);
  assert.equal(requestCut(heldRedactor(secretRedactor([C])))(clean.toString("base64")), clean.toString("base64"));
});

test("text whose decodings hold nothing held is sent as it came", () => {
  const cut = requestCut(heldRedactor(secretRedactor(VALUES)));
  for (const text of [
    "?key=%2520plain%2520words&page=2",
    `https://h.invalid/files/${b64("a report on nothing held at all")}`,
    `Bearer${b64(pct("a token that is not held anywhere"))}`,
    `a=${b64(b64(b64(b64("deep but clean, and long enough"))))}`,
    "id=4242A1B2-0000-4E5F-8A9B-0C1D2E3F4A5B",
  ]) assert.equal(cut(text), text);
});
