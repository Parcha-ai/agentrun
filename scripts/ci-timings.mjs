// Rewrites scripts/ci-timings.json, the weights scripts/ci-plan.mjs shards by, from CI job logs (Blacksmith runners).
//   node scripts/ci-timings.mjs <job log>... <results>.ndjson...
// A log is a job's raw log (`gh api repos/<owner>/<repo>/actions/jobs/<id>/logs`): test shards and pi parts, from runs
// in the merge queue (every test, on the Blacksmith runners a pull request's shards also run on; a log from GitHub's runners
// would weigh the files for a runner the plan is not balanced for). For each suite a log runs, it reads node --test's TAP or spec
// reporter (each top-level test's time, credited to the file that declares a test of that name) or vitest's per-file
// lines, and the suite's wall time (node --test's closing duration_ms, vitest's Duration); for a pi part, each
// workspace's type-check. It writes the median over the logs of each file's seconds, each suite's file total over its wall time
// (its parallelism: the 90th percentile over the logs, what the suite keeps up when its files fill node --test's slots, as
// a shard whose wall is one long file reads low), the wall of each suite scripts/ci-shards.json runs whole, and each
// type-check. A test whose name
// matches no file, or several, is left out: its file keeps its suite's median weight, as a new file does.
// The results a shard keeps (the artifacts test-results-<shard>, each suite's <shard>.<suite>.ndjson) name the file of every
// test, so they set the weight of each file they hold, over the logs' names: a file whose tests are named by a template, or
// like another file's, had next to none, and message-at-approval and question-beside-a-tool (700 s of tests each) were dealt
// as if they took a minute.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './is-main.mjs';
import { readConfig, readSuites } from './ci-plan.mjs';

