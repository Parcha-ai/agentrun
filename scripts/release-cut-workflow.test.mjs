// release-cut.yml: the release commit is made and tagged in the run's own checkout, the gate's checks run on that local tag, and
// only then are the commit and the tag created on GitHub and the release dispatched. The cut itself is release-cut.mjs
// (release-cut.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { PUBLISH_STEPS, UPLOAD_JOBS } from './release-cut.mjs';

const workflow = parse(readFileSync(new URL('../.github/workflows/release-cut.yml', import.meta.url), 'utf8'));
const release = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));

test('every push to main runs it, as a dispatch can, at most one at a time, with no permission but its own job\'s', () => {
  assert.deepEqual(Object.keys(workflow.on), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push, { branches: ['main'] }, 'main only: no tag, no other branch, no path filter');
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.sha, { description: workflow.on.workflow_dispatch.inputs.sha.description, required: false, type: 'string', default: '' });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, { group: 'release-cut', 'cancel-in-progress': false });
  assert.deepEqual(Object.keys(workflow.jobs), ['cut']);
  const { cut } = workflow.jobs;
  assert.equal(cut.if, release.jobs.gate.if, 'where the release runs, and nowhere else');
  assert.deepEqual(cut.permissions, { contents: 'write', actions: 'write', deployments: 'read' }, 'deployments: read, so the wait sees an upload job waiting at the npm-release approval that GitHub reports as queued');
  assert.equal(cut.environment, undefined, 'it publishes nothing: the release run asks for the approval');
});

