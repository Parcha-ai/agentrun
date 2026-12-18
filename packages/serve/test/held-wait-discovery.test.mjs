// The follower starts cold on each server. Only the journal, the channel ledger and the outbox survive.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { Waits } from "../dist/held-waits.js";
import { Webhooks } from "../dist/webhooks.js";
import { timelineOverStore, viewOverStore } from "../dist/store-view.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

for (const summary of ["Waiting for your reply", null]) {
  test(`one queued question across restart with summary ${summary}`, async (t) => {
    const { store, file } = await storeOn(t);
    await agentWithRevision(store);
    await store.runs.create({ id: "room", agentId: "agent-1", revisionId: "rev-1" }, {
      body: { title: "Book", input: { message: "Book" }, place: { mode: "runner" } },
    });
    const claim = await store.claim("room", "worker", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    const writes = [{ type: "conversation", value: { id: 1 } }];
    for (const entry of [
      { kind: "pi.user", model: [{ role: "user", content: "Book", timestamp: T0 }] },
      { kind: "pi.assistant", model: [{
        role: "assistant", stopReason: "toolUse", timestamp: T0,
        content: [{ type: "toolCall", id: "floor", name: "ask_person", arguments: { question: "Which floor?" } }],
      }] },
      { kind: "pi.tool-result", model: [{ role: "tool", toolCallId: "floor", content: [{ type: "text", text: "ok" }], timestamp: T0 }] },
      { kind: "agentrun.person.asked", data: { callId: "floor", inClaim: true, at: T0 } },
    ]) {
      writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, ...entry } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    await store.runs.update(claim, { summary });
    const key = randomBytes(32);
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const attempts = [];
    for (const first of [true, false]) {
      const db = first ? store : (await storeOn(t, { file })).store;
      const hook = new Webhooks(db, key, () => {}, { privateTargets: true });
      t.mock.method(hook, "schedule", () => {}); // Observe the durable queue without sending.
      await hook.load();
      if (first) await hook.save({ url: "http://127.0.0.1:9/hook" });
      const row = await db.runs.get("room");
      await hook.catchUp([row], () => assert.fail("still held"));
      const deps = { origin: "https://run.test", now: () => T0, serverSecrets: () => [] };
      const waits = new Waits({
        store: db, now: () => T0, rereadMs: 5_000, shadow: () => false,
        view: (id) => viewOverStore(db, id, deps),
        timeline: (id) => timelineOverStore(db, id, deps),
        agentName: async () => "Desk",
        subscribers: [{
          hears: () => hook.hears("run.needs_input"),
          tell: (notice, _wait, marker) => {
            attempts.push(marker);
            return hook.emit("run.needs_input", notice, marker);
          },
        }],
        toldAll: async (_id, calls) => (await Promise.all(calls.map((call) => call())), true),
        unread: (_id, reason) => assert.fail(reason),
      });
      await waits.readHeld(async () => [row], () => false, () => assert.fail("undelivered"));
      const posts = await db.channels.queued("webhook-out");
      assert.deepEqual(posts.map((post) => post.body), [JSON.stringify({
        type: "run.needs_input", timestamp: "2026-11-08T05:00:00.000Z",
        data: {
          run_id: "room", agent_id: "agent-1", agent_name: "Desk", status: "input_required",
          title: "Book", url: "/#/runs/room", pending: { kind: "question" },
        },
      })]);
      await hook.close();
      await db.close();
    }
    assert.deepEqual(attempts, ["1:4:waiting", "1:4:waiting"]);
  });
}
