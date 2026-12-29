// The Lean toolchain's cache (.github/actions/lean-toolchain): a run restores only what its own branch or main stored, so
// main-check.yml stores the folder on a push to main and ci.yml's lean job only restores it. The action's own shell lines run
// here with a made-up curl and elan: no installer runs before its sum was checked, and a restored folder downloads nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repo = fileURLToPath(new URL('..', import.meta.url));
const ACTION = './.github/actions/lean-toolchain';
const read = (path) => parse(readFileSync(join(repo, path), 'utf8'));
const action = () => read(`${ACTION}/action.yml`);
const usesAction = (step) => step.uses === ACTION;
const saves = (step) => /^actions\/cache(?:\/save)?@/.test(step.uses ?? '');
const stepOf = (steps, what, found) => {
  const matching = steps.filter(found);
  assert.equal(matching.length, 1, `one step ${what}`);
  return matching[0];
};
const installs = (step) => step.run?.includes('elan-init.sh');
const installsToolchain = (step) => step.run?.includes('toolchain install');

test("ci.yml's lean job restores the toolchain through the action, and no job of ci.yml stores the Lean folder", () => {
  const { jobs } = read('.github/workflows/ci.yml');
  const { steps } = jobs.lean;
  const toolchain = stepOf(steps, 'gets the toolchain', usesAction);
  assert.ok(steps.indexOf(toolchain) < steps.findIndex((step) => step.run === 'lake build'), 'before the build that needs it');
  for (const [name, job] of Object.entries(jobs)) for (const step of job.steps ?? []) {
    if (usesAction(step)) assert.equal(step.with?.save, undefined, `${name} does not ask the action to store`);
    if (saves(step)) assert.doesNotMatch(String(step.with.path), /\.elan|\.lake|spec\/lean/, `${name} stores no Lean folder`);
    assert.doesNotMatch(step.run ?? '', /elan-init/, `${name} gets elan from the action alone`);
  }
});

test('main-check.yml, which a push to main starts, stores the toolchain through the action', () => {
  const { on, jobs } = read('.github/workflows/main-check.yml');
  assert.deepEqual(on, { push: { branches: ['main'] } });
  const users = Object.values(jobs).filter((job) => job.steps.some(usesAction));
  assert.equal(users.length, 1);
  const [job] = users;
  assert.equal(String(stepOf(job.steps, 'uses the action', usesAction).with?.save), 'true');
  assert.ok(job['timeout-minutes'] > 0, 'a limit of its own');
  assert.equal(job.if, undefined);
  assert.ok(job.steps.findIndex((step) => /^actions\/checkout@/.test(step.uses ?? '')) < job.steps.findIndex(usesAction), 'the action and lean-toolchain are in the checkout');
});

test("the key names the system, the installer's version and lean-toolchain's hash, and only an exact one is restored", () => {
  const { steps } = action().runs;
  const restore = stepOf(steps, 'restores', (step) => /^actions\/cache\/restore@/.test(step.uses ?? ''));
  const version = /\/leanprover\/elan\/(v[\d.]+)\/elan-init\.sh/.exec(stepOf(steps, 'installs elan', installs).run)?.[1];
  assert.ok(version, 'the download line names a version');
  const parts = restore.with.key.split(/(\$\{\{.*?\}\})/);
  assert.ok(parts.includes('${{ runner.os }}'), restore.with.key);
  assert.ok(parts.includes("${{ hashFiles('spec/lean/lean-toolchain') }}"), restore.with.key);
  assert.ok(parts.some((part) => part.split('-').includes(version)), `${restore.with.key} names ${version}`);
  assert.equal(restore.with['restore-keys'], undefined);
  assert.equal(restore.with.path, '~/.elan');
});

test('the folder is stored last, only with `save` and without an exact hit, under the key it was asked for', () => {
  const { inputs, runs: { steps } } = action();
  assert.equal(String(inputs.save.default), 'false', 'off when not given');
  const restore = stepOf(steps, 'restores', (step) => /^actions\/cache\/restore@/.test(step.uses ?? ''));
  const save = stepOf(steps, 'stores', saves);
  assert.match(save.uses, /^actions\/cache\/save@/);
  assert.equal(save.if, `inputs.save == 'true' && steps.${restore.id}.outputs.cache-hit != 'true'`);
  assert.equal(save.with.path, restore.with.path);
  assert.ok([restore.with.key, `\${{ steps.${restore.id}.outputs.cache-primary-key }}`].includes(save.with.key), save.with.key);
  assert.equal(steps.at(-1), save, 'after the toolchain was installed');
  assert.ok(steps.findIndex(installsToolchain) > steps.findIndex(installs));
});

/** A run of one of the action's steps as GitHub runs `shell: bash`, in an empty HOME, its `curl` writing `installer`. */
function machine(t, installer) {
  const dir = mkdtempSync(join(tmpdir(), 'lean-toolchain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const [home, bin] = [join(dir, 'home'), join(dir, 'bin')];
  mkdirSync(home);
  mkdirSync(bin);
  const program = (path, text) => { writeFileSync(path, `#!/bin/sh\n${text}\n`); chmodSync(path, 0o755); };
  writeFileSync(join(dir, 'installer'), installer);
  program(join(bin, 'curl'), `echo "$@" >> "${dir}/curl.log"\nwhile [ "$1" != -o ]; do shift; done\ncp "${dir}/installer" "$2"`);
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, RUNNER_TEMP: dir, GITHUB_PATH: join(dir, 'path') };
  return {
    dir, home, program,
    log: (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : ''),
    run: (step) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], { cwd: repo, env, encoding: 'utf8' }),
  };
}

test('an installer whose bytes are not the reviewed ones is never run', (t) => {
  const box = machine(t, 'echo ran >> "$RUNNER_TEMP/ran.log"\n');
  const step = stepOf(action().runs.steps, 'installs elan', installs);
  assert.equal(step.shell, 'bash');
  const { status, stdout } = box.run(step);
  assert.notEqual(status, 0);
  assert.match(stdout, /elan-init\.sh: FAILED/);
  assert.match(box.log('curl.log'), /--retry 6 .*elan-init\.sh/, 'it was downloaded');
  assert.equal(box.log('ran.log'), '', 'and not run');
  assert.equal(box.log('path'), '');
});

test('a restored elan is not downloaded again, is put on the path, and installs the toolchain lean-toolchain names', (t) => {
  const box = machine(t, '');
  const { steps } = action().runs;
  mkdirSync(join(box.home, '.elan/bin'), { recursive: true });
  box.program(join(box.home, '.elan/bin/elan'), `echo "$@" >> "${box.dir}/elan.log"`);
  for (const step of [stepOf(steps, 'installs elan', installs), stepOf(steps, 'installs the toolchain', installsToolchain)]) {
    const { status, stderr } = box.run(step);
    assert.equal(status, 0, stderr);
  }
  assert.equal(box.log('curl.log'), '');
  assert.equal(box.log('path'), join(box.home, '.elan/bin'));
  assert.equal(box.log('elan.log'), `toolchain install ${readFileSync(join(repo, 'spec/lean/lean-toolchain'), 'utf8').trim()}`);
});
