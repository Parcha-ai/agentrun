// A code node runs in a fresh QuickJS engine compiled to WebAssembly (runner/code-wasm.ts), in a worker thread of the
// runner's process. On a hosted server the run's process holds the runner's own user, so the engine is the only
// boundary, and this suite is its proof: nothing of the host is reachable from a code node's code, not through a global,
// a module, a prototype, the function constructor, or the one bridge it has (a string in, a string out). Its heap, its
// stack, its time and the bytes in and out are capped, and a node over any of them fails clean, with the next node run
// as before. Each node's run is on the node log with what it cost.
import assert from "node:assert/strict";
import { test } from "node:test";

const { codeRunner, codeSeed, CODE_NODE_ENGINE, CODE_NODE_MAX_BYTES } = await import("../dist/runner/code-wasm.js");
const { runJob } = await import("../dist/runner/code-wasm-worker.js");
const { transformScript } = await import("@parcha/agentrun-dsl");

const CTX = { sop: "SOP text", label: "n", executionPath: "root" };
const node = (code) => ({ node: "code", label: "n", code });
/** runCode with its node log and its failures kept. */
function runner(options = {}) {
  const lines = [];
  const failed = [];
  const run = codeRunner({ seed: "run-1", log: (line) => lines.push(line), failed: (error) => failed.push(error), ...options });
  return { lines, failed, run: (code, state = {}, ctx = CTX) => run(node(code), state, ctx) };
}
/** The real global object, reached as code can reach it whatever names the transform shadows. */
const GLOBAL = "(() => {}).constructor('return this')()";
/** One job for the engine's thread, run directly (runJob): the caps of a node, smaller. */
const JOB = { id: 1, input: "{}", seed: 1, timeoutMs: 5_000, memoryBytes: 64 * 1024 * 1024, stackBytes: 512 * 1024, maxBytes: 8 * 1024 * 1024 };

// The globals a code node's engine holds: the language's own, and nothing of a host. A new one here is a decision.
const LANGUAGE = [
  "AggregateError", "Array", "ArrayBuffer", "AsyncDisposableStack", "BigInt", "BigInt64Array", "BigUint64Array", "Boolean", "DOMException", "DataView", "Date",
  "DisposableStack", "Error", "EvalError", "FinalizationRegistry", "Float16Array", "Float32Array", "Float64Array", "Function", "Infinity", "Int16Array",
  "Int32Array", "Int8Array", "InternalError", "Iterator", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "Proxy", "RangeError",
  "ReferenceError", "Reflect", "RegExp", "Set", "SharedArrayBuffer", "String", "SuppressedError", "Symbol", "SyntaxError", "TypeError", "URIError",
  "Uint16Array", "Uint32Array", "Uint8Array", "Uint8ClampedArray", "WeakMap", "WeakRef", "WeakSet", "atob", "btoa", "decodeURI", "decodeURIComponent",
  "encodeURI", "encodeURIComponent", "escape", "eval", "globalThis", "isFinite", "isNaN", "parseFloat", "parseInt", "performance", "queueMicrotask",
  "undefined", "unescape",
];

test("escape: the engine's global object holds the language's globals and nothing of a host", async () => {
  const { run } = runner();
  const names = await run(`() => Object.getOwnPropertyNames(${GLOBAL}).sort()`);
  assert.deepEqual(names, [...LANGUAGE].sort());
});

test("escape: require, process, fetch, the timers, the environment, files and the console are absent, by name and through the global", async () => {
  const { run } = runner();
  const names = ["require", "module", "exports", "process", "Buffer", "global", "fetch", "XMLHttpRequest", "WebSocket", "setTimeout", "setInterval", "setImmediate",
    "clearTimeout", "std", "os", "Deno", "Bun", "WebAssembly", "navigator", "location", "importScripts", "scriptArgs", "console", "print", "__dirname", "__filename", "env"];
  const seen = await run(`() => { const G = ${GLOBAL}; const out = {}; for (const name of ${JSON.stringify(names)}) out[name] = typeof G[name]; return out; }`);
  for (const name of names) assert.equal(seen[name], "undefined", `${name} reached through the global object`);
  // By its bare name too, where the transform does not shadow it.
  assert.equal(await run("() => [typeof std, typeof os, typeof console, typeof print, typeof WebAssembly, typeof scriptArgs].join()"), "undefined,undefined,undefined,undefined,undefined,undefined");
});

