// POST /runs/{id}/stop and /cancel under an Idempotency-Key, and with last_message_id: a retry or a late delivery never
// ends a turn its sender did not mean. No runner here: the run waits unclaimed, so its commands stay as written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { momentOverStore } from "../dist/store-view.js";
import { stop } from "../dist/runs-over-store.js";
import { agent, serve } from "./support.mjs";

async function started(t, options = {}) {
  const served = await serve(t, { runner: false, ...options });
  assert.equal((await served.api("POST", "/agents", agent("helper"))).status, 201);
  const run = await served.api("POST", "/agents/helper/runs", { input: { content: "start" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return { ...served, id: run.body.run_id };
}
const kindsOf = (store, id) => async () => (await store.commands(id, 0)).map((command) => command.kind);

for (const verb of ["stop", "cancel"]) {
  test(`a ${verb} retried under its key after a restart lost its answer writes no second ${verb}`, { timeout: 120_000 }, async (t) => {
    const first = await started(t, {
      beforeKeep: async (path) => {
        if (path.endsWith(`/${verb}`)) throw new Error("the server stopped before it kept the answer");
      },
    });
    const { id } = first;
    const key = { "idempotency-key": "end-1" };
    assert.equal((await first.api("POST", `/runs/${id}/${verb}`, undefined, key)).status, 500, "its answer never came");
    await first.stop();

    const { api, store } = await serve(t, { runner: false, data: first.data });
    const kinds = kindsOf(store, id);
    assert.deepEqual(await kinds(), [verb], `the ${verb} was written before the answer was lost`);
    // A stopped run takes a message as its next turn; a cancelled one takes none.
    if (verb === "stop") assert.equal((await api("POST", `/runs/${id}/messages`, { content: "go on" })).status, 202);
    const before = await kinds();
    const retry = await api("POST", `/runs/${id}/${verb}`, undefined, key);
    assert.equal(retry.status, verb === "stop" ? 200 : 202, JSON.stringify(retry.body));
    assert.equal(retry.body[verb === "stop" ? "stopped" : "cancel_requested"], true);
    assert.equal(retry.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await kinds(), before);
    assert.ok(!JSON.stringify(await store.commands(id, 0)).includes("end-1"), "no raw key in the store");
  });

  test(`a ${verb} that names a message older than the run's newest is refused and writes nothing`, async (t) => {
    const { api, store, id } = await started(t);
    const kinds = kindsOf(store, id);
    const said = async (content) => (await api("POST", `/runs/${id}/messages`, { content })).body.message_id;
    const seen = await said("first");
    const newer = await said("second");
    for (const old of ["none", seen]) {
      const late = await api("POST", `/runs/${id}/${verb}?last_message_id=${old}`);
      assert.equal(late.status, 412, JSON.stringify(late.body));
      assert.deepEqual(late.body.error.details, { reason: "newer_message", last_message_id: newer });
    }
    assert.deepEqual(await kinds(), ["steer", "steer"]);
    const now = await api("POST", `/runs/${id}/${verb}?last_message_id=${newer}`);
    assert.ok(now.status < 300, JSON.stringify(now.body));
    assert.deepEqual(await kinds(), ["steer", "steer", verb]);
  });
}

test("a run that has taken no message is stopped with last_message_id none, and an empty one is refused", async (t) => {
  const { api, store, id } = await started(t);
  assert.equal((await api("POST", `/runs/${id}/stop?last_message_id=`)).status, 422);
  assert.equal((await api("POST", `/runs/${id}/stop?last_message_id=none`)).body.stopped, true);
  assert.deepEqual(await kindsOf(store, id)(), ["stop"]);
});

test("a message that lands between a stop's read and its write refuses the stop", async (t) => {
  const { api, store, id } = await started(t);
  const moment = await momentOverStore(store, id);
  const raced = new Proxy(store, {
    get(target, name) {
      if (name !== "command") return Reflect.get(target, name, target)?.bind?.(target) ?? Reflect.get(target, name, target);
      return async (...args) => {
        if (args[1].kind === "stop") await api("POST", `/runs/${id}/messages`, { content: "one more thing" });
        return target.command(...args);
      };
    },
  });
  await assert.rejects(stop(raced, moment, { lastMessageId: "none" }), (error) => error.extra?.details?.reason === "newer_message");
  assert.deepEqual(await kindsOf(store, id)(), ["steer"]);
});

test("with neither a key nor a message, each stop is written, as before", async (t) => {
  const { api, store, id } = await started(t);
  await api("POST", `/runs/${id}/stop`);
  await api("POST", `/runs/${id}/stop`, {});
  assert.deepEqual(await kindsOf(store, id)(), ["stop", "stop"]);
});
