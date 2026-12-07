import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { liveWorld, RUN, SCRIPT } from "./live-support.mjs";

const deps = { serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

/** Record the batches Pi wrote so the same run can be replayed with a different grouping. */
function recording(calls) {
  return (journal) =>
    new Proxy(journal, {
      get(target, key) {
        if (key === "commit") return async (batches, receive, context) => {
          const result = await target.commit(batches, receive, context);
          calls.push(JSON.parse(JSON.stringify(batches.slice(0, result.stored))));
          return result;
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
}

test("the first timeline read after a fast tool shows its call and result in order, with or without grouped commits", { timeout: 40_000 }, async (t) => {
  const first = await liveWorld(t);
  const calls = [];
  await first.run(SCRIPT, { journal: recording(calls) });
  const ended = await first.ended("ended");

  const second = await liveWorld(t);
  const claim = await second.server.claim(RUN, "replayer", { leaseMs: 60_000 });
  assert.ok(claim);
  const journal = second.server.journal(claim);
  let grouped = 0;
  for (let at = 0; at < calls.length; at += 2) {
    const batches = [...calls[at], ...(calls[at + 1] ?? [])];
    if (batches.length > 1) grouped++;
    const end = batches.flat().find((write) => write.type === "entry" && write.value.kind === KINDS.end);
    if (end) journal.stage({ run: { state: "ended", summary: ended.summary }, effect: Number(end.value.id) });
    const result = await journal.commit(batches, () => {}, ctx);
    assert.equal(result.stored, batches.length, "every batch stored");
  }
  assert.ok(grouped > 0, "the replay stored multiple batches per write");
  assert.equal((await second.row()).state, "ended", "the replay includes the terminal write");
  const commits = (store) => store.readJournal(RUN).commitsAfter(0, 100, ctx);
  const [before, after] = await Promise.all([commits(first.server), commits(second.server)]);
  const entries = ({ commits }) => commits.map((commit) => [commit.seq, commit.entries.map((entry) => entry.id)]);
  assert.deepEqual(entries(after), entries(before), "the grouped journal keeps its individual commits");

  const expected = await servedTimelineRows(deps, first.server, RUN, ctx);
  const actual = await servedTimelineRows(deps, second.server, RUN, ctx);
  const visible = (rows) => rows.filter((row) => row.tool_name === "read" || row.kind === "final_answer").map((row) => [row.kind, row.tool_use_id, row.tool_status, row.text]);
  const read = expected.find((row) => row.kind === "tool_use" && row.tool_name === "read");
  assert.ok(read?.tool_use_id, "the first read after the run can still see the call");
  assert.deepEqual(visible(expected), [
    ["tool_use", read.tool_use_id, null, null],
    ["tool_result", read.tool_use_id, "success", null],
    ["final_answer", null, null, "done"],
  ]);
  const content = (rows) => rows.map((row) => [row.kind, row.summary, row.text, row.tool_use_id, row.tool_status]);
  assert.deepEqual(content(actual), content(expected), "grouping changes neither row order nor visible outcome");
});
