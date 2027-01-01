// Only the runner handles the disk. Each generation is immutable. The index and the name of
// its tar change together, in a single fenced settings write, after checking the whole object.
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fail, folderPathProblem, ok, pullTarStream, pushTar, SYNC_WINDOW_BYTES,
  syncBudget, tarStream, untarPieces, WORKSPACE, type ComputerClient, type ComputerError, type FileEntry, type Result, type TarEntry } from "@parcha/agentrun-computer";
import type { Redact } from "../runner/redact.js";
import { PACK_PREFIX, type Claim, type RunRow, type Settings, type Store } from "../store/store.js";
import { archilWorkspace, Parts } from "./archil.js";
import type { ArchilDisk, UploadedPart } from "./archil-disk.js";
import { askedAtOnce, keptKeyOf, readKept } from "./computer-kept.js";
import type { FolderSource } from "./copy-folder.js";
import { folderGoingKey } from "./earlier-folder-row.js";
import { heldChecks, type HeldChecks } from "./held-files.js";
import { packsKey, relativePath } from "./paths.js";
import { FINAL_SYNC_MAX_MS, holdSynced, quotedName, storedFolder, type FolderStore } from "./synced-folder.js";
import { READ_MAX, WorkspaceError, type Entry, type Workspace } from "./workspace.js";

const CTIME_TICK_MS = 20; // A listing and the read after it are at least one filesystem clock tick apart.
export const packLimit = { bytes: 200 * 1024 * 1024 };
export const packSize = () => `${packLimit.bytes / (1024 * 1024)} MB`;
export const PACK_MISSING = "The computer was replaced. Work since the last folder pack may be missing. Check the files before continuing.";
export const PACK_UNREADABLE = "The run's packed folder could not be read or verified. The run cannot continue.";
const check = (holds: boolean) => { if (!holds) throw new Error(PACK_UNREADABLE); };
const sum = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Member = { path: string; type: TarEntry["type"]; mode: number; size: number; offset: number; link?: string };
type Index = { name: string; size: number; sha: string };
type Pack = { name: string; size: number; sha: string; index: Index; at: number };
type Left = { count: number; names: string } & Pick<NonNullable<ComputerError["unsaved"]>, "packedPrevious">;
function answer(left?: Left): Result<void> {
  return left ? { ok: false, error: { code: "limit", message: left.names, unsaved: {
    paths: [], leftEntries: left.count, packedNames: left.names, ...(left.packedPrevious ? { packedPrevious: left.packedPrevious } : {}) } } } : ok(undefined);
}
type RecordOfPack = { disk: string; left?: Left; open?: number; pack?: Pack; values?: string; same?: string };
export async function packState(settings: Settings, run: Pick<RunRow, "id" | "startedAt" | "epoch">) {
  const row = await settings.get(PACK_PREFIX + run.id) as RecordOfPack | undefined;
  if (!row) return;
  const incomplete = row.open !== undefined || !!row.left || !!await settings.get(folderGoingKey(run.id))
    || await askedAtOnce(settings, run.id, run.startedAt, run.epoch);
  return { disk: row.disk, pack: row.pack, incomplete };
}
export const packRecorded = async (settings: Settings, id: string) => await settings.get(PACK_PREFIX + id) !== undefined;

class Tree extends Map<string, FileEntry> {
  readonly missed = new Set<string>();
  more = 0;
  excess = 0;
  hidden(path: string) {
    return this.missed.has(path) || (!this.has(path) && (this.more > 0 || this.underMiss(path)));
  }
  underMiss(path: string) {
    for (let at = parent(path); at; at = parent(at)) if (this.missed.has(at)) return true;
    return false;
  }
  blocked(path: string) {
    for (let at = parent(path); at; at = parent(at)) if (this.has(at)) return this.get(at)!.type !== "dir";
    return false;
  }
  readonly overflow: Unit[] = [];
  readonly splitGit = new Set<string>();
  omit(path: string, size: number) {
    this.excess++;
    const repo = git(path);
    if (repo && this.has(repo)) this.splitGit.add(repo);
    else {
      this.overflow.push({ name: repo ?? path, size, prior: false, paths: [] });
      this.overflow.sort((a, b) => b.size - a.size).splice(8);
    }
  }
}
type Listed = Pick<FileEntry, "type" | "size" | "target">;
const bytes = (entry: Listed) => entry.type === "file" ? entry.size : 0;
const total = (entries: Iterable<Listed>) => Array.from(entries).reduce((n, e) => n + bytes(e), 0);
const parent = (name: string) => name.includes("/") ? posix.dirname(name) : "";
const keyOf = (dir: string, pack: Pack) => {
  check(/^[a-f0-9-]{36}\.tar$/.test(pack.name));
  return dir + "/" + pack.name;
};

