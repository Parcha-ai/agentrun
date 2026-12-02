// transformProgram(): a code node as a standalone program for a host that runs it in an isolated computer. Run with
// node in a directory holding in.json, it must answer what compileTransform answers in this process: the same value,
// or the same error words, for each fixture below.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileTransform, TRANSFORM_FILES, transformProgram } from '../dist/index.js';

/** The program's outcome for `src` on `state` and `ctx`, run by node in a fresh directory. */
function viaProgram(src, state, ctx) {
  const dir = mkdtempSync(join(tmpdir(), 'transform-program-'));
  try {
    writeFileSync(join(dir, TRANSFORM_FILES.program), transformProgram(src));
    writeFileSync(join(dir, TRANSFORM_FILES.input), JSON.stringify({ state, ctx }));
    execFileSync(process.execPath, [TRANSFORM_FILES.program], { cwd: dir, env: {}, timeout: 30_000 });
    return JSON.parse(readFileSync(join(dir, TRANSFORM_FILES.output), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** compileTransform's outcome for the same, in the program's shape. */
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
    assert.deepEqual(viaProgram(src, state, ctx), inProcess(src, state, ctx));
  });
}

test('a value JSON cannot carry is the program\'s error, never a silent drop', () => {
  const outcome = viaProgram('() => 10n', state, ctx);
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /BigInt/);
});

test('a function or a symbol in the value is the program\'s error, never a silent drop', () => {
  for (const [src, where] of [
    ['() => ({ total: () => 1 })', /function at "total"/],
    ['() => () => 1', /holds a function$/],
    ['() => [1, Symbol("s")]', /symbol at "1"/],
    ['() => ({ deep: { f() {} } })', /function at "f"/],
  ]) {
    const outcome = viaProgram(src, state, ctx);
    assert.equal(outcome.ok, false, src);
    assert.match(outcome.error, /must return JSON data/, src);
    assert.match(outcome.error, where, src);
  }
});

test('an empty source is refused before any program is made, in compileTransform\'s words', () => {
  assert.throws(() => transformProgram('  '), /non-empty string/);
  assert.throws(() => compileTransform('  '), /non-empty string/);
});

test('the program carries the source as data: a quote or backtick in it cannot break out of the program text', () => {
  const src = '() => "a\\"b`${1}`" + \'c\'';
  assert.deepEqual(viaProgram(src, state, ctx), inProcess(src, state, ctx));
});
