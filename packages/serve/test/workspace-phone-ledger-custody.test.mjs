import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { computerNameFor, sweep } from "../../computer/dist/index.js";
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

async function setup(t, { onList, onDelete, aroundFetch, endLag = 0 } = {}) {
  const { store, file } = await storeOn(t);
  const second = await storeOn(t, { file, role: "runner" });
  const left = storeLedger(store.computerLedger, "phone-harness");
  const right = storeLedger(second.store.computerLedger, "phone-harness");
  const clock = fakeClock(T0);
  const fake = fakePhoneHarness({ clock, others: [session], onList, endLag });
  const fetch = async (url, init) => {
    if (onDelete && init.method === "DELETE") await onDelete(right);
    const send = () => fake.fetch(url, init);
    return aroundFetch ? aroundFetch(init.method, new URL(url).pathname, send) : send();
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

for (const caseOf of ["expired", "gone", "closing", "adopted", "refused"]) {
  test(`an answered POST with no assigned row handles the ${caseOf} case`, async (t) => {
    const post = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { left, right, clock, fake, reader, writer, provider } = await setup(t, {
      endLag: caseOf === "closing" ? 3 : 0,
      aroundFetch: async (method, path, send) => {
        if (method === "POST" && path === "/sessions") {
          if (caseOf === "gone" || caseOf === "closing") {
            const response = await send();
            post.resolve();
            await resume.promise;
            return response;
          }
          post.resolve();
          await resume.promise;
        }
        if (caseOf === "refused" && method === "DELETE") return new Response("release refused", { status: 409 });
        const response = await send();
        if (caseOf === "adopted" && method === "GET" && path === `/sessions/${active.id}`) {
          await right.put(active);
        }
        return response;
      },
    });
    fake.sessions.clear();
    const makeSpec = { ...spec, lifetimeMs: 100 };
    const making = (await provider(left)).create(makeSpec, { requestId });
    await post.promise;
    try {
      if (caseOf === "gone" || caseOf === "closing") {
        const adopted = await writer.create(makeSpec, { requestId });
        assert.equal(adopted.ok, true, JSON.stringify(adopted));
        assert.equal((await writer.release(adopted.value, "delete")).ok, true);
        // Exercise the old layout where the closing phone's marker was already forgotten.
        if (caseOf === "closing") await right.remove(active.id);
      } else {
        await clock.sleep(101);
        assert.deepEqual(await reader.list({}), { ok: true, value: [] });
        assert.equal(await left.get(pending.id), undefined, "listing retired the expired pending row");
      }
      assert.equal(await left.get(active.id), undefined, "the POST has no assigned row yet");
    } finally {
      resume.resolve();
    }
    const result = await making;
    if (caseOf === "refused") {
      assert.match(result.error?.message ?? "", /release refused/);
      assert.ok((await right.get(active.id))?.released, "a refusal keeps a record of the cleanup");
    } else {
      assert.equal(result.error?.code, "exists", JSON.stringify(result));
      assert.equal(fake.sessions.has(active.id), caseOf === "adopted" || caseOf === "closing");
      assert.deepEqual(await right.get(active.id), caseOf === "adopted" ? active : undefined);
    }
    const vendorWrites = fake.requests().filter(({ method }) => method === "POST" || method === "DELETE").map(({ method }) => method);
    assert.deepEqual(vendorWrites, caseOf === "adopted" || caseOf === "refused" ? ["POST"] : ["POST", "DELETE"]);
  });
}

const foreign = { ...active, labels: { run: "different-run" } };
for (const [kind, title, error, row] of [
  ["once", "retries an assigned ledger read that fails once after recording", undefined, active],
  ["twice", "leaves cleanup to terminal recovery or the vendor timeout after two failed reads", "vendor", active],
  ["released", "sees a release on retry", "exists", released],
  ["foreign", "sees a different row on retry", "vendor", foreign],
  ["absent", "confirms the row is absent on retry", "exists", undefined],
  ["adopted", "loses the cleanup claim to a concurrent adopter", "exists", active],
]) {
  test(`phone create ${title}`, async (t) => {
    const { left, right, clock, fake, reader, provider } = await setup(t, {
      aroundFetch: async (method, path, send) => {
        const response = await send();
        if (kind === "adopted" && method === "GET" && path === `/sessions/${active.id}`) await right.put(active);
        return response;
      },
    });
    fake.sessions.clear();
    let recorded = false;
    let reads = 0;
    const maker = await provider({
      ...left,
      async consume(was, into) {
        const consumed = await left.consume(was, into);
        if (consumed && into?.id === active.id) recorded = true;
        return consumed;
      },
      async get(id) {
        if (!recorded || id !== active.id) return left.get(id);
        if (++reads === 1) {
          if (kind === "released" || kind === "foreign") await right.put(row);
          if (kind === "absent" || kind === "adopted") await right.remove(id);
          throw new Error("fixture ledger read unavailable");
        }
        if (kind === "twice") throw new Error("fixture ledger read unavailable");
        return left.get(id);
      },
    });
    const result = await maker.create(spec, { requestId });
    const writes = () => fake.requests().filter(({ method }) => method === "POST" || method === "DELETE");
    assert.deepEqual(writes().map(({ method }) => method), kind === "absent" ? ["POST", "DELETE"] : ["POST"]);
    if (error === undefined) assert.deepEqual(result, { ok: true, value: { id: active.id, name: active.name } });
    else assert.equal(result.error?.code, error, JSON.stringify(result));
    if (error === "vendor") {
      assert.ok(result.error.message.includes(active.id));
      assert.match(result.error.message, /ledger row was left for cleanup and the vendor timeout bounds its lifetime/);
    }
    assert.deepEqual(await right.get(active.id), row);
    if (kind === "twice") {
      assert.equal(reads, 2, "only one retry after the initial read failure");
      assert.equal(writes()[0].body.timeout_seconds, spec.lifetimeMs / 1000);
      assert.equal(row.deadline, new Date(fake.sessions.get(active.id).expires_at * 1000).toISOString());
      await clock.sleep(spec.lifetimeMs + 1);
      const recover = (terminal) => sweep(reader, { now: new Date(clock.now()), recoverTerminal: async () => terminal });
      assert.deepEqual((await recover(false)).value?.deleted, []);
      assert.deepEqual(await right.get(active.id), row);
      assert.deepEqual(writes().map(({ method }) => method), ["POST"]);
      assert.deepEqual((await recover(true)).value?.deleted, [active.name]);
      assert.deepEqual(writes().map(({ method, path }) => [method, path]), [["POST", "/sessions"], ["DELETE", `/sessions/${active.id}`]]);
      assert.equal(await right.get(active.id), undefined);
    }
  });
}

test("a retry with a shorter timeout finds the phone created with the old timeout", async (t) => {
  const { reader, writer, fake, clock } = await setup(t);
  fake.sessions.clear();
  const first = await reader.create({ ...spec, lifetimeMs: 1_800_000 }, { requestId });
  assert.equal(first.ok, true);
  await clock.sleep(10_000);
  const retry = await writer.create({ ...spec, lifetimeMs: 240_000 }, { requestId });
  assert.deepEqual(retry, first);
  assert.equal(fake.sessions.size, 1);
  assert.deepEqual(fake.requests().filter(one => one.method === "POST").map(one => one.body.timeout_seconds), [1800]);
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
  assert.deepEqual(
    fake.requests().filter((one) => one.method === "POST" || one.method === "DELETE").map((one) => [one.method, one.path, one.headers["idempotency-key"], one.body]),
    [
      ["POST", "/sessions", request, { platform: "android", kind: "emulator", timeout_seconds: 300 }],
      ["DELETE", `/sessions/${ref.id}`, undefined, undefined],
    ],
  );

  const hold1 = "compute:daytona#hold-1";
  const hold2 = "compute:daytona#hold-2";
  const step = `compute:daytona:peer:vcpu@${T0}-${T0 + 100_000}#1`;
  assert.deepEqual(admitted, [[hold1, 0.003], [hold2, 0.003], [step, 0.001]]);
  assert.deepEqual(settled, [[hold1, 0], [step, 0.001], [hold2, 0]]);
  const intervals = await store.computerIntervals.forRun("run-1");
  assert.deepEqual(Object.fromEntries(intervals.map((row) => [row.provider, row.bookedMs])), { [phone]: 0, [peer]: 100_000 });
});
