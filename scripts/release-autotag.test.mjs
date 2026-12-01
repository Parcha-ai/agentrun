import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseTag } from './release-autotag.mjs';

const exec = promisify(execFile);
const tags = ['v0.1.0-beta.80', 'v0.1.0-beta.81'];

test('a release pull request\'s merge is tagged at its new version, and nothing else is', () => {
  assert.equal(releaseTag({ version: '0.1.0-beta.82', previous: '0.1.0-beta.81', tags }), 'v0.1.0-beta.82');
  assert.equal(releaseTag({ version: '0.1.0-beta.82', previous: undefined, tags }), 'v0.1.0-beta.82', 'a parent without a root manifest');
  assert.equal(releaseTag({ version: '0.1.0-beta.81', previous: '0.1.0-beta.81', tags }), null, 'an ordinary merge: the version did not move');
  assert.equal(releaseTag({ version: '0.1.0-beta.81', previous: '0.1.0-beta.80', tags }), null, 'a version a tag already names');
  assert.equal(releaseTag({ version: '0.1.0', previous: '0.1.0-beta.81', tags }), null, 'not a beta version: a person tags it');
  assert.equal(releaseTag({ version: '0.1.0-beta.82-rc', previous: '0.1.0-beta.81', tags }), null);
  assert.equal(releaseTag({ version: undefined, previous: '0.1.0-beta.81', tags }), null);
  assert.equal(releaseTag({ version: 82, previous: '0.1.0-beta.81', tags }), null);
  assert.throws(() => releaseTag({ version: '0.1.0-beta.82', previous: '0.1.0-beta.81', tags: undefined }), /tags could not be read/);
});

test('the command reads the commit and its first parent from git and prints the tag for GITHUB_OUTPUT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-autotag-'));
  const script = new URL('./release-autotag.mjs', import.meta.url).pathname;
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (...args) => exec('git', args, { cwd: dir, env });
  const commit = async (version, message) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'root', version }));
    await git('add', 'package.json');
    await git('commit', '-q', '--allow-empty', '-m', message);
    return (await git('rev-parse', 'HEAD')).stdout.trim();
  };
  const run = sha => exec('node', [script, sha], { cwd: dir, env }).then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout, stderr: error.stderr }));
  try {
    await git('init', '-q', '-b', 'main');
    const first = await commit('0.1.0-beta.81', 'first');
    await git('tag', 'v0.1.0-beta.81');
    const fix = await commit('0.1.0-beta.81', 'a fix');
    const bump = await commit('0.1.0-beta.82', 'release: 0.1.0-beta.82');
    assert.deepEqual(await run(bump), { status: 0, stdout: 'tag=v0.1.0-beta.82\n', stderr: `${bump} moves the version to 0.1.0-beta.82: tag v0.1.0-beta.82\n` });
    assert.equal((await run(fix)).stdout, '', 'an ordinary merge prints nothing');
    assert.equal((await run(fix)).status, 0);
    assert.equal((await run(first)).stdout, '', 'a version a tag names');
    await git('tag', 'v0.1.0-beta.82', bump);
    assert.equal((await run(bump)).stdout, '', 'tagged already: a re-run tags nothing');
    const bad = await run('main');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not a commit sha/);
    assert.equal((await run('f'.repeat(40))).status, 1, 'a commit git does not have');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
