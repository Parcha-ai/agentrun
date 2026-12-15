// A value the channel cannot encode (a cycle, a promise inside it) fails the one call, answer or post that carried it,
// never the process: nothing reaches process's unhandledRejection or uncaughtException, which end a runner (main.ts
// lastResort) and a run's own process (no handler). The channel goes on: the next call on it answers. A post's caller
// still learns it (a journal's stage must), and a sender with no caller to tell (a timer's, a listener's) skips it.
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { test } from "node:test";

const { Channel } = await import("../dist/runner/run-channel.js");
const { liveTick } = await import("../dist/runner/run-child-live.js");

/** Two sockets, each delivering what the other writes, a chunk at a time. */
function pair() {
  const ends = [];
  const make = (other) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        setImmediate(() => ends[other].push(chunk));
        done();
      },
      final(done) {
        setImmediate(() => ends[other].push(null));
        done();
      },
    });
  ends.push(make(1), make(0));
  return ends;
}

function channels() {
  const [a, b] = pair();
  const runner = new Channel(a);
  const child = new Channel(b);
  return { runner, child, close: () => (runner.close(), child.close()) };
}

/** What reached the process's own handlers while `run` ran, and a few turns after it, its answer beside. */
async function processFaults(run) {
  const faults = [];
  const rejected = (reason) => faults.push(["unhandledRejection", reason]);
  const thrown = (error) => faults.push(["uncaughtException", error]);
  process.on("unhandledRejection", rejected);
  process.on("uncaughtException", thrown);
  try {
    const answer = await run();
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { answer, faults };
  } finally {
    process.off("unhandledRejection", rejected);
    process.off("uncaughtException", thrown);
  }
}

const cyclic = () => {
  const value = { name: "loop" };
  value.self = value;
  return value;
};

test("an answer the channel cannot encode (a promise inside it, a cycle) fails that call with a TypeError, the process untouched, and the next call answers", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", (method) => {
    if (method === "promised") return { ready: Promise.resolve(1) };
    if (method === "cyclic") return cyclic();
    return "fine";
  });
  const { answer, faults } = await processFaults(async () => {
    const promised = await child.call("target", "promised", []).then(() => "answered", (error) => error);
    const looped = await child.call("target", "cyclic", []).then(() => "answered", (error) => error);
    const next = await child.call("target", "plain", []);
    return { promised, looped, next };
  });
  assert.deepEqual(faults, []);
  for (const error of [answer.promised, answer.looped]) {
    assert.ok(error instanceof Error, String(error));
    assert.equal(error.name, "TypeError");
    assert.match(error.message, /^an answer cannot cross to the other process: /);
  }
  assert.match(answer.promised.message, /a promise cannot cross/);
  assert.match(answer.looped.message, /a value with a cycle cannot cross/);
  assert.equal(answer.next, "fine");
  close();
});

test("an error the channel cannot encode crosses as its name and message, the process untouched", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", () => {
    // Its own keys are walked as data; a getter that throws stops #encode, never #encodeData.
    const error = new RangeError("the reason the call failed");
    Object.defineProperty(error, "fields", { enumerable: true, get: () => { throw new Error("unreadable"); } });
    throw error;
  });
  const { answer, faults } = await processFaults(() => child.call("target", "m", []).then(() => "answered", (error) => error));
  assert.deepEqual(faults, []);
  assert.ok(answer instanceof Error, String(answer));
  assert.equal(answer.name, "RangeError");
  assert.equal(answer.message, "the reason the call failed");
  close();
});

const unreadable = (error) => {
  for (const key of ["name", "message"]) Object.defineProperty(error, key, { get: () => { throw new Error(`no ${key}`); } });
  return error;
};

test("an error whose name and message cannot be read, and a thrown value whose words cannot be read, fail that call in plain words, the process untouched", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", (method) => {
    if (method === "unreadable") throw unreadable(new Error("hidden"));
    throw { toString: () => { throw new Error("no words"); } };
  });
  const { answer, faults } = await processFaults(async () => ({
    unreadable: await child.call("target", "unreadable", []).then(() => "answered", (error) => error),
    wordless: await child.call("target", "wordless", []).then(() => "answered", (error) => error),
    next: await child.call("target", "unreadable", []).then(() => "answered", (error) => error.name),
  }));
  assert.deepEqual(faults, []);
  for (const error of [answer.unreadable, answer.wordless]) {
    assert.ok(error instanceof Error, String(error));
    assert.equal(error.name, "TypeError");
    assert.match(error.message, /^an answer cannot cross to the other process: /);
  }
  assert.match(answer.wordless.message, /no words/);
  assert.equal(answer.next, "TypeError");
  close();
});

