// An error that crosses the run channel says words, never code. An Error's message that is no text (a function, whose
// String() is its source; a symbol; an object, whose toString is its own code) crosses as "(not text)", and a thrown value
// that is not an Error as its words the same way: nothing of what the user wrote crosses to the other process in an
// error, nor reaches a sender in the words of a refusal. A string message crosses as it is. On every path an error
// takes (an answer holding one, a call's argument, a post's, a thrown one), each failure is that message's alone: the
// next call on the channel answers. A function in an answer is a handle, never its source; an answer V8 cannot clone
// (a detached buffer) is said in fixed words.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { inspect } from "node:util";

const { Channel } = await import("../dist/runner/run-channel.js");
const { registerRunErrors } = await import("../dist/runner/run-errors.js");
const { StoreConstraint } = await import("../dist/store/store.js");
const { WorkspaceError } = await import("../dist/workspace/workspace.js");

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

/** A runner and a child channel; the runner's `svc` answers each method from `answers`, and `ping` with "pong". */
function channels(answers) {
  const [a, b] = pair();
  const runner = new Channel(a);
  const child = new Channel(b);
  const heard = [];
  runner.expose("svc", (method, args) => {
    if (method === "ping") return "pong";
    if (method === "hear") return void heard.push(args[0]);
    return answers[method]();
  });
  return { runner, child, heard, close: () => (runner.close(), child.close()) };
}

const TOKEN = "TOKEN_abc";
/** A function whose source holds the token, as a secret in a callback's body would. */
const secret = function secret() { return "TOKEN_abc"; };
/** An Error whose message is `message`, as a library may leave one (its own property, set after the Error is made: V8
 *  writes its stack's first line from it when the stack is first read). */
const errorSaying = (message) => Object.defineProperty(new Error("e"), "message", { value: message, enumerable: false });
/** The messages that are no text, each with what it must not say, and the plain string that is said as it is. */
const KINDS = {
  function: () => errorSaying(secret),
  symbol: () => errorSaying(Symbol(TOKEN)),
  object: () => errorSaying({ toString: () => TOKEN, [Symbol.toPrimitive]: () => TOKEN }),
};
const throwingGetter = () => Object.defineProperty(new Error("e"), "message", { get() { throw secret; } });

/** Everything a side was handed, as text: names, messages, stacks and every field. */
const seen = (value) => inspect(value, { depth: 6, showHidden: true });
function saysNoCode(value, row) {
  const text = seen(value);
  for (const word of [TOKEN, "=>", "return "]) assert.equal(text.includes(word), false, `${row}: "${word}" crossed in ${text}`);
}
const rejection = (promise) => promise.then((v) => assert.fail(`answered ${seen(v)}`), (error) => error);

for (const [kind, make] of Object.entries(KINDS)) {
  test(`an error whose message is a ${kind} crosses as "(not text)" in an answer, a call's argument, a post's and a throw, and the channel goes on`, async () => {
    const { child, heard, close } = channels({ answer: () => ({ failed: make() }), thrown: () => { throw make(); } });
    try {
      const answered = await child.call("svc", "answer", []);
      assert.equal(answered.failed.message, "(not text)");
      saysNoCode(answered, `${kind} in an answer`);
      await child.call("svc", "hear", [make()]);
      child.post("svc", "hear", [make()]);
      assert.equal(await child.call("svc", "ping", []), "pong");
      assert.deepEqual(heard.map((error) => [error.name, error.message]), [["Error", "(not text)"], ["Error", "(not text)"]]);
      saysNoCode(heard, `${kind} as an argument`);
      const thrown = await rejection(child.call("svc", "thrown", []));
      assert.equal(thrown.message, "(not text)");
      saysNoCode(thrown, `${kind} thrown`);
      assert.equal(await child.call("svc", "ping", []), "pong");
    } finally {
      close();
    }
  });
}

