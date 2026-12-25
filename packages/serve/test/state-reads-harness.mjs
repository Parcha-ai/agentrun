// Shared by the tests, one file per harness, that what each harness's own loop wrote is read the same by the server with and
// without the state it keeps to go on from (store/journal/state-record.ts): runs of it through the runner, on its stand-in, finished, stopped, lost and taken
// over, and waiting on a person. The runs are the conformance suite's; after each, its store is read both ways. A
// stand-in's words are few, so each record of kept state is first made as long as a real session's (longState), in a copy of its store.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { registerHarnessConformance } from "../dist/runner/conformance/harness.js";
import { openSqliteStore } from "../dist/store/index.js";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { sameWithoutState } from "./state-reads.mjs";
import { onPostgres } from "./store-target.mjs";

const CASES = [
  "crash after intent, before result: interrupted",
  "stop ends the turn; the run says why",
  "park on ask; resume on the command row",
  "the end-of-run turn's answer is read, never unanswered, and the loop's record never shows that turn as a message",
];

/** A copy in `dir` of the store at `file`, the harness's kept state padded past the size a server reads whole. Returns the
 *  name of every effect the run started. */
function longState(file, dir) {
  const from = new DatabaseSync(file, { readOnly: true, timeout: 10_000 });
  try {
    from.prepare("VACUUM INTO ?").run(join(dir, STORE_FILE));
  } finally {
    from.close();
  }
  const db = new DatabaseSync(join(dir, STORE_FILE));
  try {
    db.prepare("UPDATE pi_entries SET record = json_set(record, '$.data.input.streams.pad', ?) WHERE json_extract(record, '$.kind') = 'kernel.start' AND json_extract(record, '$.data.name') = 'journal'").run("x".repeat(4_096));
    db.prepare("UPDATE pi_entries SET record = json_set(record, '$.data.text', ?) WHERE json_extract(record, '$.kind') = 'kernel.blob'").run("x".repeat(4_096));
    return db.prepare("SELECT DISTINCT json_extract(record, '$.data.name') AS name FROM pi_entries WHERE json_extract(record, '$.kind') = 'kernel.start'").all().map(({ name }) => name);
  } finally {
    db.close();
  }
}

/** Registers the runs of `subject` (a conformance subject, `closeOpenSessions` its module's) and their reads. `keeps`:
 *  whether this harness keeps state of the kinds a server's read leaves out. */
export function readsWithoutState(subject, closeOpenSessions, { keeps = true } = {}) {
  let left = 0;
  const names = new Set();
  registerHarnessConformance(subject, {
    test: (name, options, body) => {
      if (!CASES.some((title) => name === `${subject.name}: ${title}`)) return;
      test(`${name}; then every read of it is the same without the kept state`, { ...options, skip: options.skip || (onPostgres ? "SQLite only: opens the case's own file" : false) }, async (t) => {
        const before = process.env.TMPDIR;
        const dir = mkdtempSync(join(before ?? tmpdir(), "state-reads-"));
        const cleanups = [];
        const stores = [];
        process.env.TMPDIR = dir;
        try {
          await body({ after: (fn) => cleanups.push(fn) });
          const dataDir = join(dir, "copy");
          mkdirSync(dataDir);
          for (const each of longState(join(dir, readdirSync(dir).find((each) => each.startsWith("agentrun-conformance-")), STORE_FILE), dataDir)) names.add(each);
          for (let i = 0; i < 2; i++) stores.push(await openSqliteStore({ dataDir, role: "runner" }));
          const [run] = await stores[0].runs.list({});
          const found = await sameWithoutState(...stores, run.id);
          assert.ok(found.answers.servedTimeline.value.length > 0, JSON.stringify(found.answers.servedTimeline).slice(0, 400));
          left += found.left.length;
        } finally {
          try {
            for (const store of stores) await store.close();
            for (const cleanup of cleanups) await cleanup();
            await closeOpenSessions();
          } finally {
            if (before === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = before;
            rmSync(dir, { recursive: true, force: true });
          }
        }
      });
    },
  });
  test(`${subject.name}: the runs above kept ${keeps ? "state that was left out" : "none of the state a read leaves out"}`, { skip: onPostgres }, (t) => {
    t.diagnostic(`${left} records left out; effects started: ${[...names].join(", ") || "none"}`);
    assert.equal(left > 0, keeps);
  });
}