// Reservation covers the only calls which can make a new object visible. A deletion first
// closes admission and then waits for those calls, including a late answer after a timeout.
type Writer = { name: string; until: number };
const writerKey = (id: string) => "pack_writing:" + id;
export async function drainPack(settings: Settings, id: string) {
  if (await settings.get(PACK_PREFIX + id) === undefined) return;
  const key = folderGoingKey(id);
  const marked = await settings.replaceManyIf([{ key, was: undefined, value: true }]);
  try {
    for (;;) {
      const busy = await settings.get(writerKey(id)) as Writer | undefined;
      if (!busy) return marked;
      if (busy.until <= Date.now() && await settings.removeIf(writerKey(id), busy)) return marked;
      await delay(50);
    }
  } catch (error) {
    if (marked) await settings.removeIf(key, true);
    throw error;
  }
}

// RunTools.end sweeps these two roots after the cancellation pack. Match whole segments
// before sizing the pack, so scratch never displaces a file or counts as a lost entry.
const scratch = (name: string) => /^\.agentrun\/(?:tmp|output)(?:\/|$)/.test(name);

async function listing(client: ComputerClient, signal: AbortSignal, withoutScratch = false): Promise<Tree> {
  const rows = new Tree();
  const pending = [WORKSPACE as string];
  while (pending.length) {
    const path = pending.pop()!;
    for (let offset = 0;;) {
      signal.throwIfAborted();
      const answer = await client.call("files.list", { path, depth: 16, offset }, { signal });
      if (!answer.ok) throw new Error(PACK_UNREADABLE);
      for (const missed of answer.value.missed?.entries ?? []) {
        check(missed.path.startsWith(path + "/"));
        const name = missed.path.slice(WORKSPACE.length + 1);
        if (!withoutScratch || !scratch(name)) rows.missed.add(name);
      }
      rows.more += answer.value.missed?.more ?? 0;
      const { entries, truncated } = answer.value;
      for (const entry of entries) {
        check(entry.path.startsWith(path + "/") && Number.isSafeInteger(entry.size) && entry.size >= 0);
        const name = entry.path.slice(WORKSPACE.length + 1);
        check(!name.split("/").some(part => !part || part === "." || part === ".."));
        check(!!name && !rows.has(name));
        if (entry.type === "other" || (withoutScratch && scratch(name))) continue;
        if (rows.size < 100_000) rows.set(name, entry);
        else rows.omit(name, bytes(entry));
        if (entry.type === "dir" && entry.path.slice(path.length + 1).split("/").length === 16) pending.push(entry.path);
      }
      if (!truncated) break;
      check(entries.length > 0);
      offset += entries.length;
    }
  }
  for (const path of rows.keys()) if (parent(path)) check(rows.get(parent(path))?.type === "dir");
  return rows;
}

// A baseline describes the source immediately BEFORE a pull or AFTER a push. The tar's
// timestamps describe neither. An unknown clock or unknown redaction set proves nothing.
function stamp(tree: Tree, redact: Redact): string | undefined {
  const values = redact.heldValues?.();
  if (!values || tree.missed.size || tree.more || tree.excess) return;
  let subsecond = false;
  for (const { ctimeMs } of tree.values()) {
    if (ctimeMs === undefined || !Number.isFinite(ctimeMs)) return;
    if (ctimeMs % 1000 !== 0) subsecond = true;
  }
  if (tree.size && !subsecond) return;
  return sum([values, [...tree].map(([path, e]) => [path, e.type, e.size, e.mode, e.ctimeMs, e.target])]);
}

const git = (p: string) => p.match(/^(?:.*?\/)?\.git(?=\/|$)/)?.[0];
type Unit = { name: string; size: number; paths: string[]; prior: boolean };
// A pull failure can recover without a change in the listing. A refused body must
// never fall back to older bytes, even if a later listing misses that path.
class Skipped extends Set<string> {
  readonly unreadable = new Set<string>();
  get count() { return this.size + this.unreadable.size; }
}

