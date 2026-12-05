// What published text never says (scripts/published-text.denylist), and its reviewed exceptions
// (scripts/published-text.allowlist): every rule catches what it names and passes what it does not; every tracked text file,
// the READMEs, docs, shipped skills and llms.txt among them, and every string of the served OpenAPI document holds no finding
// the allowlist does not cover; and every allowlist entry still covers one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isProse, loadAllowlist, loadRules, publishedTextChecker, repositoryRoot, review, RULE_FILES, scanText } from './published-text.mjs';

const rules = loadRules();
// The source export's own rules (export-source.mjs, machine-path.mjs) read this file too, so the internal host and the
// machine paths below are built, not written out.
const host = ['api--x', 'code', 'run'].join('.');
const home = (...parts) => ['', ...parts, ''].join('/');
const names = (path, text, options) => [...new Set(scanText(rules, path, text, options).map((finding) => finding.rule))].sort();

test('each rule catches what it names, and passes the near misses beside it', () => {
  const cases = [
    ['gre-id', 'shipped in GRE-4835', 'GREEN-4835, gre-4835 as a word inside agre-12'],
    ['tailnet-host', 'open https://preview.g.parcha.dev/', 'parcha.dev and docs.agentrun.ai'],
    ['internal-domain', `deployed at ${host}`, 'pairing.code.runs_refused, source.code.running'],
    ['machine-path', `see \`${home('home', 'alex')}agentrun\` and PHONE=/srv/apks/a.apk and ${home('Users', 'sam')}x`, 'GET /agents/{id}/home/files, `/home/user` in the VM, /Users/Shared/labels, $HOME/x, /srv alone'],
    ['parcha-fe', 'the parcha-fe checkout', 'parcha-frontend, parcha-fee'],
    ['parcha-admin', 'Parcha-admin-only and Parcha admin', 'Parcha administers'],
    ['brain', 'aligned with Brain', 'brain, Brainstorm'],
    ['grep-brand', 'Grep runs it, see grep.ai and Grep.ai', 'grep -n, egrep, `rg` or `grep`'],
    ['hosted-scope', 'scope research:write and experts:read and billing:read', 'agentrun:deploy, runs:read, research: read'],
    ['billing-words', 'allow_free_tier_use, credit_quota, bonus_credits, a subscription tier, the account-tier clamp, 5 Grep credits', 'a free trial, the Team plan of a vendor, credits charged'],
    ['bot-owner-map', '| claudio-example[bot] | example-owner |', 'renovate[bot] opened it; `{ bot: "x[bot]", owner }`'],
  ];
  assert.deepEqual(cases.map(([rule]) => rule).sort(), rules.map((rule) => rule.name).sort(), 'one case for every rule');
  for (const [rule, hit, miss] of cases) {
    assert.ok(names('docs/x.md', hit).includes(rule), `${rule} catches: ${hit}`);
    assert.deepEqual(names('docs/x.md', miss).filter((name) => name === rule), [], `${rule} passes: ${miss}`);
  }
});

test('the prose rules read Markdown and text only, where a code name is not the match; the rest read every file', () => {
  const code = 'import { Brain } from "lucide-react"; const tools = ["Grep", "Glob"]; // GRE-1';
  assert.deepEqual(names('apps/console/src/Shell.tsx', code), ['gre-id'], 'an icon and a tool name in code are not prose');
  assert.deepEqual(names('docs/Shell.md', code), ['brain', 'gre-id', 'grep-brand']);
  assert.ok(isProse('README.md') && isProse('packages/serve/src/llms.txt') && !isProse('packages/serve/src/openapi.ts'));
  assert.deepEqual(names('packages/serve/src/openapi.ts', 'Grep', { prose: true }), ['grep-brand'], 'a caller may read any text as prose');
  for (const path of RULE_FILES) assert.deepEqual(scanText(rules, path, 'GRE-1 parcha-fe Brain'), [], `${path} states the rules and is not scanned`);
});

