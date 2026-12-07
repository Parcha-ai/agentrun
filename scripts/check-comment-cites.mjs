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
const PATH = /(?<![\w./@-])(?:[\w./-]+-<[A-Za-z][\w-]*>\.test\.mjs|(?:[\w./-][\w./*-]*|\*+(?=\.)[\w.]*)\.(?:tsx?|mjs|md|sh))(?![\w/-]|\.[\w-])/g;
const REPO_PATH = /^\/?(?:\.github|apps|changes|connector|docs|examples|packages|python|scripts|spec)\//;
const RUNTIME_PATH = /^(?:\.?\/)?(?:desk|dist|inputs|node_modules|outputs|tmp|work)\//;
const URLS = /\b(?:https?|file):\/\/[^\s)>`"']+/g;
// Only an explicit e.g. followed by one same-line code span marks a file-path example.
const PATH_EXAMPLE = /(?<![\w.])(e\.g\.[ \t]+)(`[^`\r\n]+`)(?!`)/g;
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

function referenceRoots(cwd, tracked) {
  const patterns = tracked.has('package.json')
    ? JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).workspaces ?? []
    : [];
  const packages = new Set();
  const aliases = new Map();
  for (const path of tracked) {
    if (!path.endsWith('/package.json')) continue;
    const root = posix.dirname(path);
    if (!patterns.some((pattern) => posix.matchesGlob(root, pattern))) continue;
    packages.add(root);
    const { name } = JSON.parse(readFileSync(join(cwd, path), 'utf8'));
    for (const alias of new Set([name, posix.basename(root)])) {
      if (alias) aliases.set(alias, aliases.has(alias) ? null : root);
    }
  }
  return { packages, aliases };
}

function upstreamSources(cwd, tracked, packages) {
  const records = new Map();
  for (const manifest of tracked) {
    if (!manifest.endsWith('/UPSTREAM.json')) continue;
    const { repo, commit, files } = JSON.parse(readFileSync(join(cwd, manifest), 'utf8'));
    if (typeof repo !== 'string' || !/^[a-f0-9]{40}$/.test(commit ?? '') || !files) continue;
    const dir = posix.dirname(manifest);
    const owner = [...packages].find((root) => dir.startsWith(root + '/'));
    for (const [local, entry] of Object.entries(files)) {
      const near = typeof entry.from === 'string';
      const base = near ? dir : owner;
      const path = near ? entry.from : entry.upstream;
      if (!base || typeof path !== 'string') continue;
      const source = posix.join(base, local);
      if (source.startsWith(base + '/') && tracked.has(source)) {
        records.set(source, records.has(source) ? null : { repo, commit, path });
      }
    }
  }
  return records;
}

function recordedUpstream(record, target, text, previous) {
  if (record?.path !== target) return false;
  const { repo, commit } = record;
  const prefix = `// From ${repo}, ${target} at `;
  if (text.startsWith(prefix)) {
    const revision = text.slice(prefix.length).match(/^[a-f0-9]{10,40}\b/)?.[0];
    return revision !== undefined && commit.startsWith(revision);
  }
  return text.startsWith(`// ${commit}, ${target}.`)
    && previous?.startsWith('// Adapted from ')
    && previous.endsWith(`(https://${repo}) at commit`);
}

function completedPath(target, context, previous) {
  const lineStart = context.lastIndexOf('\n') + 1;
  const prior = lineStart && /^[ \t]*\*[ \t]*$/.test(context.slice(lineStart))
    ? context.slice(context.lastIndexOf('\n', lineStart - 2) + 1, lineStart - 1).trimEnd()
    : /^\/\/[ \t]*$/.test(context) ? previous : undefined;
  const prefix = prior?.match(/(?:^|[^\w./@-])([\w./-]+[/-])$/)?.[1];
  return prefix ? prefix + target : target;
}

function hasNumberedPath(target, owner, tracked) {
  // <k> is the tree's numbered filename placeholder. This rule accepts no other wildcard syntax.
  const match = /^([\w./-]*)<k>([\w.-]+)$/.exec(target);
  if (!match) return false;
  const [, prefix, suffix] = match;
  const start = prefix.includes('/') ? prefix : `${owner}/test/${prefix}`;
  const pattern = new RegExp(`^${RegExp.escape(start)}\\d+${RegExp.escape(suffix)}$`);
  return [...tracked].some((path) => pattern.test(path));
}

function missing(file, target, context, tracked, basenames, roots) {
  if (target.includes('*')) return false;
  const folder = posix.dirname(file);
  const root = file.match(SOURCE)[0];
  const owner = root.replace(/\/src\/$/, '');
  if (target.includes('<')) return !hasNumberedPath(target, owner, tracked);
  const repoPath = REPO_PATH.test(target);
  const script = target.startsWith('scripts/');
  if (RUNTIME_PATH.test(target) || (!repoPath && target.startsWith('/'))) return false;
  if (/^\.\.?\//.test(target)) return !tracked.has(posix.normalize(posix.join(folder, target)));
  if (target.includes('/') && (!repoPath || script)) {
    const slash = target.indexOf('/');
    const [alias, path] = roots.aliases.has(target.slice(0, slash)) && /^(?:src|test|scripts)\//.test(target.slice(slash + 1))
      ? [target.slice(0, slash), target.slice(slash + 1)]
      : [context.match(/(?:^|[\s(\x60])(@[\w.-]+\/[\w.-]+|[\w.-]+)\s+$/)?.[1], target];
    if (roots.aliases.has(alias)) {
      const dir = roots.aliases.get(alias);
      if (!dir) return true;
      const froms = /^(?:src|test|scripts)\//.test(path) ? [dir] : [dir, posix.join(dir, 'src')];
      return !froms.some((from) => {
        const resolved = posix.join(from, path);
        return resolved.startsWith(dir + '/') && tracked.has(resolved);
      });
    }
  }
  if (repoPath) {
    const path = posix.normalize(target.replace(/^\//, ''));
    return !tracked.has(path) && !(script && roots.packages.has(owner) && tracked.has(posix.join(owner, path)));
  }
  if ([folder, root, owner].some((dir) => tracked.has(posix.join(dir, target))) || tracked.has(target)) return false;
  if (target.includes('/')) return true;
  if (basenames.has(target)) return false; // Qualify these during cleanup so a live homonym cannot hide a stale citation.
  return CODE.test(target) || /\b(?:see|from|documented in|described in)\s+[`'"[(]*$/i.test(context);
}

function scan(cwd) {
  const tracked = new Set(paths(git(cwd, 'ls-files', '-z')));
  const basenames = new Set([...tracked].map((file) => posix.basename(file)));
  const roots = referenceRoots(cwd, tracked);
  const upstream = upstreamSources(cwd, tracked, roots.packages);
  const hits = [];
  for (const file of [...tracked].filter(sourceFile)) {
    const ast = ts.createSourceFile(file, readFileSync(join(cwd, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const source = upstream.get(file);
    let last;
    for (const { text, offset } of comments(ast)) {
      const previous = last?.text.startsWith('//') && text.startsWith('//')
        && /^\r?\n[ \t]*$/.test(ast.text.slice(last.end, offset)) ? last.text : undefined;
      last = { text, end: offset + text.length };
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
      const filePaths = '  ' + text.slice(2)
        .replace(URLS, (url) => ' '.repeat(url.length))
        .replace(PATH_EXAMPLE, (_, marker, span) => marker + ' '.repeat(span.length));
      for (const match of filePaths.matchAll(PATH)) {
        const context = text.slice(0, match.index);
        const target = completedPath(match[0], context, previous);
        if (!recordedUpstream(source, target, text, previous)
            && missing(file, target, context, tracked, basenames, roots)) add('file', target, match.index);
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
