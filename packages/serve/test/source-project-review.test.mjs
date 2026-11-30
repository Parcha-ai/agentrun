import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeOn } from './store-helpers.mjs';

const receipt = (entryId, status = 'uncertain') => ({ runId: 'run-one', entryId, status, reason: 'project_capture_failed' });
test('review acknowledges only the exact failed receipt; a later failure needs a new review', async t => {
  const { unresolvedProjects, acknowledgeProjects } = await import('../dist/source-sync/checkpoint-gate.js');
  const { store } = await storeOn(t); let rows = [receipt(4)]; const read = async () => rows;
  assert.equal((await unresolvedProjects(store, 'agent', read)).length, 1);
  await acknowledgeProjects(store, 'agent', [{ run_id: 'run-one', entry_id: 4 }], read);
  assert.deepEqual(await unresolvedProjects(store, 'agent', read), []);
  rows = [...rows, receipt(9)];
  assert.deepEqual((await unresolvedProjects(store, 'agent', read)).map(row => row.entry_id), [9]);
  await assert.rejects(acknowledgeProjects(store, 'agent', [{ run_id: 'run-one', entry_id: 4 }], read), error => error.code === 'precondition_failed');
  assert.equal((await unresolvedProjects(store, 'agent', read)).length, 1);
});
test('pending publication cannot be discarded, and unrelated agents do not inherit acknowledgment', async t => {
  const { unresolvedProjects, acknowledgeProjects } = await import('../dist/source-sync/checkpoint-gate.js');
  const { store } = await storeOn(t); let rows = [receipt(2, 'pending')]; const read = async () => rows;
  await assert.rejects(acknowledgeProjects(store, 'agent', [{ run_id: 'run-one', entry_id: 2 }], read), error => error.code === 'precondition_failed');
  rows = [receipt(2, 'conflict')];
  await acknowledgeProjects(store, 'agent', [{ run_id: 'run-one', entry_id: 2 }], read);
  assert.equal((await unresolvedProjects(store, 'another-agent', read)).length, 1);
  rows = [receipt(2, 'published')];
  assert.deepEqual(await unresolvedProjects(store, 'another-agent', read), []);
});

test('a missing terminal checkpoint is reviewed by its actual attempt, never by an invented or older entry', async t => {
  const { unresolvedProjects, acknowledgeProjects } = await import('../dist/source-sync/checkpoint-gate.js');
  const { store } = await storeOn(t);
  let rows = [receipt(4, 'published'), { ...receipt(null), attemptEpoch: 3 }];
  const read = async () => rows;
  const selected = { run_id: 'run-one', entry_id: null, attempt_epoch: 3 };
  assert.deepEqual(await unresolvedProjects(store, 'agent', read), [{ ...selected, status: 'uncertain', reason: 'project_capture_failed' }]);
  for (const invalid of [{ run_id: 'run-one', entry_id: null }, { ...selected, entry_id: 4 }, { ...selected, attempt_epoch: 0 }])
    await assert.rejects(acknowledgeProjects(store, 'agent', [invalid], read), error => error.code === 'input_invalid');
  await assert.rejects(acknowledgeProjects(store, 'agent', [{ run_id: 'run-one', entry_id: 4 }], read), error => error.code === 'precondition_failed');
  await acknowledgeProjects(store, 'agent', [selected], read);
  assert.deepEqual(await unresolvedProjects(store, 'agent', read), []);
  rows = [receipt(4, 'published'), { ...receipt(null), attemptEpoch: 5 }];
  assert.equal((await unresolvedProjects(store, 'agent', read))[0].attempt_epoch, 5);
  await assert.rejects(acknowledgeProjects(store, 'agent', [selected], read), error => error.code === 'precondition_failed');
  await acknowledgeProjects(store, 'agent', [{ ...selected, attempt_epoch: 5 }], read);
  rows = [receipt(9, 'uncertain')];
  assert.equal((await unresolvedProjects(store, 'agent', read))[0].entry_id, 9, 'a later actual end still needs its own review');
});

