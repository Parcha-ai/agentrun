// A Mode 2 run's screen recordings on its Archil disk, where a server apart from its runner reads them.
//
// The recorder (computer-record.ts) writes each file on the runner's machine, in the run's recordings folder
// (workspace/paths.ts recordingsFolder): ffmpeg writes a file, never an object. A server whose runners are machines of their
// own (an API-only server and its runner fleet) never sees that folder. So in Mode 2, once a file is finished, the runner
// puts it on the run's disk at the same key (recordingsKey: agents/<agent>/runs/<run>/recordings, beside work/, never in
// it, so the agent's mount of work/ neither reads nor changes it), with a facts file beside it (<name>.json: its length,
// its start and its making, which the runner reads from the file before it goes), and then removes it from this machine.
// The server lists the disk's files beside its own folder's (run-recordings.ts recordingsOf) and serves them through the
// disk's file API, read-only. A run's purge removes its whole folder on the disk, recordings with it (archil-routes.ts
// removeRunFolder).
//
// A file still being written stays on the runner until it is finished: a server apart from its runner lists a recording
// once it has ended (the computer's release, the run's end or park, a cap, or a change of frame format).
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import type { RecordingsKeep } from "./computer-record.js";
import { factsName, type KeptRecording, recordingFacts } from "./run-recordings.js";
import type { ArchilDisk } from "./workspace/archil-disk.js";
import { archilWorkspace } from "./workspace/archil.js";
import { stderrLog } from "./workspace/computer-intervals.js";
import { recordingsKey, serverKey } from "./workspace/paths.js";
import type { ProviderTell } from "./workspace/provider-error-words.js";
import { readOnlyWorkspace } from "./workspace/server-run-workspace.js";
import { type Workspace, WorkspaceError } from "./workspace/workspace.js";

/** The most a facts file is read: it is a few dozen bytes. */
const FACTS_MAX = 4096;

/** A recording's name as the recorder makes one: `<computer>.mp4`, `<computer>-2.mp4`, in a file name's characters. */
const RECORDING_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/;

/** What a facts file holds. */
type Facts = { readonly v: 1; readonly seconds: number; readonly created: number; readonly made: number };

const factsOf = (bytes: Uint8Array): Facts | undefined => {
  try {
    const read = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<Facts> | null;
    const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
    return read && read.v === 1 ? { v: 1, seconds: number(read.seconds), created: number(read.created), made: number(read.made) } : undefined;
  } catch {
    return undefined;
  }
};

/** Run `runId`'s recordings on the disk `disk()` answers, as its runner keeps them (RecordInput.keep): `listed` reads the
 *  files already there, `keep` puts one finished file and its facts there and removes it from this machine. The disk is
 *  asked for at the first call, never before: a run's own process holds a claim whose disk is its runner's and refuses
 *  to answer it, and the recorder runs where the computer is held, on the runner. `tell`: where Archil's own words go
 *  when a call fails (default: the runner's stderr, under the run). */
export function diskRecordings(disk: () => ArchilDisk, agentId: string, runId: string, tell?: ProviderTell, serverFiles = false): RecordingsKeep {
  let opened: ReturnType<typeof archilWorkspace> | undefined;
  const workspace = () => (opened ??= archilWorkspace(disk(), serverKey(recordingsKey(agentId, runId), serverFiles), { tell: tell ?? { runId, log: stderrLog } }));
  // The files there as this keep knows them, by name: its last listing, and each kept since. One keep serves every recording
  // of a claim, so a recording's cap counts the others' files as they leave this machine.
  const there = new Map<string, number>();
  return {
    listed: async () => {
      const files = (await listedOn(workspace())).map(({ name, size }) => ({ name, bytes: size }));
      for (const { name, bytes } of files) there.set(name, bytes);
      return files;
    },
    bytes: () => [...there.values()].reduce((sum, bytes) => sum + bytes, 0),
    keep: async (name, path) => {
      const facts: Facts = { v: 1, ...(await recordingFacts(path)) };
      const { size } = await stat(path);
      const store = workspace().syncStore();
      // The video first, then its facts: the server lists a file by its video, and reads one with no facts yet as 0 s.
      // In parts as it is read (a multipart upload above one part): a file up to the recorder's cap is never held whole.
      const put = await store.putStream!(name, size, createReadStream(path));
      if (!put.ok) throw new WorkspaceError("UNAVAILABLE", `recordings/${name} was not put on the run's disk: ${put.error.message}`);
      const wrote = await store.put(factsName(name), Buffer.from(JSON.stringify(facts)));
      if (!wrote.ok) throw new WorkspaceError("UNAVAILABLE", `recordings/${name}'s facts were not put on the run's disk: ${wrote.error.message}`);
      await unlink(path);
      // Counted there once it is no longer counted here.
      there.set(name, size);
    },
  };
}

