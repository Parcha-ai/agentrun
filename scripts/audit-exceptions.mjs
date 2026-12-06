// Advisories the package gate accepts until a date, each scoped to one package: either the copies under the parents it
// names (`under`), or a copy that only the packages it names require, at the versions it names (`requiredBy`). An entry
// names what the lockfile holds (audit-exceptions.test.mjs checks it in pnpm-lock.yaml), so one whose copy is gone is
// taken out, not left to expire.
/** @type {({ package: string, under: string | string[], advisories: string[], expires: string } | { package: string, requiredBy: Record<string, string>, advisories: string[], expires: string })[]} */
export const AUDIT_EXCEPTIONS = [
  // cross-spawn before 7.1.0 escapes a batch file's arguments wrongly on Windows (GHSA-ghv9-86vm-4v8m), and from 7.0.4
  // also lets backslashes before a double quote inject an argument there (GHSA-m6qr-m48x-3xhh, published 2026-12-04).
  // Both are fixed in 7.1.0. Before 7.1.1 it also misses that a command is a batch file when the command is not a plain
  // program name or path (quoted, or with trailing dots or spaces), so its arguments go unescaped (GHSA-w3gc-668g-rf8f,
  // published 2026-12-04, fixed in 7.1.1). All three are Windows-only. pi-coding-agent and pi-mcp pin 7.0.6 exactly
  // (through pi 1.7.0), and npm hoists that copy to the consumer's top level, so no `under` parent names it. pi 1.8.0
  // pins 7.1.2, but moving to it also changes pi-durable's stored journals, so the exception runs to 2026-12-31, the
  // same day as the minimatch and ws ones below: the advisories reach only Windows, and the server runs on Linux. Taken
  // out when pi drops the exact pin.
  { package: 'cross-spawn', requiredBy: { '@earendil-works/pi-coding-agent': '1.5.2', '@earendil-works/pi-mcp': '1.5.2' }, advisories: ['GHSA-ghv9-86vm-4v8m', 'GHSA-m6qr-m48x-3xhh', 'GHSA-w3gc-668g-rf8f'], expires: '2026-12-31' },
  // minimatch 11.0.0 through 11.0.6 compiles a long wildcard pattern in quadratic time, and through 11.0.7 keeps large
  // expansions in its global cache and escapes some literals wrongly. pi-coding-agent pins 11.0.3 exactly (through pi
  // 1.7.0), so a consumer installs that copy whatever this repository resolves elsewhere (its other copy is 11.0.9).
  // Taken out when pi drops the exact pin.
  { package: 'minimatch', requiredBy: { '@earendil-works/pi-coding-agent': '1.5.2' }, advisories: ['GHSA-cf2h-pxjq-68xw', 'GHSA-hqmv-qgp3-jx75', 'GHSA-c859-jr93-m5j4'], expires: '2026-12-31' },
  // ws before 8.23.0 answers every ping with a pong without bound, so a peer can exhaust its memory. The server's own ws is
  // 8.23.1, but chord 1.5.2 names ws 8.21.0 exactly as an optional peer, and npm installs that copy beside the server's for
  // it. Taken out when chord's peer range admits a fixed ws.
  { package: 'ws', requiredBy: { '@earendil-works/chord': '1.5.2' }, advisories: ['GHSA-37g9-w4hg-h9qr'], expires: '2026-12-31' },
  // Every advisory npm's audit names on tar 7 (2026-12-02), the copy e2b brings: e2b requires ^7.5.22 through its latest
  // release (2.67.1), so a consumer installs a 7.x copy, and npm hoists it to the top level. All but two are about
  // extracting or reading an archive, which e2b never does: it imports only tar.create, to pack a template's build
  // context. The two on the writing side (GHSA-mpg7-vg3p-wc3m, a newline in a file name written as it is into a PAX
  // record; GHSA-qv2w-fc3h-pm27, re-packing a listed path that starts with `@`) need a file name someone else chose, and
  // the only context this repository packs is packages/computer/box, whose names are fixed. This repository and its
  // images run tar 8.0.4 (pnpm-workspace.yaml's overrides), where none applies. Two published later on 2026-12-02 are
  // on the reading side too: GHSA-xm6h-2993-3ch9 (PathReservations' memory on a deep symlink chain, in extraction)
  // and GHSA-9hmx-4f52-v64x (decompression buffered without backpressure). GHSA-9239-v992-p74f (2026-12-05) is on the
  // reading side as well: listing or extracting an archive inflates it in memory before maxDecompressionRatio is checked.
  // Taken out when e2b leaves @parcha/agentrun-computer's optionalDependencies, so a consumer no longer installs it.
  { package: 'tar', requiredBy: { e2b: '2.63.0' }, advisories: [
    'GHSA-25mm-r35j-6hgm',
    'GHSA-mhqm-9wj8-w7r4',
    'GHSA-jmj2-9c5q-vw73',
    'GHSA-hqgx-p3r3-2cfg',
    'GHSA-gvrf-jx37-rjv5',
    'GHSA-6wwr-g865-f46r',
    'GHSA-4pf9-5fpx-xmr6',
    'GHSA-3wwj-8j6r-q339',
    'GHSA-98v3-7xjr-fg83',
    'GHSA-wpwg-r92p-fjjh',
    'GHSA-rgjp-p5j7-w36x',
    'GHSA-qv2w-fc3h-pm27',
    'GHSA-p96f-8xj2-g85p',
    'GHSA-mpg7-vg3p-wc3m',
    'GHSA-ffhw-4r4q-5cwv',
    'GHSA-7c32-79xj-j3jp',
    'GHSA-72fp-85cc-g945',
    'GHSA-xm6h-2993-3ch9',
    'GHSA-9hmx-4f52-v64x',
    'GHSA-9239-v992-p74f',
  ], expires: '2026-12-15' },
];

