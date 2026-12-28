// Codex's state databases, made once per binary and copied into each session's CODEX_HOME. Written for AgentRun.
//
// app-server creates and migrates five SQLite files in CODEX_HOME at every start (state_5, logs_2, goals_1, memories_1,
// queue_1), and a drive always starts on a wiped CODEX_HOME (harness.ts: the log wins), so every drive paid for it: about
// 170 ms of the 290 ms to app-server's `initialize` reply in the runner's image. No config turns it off.
//
// The seed is those five files as the pinned binary itself makes them: once per binary, by the host (the runner, at its
// start), in an empty CODEX_HOME of its own, with nothing of the host's environment but PATH. Each file is checked
// (`integrity_check`) and vacuumed into one file (`VACUUM INTO`), so a database whose schema is still in its write-ahead
// log is copied whole and no -wal or -shm file is ever kept. The files and a stamp (the binary's version and sha256, and
// each file's sha256) go into `<root>/<version>`, read-only, by one rename.
//
// A session reads it (readStateSeed) only when the folder and every file in it are the host's (owned by its uid, writable
// by no one else), it holds no link and no file but the five and the stamp, each file's bytes are the ones the stamp names,
// and the stamp names this session's binary. Anything else: no seed, and Codex makes its own databases, as it does
// without one; the host's log says why. The machine writes each file into the session's CODEX_HOME as a file of its own
// (host/machine.ts), so nothing a run writes reaches the seed.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CacheFile } from './host/process.js';

/** The databases the pinned binary makes in an empty CODEX_HOME at its start: the seed's files. */
export const STATE_SEED_FILES = Object.freeze(['goals_1.sqlite', 'logs_2.sqlite', 'memories_1.sqlite', 'queue_1.sqlite', 'state_5.sqlite'] as const);
/** The seed's stamp: which binary made it, and each file's sha256. */
export const STATE_SEED_STAMP = 'seed.json';

/** The rows the pinned binary writes itself when it makes its databases in an empty home, by file and table, and how
 *  many: its migrations' own bookkeeping (`_sqlx_migrations`, as many as its version has: `undefined`), `sqlite_sequence`
 *  at 0, and the fixed rows of an empty home (a finished backfill of nothing, the "Pinned" section, the memories'
 *  consolidation singleton). A make whose databases hold any other row, or another count, is refused (seedRowsWhy). */
export const STATE_SEED_ROWS: Readonly<Record<(typeof STATE_SEED_FILES)[number], Readonly<Record<string, number | undefined>>>> = Object.freeze({
  'goals_1.sqlite': { _sqlx_migrations: undefined },
  'logs_2.sqlite': { _sqlx_migrations: undefined, sqlite_sequence: 1 },
  'memories_1.sqlite': { _sqlx_migrations: undefined, consolidation_progress: 1 },
  'queue_1.sqlite': { _sqlx_migrations: undefined, sqlite_sequence: 1 },
  'state_5.sqlite': { _sqlx_migrations: undefined, backfill_state: 1, thread_sections: 1 },
});

/** The triggers the pinned binary makes itself, by file: they keep a queue's revision and a thread's times in step. A
 *  seed holds no other trigger and no view, either of which would act on what a run's Codex writes or reads in its copy. */
export const STATE_SEED_TRIGGERS: Readonly<Record<(typeof STATE_SEED_FILES)[number], readonly string[]>> = Object.freeze({
  'goals_1.sqlite': [],
  'logs_2.sqlite': [],
  'memories_1.sqlite': [],
  'queue_1.sqlite': ['queued_items_revision_after_delete', 'queued_items_revision_after_insert', 'queued_items_revision_after_update'],
  'state_5.sqlite': ['threads_created_at_ms_after_insert', 'threads_created_at_ms_after_update', 'threads_recency_at_after_insert', 'threads_updated_at_ms_after_insert', 'threads_updated_at_ms_after_update'],
});

/** Why the databases in `dir` are not a seed's (a row of a table STATE_SEED_ROWS keeps empty, another count where it
 *  names one, a sequence that says a row was ever inserted), or undefined. Each opened read-only. */
