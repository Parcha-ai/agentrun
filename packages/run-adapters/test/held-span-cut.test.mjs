// A cut never lands inside a span the host's finder names (CutRule.crosses): the cut moves so that less is shown, a kept
// start back to the span's start, a kept end on to its end. A stand-in finder here: the values' own is serve's.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostToolDefs, openDrive } from '@parcha/agentrun-kernel/kernel';
import { boundKey, boundTo, RESULT_LEAST_KEPT_CHARS, toolBridge, TurnBudget } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const MAX = 1_000;
/** The finder of the spans given, as `[start, end]` in the text it is asked about. */
const finder = (...spans) => (_text, at) => spans.find(([start, end]) => start < at && at < end);
const whole = 'f'.repeat(5_000);
const startKept = () => boundTo(whole, MAX).bound.kept;
const endFrom = () => whole.length - boundTo(whole, MAX, { end: true }).bound.kept;

test('a kept start ends before the span that crosses its cut, and its note and record name what was kept', () => {
  const at = startKept();
  const { text, bound } = boundTo(whole, MAX, { crosses: finder([at - 30, at + 30]) });
  assert.equal(bound.kept, at - 30);
  assert.equal(bound.whole, whole.length);
  assert.ok(text.startsWith(`${whole.slice(0, at - 30)}\n[kept ${at - 30} of 5000`), text.slice(-200));
});

test('a kept end begins after the span that crosses its cut', () => {
  const from = endFrom();
  const { text, bound } = boundTo(whole, MAX, { end: true, crosses: finder([from - 30, from + 30]) });
  assert.equal(bound.kept, whole.length - from - 30);
  assert.equal(bound.end, true);
  assert.ok(text.startsWith(`[the last ${bound.kept} of 5000`), text.slice(0, 200));
});

test('the new place is asked about again, so spans side by side or one inside another are all passed', () => {
  const at = startKept();
  assert.equal(boundTo(whole, MAX, { crosses: finder([at - 10, at + 10], [at - 40, at - 5], [at - 90, at - 35]) }).bound.kept, at - 90);
  const from = endFrom();
  assert.equal(boundTo(whole, MAX, { end: true, crosses: finder([from - 10, from + 10], [from + 5, from + 40], [from + 35, from + 90]) }).bound.kept, whole.length - from - 90);
});

test('past the bound on moves, and where the finder could not read, the side\'s piece is dropped, never cut at the old place', () => {
  // Every place is inside a span that begins one character before it (and ends one after it).
  const endless = (_text, at) => [at - 1, at + 1];
  let asked = 0;
  const counted = (text, at) => (asked++, endless(text, at));
  assert.equal(boundTo(whole, MAX, { crosses: counted }).bound.kept, 0);
  assert.ok(asked <= 10, `asked ${asked} times`);
  assert.equal(boundTo(whole, MAX, { end: true, crosses: endless }).bound.kept, 0);
  assert.equal(boundTo(whole, MAX, { crosses: () => 'unread' }).bound.kept, 0);
  assert.equal(boundTo(whole, MAX, { end: true, crosses: () => 'unread' }).bound.kept, 0);
});

test('a span longer than the piece leaves a piece shorter than the least a cut keeps, with its note, never the old place', () => {
  const { text, bound } = boundTo(whole, MAX, { crosses: finder([50, 4_000]) });
  assert.equal(bound.kept, 50);
  assert.ok(bound.kept < RESULT_LEAST_KEPT_CHARS);
  assert.ok(text.startsWith(`${'f'.repeat(50)}\n[kept 50 of 5000`), text);
});

test('line paging passes over a line end that stands inside a span, for an earlier one', () => {
  const lines = Array.from({ length: 200 }, (_, n) => `line ${String(n).padStart(3, '0')} ${'x'.repeat(30)}`).join('\n');
  const plain = boundTo(lines, MAX, { firstLine: 1 });
  const end = plain.bound.kept;
  const { text, bound } = boundTo(lines, MAX, { firstLine: 1, crosses: finder([end - 50, end + 10]) });
  assert.equal(bound.kept, end - 80, 'two lines earlier');
  assert.equal(bound.firstLine, 1);
  assert.match(text, new RegExp(`\\[kept lines 1-${end / 40 - 2}: .* Use offset=${end / 40 - 1} to continue\\.\\]$`), text.slice(-120));
});

