// A CLI run that carries its own tool keys, through the adapter loop as it runs a CLI: the session writer the loop hands
// the CLI's adapter carries the run's cut (adapter-loop.ts, carriedRecordCut), so the CLI's native journal cuts the key
// before it names a record, and the next drive reads a line over 32 KiB that held it back cut, never "pieces no longer
// join". Here the CLI is a stand-in whose turn mirrors one such line and reads its rollout back, as Codex's next turn
// does at its drive's start. Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { NativeJournal, readJournal } from "@parcha/agentrun-kernel/process";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** A CLI stand-in whose one turn writes `line` to its rollout and reads the rollout back on a fresh drive (`seen`). */
function mirroringCli(line, seen) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let turn;
      return {
        get state() { return "new"; },
        async send() {
          turn = (async () => {
            const signal = new AbortController().signal;
            const journal = new NativeJournal(await openDrive({ writer: io.writer, signal }));
            journal.append("rollout:t", line);
            await journal.flush();
            seen.blobs = journal.records("rollout:t").filter((record) => record.blob).length;
            try {
              seen.read = (await readJournal(await openDrive({ writer: io.writer, signal }), "rollout:t")).map((record) => record.data);
            } catch (error) {
              seen.error = String(error?.message ?? error);
            }
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
}

/** Run one turn of a run that carries `carried`, whose CLI writes `line` to its rollout and reads it back on a new drive. */
async function mirrorThroughRunner(t, carried, line) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const redact = heldRedactor(secretRedactor([]));
  // As the claim carries a run's own tool keys before its loop starts (claim-secrets.ts).
  redact.carry("run-1", [carried]);
  const seen = {};
  const createLoop = createAdapterLoop(() => ({
    adapter: mirroringCli(line, seen),
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Answer.",
    record: "loop",
    hooks: quiet,
  }));
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", redact, ...TIMING });
  t.after(async () => {
    await runner.close();
    await release(opened);
  });
  await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run settled and released", 30_000);
  return seen;
}

test("a CLI run carrying its own key: a rollout line over 32 KiB that holds the key reads back cut on the next drive", async (t) => {
  const carried = ["not-a-secret", "carried", randomBytes(6).toString("hex")].join("-");
  // A tool's error that echoes the URL it called, the key in its query string, after a long compact-JSON output.
  const rows = JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` })));
  const line = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: `${rows} GET https://api.example.com/search?q=x&key=${carried} 403` } });
  const seen = await mirrorThroughRunner(t, carried, line);
  assert.equal(seen.blobs, 1, "the line is kept as a blob");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], line.replace(carried, "[redacted]"), "the line with the key cut in place, the rest as written");
});

test("a CLI run carrying its own key: a rollout line over 32 KiB without the key, holding a stretch of 8,192 characters or more with no blank, reads back as written on the next drive", async (t) => {
  // The shape of a steered Codex run's rollout: a reasoning item's encrypted_content, one unbroken stretch of base64,
  // that holds no carried key. A cut that took any such stretch for a secret changed the blob after it was named, and
  // the next turn's drive failed "journal blob <sha> (rollout:t #0) is missing".
  const carried = ["not-a-secret", "carried", randomBytes(6).toString("hex")].join("-");
  const encrypted = randomBytes(30_000).toString("base64");
  const line = JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: encrypted } });
  assert.ok(Buffer.byteLength(line) > 32 * 1024 && !/\s/.test(encrypted) && !line.includes(carried), "over 32 KiB, one unbroken stretch, no key");
  const seen = await mirrorThroughRunner(t, carried, line);
  assert.equal(seen.blobs, 1, "the line is kept as a blob");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], line, "the line byte for byte");
});