function fit(tree: Tree, previous: Member[], skip: Skipped, cuts: HeldChecks) {
  const old = new Map(previous.map(e => [e.path, e]));
  const rows = new Map<string, Listed>(tree);
  const carry = new Map<string, Member>();
  const missed = new Set([...tree.missed, ...skip.unreadable]);
  // Select both sources together. Only the computer's listing can establish that
  // an ancestor has become a link or file. Never replace it with an old directory.
  const include = (e: Member): boolean => {
    const path = e.path, dir = parent(path);
    if (dir && !rows.has(dir)) {
      const above = old.get(dir);
      if (above?.type !== "dir" || !include(above)) return false;
    }
    if (dir && rows.get(dir)?.type !== "dir") return false;
    rows.set(path, { type: e.type, size: e.size, ...(e.link ? { target: e.link } : {}) });
    carry.set(path, e);
    return true;
  };
  for (const e of previous) {
    const path = e.path;
    if (!tree.hidden(path) && !skip.unreadable.has(path)) continue;
    const live = tree.get(path);
    if (live && live.type !== e.type) continue;
    missed.add(path);
    include(e);
  }
  const units: Unit[] = [], left: Unit[] = [...tree.overflow];
  const children = new Map<string, string[]>(), sizes = new Map<string, number>();
  const bad = new Set(tree.splitGit);
  for (const path of missed) {
    if (carry.has(path)) continue;
    bad.add(git(path) ?? path);
    if (!rows.has(git(path) ?? path)) left.push({ name: path, paths: [], size: 0, prior: false });
  }
  for (const [path, entry] of rows) {
    const dir = parent(path);
    if (!children.has(dir)) children.set(dir, []);
    children.get(dir)!.push(path);
    for (let at = path; at; at = parent(at)) sizes.set(at, (sizes.get(at) ?? 0) + bytes(entry));
    if (skip.has(path) || folderPathProblem(path) || cuts.path(path) || (entry.target && cuts.path(entry.target))) bad.add(git(path) ?? path);
  }
  const below = (path: string): string[] => [path, ...(children.get(path) ?? []).flatMap(below)];
  const add = (name: string, paths: string[], prior = false, excluded = false) => {
    if (paths.length) (excluded ? left : units).push({ name, paths, prior, size: total(paths.map(p => rows.get(p)!)) });
  };
  // As in fitOf, split a directory when a single child accounts for over half of it.
  // Existing paths come first. A .git tree is indivisible even when only one object grew.
  const visit = (dir: string) => {
    const rest = [];
    for (const p of children.get(dir) ?? []) {
      const row = rows.get(p)!;
      const alone = !dir || sizes.get(p)! > sizes.get(dir)! / 2;
      if ((skip.has(p) || (skip.unreadable.has(p) && !carry.has(p))) && row.type === "dir" && !git(p)) {
        // A closed directory can hide several known files. Name its missing children too.
        for (const path of below(p)) add(path, [path], false, true);
      } else if (bad.has(p) || git(p)) {
        const paths = below(p);
        add(p, paths, paths.some(k => old.has(k)), bad.has(p));
      } else if (row.type !== "dir") {
        if (old.has(p) || alone) add(p, [p], old.has(p));
        else rest.push(p);
      } else {
        const paths = below(p);
        if (paths.some(k => old.has(k) || bad.has(k) || git(k)) ||
            (children.get(p) ?? []).some(k => sizes.get(k)! > sizes.get(p)! / 2)) {
          add(p, [p], old.has(p));
          visit(p);
        } else add(p, paths);
      }
    }
    add(dir, rest);
  };
  visit("");
  let room = packLimit.bytes;
  const kept = new Set<string>();
  for (const u of units.sort((a, b) => Number(b.prior) - Number(a.prior) || a.size - b.size)) {
    if (u.size > room) left.push(u);
    else {
      room -= u.size;
      for (const path of u.paths) kept.add(path);
    }
  }
  // A previous copy in the tar still counts as missing from this save.
  const saved: Unit[] = [];
  for (const [path, entry] of carry) {
    if (kept.delete(path)) saved.push({ name: path, size: bytes(entry), paths: [path], prior: true });
    else carry.delete(path);
  }
  let count = rows.size - kept.size + tree.excess;
  let unnamed = tree.more;
  for (const path of missed) {
    if (!rows.has(path)) count++;
    // The index or the first walk can supply a name for an unnamed miss.
    if (unnamed && !tree.has(path) && !tree.missed.has(path) && !tree.underMiss(path)) unnamed--;
  }
  return { kept, carry, saved, left, count: count + unnamed };
}
const names = (units: Unit[], redact: Redact) => units.sort((a, b) => b.size - a.size).slice(0, 8)
  .map(u => quotedName(u.name, "", redact)).join(", ");

// An excluded file changes the selection. Restart the stream without spending the disk retry.
class Reselect extends Error {
  constructor(readonly tree: Tree, readonly clearedMisses = false) { super(); }
}
async function* safeBody(chunks: AsyncIterable<Uint8Array>, cuts: HeldChecks, reject: () => never) {
  let tail: Uint8Array = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const joined = Buffer.concat([tail, chunk]);
    const held = await cuts.holds(joined);
    if (held === true) reject();
    check(!held);
    tail = joined.subarray(Math.max(0, joined.length - cuts.reach()));
    yield chunk;
  }
}