const advisoryId = via => typeof via === 'object' && via !== null ? String(via.url ?? '').match(/GHSA(?:-[a-z0-9]{4}){3}$/)?.[0] : undefined;

// Whether an `npm audit --json` entry is the one an exception names, whatever the date: every advisory it carries is one the
// exception names, and every installed copy sits under one of the named parents, or (`requiredBy`) the consumer does not
// require it itself and every package that requires a vulnerable copy (npm's `effects`) is a named one, each of its
// installed copies (`installed`, node path to version) at the named version.
function covers(exception, name, entry, entries, installed) {
  if (name !== exception.package || !entry.nodes?.length) return false;
  if (exception.requiredBy) {
    const required = exception.requiredBy;
    if (entry.isDirect || !entry.effects?.length) return false;
    if (!entry.effects.every(dependent => Object.hasOwn(required, dependent) && entries[dependent]?.nodes?.length > 0
      && entries[dependent].nodes.every(node => installed[node] === required[dependent]))) return false;
  } else {
    const parents = [exception.under].flat();
    if (!entry.nodes.every(node => parents.some(parent => node.startsWith(parent)))) return false;
  }
  return entry.via?.length > 0 && entry.via.every(via => exception.advisories.includes(advisoryId(via)));
}

const expired = (exception, now) => now >= Date.parse(`${exception.expires}T00:00:00Z`);

const blocks = severity => severity === 'high' || severity === 'critical';

// Splits high and critical audit entries into those an exception accepts and those that block. An entry that no exception
// names is accepted when every high or critical package it names as a cause is, with their advisories and the earliest
// expiry. A package the report lists as moderate or low blocks nothing, as on its own, and is never accepted. Anything
// else below it (an advisory of its own, a package no exception accepts, one the report does not list, a cycle) blocks it.
export function auditBlockers(audit, now = Date.now(), exceptions = AUDIT_EXCEPTIONS, installed = {}) {
  const entries = audit.vulnerabilities ?? {};
  const verdicts = new Map();
  const verdict = (name, path) => {
    if (verdicts.has(name)) return verdicts.get(name);
    const entry = entries[name];
    if (!entry || path.has(name)) return null;
    let result = null;
    const exception = exceptions.find(candidate => !expired(candidate, now) && covers(candidate, name, entry, entries, installed));
    if (exception) result = { advisories: entry.via.map(advisoryId), expires: exception.expires };
    else if (entry.via?.length > 0) {
      // A cause named by package is accepted when that package is, and an advisory of the entry's own never is. A package
      // the report lists below high is left out; one it does not list counts as high. An advisory of the entry's own
      // always counts, whatever its severity.
      const causes = entry.via
        .filter(via => typeof via !== 'string' || blocks(entries[via]?.severity ?? 'high'))
        .map(via => (typeof via === 'string' ? verdict(via, new Set([...path, name])) : null));
      if (causes.length > 0 && causes.every(Boolean)) result = { advisories: [...new Set(causes.flatMap(cause => cause.advisories))], expires: causes.map(cause => cause.expires).sort()[0] };
    }
    verdicts.set(name, result);
    return result;
  };
  const accepted = [];
  const blocking = [];
  for (const [name, entry] of Object.entries(entries)) {
    if (!blocks(entry.severity)) continue;
    const found = verdict(name, new Set());
    if (found) accepted.push({ package: name, severity: entry.severity, ...found });
    else blocking.push({ package: name, severity: entry.severity });
  }
  return { accepted, blocking };
}

