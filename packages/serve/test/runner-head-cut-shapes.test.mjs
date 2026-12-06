// A head the runner shows of a long text (headCut: a log line, an error, a run's summary, a live view's ids) never shows
// any character of a secret found by its shape alone (redact/match.ts SECRET_SHAPES), one the runner holds no value
// for, that straddles the head's bound: the read past the bound (SHAPE_REACH) is long enough for every shape to be found
// whole there, whatever character the bound falls on.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heldRedactorOf, headCut, leftOutNote, SHAPE_REACH, SHOWN_HEAD_CHARS } = await import("../dist/runner/redact.js");
const { cutHeld, LIVE_ID_CHARS } = await import("../dist/runner/live-ticker.js");

/** A value the runner holds, unlike every token below: the cut knows its values, so headCut reads a bounded window. */
const HELD = `held-cut-${"q".repeat(10)}-${"5".repeat(10)}`;
/** `n` characters of filler that hold no secret and no shape of one, ending in a space. */
const filler = (n) => `${"lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27)).slice(0, n - 1)} `;
/** `n` base64url characters, never the same run twice in a row. */
const b64 = (n, seed) => Array.from({ length: n }, (_, i) => "AbCdEfGh1234567890xyzXYZ_-"[(i * 7 + seed) % 26]).join("");

/** Tokens no value is held for, each with where its secret starts in it: a scheme or a URL's user before it may show. */
const TOKENS = [
  { kind: "AWS access key id", token: `AKIA${"Q7".repeat(8)}`, at: 0 },
  { kind: "Google API key", token: `AIza${b64(35, 1)}`, at: 0 },
  { kind: "GitHub token", token: `ghp_${"aB3".repeat(12)}`, at: 0 },
  // A JWT is found only once a head of its third part is read: its first two parts here run past 2,400 characters.
  { kind: "JWT", token: `eyJhbGciOiJIUzI1NiJ9.eyJ${b64(2_400, 2)}.${b64(43, 3)}`, at: 0 },
  // Joined from its parts, so no credential URL stands in this file's source.
  { kind: "URL password", token: ["https:", "//deploy", ":", "p4Ss".repeat(10), "@db.example.test/main"].join(""), at: "https://deploy:".length },
  { kind: "Bearer token", token: `Bearer ${"tK9".repeat(14)}`, at: "Bearer ".length },
];

/** The head `show` makes of `token` with its secret starting at `start`, the text running far past every read. */
function shownAround(show, keep, { token, at }, start) {
  const before = start - at;
  const text = `${filler(before)}${token} ${filler(keep + 2 * SHAPE_REACH)}`;
  const shown = show(text);
  const note = leftOutNote(Buffer.byteLength(text, "utf8"));
  assert.ok(shown.endsWith(note), "the head does not end with a note of the text's size");
  return shown.slice(0, -note.length);
}

/** Whether `head` shows a character of the token's secret: the secret whole anywhere, or, from `before` (where the
 *  token stands: the filler before it is never changed by a cut), a head of the token that reaches into its secret. */
const showsSecret = (head, { token, at }, before = 0) => {
  if (head.includes(token.slice(at))) return true;
  const from = head.slice(before);
  return from.length > at && token.startsWith(from);
};

test("each token a shape finds is cut whole by the runner's cut: the cases below test the bound, not the shapes", () => {
  const cut = heldRedactorOf([HELD], []);
  for (const one of TOKENS) assert.ok(!showsSecret(cut(`x ${one.token} y`), one), `${one.kind}: not cut whole`);
});

for (const [bound, keep, show] of [
  ["a shown head (SHOWN_HEAD_CHARS)", SHOWN_HEAD_CHARS, (text) => headCut(heldRedactorOf([HELD], []), text, SHOWN_HEAD_CHARS)],
  ["a live view's id (LIVE_ID_CHARS)", LIVE_ID_CHARS, (text) => cutHeld({ tools: [{ callId: text, name: "fetch", args: {} }] }, [HELD]).tools[0].callId],
]) {
  test(`a secret found by its shape alone shows none of its characters at ${bound}, at every offset across it`, () => {
    for (const one of TOKENS) {
      const secret = one.token.length - one.at;
      // From the token's first place in the text (a token longer than the bound starts with it) to just past the bound.
      for (let start = Math.max(one.at + 1, keep - secret - 1); start <= keep + 1; start++) {
        const head = shownAround(show, keep, one, start);
        assert.ok(!showsSecret(head, one, start - one.at), `${one.kind} starting at ${start} shows: ${JSON.stringify(head.slice(-80))}`);
      }
    }
  });
}
