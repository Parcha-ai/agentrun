// scripts/release-pins.mjs: which release packages an install of one needs, read from the plan and the manifests of a scratch root.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinnedAmong, releasePins } from './release-pins.mjs';

const exec = promisify(execFile);
const name = directory => `@scope/${directory}`;
// serve pins the kernel and dsl, the kernel pins dsl (and, as a peer, web; optionally, jev), the launcher pins serve; workflow-ui
// pins dsl and nothing pins it. `outside` is a dependency that is no release package.
const PINS = {
  serve: { dependencies: ['kernel', 'dsl', 'outside'] },
  kernel: { dependencies: ['dsl'], peerDependencies: ['web'], optionalDependencies: ['jev'] },
  dsl: {}, web: {}, jev: {}, 'workflow-ui': { dependencies: ['dsl'] }, agentrun: { dependencies: ['serve'] },
};

async function root(pins = PINS, plan = Object.keys(pins)) {
  const dir = await mkdtemp(join(tmpdir(), 'release-pins-'));
  await mkdir(join(dir, 'scripts'));
  await mkdir(join(dir, '.release'));
  for (const script of ['release-pins.mjs', 'is-main.mjs']) await writeFile(join(dir, 'scripts', script), await readFile(new URL(`./${script}`, import.meta.url), 'utf8'));
  for (const [directory, edges] of Object.entries(pins)) {
    await mkdir(join(dir, 'packages', directory), { recursive: true });
    const manifest = { name: name(directory), version: '0.1.0-beta.9' };
    for (const [field, names] of Object.entries(edges)) manifest[field] = Object.fromEntries(names.map(each => [each === 'outside' ? 'left-pad' : name(each), '0.1.0-beta.9']));
    await writeFile(join(dir, 'packages', directory, 'package.json'), JSON.stringify(manifest));
  }
  await writeFile(join(dir, '.release/release-plan.json'), JSON.stringify({ packages: plan.map(directory => ({ directory, name: name(directory), version: '0.1.0-beta.9' })) }));
  return dir;
}

test('the pins of a package are what its dependencies, peers and optional dependencies name, at any depth, in the plan\'s order', async t => {
  const dir = await root();
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual((await releasePins(dir, 'agentrun')).map(pkg => pkg.directory), ['serve', 'kernel', 'dsl', 'web', 'jev']);
  assert.deepEqual((await releasePins(dir, 'serve')).map(pkg => pkg.directory), ['kernel', 'dsl', 'web', 'jev']);
  assert.deepEqual((await releasePins(dir, 'dsl')).map(pkg => pkg.directory), []);
});

test('a package not in the plan is no pin, though a manifest names it', async t => {
  const dir = await root(PINS, ['serve', 'kernel', 'dsl', 'agentrun']);
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual((await releasePins(dir, 'agentrun')).map(pkg => pkg.directory), ['serve', 'kernel', 'dsl']);
});

test('of the refused packages, only the ones it pins count: workflow-ui is no pin of serve or of the launcher', async t => {
  const dir = await root();
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(await pinnedAmong(dir, 'serve', ['workflow-ui']), []);
  assert.deepEqual(await pinnedAmong(dir, 'agentrun', ['workflow-ui']), []);
  assert.deepEqual(await pinnedAmong(dir, 'agentrun', ['workflow-ui', 'jev', 'serve']), ['jev', 'serve']);
  assert.deepEqual(await pinnedAmong(dir, 'serve', ['serve']), [], 'a package is no pin of its own');
});

test('the command prints the pinned ones among a file\'s lines, nothing when none, and exits 1 when it can\'t read the plan or the file', async t => {
  const dir = await root();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'scripts/release-pins.mjs');
  await writeFile(join(dir, 'refused'), 'workflow-ui\ndsl\n\n');
  assert.equal((await exec(process.execPath, [script, 'serve', join(dir, 'refused')])).stdout, 'dsl\n');
  await writeFile(join(dir, 'refused'), 'workflow-ui\n');
  assert.equal((await exec(process.execPath, [script, 'serve', join(dir, 'refused')])).stdout, '\n');
  await assert.rejects(exec(process.execPath, [script, 'serve', join(dir, 'absent')]), error => error.code === 1);
  await assert.rejects(exec(process.execPath, [script, 'serve']), error => error.code === 1 && /Usage/.test(error.stderr));
  await writeFile(join(dir, '.release/release-plan.json'), '{}');
  await assert.rejects(exec(process.execPath, [script, 'serve', join(dir, 'refused')]), error => error.code === 1 && /lists no packages/.test(error.stderr));
});
