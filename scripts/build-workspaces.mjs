// The workspaces built in dependency order: each package once, after every workspace package it names (dependencies,
// devDependencies, peerDependencies, optionalDependencies), so a package compiles against its dependencies' dists as
// this tree's sources make them, never a dist an earlier build left behind. A package's own build compiles itself
// alone; this order is what builds what it imports first. A cycle among the workspaces, or a build that fails, stops it
// loudly.
//   node scripts/build-workspaces.mjs            build every workspace that has a build script, in order
//   node scripts/build-workspaces.mjs --order    print the order, one package name a line, and build nothing
//   node scripts/build-workspaces.mjs --changed  build only the stale packages (see below), in the same order
//   node scripts/build-workspaces.mjs --stale    print the stale packages, one a line, and build nothing
//   node scripts/build-workspaces.mjs --only a,b  build only those, in the same order, and with them every workspace they
//                                                 depend on that is stale: none compiles against an out-of-date dist
//   --console                                     build the console (scripts/build-console.mjs) beside the workspaces too;
//                                                 a package that reads its dist (serve) starts after it. The root build's way.
//   --jobs <n>                                    builds at once (default: the machine's CPUs). Each package starts once every
//                                                 dependency it names has built, so the order holds; --jobs 1 is one at a time.
//                                                 A build's output is printed whole when it ends, never interleaved with another's.
//
// Stale: a package with no build stamp (never built by this script, its dist cleared, or its last build failed), whose inputs
// (every file under it but dist and node_modules, by path, size and time, and the root tsconfig.base.json and lockfile)
// differ from its stamp's, that depends on a stale package, or that depends on one built again since it was. The stamp
// (node_modules/.cache/agentrun-build-stamp) is written only after a build that succeeds and cleared when one starts, so a failed build, which
// tsc may still emit files for, never reads as current. A package with no build script is never stale.
//   --root <dir>                                  the repository to build (default: this script's)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consoleIsCurrent } from './build-console.mjs';
import { isMain } from './is-main.mjs';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { npmSpawn } from './npm-command.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/** The workspace packages under `root` (its package.json's `workspaces`, each a `dir/*` glob): name, directory, the
 *  workspace packages it names, and whether it has a build script. */
export function workspaces(root = ROOT) {
  const globs = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).workspaces ?? [];
  const found = [];
  for (const glob of globs) {
    if (!glob.endsWith('/*')) throw new Error(`build-workspaces: a workspace glob it does not read: ${glob}`);
    const parent = join(root, glob.slice(0, -2));
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const file = join(parent, entry.name, 'package.json');
      if (!entry.isDirectory() || !existsSync(file)) continue;
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      found.push({ name: manifest.name, dir: join(parent, entry.name), named: FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})), build: typeof manifest.scripts?.build === 'string' });
    }
  }
  const names = new Set(found.map((p) => p.name));
  return found.map(({ named, ...rest }) => ({ ...rest, deps: [...new Set(named.filter((name) => names.has(name) && name !== rest.name))].sort() }));
}

/** The packages' names, each after every package it depends on, ties by name. A cycle throws, naming it. */
export function buildOrder(packages) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const order = [];
  const state = new Map();
  const visit = (name, path) => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') {
      const cycle = [...path.slice(path.indexOf(name)), name];
      throw new Error(`build-workspaces: the workspaces depend on each other in a cycle: ${cycle.join(' -> ')}`);
    }
    state.set(name, 'visiting');
    for (const dep of byName.get(name).deps) visit(dep, [...path, name]);
    state.set(name, 'done');
    order.push(name);
  };
  for (const name of [...byName.keys()].sort()) visit(name, []);
  return order;
}

/** `names`, in the order buildOrder gives every package. A name that is no workspace, or a package among them that
 *  depends on a workspace outside them with no dist (`built(p)`), throws: it would compile against nothing. */
export function subsetOrder(packages, names, built = (p) => existsSync(join(p.dir, 'dist'))) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  for (const name of names) if (!byName.has(name)) throw new Error(`build-workspaces: ${name} is not a workspace`);
  const wanted = new Set(names);
  for (const name of wanted) {
    for (const dep of byName.get(name).deps) {
      if (!wanted.has(dep) && !built(byName.get(dep))) throw new Error(`build-workspaces: ${name} depends on ${dep}, which is not in the build and has no dist`);
    }
  }
  return buildOrder(packages).filter((name) => wanted.has(name));
}