// Only a definitive answer about a missing object or a bad range is local
// to the entry. Transport failures must reach the normal save retry.
class Damaged extends Error { constructor() { super(PACK_UNREADABLE); } }
function damaged(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return error instanceof Damaged || status === 404 || status === 416;
}

async function* carriedBody(disk: ArchilDisk, key: string, e: Member, signal: AbortSignal, reject: () => never) {
  try {
    if (e.size) yield* rangeOf(disk, key, e, 0, e.size, signal);
  } catch (error) {
    if (damaged(error)) reject();
    throw error;
  }
}

type Previous = { disk: ArchilDisk; key: string; members: Member[] };
async function* checkedEntries(client: ComputerClient, tree: Tree, { kept, carry }: ReturnType<typeof fit>, cuts: HeldChecks,
  skip: Skipped, signal: AbortSignal, withoutScratch: boolean, previous?: Previous): AsyncGenerator<TarEntry> {
  const seen = new Set<string>();
  let room = packLimit.bytes;
  const reject = (name: string): never => { skip.add(name); throw new Reselect(tree); };
  async function* checked(name: string, entry: TarEntry): AsyncGenerator<TarEntry> {
    const mode = entry.mode;
    if (entry.type !== "file") {
      check(entry.type === "dir" || (entry.type === "symlink" && !!entry.link && !cuts.path(entry.link)));
      yield { ...entry, name, mode };
      return;
    }
    const size = entry.size!;
    check(size <= room && !!entry.chunks);
    room -= size;
    if (size > SYNC_WINDOW_BYTES) {
      yield { name, mode, type: "file", size, chunks: safeBody(entry.chunks!, cuts, () => reject(name)) };
    } else {
      const release = await syncBudget.acquire(size, signal);
      try {
        const body = Buffer.allocUnsafeSlow(size);
        let at = 0;
        for await (const part of entry.chunks!) { body.set(part, at); at += part.length; }
        check(at === size);
        const cut = await cuts.data(body);
        if ("refused" in cut) skip.add(name);
        else yield { name, mode, type: "file", body: typeof cut.data === "string" ? Buffer.from(cut.data) : cut.data };
      } finally { release(); }
    }
  }
  async function* take(only?: string[]): AsyncGenerator<TarEntry> {
    const source = pullTarStream(client, WORKSPACE, { signal, skipUnreadable: true, ...(only ? { only } : {}) });
    let wire = room + 32768 * (only?.length ?? kept.size) + 1024;
    async function* bounded() {
      for await (const chunk of source.chunks) {
        check((wire -= chunk.length) >= 0);
        yield chunk;
      }
    }
    for await (const entry of untarPieces(bounded(), { maxMetadata: 16384, take: n => n <= Math.max(room, 16384) })) {
      const name = relativePath(entry.type === "dir" ? entry.name.replace(/\/$/, "") : entry.name);
      const row = tree.get(name);
      if (!row) continue; // Arrived after listing. untarPieces drains its body.
      check(kept.has(name) && !seen.has(name) && entry.type === row?.type && !folderPathProblem(name));
      seen.add(name);
      yield* checked(name, entry);
    }
    check((await source.done).ok);
  }
  if (!withoutScratch && !tree.missed.size && !tree.more && !tree.excess && kept.size === tree.size && !carry.size) yield* take();
  else {
    // Filter a walk of the root. Pulling an individual path could follow a link
    // substituted since the listing. Bound the selection in each protocol frame.
    let batch: string[] = [], size = 0;
    for (const path of kept) {
      const n = Buffer.byteLength(JSON.stringify(path)) + 1;
      if (size + n > 256 * 1024 && batch.length) {
        yield* take(batch);
        batch = [];
        size = 0;
      }
      batch.push(path);
      size += n;
    }
    if (batch.length) yield* take(batch);
  }
  if (seen.size !== kept.size) {
    const current = await listing(client, signal, withoutScratch);
    // A complete walk settles earlier misses, even when the vanished pull
    // entry that prompted it is unrelated to the copies we selected.
    const partial = current.missed.size || current.more || current.excess;
    let clearedMisses = !partial && !!(tree.missed.size || tree.more);
    if (!partial) {
      for (const path of skip.unreadable) {
        if (current.has(path)) continue;
        skip.unreadable.delete(path);
        clearedMisses = true;
      }
    }
    const prior = skip.unreadable.size;
    for (const path of kept) {
      if (seen.has(path)) continue;
      if (!current.has(path) && !current.hidden(path)) continue;
      if (current.has(path) && current.get(path)!.type !== tree.get(path)!.type) continue;
      skip.unreadable.add(path);
    }
    // A confirmed deletion may have prompted the recheck, while a different
    // folder missing from the first walk is now known to be unreadable.
    for (const { path } of previous?.members ?? []) {
      if (carry.has(path)) {
        // A partial walk can recover a name, but cannot confirm its deletion.
        if (partial && !current.has(path) && !current.hidden(path)) current.missed.add(path);
        if (tree.hidden(path) && current.has(path) && !current.hidden(path)) clearedMisses = true;
        if (current.blocked(path)) skip.unreadable.add(path);
      } else if (!seen.has(path) && !tree.has(path) && !tree.hidden(path) && current.hidden(path)) skip.unreadable.add(path);
    }
    if (clearedMisses || skip.unreadable.size > prior) {
      // Without an earlier pack, keep known sizes and names on a partial
      // recheck. The first walk may have seen more than this one.
      throw new Reselect(!previous && (current.missed.size || current.more) ? tree : current, clearedMisses);
    }
  }
  if (previous) for (const [name, e] of carry) {
    const entry: TarEntry = { name, type: e.type, mode: e.mode, ...(e.link ? { link: e.link } : {}) };
    if (e.type === "file") {
      entry.size = e.size;
      entry.chunks = carriedBody(previous.disk, previous.key, e, signal, () => reject(name));
    }
    yield* checked(name, entry);
  }
  for (const path of skip) if (kept.has(path) || carry.has(path)) throw new Reselect(tree);
}

