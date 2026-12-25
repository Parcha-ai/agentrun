// The mirror of the agent's session store (src/state.ts): only files inside the session's HOME enter the records, and a
// file the agent removes while the mirror walks is gone, never an error that costs a turn its outcome.
import assert from 'node:assert/strict';
import fs, { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { foldSqlite, MAX_SQLITE_WAL, MAX_STATE_FILE, readSqlitePair, SQLITE_PAIR_TRIES, StateMirror, STATE_BASE, STATE_BUDGET, stateBudgetPassed, stateCeilingPassed, stateClaimPassed, stateDropped, stateFiles, restoreState } from '../dist/state.js';
import { contextNote, NOTE_BYTES, NOTE_CUT } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, resolvedRecords, scratch, sessionBytes, stateOf, streamRecords, tool, transcript } from './helpers.mjs';

/** The bytes records hold in the journal, as their JSON. */
const bytesOf = (records) => records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
/** The run channel's frame (serve run-channel.ts MAX_FRAME): a resume reads the session's records through it. */
const CHANNEL_FRAME = 32 * 1024 * 1024;

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const journal = () => {
  const records = [];
  return { records, append: (_stream, data) => records.push(data) };
};

/** Replace `name` on node:fs (its named exports too) for the length of `t`. */
function patchFs(t, name, wrap) {
  const original = fs[name];
  fs[name] = wrap(original);
  syncBuiltinESMExports();
  const restore = () => {
    fs[name] = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

test('a state path under a symlinked directory leaves the files outside HOME out', () => {
  const root = scratch();
  const home = join(root, 'home');
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'sessions'), { recursive: true });
  writeFileSync(join(outside, 'sessions', 'host.json'), 'HOST FILE');
  mkdirSync(join(home, '.agent'), { recursive: true });
  writeFileSync(join(home, '.agent', 'own.json'), 'own');
  // The agent made .agent/store a link out of its HOME; the recipe mirrors .agent/store/sessions.
  symlinkSync(outside, join(home, '.agent', 'store'));
  const j = journal();
  new StateMirror(home, ['.agent/store/sessions', '.agent/own.json'], new Set(), []).take(j);
  assert.deepEqual([...stateFiles(j.records).keys()], ['.agent/own.json']);
});

test('a file removed between the walk seeing it and reading it is gone, and the rest is mirrored', (t) => {
  const home = join(scratch(), 'home');
  mkdirSync(join(home, '.agent'), { recursive: true });
  writeFileSync(join(home, '.agent', 'a.json'), 'a');
  writeFileSync(join(home, '.agent', 'b.json'), 'b');
  const j = journal();
  const mirror = new StateMirror(home, ['.agent'], new Set(), []);
  mirror.take(j);
  assert.deepEqual([...stateFiles(j.records).keys()], ['.agent/a.json', '.agent/b.json']);
  writeFileSync(join(home, '.agent', 'a.json'), 'a2');
  writeFileSync(join(home, '.agent', 'b.json'), 'b2');
  patchFs(t, 'readFileSync', (read) => (path, ...rest) => {
    if (String(path).endsWith('a.json')) {
      fs.rmSync(path);
      const error = new Error(`ENOENT: no such file or directory, open '${path}'`);
      error.code = 'ENOENT';
      throw error;
    }
    return read(path, ...rest);
  });
  const next = journal();
  mirror.take(next);
  // The take's file records (its pieces aside): b changed, a gone.
  assert.deepEqual(next.records.filter((r) => typeof r.path === 'string').map((r) => [r.path, r.deleted ?? false]), [['.agent/b.json', false], ['.agent/a.json', true]]);
  assert.deepEqual([...stateFiles([...j.records, ...next.records])].map(([path, bytes]) => [path, String(bytes)]), [['.agent/b.json', 'b2']]);
});

