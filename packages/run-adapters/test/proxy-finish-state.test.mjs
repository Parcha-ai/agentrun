import assert from 'node:assert/strict';
import { test } from 'node:test';

test('model proxy finish transitions keep the first observation and settle once', async () => {
  const { initialFinish, moveFinish } = await import('../dist/host/proxy-finish.js');
  const send = { kind: 'send', at: 10 };
  const ok = { kind: 'headers', reply: { ok: true, status: 200 } };
  const refused = { kind: 'headers', reply: { ok: false, status: 429 } };
  const leave = { kind: 'client-close', at: () => 25 };
  const filtered = { kind: 'filter' };
  const drain = { kind: 'filter-drain', resolve: () => {} };
  const cut = { kind: 'cut' };
  const earlyError = { kind: 'stream-error', aborted: false };
  const lateError = { kind: 'stream-error', aborted: true };
  const eof = { kind: 'finish-read', end: 'eof', aborted: false };
  const abortEof = { ...eof, aborted: true };
  const failed = { kind: 'finish-read', end: 'interrupted', aborted: true, failedCode: 'ECONNRESET' };
  const release = { kind: 'never-sent' };
  const settle = { kind: 'settled' };

  const sent = moveFinish(initialFinish, send);
  const headers = moveFinish(sent, ok);
  const gone = moveFinish(headers, leave);
  const refusedGone = moveFinish(moveFinish(sent, refused), leave);
  const filterNoticed = moveFinish(headers, filtered);
  const draining = moveFinish(filterNoticed, drain);
  const drainingGone = moveFinish(draining, leave);
  const drained = moveFinish(drainingGone, eof);
  const afterEOF = moveFinish(headers, eof);
  const afterError = moveFinish(headers, failed);
  const released = moveFinish(initialFinish, release);
  const finished = moveFinish(afterEOF, settle);

  // Project the lifecycle independently of the accounting payload.
  const phase = (state) => state.phase.kind;
  const result = (state) => [phase(state), state.phase.result.kind, state.phase.result.stoppedByClient];
  const delivery = (state) => state.delivery;
  const filter = (state) => state.filter.kind;
  const value = (state) => state;
  const rows = [
    ['admit then send', initialFinish, send, phase, 'reading'],
    ['header before send refused', initialFinish, ok, value, undefined],
    ['sent again before any answer: timed from its last send', sent, { kind: 'send', at: 40 }, (state) => state.phase.read.sentAt, 40],
    ['sent again after an answer refused', headers, { kind: 'send', at: 40 }, value, undefined],
    ['a turn hook fails before dispatch', initialFinish, failed, result, ['settling', 'interrupted', false]],
    ['settle while reading refused', headers, settle, value, undefined],
    ['admit then release', initialFinish, release, result, ['settling', 'never-sent', undefined]],
    ['never-sent release settles', released, settle, result, ['settled', 'never-sent', undefined]],
    ['no dispatch after release', released, send, value, undefined],
    ['first headers', sent, ok, (s) => s.phase.read.reply, { ok: true, status: 200 }],
    ['duplicate headers refused', headers, refused, value, undefined],
    ['EOF needs headers', sent, eof, value, undefined],
    ['first close stamps the instant', headers, leave, delivery, { kind: 'left', at: 25 }],
    ['duplicate close leaves the first instant', gone, { ...leave, at: () => assert.fail('clock read again') }, value, undefined],
    ['normal EOF settles', headers, eof, result, ['settling', 'eof', false]],
    ['normal response close reads no clock', afterEOF, { ...leave, at: () => assert.fail('clock read after EOF') }, value, undefined],
    ['client can stop before headers', moveFinish(sent, leave), failed, result, ['settling', 'interrupted', true]],
    ['client stops despite clean upstream EOF', gone, abortEof, result, ['settling', 'eof', true]],
    ['provider refusal status survives an abort', refusedGone, failed, result, ['settling', 'interrupted', false]],
    ['error read ahead of close belongs to provider', moveFinish(gone, earlyError), abortEof, result, ['settling', 'eof', false]],
    ['error read after close belongs to abort', moveFinish(gone, lateError), abortEof, result, ['settling', 'eof', true]],
    ['later error cannot replace first error', moveFinish(gone, earlyError), lateError, value, undefined],
    ['cut can coexist with filtered drain', draining, cut, (s) => [phase(s), s.cut, filter(s)], ['reading', true, 'draining']],
    ['filter drain requires the filter notice', headers, drain, value, undefined],
    ['filter is told once', filterNoticed, filtered, value, undefined],
    ['filter notice starts a drain', filterNoticed, drain, filter, 'draining'],
    ['filter survives a client close', draining, leave, (s) => [filter(s), delivery(s)], ['draining', { kind: 'left', at: 25 }]],
    ['filter with final usage path reads EOF', drainingGone, eof, result, ['settling', 'eof', false]],
    ['filter shutdown deadline still books stopped', drainingGone, failed, result, ['settling', 'interrupted', true]],
    ['settlement retains drain until completion', drained, settle, (s) => [phase(s), filter(s)], ['settled', 'draining']],
    ['failure can still observe late socket close', afterError, leave, delivery, { kind: 'left', at: 25 }],
    ['whole-body late filter notice precedes settle', afterEOF, filtered, filter, 'noticed'],
    ['duplicate read completion refused', afterEOF, eof, value, undefined],
    ['duplicate settlement refused', finished, settle, value, undefined],
  ];
  for (const [name, from, event, project, expected] of rows) {
    const next = moveFinish(from, event);
    assert.deepEqual(next === undefined ? undefined : project(next), expected, name);
  }
});
