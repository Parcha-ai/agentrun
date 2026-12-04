// A runner whose redactor was handed a secret it can cut (8 characters or more) and does not hold it runs no claim: the
// run ends failed in words that say why, before its loop is made or asked, and no secret is in the words. A claim whose
// spec opens such a secret and its redactor does not hold it (holdClaimed) is refused the same way. A value shorter than
// that is never cut by any redactor (a placeholder such as AGENT_MODEL_API_KEY=none for a gateway that takes no key), so
// a runner handed only such values runs its claims, as does one that holds no secret at all. The values are dummies; no
// network.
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

/** A redactor that was handed `LONG` and holds nothing: one that lost a secret on its way in. */
const lost = () => {
  const cut = (text) => text;
  Object.defineProperty(cut, "heldValues", { value: () => [], enumerable: false });
  Object.defineProperty(cut, "offered", { value: () => [LONG], enumerable: false });
  return cut;
};

test("a runner whose redactor was handed a secret of 8 characters or more and does not hold it refuses its claim in words, before its loop runs", async (t) => {
  for (const redact of [lost(), heldRedactor(lost())]) {
    const { row, started } = await runUnder(t, redact);
    assert.equal(started, 0, "the loop was never started");
    assert.equal(row.state, "failed", JSON.stringify(row));
    assert.equal(row.summary, UNSEEDED_WORDS);
    assert.ok(!JSON.stringify(row).includes(LONG), "the words carry no secret");
  }
});

test("a runner handed only a value shorter than 8 characters (a key-less gateway's placeholder), one that holds the values it was handed, and one that holds no secret at all each run their claim", async (t) => {
  for (const redact of [secretRedactor(["none"]), secretRedactor([SHORT]), secretRedactor([SHORT, LONG]), secretRedactor([LONG]), secretRedactor([]), keepText]) {
    const { row, started } = await runUnder(t, redact);
    assert.equal(started, 1, "the loop was started");
    assert.notEqual(row.summary, UNSEEDED_WORDS);
  }
});

test("a claim whose redactor does not hold a secret it opened is refused (holdClaimed), in the same words; one that opens a short secret, or one it holds, goes on", () => {
  assert.throws(() => holdClaimed(heldRedactor(lost()), { SCRUB_CANARY_TOKEN: "not-a-secret-canary-scrub-2" }), (error) => error.name === "ClaimRefused" && error.message === UNSEEDED_WORDS);
  assert.doesNotThrow(() => holdClaimed(heldRedactor(keepText), { SCRUB_SHORT_TOKEN: SHORT }));
  const seeded = heldRedactor(keepText);
  holdClaimed(seeded, { SCRUB_SHORT_TOKEN: SHORT, SCRUB_CANARY_TOKEN: LONG });
  assert.equal(seeded(`the token ${LONG}`), "the token [redacted]");
  assert.doesNotThrow(() => mustSeed(seeded));
  // Nothing offered, nothing held: no secret to cut, so nothing to refuse.
  assert.doesNotThrow(() => holdClaimed(heldRedactor(keepText), {}));
});
