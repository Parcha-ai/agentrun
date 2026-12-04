// serveFile (src/serve-file.ts): every file the server reaches beside its code (a worker, a data file, its own package.json) is
// named by its path from the package root, so where a module sits inside dist/ never decides what a path means. These tests hold
// the source to that and check each name against the built package.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { serveFile, servePath } from '../dist/serve-file.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'src');
const sources = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);
const named = (file) => relative(src, file).split(sep).join('/');

test('serveFile names a file from the package root, and refuses a path that is absolute or climbs out', () => {
  assert.equal(serveFile('package.json').href, pathToFileURL(join(root, 'package.json')).href);
  assert.equal(serveFile('dist/cut-worker.js').href, pathToFileURL(join(root, 'dist', 'cut-worker.js')).href);
  assert.equal(serveFile('templates/').href, `${pathToFileURL(join(root, 'templates')).href}/`);
  assert.equal(servePath('harnesses/codex/package-lock.json'), join(root, 'harnesses', 'codex', 'package-lock.json'));
  assert.equal(JSON.parse(readFileSync(serveFile('package.json'), 'utf8')).name, '@parcha/agentrun-serve');
  for (const path of ['/etc/passwd', '../package.json', 'dist/../../x']) assert.throws(() => serveFile(path), /serveFile takes a path from the package root/);
});

test('no module but serve-file.ts resolves a path from its own import.meta.url', () => {
  const found = [];
  for (const file of sources(src)) {
    if (named(file) === 'serve-file.ts') continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => { if (/new URL\([^)]*import\.meta\.url/.test(line)) found.push(`${named(file)}:${index + 1}`); });
  }
  assert.deepEqual(found, [], 'use serveFile("<path from the package root>") from serve-file.js');
});

test('every path the source gives serveFile is in the built package (the console only when its own build ran)', () => {
  const paths = new Map();
  for (const file of sources(src)) {
    for (const [, , quoted] of readFileSync(file, 'utf8').matchAll(/serveFile\((["'`])(.+?)\1\)/g)) {
      const fixed = quoted.split('${')[0];
      paths.set(fixed, [...(paths.get(fixed) ?? []), named(file)]);
    }
  }
  assert.ok(paths.size >= 20, `the source names ${paths.size} paths`);
  const missing = [...paths].filter(([path]) => !(path.startsWith('dist/console/') && !existsSync(join(root, 'dist', 'console'))) && !existsSync(join(root, path))).map(([path, from]) => `${path} (${from.join(', ')})`);
  assert.deepEqual(missing, []);
});
