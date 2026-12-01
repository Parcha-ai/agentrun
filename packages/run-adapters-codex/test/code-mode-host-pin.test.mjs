// Codex runs code mode's JavaScript (a code-mode model's `exec`) in a second binary, codex-code-mode-host, which it finds
// from its own executable's real path: in a package's layout (a codex-package.json in the folder above its bin), its
// `codex-resources/codex-code-mode-host` when that is a file; else the one in its own bin directory. The adapter checks
// that binary's sha256 against the pin as it checks Codex's own, and any host in the other place too, so a host that is
// not the pinned build is refused before anything runs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
 *  `codex-resources/codex-code-mode-host` with those contents, and Codex's codex-package.json when `json`. */
function packageWith({ bin, resources, json = false } = {}) {
  const dir = join(ROOT, `pkg-${++n}`);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'codex-resources'), { recursive: true });
  const codex = join(dir, 'bin', 'codex');
  writeFileSync(codex, `#!/bin/sh\necho "codex-cli ${CODEX_VERSION}"\n`);
  chmodSync(codex, 0o755);
  if (bin !== undefined) writeFileSync(join(dir, 'bin', 'codex-code-mode-host'), bin);
  if (resources !== undefined) writeFileSync(join(dir, 'codex-resources', 'codex-code-mode-host'), resources);
  if (json) writeFileSync(join(dir, 'codex-package.json'), JSON.stringify({ layoutVersion: 1, version: CODEX_VERSION, entrypoint: 'bin/codex', resourcesDir: 'codex-resources', pathDir: 'codex-path' }));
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

  test(`${name}: a host in Codex's resources that is not the pinned build is refused, whatever is in bin, with a package file or without`, async () => {
    for (const json of [true, false]) {
      const p = packageWith({ bin: 'the pinned host', resources: 'another host', json });
      const result = await verify({ path: p.codex }, p.pins);
      assert.ok(hostMismatch(p.pins.hostSha256, sha('another host'), join(p.dir, 'codex-resources', 'codex-code-mode-host'))(result), shown(result));
    }
  });

  test(`${name}: no code-mode host is not installed; the pinned one passes in bin, or in resources in a package's layout`, async () => {
    const none = packageWith();
    const missing = await verify({ path: none.codex }, none.pins);
    assert.ok(missing instanceof CodexNotInstalled, shown(missing));
    for (const where of [{ bin: 'the pinned host' }, { bin: 'the pinned host', json: true }, { resources: 'the pinned host', json: true }]) {
      const p = packageWith(where);
      assert.deepEqual(await verify({ path: p.codex }, p.pins), { path: p.codex });
    }
  });

  test(`${name}: with no codex-package.json Codex runs the host in its bin, not its resources: the pinned one in resources is no host, and one in bin is checked`, async () => {
    const alone = packageWith({ resources: 'the pinned host' });
    const missing = await verify({ path: alone.codex }, alone.pins);
    assert.ok(missing instanceof CodexNotInstalled && missing.message.includes(join(alone.dir, 'bin', 'codex-code-mode-host')), shown(missing));
    const shadowed = packageWith({ resources: 'the pinned host', bin: 'another host' });
    const result = await verify({ path: shadowed.codex }, shadowed.pins);
    assert.ok(hostMismatch(shadowed.pins.hostSha256, sha('another host'), join(shadowed.dir, 'bin', 'codex-code-mode-host'))(result), shown(result));
  });

  test(`${name}: Codex reached through a link: the host checked is the one beside the file it links to, where Codex runs from`, async () => {
    const real = packageWith({ bin: 'another host' });
    const named = packageWith({ bin: 'the pinned host' });
    rmSync(named.codex);
    symlinkSync(real.codex, named.codex);
    const result = await verify({ path: named.codex }, named.pins);
    assert.ok(hostMismatch(named.pins.hostSha256, sha('another host'), join(real.dir, 'bin', 'codex-code-mode-host'))(result), shown(result));
  });

  test(`${name}: a host replaced after a check that passed is checked again in the same process, the binary unchanged`, async () => {
    const p = packageWith({ bin: 'the pinned host' });
    assert.deepEqual(await verify({ path: p.codex }, p.pins), { path: p.codex });
    const host = join(p.dir, 'bin', 'codex-code-mode-host');
    writeFileSync(`${host}.new`, 'another host');
    renameSync(`${host}.new`, host);
    const result = await verify({ path: p.codex }, p.pins);
    assert.ok(hostMismatch(p.pins.hostSha256, sha('another host'), host)(result), shown(result));
    // A host that is a link, pointed elsewhere after a check that passed: checked again.
    const q = packageWith();
    const good = join(q.dir, 'good-host');
    const bad = join(q.dir, 'bad-host');
    writeFileSync(good, 'the pinned host');
    writeFileSync(bad, 'another host');
    const link = join(q.dir, 'bin', 'codex-code-mode-host');
    symlinkSync(good, link);
    assert.deepEqual(await verify({ path: q.codex }, q.pins), { path: q.codex });
    symlinkSync(bad, `${link}.l`);
    renameSync(`${link}.l`, link);
    assert.ok(hostMismatch(q.pins.hostSha256, sha('another host'), link)(await verify({ path: q.codex }, q.pins)), 'a retargeted host link was answered from the cache');
  });

  test(`${name}: a platform the pins list no code-mode host for is refused, never run unchecked; pins of a caller's own may opt out with null`, async () => {
    const p = packageWith({ bin: 'another host' });
    const unknown = codexPins(null);
    assert.equal(unknown.hostSha256, undefined);
    const result = await verify({ path: p.codex }, { ...unknown, sha256: p.pins.sha256 });
    assert.ok(result instanceof CodexPinMismatch && result.pin === 'code_mode_host_sha256' && /code-mode host/.test(result.message), shown(result));
    assert.deepEqual(await verify({ path: p.codex }, { ...p.pins, hostSha256: null }), { path: p.codex });
  });
}