export function seedRowsWhy(dir: string): string | undefined {
  return rowsWhy((name) => {
    const path = join(dir, name);
    return new DatabaseSync(path, { readOnly: true });
  });
}

/** seedRowsWhy of a seed's files as bytes (HeldStateSeed's), each checked in a database of its own in memory: what is
 *  checked is what is handed on, with no file between them that another process of the same user could write. The bytes
 *  given are copied, never changed. */
export function seedBytesWhy(files: readonly CacheFile[]): string | undefined {
  const names = files.map((f) => f.path).sort();
  if (names.join() !== [...STATE_SEED_FILES].sort().join()) return `the seed's files are ${names.join(', ') || 'none'}, not ${STATE_SEED_FILES.join(', ')}`;
  let at = '';
  try {
    return rowsWhy((name) => {
      at = name;
      // Opened read-only, though deserialize gives the connection a database of its own that SQLite does not hold
      // read-only: what keeps it unwritten is that rowsWhy runs only the reads a copier may run (store-sql-guard's
      // COPY_SQL), and it is a copy, so the bytes handed on are never the ones it opens.
      const db = new DatabaseSync(':memory:', { readOnly: true });
      try {
        // node:sqlite's deserialize (in every Node this package runs on, >= 24.22.3; not yet in its types).
        (db as DatabaseSync & { deserialize(bytes: Uint8Array): void }).deserialize(Uint8Array.from(files.find((f) => f.path === name)!.bytes));
      } catch (error) {
        db.close();
        throw error;
      }
      return db;
    });
  } catch (error) {
    // Bytes that are no database (or not one SQLite can read) are no seed.
    return `${at}: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
  }
}

/** The check of seedRowsWhy and seedBytesWhy, each of the five databases opened by `open`. */
function rowsWhy(open: (name: (typeof STATE_SEED_FILES)[number]) => DatabaseSync): string | undefined {
  for (const name of STATE_SEED_FILES) {
    const allowed: Readonly<Record<string, number | undefined>> = STATE_SEED_ROWS[name];
    const db = open(name);
    try {
      const objects = db.prepare('SELECT type, name FROM sqlite_schema ORDER BY name').all() as { type: string; name: string }[];
      // Tables, their indexes, and the binary's own triggers (STATE_SEED_TRIGGERS) alone.
      const other = objects.find((o) => o.type !== 'table' && o.type !== 'index' && !(o.type === 'trigger' && STATE_SEED_TRIGGERS[name].includes(o.name)));
      if (other) return `${name}: it holds the ${other.type} ${other.name}, which the binary does not make`;
      const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
      for (const table of tables) {
        const quoted = table.replaceAll('"', '""');
        const n = Number((db.prepare(`SELECT count(*) AS n FROM "${quoted}"`).get() as { n: number }).n);
        if (n === 0) continue;
        const rows = (count: number) => `${count} row${count === 1 ? '' : 's'}`;
        if (!Object.hasOwn(allowed, table)) return `${name}: its table ${table} holds ${rows(n)}, and a seed holds none there`;
        const want = allowed[table];
        if (want !== undefined && n !== want) return `${name}: its table ${table} holds ${rows(n)}, and a seed holds ${want}`;
      }
      if (tables.includes('sqlite_sequence')) {
        const seqs = (db.prepare('SELECT seq FROM sqlite_sequence').all() as { seq: unknown }[]).map((r) => Number(r.seq));
        if (seqs.some((seq) => seq !== 0)) return `${name}: sqlite_sequence says a row was inserted (${seqs.join(', ')}), and in a seed none ever was`;
      }
    } finally {
      db.close();
    }
  }
  return undefined;
}
/** How long the binary may take to answer `initialize` in the seed's home (it takes well under a second). */
const MAKE_MS = 20_000;
/** How long it may take to exit once its input ends, before it is killed. */
const EXIT_MS = 5_000;
/** A make's work folder older than this is one a host killed mid-make left: the next make removes it. */
const LEFT_MS = 10 * 60_000;

/** The binary a seed is for: its command, the version and sha256 it was checked against. */
export interface StateSeedBinary {
  command: string;
  version: string;
  sha256: string;
}

/** The stamp a seed holds. */
interface Stamp {
  codex: string;
  sha256: string;
  files: Record<string, string>;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The environment the seed's Codex runs in: PATH from `from`, and its own folders. No key, token, proxy setting or
 *  CODEX_* variable of the host's reaches it. */
export function stateSeedEnv(dirs: { home: string; codexHome: string; tmp: string }, from: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return {
    PATH: from.PATH ?? '/usr/bin:/bin',
    HOME: dirs.home,
    CODEX_HOME: dirs.codexHome,
    TMPDIR: dirs.tmp,
    XDG_CONFIG_HOME: `${dirs.home}/.config`,
    XDG_DATA_HOME: `${dirs.home}/.local/share`,
    XDG_STATE_HOME: `${dirs.home}/.local/state`,
    XDG_CACHE_HOME: `${dirs.home}/.cache`,
    NO_COLOR: '1',
  };
}

/** Each of `names` in `from`, checked (`PRAGMA integrity_check`) and vacuumed into one file of the same name in `into`
 *  (`VACUUM INTO`): what its write-ahead log holds is in it, and no -wal or -shm file is made. Throws, naming the file,
 *  when one fails its check. */
export function compactInto(from: string, into: string, names: readonly string[]): void {
  for (const name of names) {
    let db: DatabaseSync | undefined;
    try {
      // Read-only: the check and the copy change nothing of the file Codex wrote (VACUUM INTO writes a new one).
      const file = join(from, name);
      db = new DatabaseSync(file, { readOnly: true });
      const checked = db.prepare('PRAGMA integrity_check').all() as { integrity_check?: unknown }[];
      if (checked.length !== 1 || checked[0]?.integrity_check !== 'ok') throw new Error(`its integrity check says ${JSON.stringify(checked.slice(0, 3))}`);
      db.prepare('VACUUM INTO ?').run(join(into, name));
    } catch (error) {
      throw new Error(`${name}: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    } finally {
      db?.close();
    }
  }
}