// The expired exceptions that would still cover a high or critical entry of the report, each as the line the gate fails with.
export function expiredExceptions(audit, now = Date.now(), exceptions = AUDIT_EXCEPTIONS, installed = {}) {
  const entries = audit.vulnerabilities ?? {};
  return exceptions
    .filter(exception => expired(exception, now) && Object.entries(entries).some(([name, entry]) => blocks(entry.severity) && covers(exception, name, entry, entries, installed)))
    .map(exception => {
      const scope = exception.requiredBy
        ? `required by ${Object.entries(exception.requiredBy).map(([name, version]) => `${name}@${version}`).join(' and ')}`
        : `under ${[exception.under].flat().join(' and ')}`;
      return `The audit exception for ${exception.package} ${exception.advisories.join(', ')}, ${scope}, expired on ${exception.expires}: remove it from scripts/audit-exceptions.mjs, or renew it with a reason.`;
    });
}

// The advisories an `npm audit --json` report names, one line each, as markdown: the package, its severity, the advisory
// (its id linked, its title, the versions it affects) and what the gate makes of it: accepted until a date, or not accepted
// (high or critical, no exception), or below high (never blocks). A package that has no advisory of its own, only through
// another package (e2b through tar), is not repeated. `accepted` is auditBlockers' list. Empty when the report names none.
export function advisoryLines(audit, accepted = []) {
  const until = new Map(accepted.map(entry => [entry.package, entry.expires]));
  const lines = [];
  for (const [name, entry] of Object.entries(audit.vulnerabilities ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    for (const via of entry.via ?? []) {
      if (typeof via !== 'object' || via === null) continue;
      const id = advisoryId(via) ?? String(via.url ?? via.source ?? 'advisory');
      const verdict = !blocks(entry.severity) ? `${entry.severity}, below high` : until.has(name) ? `accepted until ${until.get(name)}` : 'not accepted';
      lines.push(`- ${name} (${via.severity ?? entry.severity}): [${id}](${via.url ?? `https://github.com/advisories/${id}`}) ${String(via.title ?? '').replace(/[\r\n]+/g, ' ').trim()}, ${via.range ?? entry.range ?? 'any version'}: ${verdict}`);
    }
  }
  return lines;
}

// The report the gate writes beside npm-audit.json (.release/audit-advisories.md), which the release notes and the nightly
// audit's issue print: a heading line with the counts, then advisoryLines.
export function advisoryReport(audit, accepted = [], blocking = []) {
  const counts = audit.metadata?.vulnerabilities ?? {};
  const lines = advisoryLines(audit, accepted);
  if (!lines.length) return 'npm audit names no advisory in a clean consumer\'s production dependencies.\n';
  const head = `npm audit names ${lines.length} advisor${lines.length === 1 ? 'y' : 'ies'} in a clean consumer's production dependencies (critical ${counts.critical ?? 0}, high ${counts.high ?? 0}, moderate ${counts.moderate ?? 0}, low ${counts.low ?? 0}); ${blocking.length ? `${blocking.length} high or critical package${blocking.length === 1 ? '' : 's'} not accepted: ${blocking.map(entry => entry.package).join(', ')}` : 'every high or critical one is accepted'}.`;
  return `${head}\n\n${lines.join('\n')}\n`;
}