test('a store that grows by appending costs each take its new bytes, never a whole copy; -shm is never mirrored; the records give the store back whole', () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const j = journal();
  const mirror = new StateMirror(home, ['.agent'], new Set(), []);
  // 30 takes, each after 100 KiB more of WAL (never a whole piece): a full copy at each would hold 45 MiB.
  let copies = 0;
  for (let take = 1; take <= 30; take++) {
    fs.appendFileSync(join(dir, 'store.db-wal'), randomBytes(100 * 1024));
    writeFileSync(join(dir, 'store.db-shm'), randomBytes(32 * 1024));
    mirror.take(j);
    copies += take * 100 * 1024;
  }
  assert.ok(copies > CHANNEL_FRAME, 'the old full copies would pass the channel');
  const size = 30 * 100 * 1024;
  const held = bytesOf(j.records);
  // About one copy (base64) plus each take's last piece again.
  assert.ok(held < (size + 30 * 64 * 1024) * 1.4, `the records hold ${held} bytes for a ${size}-byte store`);
  assert.ok(held < STATE_BUDGET, 'inside the budget');
  const files = stateFiles(j.records);
  assert.deepEqual([...files.keys()], ['.agent/store.db-wal'], 'the -shm is never mirrored');
  assert.ok(files.get('.agent/store.db-wal').equals(fs.readFileSync(join(dir, 'store.db-wal'))), 'the WAL comes back byte for byte');
});

test('a store and its WAL are read as one pair: the WAL first, the store, then the WAL\'s header again; a restart between the reads is read again, and a pair that keeps moving is none', () => {
  const header = (salt) => Buffer.concat([Buffer.alloc(24, salt), Buffer.alloc(8, 0), Buffer.from('frames')]);
  const reads = [];
  // The first pair: the WAL restarts (a new salt) after the store was read. The second: it holds.
  const script = [header(1), Buffer.from('db-old'), header(2), header(2), Buffer.from('db-new'), header(2)];
  const pair = readSqlitePair('/x/store.db', '/x/store.db-wal', SQLITE_PAIR_TRIES, (path) => (reads.push(path), script.shift()));
  assert.deepEqual(reads, ['/x/store.db-wal', '/x/store.db', '/x/store.db-wal', '/x/store.db-wal', '/x/store.db', '/x/store.db-wal'], 'the WAL before the store, each time');
  assert.equal(pair.db.toString(), 'db-new');
  assert.ok(pair.wal.equals(header(2)));
  let salt = 0;
  const moving = readSqlitePair('/x/store.db', '/x/store.db-wal', 3, (path) => (path.endsWith('-wal') ? header(++salt) : Buffer.from('db')));
  assert.equal(moving, undefined, 'a WAL that restarts between every read gives no pair');
});

test('a SQLite store that keeps moving while the mirror reads it is left as last recorded: never marked deleted, never a store and WAL of different moments; the next take records it', (t) => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'store.db'));
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE turns (n INTEGER)');
  db.prepare('INSERT INTO turns VALUES (1)').run();
  const j = journal();
  const logged = [];
  const mirror = new StateMirror(home, ['.agent'], new Set(), [], (message) => logged.push(message));
  mirror.take(j);
  const first = j.records.length;
  db.prepare('INSERT INTO turns VALUES (2)').run();
  // Every read of the WAL sees a header of its own: a restart between each read of the pair.
  let salt = 0;
  const restore = patchFs(t, 'readFileSync', (original) => (path, ...rest) => {
    const bytes = original(path, ...rest);
    if (!String(path).endsWith('store.db-wal') || !Buffer.isBuffer(bytes)) return bytes;
    const moved = Buffer.from(bytes);
    moved.writeUInt32BE(++salt, 16);
    return moved;
  });
  mirror.take(j);
  restore();
  const held = j.records.slice(first);
  assert.ok(!held.some((r) => typeof r.path === 'string' && (r.path === '.agent/store.db' || r.path === '.agent/store.db-wal')), JSON.stringify(held.map((r) => r.path)));
  assert.ok(logged.some((m) => /kept changing/.test(m)), logged.join('\n'));
  mirror.take(j);
  const next = join(scratch(), 'home');
  restoreState(next, j.records);
  const again = new DatabaseSync(join(next, '.agent', 'store.db'));
  try {
    assert.equal(again.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(again.prepare('SELECT count(*) AS n FROM turns').get().n, 2, 'the next take records it');
  } finally {
    again.close();
  }
});

