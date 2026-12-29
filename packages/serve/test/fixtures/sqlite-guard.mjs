// A test's write to a live store goes through raw() (store-target.mjs), never a DatabaseSync of its
// own. node:sqlite waits for a write lock synchronously, and the in-process server or runner holding that lock commits from
// this same thread: the wait can never end before its busy timeout ("database is locked" at any timeout, however long).
// raw() runs its statements on a worker, so nothing blocks here.
//
// sqlite-guard-register.mjs redirects a test's node:sqlite to this module. serve() and startInProcessRunner hold
// their data directories. The preload also tracks each SQLite connection by file, including stores opened directly
// and those used by startRunner and startRunnerProcess. A readOnly WAL reader takes no write lock. The registry
// belongs to this thread, so raw() can write on its worker.
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as sqlite from "node:sqlite";

export * from "node:sqlite";

export const GUARD_MESSAGE = "write a live store through raw() (store-target.mjs): DatabaseSync waits for the lock on the thread the server or runner commits from";

const directories = new Map();
const files = new Map();

/** Overlapping opens each hold the same path until their own release. */
function hold(held, key) {
  held.set(key, (held.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (held.get(key) ?? 1) - 1;
    if (left > 0) held.set(key, left);
    else held.delete(key);
  };
}

export const holdStore = (dir) => hold(directories, resolve(dir));

/** Connection.where uses the real path, so a symlink to a held file is guarded too. */
export function guardConnections(Connection) {
  const open = Connection.open;
  Connection.open = async (...args) => {
    const connection = await open(...args);
    // close() terminates the worker. Its exit also releases the hold if the worker crashes.
    Connection.workerOf(connection).once("exit", hold(files, connection.where));
    return connection;
  };
}

const pathOf = (file) => {
  if (typeof file === "string") return file;
  if (file instanceof URL) return fileURLToPath(file);
  if (Buffer.isBuffer(file)) return file.toString();
  return undefined;
};

function liveStore(file) {
  const path = pathOf(file);
  if (path === undefined || path === ":memory:" || path === "") return false;
  const full = resolve(path);
  if (files.size) {
    // A fixture can create a new file, which has no real path yet.
    let real;
    try { real = realpathSync(full); } catch { real = full; }
    if (files.has(`sqlite:${real}`)) return true;
  }
  if (full.endsWith(".sqlite")) {
    for (const dir of directories.keys()) if (full.startsWith(dir + sep)) return true;
  }
  return false;
}

/**
 * The real class behind a construct trap, not a subclass: its prototype is the real one, so a test that patches
 * DatabaseSync.prototype (to refuse a write, say) still reaches the instances dist code opens. `guarded` marks it:
 * sqlite-guard.test.mjs reads it to say the hook is not installed.
 */
export const DatabaseSync = new Proxy(sqlite.DatabaseSync, {
  get: (target, key, receiver) => (key === "guarded" ? true : Reflect.get(target, key, receiver)),
  construct(target, args, newTarget) {
    const [file, options] = args;
    if (options?.readOnly !== true && liveStore(file)) throw new Error(`${GUARD_MESSAGE}: ${pathOf(file)}`);
    return Reflect.construct(target, args, newTarget === proxy ? target : newTarget);
  },
});
const proxy = DatabaseSync;
