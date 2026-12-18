// scripts/npm-publish-signed.sh against a stub npm: a publish Sigstore did not sign is tried again, a bounded number of times; any
// other failure, and the last try, end with npm's exit status. The stub fails the first FAILS tries with FAIL_WITH, then succeeds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./npm-publish-signed.sh', import.meta.url));
const TLOG = 'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (500) unexpected result from transparency log';
const ARGS = ['.release/packages/a.tgz', '--ignore-scripts', '--access', 'public', '--tag', 'latest', '--provenance', '--registry=https://registry.npmjs.org/'];

async function run(env, args = ARGS) {
  const dir = await mkdtemp(join(tmpdir(), 'npm-publish-signed-'));
  try {
    await mkdir(join(dir, 'bin'));
    // Stub npm: logs each call, fails while fewer than FAILS calls came before (printing FAIL_WITH, exit FAIL_STATUS), then succeeds.
    await writeFile(join(dir, 'bin/npm'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
n=$(wc -l < "${dir}/calls")
if [ "$n" -le "\${FAILS:-0}" ]; then printf '%s\\n' "$FAIL_WITH" >&2; exit "\${FAIL_STATUS:-1}"; fi
echo "+ @scope/a@0.1.0-beta.99"
`);
    await chmod(join(dir, 'bin/npm'), 0o755);
    const done = await exec('bash', [script, ...args], { env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, NPM_PUBLISH_RETRY_SECONDS: '0', ...env } })
      .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
    const calls = (await readFile(join(dir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return { ...done, calls };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a publish that succeeds is run once, with the arguments given, and says what npm said', async () => {
  const { status, stdout, calls } = await run({});
  assert.equal(status, 0);
  assert.deepEqual(calls, [`publish ${ARGS.join(' ')}`]);
  assert.match(stdout, /^\+ @scope\/a@0\.1\.0-beta\.99$/m);
});

test('a publish Sigstore did not sign is tried again until it succeeds, saying each try', async () => {
  for (const code of ['TLOG_CREATE_ENTRY_ERROR', 'CA_CREATE_SIGNING_CERTIFICATE_ERROR', 'TSA_CREATE_TIMESTAMP_ERROR']) {
    const { status, stdout, calls } = await run({ FAILS: '2', FAIL_WITH: `npm error code ${code}` });
    assert.equal(status, 0, code);
    assert.equal(calls.length, 3, code);
    assert.ok(calls.every(call => call === calls[0]), 'the same publish each time');
    assert.deepEqual(stdout.match(/^Sigstore did not sign the provenance of \.release\/packages\/a\.tgz \(try \d of 4\).*$/gm)?.length, 2, code);
  }
});

test('the tries are bounded: after the last, it fails with npm\'s exit status and a warning', async () => {
  const { status, stdout, calls } = await run({ FAILS: '9', FAIL_WITH: TLOG, FAIL_STATUS: '7' });
  assert.equal(status, 7);
  assert.equal(calls.length, 4);
  assert.match(stdout, /^::warning::Sigstore did not sign the provenance of \.release\/packages\/a\.tgz in 4 tries; npm has none of it\.$/m);
  const two = await run({ FAILS: '9', FAIL_WITH: TLOG, NPM_PUBLISH_TRIES: '2' });
  assert.equal(two.calls.length, 2);
});

test('any other failure is not tried again: npm may have taken the upload', async () => {
  for (const said of ['npm error code E403\nnpm error 403 You cannot publish over the previously published versions', 'npm error code E500\nnpm error 500 Internal Server Error - PUT https://registry.npmjs.org/@scope%2fa', `npm error ${'TLOG_CREATE_ENTRY_ERROR'} named in passing`]) {
    const { status, calls, stdout } = await run({ FAILS: '9', FAIL_WITH: said, FAIL_STATUS: '1' });
    assert.equal(status, 1, said);
    assert.equal(calls.length, 1, said);
    assert.doesNotMatch(stdout, /trying again/, said);
  }
});

test('the waits grow with each try, and bad settings are refused before any publish', async () => {
  const { stdout } = await run({ FAILS: '3', FAIL_WITH: TLOG, NPM_PUBLISH_RETRY_SECONDS: '0' });
  assert.deepEqual(stdout.match(/again in \d+ s/g), ['again in 0 s', 'again in 0 s', 'again in 0 s']);
  const source = await readFile(script, 'utf8');
  assert.match(source, /sleep "\$\(\(try \* seconds\)\)"/);
  for (const env of [{ NPM_PUBLISH_TRIES: '0' }, { NPM_PUBLISH_TRIES: 'x' }, { NPM_PUBLISH_RETRY_SECONDS: '-1' }]) {
    const bad = await run(env);
    assert.equal(bad.status, 2, JSON.stringify(env));
    assert.deepEqual(bad.calls, []);
  }
});
