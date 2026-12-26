import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseKey, readLock, snapshotDependencies } from './pnpm-lock.mjs';
import { AUDIT_EXCEPTIONS, advisoryLines, advisoryReport, auditBlockers, expiredExceptions } from './audit-exceptions.mjs';

const advisory = (id, severity) => ({ source: 1, title: id, url: `https://github.com/advisories/${id}`, severity, range: '>=4.0.0 <5.0.12' });
const shrinkwrapped = 'node_modules/@earendil-works/pi-coding-agent/node_modules/brace-expansion';
const braceExpansion = (overrides = {}) => ({ name: 'brace-expansion', severity: 'high', isDirect: false, effects: [], nodes: [shrinkwrapped],
  via: [advisory('GHSA-q2hr-2g5m-vwhr', 'moderate'), advisory('GHSA-qhr7-859c-m2p7', 'high'), advisory('GHSA-6j4f-fj2g-mc7p', 'high')], ...overrides });
const audit = (vulnerabilities) => ({ vulnerabilities });
const before = Date.parse('2026-10-02T00:00:00Z');
// How the gate judges is tested on fixture exceptions: the two the real list carried while pi-coding-agent before 1.5.0
// pinned brace-expansion 5.0.9 and undici 8.10.2 in its own subtree.
const BRACE = { package: 'brace-expansion', under: 'node_modules/@earendil-works/pi-coding-agent/', advisories: ['GHSA-qhr7-859c-m2p7', 'GHSA-6j4f-fj2g-mc7p', 'GHSA-q2hr-2g5m-vwhr'], expires: '2026-12-01' };
const UNDICI = { package: 'undici', under: 'node_modules/@earendil-works/pi-coding-agent/', advisories: ['GHSA-xjj6-f33q-929c', 'GHSA-4qv8-2p9j-2685', 'GHSA-f72v-6w45-q472', 'GHSA-4w7w-5xrc-9h26', 'GHSA-2m5v-pch6-74hx', 'GHSA-qrxm-fqhp-jwvm', 'GHSA-9fm3-97px-rjf6', 'GHSA-55wc-3pg8-jfw6'], expires: '2026-11-13' };
const FIXTURES = [BRACE, UNDICI];

test('every real exception names a parent the lockfile holds, with the package under it: one whose copy left the tree is taken out', () => {
  // `under` is the path npm gives the parent in a consumer's install (the audit is a consumer's): in this repository's
  // lockfile, a snapshot of that parent that depends on the package.
  const lock = readLock(fileURLToPath(new URL('..', import.meta.url)));
  for (const exception of AUDIT_EXCEPTIONS.filter(exception => !exception.requiredBy)) {
    const held = [exception.under].flat().some(parent => {
      const name = parent.replace(/\/$/, '').split('node_modules/').at(-1);
      return Object.keys(lock.snapshots).some(key => parseKey(key).name === name && Object.hasOwn(snapshotDependencies(lock, key), exception.package));
    });
    assert.ok(held, `${exception.package} under ${exception.under}: no such copy in pnpm-lock.yaml`);
  }
});

test('every real requiredBy exception names packages the lockfile holds at those versions, each depending on the package: a bumped one is taken out', () => {
  const lock = readLock(fileURLToPath(new URL('..', import.meta.url)));
  for (const exception of AUDIT_EXCEPTIONS.filter(exception => exception.requiredBy)) {
    for (const [name, version] of Object.entries(exception.requiredBy)) {
      const held = Object.keys(lock.snapshots).some(key => parseKey(key).name === name && parseKey(key).version === version && Object.hasOwn(snapshotDependencies(lock, key), exception.package));
      assert.ok(held, `${exception.package} required by ${name}@${version}: no such snapshot in pnpm-lock.yaml`);
    }
  }
});