test("escape: the function constructor and eval build code in the engine, never in the host", async () => {
  const { run } = runner();
  // Every road to a new function: each is the engine's own, and sees the engine's globals.
  const roads = [
    "(() => {}).constructor('return typeof process + typeof require + typeof fetch')()",
    "(function* () {}).constructor('return typeof process')().next().value",
    "Object.getPrototypeOf(async function () {}).constructor('return typeof process') && 'async-ctor'",
    `(0, ${GLOBAL}.eval)('typeof process + typeof require')`,
    `${GLOBAL}.eval('this === globalThis && typeof globalThis.process')`,
    "Reflect.construct((() => {}).constructor, ['return typeof require'])()",
  ];
  const seen = await run(`() => [${roads.join(", ")}]`);
  assert.deepEqual(seen, ["undefinedundefinedundefined", "undefined", "async-ctor", "undefinedundefined", "undefined", "undefined"]);
});

test("escape: import() and a static import load nothing, and no module is ever fetched", async () => {
  const { run } = runner();
  // A static import is no statement of a function body: the transform does not compile.
  await assert.rejects(run("() => { import fs from 'node:fs'; return 1; }"), (error) => error.name === "WorkflowCodeError" && /failed to compile/.test(error.message));
  // A dynamic import is a promise the engine never settles: no module loader is set, and no job runs after the node.
  for (const specifier of ["node:fs", "fs", "node:child_process", "data:text/javascript,export default 1", "https://example.invalid/x.js", "/etc/passwd"]) {
    const seen = await run(`() => { const G = ${GLOBAL}; const p = import(${JSON.stringify(specifier)}); p.then((m) => { G.leak = m; }, (e) => { G.leak = String(e); }); return [typeof p.then, typeof G.leak]; }`);
    assert.deepEqual(seen, ["function", "undefined"], specifier);
  }
  // Returned, the promise is refused as any thenable is: the contract is synchronous.
  await assert.rejects(run("() => import('node:fs')"), (error) => /synchronous/.test(error.message));
});

test("escape: the node's state and context are the engine's own objects, made from a string: their prototypes reach no host", async () => {
  const { run } = runner();
  const seen = await run(`(s, ctx) => [
    s.constructor.constructor('return typeof process + typeof require')(),
    ctx.constructor.constructor('return typeof fetch')(),
    s.list.constructor.constructor('return typeof Buffer')(),
    Object.getPrototypeOf(s) === Object.prototype,
    Object.getPrototypeOf(Object.prototype),
    s.__proto__.__proto__,
    typeof s.toString.call.call,
  ]`, { list: [1], nested: { a: 1 } });
  assert.deepEqual(seen, ["undefinedundefined", "undefined", "undefined", true, null, null, "function"]);
});

test("escape: prototype pollution stays in the node's engine: not the host's, not the next node's", async () => {
  const { run } = runner();
  assert.equal(await run("() => { Object.prototype.polluted = 'yes'; Array.prototype.polluted = 'yes'; JSON.parse = () => ({ hijacked: true }); return 1; }"), 1);
  assert.equal({}.polluted, undefined, "the host's Object.prototype");
  assert.equal([].polluted, undefined, "the host's Array.prototype");
  assert.deepEqual(await run("() => [typeof ({}).polluted, typeof [].polluted, JSON.parse('{\"a\":1}').a]"), ["undefined", "undefined", 1], "a fresh engine for the next node");
  // A `__proto__` key in the value is data on the host, never its prototype.
  const value = await run("() => JSON.parse('{\"__proto__\": {\"polluted\": 1}, \"constructor\": {\"prototype\": {\"polluted\": 1}}}')");
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Object.hasOwn(value, "__proto__"));
  assert.equal({}.polluted, undefined);
});