// Guarded customer review uses actual committed receipts and independent store handles.
async function guardedFixture(t, { savedCheckpoint = false, paused = false } = {}) {
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  const { commitWrites } = await import('@earendil-works/pi-durable/testing');
  const opened = await storeOn(t), { store } = opened;
  let binding = { id: 'a'.repeat(64), snapshot: 'b'.repeat(64), project: 'b'.repeat(64), configuration: 'c'.repeat(64) };
  await store.agents.create({ id: 'review-agent', name: 'Review' }, { id: 'base', kind: 'agentic', body: { instructions: 'Keep policy.', sourceSync: binding } });
  await store.settings.put('source-sync.agent.review-agent', { version: 1, id: binding.id, agent_id: 'review-agent', enabled: true, snapshot: binding.snapshot, generation: 'grant', sequence: 1 });
  async function ended(id, checkpoint) {
    const revisionId = (await store.agents.get('review-agent')).currentRevision;
    await store.runs.create({ id, agentId: 'review-agent', revisionId }, { body: { input: { content: 'Read only.' }, title: 'Read', place: { mode: 'runner' }, source_project: { version: 1, sourceId: binding.id, baselineRevision: revisionId, digest: binding.project, receipt: 'd'.repeat(64) } } });
    const claim = await store.claim(id, 'review-runner', { leaseMs: 60000 }), journal = store.journal(claim);
    await commitWrites(journal, [{ type: 'conversation', value: { id: 1 } }], BACKGROUND_CONTEXT);
    const entry = await journal.mintId(); journal.stage({ run: { state: 'ended' }, effect: entry });
    await commitWrites(journal, [{ type: 'entry', value: { id: entry, conversationId: 1, kind: 'agentrun.end', data: { state: 'ended', projectCheckpoint: checkpoint ?? { version: 1, status: 'uncertain', sourceId: binding.id, runId: id, epoch: 1, reason: 'project_not_settled' } } } }], BACKGROUND_CONTEXT);
    await journal.close(); return { run_id: id, entry_id: entry };
  }
  if (savedCheckpoint) {
    const { projectCandidate, reconcileProjectCheckpoints } = await import('../dist/source-sync/checkpoints.js');
    const candidate = projectCandidate({ sourceId: binding.id, runId: 'saved-run', epoch: 1, baselineRevision: 'base', baselineDigest: binding.project, digest: 'e'.repeat(64) });
    await ended('saved-run', candidate);
    assert.equal((await reconcileProjectCheckpoints(store, 'review-agent'))[0].status, 'published');
    binding = (await store.agents.revision(candidate.revision)).body.sourceSync;
    assert.notEqual(binding.project, binding.snapshot);
  }
  if (paused) await store.settings.put('source-sync.agent.review-agent', { ...(await store.settings.get('source-sync.agent.review-agent')), enabled: false });
  const selector = await ended('failed-run');
  const input = { snapshot: binding.snapshot, revision: (await store.agents.get('review-agent')).currentRevision, current_project: binding.project, receipts: [selector], request_id: '11111111-1111-4111-8111-111111111111' };
  return { ...opened, binding, ended, input, read: async () => ({ digest: binding.snapshot, scope: 'setup' }) };
}

for (const state of ['original', 'saved checkpoint', 'paused', 'paused saved checkpoint']) test(`guarded review records an exact lost-response witness for ${state} without publishing or deleting retained checkpoints`, async t => {
  const { guardedProjectReview, projectReviewStatus } = await import('../dist/source-sync/project-review.js');
  const { store, input, read } = await guardedFixture(t, { savedCheckpoint: state.includes('saved checkpoint'), paused: state.includes('paused') });
  const before = await store.runs.projectCheckpoints({ agentId: 'review-agent' });
  assert.equal((await projectReviewStatus(store, 'review-agent')).can_continue, true);
  for (const field of ['snapshot', 'current_project'])
    await assert.rejects(guardedProjectReview(store, 'review-agent', { ...input, [field]: 'f'.repeat(64) }, read), error => error.code === 'precondition_failed');
  await guardedProjectReview(store, 'review-agent', input, read);
  await guardedProjectReview(store, 'review-agent', input, read);
  const view = await projectReviewStatus(store, 'review-agent');
  assert.deepEqual(view.last_review, input); assert.deepEqual(view.receipts, []); assert.equal(view.can_continue, false);
  assert.equal((await store.agents.get('review-agent')).currentRevision, input.revision);
  assert.equal((await store.settings.get('source-sync.agent.review-agent')).enabled, !state.includes('paused'));
  assert.deepEqual(await store.runs.projectCheckpoints({ agentId: 'review-agent' }), before);
});

