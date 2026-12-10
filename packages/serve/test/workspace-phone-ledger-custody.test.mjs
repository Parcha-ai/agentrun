import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { computerNameFor } from "../../computer/dist/index.js";
import { create } from "../../computer/dist/phone-harness.js";
import { fakeClock, fakePhoneHarness, KEY, PHONED_JAR } from "../../computer/test/fake-phone-harness.mjs";
import { computeMeter } from "../dist/compute-cost.js";
import { storeLedger } from "../dist/workspace/computer-ledger.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const requestId = "phone-recovery";
const request = createHash("sha256").update(requestId).digest("hex");
const labels = { run: "fixture" };
const deadline = new Date(T0 + 300_000).toISOString();
const active = { id: "sess_0001", name: computerNameFor(requestId), labels, image: "android", deadline };
const released = { ...active, released: new Date(T0).toISOString() };
const pending = { ...active, id: `pending-${request}`, request };
const spec = { image: active.image, labels, lifetimeMs: 300_000, network: "open" };
const session = { id: active.id, state: "ready", platform: "android", kind: "emulator", expires_at: Date.parse(deadline) / 1000, request_key: request, gets: 1 };

async function setup(t, { onList, onDelete, endLag = 0 } = {}) {
  const { store, file } = await storeOn(t);
  const second = await storeOn(t, { file, role: "runner" });
  const left = storeLedger(store.computerLedger, "phone-harness");
  const right = storeLedger(second.store.computerLedger, "phone-harness");
  const clock = fakeClock(T0);
  const fake = fakePhoneHarness({ clock, others: [session], onList, endLag });
  const fetch = async (url, init) => {
    if (onDelete && init.method === "DELETE") await onDelete(right);
    return fake.fetch(url, init);
  };
  const provider = (ledger) => create({ apiKey: KEY, fetch, adb: fake.adb, ledger, now: clock.now, sleep: clock.sleep, phoned: PHONED_JAR });
  return { store, clock, left, right, fake, reader: await provider(left), writer: await provider(right), provider };
}

for (const kept of [true, false]) {
  test(`stale pending recovery cannot ${kept ? "overwrite a release" : "recreate a deleted phone"}`, async (t) => {
    const sampled = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { left, right, fake, reader, writer } = await setup(t, {
      onList: async (rows) => {
        sampled.resolve();
        await resume.promise;
        return rows;
      },
    });
    await left.put(pending);
    const listing = reader.list({});
    await sampled.promise;
    try {
      if (kept) {
        // A writer on the old layout can leave the pending row beside an assigned release.
        await right.put(released);
      } else {
        await right.put(active);
        await right.remove(pending.id);
        assert.equal((await writer.release(active, "delete")).ok, true);
        assert.equal(await right.get(active.id), undefined);
      }
    } finally {
      resume.resolve();
    }

    const result = await listing;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await right.get(active.id), kept ? released : undefined, "stale recovery changed the assigned row");
    assert.deepEqual(result.value, [], "a released phone never comes back in the list");
    assert.deepEqual(fake.requests().filter(({ method }) => method === "POST"), []);
  });
}

for (const assigned of [active, released]) {
  test(`a paired row after a crash preserves the ${assigned === active ? "active phone" : "release"}`, async (t) => {
    const { left, right, fake, reader, writer } = await setup(t);
    await left.put(pending);
    await left.put(assigned);
    const replay = await writer.create(spec, { requestId });
    if (assigned === active) assert.deepEqual(replay, { ok: true, value: { id: active.id, name: active.name } });
    else assert.equal(replay.error?.code, "exists");
    const listing = await reader.list({});
    assert.equal(listing.ok, true, JSON.stringify(listing));
    assert.deepEqual(listing.value.map((one) => one.ref.id), assigned === active ? [active.id] : []);
    assert.deepEqual(await right.list(), [assigned]);
    assert.deepEqual(fake.requests().filter(({ method }) => method === "POST" || method === "DELETE"), []);
  });
}

