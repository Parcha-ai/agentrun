import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { SlackPosts } from "../dist/slack.js";
import { openStore } from "../dist/store/index.js";
import { Webhooks } from "../dist/webhooks.js";
import { FAUX, scratch, startServe } from "./support.mjs";

test("the follower catches up before paging, retries an unsaved end and drains its last page", { timeout: 60_000 }, async t => {
  const at = "2026-10-05T00:00:00.000Z";
  const trace = [];
  const channel = target => target instanceof SlackPosts ? "slack" : "hook";
  const blocked = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  let scheduled = Promise.withResolvers();
  let timer;
  let following = false;
  const { setTimeout, clearTimeout } = globalThis;
  t.mock.method(globalThis, "setTimeout", (fire, ms, ...args) => {
    if (!following || ms !== 250) return setTimeout(fire, ms, ...args);
    timer = { fire, unref() { trace.push("scheduled"); scheduled.resolve(); } };
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", handle => {
    if (!timer || handle !== timer) return clearTimeout(handle);
    trace.push("cancel");
    cancelled.resolve();
  });
  const advance = async () => {
    await scheduled.promise;
    scheduled = Promise.withResolvers();
    timer.fire();
  };

  t.mock.method(Webhooks.prototype, "catchUp", async function (rows) {
    trace.push([channel(this), ...rows.map(row => row.id)]);
    return [];
  });
  let saved = false;
  for (const target of [Webhooks, SlackPosts]) {
    t.mock.method(target.prototype, "emit", async function (event, notice, marker) {
      trace.push([channel(this), event, notice, marker]);
      if (!saved && channel(this) === "hook") {
        saved = true;
        return "unsaved";
      }
      return "queued";
    });
  }
  const close = Webhooks.prototype.close;
  t.mock.method(Webhooks.prototype, "close", function () {
    trace.push("close " + channel(this));
    return close.call(this);
  });

  const listener = createServer();
  listener.address = () => ({ address: "127.0.0.1", port: 7340 });
  const server = await startServe({
    data: await scratch(t), listener, faux: FAUX,
    log: line => { if (line.includes("catch_up_unread")) trace.push("unread"); },
    openStore: async options => {
      const store = await openStore({ ...options, now: () => Date.parse(at) });
      await store.agents.create({ id: "agent", name: "Agent" }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
      await store.runs.create({ id: "work", agentId: "agent", revisionId: "rev" });
      await store.runs.update(await store.claim("work", "runner", { leaseMs: 60_000 }), { state: "ended" });
      let heads = 0;
      t.mock.method(store.runs, "changesHead", async () => {
        following = true;
        trace.push("head");
        if (++heads < 3) throw new Error("try again");
        return "start";
      });
      const list = store.runs.list.bind(store.runs);
      t.mock.method(store.runs, "list", options => {
        if (following && !Object.keys(options).length) trace.push("list");
        return list(options);
      });
      const ended = { id: "work", state: "ended", endedAt: Date.parse(at), epoch: 1, runner: null };
      t.mock.method(store.runs, "changedSince", async (cursor, { limit }) => {
        trace.push([cursor, limit]);
        if (cursor === "start") {
          const hidden = Array.from({ length: 199 }, (_, n) => ({ ...ended, id: "audit." + n }));
          return { changes: [...hidden, ended], next: "page" };
        }
        if (cursor === "page") return { changes: [], next: "retry" };
        if (cursor === "retry") return { changes: [ended], next: "last" };
        blocked.resolve();
        await finish.promise;
        trace.push("drained");
        return { changes: [], next: "done" };
      });
      return store;
    },
  });
  try {
    for (let pass = 0; pass < 4; pass++) await advance();
    await Promise.race([blocked.promise, scheduled.promise]);
    assert.deepEqual(trace.at(-1), ["last", 200]);
    const done = server.close();
    await cancelled.promise;
    finish.resolve();
    await done;
    const notice = { run_id: "work", agent_id: "agent", agent_name: "Agent", status: "completed", title: "" };
    const deliveries = [["hook", "run.ended", notice, at], ["slack", "run.ended", notice, at]];
    assert.deepEqual(trace, [
      "head", "unread", "scheduled", "head", "scheduled",
      "head", "list", ["hook", "work"], ["slack", "work"],
      ["start", 200], ...deliveries, ["page", 200], "scheduled",
      ...deliveries, ["retry", 200], "scheduled",
      ["last", 200], "cancel", "drained", "close hook", "close slack",
    ]);
  } finally {
    finish.resolve();
    await server.close();
  }
});
