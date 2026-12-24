// Two servers' changes of one agent on one store (agent-turn.ts, agent-delete.ts agentWriteTurns): one at a time, whichever
// server each was sent to. Each server is its own agentWriteTurns over the store, on SQLite and on Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agentWriteTurns } from "../dist/agent-delete.js";
import { agentTurnKey, agentTurns } from "../dist/agent-turn.js";
import { getAgent } from "../dist/agents-store.js";
import { ApiError } from "../dist/errors.js";
import { agentWithRevision, queued, storeOn, T0 } from "./store-helpers.mjs";

const ID = "agent-1";
const server = (store) => agentWriteTurns({ store, needAgent: async (id) => (await getAgent(store, id)) ?? Promise.reject(new ApiError("not_found", `no agent ${id}`)) });
/** A promise and its resolver. */
const gate = () => Promise.withResolvers();
/** Fails when `promise` has settled within 300 ms: three looks of a waiting server. */
const waits = async (promise) => assert.equal(await Promise.race([promise.then(() => "went on", () => "went on"), sleep(300, "waits")]), "waits");

test("a write sent to one server while another deletes the agent waits, then finds it gone and writes nothing", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const [one, two] = [server(store), server(store)];
  const [begun, go] = [gate(), gate()];
  const deleted = one.deleteInTurn(ID, async () => {
    begun.resolve();
    await go.promise;
    await store.agents.remove(ID);
  });
  await begun.promise;
  let wrote = false;
  const written = two.agentWrite(ID, async () => void (wrote = true));
  await waits(written);
  go.resolve();
  await deleted;
  await assert.rejects(written, (error) => error instanceof ApiError && error.code === "not_found");
  assert.equal(wrote, false);
  assert.equal(await store.settings.get(agentTurnKey(ID)), undefined, "no turn is left");
});

test("changes of one agent sent to two servers never overlap, and another agent's waits for none", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await agentWithRevision(store, "agent-2", "rev-2");
  const servers = [server(store), server(store)];
  let at = 0;
  let most = 0;
  let count = 0;
  await Promise.all(Array.from({ length: 12 }, (_, i) => servers[i % 2].agentWrite(ID, async () => {
    most = Math.max(most, ++at);
    const was = count;
    await sleep(5);
    count = was + 1;
    at--;
  })));
  assert.deepEqual([most, count], [1, 12]);

  const go = gate();
  const held = servers[0].agentWrite(ID, () => go.promise);
  assert.equal(await servers[1].agentWrite("agent-2", async () => "done"), "done");
  go.resolve();
  await held;
});

test("work that fails lets the turn go, and its own error is the answer", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await assert.rejects(server(store).agentWrite(ID, async () => { throw new Error("no disk"); }), /no disk/);
  assert.equal(await server(store).agentWrite(ID, async () => "done"), "done");
});

test("a turn a killed server left is taken once it ran out, and not before; one at work is kept", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await store.settings.put(agentTurnKey(ID), { holder: "a server that is gone", until: T0 + 1_000 });
  const taken = agentTurns(store)(ID, async () => "done");
  await waits(taken);
  clock.now += 1_000;
  assert.equal(await taken, "done");

  const go = gate();
  const begun = gate();
  const working = agentTurns(store, { turnMs: 1_000, keepEveryMs: 20 })(ID, () => (begun.resolve(), go.promise));
  await begun.promise;
  const other = agentTurns(store)(ID, async () => "done");
  // Four times the turn's length passes, a part at a time, its server keeping it meanwhile.
  for (let i = 0; i < 8; i++) {
    clock.now += 500;
    const until = clock.now + 1_000;
    while ((await store.settings.get(agentTurnKey(ID))).until < until) await sleep(5);
  }
  await waits(other);
  go.resolve();
  await working;
  assert.equal(await other, "done");
});

test("a change that waits too long is 503 unavailable, nothing done, and the turn it waited for stands", async (t) => {
  const { store } = await storeOn(t);
  const turn = { holder: "another server", until: T0 + 60_000 };
  await store.settings.put(agentTurnKey(ID), turn);
  let ran = false;
  await assert.rejects(agentTurns(store, { waitMs: 150 })(ID, async () => void (ran = true)), (error) => error instanceof ApiError && error.code === "unavailable" && error.status === 503);
  assert.equal(ran, false);
  assert.deepEqual(await store.settings.get(agentTurnKey(ID)), turn);
});

test("a message does not wait for another server's change of its agent", async (t) => {
  const { store } = await storeOn(t);
  const { id } = await queued(store);
  const go = gate();
  const begun = gate();
  const held = server(store).agentWrite(ID, () => (begun.resolve(), go.promise));
  await begun.promise;
  assert.equal(await server(store).runWrite(ID, id, async () => "sent"), "sent");
  go.resolve();
  await held;
});