// Index the normalized bytes going to the disk. Counting the header blocks actually emitted
// includes pax extensions, file padding and changes of length made by the held-value cut.
async function* indexed(entries: AsyncIterable<TarEntry>, index: Member[]) {
  let at = 0;
  async function* record() {
    for await (const entry of entries) {
      const size = entry.size ?? entry.body?.length ?? 0;
      yield entry;
      index.push({ path: entry.name, type: entry.type, mode: entry.mode, size,
        offset: at - Math.ceil(size / 512) * 512, ...(entry.link ? { link: entry.link } : {}) });
    }
  }
  for await (const chunk of tarStream(record())) { at += chunk.length; yield chunk; }
}

async function* verified(disk: ArchilDisk, dir: string, pack: Pack, signal?: AbortSignal, moved?: () => void) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const data of disk.getRangeStream(keyOf(dir, pack), `bytes=0-${pack.size}`, signal)) {
    check((size += data.length) <= pack.size);
    hash.update(data);
    moved?.();
    yield data;
  }
  check(size === pack.size && hash.digest("hex") === pack.sha);
}

const digest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
async function readIndex(disk: ArchilDisk, dir: string, pack: Pack, signal?: AbortSignal): Promise<Member[]> {
  const { index } = pack;
  check(index.name === pack.name + ".json");
  const { status, body } = await disk.getRange(keyOf(dir, pack) + ".json", `bytes=0-${index.size}`, signal);
  if (status === 404 || status === 416) throw new Damaged();
  check(status === 206 || status === 200);
  if (body.length !== index.size || digest(body) !== index.sha) throw new Damaged();
  return JSON.parse(Buffer.from(body).toString("utf8"));
}

async function write(disk: ArchilDisk, dir: string, name: string, entries: AsyncIterable<TarEntry>,
  signal: AbortSignal, moved: () => void, publish: (finish: () => Promise<void>) => Promise<void>): Promise<Pack> {
  const key = dir + "/" + name;
  const hash = createHash("sha256"), index: Member[] = [];
  const stream = indexed(entries, index);
  const parts = new Parts(stream, 8 * 1024 * 1024);
  let upload: string | undefined, size = 0;
  const done: UploadedPart[] = [];
  try {
    for (let part = await parts.next(); part; part = await parts.next()) {
      signal.throwIfAborted();
      size += part.length;
      hash.update(part);
      moved();
      if (!upload && !await parts.more()) {
        const body = part;
        await publish(() => disk.putObject(key, body));
        break;
      }
      upload ??= await disk.createUpload(key);
      done.push(await disk.uploadPart(key, upload, done.length + 1, part));
    }
    if (upload) {
      const id = upload;
      await publish(() => disk.completeUpload(key, id, done));
      upload = undefined;
    }
    const body = Buffer.from(JSON.stringify(index));
    const info = { name: name + ".json", size: body.length, sha: digest(body) };
    const pack = { name, size, index: info, sha: hash.digest("hex"), at: Date.now() };
    for await (const _ of verified(disk, dir, pack, signal, moved)) { /* drain and verify */ }
    await publish(() => disk.putObject(key + ".json", body));
    await readIndex(disk, dir, pack, signal);
    return pack;
  } finally {
    await stream.return(undefined);
    if (upload) await disk.abortUpload(key, upload).catch(() => {});
  }
}

