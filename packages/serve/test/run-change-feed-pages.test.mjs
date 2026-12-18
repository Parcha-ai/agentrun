import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { SlackPosts } from "../dist/slack.js";
import { openStore } from "../dist/store/index.js";
import { Webhooks } from "../dist/webhooks.js";
import { FAUX, scratch, startServe } from "./support.mjs";

test("a failed page keeps its cursor and the next poll retries ends before waits", { timeout: 60_000 }, async t => {
  const data = await scratch(t);
  const now = Date.parse("2026-10-05T00:00:00Z");
  const trace = [];
  let tick = Promise.withResolvers();
  let following = false;
  const { setTimeout, clearTimeout } = globalThis;
  let timer;
  t.mock.method(globalThis, "setTimeout", (fire, ms, ...args) => {
    if (!following || ms !== 250) return setTimeout(fire, ms, ...args);
    trace.push(["poll", ms]);
    timer = { unref() { trace.push("unref"); } };
    tick.resolve(fire);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", handle => {
    if (!timer || handle !== timer) return clearTimeout(handle);
    trace.push("cancel");
  });
  const advance = async () => {
    const fire = await tick.promise;
    tick = Promise.withResolvers();
    fire();
  };

  t.mock.method(Webhooks.prototype, "catchUp", async function () {
    trace.push(this instanceof SlackPosts ? "slack" : "webhooks");
    return [];
  });
  const start = async head => {
    following = false;
    tick = Promise.withResolvers();
    const listener = createServer();
    listener.address = () => ({ address: "127.0.0.1", port: 7340 });
    return startServe({
      data, listener, faux: FAUX,
      log: line => {
        if (line.includes("run_changes_unread")) trace.push("unread page");
        if (line.includes("run_notice_unread")) trace.push("unread notice");
      },
      openStore: async options => {
        const store = await openStore({ ...options, now: () => now });
        t.mock.method(store.runs, "changesHead", async () => {
          following = true;
          trace.push(["head", head]);
          return head;
        });
        const list = store.runs.list.bind(store.runs);
        t.mock.method(store.runs, "list", options => {
          if (following && !Object.keys(options).length) trace.push("list");
          return list(options);
        });
        const get = store.runs.get.bind(store.runs);
        const unread = new Set(["end", "wait"]);
        t.mock.method(store.runs, "get", async id => {
          if (id !== "end" && id !== "wait") return get(id);
          trace.push(["read", id]);
          if (unread.delete(id)) throw new Error("unavailable");
          return undefined;
        });
        let failed = false;
        t.mock.method(store.runs, "changedSince", async (cursor, { limit }) => {
          trace.push(["page", cursor, limit]);
          if (cursor !== "first") return { changes: [], next: "idle" };
          if (!failed) {
            failed = true;
            // A failure handling the page itself must leave the whole page available for replay.
            return { changes: [{ get state() { throw new Error("interrupted"); } }], next: "skipped" };
          }
          return {
            changes: [
              { id: "wait", state: "parked" },
              { id: "end", state: "ended" },
            ],
            next: "second",
          };
        });
        return store;
      },
    });
  };

  const server = await start("first");
  try {
    await advance();
    await advance();
    await advance();
    await tick.promise;
  } finally {
    await server.close();
  }
  const poll = [["poll", 250], "unref"];
  assert.deepEqual(trace, [
    ["head", "first"], "list", "webhooks", "slack",
    ["page", "first", 200], "unread page", ...poll,
    ["page", "first", 200], ["read", "wait"], "unread notice", ["read", "end"], "unread notice", ...poll,
    ["read", "end"], ["read", "wait"], ["page", "second", 200], ...poll,
    ["page", "idle", 200], ...poll, "cancel",
  ]);

  trace.length = 0;
  const restarted = await start("fresh");
  try {
    await tick.promise;
  } finally {
    await restarted.close();
  }
  assert.deepEqual(trace, [
    ["head", "fresh"], "list", "webhooks", "slack",
    ["page", "fresh", 200], ...poll, "cancel",
  ]);
});
