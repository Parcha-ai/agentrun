// Advisories the package gate accepts until a date, each scoped to one package: either the copies under the parents it
// names (`under`), or a copy that only the packages it names require, at the versions it names (`requiredBy`). An entry
// names what the lockfile holds (audit-exceptions.test.mjs checks it in pnpm-lock.yaml), so one whose copy is gone is
// taken out, not left to expire.
/** @type {({ package: string, under: string | string[], advisories: string[], expires: string } | { package: string, requiredBy: Record<string, string>, advisories: string[], expires: string })[]} */
export const AUDIT_EXCEPTIONS = [
  // domutils 3.2.2: six advisories published 2026-12-22, each a crafted document that costs time or stack in one of its
  // functions, all fixed in 4.1.0 and none in 3.x. mailparser brings it (html-to-text, htmlparser2), and no release of it
  // takes 4.x; pi-browser does (node-html-parser 6, css-select 5), and node-html-markdown's latest still requires
  // node-html-parser 6, though node-html-parser 9.0.20 and newer take 4.x. Neither chain calls a domutils function:
  // html-to-text only parses with htmlparser2, whose one use of domutils is parseFeed's getFeed, and node-html-parser
  // gives css-select an adapter of its own in place of domutils. Taken out when both chains take 4.1.0 or newer.
  { package: 'domutils', requiredBy: { htmlparser2: '10.1.0', 'css-select': '5.2.2' }, advisories: ['GHSA-42h4-gpjh-8xhf', 'GHSA-67qx-9g9r-35qr', 'GHSA-qx47-vpjg-465w', 'GHSA-f3vc-4w2g-4762', 'GHSA-5pwf-qwq7-cwxj', 'GHSA-pvqx-4ghw-x6gp'], expires: '2027-01-05' },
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
