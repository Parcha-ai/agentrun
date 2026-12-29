import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./ci-server-image.sh', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-server-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Docker can fail after writing output that the next command accepts.
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$1" in
  image) echo sha256:sample ;;
  save) echo partial; exit "$SAVE_STATUS" ;;
  load) cat >/dev/null; echo "Loaded image: sample"; exit "$LOAD_STATUS" ;;
  tag) touch "$MARKER" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, 'zstd'), `#!/bin/sh
if [ "$2" = -dc ]; then cat "$3"; else cat > "$5"; fi
`, { mode: 0o755 });
  const marker = join(dir, 'tagged');
  const run = (command, env) => spawnSync(script, [command, dir, 'sample'], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, MARKER: marker, SAVE_STATUS: '0', LOAD_STATUS: '0', ...env },
    encoding: 'utf8',
  });
  return { run, marker, dir };
}

test('a successful round trip tags the loaded image', (t) => {
  const { run, marker } = fixture(t);
  assert.equal(run('save').status, 0);
  assert.equal(run('load').status, 0);
  assert.ok(existsSync(marker));
});

test('a failed docker save cannot publish image metadata', (t) => {
  const { run, dir } = fixture(t);
  const result = run('save', { SAVE_STATUS: '17' });
  assert.equal(result.status, 17, result.stderr);
  assert.ok(!existsSync(join(dir, 'image.env')));
});

test('a failed docker load cannot tag an image even if it printed a name', (t) => {
  const { run, marker } = fixture(t);
  assert.equal(run('save').status, 0);
  const result = run('load', { LOAD_STATUS: '23' });
  assert.equal(result.status, 23, result.stderr);
  assert.ok(!existsSync(marker));
});