test('the commit is cut and tagged here, checked at the local tag, and only then created on GitHub', () => {
  const { steps } = workflow.jobs.cut;
  for (const step of steps.filter(step => step.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned by commit`);
  assert.deepEqual(steps[0].with, { ref: 'main', 'fetch-depth': 0, 'persist-credentials': false });
  const at = pattern => steps.findIndex(step => pattern.test(step.run ?? ''));
  const sha = at(/\[\[ "\$sha" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  const cut = at(/^node scripts\/release-cut\.mjs --sha "\$SHA" >> "\$GITHUB_OUTPUT"$/);
  const checkout = at(/^git checkout -q --detach "\$RELEASE_TAG"$/);
  const version = at(/^node scripts\/release-version\.mjs --tag "\$RELEASE_TAG"$/);
  const gated = at(/^node scripts\/release-gated-cut\.mjs --tag "\$RELEASE_TAG" --cut "\$SHA"$/);
  const publish = at(/^node scripts\/release-cut\.mjs --publish --tag "\$RELEASE_TAG"$/);
  assert.ok(sha >= 0 && sha < cut && cut < checkout && checkout < version && checkout < gated && version < publish && gated < publish, 'pick, cut, check, then create');
  assert.equal(publish, steps.length - 1, 'the last step');
  assert.match(steps[sha].run, /\$\{INPUT_SHA:-\$GITHUB_SHA\}/, 'the pushed commit, or main\'s head on a dispatch with no input');
  assert.equal(steps[sha].env.INPUT_SHA, '${{ inputs.sha }}', 'the input reaches the shell through env only');
  assert.equal(steps[cut].id, 'cut');
  assert.equal(steps[cut].env.GH_TOKEN, '${{ github.token }}', 'it reads main and the merge queue run');
  for (const index of [cut, gated]) assert.equal(steps[index].env.SHA, '${{ steps.proven.outputs.sha }}');
  for (const index of [checkout, version, gated, publish]) assert.equal(steps[index].env.RELEASE_TAG, '${{ steps.cut.outputs.tag }}');
  for (const index of [version, publish]) assert.equal(steps[index].env.GH_TOKEN, '${{ github.token }}');
  assert.equal(steps[cut].if, undefined);
  for (const index of [checkout, version, gated, publish]) assert.equal(steps[index].if, "steps.cut.outputs.skip != 'true'", 'a commit with nothing to release tags nothing');
});

// beta.86 and beta.88 were tagged and dispatched while a release ran; the next dispatch cancelled each pending run (one pending run per
// concurrency group), and their tags name versions npm never got. Nothing is created until every release run has started its uploads.
test('the wait for releases that have not started their uploads runs on main\'s checkout, before the tag is checked out and long before anything is created', () => {
  const { steps } = workflow.jobs.cut;
  const at = pattern => steps.findIndex(step => pattern.test(step.run ?? ''));
  const cut = at(/^node scripts\/release-cut\.mjs --sha /);
  const waiting = at(/^node scripts\/release-cut\.mjs --wait-for-release$/);
  const checkout = at(/^git checkout -q --detach "\$RELEASE_TAG"$/);
  const publish = at(/^node scripts\/release-cut\.mjs --publish --tag "\$RELEASE_TAG"$/);
  assert.ok(cut >= 0 && waiting === cut + 1 && checkout === waiting + 1 && checkout < publish, 'after the cut, before the checkout moves to the tag (an older main commit\'s tag has an older script)');
  assert.equal(steps[waiting].if, "steps.cut.outputs.skip != 'true'", 'nothing to release waits for nothing');
  assert.equal(steps[waiting].env.GH_TOKEN, '${{ github.token }}', 'it reads the release runs');
  assert.ok(workflow.jobs.cut['timeout-minutes'] >= 15 + 40, 'the cut and the 40-minute wait fit in the job');
});

// The run holds no group: pypi and box each hold their own, the groups the cut's wait protects, and the verify job waits for older
// uploads. publish holds none: a newer release's publish overlaps an older one's launcher wait, and keeps its order by the runs' steps.
test('release.yml locks pypi and box, one group each, and nothing else; publish orders its launcher by the older runs\' steps', () => {
  assert.equal(release.concurrency, undefined, 'no run-wide group: the jobs after the uploads hold nothing');
  const groups = Object.fromEntries(Object.entries(release.jobs).filter(([, job]) => job.concurrency).map(([name, job]) => [name, job.concurrency]));
  assert.deepEqual(groups, {
    pypi: { group: 'pypi-beta-release', 'cancel-in-progress': false, queue: 'max' },
    box: { group: 'box-beta-release', 'cancel-in-progress': false, queue: 'max' },
  });
  assert.deepEqual(['publish', ...Object.keys(groups)], UPLOAD_JOBS, 'the jobs the cut and the verify job read');
  for (const name of UPLOAD_JOBS) assert.equal(release.jobs[name].environment, 'npm-release', `${name} is under the approval`);
  const publish = release.jobs.publish;
  const names = publish.steps.map(step => step.name);
  const [packagesAt, launcherAt] = [names.indexOf(PUBLISH_STEPS.packages), names.indexOf(PUBLISH_STEPS.launcher)];
  assert.ok(packagesAt > 0 && launcherAt === packagesAt + 1, 'the steps the verify job and the launcher wait read, by those names, in that order');
  const launcher = publish.steps[launcherAt];
  const order = ['verify-published.mjs --package "$1" --pins --self', 'release-cut.mjs --wait-for-older-launchers --tag "$(cat "$dir/tag")"', 'npm dist-tag add "$spec" "$tag"'].map(part => launcher.run.indexOf(part));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], 'the launcher waits for its pins and itself, then for the older launchers, then its tag moves');
  assert.equal(launcher.env.GH_TOKEN, '${{ github.token }}', 'it reads the release runs');
  assert.equal(publish.permissions.actions, 'read', 'and their jobs');
  assert.equal(publish.permissions.deployments, 'read', 'and the npm-release deployments of publish jobs not started');
  assert.match(publish.steps[launcherAt + 1].run, /publish-dist-tag\.mjs --package "\$package" --tag latest --read-back/, 'then reads latest back');
  assert.ok(publish['timeout-minutes'] >= 20 + 40 + 20 + 5, 'the pins, the older launchers, the verification and the read-back fit in the job');
  const { steps, permissions } = release.jobs.verify;
  const last = steps.at(-1);
  assert.equal(last.run, 'node scripts/release-cut.mjs --wait-for-uploads', 'the last step, after the archives are kept');
  assert.equal(last.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(permissions.actions, 'read', 'it reads the release runs and their jobs');
  assert.equal(permissions.deployments, 'read', 'and the npm-release deployments of upload jobs not started');
  assert.ok(release.jobs.verify['timeout-minutes'] >= 30 + 40, 'the build and the 40-minute wait fit in the job');
});