test("a SQLite store in WAL mode comes back usable after SQLite rewrote its WAL from the start (a checkpoint), and after a kill between takes", () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'store.db'));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE turns (n INTEGER, body BLOB)");
  const insert = db.prepare('INSERT INTO turns VALUES (?, ?)');
  const j = journal();
  const mirror = new StateMirror(home, ['.agent'], new Set(), []);
  for (let n = 1; n <= 20; n++) insert.run(n, randomBytes(8 * 1024));
  mirror.take(j);
  // A checkpoint that restarts the WAL: the next write rewrites it from its first frame, with a new salt.
  db.exec('PRAGMA wal_checkpoint(RESTART)');
  for (let n = 21; n <= 30; n++) insert.run(n, randomBytes(8 * 1024));
  mirror.take(j);
  // A kill here: what the records hold is the last take, whole.
  const killed = [...j.records];
  for (let n = 31; n <= 35; n++) insert.run(n, randomBytes(8 * 1024));
  assert.ok(!j.records.some((r) => typeof r.path === 'string' && r.path.endsWith('-shm')), 'no -shm record');
  /** The store the records give back, opened as the next agent process opens it: the turns it holds. */
  const restored = (records) => {
    const next = join(scratch(), 'home');
    restoreState(next, records);
    const again = new DatabaseSync(join(next, '.agent', 'store.db'));
    try {
      assert.equal(again.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      return again.prepare('SELECT count(*) AS n, max(n) AS last FROM turns').get();
    } finally {
      again.close();
    }
  };
  assert.deepEqual({ ...restored(killed) }, { n: 30, last: 30 }, 'after the checkpoint, every turn up to the kill');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  insert.run(36, randomBytes(8 * 1024));
  mirror.take(j);
  db.close();
  assert.deepEqual({ ...restored(j.records) }, { n: 36, last: 36 }, 'after a truncating checkpoint too');
});

test("a SQLite store that rewrites the same rows at each step (agy's conversation while a reply streams) costs the journal the store's changed pieces, never its WAL's page versions: a long run stays inside the budget and comes back whole", (t) => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'store.db'));
  t.after(() => db.close());
  // The live store's shape: a WAL that no checkpoint trims while the agent holds it open, each streamed step one
  // transaction that writes the reply so far again.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE steps (turn INTEGER PRIMARY KEY, body BLOB)');
  const put = db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?)');
  const j = journal();
  const said = [];
  const logged = [];
  const mirror = new StateMirror(home, ['.agent'], new Set(), [], (message) => logged.push(message), (words) => said.push(words));
  let reply;
  /** One turn between two takes: 300 steps, its reply growing to 24 KiB. */
  const turn = (n) => {
    for (let step = 1; step <= 300; step++) put.run(n, (reply = randomBytes(step * 80)));
    mirror.take(j);
  };
  for (let n = 1; n <= 8; n++) turn(n);
  const wal = fs.statSync(join(dir, 'store.db-wal')).size;
  assert.ok(wal > MAX_STATE_FILE && wal <= MAX_SQLITE_WAL, `the agent's WAL alone (${wal} bytes) is past the budget, and past the most one recorded file may be`);
  assert.deepEqual(said, [], 'the run is never told its state passed the budget');
  assert.equal(j.records.some((r) => r.dropped), false, 'never dropped');
  assert.ok(bytesOf(j.records) < STATE_BUDGET / 4, `the records hold ${bytesOf(j.records)} bytes for eight turns`);
  assert.ok(![...stateFiles(j.records).keys()].some((path) => path.endsWith('-wal')), 'the store alone: its WAL folded in');
  /** The store the records give back, opened as the next agent process opens it: its turns, and the last one's reply. */
  const restored = () => {
    const next = join(scratch(), 'home');
    restoreState(next, j.records);
    const again = new DatabaseSync(join(next, '.agent', 'store.db'));
    try {
      assert.equal(again.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const { n } = again.prepare('SELECT count(*) AS n FROM steps').get();
      const last = Buffer.from(again.prepare('SELECT body FROM steps WHERE turn = ?').get(n).body);
      again.prepare('INSERT INTO steps VALUES (100, x\'00\')').run();
      return { n, last };
    } finally {
      again.close();
    }
  };
  const back = restored();
  assert.equal(back.n, 8, 'every turn');
  assert.ok(back.last.equals(reply), 'the last step of the last turn');

  // A WAL past the most the mirror reads is never read: the store is left as last recorded, whole.
  while (fs.statSync(join(dir, 'store.db-wal')).size <= MAX_SQLITE_WAL) put.run(9, randomBytes(24 * 1024));
  mirror.take(j);
  assert.equal(restored().n, 8, 'as last recorded');
  assert.ok(logged.some((message) => /too large to read/.test(message)), logged.join('\n'));
});

