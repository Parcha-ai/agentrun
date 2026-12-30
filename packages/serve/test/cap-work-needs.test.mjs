import assert from "node:assert/strict";
import { test } from "node:test";
import { StorageRequestError } from "@earendil-works/pi-durable";
import { fauxAdapter } from "@parcha/agentrun-kernel/testing";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { startRunner } from "../dist/runner/runner.js";
import { viewOverStore } from "../dist/store-view.js";
import { cap, quiet, rootEntries, specCap, STEADY } from "./adapter-pi-cap-support.mjs";
import { stores, until } from "./runner-support.mjs";

// An input token's price where a raise message adds input: so low that the wrap-up note's own bytes cost nothing.
const INPUT_USD = 1e-10;

// Output only at $0.0001 a token. The refused request asks exactly its least, $0.10.
// The warm median excludes the first answer. The last two columns give the tool outcome
// one cent short with the request booked before and after the call, respectively.
for (const [costs, need, before, after] of [
  [[], 0.30, "noted", "noted"],
  [[0.02], 0.30, "refused", "runs"],
  [[0.02, 0.01], 0.255, "refused", "runs"],
  [[0.02, 0.01, 0.03, 0.04, 0.02], 0.23, "refused", "refused"],
]) {
  for (const bookAfter of [false, true]) {
    checkBooking({ costs, need, bookAfter });
    checkBooking({ costs, need, bookAfter, short: 0.01, outcome: bookAfter ? after : before });
  }
}
checkBooking({ costs: [0.02], need: 0.30, bookAfter: false, usd: 0.09 });
// A raise message adds `extra` of input. With nothing priced, the request, the typical step and the answer kept back
// each count it: three times it is room for the tool call, once is short.
for (const extra of [0.10, 0.01]) {
  for (const bookAfter of [false, true]) {
    checkBooking({ costs: [], need: 0.30, bookAfter, extra, usd: 0.10 + extra, short: -3 * extra });
    checkBooking({ costs: [], need: 0.30, bookAfter, extra, usd: 0.10 + extra, short: -extra, outcome: "noted" });
  }
}

function checkBooking({ costs, need, bookAfter, short = 0, outcome = "runs", usd = 0.10, extra = 0 }) {
  const booking = `book ${usd} ${bookAfter ? "after" : "before"} the tool`;
  const raise = extra ? ` plus ${Math.round(-short / extra)} x the raise message's ${extra}` : short ? " less one cent" : "";
  test(`budget pause after ${costs.length} priced answers, ${booking}, new runner at work_needs_usd${raise}`, async (t) => {
    const { server, runners: [one, two] } = await stores({ runners: 2 });
    let capUsd = costs.reduce((sum, cost) => sum + cost, 0.09);
    let reads = 0;
    let raised = false;
    const read = { name: "read", description: "Read", inputSchema: { type: "object" }, replay: "safe", call: async () => (++reads, { text: "read" }) };
    const script = () => [
      ...costs.map((usd) => ({ say: "Working.", usd, outputTokensAsked: usd * 10_000 })),
      { calls: [{ call: "read" }], bookAfter, usd, outputTokensAsked: 1_000, ...(extra ? { inputTokensMax: raised ? Math.round(extra / INPUT_USD) : 0 } : {}) },
      { say: "Done.", usd: 0.001, outputTokensAsked: 10 },
    ];
    const notes = [];
    const spec = () => {
      const adapter = fauxAdapter({ script });
      return {
        // Supply the standalone bounds a model proxy measures, recording notes on sent requests.
        adapter: { ...adapter, open: (session, io) => adapter.open(session, { ...io, models: { ...io.models,
          beforeRequest: async (request) => {
            const ticket = await io.models.beforeRequest({ ...request, alone: { inputTokensMax: request.inputTokensMax } });
            notes.push(Boolean(request.noted && !ticket?.noteDropped));
            return ticket;
          },
        } }) },
        session: { key: "root", label: "root", system: [], tools: [read], context: "fresh" },
        input: "Read.", hooks: quiet, record: "loop", gate: () => "allow",
        cap: { capUsd, park: (error) => cap.parkOf(error, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
        runCap: { capUsd: () => capUsd, modelOf: () => ({ id: "faux", api: "openai-responses", price: { input: extra ? INPUT_USD * 1e6 : 0, output: 100 }, outputCeiling: 1_000 }) },
      };
    };
    const start = (store, name) => startRunner({ store, name, createLoop: createAdapterLoop(spec), ...STEADY });
    await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
    const first = start(one, "first");
    const settled = async () => {
      const row = await server.runs.get("run-1");
      return row.runner === null && !["queued", "running"].includes(row.state) && row;
    };
    const row = await until(settled, "pause", 20_000).finally(() => first.close());
    assert.equal(row.state, "parked", row.summary);
    const [{ pending }] = await rootEntries(server, "agentrun.budget");
    capUsd = pending.spent_usd + pending.held_usd + pending.work_needs_usd - short;
    raised = true;
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd } });
    const second = start(two, "second");
    t.after(() => second.close());
    const end = await until(async () => {
      const now = await settled();
      return now && now.epoch > row.epoch && now;
    }, "raised run", 20_000);
    assert.equal(end.state, "ended", end.summary);
    assert.equal(notes[costs.length], outcome === "noted");
    assert.equal(reads, outcome === "runs" ? 1 : 0);
    assert.ok(pending.work_needs_usd >= need && pending.work_needs_usd * 1e6 <= Math.round(need * 1e6) + 1, JSON.stringify(pending));
  });
}