type Context = {
  disk: ArchilDisk; store: Pick<Store, "settings" | "runs" | "sealedKeys" | "runAttempts">; agent: string; claim: Claim;
  redact: Redact; note?: ((words: string) => void) | undefined; moved(): void;
  watching(): string | undefined; holds(): Promise<boolean>;
};
export function packedFolder({ disk, store, agent, claim, redact, note, moved, watching, holds }: Context) {
  const { settings } = store;
  const id = claim.runId, key = PACK_PREFIX + id, dir = packsKey(agent, id);
  const cut = new AbortController(), signal = cut.signal;
  let client: ComputerClient, row: RecordOfPack, baseline: string | undefined;
  let missing = false, warned = false, rootReady = false, saving = 0;
  const allowed = async () => {
    signal.throwIfAborted();
    const run = await store.runs.get(id);
    const kept = watching();
    if (!run || run.purgedAt != null || await settings.get(folderGoingKey(id)) ||
        await askedAtOnce(settings, id, run.startedAt, kept ? run.epoch : claim.epoch, kept ? undefined : store.runAttempts)) return false;
    if (!kept) check(run.epoch === claim.epoch && run.runner === claim.runner && (run.claimedUntil ?? 0) > await store.sealedKeys.clock());
    return true;
  };

  async function hold(own: ComputerClient, initial: FolderStore, again: boolean, stop?: AbortSignal) {
    client = own;
    const was = await settings.putIfAbsent(key, { disk: disk.id }, undefined, claim) as RecordOfPack;
    check(was.disk === disk.id);
    row = { ...was, open: claim.epoch };
    check(await settings.replaceIf(key, was, row, claim));
    if (was.pack) await readIndex(disk, dir, was.pack, stop);
    if (again) {
      baseline = was.same;
      return;
    }
    if (was.pack) {
      // Never extract even the first entry of a corrupt object. Recheck the stream
      // used for extraction too, in case the object changes between reads.
      for await (const _ of verified(disk, dir, was.pack, stop)) { /* verify */ }
      const sent = await pushTar(own, WORKSPACE, verified(disk, dir, was.pack, stop), stop ? { signal: stop } : {});
      check(sent.ok);
      await delay(CTIME_TICK_MS, undefined, { signal: stop ?? signal });
      baseline = await listing(own, stop ?? signal).then(tree => stamp(tree, redact), () => undefined);
      // A value added between generations requires another pass through the held-file checks.
      if (was.same === undefined || was.values !== sum(redact.heldValues?.() ?? [])) baseline = undefined;
    } else {
      const source = initial.shared?.own ?? initial;
      await holdSynced(source, own, await storedFolder(source, undefined, stop), stop);
    }
    if (was.open !== undefined || claim.lost) {
      missing = true;
      note?.(PACK_MISSING);
    }
  }

  async function observe(): Promise<Result<void>> {
    if (warned) return ok(undefined);
    const tree = await listing(client, signal).catch(() => undefined);
    if (!tree || total(tree.values()) <= packLimit.bytes || warned) return ok(undefined);
    warned = true;
    const roots = new Map<string, Unit>();
    for (const [path, entry] of tree) {
      const name = path.split("/")[0]!;
      const unit = roots.get(name) ?? { name, prior: false, size: 0, paths: [] };
      unit.size += bytes(entry);
      roots.set(name, unit);
    }
    const message = `The run's folder exceeds ${packSize()}. The largest entries are ${names([...roots.values()], redact)}. Remove files before the next rest or some will be left out.`;
    note?.(message);
    return { ok: false, error: { code: "limit", message, unsaved: { paths: [] } } };
  }

  // A listing begun before the ownership check cannot include a successor's new generation.
  // Remove only immutable names seen then, never a prefix and never the current pointer.
  // A cleanup outage cannot convert a committed generation to a failed save.
  async function clean() {
    await Promise.race([sweep().catch(() => {}), delay(250, undefined, { ref: false })]);
  }
  async function sweep() {
    const generation = row, pass = saving;
    const old: string[] = [];
    let token: string | undefined;
    do {
      const page = await disk.listPage(dir + "/", { recursive: true, ...(token ? { token } : {}) });
      for (const { key: path } of page.objects) {
        const name = path.slice(dir.length + 1);
        if (path.startsWith(dir + "/") && /^[a-f0-9-]{36}\.tar(?:\.json)?$/.test(name) &&
            name !== generation.pack?.name && name !== generation.pack?.index.name) old.push(path);
      }
      token = page.next;
    } while (token);
    const current = await settings.get(key) as RecordOfPack | undefined;
    check(await holds() && pass === saving && !!current && current.open === generation.open && current.pack?.name === generation.pack?.name);
    signal.throwIfAborted();
    for (const path of old) await disk.deleteObject(path).catch(() => {});
  }

  async function commit(next: RecordOfPack, signal: AbortSignal) {
    check(await allowed() && await holds());
    // A program outliving its claim saves under its command watch's reservation. Its
    // exact owner and saving state must still stand when the pointer moves.
    const owner = watching();
    const kept = owner && await readKept(settings, id);
    signal.throwIfAborted();
    if (owner) {
      check(!!kept && kept.commands?.owner === owner && !!kept.commands.saving && kept.taking === undefined);
      check(await settings.replaceIf(key, row, next, undefined, [{ key: keptKeyOf(id), fields: { commands: kept && kept.commands, taking: undefined } }]));
    } else check(await settings.replaceIf(key, row, next, claim));
    row = next;
  }

  async function save(withoutScratch = false, stop?: AbortSignal): Promise<Result<void>> {
    // A cut of this sync must leave the claim able to make its final pack.
    const signal = stop ? AbortSignal.any([cut.signal, stop]) : cut.signal;
    saving++;
    const skip = new Skipped();
    let pending: Tree | undefined;
    for (let failures = 0; failures < 2 && !signal.aborted;) {
      const skipped = skip.count;
      try {
        if (!await allowed()) return ok(undefined);
        const tree = pending ?? await listing(client, signal, withoutScratch);
        pending = undefined;
        const before = skip.unreadable.size ? undefined : stamp(tree, redact);
        const { open: _open, ...closed } = row;
        if (row.pack && before && before === baseline) {
          await commit({ ...closed, same: before }, signal);
          await clean();
          return answer(closed.left);
        }
        const cuts = heldChecks(redact);
        let previous: Previous | undefined;
        if (row.pack) {
          try {
            const members = await readIndex(disk, dir, row.pack, signal);
            // An unnamed miss can bring back any absent path. Use the same scratch exclusion
            // for the previous pack as for the live listing, including on a recheck.
            previous = { disk, key: keyOf(dir, row.pack), members: withoutScratch ? members.filter(e => !scratch(e.path)) : members };
          } catch (error) {
            if (!damaged(error)) throw error;
          }
        }
        const unreadableIndex = !!row.pack && !previous;
        const selection = fit(tree, previous?.members ?? [], skip, cuts);
        const name = randomUUID() + ".tar";
        const values = sum(redact.heldValues?.() ?? []);
        const publish = async (finish: () => Promise<void>) => {
          const lock = writerKey(id), writer = { name, until: Date.now() + FINAL_SYNC_MAX_MS };
          const busy = await settings.get(lock) as Writer | undefined;
          if (busy && busy.until <= Date.now()) await settings.removeIf(lock, busy);
          check((await settings.putIfAbsent(lock, writer, undefined, watching() ? undefined : claim) as Writer).name === name);
          try {
            check(await allowed() && await holds());
            if (!rootReady && !row.pack) {
              await archilWorkspace(disk, dir).putRoot();
              rootReady = true;
            }
            signal.throwIfAborted();
            await finish();
            if (signal.aborted || !await allowed()) {
              await disk.deleteObject(dir + "/" + name);
              await disk.deleteObject(dir + "/" + name + ".json");
            }
          } finally { await settings.removeIf(lock, writer); }
        };
        await delay(CTIME_TICK_MS, undefined, { signal });
        const entries = checkedEntries(client, tree, selection, cuts, skip, signal, withoutScratch, previous);
        const pack = await write(disk, dir, name, entries, signal, moved, publish);
        check(values === sum(redact.heldValues?.() ?? []));
        const { count, left, saved } = selection;
        const omitted: Left | undefined = count || unreadableIndex ? {
          count, names: names([...left, ...saved], redact) || (count ? "entries the computer could not list" : ""),
          ...(unreadableIndex ? { packedPrevious: "unreadable" } : saved.length ? { packedPrevious: { kept: names(saved, redact) } } : {}),
        } : undefined;
        const same = unreadableIndex ? undefined : before;
        await commit({ disk: disk.id, pack, values, ...(same ? { same } : {}), ...(omitted ? { left: omitted } : {}) }, signal);
        baseline = same;
        await clean();
        return answer(omitted);
      } catch (error) {
        if (error instanceof Reselect && (error.clearedMisses || skip.count > skipped)) pending = error.tree;
        else failures++;
      }
    }
    return fail("refused", "The folder pack failed.");
  }
  return { hold, save, observe, allowed, missing: () => missing, stop: () => cut.abort() };
}
export type PackedFolder = ReturnType<typeof packedFolder>;