test('line paging whose every line end stands inside a span keeps no more than it would with no span', () => {
  // One short line, then one longer than the bound: the only line end is the short one's.
  const long = `short line\n${'x'.repeat(5_000)}`;
  assert.equal(boundTo(long, MAX, { firstLine: 1 }).bound.kept, 11);
  const one = boundTo(long, MAX, { firstLine: 1, crosses: finder([6, 60]) });
  assert.equal(one.bound.kept, 6);
  assert.ok(one.text.startsWith('short \n['), one.text.slice(0, 80));
  // More line ends inside spans than are passed over, each span ending on the next line.
  const lines = Array.from({ length: 200 }, (_, n) => `line ${String(n).padStart(3, '0')} ${'x'.repeat(30)}`).join('\n');
  const plain = boundTo(lines, MAX, { firstLine: 1 }).bound.kept;
  const many = boundTo(lines, MAX, { firstLine: 1, crosses: finder(...Array.from({ length: 199 }, (_, n) => [n * 40 + 35, n * 40 + 45])) });
  assert.ok(many.bound.kept < plain, `${many.bound.kept} of ${plain}`);
});

test('the surrogate pair rule runs after the move, and the place it comes to is asked about again', () => {
  const at = startKept();
  const paired = `${whole.slice(0, at - 31)}\u{1F600}${whole.slice(at - 29)}`;
  // The first move comes to the place between the pair's halves; one back from it is inside the second span.
  assert.equal(boundTo(paired, MAX, { crosses: finder([at - 30, at + 30], [at - 60, at - 30]) }).bound.kept, at - 60);
  assert.equal(boundTo(paired, MAX, { crosses: finder([at - 30, at + 30]) }).bound.kept, at - 31);
});

test('an error too large for its room is cut before a span too, on its first line and at its line end', () => {
  const first = 'e'.repeat(600);
  const long = `${first}\n${'t'.repeat(2_000)}`;
  const room = boundTo(long, 300, { error: true }).bound.kept;
  assert.equal(boundTo(long, 300, { error: true, crosses: finder([room - 20, room + 20]) }).bound.kept, room - 20);
  const short = `${'e'.repeat(60)}\n${'t'.repeat(2_000)}`;
  const { text, bound } = boundTo(short, 300, { error: true, crosses: finder([40, 90]) });
  assert.equal(bound.kept, 40);
  assert.ok(text.startsWith(`${'e'.repeat(40)}…\n[the rest of this error`), text);
});

test('the bridge cuts a result at the finder of its options, and a replay keeps no more than the record did', async () => {
  const store = memorySessionStore();
  const tool = { name: 'bash', description: 'run', inputSchema: hostToolDefs({ shell: 'local', maxExecS: 60 }).find((def) => def.name === 'bash').parameters, replay: 'safe', execute: async () => whole };
  const plain = { name: 'read_page', description: 'read', inputSchema: { type: 'object' }, replay: 'safe', execute: async () => whole };
  const budget = { contextWindow: 16_384, maxBytes: MAX };
  const drive = async (options) => {
    const ctx = await openDrive({ writer: await store.open('s'), signal: new AbortController().signal });
    const bridge = toolBridge(ctx, [tool, plain], { live: false, budget, ...options });
    const out = { end: (await bridge.call('bash', { command: 'x' }, 'c1')).text, start: (await bridge.call('read_page', {}, 'c2')).text };
    return { ...out, records: [ctx.state().effects.get(boundKey('c1')).output, ctx.state().effects.get(boundKey('c2')).output] };
  };
  const at = startKept();
  const from = endFrom();
  const first = await drive({ crosses: finder([at - 30, at + 30], [from - 30, from + 30]) });
  assert.deepEqual(first.records.map((r) => r.kept), [whole.length - from - 30, at - 30]);
  // A process whose finder names nothing, and one with none: each hands what the first run did.
  for (const options of [{ crosses: () => undefined }, {}]) {
    const again = await drive(options);
    assert.deepEqual([again.end, again.start], [first.end, first.start]);
  }
  // One whose finder names more hands less, never more.
  const less = await drive({ crosses: finder([at - 100, at + 30], [from - 30, from + 100]) });
  assert.ok(less.start.startsWith(`${whole.slice(0, at - 100)}\n[kept ${at - 100} of`));
  assert.ok(less.end.startsWith(`[the last ${whole.length - from - 100} of`));
});

test('the turn budget\'s cut takes the finder with the rule', async () => {
  const budget = new TurnBudget([]);
  const at = startKept();
  const { bound } = await budget.bound('c1', whole, MAX, false, { crosses: finder([at - 30, at + 30]) });
  assert.equal(bound.kept, at - 30);
});
