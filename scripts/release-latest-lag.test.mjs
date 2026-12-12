import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main } from './release-latest-lag.mjs';

test('names each package whose npm latest is older or absent, skips one already latest or newer, and exits 1 on an unread one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latest-lag-'));
  try {
    const packages = { serve: '@x/serve', dsl: '@x/dsl', jev: '@x/jev', web: '@x/web', eve: '@x/eve' };
    for (const [directory, name] of Object.entries(packages)) {
      await mkdir(join(root, 'packages', directory), { recursive: true });
      await writeFile(join(root, 'packages', directory, 'package.json'), JSON.stringify({ name, version: '0.1.0-beta.620' }));
    }
    // serve on 12-11, 23:59Z: npm listed 620 while latest stayed 617.
    const latest = { '@x/serve': '0.1.0-beta.617', '@x/dsl': '0.1.0-beta.620', '@x/jev': '0.1.0-beta.621', '@x/web': null, '@x/eve': 503 };
    const fetchImpl = async url => {
      const value = latest[decodeURIComponent(new URL(url).pathname.split('/')[3])];
      return typeof value === 'number' ? new Response('', { status: value }) : Response.json(value ? { latest: value } : {});
    };
    const said = await main(['node', 'release-latest-lag.mjs', ...Object.keys(packages)], { root, registry: 'https://registry.test/', fetchImpl, wait: async () => {} });
    assert.deepEqual(said.moves, ['@x/serve@0.1.0-beta.620', '@x/web@0.1.0-beta.620']);
    assert.equal(said.unread.length, 1);
    assert.match(said.unread[0], /^npm's dist-tags could not be read for @x\/eve: /);
    assert.equal(said.code, 1);
    assert.deepEqual(await main(['node', 'release-latest-lag.mjs', 'dsl'], { root, registry: 'https://registry.test/', fetchImpl }), { code: 0, moves: [], unread: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
