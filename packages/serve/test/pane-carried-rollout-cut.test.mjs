// A value granted to a pane (onepassword/pane-secrets.ts carries it into the run's redactor) never reaches the journal
// raw, though the pane's mirror hands its CLI's session files to the journal as they were written (pane-loop.ts
// mirrorThreads): the pane's journal is the runner's fenced journal (runner.ts), which cuts every commit of the run's
// carried values, off the event loop (carriedOffLoop: run-cut-pool.ts cutOffLoop over redact.ts cutCarriedWrites). This
// file pins that path: the cut a commit of the pane's gets, made as the fenced journal makes it, leaves no granted value
// in the journal or on the served timeline, and a session file restored from it still parses line by line; and the
// wiring that puts the pane's commits through it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { cutCarriedWrites, heldRedactorOf } = await import("../dist/runner/redact.js");
const { carriedUse, cutOffLoop, INLINE_CUT_CHARS, runCuts } = await import("../dist/runner/run-cut-pool.js");

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
// A granted value of no known secret shape (a password): a value of a known shape is cut by its shape whoever holds it,
// so it would prove nothing about the carried cut.
const GRANTED = "zebra-lantern-marble-917-copper";
const PATH = "2026/12/01/rollout-2026-12-01T00-00-00-thread-1.jsonl";
const src = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("a pane's rollout commit, cut as the runner's fenced journal cuts it, holds no granted value in the journal or on the served timeline, and restores a file that parses", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "p1", agentId: "agent-1", revisionId: "rev-1", pane: true }, { body: { input: { content: "" }, pane: "codex" } });
  // A Codex thread in which a command was given the granted value and printed it, with enough output beside it that the
  // commit's text passes INLINE_CUT_CHARS: the cut is the worker's, as a real mirror's piece of a long thread is.
  const thread = lines([
    { type: "session_meta", timestamp: at(0), payload: { id: "thread-1", cwd: "/workspace", model_provider: "openai" } },
    { type: "turn_context", timestamp: at(1), payload: { model: "gpt-x", cwd: "/workspace" } },
    { type: "response_item", timestamp: at(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "print my database password" }] } },
    { type: "response_item", timestamp: at(3), payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "agentrun-secret exec --keys DB_PASSWORD -- printenv DB_PASSWORD"] }) } },
    { type: "response_item", timestamp: at(4), payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: `${"log line\n".repeat(INLINE_CUT_CHARS / 8)}${GRANTED}\n`, metadata: { exit_code: 0 } }) } },
    { type: "response_item", timestamp: at(5), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `The password is ${GRANTED}.` }] } },
  ]);
  assert.ok(thread.length > INLINE_CUT_CHARS);

  // The run's redactor carries the granted value, as the pane's secrets carry it (pane-loop.ts: deps.redact.carry).
  const redact = heldRedactorOf([], []);
  redact.carry("p1", [GRANTED]);
  // The pane's commit (pane-loop.ts commitEntries), cut as the fenced journal's commit cuts it (runner.ts carriedOffLoop).
  const claim = await store.claim("p1", "runner-a");
  const journal = store.journal(claim);
  const writes = [];
  if (!(await journal.conversation(1, ctx))) writes.push({ type: "conversation", value: { id: 1 } });
  writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: ROLLOUT, data: { path: PATH, text: thread } } });
  const pooled = runCuts.pooled;
  const sent = await cutOffLoop([carriedUse(redact.carried("p1"))], ([cut]) => cutCarriedWrites([writes], cut));
  assert.equal(runCuts.pooled, pooled + 1, "cut by the worker, off the event loop");
  const result = await journal.commit(sent, () => {}, ctx);
  assert.notEqual(result.kind, "refused");
  await store.release(claim).catch(() => {});

  const stored = (await store.readJournal("p1").scanEntries({ conversationId: 1, order: "ascending" }, 100, undefined, ctx)).items;
  assert.ok(stored.some((entry) => entry.kind === ROLLOUT), "the piece is journaled");
  assert.ok(!JSON.stringify(stored).includes(GRANTED), "no journal row holds the granted value raw");

  // The server's own secrets, none of which is a 1Password value: what the timeline shows of it is what the journal holds.
  const deps = { serverSecrets: () => ["agentrun-server-token-0123456789"], sealKey: undefined, keyEnv: () => ({}) };
  const served = JSON.stringify(await servedTimelineRows(deps, store, "p1", ctx, true));
  assert.ok(served.includes("print my database password"), "the thread is on the timeline");
  assert.ok(!served.includes(GRANTED), "the granted value is not served");

  const back = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "restored-"));
  t.after(() => rmSync(back, { recursive: true, force: true }));
  await restoreThreads(back, stored);
  const restored = readFileSync(join(back, "sessions", PATH), "utf8");
  assert.ok(!restored.includes(GRANTED) && restored.includes("[redacted]"));
  for (const line of restored.split("\n").filter(Boolean)) JSON.parse(line);
  assert.equal(restored.split("\n").length, thread.split("\n").length, "every line kept");
});

test("the wiring: every loop's journal is the fenced one, whose commit is cut of the run's carried values off the loop; the pane loop gets it and commits through it; a pane's granted values are carried", () => {
  const runner = src("runner/runner.ts");
  assert.match(runner, /journal: \(forClaim\) => fenced\(store\.journal\(forClaim\), fence, forClaim, /);
  assert.match(runner, /const sent = \[await carriedOffLoop\(args\[0\]\), \.\.\.args\.slice\(1\)\];/);
  // The cut is of what THIS run carried (the fenced journal's own runId, the claim's), not another run's.
  assert.match(runner, /const fenced = \(journal: Journal, fence: Fence, claim: [^\n]+\): Journal => \{\s+const \{ runId \} = claim;/);
  assert.match(runner, /const carriedOffLoop = async <T>\(given: T\): Promise<T> => \{\s+const carried = redact\.carried\(runId\);\s+return carried \? cutOffLoop\(\[carriedUse\(carried\)\], \(\[cut\]\) => cutCarriedWrites\(given, cut!\)\) : given;/);
  // One redactor: the one the fenced journal reads is the one the loops are given, which the pane carries into.
  assert.match(runner, /const redact = heldRedactor\(given\);/);
  const loops = /const loop = loopsOf\(\{([\s\S]*?)\n {4}\}\);/.exec(runner)?.[1] ?? "";
  assert.match(loops, /journal: \(forClaim\) => fenced\(store\.journal\(forClaim\), fence, forClaim, /);
  assert.match(loops, /^\s+redact,$/m, "the loops get the runner's own redactor");
  assert.match(src("runner/harness-loops.ts"), /if \(launch\.pane\) return \(await import\("\.\/pane-loop\.js"\)\)\.createPaneLoop\(launch, deps\);/);
  const pane = src("runner/pane-loop.ts");
  assert.match(pane, /const journal = deps\.journal\(claim\);/);
  assert.match(pane, /const result = await journal\.commit\(\[writes\], /);
  assert.match(pane, /carry: \(values\) => deps\.redact\.carry\(claim\.runId, values\),/);
});
