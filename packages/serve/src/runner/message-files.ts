// The files a message names (POST /runs/{run_id}/messages `file_ids`), put into the run's inputs/ before the message
// reaches its agent. The server checked them as a start's are and wrote their ids on the message's row; the runner reads
// them, in both of the server's storage modes, and only by such a row of the run it holds: a run's own process asks for a
// file by the row's id and the file's place in it, never by a file's id. The bytes go through the run's own Workspace
// (RunTools.filed), so a folder its computer mounts takes them too.
//
// Each message's files go in a folder of their own, inputs/<message id>/, emptied first: a row left untaken is delivered
// again by a later claim, and its files then land where they were, never beside themselves under a second name.
import { ApiError } from "../errors.js";
import { filesLine, UNREAD_FILES } from "../run-manifest.js";
import { dayToSay, personDayOf, withPersonDay } from "../person-day.js";
import type { Command, Store } from "../store/index.js";
import { type StepMarks, stepNow } from "../step-marks.js";
import { CONTENT_PIECE, copyFilesInto, INPUTS_DIR, UPLOADS_DIR, type UploadedFile, Uploads, uploadTestHooks } from "../uploads.js";
import { archilUploads, type ArchilUploadsOptions } from "../uploads-archil.js";
import { ID } from "../validate.js";
import { toldPath, type Workspace } from "../workspace/index.js";
import { join } from "node:path";
import { held } from "./held.js";
import { copyIn } from "./machine-files.js";

/** What the server answers for a message's files: the files or bytes, or why not in words for the person. A value, never
 *  a throw: an error loses its class on its way to a run's own process, which could then not tell words written for a
 *  person from a system error's, whose text names a path of the server. */
export type Answered<T> = { readonly value: T } | { readonly refused: string };

/** The files of one of the run's messages, by its row's id. */
export interface MessageFiles {
  list(commandId: number): Promise<Answered<readonly UploadedFile[]>>;
  /** At most CONTENT_PIECE bytes of the row's file `index`, from `offset`. */
  read(commandId: number, index: number, offset: number): Promise<Answered<Uint8Array>>;
}

type Log = (line: string) => void;
/** A reason written here for the person who sent the message. */
class NotPlaced extends Error {}
/** `error` as the person reads it: this module's own words, a file's that is not there, or a check's of the ids. Any
 *  other goes to the server's log alone, an ApiError too: one of the uploads disk's carries a system error's text. */
function wordsOf(error: unknown, log: Log): string {
  if (error instanceof NotPlaced || (error instanceof ApiError && error.code === "not_found")) return error.message;
  if (error instanceof ApiError && error.extra.fields?.length) return error.extra.fields.map((issue) => issue.message).join("; ");
  log(`a message's files could not be read or written: ${error instanceof Error ? error.message : String(error)}`);
  return "the server could not read or write them";
}

