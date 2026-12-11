import assert from "node:assert/strict";
import { test } from "node:test";
import { browserCostState } from "../dist/browser-cost-state.js";

const tag = "unheld:browser-a";
const receipt = { id: "browser-a", tag: "ar-run-1-1", createdAt: null, at: "2026-11-05T12:00:00.000Z" };
const reserve = (hold) => ({ kind: "reserved", cid: 1, reserve: hold, at: 1000, call: "call-a" });
const hold = (usd = 1, drop = () => {}) => ({ usd, drop });

const rows = [
  ["an open or reopened tag keeps the new reserve when the old refusal arrives late", (state) => {
    const old = hold();
    const next = hold(2);
    assert.equal(state.move(tag, { kind: "reserve", open: reserve(old) }), true);
    assert.equal(state.move(tag, { kind: "reserve-status", hold: old, status: "refused" }), true);
    state.move(tag, { kind: "reserve", replacing: state.open(tag), open: reserve(next) });
    assert.equal(state.move(tag, { kind: "reserve-status", hold: old, status: "refused" }), false);
    assert.equal(state.open(tag).reserve, next);
    assert.equal(state.open(tag).kind, "reserved");
  }],
  ["a charge keeps the remaining active and carried time, and close leaves the active handle to its holder", (state) => {
    const given = [];
    const active = { hold: hold(2, () => given.push("active")), from: 0, to: 2000 };
    const carried = { hold: hold(3, () => given.push("carried")), from: 0, to: 3000 };
    const session = hold(5, () => given.push("reserve"));
    state.move(tag, { kind: "active", stretch: active });
    state.move(tag, { kind: "carry", stretch: carried });
    state.move(tag, { kind: "reserve", open: reserve(session) });
    state.move(tag, { kind: "charge-time", through: 1000 });
    assert.deepEqual([active.from, active.hold.usd, carried.from, carried.hold.usd], [1000, 1, 1000, 2]);
    assert.deepEqual(given, []);
    state.move(tag, { kind: "drop-carried" });
    state.move(tag, { kind: "close", usd: 1 });
    assert.equal(session.usd, 4);
    assert.deepEqual(given, ["carried", "reserve"]);
    assert.equal(state.active(tag).has(active), true);
    assert.equal(state.move(tag, { kind: "inactive", stretch: active }), true);
    assert.equal(state.move(tag, { kind: "inactive", stretch: active }), false);
    assert.equal(state.open(tag), undefined);
  }],
  ["a tracked tag and an unheld receipt with the same spelling never share state", (state) => {
    const vendorHold = hold();
    state.move(tag, { kind: "reserve", open: reserve(vendorHold) });
    state.move(tag, { release: "owed", data: receipt, replay: true });
    assert.deepEqual(state.owed(), [receipt]);
    const token = Symbol();
    assert.equal(state.move(tag, { release: "begin", token }), true);
    assert.equal(state.move(tag, { release: "commit", token }), true);
    assert.equal(state.open(tag).reserve, vendorHold);
    state.move(tag, { kind: "close" });
    assert.equal(state.chargeable(tag), false);
  }],
  ["a second unheld release report cannot take a charge that is already in progress", (state) => {
    const token = Symbol();
    assert.equal(state.move(tag, { release: "begin", token }), true);
    assert.equal(state.move(tag, { release: "begin", token: Symbol() }), false);
    assert.equal(state.move(tag, { release: "commit", token }), true);
    assert.equal(state.chargeable(tag), false);
  }],
  ["a stale charge token cannot finish or roll back another attempt", (state) => {
    const old = Symbol();
    const current = Symbol();
    state.move(tag, { release: "begin", token: old });
    state.move(tag, { release: "rollback", token: old });
    state.move(tag, { release: "begin", token: current });
    assert.equal(state.move(tag, { release: "commit", token: old }), false);
    assert.equal(state.move(tag, { release: "rollback", token: old }), false);
    assert.equal(state.move(tag, { release: "commit", token: current }), true);
  }],
  ["a failed unheld charge commit leaves the old release owed", (state) => {
    state.move(tag, { release: "owed", data: receipt, replay: true });
    const token = Symbol();
    state.move(tag, { release: "begin", token });
    assert.deepEqual(state.owed(), []);
    assert.equal(state.move(tag, { release: "rollback", token }), true);
    assert.deepEqual(state.owed(), [receipt]);
    assert.equal(state.chargeable(tag), true);
  }],
  ["the current claim's releases do not enter its old-claim retry list", (state) => {
    state.move(tag, { release: "owed", data: receipt, replay: false });
    assert.deepEqual(state.owed(), []);
    assert.equal(state.chargeable(tag), true);
    state.move(tag, { release: "seen" });
    assert.equal(state.move(tag, { release: "owed", data: receipt, replay: true }), false);
    assert.deepEqual(state.owed(), []);
    assert.equal(state.chargeable(tag), false);
  }],
];

for (const [name, check] of rows) test(name, () => check(browserCostState((seconds) => seconds)));