test("a store folded with its WAL is the store SQLite's own reader sees: every committed page, never a torn or stale frame after the last valid commit", () => {
  const dir = scratch();
  const db = new DatabaseSync(join(dir, 'live.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (k INTEGER PRIMARY KEY, v BLOB)');
  const put = db.prepare('INSERT OR REPLACE INTO t VALUES (?, ?)');
  for (let n = 1; n <= 40; n++) put.run(n % 13, randomBytes(500 + n * 97));
  db.prepare('DELETE FROM t WHERE k > 9').run();
  db.exec('CREATE TABLE u (x)');
  /** What SQLite reads from `store` with `wal` beside it, opened read-only on a copy: every row of t and u. */
  const seen = (store, wal) => {
    const at = join(scratch(), 's.db');
    fs.writeFileSync(at, store);
    if (wal) fs.writeFileSync(`${at}-wal`, wal);
    const read = new DatabaseSync(at, { readOnly: true });
    try {
      assert.equal(read.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const tables = read.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
      return JSON.stringify({ tables, t: tables.includes('t') ? read.prepare('SELECT k, hex(v) AS v FROM t ORDER BY k').all() : [] });
    } finally {
      read.close();
    }
  };
  const store = fs.readFileSync(join(dir, 'live.db'));
  const wal = fs.readFileSync(join(dir, 'live.db-wal'));
  db.close();
  assert.ok(wal.length > store.length, 'the WAL holds what the store does not');
  assert.equal(seen(foldSqlite(store, wal)), seen(store, wal), 'every commit');
  const frame = 24 + 4096;
  const frames = (wal.length - 32) / frame;
  // A torn last frame, the frames after a checksum that breaks, and a stale frame of an older WAL (its salts) after it.
  const torn = wal.subarray(0, wal.length - 100);
  assert.equal(seen(foldSqlite(store, torn)), seen(store, torn), 'a torn tail');
  assert.notEqual(seen(store, torn), seen(store, wal), 'which loses the last commit');
  const broken = Buffer.from(wal);
  broken[32 + Math.floor(frames / 2) * frame + 24 + 7] ^= 0xff;
  assert.equal(seen(foldSqlite(store, broken)), seen(store, broken), 'the frames after a broken checksum');
  assert.notEqual(seen(store, broken), seen(store, torn), 'which loses more');
  const stale = Buffer.concat([wal, Buffer.from(wal.subarray(32, 32 + frame)).fill(0xab, 8, 16)]);
  assert.equal(seen(foldSqlite(store, stale)), seen(store, stale), 'a frame of an older WAL after the last');
  assert.equal(foldSqlite(store, Buffer.alloc(0)), store, 'no WAL: the store');
  assert.equal(foldSqlite(store, Buffer.alloc(64, 1)), store, 'a WAL with no valid header: the store');
  // Files of another format named as a store and its WAL are no SQLite pair: both are kept as they are.
  assert.equal(foldSqlite(Buffer.from('a log of my own\n'), Buffer.from('its next lines\n')), undefined, 'not a SQLite store');
  assert.equal(foldSqlite(Buffer.alloc(0), Buffer.from('its next lines\n')), undefined, 'an empty file beside a file that is no WAL');
  assert.ok(foldSqlite(Buffer.alloc(0), wal).length > 0, 'an empty store beside its WAL folds');
  // A commit that says the store is past the most one file may be (its checksums made to follow): no store is made.
  assert.equal(wal.readUInt32BE(0), 0x377f0682, "this machine's SQLite writes little-endian checksums");
  const huge = Buffer.from(wal.subarray(0, 32 + frame));
  huge.writeUInt32BE(MAX_STATE_FILE / 4096 + 1, 32 + 4);
  const sum = (bytes, s0, s1) => { for (let at = 0; at < bytes.length; at += 8) { s0 = (s0 + bytes.readUInt32LE(at) + s1) >>> 0; s1 = (s1 + bytes.readUInt32LE(at + 4) + s0) >>> 0; } return [s0, s1]; };
  let [s0, s1] = sum(huge.subarray(0, 24), 0, 0);
  [s0, s1] = sum(huge.subarray(32, 40), s0, s1);
  [s0, s1] = sum(huge.subarray(32 + 24, 32 + frame), s0, s1);
  huge.writeUInt32BE(s0, 32 + 16);
  huge.writeUInt32BE(s1, 32 + 20);
  assert.equal(foldSqlite(store, huge), undefined, 'a store too large to make');
});

test("files of another format named as a store and its WAL (X and X-wal) are each mirrored as they are, never folded away", () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notes'), 'a log of my own\n');
  writeFileSync(join(dir, 'notes-wal'), 'its next lines\n');
  const j = journal();
  new StateMirror(home, ['.agent'], new Set(), []).take(j);
  const files = stateFiles(j.records);
  assert.deepEqual([...files.keys()].sort(), ['.agent/notes', '.agent/notes-wal']);
  assert.equal(files.get('.agent/notes-wal').toString(), 'its next lines\n');
});

test('a mirror that would pass its budget writes one record saying so, says it to the run once, and takes nothing more; its records restore nothing', () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const j = journal();
  const said = [];
  const budget = 512 * 1024;
  const mirror = new StateMirror(home, ['.agent'], new Set(), [], () => {}, (words) => said.push(words), budget);
  writeFileSync(join(dir, 'store.db-wal'), randomBytes(200 * 1024));
  mirror.take(j);
  assert.equal(stateFiles(j.records).size, 1, 'inside the budget, mirrored');
  fs.appendFileSync(join(dir, 'store.db-wal'), randomBytes(300 * 1024));
  mirror.take(j);
  assert.deepEqual(said, [stateBudgetPassed(budget)]);
  assert.match(said[0], /passed 0\.5 MiB, so a resume starts it fresh with the conversation so far/);
  const dropped = j.records.filter((r) => r.dropped);
  assert.equal(dropped.length, 1);
  assert.ok(dropped[0].bytes > budget && dropped[0].limit === budget, JSON.stringify(dropped[0]));
  assert.ok(bytesOf(j.records) < budget + 1024, 'the records never pass the budget');
  const before = j.records.length;
  fs.appendFileSync(join(dir, 'store.db-wal'), randomBytes(10));
  mirror.take(j);
  new StateMirror(home, ['.agent'], new Set(), j.records, () => {}, (words) => said.push(words), budget).take(j);
  assert.equal(j.records.length, before, 'nothing more, in this process or the next');
  assert.equal(said.length, 1, 'said once');
  assert.equal(stateFiles(j.records).size, 0, 'a resume restores nothing: the agent starts fresh');
});

