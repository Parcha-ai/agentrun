// A runner that holds secrets its redactor cuts none of (each shorter than the redactor's 8 characters, so left out) runs
// no claim: the run ends failed in words that say why, before its loop is made or asked, and no secret is in the words.
// A claim whose spec opens only such secrets (holdClaimed) is refused the same way. A runner that holds no secret at all
// runs as before, and so does one whose redactor holds one value or more. The values are dummies; no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { heldRedactor, holdClaimed, keepText, mustSeed, secretRedactor, UNSEEDED_WORDS } = await import("../dist/runner/redact.js");

const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** A secret shorter than the redactor's floor (8 characters): offered to it, and left out. */
const SHORT = "k-7char";
const LONG = "not-a-secret-canary-scrub-1";

/** A runner over a store holding one run, its redactor `redact` and its loop one that only counts its starts; the run's
 *  row once the runner let it go or its loop was started, and how many times it was. */
async function runUnder(t, redact) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-unseeded-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await server.flush?.();
  let started = 0;
  const createLoop = () => ({
    start: async () => {
      started += 1;
      return { state: "interrupted" };
    },
    command: async () => ({ ok: true }),
    stop: async () => {},
  });
  runner = startRunner({ store, createLoop, name: "runner-a", redact, ...TIMING });
  for (const end = Date.now() + 30_000; ; ) {
    const row = await server.runs.get("run-1");
    if (started > 0 || (row.state !== "running" && row.state !== "queued" && row.runner === null)) return { row, started };
    assert.ok(Date.now() < end, `the run did not end: ${JSON.stringify(row)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a runner whose redactor was handed secrets and holds none of them (each shorter than 8) refuses its claim in words, before its loop runs", async (t) => {
  const { row, started } = await runUnder(t, secretRedactor([SHORT]));
  assert.equal(started, 0, "the loop was never started");
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(row.summary, UNSEEDED_WORDS);
  assert.ok(!JSON.stringify(row).includes(SHORT), "the words carry no secret");
});

test("a runner whose redactor holds a value, or that holds no secret at all, runs its claim", async (t) => {
  for (const redact of [secretRedactor([SHORT, LONG]), secretRedactor([]), keepText]) {
    const { row, started } = await runUnder(t, redact);
    assert.equal(started, 1, "the loop was started");
    assert.notEqual(row.summary, UNSEEDED_WORDS);
  }
});

test("a claim that opens only secrets its runner's redactor leaves out is refused (holdClaimed), in the same words; one that opens a secret it holds goes on", () => {
  const empty = heldRedactor(keepText);
  assert.throws(() => holdClaimed(empty, { SCRUB_SHORT_TOKEN: SHORT }), (error) => error.name === "ClaimRefused" && error.message === UNSEEDED_WORDS);
  const seeded = heldRedactor(keepText);
  holdClaimed(seeded, { SCRUB_SHORT_TOKEN: SHORT, SCRUB_CANARY_TOKEN: LONG });
  assert.equal(seeded(`the token ${LONG}`), "the token [redacted]");
  assert.doesNotThrow(() => mustSeed(seeded));
  // Nothing offered, nothing held: no secret to cut, so nothing to refuse.
  assert.doesNotThrow(() => holdClaimed(heldRedactor(keepText), {}));
});