/** `command --version`'s output, trimmed; undefined when it can't be run. */
const versionOf = (command: string, env: Record<string, string>, signal?: AbortSignal) =>
  new Promise<string | undefined>((resolve) => {
    execFile(command, ['--version'], { env, timeout: MAKE_MS, ...(signal ? { signal } : {}) }, (error, stdout) => resolve(error ? undefined : String(stdout).trim()));
  });

// The empty seed home has no session config to disable plugin catalog downloads.
export const STATE_SEED_ARGS = ['-c', 'features.plugins=false', 'app-server', '--stdio'] as const;

/** app-server started in `env`'s CODEX_HOME until it answers `initialize`, then its input ended and its exit waited on
 *  (killed after EXIT_MS, or at once when `signal` aborts). Resolves with why it failed, or undefined. */
async function initializeOnce(command: string, env: Record<string, string>, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return 'stopped before it started';
  const child = spawn(command, STATE_SEED_ARGS, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], ...(signal ? { signal, killSignal: 'SIGKILL' as const } : {}) });
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', (code) => resolve(code));
  });
  child.stdin.on('error', () => {});
  child.stderr.resume();
  let out = '';
  const answered = new Promise<boolean>((resolve) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
      if (out.split('\n').some((line) => /"id":\s*1[,}]/.test(line) && line.includes('"result"'))) resolve(true);
    });
    void exited.then(() => resolve(false));
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agentrun-codex-state-seed', version: '0', title: null }, capabilities: { experimentalApi: true } } })}\n`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([answered, new Promise<boolean>((resolve) => (timer = setTimeout(resolve, MAKE_MS, false)))]);
  clearTimeout(timer);
  child.stdin.end();
  const done = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(resolve, EXIT_MS, false)))]);
  clearTimeout(timer);
  if (!done) {
    child.kill('SIGKILL');
    await exited;
  }
  if (signal?.aborted) return 'stopped';
  return ok ? undefined : `app-server gave no answer to initialize in ${MAKE_MS / 1000} s`;
}

