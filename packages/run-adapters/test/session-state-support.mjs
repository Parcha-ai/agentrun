import assert from 'node:assert/strict';
import { foldSession, KERNEL_RECORDS, pendingSubmissions } from '@parcha/agentrun-kernel/kernel';
import { recoveryNote, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

// Keep the multiplicity of raw placements. A fold stores placed IDs in a Set,
// so comparing only the final state would hide a second placement.
export async function journal(writer) {
  const records = await writer.read();
  const state = foldSession(writer.key, records);
  const prompts = state.submissions.filter((s) => s.kind === 'prompt');
  const text = new Map(prompts.map((s) => [s.id, s.text]));
  return {
    prompts: prompts.map((s) => s.text),
    placed: records.filter((r) => r.kind === KERNEL_RECORDS.start).flatMap((r) => r.data.placed.map((id) => text.get(id))),
    pending: pendingSubmissions(state).map((s) => s.text),
    turns: transcriptOf(state).filter((r) => r.data?.type === 'turn').map((r) => r.data.status),
    recovery: Boolean(recoveryNote(state)),
  };
}

// Suspend exactly one append before the store sees it. The test owns both
// boundaries, including release on an assertion failure.
export function holdAppend(t, inner, match) {
  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let held = false;
  t.after(() => gate.resolve());
  const writer = {
    ...inner,
    async append(records) {
      if (!held && records.some(match)) {
        held = true;
        reached.resolve();
        await gate.promise;
      }
      await inner.append(records);
    },
  };
  // If the operation ends without the expected write, fail at that boundary
  // instead of keeping an adapter open forever waiting for an absent append.
  const blocked = async (operation) => {
    const first = await Promise.race([reached.promise.then(() => 'append'), operation.then(() => 'finished')]);
    assert.equal(first, 'append', 'operation finished before the expected append');
  };
  return { writer, blocked, release: gate.resolve };
}

const placement = (r) => r.kind === KERNEL_RECORDS.start && r.data.placed.length > 0;
const submission = (r) => r.kind === KERNEL_RECORDS.submission && r.data.kind === 'prompt';

async function observe(t, adapter, match = placement) {
  const store = memorySessionStore();
  const spec = { key: 'step:trace', label: 'trace', system: [], tools: [], context: 'fresh' };
  const inner = await store.open(spec.key);
  const events = [];
  const prompts = new Map();
  const held = holdAppend(t, {
    ...inner,
    async append(records) {
      await inner.append(records);
      for (const record of records) {
        if (submission(record)) {
          prompts.set(record.data.id, record.data.text);
          events.push(['submit', record.data.text]);
        }
        if (placement(record)) {
          for (const id of record.data.placed) events.push(['place', prompts.get(id)]);
        }
      }
    },
  }, match);
  const session = await adapter.open(spec, {
    store,
    writer: held.writer,
    signal: new AbortController().signal,
    models: { beforeRequest: () => assert.fail('unexpected model request'), afterRequest: () => {} },
    onEvent(event) {
      if (event.type === 'turn_end') events.push(['end', event.status]);
    },
  });
  t.after(async () => {
    held.release();
    await session.close();
  });
  return { session, events, read: () => journal(inner), ...held };
}

// Phase names label the controlled boundaries. Only the final two columns
// are observations of the adapter. In particular, idle alone says nothing
// about whether the next send may enter the drive.
const phases = [
  // phase       event                       state        port
  ['new',        'open',                     'new',       true],
  ['turning',    'placement held',           'idle',      true],
  ['draining',   'interrupt requested',      'idle',      true],
  ['open_turn',  'interrupted result',       'open_turn', true],
  ['idle',       'settle finished',          'idle',      true],
  ['closed',     'close finished',           'idle',      false],
];

// Process adapters with a host port, a waiting send and a rejecting no-turn
// read opt in here. Other harnesses can use the journal and gates separately.
export function sessionCases(test, make) {
  test('session phases keep their public projection through interrupt, settle and close', async (t) => {
    const { session, blocked, release, events, read } = await observe(t, make(t));
    const trace = [];
    const sample = () => trace.push([session.state, Boolean(session.port('trace'))]);
    sample();
    await assert.rejects(session.turnEnd(), /no turn is in flight/);
    await assert.rejects(session.recover(), /no turn to recover/);
    await assert.rejects(session.settleOpenTurn(), /no turn to settle/);
    await session.send('one');
    const result = session.turnEnd();
    await blocked(result);
    sample();
    const stopping = session.interrupt();
    sample();
    release();
    await stopping;
    assert.deepEqual(await result, { status: 'interrupted' });
    sample();
    await session.settleOpenTurn();
    sample();
    await assert.rejects(session.settleOpenTurn(), /no turn to settle/);
    await session.close();
    sample();
    assert.equal(trace.length, phases.length);
    for (const [index, [phase, event, state, port]] of phases.entries()) {
      assert.deepEqual(trace[index], [state, port], `${phase} after ${event}`);
    }
    assert.deepEqual(events, [['submit', 'one'], ['place', 'one'], ['end', 'interrupted']]);
    assert.deepEqual(await read(), {
      prompts: ['one'], placed: ['one'], pending: [], turns: ['interrupted'], recovery: false,
    });
  });

  test('an idle getter during placement does not admit a second prompt before the first result', async (t) => {
    const { session, blocked, release, events, read } = await observe(t, make(t));
    await session.send('one');
    const first = session.turnEnd();
    await blocked(first);
    assert.equal(session.state, 'idle');
    const again = session.turnEnd();
    const next = session.send('two');
    release();
    await next;
    const results = await Promise.all([first, again, session.turnEnd()]);
    results.push(await session.turnEnd());
    assert.deepEqual(events, [
      ['submit', 'one'], ['place', 'one'], ['end', 'completed'],
      ['submit', 'two'], ['place', 'two'], ['end', 'completed'],
    ]);
    for (const result of results) assert.deepEqual(result, { status: 'completed' });
    assert.equal(session.state, 'idle');
    assert.deepEqual(await read(), {
      prompts: ['one', 'two'], placed: ['one', 'two'], pending: [], turns: ['completed', 'completed'], recovery: false,
    });
  });

  test('close during placement drains the owed result without accepting a late success', async (t) => {
    const { session, blocked, release, events } = await observe(t, make(t));
    await session.send('one');
    const owed = session.turnEnd();
    await blocked(owed);
    const closing = session.close();
    const repeated = session.close();
    assert.equal(session.port('trace'), undefined);
    const denied = assert.rejects(session.send('after close'), /session is closed/);
    release();
    await Promise.all([closing, repeated, denied]);
    assert.deepEqual(await owed, { status: 'interrupted' });
    assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
    assert.equal(session.port('trace'), undefined);
    await assert.rejects(session.send('late'), /session is closed/);
    assert.deepEqual(events, [['submit', 'one'], ['place', 'one'], ['end', 'interrupted']]);
  });

  test('recover drives a stopped submission once without a second send', async (t) => {
    const { session, blocked, release, events, read } = await observe(t, make(t), submission);
    const sending = session.send('one');
    await blocked(sending);
    await session.interrupt();
    release();
    await sending;
    assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
    assert.equal(session.state, 'open_turn');
    assert.deepEqual(await read(), {
      prompts: ['one'], placed: [], pending: ['one'], turns: [], recovery: false,
    });
    await session.recover();
    assert.deepEqual(await session.turnEnd(), { status: 'completed' });
    assert.equal(session.state, 'idle');
    assert.deepEqual(events, [
      ['submit', 'one'], ['end', 'interrupted'], ['place', 'one'], ['end', 'completed'],
    ]);
    assert.deepEqual(await read(), {
      prompts: ['one'], placed: ['one'], pending: [], turns: ['completed'], recovery: false,
    });
  });
}

// ACP shares the placement gate and public states but has no host port.
export { observe, phases };