test("release consumes the old pending row before forgetting its assigned phone", async (t) => {
  const otherKey = "a".repeat(64);
  const unrelated = { ...pending, id: `pending-${otherKey}`, name: `computer-${otherKey.slice(0, 12)}`, request: otherKey };
  const { left, right, writer, fake } = await setup(t, {
    onDelete: async (rows) => assert.equal(await rows.get(pending.id), undefined, "the pending key is retired before DELETE"),
  });
  await left.put(pending);
  await left.put(unrelated);
  await left.put(active);
  const result = await writer.release(active, "delete");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(await right.list(), [unrelated]);
  assert.deepEqual(fake.requests().filter(({ method }) => method === "POST" || method === "DELETE").map(({ method, path }) => [method, path]), [
    ["DELETE", `/sessions/${active.id}`],
  ]);
});

test("a delayed ready refresh leaves the concurrent release intact", async (t) => {
  const { left, right, fake, writer, provider } = await setup(t, { endLag: 3 });
  fake.sessions.clear();
  const sampled = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let armed = true;
  const maker = await provider({
    ...left,
    get: async (id) => {
      const entry = await left.get(id);
      if (armed && id === active.id && fake.requests().some((one) => one.method === "GET" && one.path === `/sessions/${id}`)) {
        armed = false;
        sampled.resolve();
        await resume.promise;
      }
      return entry;
    },
  });
  const making = maker.create(spec, { requestId });
  await sampled.promise;
  try {
    assert.equal((await writer.release(active, "delete")).ok, true);
    assert.equal((await right.get(active.id)).released, released.released);
  } finally {
    resume.resolve();
  }
  assert.equal((await making).error?.code, "exists", "a release that won is never returned as running");
  assert.deepEqual(await right.get(active.id), released);
});

test("ordinary phone create and release keep the compute ledger and interval totals", async (t) => {
  const { store, clock, fake, reader } = await setup(t);
  fake.sessions.clear();
  await queued(store);
  const admitted = [];
  const settled = [];
  const figures = { cpus: 1, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null };
  const meter = computeMeter({
    env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_PHONE_HARNESS: "0.00001", AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001" },
    ledger: { paid: {
      admit: async ({ id, holdUsd }) => void admitted.push([id, holdUsd]),
      settle: async (id, usd) => void settled.push([id, usd]),
    } },
    now: clock.now,
    every: () => () => {},
    booked: (provider, id, ms) => store.computerIntervals.booked(provider, id, ms),
  });
  const phone = "phone-harness";
  const peer = "daytona";
  const ahead = await meter.before(peer, figures);
  meter.start(peer, "peer", figures, ahead);
  const held = await meter.before(phone, figures);
  const result = await reader.create(spec, { requestId });
  assert.equal(result.ok, true, JSON.stringify(result));
  const ref = result.value;
  for (const [provider, providerId, kind] of [[phone, ref.id, "phone"], [peer, "peer", "sandbox"]]) {
    await store.computerIntervals.opened({ runId: "run-1", provider, providerId, kind, ...figures, startedAt: T0 });
  }
  meter.start(phone, ref.id, figures, held);
  await clock.sleep(100_000);
  assert.equal((await reader.release(ref, "delete")).ok, true);
  await meter.stopAll();

  const hold1 = "compute:daytona#hold-1";
  const hold2 = "compute:daytona#hold-2";
  const step = `compute:daytona:peer:vcpu@${T0}-${T0 + 100_000}#1`;
  assert.deepEqual(admitted, [[hold1, 0.003], [hold2, 0.003], [step, 0.001]]);
  assert.deepEqual(settled, [[hold1, 0], [step, 0.001], [hold2, 0]]);
  const intervals = await store.computerIntervals.forRun("run-1");
  assert.deepEqual(Object.fromEntries(intervals.map((row) => [row.provider, row.bookedMs])), { [phone]: 0, [peer]: 100_000 });
});
