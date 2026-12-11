// A held value the redactor finds in every spelling it knows (redact/secrets.ts redactSecrets: as written, JSON-escaped,
// base64, hex, percent-encoded) is found whole only when all of it is read. The readers that read a head of a long text
// (key-refusal.ts redacted, redactedLive) read room for the value's widest spelling past what they show. Percent-encoded,
// a character outside ASCII is three UTF-8 bytes, each written %XX: nine characters for one of the value's. A long held
// value in CJK script written that way ran past a room sized for six, so its start was shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";

const { redacted, redactedLive, redactedAnswer } = await import("../dist/key-refusal.js");

/** `n` CJK characters, each three UTF-8 bytes, so nine characters percent-encoded. */
const cjk = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20000))).join("");
const value = cjk(1000);
const encoded = encodeURIComponent(value);
/** Six of the value's characters as encoded: a run of them shown is a part of the value shown. */
const part = encoded.slice(0, 54);

test("a held value written percent-encoded, nine characters for each of its own, is found whole before a head of the text is shown", () => {
  assert.equal(encoded.length, 9 * value.length);
  assert.equal(redacted(`${encoded} and the rest`, [value]).includes(part), false, "redacted: no part of it");
  assert.equal(redactedLive(`${encoded}${" more".repeat(3000)}`, [value]).includes(part), false, "redactedLive: no part of it");
  assert.equal(redactedAnswer(`${encoded} and the rest`, [value]).includes(part), false, "redactedAnswer: no part of it");
});

test("a failed run's served error that quotes a held value percent-encoded shows no part of it", async () => {
  const { viewOverStore } = await import("../dist/store-view.js");
  const { server } = await stores({ runners: 0 });
  await queue(server, "run-encoded");
  const claim = await server.claim("run-encoded", "runner-a", { leaseMs: 60_000 });
  await server.runs.update(claim, { state: "failed", summary: `the request to ${encoded} failed` });
  const view = await viewOverStore(server, "run-encoded", { origin: "https://run.test", serverSecrets: () => [value] });
  assert.equal(view.error.code, "run_failed");
  assert.equal(JSON.stringify(view.error).includes(part), false, JSON.stringify(view.error).slice(0, 200));
});

test("the room read past a shown head is the widest any spelling the redactor finds takes of one character of a held value", async () => {
  const { WIDEST_FORM_PER_CHARACTER, widestForm } = await import("../dist/held-form.js");
  // Per UTF-16 code unit of the value: ASCII, two UTF-8 bytes, three (CJK), and a pair of surrogates (four bytes). JSON
  // writes each unit as \uXXXX at most.
  const spellings = {
    percent: (c) => encodeURIComponent(c).length,
    json: (c) => 6 * c.length,
    hex: (c) => 2 * Buffer.byteLength(c),
    base64: (c) => Math.ceil((4 * Buffer.byteLength(c)) / 3),
  };
  let widest = 0;
  for (const c of ["a", "é", "漢", "😀"]) for (const width of Object.values(spellings)) widest = Math.max(widest, width(c) / c.length);
  assert.equal(WIDEST_FORM_PER_CHARACTER, widest);
  assert.equal(widestForm(["ab", value]), WIDEST_FORM_PER_CHARACTER * value.length + 16);
  assert.equal(widestForm([]), 16);
});

// A text stored cut (at a size bound, before it was redacted) may end inside a held value's spelling: the readers that
// serve one hold back its last widestForm characters, where such a part would sit. Each reader below, its value
// percent-encoded and cut 7000 characters in: past six characters a character of it (6016 here), short of nine (9016),
// and short of the 8192-character run the redactor withholds whole by itself.
const storedCut = `refused ${encoded.slice(0, 7_000)}`;

test("a graph part's error stored cut inside a held value written percent-encoded shows no part of it", async () => {
  const { servedPart } = await import("../dist/graph-served.js");
  const decision = servedPart("decision", { id: "dec-1", status: "failed", error: storedCut, error_cut: true }, [value]);
  const effect = servedPart("effect", { tool: "llm", status: "failed", error: storedCut, error_cut: true }, [value]);
  for (const served of [decision, effect]) assert.equal(JSON.stringify(served).includes(part), false, JSON.stringify(served).slice(0, 200));
});

test("a Timeline decision row whose error was stored cut inside a held value written percent-encoded shows no part of it", async () => {
  const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { decisionKey } = await import("../dist/workflow/decisions.js");
  const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
  const sessionDoc = (id, kind, key, docValue) => ({ type: "document.create", record: { id, kind, scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key !== undefined ? { key } : {}) }, content: { kind: "base", version: 1, value: docValue } });
  const { server } = await stores({ runners: 0 });
  await queue(server, "run-decision");
  const claim = await server.claim("run-decision", "runner-a", { leaseMs: 60_000 });
  const journal = server.journal(claim);
  const [countId, rowId] = [await journal.mintId(), await journal.mintId()];
  const receipt = { v: 1, id: "d1", at: "2026-11-05T00:00:00.000Z", node: "check", kind: "judge", request: { index: 0, count: 1 }, status: "failed", error: storedCut, error_truncated: true };
  await commitWrites(journal, [sessionDoc(countId, "agentrun.decisions.count", undefined, { count: 1 }), sessionDoc(rowId, "agentrun.decisions", decisionKey(0), receipt)], context);
  await journal.close(context);
  const rows = await servedTimelineRows({ serverSecrets: () => [value], sealKey: undefined, keyEnv: () => ({}) }, server, "run-decision", context);
  const decision = rows.find((row) => row.kind === "decision");
  assert.ok(decision, JSON.stringify(rows.map((row) => row.kind)));
  assert.equal(JSON.stringify(rows).includes(part), false, JSON.stringify(decision).slice(0, 200));
});

test("a runner's log line or stored text cut at its head, a held value written percent-encoded starting before the cut: no part of it", async () => {
  const { headCut, heldRedactorOf } = await import("../dist/runner/redact.js");
  const cut = heldRedactorOf([value], []);
  const keep = 2_000;
  // The value starts 100 characters before the head's bound and ends 8900 past it: past the 8192 a shape is read for,
  // short of nine characters a character of it. headCut reads at least those 8192 past the head, and a run of the value
  // that long is withheld whole by the redactor itself, so this holds under the six-fold room too: a regression check of
  // the runner's head, not a row the factor decides.
  const text = `${"lorem ipsum ".repeat(200).slice(0, keep - 100)}${encoded} ${"tail ".repeat(4_000)}`;
  assert.equal(headCut(cut, text, keep).includes(part), false);
});
