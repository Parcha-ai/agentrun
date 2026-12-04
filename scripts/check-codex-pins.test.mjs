// scripts/check-codex-pins.mjs on tarballs made here: each pin that does not hold is named, for any target, with no
// network. The published packages themselves are read by the script's own run (ci.yml's checks shard, the release).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPins, codexPins, hashTarball } from './check-codex-pins.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const TARGETS = [
  { target: 'x86_64-unknown-linux-musl', pkg: 'linux-x64' },
  { target: 'aarch64-apple-darwin', pkg: 'darwin-arm64' },
];

/** A platform package's tarball for `target`, as npm packs one, with `files` (relative to package/) in it. */
function tarball(dir, name, files, format = 'pax') {
  const root = join(dir, `${name}-tree`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, 'package', path, '..'), { recursive: true });
    writeFileSync(join(root, 'package', path), text);
  }
  const at = join(dir, `${name}.tgz`);
  execFileSync('tar', [`--format=${format}`, '-czf', at, '-C', root, 'package']);
  return readFileSync(at);
}

/** The packages for TARGETS, their pins as the dist's would be, and a fetch that serves them by url. */
function published(dir, change = {}) {
  const served = new Map();
  const pins = { version: '9.9.9', targets: TARGETS, binary: {}, host: {}, integrity: {} };
  for (const { target, pkg } of TARGETS) {
    const files = {
      'package.json': `{"name":"@openai/codex-${pkg}"}`,
      [`vendor/${target}/bin/codex`]: `codex for ${target}`,
      [`vendor/${target}/bin/codex-code-mode-host`]: `host for ${target}`,
      [`vendor/${target}/codex-resources/bwrap`]: 'bwrap',
      ...(change.files?.[target] ?? {}),
    };
    for (const [path, text] of Object.entries(files)) if (text === undefined) delete files[path];
    const bytes = tarball(dir, pkg, files);
    served.set(`https://registry.example/@openai/codex/-/codex-9.9.9-${pkg}.tgz`, bytes);
    pins.binary[target] = sha256(`codex for ${target}`);
    pins.host[target] = sha256(`host for ${target}`);
    pins.integrity[`@openai/codex-${pkg}`] = integrityOf(bytes);
  }
  change.pins?.(pins);
  const fetch = async (url) => (served.has(url) ? new Response(served.get(url)) : new Response('not found', { status: 404 }));
  return { pins, fetch, registry: 'https://registry.example' };
}

