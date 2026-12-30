// How long five pages of 100 ended runs take, the first time (each run's listing is still to be built) and again (kept),
// among a few triggers of other agents and among many. It prints the times and holds none to a bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { client, FAUX, scratch, startServe, withEnv } from "./support.mjs";
import { freshSchema, onPostgres, PG_URL } from "./store-target.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { wakeTarget } = await import("../dist/run-wakes.js");

const RUNS = 500, AGENTS = 10, OTHERS = 40, ENTRIES = 20;
const past = Date.parse("2026-01-01T00:00:00Z"), later = Date.parse("2036-01-01T00:00:00Z");

/** Oldest first: one run of each other agent, whose agents hold `triggers` triggers, then the 500 runs of ten agents: two
 *  thirds completed and a third failed, every tenth with a wake that was missed. */
async function seed(store, triggers) {
  const agent = (id) => store.agents.create({ id, name: id }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer." } });
  const ended = async (id, agentId, failed) => {
    await store.runs.create({ id, agentId, revisionId: `rev-${agentId}` });
    const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
    const journal = store.journal(claim);
    const writes = [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "Go on." }], timestamp: 0 }] } }];
    for (let n = 1; n < ENTRIES; n++) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Step ${n}.` }], usage: { cost: { total: 0.001 } }, timestamp: 0 }] } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    await store.runs.update(claim, { state: failed ? "failed" : "ended", ...(failed ? {} : { outcome: "completed" }), endedAt: Date.now() });
  };
  const wake = (id, agentId, runId, missed) => store.triggers.create({
    id, agentId, name: id, enabled: !missed, source: { kind: "schedule", at: new Date(missed ? past : later).toISOString() },
    target: wakeTarget(runId, { by: "run", reason: "Check again." }), nextAt: missed ? null : later, catchupWindowS: 3600,
  });
  for (let n = 0; n < OTHERS; n++) {
    await agent(`other-${n}`);
    await ended(`other-run-${n}`, `other-${n}`, false);
  }
  for (let n = 0; n < triggers; n++) await wake(`other-wake-${n}`, `other-${n % OTHERS}`, `other-run-${n % OTHERS}`, false);
  for (let n = 0; n < AGENTS; n++) await agent(`agent-${n}`);
  for (let n = 0; n < RUNS; n++) {
    await ended(`run-${n}`, `agent-${n % AGENTS}`, n % 3 === 0);
    if (n % 10 !== 0) continue;
    await wake(`wake-${n}`, `agent-${n % AGENTS}`, `run-${n}`, true);
    await store.triggers.record(`wake-${n}`, [{ key: `fire-${n}`, by: "schedule", nominalAt: past, status: "skipped", reason: "not_ready" }]);
  }
}

for (const triggers of [20, 500]) {
  test(`five pages of ended runs among ${triggers} triggers of other agents`, { timeout: 600_000 }, async (t) => {
    const data = await scratch(t);
    const schema = onPostgres ? await freshSchema(t) : undefined;
    const store = schema ? await openPostgresStore({ url: PG_URL, schema, role: "server" }) : await openSqliteStore({ dataDir: data, role: "server" });
    try {
      await seed(store, triggers);
    } finally {
      await store.close();
    }
    withEnv(t, { AGENTRUN_RUN_WAKES: "1", ...(schema ? { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema } : {}) });
    const server = await startServe({ data, port: 0, faux: FAUX, listerIdleMs: Infinity });
    try {
      const api = client(server.baseUrl, server.token);
      const timed = async (path) => {
        const from = performance.now();
        const { status, body } = await api("GET", path);
        assert.equal(status, 200, JSON.stringify(body));
        return { ms: Math.round((performance.now() - from) * 10) / 10, body };
      };
      const small = async () => (await timed("/runs/run-1")).ms;
      const say = (what, ms) => console.log(`page-of-runs store=${schema ? "postgres" : "sqlite"} triggers=${triggers} ${what} ms=${ms.join(",")}`);
      await small();
      say("small_read_alone", [await small(), await small(), await small()]);
      for (const round of ["first", "again", "third"]) {
        const seen = new Set(), pages = [], beside = [];
        let missed = 0;
        for (let cursor; seen.size < RUNS;) {
          const asked = timed(`/runs?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
          if (!cursor) beside.push(await small(), await small());
          const page = await asked;
          pages.push(page.ms);
          for (const run of page.body.runs) {
            seen.add(run.run_id);
            if (run.wake_missed) missed++;
          }
          if (!(cursor = page.body.next_cursor)) break;
        }
        assert.equal(seen.size, RUNS, `${round}: every run, each once`);
        assert.ok([...seen].every((id) => id.startsWith("run-")), `${round}: no other agent's run`);
        assert.ok(missed > 0, `${round}: the missed wakes are shown`);
        say(`${round}_pages`, pages);
        say(`${round}_small_read_beside_page_1`, beside);
      }
    } finally {
      await server.close();
    }
  });
}