type ReadView = Pick<Workspace, "read" | "stat" | "list" | "grep" | "readStream">;
export async function packedRead(settings: Settings, disk: ArchilDisk, run: RunRow):
  Promise<{ view?: ReadView; incomplete: boolean } | undefined> {
  const { agentId: agent, id } = run;
  const row = await packState(settings, run);
  if (!row) return;
  try {
    check(row.disk === disk.id);
    const { incomplete } = row;
    if (!row.pack) return { incomplete };
    const members = await readIndex(disk, packsKey(agent, id), row.pack);
    return { incomplete, view: indexedView(disk, agent, id, row.pack, members) };
  } catch (cause) { throw new WorkspaceError("UNAVAILABLE", PACK_UNREADABLE, { cause }); }
}

function indexedView(disk: ArchilDisk, agent: string, id: string, pack: Pack, members: Member[]): ReadView {
  const at = pack.at;
  const entries = new Map(members.map(e => [e.path, e]));
  const children = new Map<string, Entry[]>();
  for (const e of entries.values()) {
    if (e.type !== "dir" && e.type !== "file") continue;
    const dir = parent(e.path), list = children.get(dir) ?? [];
    list.push({ name: posix.basename(e.path), size: e.size, kind: e.type, mtimeMs: at });
    children.set(dir, list);
  }
  const stat = (e: Member) => ({ kind: e.type === "symlink" ? "link" as const : e.type, size: e.size, mtimeMs: at });
  return {
    async list(dir) { return children.get(relativePath(dir)) ?? []; },
    async stat(path) {
      const name = relativePath(path), e = entries.get(name);
      return !name ? { kind: "dir", size: 0, mtimeMs: at } : e ? stat(e) : undefined;
    },
    async read(path, { offset = 0, length, signal } = {}) {
      const e = entries.get(relativePath(path));
      if (!e || e.type !== "file") throw new WorkspaceError("NOT_FOUND", "No such file");
      const n = Math.min(length ?? e.size, Math.max(0, e.size - offset));
      check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(n) && n >= 0 && n <= READ_MAX);
      if (!n) return new Uint8Array();
      const start = e.offset + offset;
      const { status, body } = await disk.getRange(keyOf(packsKey(agent, id), pack), `bytes=${start}-${start + n - 1}`, signal);
      check((status === 206 || status === 200) && body.length === n);
      return body;
    },
    async *readStream(path, offset, length) {
      const e = entries.get(relativePath(path));
      if (!e || e.type !== "file") throw new WorkspaceError("NOT_FOUND", "No such file");
      yield* rangeOf(disk, keyOf(packsKey(agent, id), pack), e, offset, length);
    },
    async grep() { throw new WorkspaceError("REFUSED", "Search is unavailable in a packed folder."); },
  };
}

