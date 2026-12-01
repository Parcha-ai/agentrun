// release-tag.yml: a release pull request's merge is tagged and its release dispatched, only after the gate's own checks pass
// at a tag that exists only in the job's checkout. The decision itself is release-autotag.mjs (release-autotag.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/release-tag.yml', import.meta.url), 'utf8'));
const release = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));

test('it runs on pushes to main alone, one at a time, with no permission but its own job\'s', () => {
  assert.deepEqual(workflow.on, { push: { branches: ['main'] } });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, { group: 'release-tag', 'cancel-in-progress': false });
  const { tag } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.jobs), ['tag']);
  assert.equal(tag.if, release.jobs.gate.if, 'where the release runs, and nowhere else');
  assert.deepEqual(tag.permissions, { contents: 'write', actions: 'write', 'pull-requests': 'read' });
  assert.equal(tag.environment, undefined, 'it publishes nothing: the release run asks for the approval');
});

test('the tag is created, and the release dispatched, only after the gate\'s checks pass at a tag that is only local', () => {
  const { steps } = workflow.jobs.tag;
  for (const step of steps.filter(step => step.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned by commit`);
  const checkout = steps[0];
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
  const at = pattern => steps.findIndex(step => pattern.test(step.run ?? ''));
  const decide = at(/^node scripts\/release-autotag\.mjs "\$GITHUB_SHA" >> "\$GITHUB_OUTPUT"$/);
  const local = at(/^git tag "\$RELEASE_TAG" "\$GITHUB_SHA"$/);
  const version = at(/^node scripts\/release-version\.mjs --tag "\$RELEASE_TAG"$/);
  const gated = at(/^node scripts\/release-gated-cut\.mjs --tag "\$RELEASE_TAG"$/);
  const create = at(/gh api "repos\/\$GH_REPO\/git\/refs" -f "ref=refs\/tags\/\$RELEASE_TAG" -f "sha=\$GITHUB_SHA"/);
  assert.equal(steps[decide].id, 'release');
  assert.ok(decide < local && local < version && local < gated && version < create && gated < create, 'decide, tag here, check, then create');
  for (const index of [local, version, gated, create]) {
    assert.equal(steps[index].if, "steps.release.outputs.tag != ''", `${steps[index].name} runs only for a release`);
    assert.equal(steps[index].env.RELEASE_TAG, '${{ steps.release.outputs.tag }}');
  }
  for (const index of [version, gated, create]) assert.equal(steps[index].env.GH_TOKEN, '${{ github.token }}');
  const { run } = steps[create];
  assert.match(run, /^set -euo pipefail\n/);
  assert.ok(run.indexOf('git/refs') < run.indexOf('gh workflow run release.yml --ref "$RELEASE_TAG" -f "tag=$RELEASE_TAG"'), 'the tag exists before the release is dispatched at it');
  assert.equal(create, steps.length - 1, 'the last step');
  // The release run's own gate still checks everything again at the tag.
  assert.deepEqual(Object.keys(release.on), ['workflow_dispatch']);
});
