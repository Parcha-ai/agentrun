// ci.yml's sharded jobs set Node up in two bounded tries: a stalled download from actions/node-versions otherwise runs on
// until the job's cap and the shard is cancelled.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const shardMinutes = Number(/limit\('CI_SHARD_TIMEOUT_MS', (\d+) \* 60_000\)/.exec(readFileSync(new URL('./ci-shard.mjs', import.meta.url), 'utf8'))?.[1]);

const setups = (job) => job.steps.filter(step => /^actions\/setup-node@/.test(step.uses ?? ''));

for (const name of ['test', 'test-lean', 'serve-postgres']) {
  test(`${name}: a first setup-node bounded in time, then a second, also bounded, only when the first did not succeed`, () => {
    const job = workflow.jobs[name];
    const steps = setups(job);
    assert.equal(steps.length, 2);
    const [first, second] = steps;
    assert.equal(first.id, 'node');
    assert.equal(first['continue-on-error'], true, 'a failed or timed-out first try does not end the job');
    assert.equal(second.if, "steps.node.outcome != 'success'");
    assert.equal(second['continue-on-error'], undefined, 'a second failure fails the job');
    for (const [which, step] of [['first', first], ['second', second]]) {
      assert.ok(step['timeout-minutes'] > 0 && step['timeout-minutes'] <= 5, `${which} try bounded, not ${step['timeout-minutes']} min`);
    }
    assert.deepEqual(second.with, first.with, 'the same Node and cache');
    assert.equal(second.uses, first.uses);
    const at = step => job.steps.indexOf(step);
    assert.equal(at(second), at(first) + 1);
  });
}

test("a test shard's own limit still ends it before the job's, after two stalled tries at setting Node up", () => {
  assert.ok(shardMinutes > 0, 'scripts/ci-shard.mjs names its limit');
  // The steps before the shard take up to 3 min (scripts/ci-shard.mjs); 3 more are left for its error lines and cleanup.
  for (const name of ['test', 'test-lean']) {
    const job = workflow.jobs[name];
    const tries = setups(job).reduce((sum, step) => sum + step['timeout-minutes'], 0);
    assert.ok(3 + tries + shardMinutes + 3 <= job['timeout-minutes'], `${name}: 3 + ${tries} + ${shardMinutes} + 3 > ${job['timeout-minutes']}`);
  }
  const pg = workflow.jobs['serve-postgres'];
  const pgTries = setups(pg).reduce((sum, step) => sum + step['timeout-minutes'], 0);
  assert.ok(pg['timeout-minutes'] - pgTries >= 30, 'serve-postgres keeps the 30 min it had for the rest');
});
