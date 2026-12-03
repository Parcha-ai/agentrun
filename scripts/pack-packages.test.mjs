import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));

// A package with a scripts/pack-stage.mjs (serve's bundle) is packed from the folder its stage lays. A script that ran npm pack
// in the package's own folder would pack something else, and its bytes would never match the archive the release verified: the
// release's match against the queue and its preflight repack each did, and failed every beta's verify job. So every pack of a
// workspace package goes through pack-packages.mjs.
test('no release script but pack-packages.mjs runs npm pack itself', () => {
  const packing = readdirSync(SCRIPTS)
    .filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs') && file !== 'pack-packages.mjs')
    .filter((file) => /\[\s*['"]pack['"]\s*,\s*['"]--/.test(readFileSync(join(SCRIPTS, file), 'utf8')));
  assert.deepEqual(packing, [], 'these run npm pack themselves; pack with packDirectory or packPackage from pack-packages.mjs instead');
});
