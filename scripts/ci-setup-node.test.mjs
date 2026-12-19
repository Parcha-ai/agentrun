// ci.yml's test shards set Node up in two bounded tries: a stalled download from actions/node-versions otherwise runs on
// until the job's 30-minute cap and the shard is cancelled.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));

for (const name of ['test', 'test-lean']) {
  test(`${name}: a first setup-node bounded in time, then a second only when the first did not succeed`, () => {
    const job = workflow.jobs[name];
    const steps = job.steps.filter(step => /^actions\/setup-node@/.test(step.uses ?? ''));
    assert.equal(steps.length, 2);
    const [first, second] = steps;
    assert.equal(first.id, 'node');
    assert.equal(first['continue-on-error'], true, 'a failed or timed-out first try does not end the job');
    assert.ok(first['timeout-minutes'] > 0 && first['timeout-minutes'] <= 5, `first try bounded, not ${first['timeout-minutes']} min`);
    assert.ok(first['timeout-minutes'] * 2 < job['timeout-minutes'], 'both tries end well before the job does');
    assert.equal(second.if, "steps.node.outcome != 'success'");
    assert.equal(second['continue-on-error'], undefined, 'a second failure fails the job');
    assert.deepEqual(second.with, first.with, 'the same Node and cache');
    assert.equal(second.uses, first.uses);
    const at = step => job.steps.indexOf(step);
    assert.equal(at(second), at(first) + 1);
    assert.ok(job.steps.slice(0, at(first)).every(step => !step.run), 'nothing runs before Node is set up');
  });
}