test("a thrown value that is no Error crosses in its words: a function, a symbol and an object as \"(not text)\", a string and a number as they are", async () => {
  const throws = { function: secret, symbol: Symbol(TOKEN), object: { toString: () => TOKEN }, string: "plain words", number: 42 };
  const { child, close } = channels(Object.fromEntries(Object.entries(throws).map(([kind, value]) => [kind, () => { throw value; }])));
  try {
    const said = {};
    for (const kind of Object.keys(throws)) said[kind] = (await rejection(child.call("svc", kind, []))).message;
    assert.deepEqual(said, { function: "(not text)", symbol: "(not text)", object: "(not text)", string: "plain words", number: "42" });
    saysNoCode(said, "thrown values");
    assert.equal(await child.call("svc", "ping", []), "pong");
  } finally {
    close();
  }
});

test("an error whose message getter throws fails that answer, call or post alone, in words with no code; the channel goes on", async () => {
  const { child, heard, close } = channels({ answer: () => ({ failed: throwingGetter() }), thrown: () => { throw throwingGetter(); } });
  try {
    const answered = await rejection(child.call("svc", "answer", []));
    assert.match(answered.message, /^an answer cannot cross to the other process: /);
    saysNoCode(answered, "a getter in an answer");
    // A call's and a post's sender learn it, in what their own getter threw: nothing of it crosses (heard stays empty).
    await rejection(child.call("svc", "hear", [throwingGetter()]));
    assert.throws(() => child.post("svc", "hear", [throwingGetter()]));
    const thrown = await rejection(child.call("svc", "thrown", []));
    saysNoCode(thrown, "a getter thrown");
    assert.equal(await child.call("svc", "ping", []), "pong");
    assert.deepEqual(heard, []);
  } finally {
    close();
  }
});

/** Errors whose name, message or stack is an own enumerable property (Object.assign), with the name and message that cross. */
const ASSIGNED = {
  "a function message": [() => Object.assign(new Error("e"), { message: secret }), ["Error", "(not text)"]],
  "an object message": [() => Object.assign(new Error("e"), { message: { said: TOKEN } }), ["Error", "(not text)"]],
  "a function name": [() => Object.assign(new Error("e"), { name: secret }), ["Error", "e"]],
  "a function stack": [() => Object.assign(new Error("e"), { stack: secret }), ["Error", "e"]],
};

for (const [row, [make, said]] of Object.entries(ASSIGNED)) {
  test(`an error with ${row} as its own field crosses its text alone, never the field over it`, async () => {
    const { child, heard, close } = channels({ answer: () => ({ failed: make() }), thrown: () => { throw make(); } });
    try {
      const answered = (await child.call("svc", "answer", [])).failed;
      await child.call("svc", "hear", [make()]);
      const thrown = await rejection(child.call("svc", "thrown", []));
      for (const error of [answered, heard[0], thrown]) assert.deepEqual([error.name, error.message], said);
      saysNoCode([answered, heard, thrown], row);
      assert.equal(await child.call("svc", "ping", []), "pong");
    } finally {
      close();
    }
  });
}

/** Errors whose stack's first line V8 writes from other words than the ones that cross, with those words. */
const UNDERWRITTEN = {
  // A getter that says text here, then a function when V8 reads it again to write the stack.
  "a message getter that changes its words": [() => { let reads = 0; return Object.defineProperty(new Error("e"), "message", { get: () => (reads++ === 0 ? "first words" : secret) }); }, "first words"],
  // The same with no words first: the stack's first line is then the name alone, which V8's line begins with.
  "a message getter that says nothing, then a function": [() => { let reads = 0; return Object.defineProperty(new Error("e"), "message", { get: () => (reads++ === 0 ? "" : secret) }); }, ""],
  // A stack read while its message was a function, then the message changed to text.
  "a stack read before its message changed": [() => { const error = new Error("e"); error.message = secret; void error.stack; error.message = "later words"; return error; }, "later words"],
};