test("escape: the value crosses as JSON text only: toJSON, getters and proxies run in the engine, and the host gets plain data", async () => {
  const { run } = runner();
  const seen = await run(`() => ({
    a: { toJSON() { return { ran: 'in-engine', process: typeof process } } },
    get b() { return typeof require; },
    c: new Proxy({}, { ownKeys: () => ['k'], getOwnPropertyDescriptor: () => ({ value: 'v', enumerable: true, configurable: true }), get: () => 'from-proxy' }),
  })`);
  assert.deepEqual(seen, { a: { ran: "in-engine", process: "undefined" }, b: "undefined", c: { k: "from-proxy" } });
  for (const part of [seen, seen.a, seen.c]) assert.equal(Object.getPrototypeOf(part), Object.prototype);
});

test("escape: the code cannot reach the script's own bridge: a script that answers anything but a string is never read", async () => {
  for (const script of ["(function () { return {}; })", "(function () { return 42; })", "(function () { return function () {}; })", "(function () { return new Proxy({}, {}); })", "(function () { return Symbol('s'); })"]) {
    const answer = await runJob({ ...JOB, script });
    assert.equal(answer.ok, false, script);
    assert.equal(answer.stop, "engine", script);
    assert.match(answer.words, /answered no outcome/, script);
  }
  // The script the runner hands the engine is a function of one string, built from the code as data.
  const answer = await runJob({ ...JOB, script: transformScript("(s) => s.n + 1"), input: JSON.stringify({ state: { n: 1 }, ctx: {} }) });
  assert.deepEqual(answer.ok && JSON.parse(answer.out), { ok: true, value: 2 });
});

test("escape: code that replaces the language's globals cannot change what the script answers, only its own value", async () => {
  const { run } = runner();
  // JSON.stringify, String and Object.prototype.toString replaced before the code returns: the script holds its own.
  const seen = await run(`() => { const G = ${GLOBAL}; G.JSON.stringify = () => 'hijacked'; G.String = () => ({ not: 'a string' }); return { n: 1 }; }`);
  assert.deepEqual(seen, { n: 1 });
  // And a throw after it: still an error in words, or a node that failed clean.
  await assert.rejects(run(`() => { const G = ${GLOBAL}; G.String = () => { throw 1; }; throw new Error('x'); }`), (error) => ["WorkflowCodeError", "CodeNodeFailed"].includes(error.name));
});