/** The ids a message's row names, none for any other row. */
export function messageFileIds(command: Pick<Command, "kind" | "body">): readonly string[] {
  if (command.kind !== "steer" && command.kind !== "deny") return [];
  const ids = (command.body as { file_ids?: unknown } | null)?.file_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** `command` as the agent is to read it as it is handed over: with the day it was for the person who wrote it where that has
 *  to be said (person-day.ts dayToSay, with the run's days), which is then no longer beside its words: a command handed on
 *  twice says it once. */
export function sayPersonDay(command: Command, runs: readonly string[] | undefined): Command {
  const { person_day: stored, person_day_changed: changed, ...body } = (command.body ?? {}) as Record<string, unknown>;
  const day = command.kind === "steer" || command.kind === "deny" ? personDayOf(stored) : undefined;
  if (day === undefined) return command;
  const field = command.kind === "deny" ? "note" : "text";
  return { ...command, body: { ...body, [field]: withPersonDay(String(body[field] ?? ""), dayToSay(day, runs, changed === true)) } } as Command;
}

type Control = NonNullable<ArchilUploadsOptions["control"]>;
type Deps = { readonly store: Store; readonly data: string; readonly sealKey?: Buffer | undefined; readonly env?: NodeJS.ProcessEnv | undefined; readonly makeArchilDisk?: Control["makeDisk"]; readonly mountControl?: Omit<Control, "makeDisk"> };

/** Run `runId`'s, read by its runner. */
export function runnerMessageFiles(deps: Deps, runId: string, log: Log): MessageFiles {
  const answered = async <T>(work: () => Promise<T>): Promise<Answered<T>> => {
    try {
      return { value: await work() };
    } catch (error) {
      return { refused: wordsOf(error, log) };
    }
  };
  const remote = archilUploads({ store: deps.store, sealKey: deps.sealKey, env: deps.env ?? {}, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } });
  const uploads = async () => (await remote.here(false)) ?? new Uploads(join(deps.data, UPLOADS_DIR));
  let last: { readonly id: number; readonly files: Promise<readonly UploadedFile[]> } | undefined;
  const list = (commandId: number): Promise<readonly UploadedFile[]> => {
    if (last?.id === commandId) return last.files;
    const files = (async () => {
      const row = (await deps.store.commands(runId, commandId - 1)).find((one) => one.id === commandId);
      return row ? (await uploads()).readyFiles(messageFileIds(row)) : [];
    })();
    last = { id: commandId, files };
    files.catch(() => (last = undefined));
    return files;
  };
  return {
    list: (commandId) => answered(() => list(commandId)),
    read: (commandId, index, offset) => answered(async () => {
      const file = (await list(commandId))[index];
      if (!file) throw new NotPlaced("the message names no such file");
      return (await uploads()).piece(file, offset, CONTENT_PIECE);
    }),
  };
}

/** runnerMessageFiles where the claim is held: a runner's own (its seal key), else, in a run's own process, its runner's. */
export function messageFilesWhereHeld(deps: Deps, runId: string, log: Log): MessageFiles {
  const at = deps.sealKey ? undefined : held();
  return at ? { list: (id) => at.messageFiles(id), read: (id, index, offset) => at.messageFile(id, index, offset) } : runnerMessageFiles(deps, runId, log);
}

/** How long a message's files may take to copy before the message is refused, since the messages after it wait. A choice,
 *  not a measure: the most a message may bring (MAX_FILES_PER_RUN files of the largest size) may not fit on a slow disk,
 *  and is then refused. */
export const MESSAGE_FILES_MS = 120_000;

/** A message's files that could not be put there, in words for its sender. `clear`: its folder removed, for a message
 *  refused for good on a run that goes on, by the copy that emptied that folder alone, and once that copy has let go of it
 *  (one that hangs for good leaves what it wrote). Never waited on. `goesOn` is asked right before: a later claim may have
 *  put the files there again, and a computer let go must not be woken for it. */
export class NotDelivered extends Error {
  constructor(message: string, readonly clear: (goesOn: () => boolean) => void) {
    super(message);
  }
}

/** `workspace` as a copy may use it: once `over` is aborted every call is refused before it is made, so a copy left behind
 *  asks nothing more of it, whichever of its waits ends late. */
const whileCopying = (workspace: Workspace, over: AbortSignal): Workspace => new Proxy(workspace, {
  get(on, name) {
    const own: unknown = Reflect.get(on, name, on);
    if (typeof own !== "function") return own;
    return (...given: unknown[]): unknown => {
      over.throwIfAborted();
      return Reflect.apply(own, on, given);
    };
  },
});

/** Puts `command`'s files into `workspace` and answers the command as the agent is to read it: its words, then where its
 *  files are, as a run's first message names its own (run-manifest.ts). Throws NotDelivered when one cannot be put there,
 *  and when the copy takes longer than MESSAGE_FILES_MS. `stopped` ends it at once: the rows after this one wait for it, so
 *  a read or write that hangs is left behind, never waited on. `readable` false: the agent has no tool that
 *  reads files (opensFiles). `machine`: the run's own files on the machine it works on (machine-files.ts), where the agent
 *  finds them: put there too, and how long that took is said (`mark`). */
export async function placeMessageFiles(from: MessageFiles, workspace: Workspace, command: Command, readable: boolean, log: Log, stopped?: AbortSignal, machine?: { readonly files: Workspace; readonly mark: StepMarks }): Promise<Command> {
  const given = <T>(answer: Answered<T>): T => {
    if ("refused" in answer) throw new NotPlaced(answer.refused);
    return answer.value;
  };
  const body = command.body as Record<string, unknown>;
  const messageId = body.message_id;
  if (typeof messageId !== "string" || !ID.test(messageId)) throw new Error("the message has no id to keep its files under");
  const dir = `${INPUTS_DIR}/${messageId}`;
  const limitMs = uploadTestHooks.messageFilesMs ?? MESSAGE_FILES_MS;
  const over = new AbortController();
  const stop = () => over.abort(new NotPlaced("the run was stopped"));
  const timer = setTimeout(() => over.abort(new NotPlaced(`it took longer than ${limitMs / 1000} s`)), limitMs);
  stopped?.addEventListener("abort", stop, { once: true });
  if (stopped?.aborted) stop();
  const into = whileCopying(workspace, over.signal);
  let emptied = false;
  const copy = async (): Promise<Command> => {
    const files = given(await from.list(command.id));
    await into.remove(dir, { recursive: true, force: true });
    emptied = true;
    const placed = await copyFilesInto(into, files, async (file) => {
      const index = files.indexOf(file);
      const pieces: Uint8Array[] = [];
      for (let at = 0; at < file.size_bytes; ) {
        over.signal.throwIfAborted();
        const piece = given(await from.read(command.id, index, at));
        if (!piece.length) throw new NotPlaced(`${file.path} ended at ${at} of its ${file.size_bytes} bytes`);
        pieces.push(piece);
        at += piece.length;
      }
      return Buffer.concat(pieces);
    }, { dir, signal: over.signal });
    if (machine) {
      const began = stepNow();
      machine.mark("computer.copy_in", began, await copyIn(into, whileCopying(machine.files, over.signal), { under: dir, signal: over.signal }));
    }
    const line = filesLine(readable ? "Files for this message" : UNREAD_FILES, files.map((file, i) => ({ path: toldPath(machine?.files ?? workspace, placed[i]!), size: file.size_bytes })))!;
    const field = command.kind === "deny" ? "note" : "text";
    return { ...command, body: { ...body, [field]: `${String(body[field] ?? "")}\n\n${line}` } } as Command;
  };
  let copying: Promise<unknown> = Promise.resolve();
  try {
    over.signal.throwIfAborted();
    const copied = copy();
    copying = copied.catch(() => undefined);
    return await Promise.race([copied, new Promise<never>((_, reject) => over.signal.addEventListener("abort", () => reject(over.signal.reason), { once: true }))]);
  } catch (error) {
    throw new NotDelivered(`The message was not delivered: its files could not be copied into the run's workspace: ${wordsOf(error, log)}`, (goesOn) => {
      void copying.then(async () => {
        for (const each of machine ? [workspace, machine.files] : [workspace]) if (emptied && goesOn()) await each.remove(dir, { recursive: true, force: true });
      }).catch((failure: unknown) => log(`a refused message's files could not be removed: ${failure instanceof Error ? failure.message : String(failure)}`));
    });
  } finally {
    clearTimeout(timer);
    stopped?.removeEventListener("abort", stop);
  }
}
