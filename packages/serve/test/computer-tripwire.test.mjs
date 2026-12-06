// Network none's tripwire as the claim holds a computer (computer-calls.ts tripwireWatch, tripwireHeld): a provider that proved network
// none from inside before create answered tries the outside addresses beside the run's first calls
// (CreatedComputer.tripwire). Every call goes out at once and its answer is held until the tripwire settles; once it
// failed, every call answers refused in its words and the run is stopped in them, once, whether or not a call was made.
import assert from "node:assert/strict";
import test from "node:test";

const { tripwireHeld, tripwireWatch } = await import("../dist/computer-calls.js");

/** `client` held by `tripwire`, watched from its create's answer on (tripwireWatch), as the claim holds a computer. */
const holding = (client, tripwire, stop) => {
  const watch = tripwireWatch(tripwire, stop);
  return { client: tripwireHeld(client, watch), settled: watch.settled };
};

/** A deferred: a promise and the hand that settles it. */
const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => (resolve = yes));
  return { promise, resolve };
};
/** A computer's client that answers each call with its method, and records what reached it. */
const echoing = () => {
  const sent = [];
  return { sent, client: { call: async (method, params) => (sent.push([method, params]), { ok: true, value: { method } }), close() {} } };
};
const pending = async (promise) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  return !done;
};
const WORDS = "fakehost: the computer c1 was deleted: network: declared none, read back an answer from 1.1.1.1:443";

test("a call goes out at once and its answer is held until the tripwire passes, then answered as the computer gave it", async () => {
  const wire = deferred();
  const stops = [];
  const { sent, client } = echoing();
  const held = holding(client,wire.promise, async (words) => void stops.push(words));
  const answer = held.client.call("files.read", { path: "/work/a" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [["files.read", { path: "/work/a" }]], "the call reached the computer before the tripwire settled");
  assert.equal(await pending(answer), true, "its answer waits for the tripwire");
  wire.resolve({ ok: true, value: undefined });
  assert.deepEqual(await answer, { ok: true, value: { method: "files.read" } });
  assert.equal(await held.settled, undefined);
  assert.deepEqual(await held.client.call("exec.run", { argv: ["true"] }), { ok: true, value: { method: "exec.run" } }, "after it passed, calls answer at once");
  assert.deepEqual(stops, []);
});

test("a tripwire that fails: every call, the one held and each after, answers refused in its words, and the run is stopped in them once", async () => {
  const wire = deferred();
  const stops = [];
  const { client } = echoing();
  const held = holding(client,wire.promise, async (words) => void stops.push(words));
  const answer = held.client.call("files.read", { path: "/work/a" });
  wire.resolve({ ok: false, error: { code: "refused", message: WORDS } });
  assert.deepEqual(await answer, { ok: false, error: { code: "refused", message: WORDS } });
  assert.deepEqual(await held.client.call("exec.run", { argv: ["true"] }), { ok: false, error: { code: "refused", message: WORDS } });
  assert.deepEqual(await held.settled, { code: "refused", message: WORDS });
  assert.deepEqual(stops, [WORDS], "stopped once");
});

// The provider's delete after a failed tripwire may fail, leaving the sandbox up and its client answering (a live
// sandbox), or hold, leaving a client whose calls answer gone. Either way a call made after the failure is refused in
// its words before it is sent: it never reaches the computer, so nothing runs on a sandbox network none was not proved on.
for (const [deleted, answering] of [
  ["failed (the sandbox is still up and answers)", (method) => ({ ok: true, value: { method } })],
  ["held (the connection answers gone)", () => ({ ok: false, error: { code: "gone", message: "the connection to c1 ended" } })],
]) {
  test(`after a failed tripwire whose delete ${deleted}, each later call is refused in its words and never sent`, async () => {
    const wire = deferred();
    const stops = [];
    const sent = [];
    const client = { call: async (method, params) => (sent.push([method, params]), answering(method)), close() {} };
    const held = holding(client,wire.promise, async (words) => void stops.push(words));
    const first = held.client.call("files.read", { path: "/work/a" });
    wire.resolve({ ok: false, error: { code: "refused", message: WORDS } });
    assert.deepEqual(await first, { ok: false, error: { code: "refused", message: WORDS } });
    assert.deepEqual(await held.settled, { code: "refused", message: WORDS });
    assert.equal(sent.length, 1, "only the call made before the tripwire settled went out");
    for (const [method, params] of [["exec.run", { argv: ["curl", "https://example.com"] }], ["files.write", { path: "/work/b", data: "eA==" }]]) {
      assert.deepEqual(await held.client.call(method, params), { ok: false, error: { code: "refused", message: WORDS } }, `${method} is refused`);
    }
    assert.equal(sent.length, 1, "no call after the failure reached the computer");
    assert.deepEqual(stops, [WORDS], "stopped once");
  });
}

test("a call made after a failed tripwire settled but before the run's stop answered is refused unsent too", async () => {
  const stopping = deferred();
  const sent = [];
  const client = { call: async (method) => (sent.push(method), { ok: true, value: { method } }), close() {} };
  const failure = Promise.resolve({ ok: false, error: { code: "refused", message: WORDS } });
  const held = holding(client,failure, () => stopping.promise);
  await failure;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await pending(held.settled), true, "the stop has not answered yet");
  assert.deepEqual(await held.client.call("exec.run", { argv: ["true"] }), { ok: false, error: { code: "refused", message: WORDS } });
  assert.deepEqual(sent, [], "never sent");
  stopping.resolve();
  assert.deepEqual(await held.settled, { code: "refused", message: WORDS });
});

test("a call cancelled while its answer is held answers aborted at once, without waiting for the tripwire, which still holds its release", async () => {
  const wire = deferred();
  const stops = [];
  const { sent, client } = echoing();
  const held = holding(client,wire.promise, async (words) => void stops.push(words));
  const cancel = new AbortController();
  const answer = held.client.call("files.read", { path: "/work/a" }, { signal: cancel.signal });
  assert.equal(await pending(answer), true);
  cancel.abort();
  const read = await answer;
  assert.equal(read.ok, false);
  assert.equal(read.error.code, "aborted");
  assert.match(read.error.message, /cancelled while network none's tripwire was still out/);
  const late = new AbortController();
  late.abort();
  assert.equal((await held.client.call("exec.run", { argv: ["true"] }, { signal: late.signal })).error.code, "aborted", "a call already cancelled answers aborted too");
  assert.equal(sent.length, 2, "both went out");
  assert.equal(await pending(held.settled), true, "the tripwire is still out");
  wire.resolve({ ok: false, error: { code: "refused", message: WORDS } });
  assert.deepEqual(await held.settled, { code: "refused", message: WORDS });
  assert.deepEqual(stops, [WORDS]);
});

test("the run is stopped on a failed tripwire with no call made; a tripwire that throws is a failure in words, never a pass; a stop that throws holds nothing", async () => {
  const stops = [];
  const quiet = holding(echoing().client,Promise.resolve({ ok: false, error: { code: "refused", message: WORDS } }), async (words) => void stops.push(words));
  assert.deepEqual(await quiet.settled, { code: "refused", message: WORDS });
  assert.deepEqual(stops, [WORDS], "no call needed");
  const thrown = holding(echoing().client,Promise.reject(new Error("the provider's tripwire threw")), async () => {
    throw new Error("the run's ledger is gone");
  });
  const answer = await thrown.client.call("files.read", { path: "/work/a" });
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, "refused");
  assert.match(answer.error.message, /network none's tripwire did not settle in a result: .*the provider's tripwire threw/);
});
