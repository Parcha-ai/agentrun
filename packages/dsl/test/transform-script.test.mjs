// transformScript(): a code node as one script for a host's own JavaScript engine (serve runs it in QuickJS compiled to
// WebAssembly). Called with the JSON of { state, ctx }, it must answer what compileTransform answers in this process:
// the same value, or the same error words, for each fixture below. Here it runs in Node's own engine; the WebAssembly
// engine's run of the same script is serve's (test/code-wasm.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileTransform, transformScript } from '../dist/index.js';

/** The script's outcome for `src` on `state` and `ctx`: one string in, one string out. */
function viaScript(src, state, ctx) {
  const run = new Function(`return ${transformScript(src)};`)();
  const out = run(JSON.stringify({ state, ctx }));
  assert.equal(typeof out, 'string', 'the script answers one string');
  return JSON.parse(out);
}

/** compileTransform's outcome for the same, in the script's shape. */
function inProcess(src, state, ctx) {
  try {
    const value = compileTransform(src)(state, ctx);
    return value === undefined ? { ok: true, undefined: true } : { ok: true, value: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

const state = { question: 'q', values: [1, 2, 3], nested: { a: { b: 'c' } } };
const ctx = { sop: 'SOP text' };
const fixtures = {
  'a record patch': '(s) => ({ total: s.values.reduce((a, b) => a + b, 0) })',
  'a scalar': '(s) => s.values.length',
  'a string from the ctx': '(s, ctx) => ctx.sop + ":" + s.question',
  'null': '() => null',
  'undefined': '() => undefined',
  'an array': '(s) => s.values.map((v) => v * 2)',
  'a function body with statements': '(s) => { const out = {}; for (const v of s.values) out["k" + v] = v; return out; }',
  'a throw': '() => { throw new Error("nope") }',
  'a denied global (process)': '() => process.pid',
  'a denied global (require)': '() => require("fs")',
  'a denied global (globalThis)': '() => globalThis.x',
  'a denied global (Date)': '() => Date.now()',
  'an async function': 'async () => 1',
  'a returned thenable': '() => ({ then() {} })',
  'not a function': '42',
  'a syntax error': '(s) => {',
};

for (const [name, src] of Object.entries(fixtures)) {
  test(`parity: ${name}`, () => {
    assert.deepEqual(viaScript(src, state, ctx), inProcess(src, state, ctx));
  });
}

test('a value JSON cannot carry is the script\'s error, never a silent drop', () => {
  const outcome = viaScript('() => 10n', state, ctx);
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /BigInt/);
});

test('a function or a symbol in the value is the script\'s error, never a silent drop', () => {
  for (const [src, where] of [
    ['() => ({ total: () => 1 })', /function at "total"/],
    ['() => () => 1', /holds a function$/],
    ['() => [1, Symbol("s")]', /symbol at "1"/],
    ['() => ({ deep: { f() {} } })', /function at "f"/],
  ]) {
    const outcome = viaScript(src, state, ctx);
    assert.equal(outcome.ok, false, src);
    assert.match(outcome.error, /must return JSON data/, src);
    assert.match(outcome.error, where, src);
  }
});

test('an empty source is refused before any script is made, in compileTransform\'s words', () => {
  assert.throws(() => transformScript('  '), /non-empty string/);
  assert.throws(() => compileTransform('  '), /non-empty string/);
});

test('the script carries the source as data: a quote or backtick in it cannot break out of the script text', () => {
  const src = '() => "a\\"b`${1}`" + \'c\'';
  assert.deepEqual(viaScript(src, state, ctx), inProcess(src, state, ctx));
});
