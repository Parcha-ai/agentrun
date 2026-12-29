import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CREDENTIAL_FAMILIES, couldHoldCredential, credentialMatches } from './credential-shapes.mjs';
import { MACHINE_PATH } from './machine-path.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

const forbidden = [
  // The one machine-path rule, shared with verify-packages.mjs (machine-path.mjs says what it takes and what it leaves).
  ['machine_path', MACHINE_PATH],
  // No leading host group: it made the scan quadratic on a long run of host characters, and only the match's presence is used.
  ['internal_domain', /(?:code\.run|northflank\.com|ts\.net)\b/i],
];
// Northflank's domain counts as an internal domain: an address under it names a hosted deployment. Northflank is also a
// computer vendor, so each {path, url} pair below is reviewed in its file alone: the provider scorecard cites
// Northflank's public docs, and the Northflank provider's own files name its public API host (https and wss), docs and
// pricing page. Any other mention of the domain on the same line (a console URL under app., a host under the domain's own
// name), a host under the other internal domains, or the domain in any other file, still blocks.
const northflankPublic = /(?:https|wss):\/\/api\.northflank\.com(?![\w-]|\.[\w-])|https:\/\/northflank\.com\/(?:docs\/|pricing(?![\w-]|\.[\w-]))/g;
const vendorCitations = [
  { path: 'packages/computer/SCORECARD.md', url: /https:\/\/northflank\.com\/docs\//g },
  ...['src/northflank.ts', 'src/conformance/northflank.ts', 'test/northflank-provider.test.mjs', 'test/fake-northflank.mjs', 'README.md', 'SCORECARD.md', 'PROVIDERS.md']
    .map(file => ({ path: `packages/computer/${file}`, url: northflankPublic })),
];

// These files exist to exercise an exact credential shape. The exact path, family and line digest make any change
// to the reviewed fixture a new finding instead of exempting a directory or kind of test.
const credentialFixtures = new Map([
  [['packages/computer/test/lambda-provider.test.mjs', 'private-key-block', 'ae23cf8d4046079df932ba2100e440f62b969be790cff0381b4785a147022484'].join('\0'), 'Test regex that extracts the generated throwaway test key from the fake launch user_data; no key material.'],
  [['packages/serve/test/fixtures/scrub-negatives/sweep-shapes.txt', 'google-api-key', '6e77b41df2a619bdc87e832397387c1b794c540f92f0ab4e946a882b8daed384'].join('\0'), 'Known-shape boundary negative fixture.'],
  [['packages/serve/test/fixtures/scrub-negatives/code.txt', 'url-credential', '166d8142c81e0804fe2666ee6a2631a3371970be9c7e29d69b8725d7a79837bc'].join('\0'), 'Variable-reference negative fixture.'],
  [['packages/serve/test/fixtures/scrub-negatives/sweep-shapes.txt', 'url-credential', '11cb880c4fa3d2789683b04d0571c7f579eb9f9a628dd8e9d9a248fcf124e3ef'].join('\0'), 'Variable-reference negative fixture.'],
  [['packages/serve/test/fixtures/composio-webhook-vector.json', 'webhook-secret', 'dc2b62c03b762e1c8834d4cd411e3d41e3c346109595852f1eff8ef3c5cbb531'].join('\0'), 'Fixed webhook signature vector.'],
  [['packages/serve/test/fixtures/scrub-negatives/GRAY.md', 'slack-token', 'a7214123672297ed0abe76c53410f934eec32df96258e33badbefc541dd0477e'].join('\0'), 'Gray credential-shape fixture.'],
]);

export function scanSourceContent(path, content, families = CREDENTIAL_FAMILIES) {
  const findings = [], reviewed = [];
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const decoded = line.replace(/(?:%[0-9a-f]{2})+/gi, value => { try { return decodeURIComponent(value); } catch { return value; } });
    for (const [rule, pattern] of forbidden) {
      const expression = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
      const matches = new Set([...line.matchAll(expression), ...(decoded === line ? [] : decoded.matchAll(expression))].map(match => match[0]));
      for (const matched of matches) {
        const proof = { path, line: index + 1, rule, lineSha256: sha256(line) };
        const citations = vendorCitations.filter(pair => pair.path === path);
        const docsCitation = rule === 'internal_domain' && citations.length > 0 &&
          ![line, decoded].some(text => citations.reduce((rest, pair) => rest.replaceAll(pair.url, ''), text).toLowerCase().includes(matched.toLowerCase()));
        if (docsCitation) reviewed.push({ ...proof, reason: 'public vendor documentation citation' });
        else findings.push(proof);
      }
    }
    const seen = new Set();
    for (const text of decoded === line ? [line] : [line, decoded]) {
      if (!couldHoldCredential(text)) continue;
      for (const match of credentialMatches(text, families, 'source')) {
        const matched = text.slice(match.start, match.end);
        const key = `${match.id}\0${matched}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const proof = { path, line: index + 1, rule: match.id, lineSha256: sha256(line) };
        const reviewedFixture = credentialFixtures.get(`${path}\0${match.id}\0${proof.lineSha256}`);
        // Public examples/tests may use explicit fake credentials, never plausible secrets.
        const fakeCredential = match.id === 'quoted-credential-assignment' && /^(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)['"]?\s*[=:]\s*['"](?:fake-test-key|fake|test-key|example|your-key|YOUR_[A-Z_]+|not-a-secret)['"]$/i.test(matched);
        if (reviewedFixture) reviewed.push({ ...proof, reason: reviewedFixture });
        else if (fakeCredential) reviewed.push({ ...proof, reason: 'Explicit fake/example credential literal.' });
        else findings.push(proof);
      }
    }
  }
  return { findings, reviewed };
}

const forbid = [
  // The one machine-path rule, shared with export-source.mjs (machine-path.mjs says what it takes and what it leaves).
  ['machine-specific path', MACHINE_PATH],
  ['private service endpoint', /https?:\/\/(?:localhost\b|127\.\d+\.\d+\.\d+\b|10\.\d+\.\d+\.\d+\b|192\.168\.\d+\.\d+\b|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+\b|169\.254\.\d+\.\d+\b|[a-z0-9.-]+\.(?:internal|local|localhost)\b)/i],
];

export function assertArchiveContent(scanned, name, families = CREDENTIAL_FAMILIES) {
  const scannedDecoded = scanned.replace(/(?:%[0-9a-f]{2})+/gi, value => { try { return decodeURIComponent(value); } catch { return value; } });
  for (const [kind, pattern] of forbid) assert.ok(!pattern.test(scanned) && !pattern.test(scannedDecoded), `${kind} found in ${name}; content omitted`);
  const family = credentialMatches(scanned, families, 'archive')[0] ?? (scannedDecoded === scanned ? undefined : credentialMatches(scannedDecoded, families, 'archive')[0]);
  assert.ok(!family, `${family?.id} found in ${name}; content omitted`);
}
