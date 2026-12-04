// Each pinned Codex binary and code-mode host checked against the published platform package it was read from, for
// every target the pins list, not only this machine's. The package's tarball is fetched from the registry and held to
// its npm integrity (CODEX_NPM_INTEGRITY); the sha256 of its `vendor/<target>/bin/codex` must be CODEX_BINARY_SHA256's
// and of its `vendor/<target>/bin/codex-code-mode-host` CODE_MODE_HOST_SHA256's. The adapter checks both at every
// Codex start (verify.ts), so a wrong pin refuses every Codex start on its platform, not code mode alone, and a machine
// of this one's platform tests only its own. Reads the built Codex package (its dist): run after the build.
//
//   node scripts/check-codex-pins.mjs [--registry <url>]
//
// Each tarball is streamed through the hashes, never held whole. Exits 1 naming each pin that does not hold.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { isMain } from './is-main.mjs';

const DIST = new URL('../packages/run-adapters-codex/dist/', import.meta.url);
const PLATFORMS = [['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64']];

/** The Codex package's pins (its built dist), as `checkPins` reads them. */
export async function codexPins(dist = DIST) {
  const { CODEX_VERSION, codexTarget } = await import(new URL('binary.js', dist).href);
  const { CODE_MODE_HOST_SHA256, CODEX_BINARY_SHA256, CODEX_NPM_INTEGRITY } = await import(new URL('versions.js', dist).href);
  const targets = PLATFORMS.map(([platform, arch]) => codexTarget(platform, arch)).filter(Boolean);
  return { version: CODEX_VERSION, targets, binary: CODEX_BINARY_SHA256, host: CODE_MODE_HOST_SHA256, integrity: CODEX_NPM_INTEGRITY };
}

/** The files a gzipped tar `stream` holds at `wanted` (paths inside it), each one's sha256, and the npm integrity
 *  (`sha512-<base64>`) of the stream's bytes as they came. Each file is hashed as it passes; nothing is kept whole. */
export async function hashTarball(stream, wanted) {
  const whole = createHash('sha512');
  const gunzip = createGunzip();
  const fed = (async () => {
    try {
      for await (const chunk of stream) {
        whole.update(chunk);
        if (!gunzip.write(chunk)) await new Promise((resolve) => gunzip.once('drain', resolve));
      }
      gunzip.end();
    } catch (error) {
      gunzip.destroy(error);
    }
  })();
  const files = {};
  let buf = Buffer.alloc(0);
  let entry; // the entry whose body is being read: { name, left, pad, hash?, pax?, long? }
  let paxPath; // the path a pax header gives the entry after it
  let ended = false;
  for await (const chunk of gunzip) {
    if (ended) continue;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (entry) {
        const take = Math.min(entry.left, buf.length);
        entry.hash?.update(buf.subarray(0, take));
        entry.pax?.push(buf.subarray(0, take));
        entry.left -= take;
        buf = buf.subarray(take);
        if (entry.left > 0 || buf.length < entry.pad) break;
        buf = buf.subarray(entry.pad);
        if (entry.hash) files[entry.name] = entry.hash.digest('hex');
        if (entry.pax) {
          const text = Buffer.concat(entry.pax).toString('utf8');
          paxPath = entry.long ? text.replace(/\0[\s\S]*$/, '') : /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text)?.[1];
        }
        entry = undefined;
        continue;
      }
      if (buf.length < 512) break;
      const header = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (header.every((byte) => byte === 0)) {
        ended = true;
        break;
      }
      const field = (at, length) => header.subarray(at, at + length).toString('utf8').replace(/\0[\s\S]*$/, '');
      const size = parseInt(field(124, 12).trim() || '0', 8);
      const type = header[156] ? String.fromCharCode(header[156]) : '0';
      const prefix = field(345, 155);
      const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      const pad = (512 - (size % 512)) % 512;
      // A pax header (x) or a GNU long name (L): its body names the entry after it.
      if (type === 'x' || type === 'L') {
        entry = { name, left: size, pad, pax: [], long: type === 'L' };
        continue;
      }
      paxPath = undefined;
      entry = { name, left: size, pad, ...(type === '0' && wanted.includes(name) ? { hash: createHash('sha256') } : {}) };
    }
  }
  await fed;
  return { integrity: `sha512-${whole.digest('base64')}`, files };
}

/** What does not hold of `pins` (as `codexPins` gives them), each a line naming the pin; `fetch` reads the tarballs. */
export async function checkPins(pins, { registry = 'https://registry.npmjs.org', fetch = globalThis.fetch, log = () => {} } = {}) {
  const problems = [];
  const known = new Set(pins.targets.map((each) => each.target));
  for (const target of new Set([...Object.keys(pins.binary), ...Object.keys(pins.host)])) {
    if (!known.has(target)) problems.push(`${target}: pinned, but no platform package is known for it`);
  }
  for (const { target, pkg } of pins.targets) {
    const integrity = pins.integrity[`@openai/codex-${pkg}`];
    const binary = pins.binary[target];
    const host = pins.host[target];
    if (!integrity || !binary || !host) {
      problems.push(`${target}: ${[!integrity && 'no package integrity', !binary && 'no binary sha256', !host && 'no code-mode host sha256'].filter(Boolean).join(', ')} is pinned`);
      continue;
    }
    const url = `${registry.replace(/\/$/, '')}/@openai/codex/-/codex-${pins.version}-${pkg}.tgz`;
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      problems.push(`${target}: ${url} answered ${response.status}`);
      continue;
    }
    const binaryAt = `package/vendor/${target}/bin/codex`;
    const hostAt = `package/vendor/${target}/bin/codex-code-mode-host`;
    const read = await hashTarball(Readable.fromWeb(response.body), [binaryAt, hostAt]);
    const found = [];
    if (read.integrity !== integrity) found.push(`${target}: ${url} is ${read.integrity}, not the pinned integrity ${integrity}`);
    for (const [what, at, pin] of [['binary', binaryAt, binary], ['code-mode host', hostAt, host]]) {
      if (read.files[at] === undefined) found.push(`${target}: ${url} holds no ${at}`);
      else if (read.files[at] !== pin) found.push(`${target}: the package's ${what} is ${read.files[at]}, not the pinned ${pin}`);
    }
    log(`${target} (${pkg}): ${found.length ? 'does not hold' : 'the binary and the code-mode host are the pinned builds'}`);
    problems.push(...found);
  }
  return problems;
}

if (isMain(import.meta)) {
  const at = process.argv.indexOf('--registry');
  const problems = await checkPins(await codexPins(), { ...(at > 0 ? { registry: process.argv[at + 1] } : {}), log: (line) => console.log(line) });
  if (problems.length) {
    console.error(`Codex pins: ${problems.length} do not hold:\n${problems.join('\n')}`);
    process.exit(1);
  }
}
