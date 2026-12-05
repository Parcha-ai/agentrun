// What published text never says, and the reviewed exceptions: scripts/published-text.denylist holds the rules, and
// scripts/published-text.allowlist the exceptions, each with its reason. One reader for every place text is published
// from: the source export (export-source.mjs) scans every file it exports, the packed packages' check
// (verify-packages.mjs) every packed file, and published-text.test.mjs every tracked file and the served OpenAPI
// document's strings, and fails on an allowlist entry that matches nothing.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const DENYLIST = join(here, 'published-text.denylist');
export const ALLOWLIST = join(here, 'published-text.allowlist');
const SCOPES = new Set(['all', 'prose']);

/** The files that state the rules and test them: they quote what the rules match, so they are not scanned. */
export const RULE_FILES = new Set(['scripts/published-text.denylist', 'scripts/published-text.allowlist', 'scripts/published-text.test.mjs']);

/** Markdown and plain text: where the prose-only rules apply. */
export const isProse = path => /\.(?:md|mdx|txt)$/i.test(path);

const lines = file => readFileSync(file, 'utf8').split('\n').map((text, index) => ({ text, line: index + 1 })).filter(({ text }) => text.trim() && !text.startsWith('#'));

/** The denylist's rules: `{ name, scope, pattern }`, each pattern global. A malformed line throws, naming it. */
export function loadRules(file = DENYLIST) {
  const rules = lines(file).map(({ text, line }) => {
    const [name, scope, literal, ...rest] = text.split('\t');
    const parsed = /^\/(.+)\/([a-z]*)$/.exec(literal ?? '');
    if (!name || !SCOPES.has(scope) || !parsed || rest.length) throw new Error(`${file}:${line}: expected name<TAB>all|prose<TAB>/pattern/flags`);
    return { name, scope, pattern: new RegExp(parsed[1], parsed[2].includes('g') ? parsed[2] : `${parsed[2]}g`) };
  });
  const names = rules.map(rule => rule.name);
  if (new Set(names).size !== names.length) throw new Error(`${file}: a rule name appears twice`);
  return rules;
}

/** The allowlist's entries: `{ path, rule, holds, reason, line }`. Each names a rule the denylist has, and gives a reason. */
export function loadAllowlist(file = ALLOWLIST, rules = loadRules()) {
  const known = new Set(rules.map(rule => rule.name));
  return lines(file).map(({ text, line }) => {
    const [path, rule, holds, reason, ...rest] = text.split('\t');
    if (!path || !holds || !reason?.trim() || rest.length) throw new Error(`${file}:${line}: expected path<TAB>rule<TAB>text the line holds<TAB>reason`);
    if (!known.has(rule)) throw new Error(`${file}:${line}: no denylist rule is named ${rule}`);
    return { path, rule, holds, reason: reason.trim(), line };
  });
}

/** Every match of `rules` in `text`, published as `path`: `{ path, line, rule, match, text }`, `line` 1-based. The prose
 *  rules apply where `prose` says (Markdown and text by default). */
export function scanText(rules, path, text, { prose = isProse(path) } = {}) {
  const found = [];
  if (RULE_FILES.has(path)) return found;
  const all = text.split('\n');
  for (const rule of rules) {
    if (rule.scope === 'prose' && !prose) continue;
    all.forEach((content, index) => {
      for (const match of content.matchAll(rule.pattern)) found.push({ path, line: index + 1, rule: rule.name, match: match[0], text: content });
    });
  }
  return found;
}

/** The findings no allowlist entry covers (`blocked`), the ones an entry does with its reason (`allowed`), and the entries
 *  used. */
export function review(findings, allowlist) {
  const blocked = [], allowed = [], used = new Set();
  for (const finding of findings) {
    const entry = allowlist.find(item => item.path === finding.path && item.rule === finding.rule && finding.text.includes(item.holds));
    if (entry) { used.add(entry); allowed.push({ ...finding, reason: entry.reason }); } else blocked.push(finding);
  }
  return { blocked, allowed, used };
}

/** The checker the source export and the package check share: rules and exceptions read once; `check(path, text)` answers
 *  that file's blocked and allowed findings. */
export function publishedTextChecker({ denylist = DENYLIST, allowlist = ALLOWLIST } = {}) {
  const rules = loadRules(denylist);
  const entries = loadAllowlist(allowlist, rules);
  return { rules, entries, check: (path, text, options) => review(scanText(rules, path, text, options), entries) };
}

export const repositoryRoot = resolve(here, '..');