const ANSI = /\x1b\[[0-9;]*m/g;
const LINE = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?(.*)$/;

/** The suite a line starts (`npm exec|run test -w <name>`, `npm run <root script>`, `npm exec -c "node --test` at the root), or undefined. */
function started(line, rootSuites) {
  const workspace = /^(?:##\[group\]|\$ )npm (?:run test|exec) -w (\S+)/.exec(line);
  if (workspace) return workspace[1];
  const root = /^(?:##\[group\]|\$ )npm run (\S+)$/.exec(line);
  if (root && rootSuites.includes(root[1])) return root[1];
  // A root suite's files, as ci-shard runs them (`npm exec -c "node --test ..."`, or earlier `node --test ...` for examples).
  const files = /^(?:##\[group\]|\$ )(?:npm exec -c "?)?node --test(?: --test-[a-z]+=\d+)* '?([\w.-]+)\//.exec(line);
  if (files) return rootSuites.find((name) => (name === 'test:examples' ? files[1] === 'examples' : name === 'test:release' && files[1] === 'scripts'));
  return undefined;
}

/** One log's suites: `[{ suite, tests: [[name, seconds]], files: [[file, seconds]], wall }]` and its type-checks `[[name, seconds]]`. */
export function readLog(text, rootSuites) {
  const suites = [];
  const typechecks = [];
  let current;
  let pending;
  let typecheck;
  for (const raw of text.split('\n')) {
    const match = LINE.exec(raw.trimEnd());
    if (!match) continue;
    const at = Date.parse(raw.slice(0, raw.indexOf(' ')));
    const line = match[1].replace(ANSI, '');
    if (typecheck && (line.startsWith('$ ') || /^pi \d/.test(line))) { typechecks.push([typecheck.name, (at - typecheck.at) / 1000]); typecheck = undefined; }
    const check = /^\$ npm run typecheck -w (\S+)/.exec(line);
    if (check) typecheck = { name: check[1], at };
    const suite = started(line, rootSuites);
    if (suite || line.startsWith('$ ') || /^pi \d/.test(line) || line.startsWith('##[endgroup]')) {
      current = suite ? { suite, tests: [], files: [], wall: undefined } : undefined;
      if (current) suites.push(current);
      pending = undefined;
      continue;
    }
    if (!current) continue;
    // node --test's spec reporter (node 24's default): a top-level test is an unindented ✔, ✖ or ﹣ line with its time; the
    // recap of failures after `✖ failing tests:` repeats them, so it is not counted again.
    if (line === '✖ failing tests:') { current.recap = true; continue; }
    const spec = /^[✔✖﹣] (.*) \(([\d.]+)ms\)(?: # .*)?$/.exec(line);
    if (spec) { if (!current.recap) current.tests.push([spec[1], Number(spec[2]) / 1000]); continue; }
    const specWall = /^ℹ duration_ms ([\d.]+)$/.exec(line);
    if (specWall) { current.wall = Number(specWall[1]) / 1000; continue; }
    const result = /^(?:not )?ok \d+ - (.*?)(?: # (?:SKIP|TODO).*)?$/.exec(line);
    if (result) { pending = result[1]; continue; }
    const duration = /^ {2}duration_ms: ([\d.]+)$/.exec(line);
    if (duration && pending !== undefined) { current.tests.push([pending, Number(duration[1]) / 1000]); pending = undefined; continue; }
    const vitest = /^\s*[✓×❯↓]\s+(test\/\S+\.test\.ts)\s+\(\d+ tests?[^)]*\)\s*(\d+)ms/.exec(line);
    if (vitest) { current.files.push([vitest[1], Number(vitest[2]) / 1000]); continue; }
    const tapWall = /^# duration_ms ([\d.]+)$/.exec(line);
    if (tapWall) current.wall = Number(tapWall[1]) / 1000;
    const vitestWall = /^\s*Duration\s+([\d.]+)(m?s)\b/.exec(line);
    if (vitestWall) current.wall = Number(vitestWall[1]) / (vitestWall[2] === 'ms' ? 1000 : 1);
  }
  for (const suite of suites) delete suite.recap;
  return { suites, typechecks };
}

const unescape = (text) => text.replace(/\\(['"`\\])/g, '$1').replace(/\\n/g, '\n');
// A call on a value (`/re/.test(...)`, `t.test(...)`) declares no top-level test: read as one, a template's pattern could
// match every name and leave every test of its suite uncredited.
const DECLARED = /(?<![.\w$])(?:test|it|describe|suite)(?:\.(?:skip|only|todo))?\s*\(\s*(?:(['"])((?:\\.|(?!\1)[^\\\n])*)\1|`((?:\\.|[^`\\])*)`)/g;

/** A template's literal text around its `${...}` substitutions, a substitution's braces counted (`${{ a: 1 }[k]}` is one). */
export function literals(template) {
  const parts = [];
  let part = '';
  for (let i = 0; i < template.length; i++) {
    if (template[i] === '\\') { part += template.slice(i, i + 2); i++; continue; }
    if (template[i] !== '$' || template[i + 1] !== '{') { part += template[i]; continue; }
    let depth = 0;
    for (i++; i < template.length; i++) { if (template[i] === '{') depth++; else if (template[i] === '}' && --depth === 0) break; }
    parts.push(part);
    part = '';
  }
  return [...parts, part];
}

/** The top-level test names each file of a suite declares, as exact names and as patterns for template strings. */
export function declaredNames(root, suite) {
  return suite.files.map((file) => {
    const source = readFileSync(join(root, suite.cwd, file), 'utf8');
    const names = [];
    for (const m of source.matchAll(DECLARED)) {
      if (m[3] === undefined) names.push({ exact: unescape(m[2]) });
      else names.push({ pattern: new RegExp(`^${literals(m[3]).map((part) => unescape(part).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^]*')}$`) });
    }
    return { file, names };
  });
}

/** The one file of `declared` that declares a test called `name` (TAP's escapes undone), or undefined. A name one file
 *  declares exactly is that file's, whatever a template elsewhere (`${a}: ${b}`) would match. */
export function fileOf(declared, name) {
  const plain = name.replace(/\\#/g, '#').replace(/\\\\/g, '\\');
  const exact = declared.filter(({ names }) => names.some((n) => n.exact === plain));
  const hits = exact.length ? exact : declared.filter(({ names }) => names.some((n) => n.pattern?.test(plain)));
  return hits.length === 1 ? hits[0].file : undefined;
}

const median = (values) => { const s = [...values].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const ninetieth = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.9) - 1];
const tenths = (value) => Math.round(value * 10) / 10;

/** The timings, from the logs' texts, for the suites under `root`. */
export function timingsOf(root, texts, { config } = readConfig(root)) {
  const suites = new Map(readSuites(root, { config }).map((suite) => [suite.name, suite]));
  const declared = new Map();
  const files = new Map();
  const parallelism = new Map();
  const walls = new Map();
  const typecheck = new Map();
  const push = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value]);
  for (const text of texts) {
    const log = readLog(text, config.rootSuites ?? []);
    for (const [name, seconds] of log.typechecks) push(typecheck, name, seconds);
    for (const run of log.suites) {
      const suite = suites.get(run.suite);
      if (!suite) continue;
      if (!declared.has(suite.name) && !suite.whole) declared.set(suite.name, declaredNames(root, suite));
      const perFile = new Map();
      let total = 0;
      for (const [file, seconds] of run.files) { perFile.set(file, (perFile.get(file) ?? 0) + seconds); total += seconds; }
      for (const [name, seconds] of run.tests) {
        total += seconds;
        const file = suite.whole ? undefined : fileOf(declared.get(suite.name), name);
        if (file) perFile.set(file, (perFile.get(file) ?? 0) + seconds);
      }
      for (const [file, seconds] of perFile) if (suite.files.includes(file)) push(files, suite.cwd === '.' ? file : `${suite.cwd}/${file}`, seconds);
      if (run.wall > 1) {
        if (total > 0) push(parallelism, suite.name, total / run.wall);
        if (suite.whole) push(walls, suite.name, run.wall);
      }
    }
  }
  const out = (map, of = median) => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, values]) => [key, tenths(of(values))]));
  return { parallelism: out(parallelism, ninetieth), walls: out(walls), typecheck: out(typecheck), files: out(files) };
}

/** Each test file's seconds from results files' texts (packages/serve/scripts/test-run-reporter.mjs), the median over the
 *  texts that hold it: the times of its tests and suites that no other one holds. A suite's time is its own, whatever it
 *  runs side by side, and a test's has its subtests' in it. */
export function keptTimes(root, texts) {
  const runs = new Map(), paths = new Map();
  // The runner's absolute path, from the first folder this checkout has too.
  const here = (file) => {
    if (!paths.has(file)) {
      const parts = file.split('/').filter(Boolean);
      paths.set(file, parts.map((_, at) => parts.slice(at).join('/')).find((path) => existsSync(join(root, path))));
    }
    return paths.get(file);
  };
  for (const text of texts) {
    const files = new Map();
    for (const line of text.split('\n').filter(Boolean)) {
      const { type, of, nesting, ms } = JSON.parse(line);
      if ((type !== 'pass' && type !== 'fail') || !of) continue;
      if (nesting === undefined) throw new Error('these results do not say which test holds which (kept before the reporter wrote `nesting`): take a newer run\'s');
      if (nesting) continue;
      const path = here(of);
      if (path) files.set(path, (files.get(path) ?? 0) + ms / 1000);
    }
    for (const [path, seconds] of files) runs.set(path, [...(runs.get(path) ?? []), seconds]);
  }
  return Object.fromEntries([...runs].map(([path, seconds]) => [path, tenths(median(seconds))]));
}

/** `measured` file weights, plus each of `previous`'s that the logs did not measure and whose file still exists
 *  (`exists(path)`): a test whose names the logs credit to no file (a name built at run time, say) keeps the weight it
 *  had, never its suite's median, which can be a tenth of it. A file that is gone drops out. */
export function carriedOver(previous, measured, exists) {
  const files = { ...measured };
  for (const [path, seconds] of Object.entries(previous ?? {})) if (!(path in files) && exists(path)) files[path] = seconds;
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}

if (isMain(import.meta)) {
  const given = process.argv.slice(2), kept = given.filter((path) => path.endsWith('.ndjson')), logs = given.filter((path) => !kept.includes(path));
  // The logs alone would put back the weights by name, next to none for a file whose names they cannot credit.
  if (!logs.length || !kept.length) { console.error('usage: node scripts/ci-timings.mjs <job log>... <results>.ndjson...'); process.exit(2); }
  const root = process.cwd();
  const timings = timingsOf(root, logs.map((path) => readFileSync(path, 'utf8')));
  Object.assign(timings.files, keptTimes(root, kept.map((path) => readFileSync(path, 'utf8'))));
  const previousPath = join(root, 'scripts', 'ci-timings.json');
  const previous = existsSync(previousPath) ? JSON.parse(readFileSync(previousPath, 'utf8')).files : undefined;
  timings.files = carriedOver(previous, timings.files, (path) => existsSync(join(root, path)));
  const about = 'Seconds on a Blacksmith runner (the merge queue\'s), medians over CI job logs, written by scripts/ci-timings.mjs: files, each test file\'s own time; parallelism, a suite\'s file total over its wall time (90th percentile); walls, a suite run as a whole; typecheck, a workspace\'s type-check in a pi part.';
  writeFileSync(join(root, 'scripts', 'ci-timings.json'), `${JSON.stringify({ about, ...timings }, null, 1)}\n`);
  console.log(`scripts/ci-timings.json: ${Object.keys(timings.files).length} files, ${Object.keys(timings.parallelism).length} suites, ${Object.keys(timings.typecheck).length} type-checks, from ${logs.length} logs and ${kept.length} results files`);
}
