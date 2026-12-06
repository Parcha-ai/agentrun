// The cut of a run's model requests (runner/redact.ts requestCut): each form of a held value the held rule finds in place
// is put as "[redacted]" and the rest of the text is kept. A text that still holds a held value after that, in a form no
// in-place cut covers (a value with some of its letters percent-encoded, which a URL may carry), is put as "[redacted]"
// whole, as the answer redactor does: a request never carries a value the runner holds. The values are fake canaries.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heldRedactor, requestCut, secretRedactor } = await import("../dist/runner/redact.js");

const CANARY = "not-a-secret-canary-scrub-1";

test("each in-place form is cut where it stands and the rest of the text is kept", () => {
  const cut = requestCut(heldRedactor(secretRedactor([CANARY])));
  const base64 = Buffer.from(CANARY).toString("base64");
  assert.equal(cut(`raw ${CANARY} and base64 ${base64} here.`), "raw [redacted] and base64 [redacted] here.");
  assert.equal(cut("nothing held here."), "nothing held here.");
});

test("a text that still holds a held value no in-place cut covers (some of its letters percent-encoded) is put as [redacted] whole", () => {
  // MUTATION: requestCut without the whole-text check sends the URL as it is, and the value reads back from it.
  const cut = requestCut(heldRedactor(secretRedactor([CANARY])));
  const partly = `%6E${CANARY.slice(1)}`;
  assert.equal(decodeURIComponent(partly), CANARY);
  for (const text of [`https://example.invalid/?key=${partly}`, `fetch https://example.invalid/?key=${partly} and keep the rest`, `${"context ".repeat(20)}key=${partly.replace("-a-", "%2Da%2D")}`]) {
    const out = cut(text);
    assert.ok(!decodeURIComponent(out.replace(/%(?![0-9A-Fa-f]{2})/g, "%25")).includes(CANARY), `the value reads back from ${JSON.stringify(out)}`);
    assert.equal(out, "[redacted]");
    assert.equal(cut(text), "[redacted]", "and again, from what it kept");
  }
});

/** Every way a reader gets text back from what was sent: percent-decoded until it stops changing, each base64 run
 *  decoded, and both in either order, each up to three times. */
const pct = (text) => text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("latin1"));
const unb64 = (text) => text.replace(/[A-Za-z0-9+/_-]{12,}={0,2}/g, (run) => Buffer.from(run.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("latin1"));
const readBack = (text) => {
  let reads = [text];
  for (let depth = 0; depth < 3; depth++) reads = [...new Set(reads.flatMap((read) => [read, pct(read), unb64(read)]))];
  return reads;
};

test("a value percent-encoded two or three times, or percent-encoded and then base64-encoded, or base64-encoded twice, is not sent", () => {
  const C2 = 'not-a-secret-canary-scrub-2/"q+&=';
  const values = [CANARY, C2];
  const cut = requestCut(heldRedactor(secretRedactor(values)));
  const b64 = (text) => Buffer.from(text).toString("base64");
  const every = (text) => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  const rows = {
    "every character %25XX": `?key=${every(CANARY).replaceAll("%", "%25")}`,
    "the first letter %256E": `https://example.invalid/?key=%256E${CANARY.slice(1)}`,
    "encodeURIComponent twice": `?key=${encodeURIComponent(encodeURIComponent(C2))}`,
    "the first letter %25256E": `?key=%25256E${CANARY.slice(1)}`,
    "base64 of the value with its first letter %6E": `t=${b64(`%6E${CANARY.slice(1)}`)}`,
    "base64 of its base64": `t=${b64(b64(CANARY))}`,
    "%25-encoded base64": `?t=${every(b64(CANARY)).replaceAll("%", "%25")}`,
  };
  for (const [name, text] of Object.entries(rows)) assert.ok(readBack(text).some((read) => values.some((value) => read.includes(value))), `${name} reads back as made`);
  const sent = Object.entries(rows).filter(([, text]) => readBack(cut(text)).some((read) => values.some((value) => read.includes(value)))).map(([name]) => name);
  assert.deepEqual(sent, [], "rows whose value reads back from what is sent");
  assert.equal(cut("?key=%2520plain%2520words&page=2"), "?key=%2520plain%2520words&page=2", "text that decodes to no held value is kept");
});

test("a value held after a text was cut is cut from that text the next time: the cuts kept are let go when the values change", () => {
  const LATE = "not-a-secret-canary-scrub-late";
  const redact = heldRedactor(secretRedactor([CANARY]));
  const cut = requestCut(redact);
  const text = `${"a conversation's history ".repeat(4)}then ${LATE} was printed.`;
  assert.equal(cut(text), text, "not held yet");
  redact.hold([LATE]);
  assert.equal(cut(text).includes(LATE), false, "held now");
});

test("a text exactly as long as a held value is cut", () => {
  const cut = requestCut(heldRedactor(secretRedactor([CANARY])));
  assert.equal(cut(CANARY), "[redacted]");
});

test("a redactor that does not know its values cuts each text with itself", () => {
  const cut = requestCut((text) => text.replaceAll(CANARY, "[cut]"));
  assert.equal(cut(`the key ${CANARY} here`), "the key [cut] here");
});
