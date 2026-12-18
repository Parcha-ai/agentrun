// scripts/helm-push-retry.sh against a stub helm: a push whose tag could not find the manifest it had just uploaded is tried again, a
// bounded number of times; any other failure, and the last try, end with helm's exit status. The stub fails the first FAILS tries
// with FAIL_WITH, then succeeds.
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

async function run(env, args = ARGS) {
  const dir = await mkdtemp(join(tmpdir(), 'helm-push-retry-'));
  try {
    await mkdir(join(dir, 'bin'));
    // Stub helm: logs each call, fails while fewer than FAILS calls came before (printing FAIL_WITH, exit FAIL_STATUS), then succeeds.
    await writeFile(join(dir, 'bin/helm'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
n=$(wc -l < "${dir}/calls")
if [ "$n" -le "\${FAILS:-0}" ]; then printf '%s\\n' "$FAIL_WITH" >&2; exit "\${FAIL_STATUS:-1}"; fi
echo "Pushed: ghcr.io/parcha-ai/charts/agentrun:0.1.0-beta.99"
`);
    await chmod(join(dir, 'bin/helm'), 0o755);
    const done = await exec('bash', [script, ...args], { env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HELM_PUSH_RETRY_SECONDS: '0', ...env } })
      .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
    const calls = (await readFile(join(dir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return { ...done, calls };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a push that succeeds is run once, with the arguments given, and says what helm said', async () => {
  const { status, stdout, calls } = await run({});
  assert.equal(status, 0);
  assert.deepEqual(calls, [`push ${ARGS.join(' ')}`]);
  assert.match(stdout, /^Pushed: ghcr\.io\/parcha-ai\/charts\/agentrun:0\.1\.0-beta\.99$/m);
});

test('a push whose tag could not find the manifest it uploaded is tried again until it succeeds, saying each try', async () => {
  const { status, stdout, calls } = await run({ FAILS: '2', FAIL_WITH: TAG_RACE });
  assert.equal(status, 0);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call === `push ${ARGS.join(' ')}`), 'the same push each time');
  assert.equal(stdout.split('\n').filter(line => line === TAG_RACE).length, 2, 'each failed try\'s output is printed');
  assert.match(stdout, /try 1 of 4\): trying again in 0 s\./);
  assert.match(stdout, /try 2 of 4\): trying again in 0 s\./);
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
