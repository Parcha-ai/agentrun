// withdrawnSince: whether a thread started with some withdrawable digests holds text a later claim withdrew.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startsOver, withdrawnSince } from '@parcha/agentrun-kernel';

test('a digest the thread started with and this claim does not offer is withdrawn; one added, or none to withdraw, is not', () => {
  assert.equal(withdrawnSince(['a'], []), true, 'kept, then refused');
  assert.equal(withdrawnSince(['a', 'b'], ['b']), true, 'one of two refused');
  assert.equal(withdrawnSince([], ['a']), false, 'refused, then kept: added text');
  assert.equal(withdrawnSince(['a'], ['a']), false, 'kept at both claims');
  assert.equal(withdrawnSince([], []), false);
  assert.equal(withdrawnSince(['a'], undefined), false, 'a session with nothing to withdraw never restarts');
  assert.equal(withdrawnSince(undefined, undefined), false);
});

test('a thread with no record of its digests (an earlier build started it) holds them when this claim offers none', () => {
  assert.equal(withdrawnSince(undefined, []), true);
  assert.equal(withdrawnSince(undefined, ['a']), false);
});

test('a thread starts over once its agent was changed since, whatever it holds, and never where both name none', () => {
  assert.equal(startsOver({}, {}), false);
  assert.equal(startsOver({}, { conversation: 'msg_1' }), true, 'started before the change');
  assert.equal(startsOver({ conversation: 'msg_1' }, { conversation: 'msg_1' }), false);
  assert.equal(startsOver({ conversation: 'msg_1' }, { conversation: 'msg_2' }), true);
  assert.equal(startsOver({ withdrawable: ['a'] }, { withdrawable: [] }), true, 'withdrawn text still starts it over');
});
