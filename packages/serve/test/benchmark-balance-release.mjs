// Offline only. Run with node --test test/benchmark-balance-release.mjs
// after building serve. The providers and agent loop are faux. The two
// store connections, command delivery, runner, interruption and cleanup are real.
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner } from "../dist/runner/runner.js";
import { pauseForBalance } from "../dist/balance.js";
import { releasePending, releaseStats } from "../dist/balance-release.js";
import { fauxLoops, STEADY_LEASE, stores, until } from "./runner-support.mjs";

test("faux provider release timings", async t => {
  const { server, runners: [store] } = await stores();
  const { createLoop, loops } = fauxLoops({ turnMs: 60000 });
  const runner = startRunner({ store, createLoop, name: "faux", pollMs: 10, commandPollMs: 10, ...STEADY_LEASE });
  t.after(() => runner.close());
  const host = { verifyBalanceStop: async () => ({ ok: true, revision: 1 }) };
  for (const [kind, concurrency] of [["gpu", 1], ["browser", 1], ["gpu", 8]]) {
    const trials = [];
    for (let i = 0; i < 100; i++) {
      const runId = "faux-" + kind + "-" + concurrency + "-" + i;
      await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
        title: "Benchmark", input: { content: "Wait." }, place: { mode: "runner" },
        host_scope: { source: "example", kind: "test", id: runId, version: "1" },
        turn_id: "first", features: { turn_budget_v1: true, live_usage_v1: true },
      } });
      const loop = await until(() => loops.find(l => l.claim?.runId === runId), "active loop");
      if (kind === "browser") {
        const journal = loop.journal;
        await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
          { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.browser_session_open",
            data: { provider: "faux", opened_at: Date.now(), tag: runId } } }], BACKGROUND_CONTEXT);
      } else for (let n = 0; n < concurrency; n++) {
        await server.computerIntervals.opened({ runId, provider: "faux", providerId: runId + "-" + n, startedAt: Date.now(),
          kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: kind, gpuCount: 1, diskGb: null });
      }
      await pauseForBalance(server, host, { runId, turnId: "first", stopId: runId });
      await until(async () => (await server.runs.get(runId)).state === "parked", "park");
      // Every tenth trial needs a second check. A deletion request does not end billing.
      const release = async ({ resource }) => {
        await wait(1);
        return { resource, billingStoppedAt: Date.now() };
      };
      if (i % 10 === 0) await releasePending(server, async () => undefined);
      await releasePending(server, release);
      const [pause] = await server.commands(runId, 0);
      if (pause.body.resources.length !== concurrency) throw new Error("Missing generation");
      trials.push(pause.body);
    }
    t.diagnostic(JSON.stringify({ provider: "faux", kind, concurrency, ...releaseStats(trials) }));
  }
});
