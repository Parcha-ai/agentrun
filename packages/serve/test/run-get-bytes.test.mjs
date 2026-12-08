// How much of a run's journal its GET reads, once the run has written big files through its tools: one codemode script
// writes 48 files of 1 MiB, and the journal keeps each call's input (its call.start entry and pi's tool task). The run's
// view and its cost never show an input whole, so they read each long one as its two ends (the view's sized for the
// longest value the run's cut holds, store-reads/journal.ts lightJournalOf; its cost's for the longest key taken,
// LIGHT_JOURNAL): what they read follows the run's calls, not the bytes it wrote. Counted as the bytes of the records the
// store's journal reads hand back, a figure that does not depend on the machine: before, the view and its cost read every
// byte written, about twice over (the call's entry and its task).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { follow, serve } from "./support.mjs";
import { LIGHT_STRING_KEEP, lightKeepOf } from "../dist/store/journal/light-record.js";

const FAT = new URL("./fixtures/faux-fat-writes.mjs", import.meta.url).pathname;
const MIB = 1024 * 1024;
const COUNT = 48;
/** The server's one secret here: the longest value the run's cut holds, so the view's ends are sized for it. */
const SECRET = "a-server-secret-0123456789abcdef";
/** The most of the journal the view and its cost may read. Each reads every input cut to its two ends, the call's entry
 *  and its task's: 48 calls × 2 records × 2 ends, the view's ends sized for the longest value it cuts (lightKeepOf of
 *  SECRET, about 18 KiB) and its cost's for the longest key taken (LIGHT_STRING_KEEP, about 90 KiB): about 20 MiB;
 *  twice that leaves room for the rest of the run's records. A read of the whole journal by each is over 190 MiB here. */
const READ_MAX = 2 * (COUNT * 2 * 2 * (lightKeepOf([SECRET]) + LIGHT_STRING_KEEP));

/** `store` counting the bytes (as JSON) of what every journal read hands back, its snapshots' reads too. */
function counted(store, seen) {
  const reads = (reader) =>
    new Proxy(reader, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return async (...args) => {
          const answer = await value.apply(target, args);
          if (answer && typeof answer === "object") seen.bytes += Buffer.byteLength(JSON.stringify(answer));
          return answer;
        };
      },
    });
  return new Proxy(store, {
    get(target, key) {
      if (key === "readJournal") return (...args) => reads(target.readJournal(...args));
      if (key === "snapshot") return (read) => target.snapshot((inner) => read(counted(inner, seen)));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test(`a run's view and its cost read a small part of the journal of a run that wrote ${COUNT} MiB through its tools`, { timeout: 300_000 }, async (t) => {
  const { viewOverStore, runCostOverStore } = await import("../dist/store-view.js");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const { api, store } = await serve(t, { faux: FAT });
  assert.equal((await api("POST", "/agents", { definition: { id: "fat", version: 1, name: "fat", instructions: "Answer.", skills: [], tools: ["read", "write"] } })).status, 201);
  const run = (await api("POST", "/agents/fat/runs", { input: { content: `Fat ${COUNT} 1` } })).body;
  await follow(api, run.run_id, ["completed"], { deadlineMs: 240_000 });
  // What the journal holds: every byte the run wrote, at least once.
  const whole = await journalRecords(store.readJournal(run.run_id), BACKGROUND_CONTEXT);
  const held = Buffer.byteLength(JSON.stringify(whole));
  assert.ok(held > COUNT * MIB, `the journal holds what the run wrote: ${held} bytes`);
  const seen = { bytes: 0 };
  const view = await viewOverStore(counted(store, seen), run.run_id, { origin: "https://run.test", serverSecrets: () => [SECRET] });
  assert.equal(view.result?.final_answer, `Done: ${COUNT}`);
  await runCostOverStore(counted(store, seen), run.run_id, view.cost?.usd ?? null);
  t.diagnostic(JSON.stringify({ journalBytes: held, readBytes: seen.bytes }));
  assert.ok(seen.bytes < READ_MAX, `the view and its cost read ${seen.bytes} bytes of a journal of ${held}`);
});
