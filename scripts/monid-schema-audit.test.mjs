// The monid schema audit against the tests' fake monid (serve's fixtures/faux-monid.mjs): no network, no real key.
// Reads the built packages, as the script does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import fakeMonid, { calls, KEY } from '../packages/serve/test/fixtures/faux-monid.mjs';
import { audit, auditSchema, grantsOf, totals } from './monid-schema-audit.mjs';

const SCRIPT = fileURLToPath(new URL('./monid-schema-audit.mjs', import.meta.url));

test('with no MONID_API_KEY it exits 2 with one line, and reads nothing', () => {
  const { MONID_API_KEY: _key, ...env } = process.env;
  const ran = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(ran.status, 2);
  assert.equal(ran.stdout, '');
  assert.equal(ran.stderr.trim().split('\n').length, 1, ran.stderr);
  assert.match(ran.stderr, /^monid-schema-audit: set MONID_API_KEY/);
});

test('one schema: what every harness refuses, Codex before and after lowering, and the Claude Agent CLI', async () => {
  const exa = { type: 'object', properties: { body: { type: 'object', properties: { outputSchema: { type: 'object', propertyNames: { pattern: '^[a-z]+$' } } } } } };
  const lowered = await auditSchema('monid:exa/answer', exa);
  assert.deepEqual(lowered.shared, []);
  assert.deepEqual([lowered.codex.before, lowered.codex.after, lowered.codex.refused], ['refused', 'lowered', []]);
  assert.ok(lowered.codex.lowered.includes('body.outputSchema: object, property names must match {"pattern":"^[a-z]+$"}'), JSON.stringify(lowered.codex.lowered));
  assert.deepEqual(lowered.claudeAgent, []);
  const tuple = await auditSchema('t', { type: 'object', properties: { p: { type: 'array', prefixItems: [{ type: 'string' }] } } });
  assert.deepEqual([tuple.codex.before, tuple.codex.after, tuple.codex.lowered], ['refused', 'refused', []]);
  assert.match(tuple.codex.refused[0], /^t: \/properties\/p\/prefixItems: prefixItems is not supported by Codex 0\.164\.0/);
  const root = await auditSchema('r', { type: 'object', anyOf: [{ required: ['a'] }] });
  assert.equal(root.claudeAgent.length, 1);
  assert.match(root.claudeAgent[0], /anyOf/);
  const plain = await auditSchema('p', { type: 'object', properties: { a: { type: 'string' } } });
  assert.deepEqual([plain.codex.before, plain.codex.after, plain.claudeAgent], ['ok', 'ok', []]);
  // A oneOf whose branches are only bounded was taken before; now it is offered as anyOf: ok -> lowered, not refused before.
  const bounded = await auditSchema('o', { type: 'object', properties: { p: { oneOf: [{ type: 'string', maxLength: 3 }, { type: 'number' }] } } });
  assert.deepEqual([bounded.codex.before, bounded.codex.after], ['ok', 'lowered']);
  // An untyped integer enum was refused before (Codex typed it string); the copy types it.
  const typed = await auditSchema('e', { type: 'object', properties: { n: { enum: [1, 2] } } });
  assert.deepEqual([typed.codex.before, typed.codex.after], ['refused', 'lowered']);
  // A tuple `items` is not 2020-12: every adapter refuses it when a run opens it, and Codex's save refuses it in its own words.
  const broken = await auditSchema('b', { type: 'object', properties: { p: { type: 'array', items: [{ type: 'string' }] } } });
  assert.ok(broken.shared.length > 0);
  assert.deepEqual([broken.codex.after, broken.codex.refused], ['refused', ['b: /properties/p/items: items (an array) is not supported by Codex 0.164.0 (it drops or retypes it)']]);
  assert.ok(broken.claudeAgent.length > 0, 'the Claude path reads the shared check too');
});

test('the fake listing, paged and inspected: each endpoint once, its verdicts by harness, and only reads sent', async () => {
  const from = calls.length;
  const { rows, failed } = await audit({ key: KEY, fetch: fakeMonid });
  assert.deepEqual(failed, []);
  const byTool = Object.fromEntries(rows.map((row) => [row.tool, row]));
  assert.equal(rows.length, Object.keys(byTool).length, 'each endpoint once');
  assert.deepEqual([byTool['monid:shapes/answer'].codex.before, byTool['monid:shapes/answer'].codex.after], ['refused', 'lowered']);
  assert.deepEqual([byTool['monid:shapes/pair'].codex.before, byTool['monid:shapes/pair'].codex.after], ['refused', 'refused']);
  assert.match(byTool['monid:shapes/pair'].codex.refused.join('\n'), /items \(an array\) is not supported by Codex/);
  assert.equal(byTool['monid:tagger/tag'].codex.after, 'refused');
  assert.deepEqual([byTool['monid:faux/person/enrich'].codex.after, byTool['monid:faux/person/enrich'].claudeAgent], ['ok', []]);
  const sum = totals(rows, failed);
  assert.equal(sum.endpoints, rows.length);
  assert.equal(sum.codexRefusedAfter, rows.filter((row) => row.codex?.after === 'refused').length);
  assert.ok(sum.codexRefusedBefore > sum.codexRefusedAfter, JSON.stringify(sum));
  assert.deepEqual([...new Set(calls.slice(from).map((call) => call.path))].sort(), ['/v1/endpoints', '/v1/inspect'], 'the listing and inspects alone: nothing is run');
});

test('--providers and --grants keep the audit to what they name; a grants file is one a line or a JSON array', async () => {
  const shapes = await audit({ key: KEY, fetch: fakeMonid, providers: new Set(['shapes']) });
  assert.deepEqual(shapes.rows.map((row) => row.tool).sort(), ['monid:shapes/answer', 'monid:shapes/pair']);
  const grants = grantsOf('# two\nmonid:tagger/*\nmonid:faux/person/enrich\n\n');
  assert.deepEqual(grants, [{ provider: 'tagger', endpoint: '*' }, { provider: 'faux', endpoint: '/person/enrich' }]);
  assert.deepEqual(grantsOf('["monid:shapes/answer"]'), [{ provider: 'shapes', endpoint: '/answer' }]);
  const named = await audit({ key: KEY, fetch: fakeMonid, grants });
  assert.deepEqual(named.rows.map((row) => row.tool), ['monid:tagger/tag', 'monid:faux/person/enrich']);
  assert.throws(() => grantsOf('mcp:fake/add'), /is not a monid grant/);
});