test("a call whose args the channel cannot encode rejects that call, leaves nothing pending, and the channel goes on", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", (_method, args) => args.length);
  const { answer, faults } = await processFaults(async () => {
    const refused = await child.call("target", "m", [{ ready: Promise.resolve() }]).then(() => "answered", (error) => error);
    return { refused, next: await child.call("target", "m", [1, 2]) };
  });
  assert.deepEqual(faults, []);
  assert.ok(answer.refused instanceof TypeError, String(answer.refused));
  assert.match(answer.refused.message, /a promise cannot cross/);
  assert.equal(answer.next, 2);
  // Encoded before it was pending: the refused call left no entry waiting for an answer that never comes.
  assert.equal(child.waiting, 0);
  close();
});

test("post throws args it cannot encode to its caller, sending nothing; tryPost answers false; neither reaches the process", async () => {
  const { runner, child, close } = channels();
  const heard = [];
  runner.expose("sink", (method, args) => void heard.push([method, ...args]));
  const { answer, faults } = await processFaults(async () => {
    assert.throws(() => child.post("sink", "stage", [{ ready: Promise.resolve() }]), /a promise cannot cross/);
    const tried = child.tryPost("sink", "live", [cyclic()]);
    const sent = child.tryPost("sink", "live", [{ ok: 1 }]);
    await child.call("sink", "after", []);
    return { tried, sent };
  });
  assert.deepEqual(faults, []);
  assert.deepEqual(answer, { tried: false, sent: true });
  assert.deepEqual(heard, [["live", { ok: 1 }], ["after"]]);
  close();
});

test("a handed signal aborted with a reason the channel cannot encode aborts the other side's signal, the process untouched", async () => {
  const { runner, child, close } = channels();
  let held;
  runner.expose("target", (method, [signal]) => void (method === "hold" && (held = signal)));
  const controller = new AbortController();
  const { faults } = await processFaults(async () => {
    await child.call("target", "hold", [controller.signal]);
    // A plain object's clone keeps its cycle (#encodeData), and #encode refuses it.
    controller.abort(cyclic());
    await child.call("target", "after", []);
  });
  assert.deepEqual(faults, []);
  assert.equal(held.aborted, true);
  assert.equal(held.reason?.name, "AbortError");
  close();
});

test("a handed signal aborted with an error whose name and message cannot be read aborts the other side's signal, the process untouched", async () => {
  const { runner, child, close } = channels();
  let held;
  runner.expose("target", (method, [signal]) => void (method === "hold" && (held = signal)));
  const controller = new AbortController();
  const { faults } = await processFaults(async () => {
    await child.call("target", "hold", [controller.signal]);
    controller.abort(unreadable(new Error("hidden")));
    await child.call("target", "after", []);
  });
  assert.deepEqual(faults, []);
  assert.equal(held.aborted, true);
  close();
});

test("the run's process's live poll skips a state the channel cannot encode, and posts the next one, even one that says the same", async () => {
  const { runner, child, close } = channels();
  const lives = [];
  runner.expose("runner", (method, args) => void (method === "live" && lives.push(args)));
  let state = { held: { ready: Promise.resolve() } };
  const tick = liveTick(child, () => state, () => false);
  const { faults } = await processFaults(async () => {
    assert.doesNotThrow(tick);
    // The same JSON as the state that did not cross ({ ready: {} }): posted, as nothing of it reached the runner.
    state = { held: { ready: {} } };
    tick();
    tick();
    state = { held: "browser" };
    tick();
    await child.call("runner", "after", []);
  });
  assert.deepEqual(faults, []);
  assert.deepEqual(lives, [[{ held: { ready: {} } }, false], [{ held: "browser" }, false]]);
  close();
});
