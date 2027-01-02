import assert from "node:assert/strict";
import { after, test } from "node:test";
import { sendCommand } from "../dist/runner/commands.js";
import { cap, capRun, quiet, rootEntries, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { stores, until, within } from "./runner-support.mjs";

after(closeOpenSessions);

test("a wrap-up tool check and its refusal record use the cap and ceiling from before the spend read", { timeout: 90_000 }, async (t) => {
  const callIds = [];
  const ran = [];
  const reads = [
    { entered: Promise.withResolvers(), spend: Promise.withResolvers(), spentUsd: 6, raise: { capUsd: 8 } },
    { entered: Promise.withResolvers(), spend: Promise.withResolvers(), spentUsd: 9, raise: { capUsd: 11, ceilingUsd: 11 } },
  ];
  let held;
  const hooks = {
    ...quiet,
    beforeIntent: async ({ callId }) => {
      held = reads[callIds.length];
      callIds.push(callId);
    },
  };
  const script = [{ call: "lookup", args: { query: "first" } }, { call: "lookup", args: { query: "second" } }, { say: "done" }];
  const tools = {
    lookup: {
      name: "lookup",
      replaySafe: true,
      ask: false,
      run: async ({ query }) => {
        ran.push(query);
        return "found";
      },
    },
  };
  // On SQLite or Postgres, whichever the tests run on. The agent is there already (stores()), so capRun's own create is nothing.
  let server;
  const storesOf = async () => {
    const opened = await stores();
    server = opened.server;
    return { server: { agents: { create: async () => {} }, runs: server.runs }, store: opened.runners[0] };
  };
  const { row, sent, store } = await capRun(t, {
    ms: 60_000,
    storesOf,
    specOf: (sent) => piAdapterSpec({ script, tools, hooks }, { fetch: scriptedOrigin(script, sent) }),
    cap: { capUsd: 5, park: cap.parkOf, checkRaise: cap.checkRaise },
    runCap: {
      capUsd: () => 5,
      ceilingUsd: () => 10,
      modelOf: () => SONNET,
      beside: async () => {
        const read = held;
        held = undefined;
        if (!read) return 0;
        read.entered.resolve();
        return read.spend.promise;
      },
    },
    during: async () => {
      try {
        for (const { entered, spend, spentUsd, raise } of reads) {
          await within(entered.promise, `the tool's spend read before the $${raise.capUsd} raise`, 20_000);
          const command = await sendCommand(server, "run-1", { kind: "raise", body: raise });
          const taken = await until(async () => (await server.commands("run-1", command.id - 1))
            .find((row) => row.id === command.id && row.takenAt != null), `the $${raise.capUsd} raise committed`, 10_000);
          assert.equal(taken.refused, null);
          spend.resolve(spentUsd);
        }
      } finally {
        for (const { spend } of reads) spend.resolve(0);
      }
    },
  });

  assert.equal(row.state, "ended");
  assert.equal(callIds.length, 2);
  // The first call can run at either committed reach ($10 or $8). A mixed reach of $5 refuses it.
  assert.deepEqual(ran, ["first"], "only the first tool runs, with room at either committed reach ($10 or $8)");
  // The second call is refused at its $8 reach even though the raise to $11 landed during the read.
  assert.match(JSON.stringify(sent[2]?.messages), /Budget nearly spent/);
  assert.deepEqual(await rootEntries(store, "agentrun.cap_refused"), [{ callId: callIds[1], capUsd: 8 }]);
});
