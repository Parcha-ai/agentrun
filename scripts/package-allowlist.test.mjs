// Every file packages/agentrun/package.json publishes from lib/ and bin/ must be in allowedExtraFiles.agentrun,
// and every package/lib/ and package/bin/ entry in allowedExtraFiles.agentrun must exist on disk. Catching drift
// here keeps a pull request from reaching the merge queue only to fail during scripts/verify-packages.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { allowedExtraFiles } from './package-allowlist.mjs';

const LIST_NAME = 'allowedExtraFiles.agentrun (scripts/package-allowlist.mjs)';
const CHECKED_DIRS = ['bin', 'lib'];

/** Checks `packageDir`'s published `bin/` and `lib/` files against `allowlist`. Returns human-readable problems. */
export function agentrunFileListProblems(packageDir, allowlist = allowedExtraFiles.agentrun) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const manifestFiles = new Set((manifest.files ?? []).map((entry) => entry.replace(/\/+$/, '')));
  const published = new Set();
  for (const dir of CHECKED_DIRS) {
    if (!manifestFiles.has(dir)) continue;
    const root = join(packageDir, dir);
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const rel = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/');
      published.add(`package/${dir}/${rel}`);
    }
  }
  const listed = new Set(allowlist.filter((entry) => /^package\/(?:bin|lib)\//.test(entry)));
  const problems = [];
  for (const file of [...published].sort()) {
    if (!listed.has(file)) {
      problems.push(`packages/agentrun/${file.slice('package/'.length)} is not in ${LIST_NAME}: add '${file}' to allowedExtraFiles.agentrun`);
    }
  }
  for (const file of [...listed].sort()) {
    if (!published.has(file)) {
      problems.push(`${file} is in ${LIST_NAME} but packages/agentrun/${file.slice('package/'.length)} does not exist: remove '${file}' from allowedExtraFiles.agentrun`);
    }
  }
  return problems;
}

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-allowlist-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('an unlisted file under lib/ or bin/ fails and names both the file and allowedExtraFiles.agentrun', (t) => {
  const dir = fixture(t, {
    'package.json': JSON.stringify({ name: '@parcha/agentrun', files: ['bin', 'lib'] }),
    'bin/agentrun.mjs': 'export {};\n',
    'lib/start.mjs': 'export {};\n',
    'lib/new-file.mjs': 'export {};\n',
    'lib/nested/helper.mjs': 'export {};\n',
  });
  const base = ['package/bin/agentrun.mjs', 'package/lib/start.mjs'];
  const problems = agentrunFileListProblems(dir, base);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /packages\/agentrun\/lib\/nested\/helper\.mjs/);
  assert.match(problems[0], /allowedExtraFiles\.agentrun/);
  assert.match(problems[1], /packages\/agentrun\/lib\/new-file\.mjs/);
  assert.match(problems[1], /allowedExtraFiles\.agentrun/);
  assert.deepEqual(
    agentrunFileListProblems(dir, [...base, 'package/lib/new-file.mjs', 'package/lib/nested/helper.mjs']),
    [],
  );
});

test('a stale package/lib/ or package/bin/ entry fails and names both the entry and allowedExtraFiles.agentrun', (t) => {
  const dir = fixture(t, {
    'package.json': JSON.stringify({ name: '@parcha/agentrun', files: ['bin', 'lib'] }),
    'bin/agentrun.mjs': 'export {};\n',
    'lib/start.mjs': 'export {};\n',
  });
  const withStale = ['package/bin/agentrun.mjs', 'package/bin/gone.mjs', 'package/lib/start.mjs', 'package/lib/removed.mjs'];
  const problems = agentrunFileListProblems(dir, withStale);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /package\/bin\/gone\.mjs/);
  assert.match(problems[0], /allowedExtraFiles\.agentrun/);
  assert.match(problems[1], /package\/lib\/removed\.mjs/);
  assert.match(problems[1], /allowedExtraFiles\.agentrun/);
  assert.deepEqual(
    agentrunFileListProblems(dir, ['package/bin/agentrun.mjs', 'package/lib/start.mjs']),
    [],
  );
});

test('entries outside package/lib/ and package/bin/ are ignored, and unlisted dirs in package.json are skipped', (t) => {
  const dir = fixture(t, {
    'package.json': JSON.stringify({ name: '@parcha/agentrun', files: ['lib'] }),
    'bin/not-published.mjs': 'export {};\n',
    'lib/start.mjs': 'export {};\n',
  });
  const allowlist = ['package/lib/start.mjs', 'package/install.sh', 'package/connector/LICENSE'];
  assert.deepEqual(agentrunFileListProblems(dir, allowlist), []);
});

test('packages/agentrun lib/ and bin/ match allowedExtraFiles.agentrun', () => {
  const agentrunDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'agentrun');
  assert.deepEqual(agentrunFileListProblems(agentrunDir), []);
});
