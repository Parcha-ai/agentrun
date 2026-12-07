import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { serveFile } from "../../serve-file.js";
import type { SqliteExecutor } from "./connection.js";

const release = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?$/;
const isRelease = (value: unknown): value is string => typeof value === "string" && release.test(value);
const isInode = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value);
const installedVersion = (): string => JSON.parse(readFileSync(serveFile("package.json"), "utf8")).version;
type Marker = { complete?: string; inode?: string; pending?: { version: string; inode?: string; source?: string } };

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sync(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readMarker(file: string): Marker {
  let exists: boolean;
  try {
    exists = lstatSync(file).isFile();
  } catch (cause) {
    if (absent(cause)) return {};
    throw new Error(`Cannot read the SQLite upgrade marker ${file}`, { cause });
  }
  try {
    if (!exists) throw new Error("expected a regular file");
    const marker: Marker = JSON.parse(readFileSync(file, "utf8"));
    if (!marker || typeof marker !== "object" || Array.isArray(marker)
      || (marker.complete === undefined && marker.pending === undefined)
      || (marker.complete !== undefined && !isRelease(marker.complete))
      || (marker.inode !== undefined && (marker.complete === undefined || !isInode(marker.inode)))
      || (marker.pending !== undefined && (!isRelease(marker.pending?.version)
        || (marker.pending.source !== undefined && !isInode(marker.pending.source))
        || (marker.pending.inode !== undefined && !isInode(marker.pending.inode))))) {
      throw new Error("invalid upgrade marker");
    }
    return marker;
  } catch (cause) {
    throw new Error(`Cannot read the SQLite upgrade marker ${file}`, { cause });
  }
}

function writeMarker(file: string, marker: Marker): void {
  const temp = `${file}.tmp`;
  try {
    rmSync(temp, { force: true });
    writeFileSync(temp, JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
    sync(temp);
    renameSync(temp, file);
    sync(dirname(file));
  } catch (cause) {
    throw new Error(`Cannot write the SQLite upgrade marker ${file}`, { cause });
  }
}

function inode(file: string): string | undefined {
  try {
    const found = lstatSync(file, { bigint: true });
    return found.isFile() ? String(found.ino) : undefined;
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

function retainTwo(dir: string): void {
  try {
    const copies = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith("pre-") && entry.name.endsWith(".db") && isRelease(entry.name.slice(4, -3)))
      .map(({ name }) => ({ name, time: lstatSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));
    for (const { name } of copies.slice(2)) rmSync(join(dir, name), { force: true });
    if (copies.length > 2) sync(dir);
  } catch (cause) {
    if (!absent(cause)) throw new Error(`Cannot prune the SQLite upgrade backups in ${dir}`, { cause });
  }
}

/** The owner lock covers preparation, SQL startup, and completion. */
export async function prepareUpgradeSnapshot(db: Pick<SqliteExecutor, "exec">, file: string, existing: boolean,
  { version = installedVersion(), warn }: { version?: string; warn?: (message: string) => void } = {},
): Promise<() => void> {
  if (!isRelease(version)) throw new Error(`Invalid package version for the SQLite upgrade marker ${file}.upgrade.json`);
  const dbPath = realpathSync(file);
  const source = lstatSync(dbPath, { bigint: true });
  const sourceInode = String(source.ino);
  const markerFile = `${dbPath}.upgrade.json`;
  const dir = join(dirname(dbPath), basename(dbPath) === "store.sqlite" ? "backups" : `${basename(dbPath)}.backups`);
  const marker = readMarker(markerFile);
  if (marker.complete === version && marker.inode === sourceInode && !marker.pending) return () => retainTwo(dir);

  const attempt: Marker = { complete: marker.complete, inode: marker.inode, pending: { version, source: sourceInode } };
  if (!existing) writeMarker(markerFile, attempt);
  else {
    const backup = join(dir, `pre-${version}.db`);
    const temp = `${backup}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const saved = marker.pending?.version === version ? marker.pending : undefined;
      const expected = saved?.inode;
      const copyInode = saved && inode(backup);
      if (saved && saved.source !== sourceInode && copyInode !== undefined) {
        throw new Error(`the pending upgrade belongs to the previous store at ${dbPath}. Keep ${backup} and restore into a clean data directory`);
      }
      const published = saved?.source === sourceInode && expected !== undefined && copyInode === expected;
      if (expected !== undefined && !published && inode(temp) !== expected) throw new Error("the pending copy is missing");
      if (!published) writeMarker(markerFile, attempt);
      rmSync(temp, { force: true });
      if (!published) {
        warn?.(`Backing up the store before upgrading… ${(Number(source.size) / 2 ** 20).toFixed(1)} MiB`);
        closeSync(openSync(temp, "wx", 0o600));
        await db.exec(`VACUUM INTO '${temp.replaceAll("'", "''")}'`);
        sync(temp);
        sync(dir);
        // The pending inode distinguishes this publication from a backup left by a previous installation of this version.
        writeMarker(markerFile, { ...attempt, pending: { version, source: sourceInode, inode: String(lstatSync(temp, { bigint: true }).ino) } });
        renameSync(temp, backup);
      }
      sync(dir);
    } catch (cause) {
      throw new Error(`Cannot publish the SQLite upgrade backup ${backup}: ${String(cause)}`, { cause });
    }
  }

  return () => {
    writeMarker(markerFile, { complete: version, inode: sourceInode });
    retainTwo(dir);
  };
}