test('the three brace-expansion advisories under pi-coding-agent are accepted until the exception expires', () => {
  assert.deepEqual(auditBlockers(audit({ 'brace-expansion': braceExpansion() }), before, FIXTURES), {
    accepted: [{ package: 'brace-expansion', severity: 'high', advisories: ['GHSA-q2hr-2g5m-vwhr', 'GHSA-qhr7-859c-m2p7', 'GHSA-6j4f-fj2g-mc7p'], expires: '2026-12-01' }],
    blocking: [],
  });
  assert.deepEqual(auditBlockers(audit({ 'brace-expansion': braceExpansion() }), Date.parse('2026-12-01T00:00:00Z'), FIXTURES).blocking, [{ package: 'brace-expansion', severity: 'high' }]);
});

test('anything outside the exception still blocks', () => {
  const cases = {
    'another parent': braceExpansion({ nodes: [shrinkwrapped, 'node_modules/brace-expansion'] }),
    'another advisory': braceExpansion({ via: [advisory('GHSA-qhr7-859c-m2p7', 'high'), advisory('GHSA-aaaa-bbbb-cccc', 'high')] }),
    'a transitive cause': braceExpansion({ via: ['balanced-match'] }),
  };
  for (const [label, entry] of Object.entries(cases)) {
    assert.deepEqual(auditBlockers(audit({ 'brace-expansion': entry }), before, FIXTURES).blocking, [{ package: 'brace-expansion', severity: 'high' }], label);
  }
  assert.deepEqual(auditBlockers(audit({ minimatch: braceExpansion({ name: 'minimatch', severity: 'critical' }) }), before, FIXTURES).blocking, [{ package: 'minimatch', severity: 'critical' }]);
});