test("budget pause omits work_needs_usd when the session read after refusal fails", async (t) => {
  const { server, runners: [store] } = await stores();
  const capUsd = 0.09;
  const adapter = fauxAdapter({ script: () => [{ say: "Never sent.", outputTokensAsked: 1_000 }] });
  let refusals = 0;
  const failedReads = [];
  const loop = createAdapterLoop(() => ({
    adapter: { ...adapter, open: (session, io) => adapter.open(session, { ...io, models: { ...io.models,
      beforeRequest: (request) => io.models.beforeRequest({ ...request, alone: { inputTokensMax: request.inputTokensMax } }),
    } }) },
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Answer.", hooks: quiet, record: "loop", gate: () => "allow",
    cap: specCap(capUsd),
    runCap: {
      capUsd: () => capUsd,
      modelOf: () => ({ id: "faux", api: "openai-responses", price: { input: 0, output: 100 }, outputCeiling: 1_000 }),
      // Admission already read the session. Only the next scan can lose the work figure.
      judged: (_, answer) => { if (answer?.refuse && answer.figures?.workNeedsUsd !== undefined) refusals++; },
    },
  }));
  const createLoop = (deps) => loop({ ...deps, journal: (claim) => {
    const journal = deps.journal(claim);
    const scan = journal.scanEntries.bind(journal);
    t.mock.method(journal, "scanEntries", async (query, ...rest) => {
      if (refusals === 1 && !failedReads.length) {
        failedReads.push(query.conversationId);
        // A plain storage error fails the entire session and restarts the runner.
        throw new StorageRequestError("Session journal unavailable");
      }
      return scan(query, ...rest);
    });
    return journal;
  } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const runner = startRunner({ store, name: "first", createLoop, ...STEADY });
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return now.runner === null && !["queued", "running"].includes(now.state) && now;
  }, "pause", 20_000).finally(() => runner.close());
  const [session] = await rootEntries(server, "agentrun.session.key");
  assert.deepEqual(failedReads, [session.conversation]);
  assert.equal(row.state, "parked", row.summary);
  assert.equal(adapter.requests, 0);
  assert.equal(refusals, 1);
  const { error, pending } = await viewOverStore(server, "run-1", { origin: "", serverSecrets: () => [] });
  assert.equal(error, null);
  assert.equal(pending.kind, "budget");
  assert.equal(pending.needs_usd, 0.10);
  assert.equal(pending.least_cap_usd, 0.10);
  assert.equal("work_needs_usd" in pending, false);
});
