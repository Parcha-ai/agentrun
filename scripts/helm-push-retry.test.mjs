// scripts/helm-push-retry.sh against a stub helm: a push whose tag could not find the manifest it had just uploaded is tried again, a
// bounded number of times; any other failure, and the last try, end with helm's exit status. The stub fails the first FAILS tries
// with FAIL_WITH, then succeeds. A stub sleep records each wait instead of waiting.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./helm-push-retry.sh', import.meta.url));
// beta.1063's push, as helm printed it.
const TAG_RACE = 'Error: failed to perform "Tag" on destination: sha256:581131e578bb418e475fea368d59c699240ee75221a1784db6ea179caa2e574f: not found';
const ARGS = ['/tmp/chart/agentrun-0.1.0-beta.99.tgz', 'oci://ghcr.io/parcha-ai/charts'];
// One logged helm call: each argument followed by "|".
const PUSH = ['push', ...ARGS].map(arg => `${arg}|`).join('');

async function run(env, args = ARGS) {
  const dir = await mkdtemp(join(tmpdir(), 'helm-push-retry-$x "q" '));
  try {
    await mkdir(join(dir, 'bin'));
    // The stubs find their log directory in STUB_DIR, so the temporary path never becomes shell source.
    // Stub helm: logs each call as its arguments, each ending in "|" so that two arguments never read as one, fails while fewer than
    // FAILS calls came before (printing FAIL_WITH, exit FAIL_STATUS), then succeeds.
    await writeFile(join(dir, 'bin/helm'), [
      '#!/bin/sh',
      'printf \'%s|\' "$@" >> "$STUB_DIR/calls"; echo >> "$STUB_DIR/calls"',
      'n=$(wc -l < "$STUB_DIR/calls")',
      'if [ "$n" -le "${FAILS:-0}" ]; then printf \'%s\\n\' "$FAIL_WITH" >&2; exit "${FAIL_STATUS:-1}"; fi',
      'echo "Pushed: ghcr.io/parcha-ai/charts/agentrun:0.1.0-beta.99"',
      '',
    ].join('\n'));
    await chmod(join(dir, 'bin/helm'), 0o755);
    await writeFile(join(dir, 'bin/sleep'), '#!/bin/sh\necho "$*" >> "$STUB_DIR/sleeps"\n');
    await chmod(join(dir, 'bin/sleep'), 0o755);
    // Only PATH comes from the environment the tests run in, so no exported HELM_PUSH_* or stub control can change a case. An env
    // value of undefined leaves that variable unset, so the script's default applies.
    const merged = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, STUB_DIR: dir, HELM_PUSH_RETRY_SECONDS: '0', ...env };
    for (const name of Object.keys(merged)) if (merged[name] === undefined) delete merged[name];
    const done = await exec('bash', [script, ...args], { env: merged })
      .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
    const lines = async name => (await readFile(join(dir, name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return { ...done, calls: await lines('calls'), sleeps: await lines('sleeps') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a push that succeeds is run once, with the arguments given, and says what helm said', async () => {
  const { status, stdout, calls } = await run({});
  assert.equal(status, 0);
  assert.deepEqual(calls, [PUSH]);
  assert.match(stdout, /^Pushed: ghcr\.io\/parcha-ai\/charts\/agentrun:0\.1\.0-beta\.99$/m);
});

test('a push whose tag could not find the manifest it uploaded is tried again until it succeeds, saying each try', async () => {
  const { status, stdout, calls } = await run({ FAILS: '2', FAIL_WITH: TAG_RACE });
  assert.equal(status, 0);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call === PUSH), 'the same push each time');
  assert.equal(stdout.split('\n').filter(line => line === TAG_RACE).length, 2, 'each failed try\'s output is printed');
  assert.match(stdout, /try 1 of 4\): trying again in 0 s\./);
  assert.match(stdout, /try 2 of 4\): trying again in 0 s\./);
});

test('with HELM_PUSH_RETRY_SECONDS unset, the waits between tries grow by 15 s each, and none follows the last try', async () => {
  const { status, stdout, calls, sleeps } = await run({ FAILS: '9', FAIL_WITH: TAG_RACE, HELM_PUSH_RETRY_SECONDS: undefined });
  assert.equal(status, 1);
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, ['15', '30', '45']);
  assert.match(stdout, /try 3 of 4\): trying again in 45 s\./);
  const once = await run({ FAILS: '1', FAIL_WITH: TAG_RACE, HELM_PUSH_RETRY_SECONDS: undefined });
  assert.equal(once.status, 0);
  assert.deepEqual(once.sleeps, ['15']);
});

test('HELM_PUSH_RETRY_SECONDS with a leading zero is read in base 10', async () => {
  for (const [given, waits] of [['08', ['8', '16']], ['010', ['10', '20']]]) {
    const { status, sleeps } = await run({ FAILS: '2', FAIL_WITH: TAG_RACE, HELM_PUSH_RETRY_SECONDS: given });
    assert.equal(status, 0, given);
    assert.deepEqual(sleeps, waits, given);
  }
});

test('a push that succeeds, or fails for another reason, does not wait', async () => {
  assert.deepEqual((await run({ HELM_PUSH_RETRY_SECONDS: undefined })).sleeps, []);
  assert.deepEqual((await run({ FAILS: '9', FAIL_WITH: 'Error: chart file not found', HELM_PUSH_RETRY_SECONDS: undefined })).sleeps, []);
});

test('the tag race on every try ends after HELM_PUSH_TRIES tries with helm\'s status and a warning', async () => {
  const { status, stdout, calls } = await run({ FAILS: '9', FAIL_WITH: TAG_RACE, FAIL_STATUS: '7' });
  assert.equal(status, 7);
  assert.equal(calls.length, 4);
  assert.match(stdout, /::warning::ghcr did not find the manifest helm pushed for \/tmp\/chart\/agentrun-0\.1\.0-beta\.99\.tgz in 4 tries/);
  const two = await run({ FAILS: '9', FAIL_WITH: TAG_RACE, HELM_PUSH_TRIES: '2' });
  assert.equal(two.calls.length, 2);
});

test('any other failure ends at once with helm\'s status', async () => {
  for (const FAIL_WITH of [
    'Error: unexpected status from POST request to https://ghcr.io/v2/parcha-ai/charts/agentrun/blobs/uploads/: 403 Forbidden',
    'Error: failed to perform "Push" on destination: sha256:581131e5: not found',
    'Error: failed to perform "Tag" on destination: sha256:581131e5: denied',
    'Error: chart file not found',
  ]) {
    const { status, calls } = await run({ FAILS: '9', FAIL_WITH, FAIL_STATUS: '3' });
    assert.equal(status, 3, FAIL_WITH);
    assert.equal(calls.length, 1, FAIL_WITH);
  }
});

test('tries and seconds that are not numbers are refused before helm runs', async () => {
  for (const env of [{ HELM_PUSH_TRIES: '0' }, { HELM_PUSH_TRIES: 'x' }, { HELM_PUSH_RETRY_SECONDS: '-1' }]) {
    const { status, stderr, calls } = await run(env);
    assert.equal(status, 2, JSON.stringify(env));
    assert.match(stderr, /HELM_PUSH_TRIES is a count from 1/);
    assert.deepEqual(calls, []);
  }
});
