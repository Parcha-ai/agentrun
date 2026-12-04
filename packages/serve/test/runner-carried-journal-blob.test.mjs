// A run that carries its own tool keys (claim-secrets.ts: a research run's web key) has every journal commit cut of them
// as its runner writes it (runner.ts fenced). The cut is in place: text that holds no carried key is written as it came.
// A CLI harness's native journal keeps a record over 32 KiB as pieces (kernel.blob) named by its text's sha256, and the
// next drive reads them back against that name: a follow-up turn's drive, or one rebuilt after a lost link. A Codex
// rollout line holding a tool's compact JSON output runs 8,192 characters and more with no whitespace. The cut used to put
// such a run as "[redacted]" whole, so the pieces no longer hashed to their name and the next drive failed with "journal
// blob ... is missing" on a run that carried no key in that line at all. A line that does hold a carried key is still cut.
// Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { NativeJournal, readJournal } from "@parcha/agentrun-kernel/process";
import { queue, release, stores } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");

const RUN = "run-1";
const KEY = "session:run-1";
const STREAM = "rollout:thread-1";
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };

/** A Codex rollout line as its tail reads it: a tool's output of compact JSON, `rows` rows of it. */
const outputLine = (rows, extra = "") =>
  JSON.stringify({
    timestamp: "2026-12-04T18:12:00.000Z",
    type: "response_item",
    payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify(Array.from({ length: rows }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` }))) + extra },
  });

test("a run carrying its own key: a native journal record kept as a blob reads back whole on the next drive, and a record holding the key is still cut", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, RUN);
  const carried = ["not-a-secret", "carried", randomBytes(6).toString("hex")].join("-");
  const redact = heldRedactor(secretRedactor([]));
  // As the claim carries a run's own tool keys before its loop starts (claim-secrets.ts).
  redact.carry(RUN, [carried]);
  // Over 32 KiB, so the journal keeps it as a blob; no whitespace from its output's start to its end.
  const big = outputLine(500);
  // Under 32 KiB, so it stays inline, with the carried key in its output.
  const keyed = outputLine(20, ` key=${carried}`);
  assert.ok(JSON.stringify(big).length > 32 * 1024 && JSON.stringify(keyed).length < 32 * 1024);
  const seen = {};
  const createLoop = (deps) => ({
    async start(claim) {
      const harness = await Harness.open(deps.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
      try {
        const sessions = journalSessions(harness, ctx, { flush: () => deps.flush() });
        // The turn that mirrors the rollout: its drive's journal writes both lines.
        const first = await openDrive({ writer: await sessions.open(KEY), signal: deps.signal });
        const journal = new NativeJournal(first);
        journal.append(STREAM, big);
        journal.append(STREAM, keyed);
        await journal.flush();
        seen.blobs = journal.records(STREAM).filter((record) => record.blob).length;
        // The next turn's drive, opened again on the session as the store holds it: the rollout it resumes Codex from.
        const next = await openDrive({ writer: await sessions.open(KEY), signal: deps.signal });
        try {
          seen.read = (await readJournal(next, STREAM)).map((record) => record.data);
        } catch (error) {
          seen.error = String(error?.message ?? error);
        }
      } finally {
        await harness.close(ctx);
      }
      return { state: "ended" };
    },
    async command() {
      return { refused: "no commands here" };
    },
    async stop() {},
  });
  let released = () => {};
  const releasedNow = new Promise((resolve) => (released = resolve));
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", redact, ...TIMING, onEvent: (event) => (event.type === "released" || event.type === "claim-lost") && released() });
  t.after(async () => {
    await runner.close();
    await release(opened);
  });
  await releasedNow;
  assert.equal(seen.blobs, 1, "the long line is kept as a blob, the short one inline");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], big, "the blob's line as the CLI wrote it, byte for byte");
  assert.ok(!seen.read[1].includes(carried), "the carried key is cut from the line that held it");
  assert.equal(seen.read[1], keyed.replace(carried, "[redacted]"), "in place: the rest of that line as it was");
});