/** A claim of a host whose agent comes back claim after claim (a pane): its base, then its mirror. */
const claim = (home, j, said, budget, runBudget) => {
  j.append('state', STATE_BASE);
  return new StateMirror(home, ['.agent'], new Set(), [...j.records], () => {}, (words) => said.push(words), budget, runBudget);
};

test("claims with a base each: the budget counts from the newest base, so a run whose records pass it over two claims goes on; a claim that passes it stops until the next claim, which takes again; the last good set always comes back, never nothing", () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const j = journal();
  const said = [];
  const budget = 512 * 1024;
  const file = join(dir, 'conversation.db');
  const now = () => fs.readFileSync(file);
  // Claim 1: 300 KiB, about 400 KiB of records.
  writeFileSync(file, randomBytes(300 * 1024));
  claim(home, j, said, budget, 64 * 1024 * 1024).take(j);
  // Claim 2: 300 KiB more. The run's records pass the budget; this claim's alone don't.
  let mirror = claim(home, j, said, budget, 64 * 1024 * 1024);
  fs.appendFileSync(file, randomBytes(300 * 1024));
  mirror.take(j);
  assert.ok(bytesOf(j.records) > budget, `the run's records passed one budget: ${bytesOf(j.records)}`);
  assert.deepEqual([said, j.records.some((r) => r.dropped)], [[], false], 'no drop: the budget counts from the base');
  assert.deepEqual(stateFiles(j.records).get('.agent/conversation.db'), now(), 'the conversation comes back whole');
  const good = now();
  // Still claim 2: 300 KiB more passes this claim's budget. The mirror stops and says so once, in a pane's words.
  fs.appendFileSync(file, randomBytes(300 * 1024));
  mirror.take(j);
  assert.deepEqual(said, [stateClaimPassed(budget)]);
  assert.match(said[0], /passed 0\.5 MiB since this runner took the run up, so it is kept no more until the run parks/);
  assert.equal(stateFiles(j.records).size, 0, 'a reader that does not ask for the last good set gets nothing, as before');
  assert.deepEqual(stateFiles(j.records, { lastGood: true }).get('.agent/conversation.db'), good, 'the last good set: the conversation as of the take before the drop');
  // Claim 3, on the files as of the last good take: its mirror takes again, from its own base.
  writeFileSync(file, good);
  mirror = claim(home, j, said, budget, 64 * 1024 * 1024);
  assert.equal(stateDropped(j.records), false, "a claim's drop is lifted by the next base");
  fs.appendFileSync(file, randomBytes(10));
  assert.ok(mirror.take(j) > 0, 'taken again');
  assert.deepEqual(stateFiles(j.records).get('.agent/conversation.db'), now());
  assert.equal(said.length, 1);
});