/** Where a package's build stamp is, under its own node_modules (git ignores it, and `npm pack` never carries it): readStamp
 *  reads none when the package has no dist, so a build that clears or rewrites the dist (`rm -rf dist`) leaves a stamp that no longer matches it. */
export const STAMP = join('node_modules', '.cache', 'agentrun-build-stamp');
const stampPath = (pkg) => join(pkg.dir, STAMP);
/** What a build reads beyond its own folder: the console's build, which serve copies into its dist. */
const READS = {
  '@parcha/agentrun-serve': { also: ['apps/console/dist'] },
};
/** The files outside a package that every build reads: the shared compiler settings and the lockfile that fixes what it compiles against. */
const SHARED = ['tsconfig.base.json', 'pnpm-lock.yaml'];

/** A hash of what a package's build reads: the path, size and modification time of every file under it but `dist` and
 *  `node_modules` (so a file added, deleted or edited changes it, even when every file left is older than the dist), and of the
 *  shared files under `root` (SHARED), and of what READS names for it. */
export function inputsOf(pkg, root = ROOT) {
  const lines = [];
  const reads = READS[pkg.name] ?? {};
  const walk = (dir, rel, skip = ['dist', 'node_modules', '.git']) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      if (entry.isDirectory()) {
        if (!skip.includes(entry.name)) walk(join(dir, entry.name), `${rel}${entry.name}/`, skip);
      } else {
        const st = statSync(join(dir, entry.name));
        lines.push(`${rel}${entry.name}\t${st.size}\t${st.mtimeMs}`);
      }
    }
  };
  if (existsSync(pkg.dir)) walk(pkg.dir, '');
  for (const also of reads.also ?? []) {
    const path = join(root, also);
    if (!existsSync(path)) lines.push(`../${also}\tnone`);
    else if (statSync(path).isDirectory()) walk(path, `../${also}/`, ['node_modules', '.git']);
    else lines.push(`../${also}\t${statSync(path).size}\t${statSync(path).mtimeMs}`);
  }
  for (const file of SHARED) {
    const path = join(root, file);
    lines.push(`../${file}\t${existsSync(path) ? `${statSync(path).size}\t${statSync(path).mtimeMs}` : 'none'}`);
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** A hash of a package's dist: the path, size and modification time of every file in it. The stamp records it, so a dist that
 *  changed after the stamp (a direct `npm run build -w` that cleared it and was cut short, or ran again) is not the one the
 *  stamp describes. */
export function distOf(pkg) {
  const lines = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      if (entry.isDirectory()) walk(join(dir, entry.name), `${rel}${entry.name}/`);
      else { const st = statSync(join(dir, entry.name)); lines.push(`${rel}${entry.name}\t${st.size}\t${st.mtimeMs}`); }
    }
  };
  walk(join(pkg.dir, 'dist'), '');
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** A package's build stamp, `{ id, inputs, deps }`, or undefined when it has none (never built here, its dist cleared or
 *  changed since the stamp was written).
 *  `inputs` is what the build read (inputsOf), `deps` the id of each workspace dependency's stamp the build ran against,
 *  and `id` names this stamp: it changes whenever the package is built again. */
export function readStamp(pkg) {
  try {
    if (!existsSync(join(pkg.dir, 'dist'))) return undefined;
    const raw = readFileSync(stampPath(pkg), 'utf8');
    if (JSON.parse(raw).dist !== distOf(pkg)) return undefined;
    return { ...JSON.parse(raw), id: createHash('sha256').update(raw).digest('hex').slice(0, 16) };
  } catch {
    return undefined;
  }
}

/** Records that `pkg` was built from `inputs` against `deps`, after a build that succeeded. */
export function writeStamp(pkg, inputs, deps) {
  mkdirSync(dirname(stampPath(pkg)), { recursive: true });
  writeFileSync(stampPath(pkg), `${JSON.stringify({ inputs, deps, dist: distOf(pkg), at: Date.now() })}\n`);
}

