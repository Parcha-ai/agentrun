import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('./check-comment-cites.mjs', import.meta.url));
const baseline = 'scripts/check-comment-cites.baseline.txt';

function fixture(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'comment-cites-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, text) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  };
  const runWithEvent = (eventPath, ...args) => spawnSync(process.execPath, [checker, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: eventPath },
  });
  const run = (...args) => runWithEvent('', ...args);
  const runCI = (event) => {
    write('.git/event.json', JSON.stringify(event));
    return runWithEvent(join(cwd, '.git/event.json'));
  };
  git('init', '-q');
  for (const [file, text] of Object.entries(files)) write(file, text);
  const base = commit();
  return { base, commit, run, runCI, write, remove: (file) => git('rm', '--', file) };
}

test('finds citations in comments and resolves exact paths, including real TSX comment trivia', (t) => {
  const source = 'packages/example/src/runner/view.tsx';
  const repo = fixture(t, {
    [source]: [
      '// See ../store-reads/runs.ts and packages/example/src/runs.ts.',
      '// See ../../docs/FIXES-scrubber.md and app.ts.',
      '// runs.ts is ambiguous here. This run writes message.md and inputs/run.sh.',
      '// PR #1234. Ruling LVI. QA #1000 and an issue #1001.',
      'const quoted = "// invented.ts";',
      'const template = `/* generated.mjs */`;',
      'const expression = /\\/\\/ignored\\.ts/;',
      'export const view = <p>// text.ts {/* See ./inside.ts */}</p>;',
    ].join('\n'),
    'packages/example/src/store-reads/runs.ts': 'export {};',
    'packages/example/test/excluded.ts': '// See missing-test.ts.',
  });
  const result = repo.run('--base', repo.base);
  assert.equal(result.status, 1);
  const lines = result.stderr.trim().split('\n');
  assert.equal(lines.length, 6, result.stderr);
  for (const target of ['packages/example/src/runs.ts', '../../docs/FIXES-scrubber.md', 'app.ts', '#1234', 'LVI', './inside.ts']) {
    assert.ok(lines.some((line) => line.includes(JSON.stringify(target))), target);
  }
  assert.ok(lines.every((line) => line.startsWith(source + ':')));
});

test('ignores file globs and still checks concrete paths in emphasis', (t) => {
  const file = 'packages/example/src/tool.ts';
  const repo = fixture(t, {
    [file]: [
      '// The installed dependency ships dist/*.d.ts and *.types.ts.',
      '// The build reads packages/*/src/examples.ts.',
      '// See *./removed.ts*.',
      '/*./also-removed.ts*/',
    ].join('\n'),
  });
  const result = repo.run('--base', repo.base);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    `${file}:3 A comment cites "./removed.ts", which has no tracked target. Fix the cite or state the current guarantee.`,
    `${file}:4 A comment cites "./also-removed.ts", which has no tracked target. Fix the cite or state the current guarantee.`,
  ]);
});

test('a baseline survives line moves, and an edited citation points to the exact row to delete', (t) => {
  const file = 'packages/example/src/tool.ts';
  const original = '// See ./old.ts for the original contract.\n';
  const repo = fixture(t, { [file]: original });
  const first = repo.run('--print-baseline');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(repo.run('--print-baseline').stdout, first.stdout);
  repo.write(baseline, first.stdout);
  const base = repo.commit();
  assert.equal(repo.run('--base', repo.base).status, 0, 'an unchanged source tree may adopt the baseline');
  repo.write(file, '\n\n' + original);
  assert.equal(repo.run('--base', base).status, 0, 'line moves do not churn the fingerprint');

  repo.write(file, '\n\n// See ./old.ts for the current contract.\n');
  const edited = repo.run('--base', base);
  assert.equal(edited.status, 1);
  assert.equal(edited.stderr.trim(), `${file}:3 A baselined comment changed and still cites "./old.ts", which has no tracked target. Fix the cite and delete ${baseline}:1.`);

  repo.write(baseline, repo.run('--print-baseline').stdout);
  const regenerated = repo.run('--base', base);
  assert.equal(regenerated.status, 1);
  assert.match(regenerated.stderr, /Baseline row .* was added/);

  repo.write(baseline, first.stdout);
  repo.write(file, '// The current contract is stored with each run.\n');
  assert.match(repo.run('--base', base).stderr, /Delete stale baseline row/);
  repo.write(baseline, '');
  assert.equal(repo.run('--base', base).status, 0);
  const emptyBase = repo.commit();
  repo.remove(baseline);
  const removed = repo.run('--base', emptyBase);
  assert.equal(removed.status, 1);
  assert.equal(removed.stderr.trim(), `Keep ${baseline} tracked even when the baseline is empty.`);
});

test('the first baseline cannot grandfather a citation added with the guard', (t) => {
  const file = 'apps/console/src/view.ts';
  const repo = fixture(t, { [file]: 'export {};\n' });
  repo.write(file, '// See ./removed.ts.\n');
  repo.write(baseline, repo.run('--print-baseline').stdout);
  repo.commit();
  const result = repo.run('--base', repo.base);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /The first comment citation baseline requires an unchanged source tree/);
});

test('CI compares against the event base for a pull request, merge group, or push', (t) => {
  const file = 'packages/example/src/tool.ts';
  const repo = fixture(t, { [file]: '// See ./old.ts.\n' });
  repo.write(baseline, repo.run('--print-baseline').stdout);
  const base = repo.commit();

  repo.write(file, '// See ./replaced.ts.\n');
  repo.write(baseline, repo.run('--print-baseline').stdout);
  repo.commit();

  for (const event of [{ pull_request: { base: { sha: base } } }, { merge_group: { base_sha: base } }, { before: base }]) {
    const result = repo.runCI(event);
    assert.equal(result.status, 1, JSON.stringify(event));
    assert.match(result.stderr, /Baseline row .* was added/);
  }
});
