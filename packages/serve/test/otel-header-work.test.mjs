import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cutHeld, otlpCutWork, otlpHeaderCut, otlpHeaderValues, otlpHeaderWork } from "../dist/secrets.js";
import { fingerprints } from "./fixtures/otel-header-parity.mjs";

const baseline = new URL("./fixtures/otel-header-parity.json", import.meta.url);

test("OTLP header and endpoint redaction agrees byte for byte with the previous reader", () => {
  assert.deepEqual(fingerprints(), JSON.parse(readFileSync(baseline, "utf8")));
});

function workFor(value) {
  const before = { ...otlpHeaderWork };
  otlpHeaderValues({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${value}` }, false);
  return {
    forms: otlpHeaderWork.forms - before.forms,
    input: otlpHeaderWork.input - before.input,
    markers: otlpHeaderWork.markers - before.markers,
    query: otlpHeaderWork.query - before.query,
    userinfo: otlpHeaderWork.userinfo - before.userinfo,
  };
}

test("a URL with many @ keeps a bounded amount of userinfo", () => {
  const value = `https://${"a@".repeat(7_999)}a@relay.invalid`;
  const work = workFor(value);
  assert.ok(work.userinfo >= 15_999, "the whole user before the last @ was read");
  assert.ok(work.userinfo <= 2 * work.input + 4_096 * work.forms, `userinfo work was ${work.userinfo} on ${work.input} input units`);
});

for (const [name, value] of [
  ["nested URL starts", "a://".repeat(4_000)],
  ["nested URL queries", "a://h?token=a;b&".repeat(1_000)],
]) {
  test(`OTLP ${name} take at most two passes to find query and fragment markers`, () => {
    const work = workFor(value);
    assert.ok(work.input >= value.length);
    assert.ok(work.markers <= 2 * work.input, `marker work was ${work.markers} on ${work.input} input units`);
  });
}

test("OTLP nested URL queries parse only the first query and the remaining byte budget", () => {
  const value = "a://h?token=a;b&".repeat(1_000);
  const work = workFor(value);
  assert.ok(work.query > 0);
  assert.ok(work.query <= work.input + 4_096 * work.forms, `query work was ${work.query} on ${work.input} input units`);
});

/** The header cut as it was before it ran in linear time: one lookahead regex over every held value, longest first. Kept
 *  here only as the reference the linear cut must equal, byte for byte. */
function regexCut(values) {
  const sorted = [...new Set(values)].sort((a, b) => b.length - a.length);
  const needle = new RegExp(`(?=(${sorted.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}))`, "g");
  return (text) => {
    if (!text) return text;
    const spans = [];
    for (const found of text.matchAll(needle)) {
      const [start, end] = [found.index, found.index + found[1].length];
      const last = spans.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else spans.push([start, end]);
    }
    let out = "";
    let from = 0;
    for (const [start, end] of spans) {
      out += `${text.slice(from, start)}[redacted]`;
      from = end;
    }
    return out + text.slice(from);
  };
}

test("the linear header cut equals the regex cut byte for byte: overlapping, touching, nested and prefix values, a [redacted] already in the line, and seeded random ones", () => {
  const cases = [
    [["abcd", "cdef"], "xxabcdefyy"],
    [["ab", "cd"], "abcd ab cd abxcd"],
    [["abcdef", "cd"], "zabcdefz cd"],
    [["abc", "abcdef"], "abcdefg abc abcde"],
    [["aa"], "aaaaa"],
    [["a@a", "a@a@a@a"], "a@a@a@a@a@a@relay"],
    [["key;rest", "api_key=key"], "api_key=key;rest done"],
    [["[redacted]", "secret"], "[redacted]secret [redacted] [redacted][redacted] secre"],
    [["x"], ""],
    [["longer than the line"], "short"],
  ];
  for (const [values, text] of cases) {
    const held = ["[redacted]", ...values];
    assert.equal(cutHeld(held)(text), regexCut(held)(text), JSON.stringify([values, text]));
  }
  let state = 0x2545f;
  const next = (size) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % size;
  };
  const word = (alphabet, most) => Array.from({ length: 1 + next(most) }, () => alphabet[next(alphabet.length)]).join("");
  const differ = [];
  for (let round = 0; round < 3_000; round++) {
    const held = ["[redacted]", ...Array.from({ length: 1 + next(4) }, () => word("ab@;", 6))];
    const text = Array.from({ length: next(8) }, () => (next(6) ? word("ab@; ", 8) : "[redacted]")).join("");
    if (cutHeld(held)(text) !== regexCut(held)(text)) differ.push([held, text]);
  }
  assert.deepEqual(differ.slice(0, 3), [], "every seeded case cuts the same");
});