/** Forgets that `pkg` was built: a build in progress, or one that failed, leaves no stamp, however much it emitted. */
export function clearStamp(pkg) {
  rmSync(stampPath(pkg), { force: true });
}

/** The names of the packages that need building, in `order`. One that has a build script is stale when it has no stamp (never
 *  built by this script, or its dist cleared, or its last build failed or was cut short), when what its build reads has
 *  changed since the stamp (`inputs(p)`: a file edited, added or deleted, or the shared compiler settings), when a package it
 *  depends on is stale (that one is built first), or when a package it depends on was built again since it was (the stamp's
 *  record of that dependency's id no longer matches `stamp(dep)`). A package in `force` (one a build is asked for, which is about
 *  to be built again) counts as stale, so what depends on it is too. A package with no build script is never stale. */
export function stalePackages(packages, order, { inputs = (p) => inputsOf(p), stamp = readStamp, force = new Set() } = {}) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const stale = new Set();
  for (const name of order) {
    const p = byName.get(name);
    if (!p.build) continue;
    const mine = stamp(p);
    const behind = (dep) => stale.has(dep) || (byName.get(dep)?.build === true && mine?.deps?.[dep] !== stamp(byName.get(dep))?.id);
    if (force.has(name) || !mine || mine.inputs !== inputs(p) || p.deps.some(behind)) stale.add(name);
  }
  return stale;
}

/** `names` and every stale package they depend on, through any depth: what a build of `names` must build for none of them to
 *  compile against an out-of-date dist. */
export function withStaleDeps(packages, names, stale) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const wanted = new Set(names);
  const visit = (name) => {
    for (const dep of byName.get(name)?.deps ?? []) {
      if (stale.has(dep) && !wanted.has(dep)) wanted.add(dep);
      visit(dep);
    }
  };
  for (const name of names) visit(name);
  return [...wanted];
}

/** Builds each of `order` that has a build script, once, each after every one of its dependencies in `order` has built
 *  (and after the names `after` gives it), at most `jobs` at a time. `build(name)` gives its exit status, or a promise of
 *  it. The first build that fails starts no other: those already running finish, and nothing after it is built.
 *  Resolves `{ built }`, the names built in the order they finished, and with a failure `failed` and its `status`.
 *  Names that can never start, each waiting on another that waits on it (a cycle through `after`), are a failure too:
 *  `stuck`, each name with the names it still waits on, never a run that ends as if they were built.
 *  `jobs: 1` builds them one at a time, in `order`. */
export async function buildAll(packages, order, build, { jobs = 1, after = {} } = {}) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const queued = order.filter((name) => byName.get(name)?.build || Object.hasOwn(after, name) || !byName.has(name));
  const inRun = new Set(queued);
  const waitsOn = (name) => [...(byName.get(name)?.deps ?? []), ...(after[name] ?? [])].filter((dep) => inRun.has(dep));
  const built = [];
  const done = new Set();
  let failure;
  let running = 0;
  return new Promise((resolve) => {
    const next = () => {
      if (!failure) {
        for (const name of [...queued]) {
          if (running >= Math.max(1, jobs)) break;
          if (!waitsOn(name).every((dep) => done.has(dep))) continue;
          queued.splice(queued.indexOf(name), 1);
          running += 1;
          Promise.resolve()
            .then(() => build(name))
            .catch((error) => {
              process.stderr.write(`build-workspaces: ${name}: ${error?.stack ?? error}\n`);
              return 1;
            })
            .then((status) => {
              running -= 1;
              if (status === 0) { done.add(name); built.push(name); } else failure ??= { failed: name, status };
              next();
            });
        }
      }
      if (running === 0 && (failure || queued.length === 0 || !queued.some((name) => waitsOn(name).every((dep) => done.has(dep))))) {
        if (failure) resolve({ built, ...failure });
        else if (queued.length) resolve({ built, stuck: Object.fromEntries(queued.map((name) => [name, [...new Set(waitsOn(name).filter((dep) => !done.has(dep)))]])) });
        else resolve({ built });
      }
    };
    next();
  });
}

/** Runs npm's `args` in `cwd` and holds its output until it exits, so builds running at once never interleave a line:
 *  `{ status, output }`. */