/**
 * The seed for `binary` in `<root>/<version>`, made there afresh (one already there is removed first, never taken): the
 * binary run once in an empty CODEX_HOME of its own (stateSeedEnv) until it answers `initialize`, its five databases checked and
 * vacuumed into the seed, with the stamp, read-only, put in place by one rename. Resolves with the seed's folder and
 * how long the make took, or why there is none (the sessions then run as without one). Throws nothing. `signal` stops it: its Codex is killed, and nothing of the make is left.
 */
export async function makeStateSeed(options: StateSeedBinary & { root: string; signal?: AbortSignal }): Promise<{ dir: string; ms: number } | { why: string }> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const { root, command, version, sha256: binarySha, signal } = options;
  const dir = join(root, version);
  const owner = process.getuid?.() ?? -1;
  // What an earlier make left (its process killed mid-make), swept first.
  await sweepLeft(root);
  let work: string | undefined;
  try {
    // A seed already there is never taken as it is: removed first, then made again. A run of the owner's uid (under
    // AGENTRUN_RUN_USER=same, or a build that ran as one) could have written it, stamp included, and nothing short of a
    // fresh make tells what the binary would have made. Runs that read it meanwhile start as without one.
    const left = await removeOwn(dir, owner);
    if (left) return { why: left };
    await mkdir(root, { recursive: true, mode: 0o755 });
    // Read by every user (a run's process is a user of its own), written by this one alone.
    await chmod(root, 0o755);
    work = await mkdtemp(join(root, '.make-'));
    const dirs = { home: join(work, 'home'), codexHome: join(work, 'codex-home'), tmp: join(work, 'tmp') };
    const out = join(work, 'seed');
    for (const d of [...Object.values(dirs), out]) await mkdir(d, { mode: 0o700 });
    const env = stateSeedEnv(dirs);
    const said = await versionOf(command, env, signal);
    if (signal?.aborted) return { why: 'stopped' };
    if (said !== `codex-cli ${version}`) return { why: `the binary says ${JSON.stringify(said?.slice(0, 60) ?? 'nothing')} to --version, not codex-cli ${version}` };
    const failed = await initializeOnce(command, env, dirs.home, signal);
    if (failed) return { why: failed };
    const made = (await readdir(dirs.codexHome)).filter((f) => f.endsWith('.sqlite')).sort();
    if (made.join() !== [...STATE_SEED_FILES].sort().join()) return { why: `Codex ${version} made the databases ${made.join(', ') || 'none'}, not the seed's ${STATE_SEED_FILES.join(', ')}` };
    compactInto(dirs.codexHome, out, STATE_SEED_FILES);
    // Schema only, checked here, at every make: a row the binary does not write itself would reach every run after it.
    const rows = seedRowsWhy(out);
    if (rows) return { why: rows };
    const files: Record<string, string> = {};
    for (const name of STATE_SEED_FILES) {
      files[name] = sha256(readFileSync(join(out, name)));
      await chmod(join(out, name), 0o444);
    }
    const stamp: Stamp = { codex: version, sha256: binarySha, files };
    await writeFile(join(out, STATE_SEED_STAMP), JSON.stringify(stamp), { mode: 0o444 });
    // Whatever the process's umask: read by every user.
    await chmod(join(out, STATE_SEED_STAMP), 0o444);
    // Put in place by one rename. One there already (an earlier build's cut short, another make's, or one written while
    // this one ran) is never taken, however it reads: it is removed, if this user's, and this make's own, checked above,
    // put in its place. Once: a second one there means makes on this data race, and this one gives way with no seed.
    for (let tries = 0; ; tries += 1) {
      try {
        // Read by every user, written by this one alone: its files are read-only, and its owner can still remove it (the
        // data folder it is in goes with an rm -rf).
        await rename(out, dir);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'ENOTDIR') throw error;
        if (tries > 0) return { why: `another seed was put in ${dir} again while this make put its own there` };
        const left = await removeOwn(dir, owner);
        if (left) return { why: left };
      }
    }
    await chmod(dir, 0o755);
    const read = readStateSeed(root, { version, sha256: binarySha, owner });
    return 'files' in read ? { dir, ms: ms() } : { why: read.why };
  } catch (error) {
    return { why: String((error as Error)?.message ?? error).slice(0, 300) };
  } finally {
    if (work) {
      await writableTree(work).catch(() => undefined);
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** `path` removed whole, if it is there and `owner`'s; why not, if it is another user's. */
async function removeOwn(path: string, owner: number): Promise<string | undefined> {
  const there = await lstat(path).catch(() => undefined);
  if (!there) return undefined;
  if (there.uid !== owner) return `${path} is there, owned by uid ${there.uid}, not this process's ${owner}`;
  await writableTree(path);
  await rm(path, { recursive: true, force: true });
  return undefined;
}

/** The work folders of makes a host was killed in (`.make-*` in `root`, this user's, untouched for LEFT_MS): removed. A make
 *  under way in another runner on the same data touches its folder well within that. */
async function sweepLeft(root: string): Promise<void> {
  const owner = process.getuid?.() ?? -1;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith('.make-')) continue;
    const at = join(root, name);
    const st = await lstat(at).catch(() => undefined);
    if (!st?.isDirectory() || st.uid !== owner || Date.now() - st.mtimeMs < LEFT_MS) continue;
    await writableTree(at).catch(() => undefined);
    await rm(at, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `dir` and everything in it made writable by its owner, links left alone, so it can be removed. */
async function writableTree(dir: string): Promise<void> {
  const st = await lstat(dir).catch(() => undefined);
  if (!st || st.isSymbolicLink()) return;
  await chmod(dir, st.isDirectory() ? 0o700 : 0o600);
  if (st.isDirectory()) for (const name of await readdir(dir)) await writableTree(join(dir, name));
}

/** Why `path` (lstat'd or fstat'd as `st`) is not the host's alone: owned by another uid, or writable by group or other. */
function notOwned(path: string, st: { uid: number; mode: number }, owner: number): string | undefined {
  if (st.uid !== owner) return `${path} is owned by uid ${st.uid}, not ${owner}`;
  if (st.mode & 0o022) return `${path} is writable by group or other (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

/**
 * The seed in `<root>/<expect.version>` as the files a session's CODEX_HOME starts with, or why it can't be used: none
 * there; the root or the folder not a folder of `expect.owner`'s that only it may write, or a link; a file in it that is
 * not one of the five or the stamp, or one of them missing; a file that is a link, another uid's, or writable by group or
 * other; bytes that are not the ones the stamp names; a stamp for another version or another binary. Throws nothing.
 */
export function readStateSeed(root: string, expect: { version: string; sha256: string; owner: number }): { files: CacheFile[] } | { why: string } {
  const dir = join(root, expect.version);
  try {
    for (const path of [root, dir]) {
      let st;
      try {
        st = lstatSync(path);
      } catch {
        return { why: `no seed at ${dir}` };
      }
      if (st.isSymbolicLink()) return { why: `${path} is a link` };
      if (!st.isDirectory()) return { why: `${path} is not a folder` };
      const why = notOwned(path, st, expect.owner);
      if (why) return { why };
    }
    const names = readdirSync(dir).sort();
    const wanted = [...STATE_SEED_FILES, STATE_SEED_STAMP].sort();
    const extra = names.filter((n) => !wanted.includes(n as never));
    const missing = wanted.filter((n) => !names.includes(n));
    if (extra.length || missing.length) return { why: `${dir} ${extra.length ? `holds ${extra.slice(0, 5).join(', ')}, which the seed does not` : `lacks ${missing.join(', ')}`}` };
    const bytes = new Map<string, Uint8Array>();
    for (const name of wanted) {
      const path = join(dir, name);
      // A regular file with one name, before it is opened: a FIFO would hold the open (and the session's start), and a
      // second name out of the folder is a way to its bytes that no check of the folder sees.
      const before = lstatSync(path);
      if (before.isSymbolicLink()) return { why: `${path} is a link` };
      if (!before.isFile()) return { why: `${path} is not a regular file` };
      if (before.nlink !== 1) return { why: `${path} has ${before.nlink} names` };
      let fd: number;
      try {
        // Never through a link, and never waiting: what was put in its place since is refused here or just below.
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        return { why: (error as NodeJS.ErrnoException).code === 'ELOOP' ? `${path} is a link` : `${path} can't be read (${(error as NodeJS.ErrnoException).code})` };
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return { why: `${path} is not a regular file` };
        if (st.nlink !== 1) return { why: `${path} has ${st.nlink} names` };
        if (st.ino !== before.ino || st.dev !== before.dev) return { why: `${path} was replaced while it was read` };
        const why = notOwned(path, st, expect.owner);
        if (why) return { why };
        bytes.set(name, readFileSync(fd));
      } finally {
        closeSync(fd);
      }
    }
    let stamp: Partial<Stamp>;
    try {
      stamp = JSON.parse(Buffer.from(bytes.get(STATE_SEED_STAMP)!).toString('utf8')) as Partial<Stamp>;
    } catch {
      return { why: `${STATE_SEED_STAMP} in ${dir} is not JSON` };
    }
    if (stamp.codex !== expect.version) return { why: `the seed was made by Codex ${JSON.stringify(stamp.codex)}, and this binary is ${expect.version}` };
    if (stamp.sha256 !== expect.sha256) return { why: `the seed was made by another binary (sha256 ${String(stamp.sha256).slice(0, 12)}), not this one (${expect.sha256.slice(0, 12)})` };
    for (const name of STATE_SEED_FILES) if (stamp.files?.[name] !== sha256(bytes.get(name)!)) return { why: `${name} in ${dir} is not the file its stamp names` };
    return { files: STATE_SEED_FILES.map((name) => ({ path: name, bytes: bytes.get(name)! })) };
  } catch (error) {
    return { why: `the seed at ${dir} can't be read: ${String((error as Error)?.message ?? error).slice(0, 200)}` };
  }
}