test('an allowlist entry covers its rule in its file on a line holding its text, and nothing else; a malformed line or an unknown rule fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'published-text-'));
  try {
    const file = join(dir, 'allowlist');
    writeFileSync(file, '# a comment\nREADME.md\tgrep-brand\tBuilt by [Grep.ai]\tthe attribution line\n');
    const entries = loadAllowlist(file, rules);
    const findings = [...scanText(rules, 'README.md', 'Built by [Grep.ai](https://grep.ai).\nGrep, again.'), ...scanText(rules, 'docs/a.md', 'Built by [Grep.ai]')];
    const { blocked, allowed, used } = review(findings, entries);
    assert.deepEqual(allowed.map((finding) => `${finding.path}:${finding.line}`), ['README.md:1', 'README.md:1']);
    assert.deepEqual(blocked.map((finding) => `${finding.path}:${finding.line}`), ['README.md:2', 'docs/a.md:1'], 'another line, another file');
    assert.equal(used.size, 1);
    writeFileSync(file, 'README.md\tgrep-brand\tBuilt by\n');
    assert.throws(() => loadAllowlist(file, rules), /expected path<TAB>rule<TAB>text the line holds<TAB>reason/, 'a reason is required');
    writeFileSync(file, 'README.md\tno-such-rule\tx\twhy\n');
    assert.throws(() => loadAllowlist(file, rules), /no denylist rule is named no-such-rule/);
    writeFileSync(file, 'gre-id\tall\tGRE-\\d+\n');
    assert.throws(() => loadRules(file), /expected name<TAB>all\|prose<TAB>\/pattern\/flags/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Every tracked file that is UTF-8 text, by its repository path. */
function trackedText() {
  const paths = execFileSync('git', ['ls-files', '-z'], { cwd: repositoryRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files = [];
  for (const path of paths) {
    let bytes;
    try { bytes = readFileSync(join(repositoryRoot, path)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (bytes.includes(0)) continue;
    try { files.push([path, decoder.decode(bytes)]); } catch { /* not text */ }
  }
  return files;
}

test('the published text holds no finding the allowlist does not cover, and every allowlist entry still covers one', async () => {
  const { rules: loaded, entries } = publishedTextChecker();
  const files = trackedText();
  const findings = files.flatMap(([path, text]) => scanText(loaded, path, text));
  // The surfaces a reader meets first, named so a rule change cannot pass by skipping them: each is tracked text and read as prose.
  const published = files.map(([path]) => path).filter((path) => /^(?:README\.md|docs\/.+\.md|packages\/[^/]+\/README\.md|python\/README\.md|connector\/README\.md|deploy\/(?:.+\/)?README\.md|packages\/[^/]+\/skills\/.+\.md|packages\/serve\/templates\/.+\/SKILL\.md|packages\/serve\/src\/llms\.txt)$/.test(path));
  for (const path of ['README.md', 'docs/getting-started.md', 'packages/serve/README.md', 'python/README.md', 'packages/serve/skills/agentrun-serve/SKILL.md', 'packages/agentrun/skills/agentrun-cli/SKILL.md', 'packages/dsl/skills/author/SKILL.md', 'packages/serve/src/llms.txt']) assert.ok(published.includes(path), `${path} is scanned`);
  assert.ok(published.every((path) => isProse(path)), 'each is read with the prose rules');
  // The served OpenAPI document's strings (its descriptions, summaries and examples), read as prose.
  const { servedDocument } = await import('./generate-clients.mjs');
  const document = await servedDocument();
  const strings = [];
  const walk = (value, pointer) => {
    if (typeof value === 'string') strings.push(`${pointer}\t${value}`);
    else if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${pointer}/${index}`));
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`);
  };
  walk(document, '');
  assert.ok(strings.length > 1000, `the served document has its strings (${strings.length})`);
  findings.push(...scanText(loaded, 'served:openapi.json', strings.join('\n'), { prose: true }));
  const { blocked, used } = review(findings, entries);
  const where = (finding) => (finding.path === 'served:openapi.json' ? `served:openapi.json#${finding.text.split('\t')[0]}` : `${finding.path}:${finding.line}`);
  assert.deepEqual(blocked.map((finding) => `${where(finding)} ${finding.rule}`), [], 'fix the text, or add a reviewed line with its reason to scripts/published-text.allowlist');
  const stale = entries.filter((entry) => !used.has(entry));
  assert.deepEqual(stale.map((entry) => `published-text.allowlist:${entry.line} ${entry.path} ${entry.rule}`), [], 'an exception that covers nothing is removed');
});
