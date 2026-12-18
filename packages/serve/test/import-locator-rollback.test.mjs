import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { READERS } from "@parcha/agentrun-import";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { planImport, runImport } from "../dist/import.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { runMetricsOf } from "../dist/timeline/index.js";
import { at, sessionId, writeSession } from "./fixtures/import-sessions.mjs";
import { storeOn } from "./store-helpers.mjs";

test("an unreadable part leaves its copied request for the next part of the import", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "import-parts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const id = sessionId(1);
  const base = (i) => ({ sessionId: id, cwd, uuid: `entry-${i}`, timestamp: at(i) });
  const user = (i) => ({ ...base(i), type: "user", message: { role: "user", content: "A fixture question." } });
  const answer = (i) => ({
    ...base(i),
    type: "assistant",
    requestId: `request-${i}`,
    message: {
      id: `answer-${i}`, role: "assistant", model: "claude-sonnet-5",
      content: [{ type: "text", text: `Fixture answer ${i}.` }],
      usage: { input_tokens: 10, output_tokens: 7 },
    },
  });
  const first = writeSession(join(home, ".claude", "projects", "-first", `${id}.jsonl`), [user(0), answer(1), user(2)]);
  const copy = writeSession(join(home, ".claude", "projects", "-second", `${id}.jsonl`), [user(0), answer(1), user(3), answer(4)]);
  const options = { home, all: true, sources: ["claude-code"], env: {}, keys: false };
  const plan = await planImport(options);
  assert.deepEqual(plan.projects.flatMap((project) => project.sessions.map(({ file }) => file)), [first, copy]);

  for (const [name, accepted] of [["before the first key", 0], ["after the shared request's keys", 3], ["both parts readable", Infinity]]) {
    await t.test(name, async (t) => {
      let writing = false;
      const claude = READERS["claude-code"];
      const read = claude.read;
      t.mock.method(claude, "read", (locator, cursor, opts) => {
        if (locator.file !== first || !writing || !opts?.seen) return read(locator, cursor, opts);
        let noted = 0;
        const seen = {
          has: (record) => opts.seen.has(record),
          add(record) {
            if (++noted > accepted) throw Object.assign(new Error("injected read failure"), { code: "EIO" });
            opts.seen.add(record);
            return this;
          },
        };
        return read(locator, cursor, { ...opts, seen });
      });

      const { store } = await storeOn(t);
      const report = await runImport(store, plan, { ...options, onProgress: (phase) => { writing = phase === "write"; } });
      const unread = report.skipped.filter(({ kind }) => kind === "unread");
      assert.deepEqual(unread.map(({ what }) => what), accepted === Infinity ? [] : [first]);

      const rows = await store.runs.list({});
      assert.equal(rows.length, 1);
      const { requests, input, output } = rows[0].metrics;
      assert.equal(requests, 2, "the shared and unique requests each count once");
      assert.deepEqual([input, output], [20, 14], "both requests contribute their token counts");
      const entries = await runEntries(store, rows[0].id, BACKGROUND_CONTEXT);
      const journal = runMetricsOf(entries);
      assert.deepEqual([journal.requests, journal.input, journal.output], [requests, input, output], "the journal and stored metrics agree");
    });
  }
});