for (const changed of ['snapshot', 'revision', 'sync-enabled', 'new-receipt', 'pending', 'active']) test(`guarded review refuses ${changed} committed after its review and preserves every acknowledgment`, async t => {
  const { guardedProjectReview } = await import('../dist/source-sync/project-review.js');
  const { store, file, binding, ended, input, read } = await guardedFixture(t);
  const other = (await storeOn(t, { file, role: 'runner' })).store;
  const atomic = store.runs.reviewProject.bind(store.runs);
  store.runs.reviewProject = async value => {
    if (changed === 'snapshot') await other.settings.put('source-sync.agent.review-agent', { ...(await other.settings.get('source-sync.agent.review-agent')), snapshot: 'e'.repeat(64) });
    if (changed === 'sync-enabled') await other.settings.put('source-sync.agent.review-agent', { ...(await other.settings.get('source-sync.agent.review-agent')), enabled: false });
    if (changed === 'revision') await other.agents.addRevision({ agentId: 'review-agent', id: 'new-revision', kind: 'agentic', body: { instructions: 'Owner edit.', sourceSync: binding } });
    if (changed === 'new-receipt') await ended('later-run');
    if (changed === 'pending') {
      const { projectCandidate } = await import('../dist/source-sync/checkpoints.js');
      await ended('pending-run', projectCandidate({ sourceId: binding.id, runId: 'pending-run', epoch: 1, baselineRevision: 'base', baselineDigest: binding.project, digest: 'e'.repeat(64) }));
    }
    if (changed === 'active') await other.runs.create({ id: 'active-run', agentId: 'review-agent', revisionId: 'base' });
    return atomic(value);
  };
  await assert.rejects(guardedProjectReview(store, 'review-agent', input, read), error => error.code === 'precondition_failed');
  assert.equal(await store.settings.get('source-sync.project-review.review-agent'), undefined);
  const { unresolvedProjects } = await import('../dist/source-sync/checkpoint-gate.js');
  assert.ok((await unresolvedProjects(store, 'review-agent')).some(row => row.run_id === 'failed-run'));
});

// Instrument only the database boundary to hold a real transaction after it obtains the agent row lock.
// Both independent handles still execute their actual SQL, lock ordering, commit and rollback.
async function holdAgent(t) {
  const { onPostgres } = await import('./store-target.mjs');
  const { Connection } = await import('../dist/store/sqlite/connection.js');
  const { PgConnection } = await import('../dist/store/postgres/connection.js');
  const entered = Promise.withResolvers(), resumed = Promise.withResolvers(), attempted = Promise.withResolvers();
  const prototype = onPostgres ? PgConnection.prototype : Connection.prototype, original = prototype.transaction;
  let held = false;
  t.mock.method(prototype, 'transaction', function (callback, options) {
    if (held) attempted.resolve();
    return original.call(this, tx => callback(new Proxy(tx, { get(target, name) {
      const method = Reflect.get(target, name);
      if (typeof method !== 'function') return method;
      return async (...args) => {
        const result = await method.apply(target, args);
        if (!held && name === 'get' && args[0].startsWith('SELECT current_revision,') && args[1] === 'review-agent') {
          held = true; entered.resolve(); await resumed.promise;
        }
        return result;
      };
    } })), options);
  });
  t.after(() => resumed.resolve());
  return { entered: entered.promise, attempted: attempted.promise, release: () => resumed.resolve() };
}
for (const writer of ['admission', 'checkpoint publication']) test(`guarded review waits for concurrent ${writer} and then refuses its stale observation`, { timeout: 15000 }, async t => {
  const { guardedProjectReview } = await import('../dist/source-sync/project-review.js');
  const { projectCandidate, reconcileProjectCheckpoints } = await import('../dist/source-sync/checkpoints.js');
  const { store, file, binding, ended, input, read } = await guardedFixture(t);
  const other = (await storeOn(t, { file, role: 'runner' })).store, atomic = store.runs.reviewProject.bind(store.runs);
  let candidate;
  store.runs.reviewProject = async value => {
    if (writer === 'checkpoint publication') {
      candidate = projectCandidate({ sourceId: binding.id, runId: 'new-checkpoint', epoch: 1, baselineRevision: 'base', baselineDigest: binding.project, digest: 'e'.repeat(64) });
      await ended('new-checkpoint', candidate);
    }
    const hold = await holdAgent(t);
    const writing = writer === 'admission' ? other.runs.create({ id: 'concurrent-start', agentId: 'review-agent', revisionId: 'base', expectedCurrent: 'base' })
      : reconcileProjectCheckpoints(other, 'review-agent');
    await hold.entered;
    const result = atomic(value).then(() => ({ ok: true }), error => ({ error }));
    await hold.attempted; hold.release(); await writing;
    const settled = await result;
    if (settled.error) throw settled.error;
    assert.fail('The review must refuse a changed locked observation.');
  };
  await assert.rejects(guardedProjectReview(store, 'review-agent', input, read), error => error.code === 'precondition_failed');
  assert.equal(await store.settings.get('source-sync.project-review.review-agent'), undefined);
  if (writer === 'admission') assert.equal((await store.runs.get('concurrent-start')).state, 'queued');
  else assert.equal((await store.agents.get('review-agent')).currentRevision, candidate.revision);
});