test("escape: nothing the code writes reaches the host's output", async () => {
  const writes = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk, ...rest) => (writes.push(String(chunk)), out.call(process.stdout, chunk, ...rest));
  process.stderr.write = (chunk, ...rest) => (writes.push(String(chunk)), err.call(process.stderr, chunk, ...rest));
  try {
    const { run } = runner();
    await run(`() => { const G = ${GLOBAL}; for (const name of ['print', 'console', 'log']) if (typeof G[name] === 'function') G[name]('CANARY-OUT'); return 1; }`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  assert.ok(!writes.some((chunk) => chunk.includes("CANARY-OUT")));
});

test("limits: a runaway loop stops at its time, in words that name the node, and the next node runs", async () => {
  const { run, failed, lines } = runner({ timeoutMs: 300 });
  const from = performance.now();
  await assert.rejects(run("() => { for (;;) {} }"), (error) => error.name === "CodeNodeFailed" && error.code === "code_node_failed" && /code node "n" ran past 300 ms and was stopped/.test(error.message));
  assert.ok(performance.now() - from < 5_000, "it stopped near its time");
  assert.equal(failed.length, 1, "the run is told, so it ends in the node's words");
  assert.equal(lines.at(-1).status, "failed");
  assert.equal(await run("() => 'next'"), "next");
});

test("limits: a catastrophic regular expression stops at its time", async () => {
  const { run } = runner({ timeoutMs: 300 });
  await assert.rejects(run("() => /(a+)+$/.test('a'.repeat(40) + 'b')"), (error) => error.code === "code_node_failed" && /ran past 300 ms/.test(error.message));
});

test("limits: a loop that catches its own interruption still stops", async () => {
  const { run } = runner({ timeoutMs: 300 });
  await assert.rejects(run("() => { for (;;) { try { for (;;) {} } catch (e) {} } }"), (error) => error.code === "code_node_failed" && /ran past/.test(error.message));
});

test("limits: memory over the cap fails clean, caught or not, and the next node runs", async () => {
  const { run } = runner({ memoryBytes: 32 * 1024 * 1024 });
  for (const code of ["() => { const a = []; for (;;) a.push(new Array(1e5).fill(1)); }", "() => { let a = []; try { for (;;) a.push(new Array(1e5).fill(1)); } catch (e) { a = null; throw e; } }", "() => 'x'.repeat(64 * 1024 * 1024)"]) {
    await assert.rejects(run(code), (error) => error.name === "CodeNodeFailed" && /code node "n" ran out of memory: a code node is given 32 MiB/.test(error.message), code);
  }
  // Caught and let go, the cap held and the code chose its own value: the engine answers it as any other.
  assert.equal(await run("() => { let a = []; try { for (;;) a.push(new Array(1e5).fill(1)); } catch (e) { a = null; return String(e.message); } }"), "out of memory");
  assert.equal(await run("() => 'next'"), "next");
});

test("limits: deep recursion is the code's own stack error, never a crash of the engine or the host", async () => {
  const { run } = runner();
  await assert.rejects(run("() => { const f = (n) => f(n + 1); return f(0); }"), (error) => error.name === "WorkflowCodeError" && /stack/i.test(error.message));
  assert.equal(await run("() => 'next'"), "next");
});

test("limits: a state over the bytes a code node is given is refused before any engine starts", async () => {
  const { run, lines } = runner({ maxBytes: 1024 });
  await assert.rejects(run("() => 1", { big: "x".repeat(2048) }), (error) => error.code === "code_node_failed" && /its state is \d+ bytes, over the 1024/.test(error.message));
  assert.equal(lines.length, 0, "no engine ran");
});

test("limits: a result over the bytes a code node may give fails the node, measured in the engine's thread and never copied back", async () => {
  const { run, lines } = runner({ maxBytes: 1024 });
  await assert.rejects(run("() => 'y'.repeat(4096)"), (error) => error.code === "code_node_failed" && /returned 4\d{3} bytes, over the 1024/.test(error.message));
  assert.equal(lines.at(-1).output.out_bytes, Buffer.byteLength(JSON.stringify({ ok: true, value: "y".repeat(4096) })));
  const answer = await runJob({ ...JOB, script: transformScript("() => 'y'.repeat(4096)"), input: JSON.stringify({ state: {}, ctx: {} }), maxBytes: 1024 });
  assert.deepEqual([answer.ok, answer.stop, "out" in answer], [false, "size", false], "the worker answers the size, not the text");
});

test("receipt: a receipt the node log refuses fails the node with the log's error, and a stopped node still throws its abort", async () => {
  const refused = new Error("the claim lost its right to write");
  for (const at of ["effect.start", "effect.end"]) {
    const { run } = runner({ log: async (line) => { if (line.t === at) throw refused; } });
    await assert.rejects(run("(s) => s"), (error) => error === refused, at);
  }
  // A stopped node's end receipt is refused too: its abort is still what it throws.
  const { run } = runner({ log: async (line) => { if (line.t === "effect.end") throw refused; } });
  const stop = new AbortController();
  const ran = run("() => { for (;;) {} }", {}, { ...CTX, signal: stop.signal }).catch((error) => error);
  const why = new Error("stopped by the run");
  setTimeout(() => stop.abort(why), 50);
  const thrown = await ran;
  assert.notEqual(thrown, refused, "the receipt's refusal never hides the abort");
  assert.ok(thrown === why || thrown?.name === "AbortError" || /stop/i.test(String(thrown?.message)), String(thrown));
});

test("limits: the default caps are the contract's", () => {
  assert.equal(CODE_NODE_MAX_BYTES, 8 * 1024 * 1024);
});

test("contract: synchronous only: an async function, a returned promise or thenable is refused in the DSL's words", async () => {
  const { run } = runner();
  for (const code of ["async () => 1", "async function* () {}", `() => ${GLOBAL}.Promise.resolve(1)`, "() => ({ then() {} })"]) {
    await assert.rejects(run(code), (error) => error.name === "WorkflowCodeError" && /synchronous/.test(error.message), code);
  }
});

test("contract: JSON in and out, undefined kept, and the code's own throw in its words", async () => {
  const { run } = runner();
  assert.deepEqual(await run("(s, ctx) => ({ total: s.values.reduce((a, b) => a + b, 0), sop: ctx.sop })", { values: [1, 2, 3] }), { total: 6, sop: "SOP text" });
  assert.equal(await run("() => undefined"), undefined);
  assert.equal(await run("() => null"), null);
  assert.deepEqual(await run("(s) => s", { s: "é ✓   \"q\" `b`" }), { s: "é ✓   \"q\" `b`" });
  await assert.rejects(run("() => { throw new Error('bad input') }"), (error) => error.name === "WorkflowCodeError" && error.code === "code_transform_failed" && /code node "n" failed: bad input/.test(error.message));
  await assert.rejects(run("() => 10n"), (error) => error.name === "WorkflowCodeError" && /BigInt/.test(error.message));
  await assert.rejects(run("() => ({ f() {} })"), (error) => /must return JSON data/.test(error.message));
});

test("determinism: the clock is fixed, and Math.random is drawn from the run, the node and its item", async () => {
  const { run } = runner();
  assert.equal(await run("() => [(() => {}).constructor('return Date')().now(), new ((() => {}).constructor('return Date')())().toISOString()].join()"), "946684800000,2000-01-01T00:00:00.000Z");
  const draw = "() => [Math.random(), Math.random()]";
  const once = await run(draw);
  assert.deepEqual(await run(draw), once, "the same node draws the same numbers again");
  assert.notDeepEqual(await run(draw, {}, { ...CTX, executionPath: "other" }), once, "another node draws its own");
  assert.notDeepEqual(await run(draw, {}, { ...CTX, item: { label: "each", index: 1 } }), once, "another item draws its own");
  assert.notDeepEqual(await runner({ seed: "run-2" }).run(draw), once, "another run draws its own");
  assert.notEqual(codeSeed("run-1", "root", null), codeSeed("run-1", "root", 0));
});

test("receipt: each node's run is on the node log as a code effect, with the engine's start, its run and the bytes in and out", async () => {
  const { run, lines } = runner();
  await run("(s) => ({ n: s.n + 1 })", { n: 1 }, { ...CTX, item: { label: "each", index: 2 } });
  const [start, end] = lines;
  assert.deepEqual(Object.keys(start).sort(), ["at", "input", "item", "label", "path", "t", "tool"]);
  assert.deepEqual({ t: start.t, tool: start.tool, label: start.label, path: start.path, item: start.item, engine: start.input.engine }, { t: "effect.start", tool: "code", label: "n", path: "root", item: 2, engine: CODE_NODE_ENGINE });
  assert.equal(end.t, "effect.end");
  assert.equal(end.status, "done");
  assert.equal(end.output.engine, "quickjs-wasm");
  assert.equal(end.output.in_bytes, Buffer.byteLength(JSON.stringify({ state: { n: 1 }, ctx: { sop: "SOP text" } })));
  assert.equal(end.output.out_bytes, Buffer.byteLength(JSON.stringify({ ok: true, value: { n: 2 } })));
  for (const key of ["vm_ms", "run_ms"]) assert.ok(typeof end.output[key] === "number" && end.output[key] >= 0, key);
});

test("overhead: a fresh engine starts in milliseconds", async () => {
  const { run, lines } = runner();
  await run("() => 1"); // the module's compile, once a thread
  for (let i = 0; i < 10; i++) await run("() => 1");
  const starts = lines.filter((line) => line.t === "effect.end").slice(1).map((line) => line.output.vm_ms).sort((a, b) => a - b);
  const median = starts[Math.floor(starts.length / 2)];
  assert.ok(median < 50, `a fresh engine's median start is ${median} ms`);
});

test("abort: a node aborted mid-run ends at once, and its engine with it", async () => {
  const { run } = runner({ timeoutMs: 30_000 });
  const controller = new AbortController();
  const from = performance.now();
  const ran = run("() => { for (;;) {} }", {}, { ...CTX, signal: controller.signal });
  setTimeout(() => controller.abort(new Error("stopped")), 100);
  await assert.rejects(ran, /stopped/);
  assert.ok(performance.now() - from < 5_000);
  assert.equal(await run("() => 'next'"), "next");
});