/** A seed held in memory by the host that made it (holdStateSeed): the five files' bytes, and the binary they are for.
 *  What a session of the host's own uid is given in place of a folder it could write (the adapter's `stateSeed: { files }`). */
export interface HeldStateSeed {
  /** The binary's version and sha256, as the make checked them. */
  codex: string;
  sha256: string;
  files: CacheFile[];
}

/**
 * The seed for `binary`, made as makeStateSeed makes one but in a folder of this make's own (a new mkdtemp under `tmp`,
 * 0700), read from it once (readStateSeed: no link, one name, the host's, as its stamp says), checked again in memory
 * (seedBytesWhy, on the very bytes it returns), and the folder removed: nothing of it stays on disk. For a host whose
 * sessions run as its own uid, which could write any seed on disk for the sessions after them; each session is handed a
 * copy of these bytes instead. Resolves with the seed and how long the make took, or why there is none. Throws nothing.
 * `signal` stops it, as it stops makeStateSeed.
 */
export async function holdStateSeed(options: StateSeedBinary & { tmp: string; signal?: AbortSignal }): Promise<{ seed: HeldStateSeed; ms: number } | { why: string }> {
  const started = performance.now();
  const { tmp, signal, ...binary } = options;
  let own: string | undefined;
  // One stopped before it starts makes no folder at all.
  if (signal?.aborted) return { why: 'stopped before it started' };
  try {
    own = await mkdtemp(join(tmp, 'agentrun-codex-seed-'));
    const root = join(own, 'seed');
    const made = await makeStateSeed({ ...binary, root, ...(signal ? { signal } : {}) });
    if ('why' in made) return made;
    if (signal?.aborted) return { why: 'stopped' };
    const read = readStateSeed(root, { version: binary.version, sha256: binary.sha256, owner: process.getuid?.() ?? -1 });
    if ('why' in read) return read;
    const why = seedBytesWhy(read.files);
    if (why) return { why };
    return { seed: { codex: binary.version, sha256: binary.sha256, files: read.files }, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { why: String((error as Error)?.message ?? error).slice(0, 300) };
  } finally {
    if (own) {
      await writableTree(own).catch(() => undefined);
      await rm(own, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
