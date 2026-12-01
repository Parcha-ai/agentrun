// Codex runs code mode's JavaScript (a code-mode model's `exec`) in a second binary, codex-code-mode-host, which it finds
// beside itself: `<package>/codex-resources/codex-code-mode-host` when that is a file, else the one in its own bin
// directory. The adapter checks that binary's sha256 against the pin as it checks Codex's own, in the order Codex finds
// it, so a host that is not the pinned build is refused before anything runs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { codexTarget, findCodex } from '../dist/binary.js';
import { codexPins, verifyCodexBinary, verifyCodexBinaryAsync } from '../dist/verify.js';
import * as versions from '../dist/versions.js';

const { CODEX_VERSION, CodexNotInstalled, CodexPinMismatch } = versions;
const CODE_MODE_HOST_SHA256 = versions.CODE_MODE_HOST_SHA256 ?? {};

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sha = (text) => createHash('sha256').update(text).digest('hex');
let n = 0;

/** A platform package's layout: `bin/codex` (says the pinned version) and, when given, `bin/codex-code-mode-host` and
 *  `codex-resources/codex-code-mode-host` with those contents. */
function packageWith({ bin, resources } = {}) {
  const dir = join(ROOT, `pkg-${++n}`);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'codex-resources'), { recursive: true });
  const codex = join(dir, 'bin', 'codex');
  writeFileSync(codex, `#!/bin/sh\necho "codex-cli ${CODEX_VERSION}"\n`);
  chmodSync(codex, 0o755);
  if (bin !== undefined) writeFileSync(join(dir, 'bin', 'codex-code-mode-host'), bin);
  if (resources !== undefined) writeFileSync(join(dir, 'codex-resources', 'codex-code-mode-host'), resources);
  return { dir, codex, pins: { version: CODEX_VERSION, sha256: sha(`#!/bin/sh\necho "codex-cli ${CODEX_VERSION}"\n`), hostSha256: sha('the pinned host') } };
}
const shown = (r) => r instanceof Error ? String(r) : `the code-mode host was never checked: the binary passed as ${JSON.stringify(r)}`;
const hostMismatch = (expected, found, path) => (e) => e instanceof CodexPinMismatch && e.pin === 'code_mode_host_sha256' && e.expected === expected && e.found === found && e.path === path;

test('the pins name a code-mode host sha256 for every target the lookup knows', () => {
  for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64']]) {
    const target = codexTarget(platform, arch);
    assert.match(CODE_MODE_HOST_SHA256[target.target] ?? '', /^[0-9a-f]{64}$/, target.target);
    assert.equal(codexPins(target).hostSha256, CODE_MODE_HOST_SHA256[target.target]);
  }
});

test('the installed Codex (this repository pins it as a devDependency) and its code-mode host are the pinned builds', { skip: !findCodex() && 'no Codex installed for this platform' }, async () => {
  const found = findCodex();
  const result = await verifyCodexBinaryAsync(found);
  assert.ok(!(result instanceof Error), String(result));
  assert.ok(codexPins().hostSha256, 'this platform has a pinned code-mode host');
});

for (const [name, verify] of [['verifyCodexBinary', async (...args) => verifyCodexBinary(...args)], ['verifyCodexBinaryAsync', verifyCodexBinaryAsync]]) {
  test(`${name}: a code-mode host beside Codex that is not the pinned build is refused, typed, with its path`, async () => {
    const p = packageWith({ bin: 'another host' });
    const result = await verify({ path: p.codex }, p.pins);
    assert.ok(hostMismatch(p.pins.hostSha256, sha('another host'), join(p.dir, 'bin', 'codex-code-mode-host'))(result), shown(result));
  });

  test(`${name}: Codex's resources come first: a host there that is not the pinned build is refused, whatever is in bin`, async () => {
    const p = packageWith({ bin: 'the pinned host', resources: 'another host' });
    const result = await verify({ path: p.codex }, p.pins);
    assert.ok(hostMismatch(p.pins.hostSha256, sha('another host'), join(p.dir, 'codex-resources', 'codex-code-mode-host'))(result), shown(result));
  });

  test(`${name}: no code-mode host is not installed; the pinned one passes, in bin or in resources`, async () => {
    const none = packageWith();
    const missing = await verify({ path: none.codex }, none.pins);
    assert.ok(missing instanceof CodexNotInstalled, shown(missing));
    for (const where of [{ bin: 'the pinned host' }, { resources: 'the pinned host' }]) {
      const p = packageWith(where);
      assert.deepEqual(await verify({ path: p.codex }, p.pins), { path: p.codex });
    }
  });
}