for (const [row, [make, words]] of Object.entries(UNDERWRITTEN)) {
  test(`an error with ${row} crosses its words without that stack`, async () => {
    const { child, heard, close } = channels({ answer: () => ({ failed: make() }), thrown: () => { throw make(); } });
    try {
      const answered = (await child.call("svc", "answer", [])).failed;
      await child.call("svc", "hear", [make()]);
      const thrown = await rejection(child.call("svc", "thrown", []));
      for (const error of [answered, heard[0], thrown]) assert.equal(error.message, words);
      saysNoCode([answered, heard, thrown], row);
    } finally {
      close();
    }
  });
}

test("a Node error crosses with its stack, whose first line names its code", async () => {
  const made = () => { try { Buffer.alloc(-1); } catch (error) { return error; } };
  const { child, close } = channels({ thrown: () => { throw made(); } });
  try {
    const thrown = await rejection(child.call("svc", "thrown", []));
    assert.deepEqual([thrown.name, thrown.code], ["RangeError", "ERR_OUT_OF_RANGE"]);
    assert.match(thrown.stack, /^RangeError \[ERR_OUT_OF_RANGE\]: The value of "size" is out of range\./);
  } finally {
    close();
  }
});

test("an error's field that is an Error whose message is no text crosses as \"(not text)\", the error around it whole", async () => {
  const { child, close } = channels({ thrown: () => { throw Object.assign(new Error("outer words"), { inner: errorSaying(secret) }); } });
  try {
    const thrown = await rejection(child.call("svc", "thrown", []));
    assert.equal(thrown.message, "outer words");
    assert.deepEqual([thrown.inner?.name, thrown.inner?.message], ["Error", "(not text)"]);
    saysNoCode(thrown, "an Error field");
    assert.equal(await child.call("svc", "ping", []), "pong");
  } finally {
    close();
  }
});

test("an error whose message is a string crosses as it is, its name and stack with it", async () => {
  const made = () => Object.assign(new RangeError("the input is too long"), { code: "E_LONG" });
  const { child, heard, close } = channels({ answer: () => ({ failed: made() }), thrown: () => { throw made(); } });
  try {
    const answered = (await child.call("svc", "answer", [])).failed;
    await child.call("svc", "hear", [made()]);
    const thrown = await rejection(child.call("svc", "thrown", []));
    for (const error of [answered, heard[0], thrown]) {
      assert.deepEqual([error.name, error.message, error.code], ["RangeError", "the input is too long", "E_LONG"]);
      assert.match(error.stack, /^RangeError: the input is too long\n/);
    }
  } finally {
    close();
  }
});

test("a function in an answer, a call's argument or a post's crosses as a handle, never its source", async () => {
  const { child, heard, close } = channels({ answer: () => ({ cb: secret }) });
  try {
    const answered = await child.call("svc", "answer", []);
    assert.equal(typeof answered.cb, "function");
    assert.equal(String(answered.cb).includes(TOKEN), false, "the handle is not the function's source");
    await child.call("svc", "hear", [{ cb: secret }]);
    child.post("svc", "hear", [{ cb: secret }]);
    assert.equal(await child.call("svc", "ping", []), "pong");
    assert.equal(heard.length, 2);
    for (const one of heard) assert.equal(typeof one.cb, "function");
    // A handle's own words are the channel's stand-in, never the function's source.
    for (const one of heard) assert.equal(String(one.cb).includes(TOKEN), false);
  } finally {
    close();
  }
});

test("an answer V8 cannot clone (a detached buffer) fails that call in fixed words, naming nothing in it; the channel goes on", async () => {
  const detached = () => {
    const buffer = new ArrayBuffer(8);
    structuredClone(buffer, { transfer: [buffer] });
    return buffer;
  };
  const { child, close } = channels({ answer: () => ({ bytes: detached() }) });
  try {
    const failed = await rejection(child.call("svc", "answer", []));
    assert.equal(failed.message, "an answer cannot cross to the other process: a value in it cannot be cloned");
    assert.equal(await child.call("svc", "ping", []), "pong");
  } finally {
    close();
  }
});