function inScratch(body) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-pins-'));
    try {
      await body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const check = ({ pins, fetch, registry }) => checkPins(pins, { fetch, registry });

test('pins that are the packages\' builds hold', inScratch(async (dir) => {
  assert.deepEqual(await check(published(dir)), []);
}));

test('a code-mode host pin that is not the package\'s host is named, for a target this machine is not', inScratch(async (dir) => {
  const problems = await check(published(dir, { pins: (pins) => { pins.host['aarch64-apple-darwin'] = '0'.repeat(64); } }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^aarch64-apple-darwin: the package's code-mode host is [0-9a-f]{64}, not the pinned 0{64}$/);
}));

test('a binary pin that is not the package\'s binary is named', inScratch(async (dir) => {
  const problems = await check(published(dir, { pins: (pins) => { pins.binary['x86_64-unknown-linux-musl'] = '1'.repeat(64); } }));
  assert.deepEqual(problems.map((line) => line.split(':')[0]), ['x86_64-unknown-linux-musl']);
  assert.match(problems[0], /binary is [0-9a-f]{64}, not the pinned 1{64}/);
}));

test('a package that is not the pinned integrity is refused, whatever it holds', inScratch(async (dir) => {
  const problems = await check(published(dir, { pins: (pins) => { pins.integrity['@openai/codex-darwin-arm64'] = 'sha512-AAAA'; } }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^aarch64-apple-darwin: .* is sha512-.*, not the pinned integrity sha512-AAAA$/);
}));

test('a package with no code-mode host is named, not passed', inScratch(async (dir) => {
  const problems = await check(published(dir, { files: { 'x86_64-unknown-linux-musl': { 'vendor/x86_64-unknown-linux-musl/bin/codex-code-mode-host': undefined } } }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /holds no package\/vendor\/x86_64-unknown-linux-musl\/bin\/codex-code-mode-host$/);
}));

test('a host only elsewhere in the package (codex-resources) is not the one checked', inScratch(async (dir) => {
  const target = 'aarch64-apple-darwin';
  const problems = await check(published(dir, { files: { [target]: { [`vendor/${target}/bin/codex-code-mode-host`]: undefined, [`vendor/${target}/codex-resources/codex-code-mode-host`]: `host for ${target}` } } }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /holds no package\/vendor\/aarch64-apple-darwin\/bin\/codex-code-mode-host$/);
}));

test('a target with no host pin, no binary pin or no integrity is named without a fetch', inScratch(async (dir) => {
  const { pins, registry } = published(dir, { pins: (pins) => { delete pins.host['x86_64-unknown-linux-musl']; delete pins.integrity['@openai/codex-darwin-arm64']; } });
  const fetched = [];
  const problems = await checkPins(pins, { registry, fetch: async (url) => { fetched.push(url); return new Response('', { status: 404 }); } });
  assert.deepEqual(fetched, []);
  assert.deepEqual(problems, ['x86_64-unknown-linux-musl: no code-mode host sha256 is pinned', 'aarch64-apple-darwin: no package integrity is pinned']);
}));

test('a pinned target with no platform package is named', inScratch(async (dir) => {
  const problems = await check(published(dir, { pins: (pins) => { pins.host['riscv64gc-unknown-linux-musl'] = '2'.repeat(64); } }));
  assert.deepEqual(problems, ['riscv64gc-unknown-linux-musl: pinned, but no platform package is known for it']);
}));

test('a package the registry does not serve is named', inScratch(async (dir) => {
  const { pins, registry } = published(dir);
  const problems = await checkPins(pins, { registry, fetch: async () => new Response('gone', { status: 404 }) });
  assert.equal(problems.length, 2);
  for (const line of problems) assert.match(line, /answered 404$/);
}));

test('long paths are read in each tar format (pax, ustar\'s prefix, GNU\'s long name)', inScratch(async (dir) => {
  const deep = `vendor/${'d'.repeat(60)}/${'e'.repeat(60)}/bin/codex-code-mode-host`;
  for (const format of ['pax', 'ustar', 'gnu']) {
    const bytes = tarball(dir, `long-${format}`, { [deep]: 'deep host', 'small.txt': 'x'.repeat(513) }, format);
    const read = await hashTarball(new Response(bytes).body, [`package/${deep}`]);
    assert.deepEqual(read.files, { [`package/${deep}`]: sha256('deep host') }, format);
    assert.equal(read.integrity, integrityOf(bytes), format);
  }
}));

test('the built Codex package pins a binary, a code-mode host and a package integrity for each of its four platforms', async () => {
  const pins = await codexPins();
  assert.deepEqual(pins.targets.map((each) => each.target).sort(), ['aarch64-apple-darwin', 'aarch64-unknown-linux-musl', 'x86_64-apple-darwin', 'x86_64-unknown-linux-musl']);
  for (const { target, pkg } of pins.targets) {
    assert.match(pins.binary[target] ?? '', /^[0-9a-f]{64}$/, `${target} binary`);
    assert.match(pins.host[target] ?? '', /^[0-9a-f]{64}$/, `${target} host`);
    assert.match(pins.integrity[`@openai/codex-${pkg}`] ?? '', /^sha512-/, `${pkg} integrity`);
  }
  assert.deepEqual(Object.keys(pins.host).sort(), pins.targets.map((each) => each.target).sort());
});
