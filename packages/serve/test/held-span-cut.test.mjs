// A tool result's cut never lands inside a value the run's redactor holds (redact.ts heldCrossing, read by boundTo):
// each form the redactor finds in place, at the start's piece and the end's. Made-up values only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostToolDefs, openDrive } from '@parcha/agentrun-kernel/kernel';
import { boundKey, boundTo, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { settle } from '../../run-adapters-codex/dist/scripts.js';
import * as redaction from '../dist/runner/redact.js';

const MAX = 1_000;
const TOTAL = 5_000;
const VALUE = 'Qz7"kv\\Tn+w4=Rm2&Jx9/Lp';
const OTHER = 'Wm3-hd8.Ys5_Nc1-Bg6.Ft0';
const redactor = (...values) => redaction.heldRedactorOf([], values);
const finderOf = (redact) => redaction.heldCrossing?.(redact);
const fill = (n) => 'f'.repeat(n);
const at = boundTo(fill(TOTAL), MAX).bound.kept;
const from = TOTAL - boundTo(fill(TOTAL), MAX, { end: true }).bound.kept;
/** A result of TOTAL characters with `piece` standing at `start`. */
const holding = (piece, start) => `${fill(start)}${piece}${fill(TOTAL - start - piece.length)}`;
/** No six characters of `form` in a row stand in `text`. */
const showsNone = (text, form) => {
  for (let i = 0; i + 6 <= form.length; i++) assert.ok(!text.includes(form.slice(i, i + 6)), `shows ${JSON.stringify(form.slice(i, i + 6))} of the value: ${JSON.stringify(text.slice(0, 80))} ... ${JSON.stringify(text.slice(-120))}`);
};
const cut = (text, redact, end) => boundTo(text, MAX, { crosses: finderOf(redact), ...(end ? { end: true } : {}) });
/** `form` across the cut of each piece: none of it handed, and the piece ends (or begins) right where the form does. */
const across = (name, form, spare = 8) => {
  for (const [side, end] of [['start', false], ['end', true]]) {
    test(`a value ${name} across the cut of the ${side}'s piece: none of it is handed`, () => {
      const start = (end ? from : at) - Math.floor(form.length / 2);
      const text = holding(form, start);
      const out = cut(text, redactor(VALUE), end);
      showsNone(out.text, form);
      assert.ok(out.bound.kept <= (end ? TOTAL - from : at), 'no more than before');
      assert.ok(out.bound.kept >= (end ? TOTAL - start - form.length : start) - spare, `the cut moved to the form, not past it: kept ${out.bound.kept}`);
    });
  }
};

across('as written', VALUE);
across('JSON-escaped', JSON.stringify(VALUE).slice(1, -1));
across('in base64', Buffer.from(VALUE).toString('base64'));
across('in base64 one byte in', Buffer.from(`f${VALUE}f`).toString('base64').slice(2, -4));
across('percent-encoded', encodeURIComponent(VALUE));
across('in hex', Buffer.from(VALUE).toString('hex'));
across('split once by blanks', `${VALUE.slice(0, 11)}\n   ${VALUE.slice(11)}`);
// Forms no cut in place covers: the finder reads them as the redactor does, and names the window it read them in, so the
// piece stops short of them by up to two windows (widestForm of the value each side).
const WINDOWS = 4 * (9 * VALUE.length + 16);
across('with some letters percent-encoded', [...VALUE].map((c, i) => (i % 3 ? c : `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)).join(''), WINDOWS);
across('percent-encoded twice', encodeURIComponent(encodeURIComponent(VALUE)), WINDOWS);
across('in base64 of its percent form', Buffer.from(encodeURIComponent(VALUE)).toString('base64'), WINDOWS);

test('two values touching at the cut: neither is handed in part', () => {
  for (const end of [false, true]) {
    const place = end ? from : at;
    for (const shift of [-4, 0, 4]) {
      const text = holding(`${VALUE}${OTHER}`, place - VALUE.length + shift);
      const out = cut(text, redactor(VALUE, OTHER), end);
      for (const value of [VALUE, OTHER]) if (!out.text.includes(value)) showsNone(out.text, value);
    }
  }
});

test('a value longer than a whole piece: a short piece with its note, none of the value', () => {
  const long = Array.from({ length: 300 }, (_, i) => (i * 7919).toString(36)).join('').slice(0, 1_500);
  for (const [end, start] of [[false, 40], [true, TOTAL - 40 - long.length]]) {
    const out = cut(holding(long, start), redactor(long), end);
    assert.equal(out.bound.kept, 40, `${end}`);
    showsNone(out.text.replace(/\[[^\]]*\]/, ''), long);
  }
});

test('a value in its widest form, the cut one character from either of its ends: none of it is handed', () => {
  const wide = '漢字秘密鍵値合言葉符号';
  const form = encodeURIComponent(wide);
  assert.equal(form.length, 9 * wide.length);
  for (const end of [false, true]) {
    for (const start of [(end ? from : at) - 1, (end ? from : at) - form.length + 1]) {
      const out = cut(holding(form, start), redactor(wide), end);
      showsNone(out.text, form);
      assert.equal(out.bound.kept, end ? TOTAL - start - form.length : start, `${end} ${start}`);
    }
  }
});

/** A run whose one bash call printed a held value across the cut, cut by a bridge whose finder is `redact`'s. */
const ran = async (store, redact, whole) => {
  const ctx = await openDrive({ writer: await store.open('s'), signal: new AbortController().signal });
  const bash = hostToolDefs({ shell: 'local', maxExecS: 60 }).find((def) => def.name === 'bash');
  const tool = { name: 'bash', description: 'run', inputSchema: bash.parameters, replay: 'safe', execute: async () => whole };
  const crosses = finderOf(redact);
  const { text } = await toolBridge(ctx, [tool], { live: false, budget: { contextWindow: 16_384, maxBytes: MAX }, ...(crosses ? { crosses } : {}) }).call('bash', { command: 'env' }, 'c1');
  return { text, bound: ctx.state().effects.get(boundKey('c1')).output };
};
const done = (whole, handed, bound) => settle({ callId: 'c1', tool: 'bash', store: { status: 'completed', text: whole, bound }, rollout: { tool: 'bash', ok: true, text: handed } }).kind;

test('a) a held value in a long bash result, the runner lost: the call still counts as done, and shows none of the value', async () => {
  for (const whole of [holding(VALUE, from - 12), `${fill(100)}\n${holding(VALUE, from - 12).slice(101)}`]) {
    const { text, bound } = await ran(memorySessionStore(), redactor(VALUE), whole);
    assert.equal(bound.end, true, 'a bash result keeps its end');
    showsNone(text, VALUE);
    assert.equal(done(whole, text, bound), 'completed');
  }
});

test('b) a replay by a runner holding other values: still done, and no value shows', async () => {
  const whole = holding(VALUE, from - 12);
  const store = memorySessionStore();
  const first = await ran(store, redactor(VALUE), whole);
  for (const other of [redactor(OTHER), redactor(), redactor(VALUE, OTHER)]) {
    const again = await ran(store, other, whole);
    assert.equal(again.text, first.text);
    showsNone(again.text, VALUE);
    assert.equal(done(whole, again.text, again.bound), 'completed');
  }
});

test('c) the time of the cut of the largest result, full of percent escapes, does not grow with the result', () => {
  const values = [VALUE, OTHER];
  const crosses = finderOf(redactor(...values));
  const timed = (size, how) => {
    const text = '%41%2541 %20'.repeat(Math.ceil(size / 12)).slice(0, size);
    let best = Infinity;
    for (let n = 0; n < 5; n++) {
      const began = performance.now();
      boundTo(text, 100_000, how);
      boundTo(text, 100_000, { ...how, end: true });
      best = Math.min(best, performance.now() - began);
    }
    return best;
  };
  timed(200_000, { crosses });
  const without = timed(20_000_000, {});
  const largest = timed(20_000_000, { crosses });
  const small = timed(200_000, { crosses });
  console.log(`# cut of a 20,000,000-character result, both sides: ${without.toFixed(3)} ms without the finder, ${largest.toFixed(3)} ms with it (200,000 characters: ${small.toFixed(3)} ms)`);
  assert.ok(largest - without < 100, `${largest - without} ms over`);
});
