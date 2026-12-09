// GRE-5936: a value granted to a pane from 1Password (onepassword/pane-secrets.ts) is carried into the run's redactor
// (HeldRedact.carry), and the pane's mirror cuts it out of each piece of the CLI's session files before journaling it
// (runner/pane-loop.ts rolloutText, redact.ts cutSessionText). So the journal at rest holds none raw, and neither does any
// reader of it: the served timeline, which renders those files (store-reads/pane-transcript.ts) cut by the run's cut
// (run-cut.ts), and that cut holds no 1Password value (the runner leases them in its own process). The file a next
// claim restores from the cut pieces still parses, line by line; Codex and pi both resume such a file (GRE-5936, step 1).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { mirrorThreads, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { cutSessionText, heldRedactorOf } = await import("../dist/runner/redact.js");

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
// A 1Password value of no known secret shape (a password): one of a known shape (a ghp_ token) is cut by its shape
// whoever holds it (learn/secrets.ts SECRET_SHAPES), so it would prove nothing about the cut's values.
const GRANTED = "zebra-lantern-marble-917-copper";
const PATH = "2026/12/01/rollout-2026-12-01T00-00-00-thread-1.jsonl";

/** Entries appended to run `runId`'s ROOT conversation under a claim, as the pane appends them (pane-loop.ts
 *  commitEntries): the conversation made with the first, each entry's id minted by the journal. */
async function appendAsPane(store, runId, entries) {
  const claim = await store.claim(runId, "runner-a");
  const journal = store.journal(claim);
  const writes = [];
  if (!(await journal.conversation(1, ctx))) writes.push({ type: "conversation", value: { id: 1 } });
  for (const { kind, data } of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  const result = await journal.commit([writes], () => {}, ctx);
  if (result.kind === "refused") throw result.refused;
  await store.release(claim).catch(() => {});
}

/** A Codex thread in which a command was given the granted value and printed it, and the model said it back. */
const thread = lines([
  { type: "session_meta", timestamp: at(0), payload: { id: "thread-1", cwd: "/workspace", model_provider: "openai" } },
  { type: "turn_context", timestamp: at(1), payload: { model: "gpt-x", cwd: "/workspace" } },
  { type: "response_item", timestamp: at(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "print my database password" }] } },
  { type: "response_item", timestamp: at(3), payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "agentrun-secret exec --keys DB_PASSWORD -- printenv DB_PASSWORD"] }) } },
  { type: "response_item", timestamp: at(4), payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: `${GRANTED}\n`, metadata: { exit_code: 0 } }) } },
  { type: "response_item", timestamp: at(5), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `The password is ${GRANTED}.` }] } },
]);

function scratch(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "granted-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a granted 1Password value (of no known secret shape) a pane's command printed into its Codex thread is cut on the served timeline, and no journal row holds it raw", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "p1", agentId: "agent-1", revisionId: "rev-1", pane: true }, { body: { input: { content: "" }, pane: "codex" } });
  // The CLI's session file, as Codex wrote it in the pane's home.
  const home = scratch(t);
  mkdirSync(join(home, "sessions", "2026", "12", "01"), { recursive: true });
  writeFileSync(join(home, "sessions", PATH), thread);
  // The run's redactor carries the granted value, as paneSecrets' carry does (pane-loop.ts: deps.redact.carry).
  const redact = heldRedactorOf([], []);
  redact.carry("p1", [GRANTED]);
  // The pane's mirror, its pieces cut as pane-loop.ts rolloutText cuts them, journaled as the pane journals them.
  const pieces = [];
  await mirrorThreads(home, new Map(), async (path, text) => void pieces.push({ kind: ROLLOUT, data: { path, text: cutSessionText(text, redact.carried("p1")) } }), { under: "sessions" });
  assert.equal(pieces.length, 1);
  await appendAsPane(store, "p1", pieces);

  // The journal at rest: no row holds the value raw.
  const journal = store.readJournal("p1");
  const stored = (await journal.scanEntries({ conversationId: 1, order: "ascending" }, 100, undefined, ctx)).items;
  assert.ok(stored.some((entry) => entry.kind === ROLLOUT), "the piece is journaled");
  assert.ok(!JSON.stringify(stored).includes(GRANTED), "no journal row holds the granted value raw");

  // The served timeline: the thread is on it, the value is not.
  const deps = { serverSecrets: () => ["agentrun-server-token-0123456789"], sealKey: undefined, keyEnv: () => ({}) };
  const served = JSON.stringify(await servedTimelineRows(deps, store, "p1", ctx, true));
  assert.ok(served.includes("print my database password"), `the thread is on the timeline: ${served.slice(0, 300)}`);
  assert.ok(!served.includes(GRANTED), "the granted value is cut, never served raw");

  // The file a next claim restores from the journal still parses, line by line, with the value cut to the mark.
  const back = scratch(t);
  await restoreThreads(back, stored);
  const restored = readFileSync(join(back, "sessions", PATH), "utf8");
  assert.ok(!restored.includes(GRANTED));
  assert.ok(restored.includes("[redacted]"));
  for (const line of restored.split("\n").filter(Boolean)) JSON.parse(line);
  assert.equal(restored.split("\n").length, thread.split("\n").length, "every line kept");
});

test("cutSessionText: a line with no carried value stays byte for byte; one with a value is cut in place; one the cut would take whole stays JSON", () => {
  const redact = heldRedactorOf([], []);
  redact.carry("r", [GRANTED]);
  const cut = redact.carried("r");
  const plain = '{"type":"x","payload":{"text":"nothing secret here","n":1.50}}';
  const said = JSON.stringify({ type: "y", payload: { text: `the value ${GRANTED} said` } });
  const encoded = JSON.stringify({ type: "z", payload: { url: `https://x.test/?p=${encodeURIComponent(GRANTED)}%20end`, keep: "kept" } });
  const out = cutSessionText(`${plain}\n${said}\n${encoded}\n`, cut).split("\n");
  assert.equal(out[0], plain, "untouched, number formatting and all");
  assert.equal(out[3], "", "the trailing newline kept");
  for (const line of out.slice(0, 3)) {
    assert.ok(!line.includes(GRANTED), line);
    JSON.parse(line);
  }
  assert.match(out[1], /the value \[redacted\] said/);
  assert.equal(JSON.parse(out[2]).payload.keep, "kept", "the rest of a cut line kept");
  assert.equal(cutSessionText("not json " + GRANTED, cut).includes(GRANTED), false, "a line that is no JSON is cut as text");
});

test("the pane's mirror journals each piece through rolloutText, which cuts what the run carried", () => {
  const src = readFileSync(new URL("../src/runner/pane-loop.ts", import.meta.url), "utf8");
  assert.match(src, /mirrorThreads\(sessionHomeReal, sizes, \(path, text\) => append\(ROLLOUT, \{ path, text: rolloutText\(text\) \}\)/);
  assert.match(src, /const carried = deps\.redact\.carried\(claim\.runId\);\s+return carried \? cutSessionText\(text, carried\) : text;/);
});
