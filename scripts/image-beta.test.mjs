// scripts/image-beta.mjs: the release tag the server image's beta names, from npm's latest @parcha/agentrun-serve.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from './image-beta.mjs';

const noWait = async () => {};
// npm's dist-tags document for the server, each read answered in turn (the last again); a number is an HTTP status with no body.
const npm = (...answers) => {
  const asked = [];
  const fetchImpl = async url => {
    asked.push(String(url));
    const answer = answers[Math.min(asked.length - 1, answers.length - 1)];
    return typeof answer === 'number' ? new Response(null, { status: answer }) : Response.json(answer);
  };
  return { asked, fetchImpl };
};
const beta = (tag, fetchImpl) => main(['node', 'image-beta.mjs', '--tag', tag], { fetchImpl, wait: noWait });

test('beta names this release while npm\'s latest server is older, the same, or absent', async () => {
  for (const tags of [{ latest: '0.1.0-beta.95' }, { latest: '0.1.0-beta.96' }, {}, { next: '0.1.0-beta.99' }]) {
    const read = npm(tags);
    const said = await beta('v0.1.0-beta.96', read.fetchImpl);
    assert.equal(said.code, 0, JSON.stringify(tags));
    assert.equal(said.tag, 'v0.1.0-beta.96', JSON.stringify(tags));
    assert.deepEqual(read.asked, ['https://registry.npmjs.org/-/package/@parcha%2fagentrun-serve/dist-tags']);
  }
  assert.equal((await beta('v0.1.0-beta.96', npm(404).fetchImpl)).tag, 'v0.1.0-beta.96', 'no such package yet');
});

test('beta names npm\'s latest server when it is newer, in version order, not text order', async () => {
  for (const [own, latest] of [['v0.1.0-beta.96', '0.1.0-beta.97'], ['v0.1.0-beta.9', '0.1.0-beta.10'], ['v0.1.0-beta.96', '0.1.0']]) {
    const said = await beta(own, npm({ latest }).fetchImpl);
    assert.deepEqual([said.code, said.tag], [0, `v${latest}`], `${own} < ${latest}`);
    assert.match(said.line, new RegExp(`is ${latest.replace(/\./g, '\\.')}, newer than ${own.slice(1).replace(/\./g, '\\.')}`));
  }
  assert.equal((await beta('v0.1.0-beta.10', npm({ latest: '0.1.0-beta.9' }).fetchImpl)).tag, 'v0.1.0-beta.10');
});

test('dist-tags that can\'t be read name no tag and exit 1, after every try', async () => {
  for (const answer of [502, { latest: 'not a version' }, ['a', 'list']]) {
    const read = npm(answer);
    const said = await beta('v0.1.0-beta.96', read.fetchImpl);
    assert.equal(said.code, 1, JSON.stringify(answer));
    assert.equal(said.tag, undefined);
    assert.match(said.line, /could not be read .*: beta is not moved/);
    assert.equal(read.asked.length, 4, 'publish-dist-tag\'s tries');
  }
  const later = npm(502, { latest: '0.1.0-beta.97' });
  assert.equal((await beta('v0.1.0-beta.96', later.fetchImpl)).tag, 'v0.1.0-beta.97', 'a failed read then a good one');
});

test('only --tag v<version>: anything else is the usage, exit 2, and reads nothing', async () => {
  for (const argv of [[], ['--tag'], ['--tag', '0.1.0-beta.96'], ['--tag', 'vnope'], ['--package', 'serve'], ['--tag', 'v0.1.0-beta.96', '--tag', 'v1.0.0']]) {
    const read = npm({ latest: '0.1.0-beta.1' });
    const said = await main(['node', 'image-beta.mjs', ...argv], { fetchImpl: read.fetchImpl, wait: noWait });
    assert.deepEqual([said.code, said.tag], [2, undefined], argv.join(' '));
    assert.deepEqual(read.asked, []);
  }
});