test('moderate and low entries never block', () => {
  assert.deepEqual(auditBlockers(audit({ glob: { severity: 'moderate', nodes: ['node_modules/glob'], via: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate')] } }), before, FIXTURES), { accepted: [], blocking: [] });
});

const stagehandZod = 'node_modules/@browserbasehq/stagehand/node_modules/zod';
const dependent = (name, via) => ({ name, severity: 'high', isDirect: false, effects: [], nodes: [`node_modules/${name}`], via });
const zodChain = (overrides = {}) => ({
  zod: { name: 'zod', severity: 'high', isDirect: false, effects: ['@browserbasehq/stagehand'], nodes: [stagehandZod], via: [advisory('GHSA-mrhx-c7xc-m3w5', 'high')] },
  '@browserbasehq/stagehand': dependent('@browserbasehq/stagehand', ['zod']),
  '@parcha/pi-browser': dependent('@parcha/pi-browser', ['@browserbasehq/stagehand', 'zod']),
  '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['@parcha/pi-browser']),
  ...overrides,
});
const chainNames = ['zod', '@browserbasehq/stagehand', '@parcha/pi-browser', '@parcha/agentrun-harness'];
// How a chain is judged is tested on a fixture list: the real one, plus an exception for Stagehand's own zod as the gate
// carried until Stagehand 4.4.0 (zod 4.6.6, fixed) removed it.
const ZOD = { package: 'zod', under: 'node_modules/@browserbasehq/stagehand/', advisories: ['GHSA-mrhx-c7xc-m3w5'], expires: '2026-11-06' };
const withZod = [...FIXTURES, ZOD];
const blocked = (vulnerabilities, now = before, exceptions = withZod) => auditBlockers(audit(vulnerabilities), now, exceptions).blocking.map(entry => entry.package).sort();

test("the real list accepts no zod: Stagehand's own zod, and each package it reaches, block", () => {
  assert.equal(AUDIT_EXCEPTIONS.some(exception => exception.package === 'zod'), false);
  assert.deepEqual(blocked(zodChain(), before, AUDIT_EXCEPTIONS), [...chainNames].sort());
});

test("an exception for one nested copy accepts it, and each package vulnerable only through it, until it expires", () => {
  assert.deepEqual(auditBlockers(audit(zodChain()), before, withZod), {
    accepted: chainNames.map(name => ({ package: name, severity: 'high', advisories: ['GHSA-mrhx-c7xc-m3w5'], expires: '2026-11-06' })),
    blocking: [],
  });
  assert.deepEqual(blocked(zodChain(), Date.parse('2026-11-06T00:00:00Z')), [...chainNames].sort(), 'an expired exception accepts nothing in the chain');
});

test('any other cause anywhere in the chain blocks every package it reaches', () => {
  const other = advisory('GHSA-aaaa-bbbb-cccc', 'high');
  const upFrom = name => chainNames.slice(chainNames.indexOf(name)).sort();
  const cases = [
    ['zod outside stagehand', zodChain({ zod: { ...zodChain().zod, nodes: [stagehandZod, 'node_modules/zod'] } }), upFrom('zod')],
    ['another zod advisory', zodChain({ zod: { ...zodChain().zod, via: [advisory('GHSA-mrhx-c7xc-m3w5', 'high'), other] } }), upFrom('zod')],
    ["stagehand's own advisory", zodChain({ '@browserbasehq/stagehand': dependent('@browserbasehq/stagehand', ['zod', other]) }), upFrom('@browserbasehq/stagehand')],
    ['another high package in the chain', zodChain({ '@parcha/pi-browser': dependent('@parcha/pi-browser', ['@browserbasehq/stagehand', 'undici']),
      undici: { name: 'undici', severity: 'high', isDirect: false, effects: [], nodes: ['node_modules/undici'], via: [advisory('GHSA-dddd-eeee-ffff', 'high')] } }), [...upFrom('@parcha/pi-browser'), 'undici'].sort()],
    ['an advisory of its own below high (the moderate allowance is only for causes named by package)', zodChain({ '@browserbasehq/stagehand': dependent('@browserbasehq/stagehand', ['zod', advisory('GHSA-gggg-hhhh-jjjj', 'low')]) }), upFrom('@browserbasehq/stagehand')],
    ['an advisory of its own without a severity', zodChain({ '@browserbasehq/stagehand': dependent('@browserbasehq/stagehand', ['zod', { url: 'https://github.com/advisories/GHSA-kkkk-mmmm-nnnn' }]) }), upFrom('@browserbasehq/stagehand')],
    ['a high entry whose causes are all below high (a report that does not add up)', zodChain({ '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['undici']),
      undici: { name: 'undici', severity: 'moderate', isDirect: false, effects: [], nodes: ['node_modules/undici'], via: [advisory('GHSA-dddd-eeee-ffff', 'moderate')] } }), upFrom('@parcha/agentrun-harness')],
    ['a cause the report does not list', zodChain({ '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['@parcha/pi-browser', 'missing']) }), upFrom('@parcha/agentrun-harness')],
    ['a cycle', zodChain({ '@browserbasehq/stagehand': dependent('@browserbasehq/stagehand', ['zod', '@parcha/agentrun-harness']) }), upFrom('@browserbasehq/stagehand')],
  ];
  for (const [label, vulnerabilities, expected] of cases) assert.deepEqual(blocked(vulnerabilities), expected, label);
});

test('a package reached through two accepted exceptions carries both advisories and the earlier expiry', () => {
  const both = { ...zodChain(), 'brace-expansion': braceExpansion(), '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['@parcha/pi-browser', 'brace-expansion']) };
  assert.deepEqual(auditBlockers(audit(both), before, withZod).accepted.find(entry => entry.package === '@parcha/agentrun-harness'),
    { package: '@parcha/agentrun-harness', severity: 'high', advisories: ['GHSA-mrhx-c7xc-m3w5', 'GHSA-q2hr-2g5m-vwhr', 'GHSA-qhr7-859c-m2p7', 'GHSA-6j4f-fj2g-mc7p'], expires: '2026-11-06' });
});

test('a moderate or low package beside the accepted chain blocks nothing, and is never accepted or merged into it', () => {
  const moderate = (name, via) => ({ ...dependent(name, via), severity: 'moderate' });
  const vulnerabilities = zodChain({
    '@parcha/pi-browser': dependent('@parcha/pi-browser', ['@browserbasehq/stagehand', '@earendil-works/pi-coding-agent']),
    '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['@parcha/agentrun-serve', '@parcha/pi-browser']),
    '@earendil-works/pi-coding-agent': moderate('@earendil-works/pi-coding-agent', ['undici']),
    '@parcha/agentrun-serve': moderate('@parcha/agentrun-serve', ['@earendil-works/pi-coding-agent']),
    undici: { name: 'undici', severity: 'moderate', isDirect: false, effects: [], nodes: ['node_modules/undici'], via: [advisory('GHSA-dddd-eeee-ffff', 'moderate')] },
  });
  assert.deepEqual(auditBlockers(audit(vulnerabilities), before, withZod), {
    accepted: chainNames.map(name => ({ package: name, severity: 'high', advisories: ['GHSA-mrhx-c7xc-m3w5'], expires: '2026-11-06' })),
    blocking: [],
  });
});

const codingAgentUndici = 'node_modules/@earendil-works/pi-coding-agent/node_modules/undici';
const diskUndici = 'node_modules/disk/node_modules/undici';
// The three from 2026-10-24, then the five published by 2026-10-27, all fixed in 8.12.2.
const undiciAdvisories = [advisory('GHSA-4qv8-2p9j-2685', 'moderate'), advisory('GHSA-f72v-6w45-q472', 'moderate'), advisory('GHSA-xjj6-f33q-929c', 'high'),
  advisory('GHSA-4w7w-5xrc-9h26', 'high'), advisory('GHSA-2m5v-pch6-74hx', 'high'), advisory('GHSA-qrxm-fqhp-jwvm', 'high'), advisory('GHSA-9fm3-97px-rjf6', 'moderate'),
  advisory('GHSA-55wc-3pg8-jfw6', 'moderate')];
const undiciIds = undiciAdvisories.map(via => via.title);
const moderatePackage = (name, via) => ({ ...dependent(name, via), severity: 'moderate' });
// As the package check's consumer has it with disk 1.12.0 and Stagehand 4.4.0: only pi-coding-agent's own undici is left.
const withUndici = (overrides = {}) => ({
  undici: { name: 'undici', severity: 'high', isDirect: false, effects: ['@earendil-works/pi-coding-agent'], nodes: [codingAgentUndici], via: undiciAdvisories },
  '@earendil-works/pi-coding-agent': moderatePackage('@earendil-works/pi-coding-agent', ['undici']),
  '@parcha/agentrun-serve': moderatePackage('@parcha/agentrun-serve', ['@earendil-works/pi-coding-agent']),
  '@parcha/pi-browser': dependent('@parcha/pi-browser', ['@earendil-works/pi-coding-agent', 'undici']),
  '@parcha/agentrun-harness': dependent('@parcha/agentrun-harness', ['@parcha/agentrun-serve', '@parcha/pi-browser']),
  ...overrides,
});
const undiciChain = ['undici', '@parcha/pi-browser', '@parcha/agentrun-harness'];
const realBlocked = (vulnerabilities, now = before) => blocked(vulnerabilities, now, FIXTURES);

test("pi-coding-agent's own undici, and each package vulnerable only through it, are accepted until 2026-11-13", () => {
  const { accepted, blocking } = auditBlockers(audit(withUndici()), before, FIXTURES);
  assert.deepEqual(blocking, []);
  assert.deepEqual(accepted.find(entry => entry.package === 'undici'), { package: 'undici', severity: 'high', advisories: undiciIds, expires: '2026-11-13' });
  assert.deepEqual(accepted.map(entry => entry.package).sort(), [...undiciChain].sort(), 'nothing else is accepted');
  assert.deepEqual(realBlocked(withUndici(), Date.parse('2026-11-12T23:59:59Z')), [], 'still accepted the second before it expires');
  assert.deepEqual(realBlocked(withUndici(), Date.parse('2026-11-13T00:00:00Z')), [...undiciChain].sort(), 'an expired exception accepts nothing');
});

test("the disk SDK's undici is no longer accepted (disk 1.12.0 takes the fixed one): a copy there blocks", () => {
  assert.ok(realBlocked(withUndici({ undici: { ...withUndici().undici, nodes: [codingAgentUndici, diskUndici] } })).includes('undici'));
  assert.ok(realBlocked(withUndici({ undici: { ...withUndici().undici, nodes: [diskUndici] } })).includes('undici'));
});

test('undici anywhere else, or with another advisory, blocks; the exception narrowed by any one advisory accepts nothing', () => {
  const undici = withUndici().undici;
  const cases = [
    ['a copy at the top level', withUndici({ undici: { ...undici, nodes: [codingAgentUndici, 'node_modules/undici'] } })],
    ['a copy under another parent', withUndici({ undici: { ...undici, nodes: [codingAgentUndici, 'node_modules/@parcha/pi-browser/node_modules/undici'] } })],
    ['another undici advisory', withUndici({ undici: { ...undici, via: [...undiciAdvisories, advisory('GHSA-pppp-qqqq-rrrr', 'high')] } })],
  ];
  for (const [label, vulnerabilities] of cases) assert.ok(realBlocked(vulnerabilities).includes('undici'), label);
  const undiciException = UNDICI;
  assert.deepEqual([undiciException.under].flat(), ['node_modules/@earendil-works/pi-coding-agent/'], 'only the one nested copy');
  for (const id of undiciException.advisories) {
    const exceptions = FIXTURES.map(exception => (exception === undiciException ? { ...exception, advisories: exception.advisories.filter(other => other !== id) } : exception));
    assert.ok(auditBlockers(audit(withUndici()), before, exceptions).blocking.some(entry => entry.package === 'undici'), id);
  }
});

test('if npm rates pi-coding-agent high through undici, the chain carries it too', () => {
  const vulnerabilities = withUndici({ '@earendil-works/pi-coding-agent': { ...withUndici()['@earendil-works/pi-coding-agent'], severity: 'high' } });
  const { accepted, blocking } = auditBlockers(audit(vulnerabilities), before, FIXTURES);
  assert.deepEqual(blocking, []);
  assert.deepEqual(accepted.find(entry => entry.package === '@earendil-works/pi-coding-agent'), { package: '@earendil-works/pi-coding-agent', severity: 'high', advisories: undiciIds, expires: '2026-11-13' });
});

// pi 1.5.2's pinned copies as the package check's consumer had them: cross-spawn 7.0.6 hoisted to the top level and
// required at that version only by pi-coding-agent and pi-mcp, minimatch 11.0.3 pinned exactly by pi-coding-agent, and
// ws 8.21.0 installed for chord's exact optional peer, with the chains they reach up to the server. pi 1.11.0 and 1.12.0 pin
// cross-spawn 7.1.2 and minimatch 11.0.13 and take ws at ^8.21.0, so the real list names none of them.
const pkg = (name, overrides) => ({ name, severity: 'critical', isDirect: false, effects: [], nodes: [`node_modules/${name}`], ...overrides });
const pinnedReport = () => ({
  'cross-spawn': pkg('cross-spawn', { via: [advisory('GHSA-ghv9-86vm-4v8m', 'critical')], effects: ['@earendil-works/pi-coding-agent', '@earendil-works/pi-mcp'] }),
  '@earendil-works/pi-mcp': pkg('@earendil-works/pi-mcp', { via: ['cross-spawn'], effects: ['@earendil-works/pi-coding-agent'] }),
  minimatch: pkg('minimatch', { severity: 'high', via: [advisory('GHSA-cf2h-pxjq-68xw', 'high')], effects: ['@earendil-works/pi-coding-agent'] }),
  ws: pkg('ws', { severity: 'high', via: [advisory('GHSA-37g9-w4hg-h9qr', 'high')], effects: ['@earendil-works/chord'] }),
  '@earendil-works/chord': pkg('@earendil-works/chord', { severity: 'high', via: ['ws'], effects: ['@parcha/agentrun-serve'] }),
  '@earendil-works/pi-coding-agent': pkg('@earendil-works/pi-coding-agent', { isDirect: true, via: ['@earendil-works/pi-mcp', 'cross-spawn', 'minimatch'], effects: ['@parcha/agentrun-serve'] }),
  '@parcha/agentrun-serve': pkg('@parcha/agentrun-serve', { isDirect: true, via: ['@earendil-works/chord', '@earendil-works/pi-coding-agent'], effects: [] }),
});
const pinnedInstalled = { 'node_modules/cross-spawn': '7.0.6', 'node_modules/minimatch': '11.0.3', 'node_modules/ws': '8.21.0',
  'node_modules/@earendil-works/pi-mcp': '1.5.2', 'node_modules/@earendil-works/pi-coding-agent': '1.5.2', 'node_modules/@earendil-works/chord': '1.5.2',
  'node_modules/@parcha/agentrun-serve': '0.1.0-beta.77' };

test("pi 1.5.2's pinned cross-spawn, minimatch and ws are no longer accepted: each blocks with the chain it reaches", () => {
  const { accepted, blocking } = auditBlockers(audit(pinnedReport()), Date.parse('2026-12-05T00:00:00Z'), AUDIT_EXCEPTIONS, pinnedInstalled);
  assert.deepEqual(accepted, []);
  assert.deepEqual(blocking.map(entry => entry.package).sort(), ['@earendil-works/chord', '@earendil-works/pi-coding-agent', '@earendil-works/pi-mcp', '@parcha/agentrun-serve', 'cross-spawn', 'minimatch', 'ws']);
});

test('the advisory report lists each advisory once, at the package that has it, with what the gate makes of it', () => {
  const advisory = (id, severity, title, range) => ({ url: `https://github.com/advisories/${id}`, severity, title, range });
  const audit = {
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 3, critical: 0, total: 4 } },
    vulnerabilities: {
      tar: { severity: 'high', via: [advisory('GHSA-aaaa-bbbb-cccc', 'high', 'Symlink\nescape', '<8.0.0'), advisory('GHSA-dddd-eeee-ffff', 'moderate', 'Smuggling', '>=7.0.0 <8.0.0')] },
      e2b: { severity: 'high', via: ['tar'] },
      ws: { severity: 'high', via: [advisory('GHSA-1111-2222-3333', 'high', 'Pong flood', '<8.23.0')] },
      debug: { severity: 'moderate', via: [advisory('GHSA-4444-5555-6666', 'moderate', 'ReDoS', '<4.3.1')] },
    },
  };
  const accepted = [{ package: 'tar', severity: 'high', advisories: [], expires: '2026-12-15' }, { package: 'e2b', severity: 'high', advisories: [], expires: '2026-12-15' }];
  assert.deepEqual(advisoryLines(audit, accepted), [
    '- debug (moderate): [GHSA-4444-5555-6666](https://github.com/advisories/GHSA-4444-5555-6666) ReDoS, <4.3.1: moderate, below high',
    '- tar (high): [GHSA-aaaa-bbbb-cccc](https://github.com/advisories/GHSA-aaaa-bbbb-cccc) Symlink escape, <8.0.0: accepted until 2026-12-15',
    '- tar (moderate): [GHSA-dddd-eeee-ffff](https://github.com/advisories/GHSA-dddd-eeee-ffff) Smuggling, >=7.0.0 <8.0.0: accepted until 2026-12-15',
    '- ws (high): [GHSA-1111-2222-3333](https://github.com/advisories/GHSA-1111-2222-3333) Pong flood, <8.23.0: not accepted',
  ]);
  const report = advisoryReport(audit, accepted, [{ package: 'ws', severity: 'high' }]);
  assert.match(report, /^npm audit names 4 advisories in a clean consumer's production dependencies \(critical 0, high 3, moderate 1, low 0\); 1 high or critical package not accepted: ws\.\n\n- debug/);
  assert.equal(advisoryReport({ metadata: { vulnerabilities: {} }, vulnerabilities: {} }), "npm audit names no advisory in a clean consumer's production dependencies.\n");
});