function runHeld(command, args, cwd) {
  return new Promise((resolve) => {
    const child = command === 'npm' ? npmSpawn(args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }) : spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => resolve({ status: 1, output: `${error.message}\n` }));
    child.on('close', (code) => resolve({ status: code ?? 1, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

/** The pseudo-package `--console` adds: the console's build (scripts/build-console.mjs), which serve copies into its dist. */
export const CONSOLE = 'apps/console';

if (isMain(import.meta)) {
  const flag = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
  const root = flag('--root') ? resolve(flag('--root')) : ROOT;
  const packages = workspaces(root);
  const only = flag('--only');
  const full = buildOrder(packages);
  const changed = process.argv.includes('--changed');
  const withConsole = process.argv.includes('--console');
  // The packages whose build reads the console's dist (READS): with --console each starts after the console's build.
  const readers = withConsole ? Object.entries(READS).filter(([, r]) => r.also?.includes(`${CONSOLE}/dist`)).map(([name]) => name) : [];
  const asksStale = only || changed || process.argv.includes('--stale');
  // Staleness is read before the console builds: a console that will build again changes what its readers read, so they
  // count as stale now, as they would after the console's build.
  const consoleChanges = withConsole && asksStale && !consoleIsCurrent(root);
  // The files are only walked when a mode asks which packages are stale: the plain build rebuilds every package.
  const stale = asksStale ? stalePackages(packages, full, { inputs: (p) => inputsOf(p, root), force: new Set([...(only?.split(',').filter(Boolean) ?? []), ...(consoleChanges ? readers : [])]) }) : new Set();
  const named = only ? withStaleDeps(packages, only.split(',').filter(Boolean), stale) : undefined;
  let order = named ? subsetOrder(packages, named) : full;
  if (changed) order = order.filter((name) => stale.has(name));
  if (process.argv.includes('--order')) {
    process.stdout.write(`${order.join('\n')}\n`);
  } else if (process.argv.includes('--stale')) {
    process.stdout.write(order.filter((name) => stale.has(name)).map((name) => `${name}\n`).join(''));
  } else {
    if (order.length === 0 && !withConsole) process.stdout.write('build-workspaces: every workspace is up to date\n');
    const byName = new Map(packages.map((p) => [p.name, p]));
    const jobs = flag('--jobs') ? Number(flag('--jobs')) : availableParallelism();
    if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`build-workspaces: --jobs takes a whole number above 0, not ${flag('--jobs')}`);
    // With --console, the console builds beside the workspaces, and each package that reads its dist (READS) after it.
    const run = withConsole ? [CONSOLE, ...order] : order;
    const after = Object.fromEntries(readers.map((name) => [name, [CONSOLE]]));
    const result = await buildAll(packages, run, async (name) => {
      const started = Date.now();
      if (name === CONSOLE) {
        const { status, output } = await runHeld(process.execPath, [join(root, 'scripts', 'build-console.mjs')], root);
        process.stdout.write(`${output}build-workspaces: ${CONSOLE} ${status === 0 ? 'built' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
        return status;
      }
      const p = byName.get(name);
      // The stamp goes before the build and comes back only if it succeeds on inputs that did not change under it.
      clearStamp(p);
      const before = inputsOf(p, root);
      const { status, output } = await runHeld('npm', ['run', 'build', '-w', name], root);
      process.stdout.write(`${output}build-workspaces: ${name} ${status === 0 ? 'built' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
      if (status === 0 && inputsOf(p, root) === before) writeStamp(p, before, Object.fromEntries(p.deps.filter((dep) => byName.get(dep)?.build).map((dep) => [dep, readStamp(byName.get(dep))?.id ?? 'none'])));
      return status;
    }, { jobs, after });
    if (result.failed) {
      process.stderr.write(`build-workspaces: ${result.failed}'s build failed (${result.status}); nothing that waited for it was built\n`);
      process.exit(result.status || 1);
    }
    if (result.stuck) {
      const waits = Object.entries(result.stuck).map(([name, on]) => `${name} waits on ${on.join(', ')}`).join('; ');
      process.stderr.write(`build-workspaces: ${Object.keys(result.stuck).join(', ')} never started, each waiting on another (${waits}); nothing was built for them\n`);
      process.exit(1);
    }
  }
}
