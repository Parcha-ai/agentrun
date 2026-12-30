// The files of a run that works on a machine's own disk (workspace/machine-disk.ts), copied between its folder on this
// server and the folder of its own files on the machine. Nothing is mounted there, so its runner copies them:
//   in   what the run was given (inputs/), before its first turn and with each message that brings files (copyIn);
//   out  what the agent put in outputs/, after each turn (outputsOf), so it can be opened with no machine running.
// The machine is not trusted. Whoever works in it may put anything in outputs/ (a link, a pipe, a file that never ends, a
// name with "..") and may answer for its daemon. So what comes out is held to bounds counted here, whatever the machine
// says of a size or an end: only regular files, by names checked here, so many files and bytes for the whole run, in so
// long. A file left out is named with why, never dropped in silence, and never fails the run.
import type { ComputerClient, DaemonMethod, DaemonMethods, FileEntry, Result } from "@parcha/agentrun-computer";
import { COMPUTER_CHUNK } from "../workspace/attach.js";
import { within } from "../workspace/computer-reconnect.js";
import { type Entry, isWorkspaceError, type Workspace } from "../workspace/index.js";
import { READ_MAX } from "../workspace/workspace.js";
import { INPUTS_DIR, OUTPUTS_DIR } from "../inputs-dir.js";
import { pathProblem } from "../uploads.js";
import { WALK_DEPTH } from "../run-files.js";

/** What one run may keep of its outputs/, all its turns together, and how long one copy of it may take. */
export type OutputBounds = { readonly files: number; readonly fileBytes: number; readonly bytes: number; readonly ms: number };
export const OUTPUT_BOUNDS: OutputBounds = { files: 200, fileBytes: READ_MAX, bytes: 256 * 1024 * 1024, ms: 120_000 };
/** The most entries of outputs/ one copy looks at (files, folders, links), so a listing that never ends does. */
const LOOKED_AT = 5_000;
/** How many times a file that changes while it is read is read: once, then again after every other file, and once more. */
const READ_TRIES = 3;

/** Files up to this size are copied SMALL_AT_ONCE at a time; a bigger one alone, so a copy holds one of those at most. */
const SMALL_BYTES = 1024 * 1024;
const SMALL_AT_ONCE = 4;

/** `one` for each of `items`, the small files of them SMALL_AT_ONCE at a time and then each bigger one alone, in their
 *  order. The first failure ends it, once each under way has settled. */
