// A pane mirrors its CLI's session files into the journal in pieces (pane-loop.ts mirrorThreads), and the runner's
// fenced journal cuts each piece of the run's carried values line by line (redact.ts cutCarriedWrites, rolloutCut). A
// line longer than one mirror read (16 MiB) used to go in pieces cut at a character's start: neither half is JSON, so
// the line cut read each half as plain text, and a half the carried cut answered whole (a granted value in a form only
// its decoding finds, or decodings past its read budget) came back as "[redacted]" with the rest of the line glued on.
// The restored session file then held a line that is not JSON: Codex skips such a line on resume, and pi, whose entries
// chain by parentId, also loses every entry before it. A line up to MIRROR_LINE_MAX now goes whole, in one piece.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { mirrorThreads, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { cutCarriedWrites, heldRedactorOf } = await import("../dist/runner/redact.js");

const MIB = 1024 * 1024;
const GRANTED = "zebra lantern/marble+917&copper";
const ENCODED = encodeURIComponent(encodeURIComponent(GRANTED));
const NAME = "rollout-2026-12-10T06-00-00-thread-1.jsonl";
const J = (record) => `${JSON.stringify(record)}\n`;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function cutOf() {
  const redact = heldRedactorOf([], []);
  redact.carry("p1", [GRANTED]);
  return redact.carried("p1");
}

/** The file mirrored tick by tick as a live pane does, each piece cut as the fenced journal cuts its commit, then
 *  restored as the next claim restores it. */
async function mirroredCutRestored(t, text) {
  const home = scratch(t, "pane-long-line");
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", NAME), text);
  const sizes = new Map();
  const pieces = [];
  const cut = cutOf();
  const put = async (path, piece) => {
    const [[write]] = cutCarriedWrites([[{ type: "entry", value: { kind: ROLLOUT, data: { path, text: piece } } }]], cut);
    pieces.push(write.value);
  };
  for (let tick = 0; tick < 4; tick++) await mirrorThreads(home, sizes, put);
  const back = scratch(t, "pane-long-line-back");
  await restoreThreads(back, pieces);
  return { pieces, file: readFileSync(join(back, "sessions", NAME), "utf8") };
}

const meta = J({ type: "session_meta", payload: { id: "thread-1" } });
const after = J({ type: "turn_context", payload: { model: "gpt-x" } });

test("a line past one mirror read holding a value only the decoding finds is restored as a JSON line, its value gone", async (t) => {
  const long = J({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: `token=${ENCODED} ${"y".repeat(17 * MIB)}` } });
  const { pieces, file } = await mirroredCutRestored(t, meta + long + after);
  assert.ok(pieces.every((piece) => piece.data.text.endsWith("\n")), "every piece is whole lines");
  const lines = file.split("\n").filter(Boolean);
  assert.equal(lines.length, 3, "every line kept");
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(parsed.map((record) => record.type), ["session_meta", "response_item", "turn_context"]);
  assert.equal(parsed[1].payload.call_id, "c1", "the long line keeps its record");
  assert.ok(!file.includes(ENCODED) && !file.includes(GRANTED) && !file.includes(encodeURIComponent(GRANTED)), "no form of the value");
});

test("a line past one mirror read whose decodings pass the read budget, with no value in it, is restored as a JSON line", async (t) => {
  const long = J({ type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "%41".repeat(6 * MIB) } });
  const { pieces, file } = await mirroredCutRestored(t, meta + long + after);
  assert.ok(pieces.every((piece) => piece.data.text.endsWith("\n")), "every piece is whole lines");
  const lines = file.split("\n").filter(Boolean);
  assert.equal(lines.length, 3);
  const parsed = lines.map((line) => JSON.parse(line));
  assert.equal(parsed[1].payload.call_id, "c2");
  assert.equal(parsed[2].type, "turn_context");
});
