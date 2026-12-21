// GET /usage reads one fixed window. Compare the response before parsing so that
// changing line order, rounding or the spelling of a refusal is visible.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { serve } from "./support.mjs";

const day = 86_400_000;
const start = Date.UTC(2026, 6, 1);
const window = "from=2026-07-01&to=2026-07-03";

async function ended(store, id, agentId, startedAt, costUsd) {
  const revisionId = agentId + "-rev";
  await store.agents.create({ id: agentId, name: agentId }, { id: revisionId, kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId, revisionId, startedAt });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  const endedAt = startedAt + 1000;
  await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd, endedAt });
  await store.release(claim);
}

// A missing tool charge makes the total unknown. The other charges on the
// tombstone still contribute to the total and to each of their own lines.
async function partial(store, tokens) {
  await ended(store, "partial", "second", start + day, null);
  const meters = {
    tokens, tools: null, others: null, compute: 0.2,
    browser: { usd: 0.1, seconds: 3.4567896 },
    known: { tokens, others: 0.03, compute: 0.2, browser: 0.1 },
    notMetered: 2,
  };
  await store.runs.purge("partial", { meters, spend: { usd: null }, learning: null });
}

async function read(server, query, status, expected) {
  const res = await fetch(server.baseUrl + "/usage?" + query, {
    headers: { authorization: "Bearer " + server.token, "x-request-id": "usage-test" },
  });
  assert.equal(res.status, status, query);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-request-id"), "usage-test");
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, query + ": " + bytes.toString());
  return JSON.parse(bytes);
}

const groups = {
  meter: "b025943c632b633070a40bb60dd0ce381dc9d1ceb932de6b7260fb398a7e733c",
  agent: "319f0b300fcffacf2f826531c2d8637cff46b13b8a522807e35fe195bbdc97c4",
  day: "c46a224c2b0cd195e02678e931b9f5baa27835c0012de9cd9e66361469908fa6",
  key: "f38cc7e5c33c0910d1370cca61c822cb228ea7ea872e8373cf21fda5e1c7752b",
  region: "047ff55c4d438f6d55b5eef0991400cd8b7ae96707134f2d247c98a50e02ece6",
};

test("usage groups include the lower bound, keep unknown charges and exclude the end", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: start + 4 * day });
  const server = await serve(t, { runner: false });
  await ended(server.store, "rounded", "first", start, 1.2345678);
  await partial(server.store, 0.04);
  await ended(server.store, "free", "third", start + day + 1, 0);
  await ended(server.store, "outside", "fourth", start + 2 * day, 99);

  for (const [group, digest] of Object.entries(groups)) {
    const body = await read(server, window + "&group_by=" + group, 200, digest);
    assert.equal(body.total_usd, 1.604568);
    assert.equal(body.unpriced_runs, 1);
    if (group === "agent") {
      assert.deepEqual(body.lines, [
        { group: "third", usd: 0, unpriced_runs: 0 },
        { group: "second", usd: 0.37, unpriced_runs: 1 },
        { group: "first", usd: 1.234568, unpriced_runs: 0 },
      ]);
    }
  }
  const badDate = "f93d0f995feab6dd59d220577730c5603d3c6037eaccb9f333a65ad63bbdf3c7";
  const badGroup = "f37c9b631787baca6990dd38ded7ce194a0a26ebbcf3b2f70079d3efcbb0142c";
  for (const [query, digest, message] of [
    ["from=invalid", badDate, "from and to are RFC 3339 times"],
    ["to=invalid", badDate, "from and to are RFC 3339 times"],
    ["group_by=invalid", badGroup, "group_by is meter, agent, key, day or region"],
  ]) {
    const { error } = await read(server, query, 400, digest);
    assert.equal(error.message, message);
  }

  // The same run id, end and cost in a different store have different meters.
  const other = await serve(t, { runner: false });
  await partial(other.store, 0.08);
  const otherMeters = "7722e4a14a901a06d44a1ed1ca4f778afd8096a5d68e143c04107c772ea091eb";
  assert.equal((await read(other, window, 200, otherMeters)).total_usd, 0.41);
  assert.equal((await read(server, window, 200, groups.meter)).total_usd, 1.604568);
});

test("usage reuses an end's meters until the cost changes at the same end", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: start + 4 * day });
  const reads = [];
  const server = await serve(t, {
    runner: false,
    openStore: async (options) => {
      const store = await openStore(options);
      const readJournal = store.readJournal.bind(store);
      t.mock.method(store, "readJournal", (id, ...rest) => {
        reads.push(id);
        return readJournal(id, ...rest);
      });
      return store;
    },
  });
  await ended(server.store, "unknown", "writer", start, null);
  const unknown = "a604764b06a6c82cb34148dca2fde076c8d519eabe39f37644b4a8781ef0dafa";
  for (let i = 0; i < 2; i++) {
    const body = await read(server, window, 200, unknown);
    assert.equal(body.unpriced_runs, 1);
    assert.deepEqual(reads, ["unknown"]);
  }
  const { epoch, endedAt } = await server.store.runs.get("unknown");
  assert.ok(await server.store.runs.healCost("unknown", { epoch, endedAt }, { costUsd: 0.25, costUpperBound: false }));
  const priced = "9d9adfce1e56e7c272050bb9f31c67c74fb5bb00aa3ce06f1aeac1472f8a6865";
  assert.equal((await read(server, window, 200, priced)).total_usd, 0.25);
  assert.deepEqual(reads, ["unknown", "unknown"]);
});