test("the run's ceiling: past it the mirror stops for the run's life, says so once in words, and every later claim gets the last good set; a base never lifts it", () => {
  const home = join(scratch(), 'home');
  const dir = join(home, '.agent');
  mkdirSync(dir, { recursive: true });
  const j = journal();
  const said = [];
  const budget = 512 * 1024;
  const ceiling = 1024 * 1024;
  const file = join(dir, 'conversation.db');
  let good;
  // Three claims of 300 KiB each, about 400 KiB of records each: the third passes the ceiling.
  for (let at = 0; at < 3; at += 1) {
    const mirror = claim(home, j, said, budget, ceiling);
    if (at === 0) writeFileSync(file, randomBytes(300 * 1024));
    else fs.appendFileSync(file, randomBytes(300 * 1024));
    if (at < 2) good = fs.readFileSync(file);
    mirror.take(j);
  }
  assert.deepEqual(said, [stateCeilingPassed(ceiling)]);
  assert.match(said[0], /passed this run's 1 MiB of records, so it is kept no more: what the conversation does from here won't come back after the run parks or moves to another runner/);
  const dropped = j.records.filter((r) => r.dropped);
  assert.equal(dropped.length, 1);
  assert.ok(dropped[0].run === true && dropped[0].limit === ceiling && dropped[0].bytes > ceiling, JSON.stringify(dropped[0]));
  assert.ok(bytesOf(j.records) < ceiling + 1024, 'the records never pass the ceiling');
  // A fourth claim: still stopped, said no more, and the last good set comes back.
  const before = j.records.length;
  const fourth = claim(home, j, said, budget, ceiling);
  fs.appendFileSync(file, randomBytes(10));
  assert.equal(fourth.take(j), 0);
  assert.equal(j.records.length, before + 1, 'its base alone');
  assert.equal(stateDropped(j.records), true);
  assert.equal(said.length, 1, 'said once');
  assert.deepEqual(stateFiles(j.records, { lastGood: true }).get('.agent/conversation.db'), good);
});

test("a fake agent whose store grows each turn past the old bound: every turn completes, the journal holds about one copy, and a resume gets the store back", async (t) => {
  // 192 KiB more at each save of the agent's session (a partial last piece is the unit test's above). Before pieces, this
  // session's records held a full copy at each mirror point: at 200 KiB a save they held 46.7 MB after 12 turns, past the
  // channel's 32 MiB frame.
  const recipe = fakeRecipe(scratch(), { script: Array.from({ length: 12 }, (_, i) => ({ say: `turn ${i + 1}` })), grow: { bytes: 192 * 1024 } });
  const { session, store, events } = await openSession(t, recipe);
  const sizes = [];
  for (let turn = 1; turn <= 12; turn++) {
    await session.send(`turn ${turn}`);
    const end = await session.turnEnd();
    assert.equal(end.status, 'completed', `turn ${turn}: ${end.error}`);
    const home = fakeEvents(recipe).find((e) => e.type === 'start').home;
    sizes.push(fs.statSync(join(home, '.fake-acp', 'sessions', 'store.db-wal')).size);
  }
  const records = await resolvedRecords(store, 'acp.state');
  // The whole session's records (blobs and all), as a resume reads them through the channel.
  const held = await sessionBytes(store);
  const last = sizes.at(-1);
  assert.ok(held < last * 1.5 + 1024 * 1024, `the session holds ${held} bytes for a ${last}-byte store`);
  assert.ok(held < CHANNEL_FRAME / 4, `a resume reads ${held} bytes, well inside the channel's ${CHANNEL_FRAME}`);
  assert.equal(records.some((r) => r.dropped), false, 'inside the budget');
  assert.equal(events.some((e) => e.type === 'notice'), false, 'nothing to say');
  const files = stateFiles(records);
  assert.equal([...files.keys()].some((path) => path.endsWith('-shm')), false, 'the -shm is never mirrored');
  assert.equal(files.get('.fake-acp/sessions/store.db-wal')?.length, last, "a resume gets the store's last take back");
});

