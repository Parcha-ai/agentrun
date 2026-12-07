import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MACHINE_PATH } from './machine-path.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

const forbidden = [
  // The one machine-path rule, shared with verify-packages.mjs (machine-path.mjs says what it takes and what it leaves).
  ['machine_path', MACHINE_PATH],
  // No leading host group: it made the scan quadratic on a long run of host characters, and only the match's presence is used.
  ['internal_domain', /(?:code\.run|northflank\.com|ts\.net)\b/i],
  ['private_key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['provider_secret', /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{30,}\b/],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['credential_url', /https?:\/\/[^\s/:]+:[^\s/@]+@/],
  ['bearer_secret', /\bBearer\s+[A-Za-z0-9._-]{24,}/],
  ['literal_credential', /(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)['"]?\s*[=:]\s*['"][^'"\n]{8,}['"]/i],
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

export function scanSourceContent(path, content) {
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
        // Public examples/tests may use explicit fake credentials, never plausible secrets.
        const fakeCredential = rule === 'literal_credential' && /^(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)['"]?\s*[=:]\s*['"](?:fake-test-key|fake|test-key|example|your-key|YOUR_[A-Z_]+|not-a-secret)['"]$/i.test(matched);
        const citations = vendorCitations.filter(pair => pair.path === path);
        const docsCitation = rule === 'internal_domain' && citations.length > 0 &&
          ![line, decoded].some(text => citations.reduce((rest, pair) => rest.replaceAll(pair.url, ''), text).toLowerCase().includes(matched.toLowerCase()));
        if (fakeCredential) reviewed.push({ ...proof, reason: 'Explicit fake/example credential literal.' });
        else if (docsCitation) reviewed.push({ ...proof, reason: 'public vendor documentation citation' });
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
  ['embedded credential value', /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][A-Za-z0-9_./+=-]{24,}["']/i],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['provider secret', /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{30,}\b/],
  ['credential URL', /https?:\/\/[^\s/:]+:[^\s/@]+@/],
];

export function assertArchiveContent(scanned, name) {
  const scannedDecoded = scanned.replace(/(?:%[0-9a-f]{2})+/gi, value => { try { return decodeURIComponent(value); } catch { return value; } });
  for (const [kind, pattern] of forbid) assert.ok(!pattern.test(scanned) && !pattern.test(scannedDecoded), `${kind} found in ${name}; content omitted`);
}
