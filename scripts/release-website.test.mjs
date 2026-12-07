import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { importBranch, importTag, openImport } from './release-website.mjs';

const exec = promisify(execFile);
const git = (cwd, ...args) => exec('git', ['-c', 'gc.auto=0', ...args], { cwd }).then(out => out.stdout.trim());
const tag = 'v0.1.0-beta.44';

/** A website checkout of main with a bare repository as its origin, as actions/checkout leaves it, and `change` applied to its tree. */
async function website(t, change) {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-release-website-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'website');
  await exec('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  await exec('git', ['init', '-q', '-b', 'main', work]);
  await writeFile(join(work, 'release.json'), '{"tag":"v0.1.0-beta.43"}\n');
  await git(work, 'add', '-A');
  await git(work, '-c', 'user.name=someone', '-c', 'user.email=someone@example.com', 'commit', '-q', '-m', 'start');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-q', 'origin', 'main');
  if (change) await change(work, origin);
  return { work, origin };
}

/** A fake GitHub API: answers by method and path (query included), records every call. A list of answers is given out in turn, the last one kept. */
function github(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const { pathname, search } = new URL(url);
    calls.push({ method, path: pathname + search, body: init.body === undefined ? undefined : JSON.parse(init.body), auth: init.headers?.authorization });
    const route = routes[`${method} ${pathname}${search}`];
    if (route === undefined) throw new Error(`unexpected ${method} ${pathname}${search}`);
    const [status, body] = typeof route[0] === 'number' ? route : route.length > 1 ? route.shift() : route[0];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetchImpl };
}

const open = '/repos/Parcha-ai/agentrun-website/pulls?state=open&base=main&per_page=100&page=1';
const bot = 'agentrun-website-import[bot]';
/** An open pull request as GitHub lists it: an import of `tag` unless `ref` says otherwise. */
const pull = (number, tag, { user = bot, ref = `release/${tag}-content`, repo = 'Parcha-ai/agentrun-website' } = {}) => ({
  number, html_url: `https://github.com/Parcha-ai/agentrun-website/pull/${number}`, user: { login: user }, head: { ref, repo: { full_name: repo } }, base: { ref: 'main' },
});
const commit = (author, committer = author) => ({ author: { login: author }, committer: { login: committer } });
const routes = (more = {}) => ({
  [`GET ${open}`]: [200, []],
  'GET /users/agentrun-website-import%5Bbot%5D': [200, { id: 4242, login: 'agentrun-website-import[bot]' }],
  'POST /repos/Parcha-ai/agentrun-website/pulls': [201, { html_url: 'https://github.com/Parcha-ai/agentrun-website/pull/70', number: 70 }],
  ...more,
});
const run = (work, fetchImpl) => openImport({ tag, dir: work, token: 'app-token', appSlug: 'agentrun-website-import', wait: async () => {}, fetchImpl });

test('the import\'s branch is named for the tag', () => {
  assert.equal(importBranch('v0.1.0-beta.44'), 'release/v0.1.0-beta.44-content');
  assert.throws(() => importBranch('main'), /not a release tag/);
  assert.throws(() => importBranch('v0.1.0-beta.44; rm'), /not a release tag/);
});

test('an open pull request is an import when it is release/<tag>-content in the website itself, against main', () => {
  assert.equal(importTag(pull(1, 'v0.1.0-beta.9')), 'v0.1.0-beta.9');
  assert.equal(importTag(pull(1, 'v0.1.0-beta.9', { ref: 'release/main-content' })), undefined);
  assert.equal(importTag(pull(1, 'v0.1.0-beta.9', { ref: 'fix/release/v0.1.0-beta.9-content' })), undefined);
  assert.equal(importTag(pull(1, 'v0.1.0-beta.9', { repo: 'someone/agentrun-website' })), undefined, 'not from a fork');
  assert.equal(importTag({ ...pull(1, 'v0.1.0-beta.9'), base: { ref: 'next' } }), undefined);
});