async function* rangeOf(disk: ArchilDisk, key: string, entry: Member, offset: number, length: number, signal?: AbortSignal) {
  check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length > 0 && offset + length <= entry.size);
  const start = entry.offset + offset;
  let left = length;
  for await (const bytes of disk.getRangeStream(key, `bytes=${start}-${start + length - 1}`, signal)) {
    if ((left -= bytes.length) < 0) throw new Damaged();
    if (bytes.length) yield bytes;
  }
  if (left !== 0) throw new Damaged();
}

/** A copy uses one immutable generation. Check it before the first write, then stream each file by its indexed range. */
export async function packedSource(disk: ArchilDisk, run: RunRow, pack: Pack, signal?: AbortSignal): Promise<FolderSource> {
  const dir = packsKey(run.agentId, run.id);
  const members = await readIndex(disk, dir, pack, signal);
  for await (const _ of verified(disk, dir, pack, signal)) { /* verify */ }
  const files = new Map<string, Member>();
  const links: [string, string][] = [], modes: [string, number][] = [];
  for (const e of members) {
    if (e.type === "symlink") links.push([e.path, e.link!]);
    else {
      if (e.type === "file") files.set(e.path, e);
      const mode = e.mode & 0o777;
      if (mode !== (e.type === "dir" ? 0o755 : 0o644)) modes.push([e.path, mode]);
    }
  }
  const meta = { links: Object.fromEntries(links), modes: Object.fromEntries(modes) };
  return {
    async *entries() {
      for (const { path, type, size } of members) if (type === "file" || type === "dir") yield { path, type, size };
    },
    async readMeta() { return meta; },
    async *read(path, size, stop) {
      const e = files.get(path);
      if (!e || e.size !== size) throw new Error(PACK_UNREADABLE);
      if (size) yield* rangeOf(disk, keyOf(dir, pack), e, 0, size, stop);
    },
  };
}