/** The OTLP values of a header `part` times smaller than 16 KB, in the three shapes whose cut was slowest, each quoted
 *  twice in a line. */
const cutShapes = (part) => {
  const user = `${"a@".repeat(8000 / part - 1)}a`;
  return {
    at: `https://${user}@relay.invalid`,
    nested: "a://".repeat(4000 / part),
    queried: "a://h?token=a;b&".repeat(1000 / part),
  };
};

function cutWorkFor(value) {
  const cut = otlpHeaderCut({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${value}` });
  const line = `401 from relay: ${value} ${value}; 2 spans passed`;
  const before = otlpCutWork.compared;
  const out = cut(line);
  return { perChar: (otlpCutWork.compared - before) / line.length, out };
}

test("the header cut's work grows with the line, not the line times a value: the same compares per character at 1 KB and 16 KB", () => {
  const small = cutShapes(16);
  const large = cutShapes(1);
  for (const shape of Object.keys(large)) {
    const [atSmall, atLarge] = [cutWorkFor(small[shape]), cutWorkFor(large[shape])];
    assert.ok(atLarge.perChar <= 64, `${shape}: ${atLarge.perChar.toFixed(1)} compares per character at 16 KB`);
    assert.ok(atLarge.perChar <= 1.25 * atSmall.perChar, `${shape}: ${atLarge.perChar.toFixed(1)} compares per character at 16 KB, ${atSmall.perChar.toFixed(1)} at 1 KB`);
    assert.ok(atLarge.out.includes("[redacted] [redacted]") && !atLarge.out.includes("a@a") && !atLarge.out.includes("://"), `${shape}: each quoted value is cut`);
  }
});

test("a header value past 32 KB, which a regex of every value could not hold, is cut cleanly", () => {
  const value = `https://${"a@".repeat(18_000)}a@relay.invalid`;
  const { out } = cutWorkFor(value);
  assert.equal(out, "401 from relay: [redacted] [redacted]; 2 spans passed");
});

test("a header cut that throws gives the whole line as [redacted], and nothing it throws or returns holds a held value", () => {
  const key = `held-key-${"k".repeat(40)}`;
  const cut = otlpHeaderCut({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${key}` });
  const counted = Object.getOwnPropertyDescriptor(otlpCutWork, "compared");
  // The cut's own counter throws an error that quotes the key: the cut must swallow it and return no part of the line.
  Object.defineProperty(otlpCutWork, "compared", { configurable: true, get: () => 0, set: () => { throw new Error(`counter broke at ${key}`); } });
  let out;
  let thrown;
  try {
    out = cut(`401 from relay: ${key} refused`);
  } catch (error) {
    thrown = error;
  } finally {
    Object.defineProperty(otlpCutWork, "compared", counted);
  }
  assert.equal(thrown, undefined, `the cut threw ${String(thrown?.message).includes(key) ? "an error holding the key" : thrown}`);
  assert.equal(out, "[redacted]");
  assert.equal(cut(`401 from relay: ${key} refused`), "401 from relay: [redacted] refused", "with the counter back, the cut cuts again");
});