/** The recordings files in `workspace`'s root, by name and size; none when the folder is not there. */
async function listedOn(workspace: Pick<Workspace, "list">): Promise<{ name: string; size: number }[]> {
  const entries = await workspace.list("").catch((error: unknown) => {
    if (error instanceof WorkspaceError && error.code === "NOT_FOUND") return [];
    throw error;
  });
  return entries.filter((entry) => entry.kind === "file" && RECORDING_NAME.test(entry.name)).map(({ name, size }) => ({ name, size }));
}

/** The recordings a run's runner kept on its disk, read through `workspace` (the run's recordings folder there, read-only),
 *  each with its facts file's length and times (0 where the facts file is not there or does not read). */
export async function keptRecordingsOn(workspace: Pick<Workspace, "list" | "read">): Promise<KeptRecording[]> {
  const files = await listedOn(workspace);
  return Promise.all(files.map(async ({ name, size }) => {
    const facts = await workspace.read(factsName(name), { length: FACTS_MAX }).then(factsOf, () => undefined);
    return { name, bytes: size, seconds: facts?.seconds ?? 0, created: facts?.created ?? 0, made: facts?.made ?? 0 };
  }));
}

/** How long the server keeps a run's kept recordings as it read them, so a console polling a run does not list its disk
 *  at each read; and how many runs' it keeps. */
export const KEPT_READ_MS = 3_000;
const KEPT_READS = 256;

/** The server's read of a run's kept recordings for its run view: none unless `records` says the run's computer records
 *  (so a run with no recorded computer never reaches its disk), else those in its recordings folder on its disk, opened
 *  by `open` (serverRecordingsWorkspace; null in Mode 1 or before the run has a disk), as last read within KEPT_READ_MS.
 *  A read that fails is none, on the server's `log`: the run's view never fails because its disk did not answer. */
export function keptRecordingsReader(records: (runId: string) => Promise<boolean>, open: (runId: string) => Promise<Pick<Workspace, "list" | "read"> | null>, log: (line: string) => void, now: () => number = Date.now): (runId: string) => Promise<KeptRecording[]> {
  const kept = new Map<string, { at: number; read: Promise<KeptRecording[]> }>();
  return async (runId) => {
    const held = kept.get(runId);
    if (held && now() - held.at < KEPT_READ_MS) return held.read;
    const read = (async () => {
      if (!(await records(runId))) return [];
      const workspace = await open(runId);
      return workspace ? keptRecordingsOn(workspace) : [];
    })().catch((error: unknown) => {
      log(`run ${runId}'s recordings on its disk could not be listed: ${(error as Error)?.message ?? error}`);
      kept.delete(runId);
      return [] as KeptRecording[];
    });
    kept.delete(runId);
    kept.set(runId, { at: now(), read });
    if (kept.size > KEPT_READS) kept.delete(kept.keys().next().value!);
    return read;
  };
}

/** A run's recordings as its files route serves them (recordings/<name>): each file from `local` (the folder on this
 *  machine, where a runner beside the server writes it) when it is there, else from `disk` (where a Mode 2 runner put it),
 *  read-only; a listing has both, this machine's over the disk's. Only recordings are there: a facts file, or any other
 *  name, is not found. Null when neither is. */
export function recordingsOnBoth(local: Workspace | null, disk: Workspace | null): Workspace | null {
  if (!disk) return local;
  const two = onlyRecordings(disk);
  if (!local) return readOnlyWorkspace(two);
  const one = onlyRecordings(local);
  const where = async (path: string): Promise<Reads> => ((await one.stat(path).catch(() => undefined)) ? one : two);
  return readOnlyWorkspace({
    // A file this machine's runner puts on the disk leaves here once it is there: one gone between the look and the read
    // (or between two reads of one stream) is read from the disk, where it is by then.
    read: async (path, range) => {
      if ((await where(path)) === two) return two.read(path, range);
      try {
        return await one.read(path, range);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "NOT_FOUND") return two.read(path, range);
        throw error;
      }
    },
    stat: async (path) => (await where(path)).stat(path),
    list: async (dir) => {
      const [here, there] = await Promise.all([one.list(dir).catch(() => []), two.list(dir)]);
      const names = new Set(here.map((entry) => entry.name));
      return [...here, ...there.filter((entry) => !names.has(entry.name))];
    },
    grep: (pattern, options) => two.grep(pattern, options),
  });
}

/** The calls a read-only Workspace passes through (readOnlyWorkspace). */
type Reads = Pick<Workspace, "read" | "list" | "stat" | "grep">;

/** `workspace`'s reads showing recordings only: a name that is not one reads as not there. */
function onlyRecordings(workspace: Workspace): Reads {
  const recording = (path: string) => RECORDING_NAME.test(path);
  return {
    read: async (path, range) => {
      if (!recording(path)) throw new WorkspaceError("NOT_FOUND", "not a recording", { path });
      return workspace.read(path, range);
    },
    stat: async (path) => (recording(path) ? workspace.stat(path) : undefined),
    list: async (dir) => (await workspace.list(dir)).filter((entry) => entry.kind === "file" && recording(entry.name)),
    grep: (pattern, options) => workspace.grep(pattern, options),
  };
}
