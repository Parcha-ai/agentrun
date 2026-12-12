import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main } from './release-latest-lag.mjs';

test('names a package whose npm latest is older or absent, nothing for one already latest or newer, and exits 1 on an unread one', async () => {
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
    const said = {};
    for (const directory of Object.keys(packages)) said[directory] = await main(['node', 'release-latest-lag.mjs', directory], { root, registry: 'https://registry.test/', fetchImpl, wait: async () => {} });
    assert.deepEqual(Object.fromEntries(Object.entries(said).map(([directory, { code, line }]) => [directory, [code, line.split(': ')[0]]])),
      { serve: [0, '@x/serve@0.1.0-beta.620'], dsl: [0, ''], jev: [0, ''], web: [0, '@x/web@0.1.0-beta.620'], eve: [1, "npm's dist-tags could not be read for @x/eve"] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
