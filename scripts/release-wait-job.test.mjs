import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobState, waitForJob, WAIT_BUDGET_MS } from './release-wait-job.mjs';

const job = (status, conclusion = null, name = 'prepare', id = 11) => ({ id, name, status, conclusion });

test('prepare is done only once it completed, and passes only on success', () => {
  assert.deepEqual(jobState({ jobs: [job('completed', 'success')] }, 'prepare'), { done: true, pass: true, line: 'prepare (job 11) succeeded' });
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', null]) {
    const state = jobState({ jobs: [job('completed', conclusion)] }, 'prepare');
    assert.equal(state.done, true);
    assert.equal(state.pass, false, String(conclusion));
  }
  assert.equal(jobState({ jobs: [job('in_progress')] }, 'prepare').done, false);
  assert.equal(jobState({ jobs: [job('queued')] }, 'prepare').done, false);
  assert.equal(jobState({ jobs: [job('completed', 'success', 'gate')] }, 'prepare').done, false, 'another job\'s success is not prepare\'s');
  assert.equal(jobState({ jobs: [job('completed', 'success', 'prepare (x)')] }, 'prepare').done, false, 'nor a job whose name only starts with it');
  assert.equal(jobState({ message: 'Not Found' }, 'prepare').done, false);
  assert.deepEqual(jobState({ jobs: [job('completed', 'success'), job('completed', 'success', 'prepare', 12)] }, 'prepare'), { done: true, pass: false, line: '2 jobs named prepare in this run: 11, 12' });
});

test('the wait reads this run\'s latest jobs until prepare finishes, and gives up closed when the budget runs out', async () => {
  const calls = [];
  let clock = 0;
  const answers = sequence => async url => { calls.push(String(url)); const next = sequence.shift(); return { ok: true, json: async () => next }; };
  const base = { repository: 'o/r', runId: '42', name: 'prepare', token: 't', now: () => clock, wait: async ms => { clock += ms; } };
  const lines = [];
  const state = await waitForJob({ ...base, log: line => lines.push(line), fetchImpl: answers([{ jobs: [] }, { jobs: [job('in_progress')] }, { jobs: [job('in_progress')] }, { jobs: [job('completed', 'success')] }]) });
  assert.deepEqual(state, { done: true, pass: true, line: 'prepare (job 11) succeeded' });
  assert.equal(calls.length, 4);
  assert.match(calls[0], /^https:\/\/api\.github\.com\/repos\/o\/r\/actions\/runs\/42\/jobs\?filter=latest&per_page=100$/);
  assert.deepEqual(lines, ['prepare is not listed yet', 'prepare is in_progress', 'prepare (job 11) succeeded'], 'each change once');

  clock = 0;
  const red = await waitForJob({ ...base, fetchImpl: answers([{ jobs: [job('completed', 'failure')] }]) });
  assert.equal(red.pass, false);
  assert.match(red.line, /concluded failure/);

  clock = 0;
  const never = await waitForJob({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({ jobs: [job('queued')] }) }) });
  assert.equal(never.pass, false);
  assert.match(never.line, /did not finish within 60 minutes \(last: prepare is queued\)/);
  assert.ok(clock >= WAIT_BUDGET_MS && clock < WAIT_BUDGET_MS + 60_000, `waited ${clock} ms`);

  await assert.rejects(waitForJob({ ...base, fetchImpl: async () => ({ ok: false, status: 502 }) }), /GitHub answered 502/, 'an API that keeps failing stops publish');
  await assert.rejects(waitForJob({ ...base, runId: 'x' }), /usage/);
  await assert.rejects(waitForJob({ ...base, name: '' }), /usage/);
});
