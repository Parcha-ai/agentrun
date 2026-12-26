// The server's reads of runs that keep as much state as a run may (STATE_RUN_CEILING): the state stays in the database,
// and the reads say the same as of the whole journal. A session's run, whose state is in its resume log's batches, and an
// agy terminal's, whose store is kept in small pieces. On SQLite, and on Postgres when it is given.
//
// What is good, set before the first run; the row prints each and fails past the last two:
// - the longest write, one take of STATE_BUDGET in one commit: 5 s, half of the store's own deadline;
// - the longest read of one such run alone: 1 s; of one among RUNS read at once: 3 s;
// - what the server is sent of a run: under a tenth of its journal;
// - the server's extra memory while it reads RUNS of them at once: 64 MiB, half of what they keep.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { PANE_STATE } from "../dist/runner/pane-rollout.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { SERVED, wholeState } from "./state-reads.mjs";

const RUNS = 4;
const EXTRA = 64 * 1024 * 1024;
// As the ACP adapter bounds and cuts it (its state.ts): a run's whole state, one take's, a piece of a file, one of a terminal's SQLite store.
const STATE_RUN_CEILING = 32 * 1024 * 1024;
const STATE_BUDGET = 8 * 1024 * 1024;
const STATE_PIECE = 64 * 1024;
const PANE_SQLITE_PIECE = 16 * 1024;

const WRITER = { id: "writer-1", epoch: 1 };
const piece = (bytes) => ({ piece: randomBytes(32).toString("hex"), data: randomBytes(bytes).toString("base64") });
/** `records` as the batch `n` of a session's resume log. */
const batch = (n, records) => [
  [7, "kernel.start", { key: `journal:${n}`, stepId: `step-j${n}`, name: "journal", replay: "journal", input: { v: 1, n, streams: { "acp.state": { from: n, entries: records.map((data, i) => ({ id: `r${n}-${i}`, data })) } } }, writer: WRITER }],
  [7, "kernel.end", { stepId: `step-j${n}`, status: "completed", output: { n, records: records.length, writer: WRITER } }],
];
const SHAPES = {
  "a session's run": { size: STATE_PIECE, records: batch },
  "an agy terminal's": { pane: "agy", size: PANE_SQLITE_PIECE, records: (_, pieces) => pieces.map((data) => [1, PANE_STATE, data]) },
};

const timed = async (read) => {
  const from = performance.now();
  const value = await read();
  return { value, ms: Math.round(performance.now() - from) };
};

for (const [name, { pane, size, records }] of Object.entries(SHAPES)) {
  test(`${name}, as much state kept as a run may: the server's reads leave it in the database, and say the same`, { timeout: 170_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
    await agentWithRevision(store);
    const at = new Date(clock.now).toISOString();
    let longest = 0;
    /** A run that is over, `bytes` of state in its journal, written in takes of at most STATE_BUDGET, a commit each. */
    const run = async (id, bytes) => {
      await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Do it." }, ...(pane ? { pane } : {}) } });
      const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
      const journal = store.journal(claim);
      const put = async (rows) => {
        const writes = [];
        for (const [conversationId, kind, data] of rows) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
        return (await timed(() => commitWrites(journal, writes, context))).ms;
      };
      await commitWrites(journal, [1, 7].map((each) => ({ type: "conversation", value: { id: each } })), context);
      await put([[1, KINDS.message, { role: "person", text: "Do it.", at }], [1, KINDS.turnStart, { at }]]);
      for (let kept = 0, n = 0; kept < bytes; ) {
        const rows = [];
        for (let take = 0; take < STATE_BUDGET && kept + take < bytes; n++) {
          const pieces = Array.from({ length: (512 * 1024) / size }, () => piece(size));
          rows.push(...records(n, pieces));
          take += JSON.stringify(pieces).length;
          if (take >= STATE_BUDGET || kept + take >= bytes) kept += take;
        }
        longest = Math.max(longest, await put(rows));
      }
      await put([[1, KINDS.message, { role: "model", text: "Done.", at }]]);
      await journal.close(context);
      await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", endedAt: clock.now });
      return id;
    };
    const small = await run("run-small", 0);
    const long = [];
    for (let i = 1; i <= RUNS; i++) long.push(await run(`run-${i}`, STATE_RUN_CEILING));

    // A store of its own for each way, so neither reads what the other left in memory.
    const { store: served } = await storeOn(t, { file, clock, role: "runner" });
    const { store: other } = await storeOn(t, { file, clock, role: "runner" });
    const sizeOf = async (from, options) => JSON.stringify((await journalRecords(from.readJournal(long[0], options), context)).entries).length;
    const [without, whole] = [await sizeOf(served, SERVED), await sizeOf(other)];
    assert.ok(whole > STATE_RUN_CEILING, `the whole journal: ${whole}`);
    assert.ok(without * 10 < whole, `what the server was sent: ${without} of ${whole}`);
    const told = [];
    for (const [what, read] of Object.entries({ timeline: (from) => runTimeline(from, long[0], context), usage: (from) => runUsageOverStore(from, long[0]) })) {
      const [a, b] = [await timed(() => read(served)), await timed(() => read(wholeState(other)))];
      assert.deepEqual(a.value, b.value, what);
      told.push(`${what} ${a.ms} ms (whole ${b.ms})`);
    }
    const child = fileURLToPath(new URL("./fixtures/read-long-runs.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [child, file, String(clock.now), small, ...long], { timeout: 60_000 });
    const { took, extra } = JSON.parse(stdout.trim().split("\n").at(-1));
    const among = Math.max(...took.flatMap((each) => Object.values(each)));
    t.diagnostic(`${name}: longest write ${longest} ms; alone ${told.join(", ")}; sent ${without} of ${whole} bytes; ${RUNS} at once: longest read ${among} ms, ${(extra / 1024 / 1024).toFixed(1)} MiB more memory`);
    assert.ok(extra < EXTRA, `the server's extra memory: ${extra}`);
  });
}