test("a fake agent whose store passes the budget: the run is told in words, every turn completes, and the next process starts fresh with the conversation so far", async (t) => {
  const recipe = fakeRecipe(scratch(), { script: Array.from({ length: 6 }, (_, i) => ({ say: `turn ${i + 1}` })), grow: { bytes: 2 * 1024 * 1024 } });
  const sessionsDir = join(scratch(), 'sessions');
  const first = await openSession(t, recipe, { sessionsDir });
  for (let turn = 1; turn <= 4; turn++) {
    await first.session.send(`turn ${turn}`);
    const end = await first.session.turnEnd();
    assert.equal(end.status, 'completed', `turn ${turn}: ${end.error}`);
  }
  const notices = first.events.filter((e) => e.type === 'notice');
  assert.deepEqual(notices.map((e) => e.text), [stateBudgetPassed()], 'said once, in words');
  assert.match(notices[0].text, /passed 8 MiB, so a resume starts it fresh with the conversation so far/);
  const records = await resolvedRecords(first.store, 'acp.state');
  assert.ok(bytesOf(records) <= STATE_BUDGET, `the mirror stays inside its budget: ${bytesOf(records)} bytes`);
  assert.ok((await sessionBytes(first.store)) < STATE_BUDGET * 1.5, 'and the whole session with it');
  assert.equal(records.filter((r) => r.dropped).length, 1);
  await first.session.close();
  // The next process: no store comes back, so it cannot load its session, and starts a new one.
  const second = await openSession(t, recipe, { sessionsDir, store: first.store });
  await second.session.send('turn 5');
  const end = await second.session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  const starts = fakeEvents(recipe).filter((e) => e.type === 'new' || e.type === 'load').map((e) => e.type);
  assert.equal(starts.at(-1), 'new', `the next process started fresh: ${starts.join(', ')}`);
  assert.equal((await streamRecords(first.store, 'acp.state')).length, records.length, 'and mirrors nothing more');
  assert.ok(!(await transcript(first.store)).some((e) => e.type === 'turn' && e.status !== 'completed'), 'every turn completed');
});

test('a session whose state was given up is never asked for again, by an agent that answers any load: each later start is a new one, told the conversation once', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }, { say: 'three' }], grow: { bytes: STATE_BUDGET }, loadUnknown: true });
  const sessionsDir = join(scratch(), 'sessions');
  let store;
  for (const [n, say] of ['say heron', 'say egret', 'say stork'].entries()) {
    const { session, store: now, events } = await openSession(t, recipe, { sessionsDir, ...(store ? { store } : {}) });
    await session.send(say);
    const end = await session.turnEnd();
    await session.close();
    assert.equal(end.status, 'completed', end.error);
    assert.deepEqual(events.filter((e) => e.type === 'notice').map((e) => e.text), store ? [] : [stateBudgetPassed()], say);
    store = now;
    const all = fakeEvents(recipe);
    assert.deepEqual(all.filter((e) => e.type === 'new' || e.type === 'load').map((e) => e.type), Array(n + 1).fill('new'));
    const text = JSON.stringify(all.filter((e) => e.type === 'prompt').at(-1).text);
    for (const [at, each] of ['say heron', 'say egret', 'say stork'].entries()) assert.equal(text.split(each).length - 1, at <= n ? 1 : 0, `${each} in ${text}`);
  }
});

for (const [script, letter] of [['English', 'x'], ['Japanese', '会'], ['characters of two halves', '🦩']]) test(`the note a fresh start carries is bounded whole, in bytes (${script}): the first message and the newest kept, those between left out and counted, no character cut in two`, async (t) => {
  // An odd head, so the cut at 2,000 falls inside a character of two halves.
  const script = Array.from({ length: 50 }, () => ({ say: `a${letter.repeat(3_000)}` }));
  const [dir, sessionsDir] = [scratch(), join(scratch(), 'sessions')];
  const recipe = fakeRecipe(dir, { script });
  const say = async ({ session }, turn) => {
    await session.send(`turn ${turn} ${turn % 2 ? '' : '.'}${letter.repeat(3_000)}`);
    const end = await session.turnEnd();
    assert.equal(end.status, 'completed', `turn ${turn}: ${end.error}`);
  };
  const first = await openSession(t, recipe, { sessionsDir });
  for (let turn = 1; turn <= 48; turn++) await say(first, turn);
  await first.session.close();
  // Its last step grows its store past what one take holds.
  const last = await openSession(t, fakeRecipe(dir, { script, grow: { bytes: STATE_BUDGET } }), { sessionsDir, store: first.store });
  await say(last, 49);
  await last.session.close();
  const second = await openSession(t, recipe, { sessionsDir, store: first.store });
  await second.session.send('the newest message');
  const end = await second.session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  const text = [fakeEvents(recipe).filter((e) => e.type === 'prompt').at(-1).text].flat().join('\n');
  const note = text.slice(text.indexOf('- user: turn 1 '), text.indexOf('Carry on from there.'));
  const bytes = Buffer.byteLength(note);
  assert.ok(bytes <= NOTE_BYTES + 200 + NOTE_CUT.length && bytes > NOTE_BYTES - 9_000, `the note is ${bytes} bytes`);
  assert.equal(note.isWellFormed() && !note.includes('\uFFFD'), true, 'no half of a character');
  const left = Number(/the (\d+) messages and calls after it are left out here/.exec(note)?.[1]);
  assert.equal(left + note.split('- user: ').length - 1 + note.split('\n- assistant: ').length - 1, 98, 'each entry kept or counted');
  assert.ok(note.includes('turn 49 ') && !note.includes('turn 2 '));
  assert.ok(note.includes(NOTE_CUT), 'the agent is told that only the note is cut');
  assert.equal(text.split('the newest message').length - 1, 1);
});

