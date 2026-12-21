// A value the channel cannot encode (a cycle, a promise inside it) fails the one call, answer or post that carried it,
// never the process: nothing reaches process's unhandledRejection or uncaughtException, which end a runner (main.ts
// lastResort) and a run's own process (no handler). The channel goes on: the next call on it answers. A post's caller
// still learns it (a journal's stage must), and a sender with no caller to tell (a timer's, a listener's) skips it.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Duplex } from "node:stream";
import { test } from "node:test";

const { Channel, ABORT_UNCARRIED } = await import("../dist/runner/run-channel.js");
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

function channels(options = {}) {
  const [a, b] = pair();
  const runner = new Channel(a, options);
  const child = new Channel(b, options);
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

test("an error whose name and message cannot be read fails that call in plain words, and a thrown value that is no text crosses as \"(not text)\" (its toString never read), the process untouched", async () => {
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
  assert.ok(answer.unreadable instanceof Error, String(answer.unreadable));
  assert.equal(answer.unreadable.name, "TypeError");
  assert.match(answer.unreadable.message, /^an answer cannot cross to the other process: /);
  assert.ok(answer.wordless instanceof Error, String(answer.wordless));
  assert.deepEqual([answer.wordless.name, answer.wordless.message], ["Error", "(not text)"]);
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

test("a handed signal aborted with a reason the channel cannot encode aborts the other side's signal with a reason in fixed words, the process untouched", async () => {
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
  assert.equal(held.reason?.message, ABORT_UNCARRIED);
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

/** What each call to `method` of target "target" answered: its value, or its error. */
const settled = (channel, method, args = []) => channel.call("target", method, args).then((value) => ({ value }), (error) => ({ error }));

test("a thrown revoked Proxy, or one whose getPrototypeOf trap throws, fails that call in plain words, the process untouched", async () => {
  const { runner, child, close } = channels();
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const trapped = () => new Proxy({}, { getPrototypeOf: () => { throw new Error("no prototype"); } });
  runner.expose("target", async (method) => {
    if (method === "revoked") throw revoked();
    if (method === "trapped") throw trapped();
    if (method === "rejected") return Promise.reject(revoked());
    return "fine";
  });
  const { answer, faults } = await processFaults(async () => ({
    revoked: await settled(child, "revoked"),
    trapped: await settled(child, "trapped"),
    rejected: await settled(child, "rejected"),
    next: await settled(child, "plain"),
  }));
  assert.deepEqual(faults, []);
  for (const { error } of [answer.revoked, answer.trapped, answer.rejected]) {
    assert.ok(error instanceof Error, String(error));
    assert.equal(error.name, "TypeError");
    assert.match(error.message, /^an answer cannot cross to the other process: /);
  }
  assert.deepEqual(answer.next, { value: "fine" });
  assert.equal(child.waiting, 0);
  close();
});

test("an answer whose getter throws an error whose words cannot be read, or a revoked Proxy, fails that call in plain words, the process untouched", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", (method) => {
    const thrown = method === "unreadable" ? unreadable(new Error("hidden")) : Proxy.revocable({}, {});
    if (method !== "unreadable") thrown.revoke();
    return { get field() { throw method === "unreadable" ? thrown : thrown.proxy; } };
  });
  const { answer, faults } = await processFaults(async () => ({
    unreadable: await settled(child, "unreadable"),
    revoked: await settled(child, "revoked"),
  }));
  assert.deepEqual(faults, []);
  for (const { error } of [answer.unreadable, answer.revoked]) assert.ok(error instanceof Error, String(error));
  assert.equal(answer.unreadable.error.message, "an answer cannot cross to the other process: it cannot be read");
  // A revoked Proxy is no text: said as such, never read.
  assert.equal(answer.revoked.error.message, "an answer cannot cross to the other process: (not text)");
  close();
});

test("an error field the channel cannot clone is left out, its other fields and its words crossing", async () => {
  const { runner, child, close } = channels();
  runner.expose("target", () => {
    throw Object.assign(new RangeError("the reason"), { code: "E_REASON", handler: { run() {} } });
  });
  const { answer, faults } = await processFaults(() => settled(child, "m"));
  assert.deepEqual(faults, []);
  assert.equal(answer.error.name, "RangeError");
  assert.equal(answer.error.message, "the reason");
  assert.equal(answer.error.code, "E_REASON");
  assert.equal(answer.error.handler, undefined);
  close();
});

test("a handed signal aborted with a reason that cannot be cloned aborts the other side's signal, the process untouched", async () => {
  const { runner, child, close } = channels();
  let held;
  runner.expose("target", (method, [signal]) => void (method === "hold" && (held = signal)));
  const controller = new AbortController();
  const { faults } = await processFaults(async () => {
    await child.call("target", "hold", [controller.signal]);
    controller.abort({ run() {} });
    await child.call("target", "after", []);
  });
  assert.deepEqual(faults, []);
  assert.equal(held.aborted, true);
  close();
});

const FRAME = 64 * 1024;

// Bounded: before, such an answer was dropped and the call waited for ever.
test("a thrown error past the frame (its message, a field) fails that call in fixed words, and one whose message is a function crosses as \"(not text)\", nothing left waiting", { timeout: 10_000 }, async () => {
  const { runner, child, close } = channels({ maxFrame: FRAME });
  runner.expose("target", (method) => {
    // Its message crosses twice, as its message and in its stack: past the frame at well under it.
    if (method === "long") throw new Error("x".repeat(FRAME * 0.6));
    if (method === "field") throw Object.assign(new Error("short"), { output: "y".repeat(FRAME * 2) });
    if (method === "function") throw Object.defineProperty(new Error("short"), "message", { value: () => "words" });
    return "fine";
  });
  const { answer, faults } = await processFaults(async () => ({
    long: await settled(child, "long"),
    field: await settled(child, "field"),
    function: await settled(child, "function"),
    next: await settled(child, "plain"),
  }));
  assert.deepEqual(faults, []);
  for (const key of ["long", "field"]) {
    assert.equal(answer[key].error?.name, "FrameTooLarge", key);
    assert.match(answer[key].error.message, new RegExp(`^an error of \\d+ bytes is past the channel's ${FRAME}$`));
  }
  assert.deepEqual([answer.function.error?.name, answer.function.error?.message], ["Error", "(not text)"]);
  assert.deepEqual(answer.next, { value: "fine" });
  assert.equal(child.waiting, 0);
  close();
});

test("a post past the frame, or one V8 cannot serialize, throws to its caller, sending nothing; tryPost answers false; the next post crosses", async () => {
  const { runner, child, close } = channels({ maxFrame: FRAME });
  const heard = [];
  runner.expose("sink", (method, args) => void heard.push([method, ...args]));
  const { answer, faults } = await processFaults(async () => {
    assert.throws(() => child.post("sink", "stage", ["s".repeat(FRAME * 2)]), (error) => error.name === "FrameTooLarge" && /^a post of stage is \d+ bytes, past the channel's /.test(error.message));
    // A detached buffer is what V8 cannot serialize; an error whose message is a function crosses, its message no text.
    const detached = new ArrayBuffer(8);
    structuredClone(detached, { transfer: [detached] });
    assert.throws(() => child.post("sink", "stage", [detached]), (error) => error.name === "TypeError" && /^a value of stage cannot cross to the other process: /.test(error.message));
    child.post("sink", "stage", [Object.defineProperty(new Error("e"), "message", { value: () => 1 })]);
    const tried = child.tryPost("sink", "live", ["l".repeat(FRAME * 2)]);
    child.post("sink", "stage", ["small"]);
    await child.call("sink", "after", []);
    return { tried };
  });
  assert.deepEqual(faults, []);
  assert.deepEqual(answer, { tried: false });
  assert.deepEqual(heard.map(([method, arg]) => [method, ...(arg === undefined ? [] : [arg instanceof Error ? `${arg.name}: ${arg.message}` : arg])]), [["stage", "Error: (not text)"], ["stage", "small"], ["after"]]);
  close();
});

test("a handed signal aborted with a reason past the frame aborts the other side's signal with a reason in fixed words", async () => {
  const { runner, child, close } = channels({ maxFrame: FRAME });
  let held;
  runner.expose("target", (method, [signal]) => void (method === "hold" && (held = signal)));
  const controller = new AbortController();
  const { faults } = await processFaults(async () => {
    await child.call("target", "hold", [controller.signal]);
    controller.abort("r".repeat(FRAME * 2));
    await child.call("target", "after", []);
  });
  assert.deepEqual(faults, []);
  assert.equal(held.aborted, true);
  assert.equal(held.reason?.message, ABORT_UNCARRIED);
  close();
});

test("a call, post or answer that fails to cross lets go of the functions, objects and signals it handed: a thousand leave nothing kept", async () => {
  const { runner, child, close } = channels({ maxFrame: FRAME });
  const controller = new AbortController();
  class Tool {
    run() {
      return 1;
    }
  }
  runner.expose("target", (method) => {
    if (method === "cyclic") return { done: () => 1, tool: new Tool(), loop: cyclic() };
    if (method === "past") return { done: () => 1, big: "p".repeat(FRAME * 2) };
    return "fine";
  });
  const { faults } = await processFaults(async () => {
    for (let i = 0; i < 1000; i++) {
      await child.call("target", "m", [() => i, new Tool(), controller.signal, cyclic()]).catch(() => undefined);
      await child.call("target", "m", [() => i, controller.signal, "c".repeat(FRAME * 2)]).catch(() => undefined);
      assert.throws(() => child.post("target", "m", [() => i, controller.signal, { ready: Promise.resolve() }]));
      assert.throws(() => child.post("target", "m", [() => i, controller.signal, "q".repeat(FRAME * 2)]));
    }
    for (let i = 0; i < 100; i++) {
      await settled(child, "cyclic");
      await settled(child, "past");
    }
  });
  assert.deepEqual(faults, []);
  assert.equal(child.handed, 0);
  assert.equal(runner.handed, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(child.waiting, 0);
  // What crosses is still kept: the count is of what failed alone.
  await child.call("target", "m", [() => 1, controller.signal]);
  assert.equal(child.handed, 2);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  close();
});
