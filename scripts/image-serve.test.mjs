// scripts/image-serve.mjs: whether npm lists the release's serve (the image may be tagged), and whether npm's latest serve has an image
// tag that pulls with no credentials. npm and ghcr.io are a stub fetch here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMAGE, MANIFEST_ACCEPT, main } from './image-serve.mjs';

const noWait = async () => {};
const SERVE_DOC = version => `https://registry.npmjs.org/@parcha%2fagentrun-serve/${version}`;
const DIST_TAGS = 'https://registry.npmjs.org/-/package/@parcha%2fagentrun-serve/dist-tags';
const TOKEN = 'https://ghcr.io/token?scope=repository:parcha-ai/agentrun-server:pull&service=ghcr.io';
const MANIFEST = tag => `https://ghcr.io/v2/parcha-ai/agentrun-server/manifests/${tag}`;

// A stub fetch: `routes` maps a URL to its answers in turn (the last again); an answer is an HTTP status with no body, an object
// (JSON, 200), or 'down' (the request fails). Every request is recorded with its method and headers.
const stub = routes => {
  const asked = [];
  const count = new Map();
  const fetchImpl = async (url, init = {}) => {
    asked.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {} });
    const answers = routes[String(url)];
    if (!answers) return new Response(null, { status: 599 });
    const n = count.get(String(url)) ?? 0;
    count.set(String(url), n + 1);
    const answer = answers[Math.min(n, answers.length - 1)];
    if (answer === 'down') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return typeof answer === 'number' ? new Response(null, { status: answer }) : Response.json(answer);
  };
  return { asked, fetchImpl };
};
const run = (command, tag, routes) => {
  const fake = stub(routes);
  return main(['node', 'image-serve.mjs', command, '--tag', tag], { fetchImpl: fake.fetchImpl, wait: noWait }).then(said => ({ ...said, asked: fake.asked }));
};
const pulls = (tag, status = 200) => ({ [TOKEN]: [{ token: 'anonymous' }], [MANIFEST(tag)]: [status] });

test('published: npm lists serve at the release\'s version, so the image is tagged for it', async () => {
  const said = await run('published', 'v0.1.0-beta.602', { [SERVE_DOC('0.1.0-beta.602')]: [{ name: '@parcha/agentrun-serve', version: '0.1.0-beta.602' }] });
  assert.equal(said.code, 0, said.line);
  assert.equal(said.line, `npm lists @parcha/agentrun-serve@0.1.0-beta.602: ${IMAGE}:v0.1.0-beta.602 is tagged for it.`);
  assert.deepEqual(said.asked.map(each => each.url), [SERVE_DOC('0.1.0-beta.602')]);
});

// beta.603 to beta.610: publish held serve back, so npm never had it; nothing installs that version, so nothing is tagged.
test('published: a serve npm does not list fails, and so does one that can\'t be read after every try', async () => {
  const absent = await run('published', 'v0.1.0-beta.603', { [SERVE_DOC('0.1.0-beta.603')]: [404] });
  assert.equal(absent.code, 1);
  assert.match(absent.line, /^npm does not list @parcha\/agentrun-serve@0\.1\.0-beta\.603: the image is not tagged/);
  for (const answers of [[502], ['down'], [{ version: '0.1.0-beta.602' }]]) {
    const said = await run('published', 'v0.1.0-beta.603', { [SERVE_DOC('0.1.0-beta.603')]: answers });
    assert.equal(said.code, 1, JSON.stringify(answers));
    assert.match(said.line, /could not be read \(.+, after 4 tries\): the image is not tagged\.$/, said.line);
    assert.equal(said.asked.length, 4);
  }
  const later = await run('published', 'v0.1.0-beta.603', { [SERVE_DOC('0.1.0-beta.603')]: [503, { version: '0.1.0-beta.603' }] });
  assert.equal(later.code, 0, 'a second try that answers is taken');
});