async function eachFile<T>(items: readonly T[], sizeOf: (item: T) => number, one: (item: T) => Promise<void>): Promise<void> {
  const all = async (some: readonly T[], atOnce: number): Promise<void> => {
    const left = some.values();
    let failed = false;
    const settled = await Promise.allSettled(Array.from({ length: Math.min(atOnce, some.length) }, async () => {
      for (const item of left) {
        if (failed) return;
        try {
          await one(item);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }));
    const first = settled.find((worker): worker is PromiseRejectedResult => worker.status === "rejected");
    if (first) throw first.reason;
  };
  await all(items.filter((item) => sizeOf(item) <= SMALL_BYTES), SMALL_AT_ONCE);
  await all(items.filter((item) => sizeOf(item) > SMALL_BYTES), 1);
}

/** The files under `dir` of `workspace`, by path, each with its size. A folder not there holds none. */
async function filesUnder(workspace: Workspace, dir: string): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = [];
  const entries = await workspace.list(dir).catch((error: unknown): Entry[] => {
    if (isWorkspaceError(error, "NOT_FOUND")) return [];
    throw error;
  });
  for (const { name, kind, size } of entries) {
    const path = `${dir}/${name}`;
    if (kind === "dir") found.push(...await filesUnder(workspace, path));
    else found.push({ path, size });
  }
  return found;
}

/**
 * What stands under `under` (inputs/, or a message's folder in it) in the run's folder `run` and not yet in `files`, the
 * folder of its own files on the machine, copied there: how many files and bytes. A file already there is left as it is, so
 * a copy cut half way goes on where it stopped, and what the agent changed since stays changed. `later`: the copy of a claim
 * after the run's first, which passes by a path the agent has since put something else in the way of; the first claim's
 * fails on one, and so does a message's. The first failure ends the copy, once each file under way has settled.
 */
export async function copyIn(run: Workspace, files: Workspace, { under = INPUTS_DIR, later = false, signal }: { readonly under?: string; readonly later?: boolean; readonly signal?: AbortSignal } = {}): Promise<{ readonly files: number; readonly bytes: number }> {
  const copied = { files: 0, bytes: 0 };
  await eachFile(await filesUnder(run, under), ({ size }) => size, async ({ path }) => {
    signal?.throwIfAborted();
    try {
      if ((await files.stat(path)) !== undefined) return;
      const bytes = await run.read(path);
      signal?.throwIfAborted();
      if (!(await files.writeNew!(path, bytes))) return;
      copied.files++;
      copied.bytes += bytes.length;
    } catch (error) {
      if (later && isWorkspaceError(error) && error.code !== "UNAVAILABLE") return;
      throw error;
    }
  });
  return copied;
}

/** A path under outputs/ that was not copied, and why, in words that go on from "it". */
export type LeftOut = { readonly path: string; readonly why: string };
/** What one copy of outputs/ came to: the files copied, by their paths in the run's folder, and their bytes; those left
 *  out; and whether its time was up before it was done (`late`). */
export type OutputsCopied = { readonly copied: readonly string[]; readonly bytes: number; readonly left: readonly LeftOut[]; readonly late: boolean };

const megabytes = (bytes: number): string => `${Math.floor(bytes / (1024 * 1024))} MB`;

/**
 * The outputs/ of one claim of a run, copied from `machine` (its client, and `files`, the folder of the run's own files on
 * it) into the run's folder `run`: call it after each turn, one call at a time. It copies what is new or changed since this
 * claim's last copy, the smallest first and the small ones a few at a time, so a file that takes all the time leaves out
 * none that is smaller. A file once copied stays in the run's folder, whatever becomes of it on the machine, and counts to
 * the run's bounds. An abort of `signal`, the claim's, ends the copy with its reason. Else it throws only where the run's
 * own folder can't be listed. It answers by its bound, saves that hang included: no file is begun after it or after an
 * abort, and those being saved then may still land.
 */
export function outputsOf(machine: { readonly client: Pick<ComputerClient, "call">; readonly files: string }, run: Workspace, bounds: OutputBounds = OUTPUT_BOUNDS): (signal?: AbortSignal) => Promise<OutputsCopied> {
  const root = `${machine.files}/${OUTPUTS_DIR}`;
  /** What the run's folder holds under outputs/: each file's size, by path. Read once, since only this copy writes there. */
  let kept: Map<string, number> | undefined;
  /** Each file's size and time on the machine as this claim last copied it. */
  const copiedAs = new Map<string, string>();
  /** The saves under way. One that was not done in time may land yet, so the next copy reads and saves nothing before it has. */
  const saving = new Set<Promise<boolean>>();
  const timeUpWords = `was not copied in the ${bounds.ms / 1000} s one copy may take`;
  const stampOf = ({ size, mtimeMs }: { size: number; mtimeMs: number }): string => `${size}:${mtimeMs}`;

  return async (signal) => {
    signal?.throwIfAborted();
    const timeUp = AbortSignal.timeout(bounds.ms);
    const inTime = async <T>(work: Promise<T>): Promise<T | undefined> => {
      const done = await within(work, [signal, timeUp]);
      signal?.throwIfAborted();
      return done;
    };
    const none: OutputsCopied = { copied: [], bytes: 0, left: [{ path: OUTPUTS_DIR, why: timeUpWords }], late: true };
    if ((await inTime(Promise.all(saving))) === undefined) return none;
    const has = kept ?? (await inTime(filesUnder(run, OUTPUTS_DIR).then((files) => new Map(files.map(({ path, size }) => [path, size])))));
    if (has === undefined) return none;
    const held = (kept = has);
    let total = [...held.values()].reduce((sum, size) => sum + size, 0);
    /** Notes that the run's folder holds `size` bytes at `path`; undefined: nothing. */
    const hold = (path: string, size: number | undefined): void => {
      total += (size ?? 0) - (held.get(path) ?? 0);
      if (size === undefined) held.delete(path);
      else held.set(path, size);
    };
    const copied = new Map<string, number>();
    const left: LeftOut[] = [];
    const leave = (path: string, why: string): void => void left.push({ path, why });

    /** The machine's answer; undefined once the time is up, when it is asked nothing more. Throws once the claim is let go. */
    const ask = async <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"]): Promise<Result<DaemonMethods[M]["result"]> | undefined> => {
      signal?.throwIfAborted();
      if (timeUp.aborted) return undefined;
      return await inTime(machine.client.call(method, params).catch((): Result<never> => ({ ok: false, error: { code: "gone", message: NO_ANSWER } })));
    };
    /** Why an answer that is no value is none: the time was up, the machine did not answer, or it said no (`refused`). */
    const whyNot = (answer: Result<unknown> | undefined, refused: string): string =>
      answer === undefined ? timeUpWords : !answer.ok && (answer.error.code === "gone" || answer.error.code === "timeout") ? NO_ANSWER : refused;

    /** Regular file `seen`'s bytes, `most` of them at most, as one version of it; or the file as it is now, where it
     *  changed on the way. It is read no further than `seen` says it goes, and one read more, so one that grows as fast as
     *  it is read does not take the others' time. */
    const read = async (seen: FileEntry, most: number, tooBig: string): Promise<{ bytes: Buffer } | { now: FileEntry } | { why: string }> => {
      const parts: Buffer[] = [];
      let got = 0;
      for (let eof = false; !eof && got <= seen.size;) {
        const chunk = await ask("files.read", { path: seen.path, offset: got, length: Math.min(COMPUTER_CHUNK, most + 1 - got) });
        if (!chunk?.ok) return { why: whyNot(chunk, UNREAD) };
        const data = Buffer.from(chunk.value.data, "base64");
        got += data.length;
        if (got > most) return { why: tooBig };
        parts.push(data);
        eof = chunk.value.eof || data.length === 0;
        // One read to its end is one version of a file. Several are, where nothing changed the file on the way.
        if (eof && parts.length === 1) return { bytes: data };
      }
      const after = await ask("files.stat", { path: seen.path, follow: false });
      if (!after?.ok || after.value.type !== "file") return { why: whyNot(after, UNREAD) };
      if (stampOf(after.value) === stampOf(seen) && got === after.value.size) return { bytes: Buffer.concat(parts) };
      return { now: { ...seen, size: after.value.size, mtimeMs: after.value.mtimeMs } };
    };

    /** The regular files of outputs/ on the machine, by their paths in the run's folder; what else is there is left out. */
    const listed = async (): Promise<{ path: string; entry: FileEntry }[]> => {
      const files: { path: string; entry: FileEntry }[] = [];
      const there = await ask("files.stat", { path: root, follow: false });
      if (there?.ok === false && (there.error.code === "not_found" || there.error.code === "not_dir")) return files;
      if (!there?.ok) leave(OUTPUTS_DIR, whyNot(there, UNREAD));
      else if (there.value.type !== "dir") leave(OUTPUTS_DIR, "is not a folder");
      else await walk(files);
      return files;
    };
    const walk = async (files: { path: string; entry: FileEntry }[]): Promise<void> => {
      let looked = 0;
      for (let after: string | undefined, more = true; more;) {
        const page = await ask("files.list", { path: root, depth: WALK_DEPTH, ...(after === undefined ? {} : { after }) });
        if (!page?.ok) {
          leave(OUTPUTS_DIR, whyNot(page, "could not be listed to its end"));
          break;
        }
        for (const entry of page.value.entries) {
          if (++looked > LOOKED_AT) break;
          after = entry.path;
          // The name is the machine's word: it is under outputs/ and stays there, or it is passed by. So is one that starts
          // with a dot, which a run's files never show.
          const rel = entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : "";
          if (rel === "" || rel.split("/").some((segment) => segment.startsWith("."))) continue;
          const path = `${OUTPUTS_DIR}/${rel}`;
          if (pathProblem(path) !== undefined) leave(path, "has a name a run's files can't have");
          else if (entry.type === "file") files.push({ path, entry });
          else if (entry.type === "symlink") leave(path, "is a link");
          else if (entry.type !== "dir") leave(path, "is not a regular file");
          else if (rel.split("/").length >= WALK_DEPTH) leave(path, "is a folder too deep to look in");
        }
        if (looked > LOOKED_AT) leave(OUTPUTS_DIR, `holds more than ${LOOKED_AT} files and folders, and the rest were not looked at`);
        more = page.value.truncated && page.value.entries.length > 0 && looked <= LOOKED_AT;
      }
    };

    // What the machine answers in another shape than its daemon's is a machine that can't be read, never this server's failure.
    const files = await listed().catch((): [] => {
      signal?.throwIfAborted();
      leave(OUTPUTS_DIR, UNREAD);
      return [];
    });
    // The smallest first, by name where two are as big. One that changed while it was read goes to the end of the line.
    type Waiting = { readonly path: string; readonly entry: FileEntry; readonly tries: number };
    let line: Waiting[] = files.sort((a, b) => a.entry.size - b.entry.size || (a.path < b.path ? -1 : 1)).map((file) => ({ ...file, tries: 1 }));
    const places = new Map(line.map(({ path }, index) => [path, index]));
    while (line.length > 0) {
      const changed: Waiting[] = [];
      const noRoom: (Waiting & { readonly why: string })[] = [];
      let freed = false;
      await eachFile(line, ({ entry }) => entry.size, async (file) => {
        const { path, entry, tries } = file;
        if (copiedAs.get(path) === stampOf(entry)) return;
        const mine = held.get(path);
        if (mine === undefined && held.size >= bounds.files) return void noRoom.push({ ...file, why: `is one more than the ${bounds.files} files a run keeps` });
        const room = bounds.bytes - total + (mine ?? 0);
        const most = Math.min(bounds.fileBytes, room);
        const full = `does not fit in the ${megabytes(bounds.bytes)} a run keeps`;
        if (entry.size > bounds.fileBytes) return leave(path, `is larger than ${megabytes(bounds.fileBytes)}`);
        if (entry.size > room) return void noRoom.push({ ...file, why: full });
        // Its place is taken before it is read, since others are read beside it, and given back where it does not come. Until
        // it is saved that is no less than the file it replaces, which stays where it does not come.
        const taken = (size: number): number => Math.max(size, mine ?? 0);
        hold(path, taken(entry.size));
        const giveBack = (): void => {
          hold(path, mine);
          freed = true;
        };
        const got = await read(entry, most, room < bounds.fileBytes ? full : `is larger than ${megabytes(bounds.fileBytes)}`).catch((): { why: string } => {
          signal?.throwIfAborted();
          return { why: UNREAD };
        });
        if (!("bytes" in got)) {
          giveBack();
          if ("why" in got) leave(path, got.why);
          else if (tries === READ_TRIES) leave(path, "kept changing while it was read");
          else changed.push({ path, entry: got.now, tries: tries + 1 });
          return;
        }
        // One read of a file that grew since it was listed can bring more than the place it took.
        if (total - taken(entry.size) + taken(got.bytes.length) > bounds.bytes) {
          giveBack();
          return leave(path, full);
        }
        hold(path, taken(got.bytes.length));
        const save = run.write(path, got.bytes).then(() => true, () => false);
        saving.add(save);
        void save.then(() => saving.delete(save));
        const saved = await inTime(save);
        if (saved === false) {
          giveBack();
          return leave(path, "could not be saved");
        }
        // One not done in time keeps its place: it may be there yet.
        if (saved === undefined) return leave(path, timeUpWords);
        hold(path, got.bytes.length);
        if (got.bytes.length < (mine ?? 0)) freed = true;
        copiedAs.set(path, stampOf(entry));
        copied.set(path, got.bytes.length);
      });
      // One there was no room for has another go where a file beside it gave its place back, or some of it.
      const again = freed && !timeUp.aborted;
      if (!again) for (const { path, why } of noRoom) leave(path, why);
      line = [...(again ? noRoom : []), ...changed];
    }
    const inLine = (a: string, b: string): number => (places.get(a) ?? -1) - (places.get(b) ?? -1);
    return {
      copied: [...copied.keys()].sort(inLine),
      bytes: [...copied.values()].reduce((sum, size) => sum + size, 0),
      left: left.sort((a, b) => inLine(a.path, b.path)),
      late: left.some(({ why }) => why === timeUpWords),
    };
  };
}

const NO_ANSWER = "was not copied: the machine did not answer";
const UNREAD = "could not be read";

/** The most paths leftOutLine names; the rest are counted. */
const NAMED = 10;

/** What the run says of the files of outputs/ that were left out: one line, or undefined where none were. A name is
 *  quoted and cut, since it is whatever the machine says it is. */
export function leftOutLine(left: readonly LeftOut[]): string | undefined {
  if (left.length === 0) return undefined;
  const shown = left.slice(0, NAMED).map(({ path, why }) => `${JSON.stringify([...path].slice(0, 200).join(""))} ${why}`);
  const more = left.length - shown.length;
  return `Not saved in the run's files: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}