// An error that carries a command's output (WorkspaceError.ran) is made again with that field as an accessor, so that no
// print on the receiving side shows it. The output here is made up, and reaches the other process by its environment:
// a crash report quotes the source line that threw.
const MADE_UP = "made-up-secret-5d81be";
const RAN = { stdout: Buffer.from(MADE_UP), stderr: MADE_UP, code: 3, signal: null, timedOut: false, truncated: false };
/** `ran` as read, its stdout as text. */
const read = (ran) => ({ ...ran, stdout: Buffer.from(ran.stdout).toString() });
const unsaved = () => new WorkspaceError("UNAVAILABLE", "the folder was not saved", { path: "x", ran: RAN });

test("a process ended by an uncaught WorkspaceError that crossed the channel writes its words and code to stderr, and none of the output it carries", () => {
  const from = (path) => JSON.stringify(new URL(`../dist/${path}`, import.meta.url).href);
  const script = `
    import { duplexPair } from "node:stream";
    import { Channel } from ${from("runner/run-channel.js")};
    import { registerRunErrors } from ${from("runner/run-errors.js")};
    import { WorkspaceError } from ${from("workspace/workspace.js")};
    registerRunErrors();
    const out = process.env.MADE_UP;
    const [one, other] = duplexPair();
    const runner = new Channel(one);
    const child = new Channel(other);
    runner.expose("files", () => {
      throw new WorkspaceError("UNAVAILABLE", "the folder was not saved", { path: "x", ran: { stdout: Buffer.from(out), stderr: out, code: 3, signal: null, timedOut: false, truncated: false } });
    });
    child.call("files", "exec", []).catch((error) => setImmediate(() => {
      if (!(error instanceof WorkspaceError) || error.ran.stderr !== out) process.exit(7);
      throw error;
    }));
  `;
  const ended = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { env: { ...process.env, MADE_UP }, encoding: "utf8", timeout: 60_000 });
  assert.equal(ended.status, 1, ended.stderr);
  assert.match(ended.stderr, /WorkspaceError: the folder was not saved[^]*code: 'UNAVAILABLE'[^]*ran: \[Getter\]/);
  // In no form: as text, as a Buffer's or a byte array's bytes, or as base64.
  const bytes = [...Buffer.from(MADE_UP)];
  const printed = (ended.stdout + ended.stderr).replace(/\s/g, "");
  for (const form of [MADE_UP, bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(""), bytes.join(","), Buffer.from(MADE_UP).toString("base64")]) {
    assert.ok(!printed.includes(form), `the output is on stderr:\n${ended.stderr}`);
  }
});

test("the same error, caught on the receiving side, has its ran whole, there and after it crosses back", async () => {
  registerRunErrors();
  const { child, heard, close } = channels({ exec: () => { throw unsaved(); } });
  try {
    const crossed = await rejection(child.call("svc", "exec", []));
    assert.ok(crossed instanceof WorkspaceError, seen(crossed));
    assert.deepEqual(read(crossed.ran), read(RAN));
    await child.call("svc", "hear", [crossed]);
    assert.ok(heard[0] instanceof WorkspaceError, seen(heard[0]));
    assert.deepEqual(read(heard[0].ran), read(RAN));
  } finally {
    close();
  }
});

test("another registered error's own fields cross as before: plain fields, read, printed and written", async () => {
  registerRunErrors();
  const details = { rule: "unique", unique: { table: "runs", columns: ["run_id"] }, index: "runs_pkey" };
  const { child, close } = channels({ commit: () => { throw new StoreConstraint("the row is there", details); } });
  try {
    const crossed = await rejection(child.call("svc", "commit", []));
    assert.ok(crossed instanceof StoreConstraint, seen(crossed));
    for (const [key, value] of Object.entries(details)) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(crossed, key), { value, writable: true, enumerable: true, configurable: true }, key);
    }
    assert.match(inspect(crossed, { customInspect: false }), /runs_pkey/);
  } finally {
    close();
  }
});