test('a short conversation is told whole, and a session whose state is kept is loaded', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'effect' }, { say: 'one' }, { say: 'two' }] });
  const sessionsDir = join(scratch(), 'sessions');
  const tools = [tool('effect', () => 'done')];
  const first = await openSession(t, recipe, { sessionsDir, tools });
  await first.session.send('say heron');
  assert.equal((await first.session.turnEnd()).status, 'completed');
  await first.session.close();
  const { store } = first;
  const second = await openSession(t, recipe, { sessionsDir, store, tools });
  await second.session.send('say egret');
  assert.equal((await second.session.turnEnd()).status, 'completed');
  await second.session.close();
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'new' || e.type === 'load').map((e) => e.type), ['new', 'load']);
  const note = contextNote(await stateOf(store));
  assert.equal(note.replace(/- effect\([^\n]*\)/, '- effect(…)'), '[Context] This conversation began in an earlier session of yours, which this one does not hold. What was said and done so far:\n- user: say heron\n- effect(…), call call_0: completed. Its result:\n    done\n- assistant: one\n- user: say egret\n- assistant: two\n\nCarry on from there.');
});

test('a new session is told what the record holds: a secret blanked before the note is cut, a result held back as its words, never what they stand for', async (t) => {
  const SECRET = 'heron-secret-0123456789abcdef';
  const HELD = '[withheld: this result is not shown]';
  const blank = (data) => JSON.parse(JSON.stringify(data).replaceAll(SECRET, '[redacted]'));
  const store = memorySessionStore();
  const writer = await store.open('s1');
  const blanking = new Proxy(writer, { get: (target, name) => (name === 'cut' ? blank : name === 'append' ? (records) => target.append(records.map((r) => ({ ...r, data: blank(r.data) }))) : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  // The note cuts a result at 2,000 characters: inside the secret.
  const results = [`${'x'.repeat(1_990)}${SECRET}${'y'.repeat(500)}`, HELD];
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'effect' }, { call: 'effect' }, { say: 'one' }] });
  const { session } = await openSession(t, recipe, { store, writer: blanking, tools: [tool('effect', () => results.shift())] });
  await session.send(`the key is ${SECRET}`);
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();
  const note = contextNote(await stateOf(store));
  assert.ok(!note.includes('heron-secret') && note.includes('- user: the key is [redacted]'), note);
  assert.ok(note.includes(HELD));
});

test('a mirror that fails at the turn end never costs the turn its outcome', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
  const { session, store } = await openSession(t, recipe);
  await session.send('first');
  assert.equal((await session.turnEnd()).status, 'completed');
  // From here the walk of the agent's store fails with an error that is not "gone".
  patchFs(t, 'readdirSync', (readdir) => (path, ...rest) => {
    if (String(path).includes('.fake-acp')) {
      const error = new Error(`EACCES: permission denied, scandir '${path}'`);
      error.code = 'EACCES';
      throw error;
    }
    return readdir(path, ...rest);
  });
  await session.send('second');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  const turns = (await transcript(store)).filter((e) => e.type === 'turn');
  assert.deepEqual(turns.map((e) => e.status), ['completed', 'completed'], 'both turns ended in the records');
  assert.ok((await streamRecords(store, 'acp.state')).length > 0);
});