// The case of 12-11: npm's latest serve was 0.1.0-beta.602, and ghcr.io had no v0.1.0-beta.602.
test('pullable: npm\'s latest serve with no image tag fails, naming the tag and why installs fail', async () => {
  const said = await run('pullable', 'v0.1.0-beta.611', { [DIST_TAGS]: [{ latest: '0.1.0-beta.602' }], ...pulls('v0.1.0-beta.602', 404) });
  assert.equal(said.code, 1);
  assert.match(said.line, /^ghcr\.io\/parcha-ai\/agentrun-server:v0\.1\.0-beta\.602 does not exist, and npm's latest @parcha\/agentrun-serve is 0\.1\.0-beta\.602: .*"manifest unknown"/);
  const manifest = said.asked.find(each => each.url === MANIFEST('v0.1.0-beta.602'));
  assert.equal(manifest.method, 'HEAD');
  assert.equal(manifest.headers.authorization, 'Bearer anonymous', 'read with an anonymous pull token, as docker pull reads a public image');
  assert.equal(manifest.headers.accept, MANIFEST_ACCEPT);
  assert.match(MANIFEST_ACCEPT, /application\/vnd\.oci\.image\.index\.v1\+json/, 'the multi-architecture index the job creates');
});

test('pullable: npm\'s latest serve at this release or older, with its tag there, passes', async () => {
  for (const [own, latest] of [['v0.1.0-beta.602', '0.1.0-beta.602'], ['v0.1.0-beta.611', '0.1.0-beta.602']]) {
    const said = await run('pullable', own, { [DIST_TAGS]: [{ latest }], ...pulls(`v${latest}`) });
    assert.equal(said.code, 0, said.line);
    assert.equal(said.line, `${IMAGE}:v${latest}, the image of npm's latest @parcha/agentrun-serve, pulls.`);
  }
});

test('pullable: a latest newer than this release is that release\'s to check, in version order; no latest has nothing to check', async () => {
  for (const [own, latest] of [['v0.1.0-beta.602', '0.1.0-beta.603'], ['v0.1.0-beta.9', '0.1.0-beta.10']]) {
    const said = await run('pullable', own, { [DIST_TAGS]: [{ latest }] });
    assert.equal(said.code, 0, said.line);
    assert.match(said.line, /newer than .*: its own release checks its image\.$/);
    assert.ok(!said.asked.some(each => each.url.startsWith('https://ghcr.io/')), 'ghcr.io is not asked');
  }
  const none = await run('pullable', 'v0.1.0-beta.602', { [DIST_TAGS]: [404] });
  assert.equal(none.code, 0);
  assert.match(none.line, /npm has no latest/);
});

test('pullable: dist-tags or a registry that can\'t be read fail, after every try', async () => {
  const tags = await run('pullable', 'v0.1.0-beta.602', { [DIST_TAGS]: [502] });
  assert.equal(tags.code, 1);
  assert.match(tags.line, /dist-tags for @parcha\/agentrun-serve could not be read/);
  for (const routes of [
    { [TOKEN]: [500] },
    { [TOKEN]: [{ nothing: true }] },
    { [TOKEN]: ['down'] },
    { [TOKEN]: [{ token: 'anonymous' }], [MANIFEST('v0.1.0-beta.602')]: [401] },
    { [TOKEN]: [{ token: 'anonymous' }], [MANIFEST('v0.1.0-beta.602')]: ['down'] },
  ]) {
    const said = await run('pullable', 'v0.1.0-beta.602', { [DIST_TAGS]: [{ latest: '0.1.0-beta.602' }], ...routes });
    assert.equal(said.code, 1, JSON.stringify(routes));
    assert.match(said.line, /could not be read \(.+, after 4 tries\)\.$/, said.line);
  }
  const later = await run('pullable', 'v0.1.0-beta.602', { [DIST_TAGS]: [{ latest: '0.1.0-beta.602' }], [TOKEN]: [{ token: 'anonymous' }], [MANIFEST('v0.1.0-beta.602')]: [503, 200] });
  assert.equal(later.code, 0, 'a second try that answers is taken');
});

test('anything but a command and a v-tag is a usage error', async () => {
  for (const argv of [[], ['published'], ['published', '--tag'], ['published', '--tag', '0.1.0-beta.602'], ['tag', '--tag', 'v0.1.0-beta.602'], ['pullable', '--tag', 'v0.1.0-beta.602', 'extra'], ['pullable', '--tag', 'vnope']]) {
    const said = await main(['node', 'image-serve.mjs', ...argv], { fetchImpl: async () => { throw new Error('no request'); }, wait: noWait });
    assert.equal(said.code, 2, JSON.stringify(argv));
    assert.match(said.line, /^Usage: /);
  }
});
