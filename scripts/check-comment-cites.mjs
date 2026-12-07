#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { isMain } from './is-main.mjs';

const BASELINE = 'scripts/check-comment-cites.baseline.txt';
const SOURCE = /^(?:packages\/[^/]+\/src\/|apps\/console\/src\/)/;
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Keep wildcards with their paths so a glob suffix stays part of the pattern.
const PATH = /(?<![\w./@-])(?:[\w./-][\w./*-]*|\*+(?=\.)[\w.]*)\.(?:tsx?|mjs|md|sh)(?![\w/-]|\.[\w-])/g;
const REPO_PATH = /^\/?(?:\.github|apps|changes|connector|docs|examples|packages|python|scripts|spec)\//;
const RUNTIME_PATH = /^(?:\.?\/)?(?:desk|dist|inputs|node_modules|outputs|tmp|work)\//;
const URLS = /\b(?:https?|file):\/\/[^\s)>`"']+/g;
const REVIEW = /\b(?:PR|pull request|review (?:on|of))\s*(#?\d+)\b|(#\d+)\s+review\b|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/gi;
const RULING = /\b[Rr]ulings?\s+((?:[A-Z]|[IVXLCDM]{2,})(?:,\s*(?:[A-Z]|[IVXLCDM]{2,}))*)\b/g;
const REASON = {
  file: 'which has no tracked target',
  pr: 'which names a pull request rather than the current guarantee',
  ruling: 'which names a ruling rather than the current guarantee',
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const paths = (output) => output.split('\0').filter(Boolean);
const sourceFile = (file) => SOURCE.test(file) && CODE.test(file);
const sha = (value) => createHash('sha256').update(value).digest('hex');

/** The parser separates comment trivia from strings, templates, regular expressions, and JSX text. */
function* comments(ast) {
  const spans = [];
  function visit(node) {
    if (ts.isJSDoc(node) || node.kind === ts.SyntaxKind.EndOfFileToken) return;
    const children = node.getChildren(ast);
    if (children.length) {
      for (const child of children) visit(child);
    } else if (node.kind !== ts.SyntaxKind.SyntaxList) {
      const start = ts.isJsxText(node) ? node.pos : node.getStart(ast);
      if (start < node.end) spans.push([start, node.end]);
    }
  }
  visit(ast);
  spans.sort(([left], [right]) => left - right);
  spans.push([ast.text.length, ast.text.length]);
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) {
      for (const match of ast.text.slice(cursor, start).matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g)) {
        yield { text: match[0], offset: cursor + match.index };
      }
    }
    cursor = Math.max(cursor, end);
  }
}