test('a website that already has the tag (nothing changed) is a notice, and nothing is pushed or opened', async (t) => {
  const { work, origin } = await website(t);
  const fake = github(routes());
  assert.equal(await run(work, fake.fetchImpl), `::notice::website already has ${tag}`);
  assert.deepEqual(fake.calls, []);
  assert.equal(await git(origin, 'branch', '--list', 'release/*'), '');
});

test('a changed import is committed as the App\'s bot on release/<tag>-content, pushed, and opened as a pull request to main', async (t) => {
  const { work, origin } = await website(t, async work => {
    await writeFile(join(work, 'release.json'), '{"tag":"v0.1.0-beta.44"}\n');
    await writeFile(join(work, 'new-page.md'), '# New\n');
  });
  const fake = github(routes());
  const line = await run(work, fake.fetchImpl);
  assert.equal(line, `Opened https://github.com/Parcha-ai/agentrun-website/pull/70: content: import AgentRun ${tag}`);
  const head = await git(origin, 'rev-parse', 'refs/heads/release/v0.1.0-beta.44-content');
  assert.equal(await git(origin, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', head), 'agentrun-website-import[bot] <4242+agentrun-website-import[bot]@users.noreply.github.com>|agentrun-website-import[bot] <4242+agentrun-website-import[bot]@users.noreply.github.com>|content: import AgentRun v0.1.0-beta.44');
  assert.equal(await git(origin, 'show', `${head}:new-page.md`), '# New', 'untracked files are imported too');
  assert.equal(await git(origin, 'rev-parse', `${head}^`), await git(origin, 'rev-parse', 'refs/heads/main'), 'one commit on main');
  const post = fake.calls.find(call => call.method === 'POST');
  assert.equal(post.auth, 'Bearer app-token');
  assert.equal(post.body.title, `content: import AgentRun ${tag}`);
  assert.equal(post.body.head, 'release/v0.1.0-beta.44-content');
  assert.equal(post.body.base, 'main');
  assert.match(post.body.body, /https:\/\/github\.com\/Parcha-ai\/agentrun\/releases\/tag\/v0\.1\.0-beta\.44/);
  assert.match(post.body.body, /scripts\/import-content\.py v0\.1\.0-beta\.44 --release-tag v0\.1\.0-beta\.44/);
  assert.doesNotMatch(post.body.body, /\/home\/|\/srv\/|runner/, 'no machine path');
});

test('a re-run is a notice: the branch exists already, or a pull request for it is open, and nothing is pushed or opened again', async (t) => {
  const { work, origin } = await website(t, async (work, origin) => {
    await git(work, 'push', '-q', origin, 'main:refs/heads/release/v0.1.0-beta.44-content');
    await writeFile(join(work, 'release.json'), '{"tag":"v0.1.0-beta.44"}\n');
  });
  const before = await git(origin, 'rev-parse', 'refs/heads/release/v0.1.0-beta.44-content');
  const branch = github(routes());
  // A branch with no open pull request may be one a person closed: it is never reopened, and the notice says how to import again.
  assert.equal(await run(work, branch.fetchImpl), `::notice::website import skipped: the branch release/${tag}-content exists already; with no pull request open for it, delete the branch and re-run this job to import again`);
  assert.ok(!branch.calls.some(call => call.method === 'POST'));
  assert.equal(await git(origin, 'rev-parse', 'refs/heads/release/v0.1.0-beta.44-content'), before, 'the branch is not moved');

  const { work: other } = await website(t, async work => writeFile(join(work, 'release.json'), '{"tag":"v0.1.0-beta.44"}\n'));
  const again = github(routes({ [`GET ${open}`]: [200, [pull(69, tag, { user: 'someone' })]] }));
  assert.equal(await run(other, again.fetchImpl), '::notice::website import skipped: https://github.com/Parcha-ai/agentrun-website/pull/69 is open for it already');
  assert.ok(!again.calls.some(call => call.method !== 'GET'));
});

test('a failed write is said with GitHub\'s answer', async (t) => {
  const { work } = await website(t, async work => writeFile(join(work, 'release.json'), '{"tag":"v0.1.0-beta.44"}\n'));
  const fake = github(routes({ 'POST /repos/Parcha-ai/agentrun-website/pulls': [422, { message: 'Validation Failed' }] }));
  await assert.rejects(run(work, fake.fetchImpl), /GitHub answered 422 to the pull request: Validation Failed/);
  assert.equal(fake.calls.filter(call => call.method === 'POST').length, 1, 'sent once');
  assert.equal(JSON.parse(await readFile(join(work, 'release.json'), 'utf8')).tag, 'v0.1.0-beta.44');
});

/** A website whose import of `tag` changed its tree, whose main records `main` (content/release.json) when given, and whose origin holds the import's branch when `pushed` (a first run pushed it). */
const changed = (t, main, { pushed = false } = {}) => website(t, async (work, origin) => {
  if (pushed) await git(work, 'push', '-q', origin, `main:refs/heads/release/${tag}-content`);
  if (main) {
    await mkdir(join(work, 'content'), { recursive: true });
    await writeFile(join(work, 'content', 'release.json'), JSON.stringify({ tag: main }));
    await git(work, 'add', '-A');
    await git(work, '-c', 'user.name=someone', '-c', 'user.email=someone@example.com', 'commit', '-q', '-m', 'release');
    await git(work, 'push', '-q', origin, 'main');
    await writeFile(join(work, 'content', 'release.json'), JSON.stringify({ tag }));
  }
  await writeFile(join(work, 'release.json'), `{"tag":"${tag}"}\n`);
});

test('a release older than the one on the website\'s main opens nothing: a late run never takes the docs back', async (t) => {
  const { work, origin } = await changed(t, 'v0.1.0-beta.45');
  const fake = github(routes());
  assert.equal(await run(work, fake.fetchImpl), '::notice::website import skipped: the website\'s main has the newer v0.1.0-beta.45');
  assert.deepEqual(fake.calls, []);
  assert.equal(await git(origin, 'branch', '--list', 'release/*'), '');

  const { work: same } = await changed(t, 'v0.1.0-beta.43');
  const opened = github(routes());
  assert.match(await run(same, opened.fetchImpl), /^Opened /, 'an older main imports as before');
});

test('a release older than an import the bot has open opens nothing', async (t) => {
  const { work, origin } = await changed(t);
  const fake = github(routes({ [`GET ${open}`]: [200, [pull(71, 'v0.1.0-beta.46'), pull(72, 'v0.1.0-beta.45'), pull(73, 'v0.1.0-beta.50', { user: 'someone' })]] }));
  assert.equal(await run(work, fake.fetchImpl), '::notice::website import skipped: https://github.com/Parcha-ai/agentrun-website/pull/71 imports the newer v0.1.0-beta.46');
  assert.ok(!fake.calls.some(call => call.method !== 'GET'));
  assert.equal(await git(origin, 'branch', '--list', 'release/*'), '');
});

test('once the import is open, the bot\'s older imports are closed as superseded; anyone else\'s, and any holding someone else\'s commit, stay open', async (t) => {
  const { work } = await changed(t);
  const pulls = [
    pull(60, 'v0.1.0-beta.42'),
    pull(61, 'v0.1.0-beta.9'),
    pull(62, 'v0.1.0-beta.43'),
    pull(63, 'v0.1.0-beta.41', { user: 'someone' }),
    pull(64, 'v0.1.0-beta.40', { ref: 'docs/typo' }),
  ];
  const fake = github(routes({
    [`GET ${open}`]: [200, pulls],
    'GET /repos/Parcha-ai/agentrun-website/pulls/60/commits?per_page=100': [200, [commit(bot)]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/61/commits?per_page=100': [200, [commit(bot), commit(bot)]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/62/commits?per_page=100': [200, [commit(bot), commit('sam-franchesko[bot]')]],
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments': [201, {}],
    'POST /repos/Parcha-ai/agentrun-website/issues/61/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/60': [200, { state: 'closed' }],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/61': [200, { state: 'closed' }],
  }));
  assert.equal(await run(work, fake.fetchImpl), [
    `Opened https://github.com/Parcha-ai/agentrun-website/pull/70: content: import AgentRun ${tag}`,
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/61 (v0.1.0-beta.9): superseded by #70',
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/60 (v0.1.0-beta.42): superseded by #70',
    '::notice::https://github.com/Parcha-ai/agentrun-website/pull/62 imports the older v0.1.0-beta.43 but holds commits from someone else, so it is left open: carry its fix forward, then close it',
  ].join('\n'));
  const writes = fake.calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`);
  assert.deepEqual(writes, [
    'POST /repos/Parcha-ai/agentrun-website/pulls',
    'POST /repos/Parcha-ai/agentrun-website/issues/61/comments',
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/61',
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments',
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/60',
  ], 'the comment before the close, and nothing sent to #62, #63 or #64');
  const comment = fake.calls.find(call => call.path.endsWith('/issues/60/comments'));
  assert.match(comment.body.body, /^Superseded by #70, which imports AgentRun v0\.1\.0-beta\.44\./);
  assert.deepEqual(fake.calls.find(call => call.method === 'PATCH').body, { state: 'closed' });
  assert.ok(fake.calls.every(call => call.auth === 'Bearer app-token' || call.method === 'GET'));
});

test('a failed close is a warning, the next one is still tried, and a re-run closes what is left', async (t) => {
  const { work } = await changed(t);
  const failing = github(routes({
    [`GET ${open}`]: [200, [pull(60, 'v0.1.0-beta.42'), pull(61, 'v0.1.0-beta.43')]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/60/commits?per_page=100': [200, [commit(bot)]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/61/commits?per_page=100': [200, [commit(bot)]],
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments': [403, { message: 'Resource not accessible by integration' }],
    'POST /repos/Parcha-ai/agentrun-website/issues/61/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/61': [200, { state: 'closed' }],
  }));
  assert.equal(await run(work, failing.fetchImpl), [
    `Opened https://github.com/Parcha-ai/agentrun-website/pull/70: content: import AgentRun ${tag}`,
    '::warning::https://github.com/Parcha-ai/agentrun-website/pull/60 (v0.1.0-beta.42) was not closed: GitHub answered 403 to the comment on #60: Resource not accessible by integration',
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/61 (v0.1.0-beta.43): superseded by #70',
  ].join('\n'));
  assert.ok(!failing.calls.some(call => call.path === '/repos/Parcha-ai/agentrun-website/pulls/60' && call.method === 'PATCH'), 'not closed without its comment');

  const { work: rerun } = await changed(t, undefined, { pushed: true });
  const again = github(routes({
    [`GET ${open}`]: [200, [pull(70, tag), pull(60, 'v0.1.0-beta.42')]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/60/commits?per_page=100': [200, [commit(bot)]],
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/60': [200, { state: 'closed' }],
  }));
  assert.equal(await run(rerun, again.fetchImpl), [
    '::notice::website import skipped: https://github.com/Parcha-ai/agentrun-website/pull/70 is open for it already',
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/60 (v0.1.0-beta.42): superseded by #70',
  ].join('\n'));
  assert.ok(!again.calls.some(call => call.path === '/repos/Parcha-ai/agentrun-website/pulls' && call.method === 'POST'), 'no second pull request');
});

test('every open pull request is read, a page at a time', async (t) => {
  const { work } = await changed(t);
  const filler = Array.from({ length: 100 }, (_, i) => pull(100 + i, 'v0.1.0-beta.1', { ref: `feature/${i}` }));
  const fake = github(routes({
    [`GET ${open}`]: [200, filler],
    'GET /repos/Parcha-ai/agentrun-website/pulls?state=open&base=main&per_page=100&page=2': [200, [pull(71, 'v0.1.0-beta.46')]],
  }));
  assert.equal(await run(work, fake.fetchImpl), '::notice::website import skipped: https://github.com/Parcha-ai/agentrun-website/pull/71 imports the newer v0.1.0-beta.46');
});

test('two release runs that overlap leave one import open: the one that opens second sees the other\'s and closes the older', async (t) => {
  // beta.45's run read the list before this one opened #70, and opened #75 before this one read it again: this run closes its own.
  const { work } = await changed(t);
  const fake = github(routes({
    [`GET ${open}`]: [[200, []], [200, [pull(70, tag), pull(75, 'v0.1.0-beta.45')]]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/70/commits?per_page=100': [200, [commit(bot)]],
    'POST /repos/Parcha-ai/agentrun-website/issues/70/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/70': [200, { state: 'closed' }],
  }));
  assert.equal(await run(work, fake.fetchImpl), [
    `Opened https://github.com/Parcha-ai/agentrun-website/pull/70: content: import AgentRun ${tag}`,
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/70 (v0.1.0-beta.44): superseded by #75',
  ].join('\n'));
  assert.match(fake.calls.find(call => call.path.endsWith('/issues/70/comments')).body.body, /^Superseded by #75, which imports AgentRun v0\.1\.0-beta\.45\./);

  // And the other way round: an older run opened #60 after this one first read the list; this run closes #60 once its own is open.
  const { work: other } = await changed(t);
  const late = github(routes({
    [`GET ${open}`]: [[200, []], [200, [pull(60, 'v0.1.0-beta.43')]]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/60/commits?per_page=100': [200, [commit(bot)]],
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/60': [200, { state: 'closed' }],
  }));
  assert.match(await run(other, late.fetchImpl), /\nClosed https:\/\/github\.com\/Parcha-ai\/agentrun-website\/pull\/60 \(v0\.1\.0-beta\.43\): superseded by #70$/);
});

test('a list that cannot be read again once the import is open is a warning, not a failure', async (t) => {
  const { work } = await changed(t);
  const fake = github(routes({ [`GET ${open}`]: [[200, []], [500, {}]] }));
  assert.equal(await run(work, fake.fetchImpl), [
    `Opened https://github.com/Parcha-ai/agentrun-website/pull/70: content: import AgentRun ${tag}`,
    '::warning::the superseded imports were not closed: GitHub answered 500 for repos/Parcha-ai/agentrun-website/pulls?state=open&base=main&per_page=100&page=1',
  ].join('\n'));
});

test('a person\'s pull request for this release\'s branch is never closed, even when a newer import appears', async (t) => {
  const { work } = await changed(t, undefined, { pushed: true });
  const fake = github(routes({
    [`GET ${open}`]: [[200, [pull(69, tag, { user: 'someone' }), pull(60, 'v0.1.0-beta.42')]], [200, [pull(69, tag, { user: 'someone' }), pull(60, 'v0.1.0-beta.42'), pull(75, 'v0.1.0-beta.45')]]],
    'GET /repos/Parcha-ai/agentrun-website/pulls/60/commits?per_page=100': [200, [commit(bot)]],
    'POST /repos/Parcha-ai/agentrun-website/issues/60/comments': [201, {}],
    'PATCH /repos/Parcha-ai/agentrun-website/pulls/60': [200, { state: 'closed' }],
  }));
  assert.equal(await run(work, fake.fetchImpl), [
    '::notice::website import skipped: https://github.com/Parcha-ai/agentrun-website/pull/69 is open for it already',
    'Closed https://github.com/Parcha-ai/agentrun-website/pull/60 (v0.1.0-beta.42): superseded by #75',
  ].join('\n'));
  assert.ok(!fake.calls.some(call => call.path.includes('/69')), 'nothing read or sent for #69');
});