function missing(file, target, context, tracked, basenames) {
  if (target.includes('*')) return false;
  const folder = posix.dirname(file);
  const root = file.match(SOURCE)[0];
  if (REPO_PATH.test(target)) return !tracked.has(posix.normalize(target.replace(/^\//, '')));
  if (RUNTIME_PATH.test(target) || target.startsWith('/')) return false;
  if (/^\.\.?\//.test(target)) return !tracked.has(posix.normalize(posix.join(folder, target)));
  if ([folder, root, root.replace(/\/src\/$/, '')].some((dir) => tracked.has(posix.join(dir, target))) || tracked.has(target)) return false;
  if (target.includes('/')) return true;
  if (basenames.has(target)) return false; // Qualify these during cleanup so a live homonym cannot hide a stale citation.
  return CODE.test(target) || /\b(?:see|from|documented in|described in)\s+[`'"[(]*$/i.test(context);
}

function scan(cwd) {
  const tracked = new Set(paths(git(cwd, 'ls-files', '-z')));
  const basenames = new Set([...tracked].map((file) => posix.basename(file)));
  const hits = [];
  for (const file of [...tracked].filter(sourceFile)) {
    const ast = ts.createSourceFile(file, readFileSync(join(cwd, file), 'utf8'), ts.ScriptTarget.Latest, true);
    for (const { text, offset } of comments(ast)) {
      const fingerprint = sha(text.replace(/\r?\n[ \t]*\*?[ \t]*/g, ' ').replace(/\s+/g, ' ').trim());
      const add = (kind, target, index) => {
        const { line } = ast.getLineAndCharacterOfPosition(offset + index);
        hits.push({ file, kind, target, line: line + 1, key: [file, kind, target, fingerprint].join('\t') });
      };
      for (const match of text.matchAll(REVIEW)) {
        add('pr', '#' + (match[1] ?? match[2] ?? match[3]).replace(/^#/, ''), match.index);
      }
      for (const match of text.matchAll(RULING)) {
        add('ruling', match[1].replace(/,\s*/g, ', '), match.index);
      }
      const withoutUrls = '  ' + text.slice(2).replace(URLS, (url) => ' '.repeat(url.length));
      for (const match of withoutUrls.matchAll(PATH)) {
        const target = match[0];
        if (missing(file, target, text.slice(0, match.index), tracked, basenames)) add('file', target, match.index);
      }
    }
  }
  return hits;
}

function rows(text) {
  if (text === '') return [];
  return text.trimEnd().split('\n').map((key, at) => {
    const [file, kind, target, fingerprint, extra] = key.split('\t');
    const line = at + 1;
    if (extra !== undefined || !sourceFile(file) || !Object.hasOwn(REASON, kind) || !target || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new Error(`${BASELINE}:${line} Invalid baseline row. Regenerate it with --print-baseline after fixing the listed comments.`);
    }
    return { file, kind, target, line, key };
  });
}

function byKey(items, keyOf = (item) => item.key) {
  const grouped = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  return grouped;
}

function comparisonCommit(cwd, base) {
  const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const candidate = base ?? event.pull_request?.base?.sha ?? event.merge_group?.base_sha ?? event.before;
  if (candidate && !/^0+$/.test(candidate)) return git(cwd, 'rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`).trim();
  try {
    return git(cwd, 'merge-base', 'HEAD', 'origin/main').trim();
  } catch {
    return git(cwd, 'rev-parse', 'HEAD').trim();
  }
}

function check(cwd, base, hits) {
  const commit = comparisonCommit(cwd, base);
  const trackedBaseline = git(cwd, 'ls-files', '--', BASELINE).trim();
  const baseline = trackedBaseline ? rows(readFileSync(join(cwd, BASELINE), 'utf8')) : [];
  const problems = [];
  if (git(cwd, 'ls-tree', commit, '--', BASELINE)) {
    if (!trackedBaseline) problems.push(`Keep ${BASELINE} tracked even when the baseline is empty.`);
    const previous = byKey(rows(git(cwd, 'show', `${commit}:${BASELINE}`)));
    for (const row of baseline) {
      if (!previous.get(row.key)?.shift()) {
        problems.push(`Baseline row ${BASELINE}:${row.line} was added for ${row.file}. Fix the cite and delete this row.`);
      }
    }
  } else if (baseline.length && paths(git(cwd, 'diff', '--name-only', '--no-renames', '-z', commit)).some(sourceFile)) {
    problems.push('The first comment citation baseline requires an unchanged source tree. Put source edits in a later change.');
  }

  const remaining = byKey(baseline);
  const unmatched = hits.filter((hit) => !remaining.get(hit.key)?.shift());
  const citationOf = ({ file, kind, target }) => [file, kind, target].join('\t');
  const stale = byKey([...remaining.values()].flat(), citationOf);
  for (const hit of unmatched) {
    const edited = stale.get(citationOf(hit))?.shift();
    const target = JSON.stringify(hit.target);
    const at = `${hit.file}:${hit.line}`;
    if (edited) {
      problems.push(`${at} A baselined comment changed and still cites ${target}, ${REASON[hit.kind]}. Fix the cite and delete ${BASELINE}:${edited.line}.`);
    } else {
      problems.push(`${at} A comment cites ${target}, ${REASON[hit.kind]}. Fix the cite or state the current guarantee.`);
    }
  }
  for (const row of [...stale.values()].flat()) {
    problems.push(`Delete stale baseline row ${BASELINE}:${row.line} for ${row.file} (${JSON.stringify(row.target)}).`);
  }
  return problems;
}

export function runCommentCiteCheck({ cwd = process.cwd(), base, printBaseline = false } = {}) {
  try {
    const hits = scan(cwd);
    if (printBaseline) {
      for (const key of hits.map((hit) => hit.key).sort()) console.log(key);
      return 0;
    }
    const problems = check(cwd, base, hits);
    if (problems.length) console.error(problems.join('\n'));
    else console.log('Comment citations match the shrinking baseline.');
    return problems.length ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (isMain(import.meta)) {
  const { values } = parseArgs({ options: { base: { type: 'string' }, 'print-baseline': { type: 'boolean' } } });
  process.exitCode = runCommentCiteCheck({ base: values.base, printBaseline: values['print-baseline'] });
}
