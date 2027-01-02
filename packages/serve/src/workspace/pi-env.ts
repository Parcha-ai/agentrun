// pi's file environment over a Workspace: pi's own read, write and edit tools, and its bash, run on a run's Workspace
// (a folder here, the owner's disk, or the folder inside a computer) without knowing which. One environment for every
// place, so a tool's arguments, output and words are pi's wherever the run's folder is.
//
// Paths. The model names the run's folder by `cwd`: the folder's own path on this machine with no computer, /workspace
// in one. A path is resolved against it (posix, no link followed: the port refuses links), and one that leaves it is
// refused as "outside the workspace", which fileTools names by the path the call gave ("../x: outside the workspace").
// `aliases` are other absolute names of the same folder a path may come by (a harness's own working directory, the
// folder's real path), taken as `cwd`. `~` and a `file:` URL are outside. A run that works on a machine's own disk has a
// second folder there, of its own files (`files`, machine-disk.ts): a path in it goes to that folder's Workspace.
//
// bash. A command runs as `bash -c <command>` (sh where there is no bash) through Workspace.exec, in the run's folder,
// with the environment it is given and nothing of this process's. Its output streams to pi as it comes; past pi's spill
// thresholds the whole output goes to .agentrun/output/<id> in the run's folder, which the model reads with read (and
// the run's end sweeps). A program a signal ended answers 128 + its number, as pi's own environment does.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { exitCodeOf } from "@parcha/agentrun-kernel/kernel";
import {
  type BinaryReader, err, ExecutionError, type ExecutionEnv, FileError, type FileErrorCode, type FileInfo, LineScanner, ok, type Result,
  type ShellExecOptions, type ShellExecResult, StreamDecoder,
} from "@earendil-works/pi-durable/env";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { forModelBlocks } from "../result.js";
import { OUTPUT_DIR } from "./attach.js";
import { editArguments } from "./edit-arguments.js";
import { portPath, relativePath, underAgents } from "./paths.js";
import { placed, type RunPlaces } from "./run-places.js";
import type { CommandEnv } from "../runner/operator-github.js";
import { noteLine, type Stat, type Workspace, WorkspaceError } from "./workspace.js";

/** The most names a read of a folder lists (fileAt). */
export const FOLDER_ENTRIES = 200;
/** Where a long bash output is spilled whole, in the run's folder. */
export { OUTPUT_DIR };
/** How much of a spill is held before it is appended to its file. */
const SPILL_FLUSH_BYTES = 1024 * 1024;
/** How much one step of a line scan reads. */
const SCAN_CHUNK = 1024 * 1024;
/** The largest file a reader reads whole at its first read (BinaryReader in piEnv): a text file pi shows, or an image
 *  it sends, is read whole anyway, and one read is one round trip where pi's ranged looks at it were several. */
const WHOLE_READ_BYTES = 1024 * 1024;

/** The refusal of a path outside the run's folder: pi's FileError, its message naming no path (fileTools names it by
 *  the path the call gave). */
export class OutsideWorkspace extends FileError {
  constructor(path: string) {
    super("permission_denied", "outside the workspace", path);
    this.name = "OutsideWorkspace";
  }
}
/** OutsideWorkspace, already named by the path the call gave. */
class GivenOutside extends OutsideWorkspace {
  constructor(given: string) {
    super(given);
    this.message = `${given}: outside the workspace`;
  }
}

export type PiEnvOptions = {
  /** The absolute name the model knows the run's folder by: its working directory. */
  readonly cwd: string;
  /** Other absolute names of the same folder, taken as `cwd`. */
  readonly aliases?: readonly string[];
  /** The folder of the run's own files where it is not `cwd` (machine-disk.ts), by its absolute name `at`: a path in it
   *  goes to `workspace`, and bash's long outputs are kept there. Absent: the run's folder is the one there is. */
  readonly files?: { readonly workspace: Workspace; readonly at: string };
  /** A run on its agent's one folder: `files` lies in what the computer mounts, and so may a path outside `cwd`
   *  (run-places.ts). The Workspace is then `places.root`. */
  readonly places?: RunPlaces;
  /** bash's whole environment: nothing of this process's is passed. */
  readonly env: Readonly<Record<string, string>>;
  /** Shell text bash runs before each command string (a bash policy's, bash-read-only.ts policyPrelude). */
  readonly prelude?: string;
  /** bash's deadline when a call names none, in seconds. */
  readonly defaultTimeoutS: number;
  /** Each command's network (a bash policy's on Archil's exec: run-tools.ts). */
  readonly network?: "deny";
  /** Each command's environment from `env`, asked as the command starts (a run's GitHub token from its operator:
   *  runner/operator-github.ts). None: `env` as it is. */
  readonly commandEnv?: CommandEnv;
};

const CODES: Partial<Record<WorkspaceError["code"], FileErrorCode>> = { NOT_FOUND: "not_found", REFUSED: "permission_denied", ESCAPE: "permission_denied", TOO_LARGE: "invalid", EXISTS: "invalid" };

let envs = 0;

/** Where a path is: the Workspace that holds it, its path there, and the model's absolute path of it. */
type Place = { readonly workspace: Workspace; readonly rel: string; readonly abs: string };

/** How a command ended, said beside why its folder was not saved: bash's exit code (128 + n for signal n). */
const endWords = (ran: NonNullable<WorkspaceError["ran"]>, timeoutS: number): string => {
  if (ran.timedOut) return `The command ran past its limit of ${timeoutS} seconds.`;
  const code = exitCodeOf({ exitCode: ran.code, signal: ran.signal, timedOut: false });
  return code === undefined ? "The command's exit code is not known." : `Command exited with code ${code}.`;
};

/** pi's ExecutionEnv over `workspace`, the run's folder named `options.cwd`. */
export function piEnv(workspace: Workspace, options: PiEnvOptions): ExecutionEnv {
  const id = `workspace-${++envs}`;
  const cwd = posix.resolve(options.cwd);
  const names = [cwd, ...(options.aliases ?? []).map((alias) => posix.resolve(alias))];

  const here = { workspace, at: cwd };
  /** Where the run's own files are: its folder, or the one apart from it. */
  const own = options.files === undefined ? here : { workspace: options.files.workspace, at: posix.resolve(options.files.at) };

  /** Where `path` is: the Workspace that holds it, its path there for the port, and the model's absolute path of it; or
   *  the refusal of one outside the run's folder and the folder of its own files. */
  const placeOf = (path: string): Result<Place, FileError> => {
    const { places } = options;
    if (places !== undefined) {
      const abs = placed(path, places, names.slice(1));
      if (abs === undefined) return err(new OutsideWorkspace(path));
      const holder = portPath(abs, [own.at]) === undefined ? { workspace, at: places.root } : own;
      // To a file tool the agent folder's .agents/ is the run's own: it reads the skills of the server's record there, and
      // writes none.
      const inAgents = portPath(abs, [places.cwd]);
      if (inAgents !== undefined && underAgents(inAgents)) return ok({ workspace: own.workspace, rel: relativePath(inAgents), abs });
      return ok({ workspace: holder.workspace, rel: relativePath(portPath(abs, [holder.at])!), abs });
    }
    const inHere = portPath(path, names);
    const { port, holder } = inHere === undefined && own !== here ? { port: portPath(path, [cwd, own.at]), holder: own } : { port: inHere, holder: here };
    if (port === undefined) return err(new OutsideWorkspace(path));
    try {
      const rel = relativePath(port);
      return ok({ workspace: holder.workspace, rel, abs: rel === "" ? holder.at : `${holder.at}/${rel}` });
    } catch {
      return err(new OutsideWorkspace(path));
    }
  };
  /** A port failure as pi's FileError, naming the path as the model named it. */
  const failure = (error: unknown, path: string): FileError => {
    if (error instanceof FileError) return error;
    if (error instanceof WorkspaceError) {
      if (error.code === "NOT_FOUND") return new FileError("not_found", `ENOENT: no such file or directory, open '${path}'`, path, error);
      if (error.code === "ESCAPE") return new FileError("permission_denied", `${path}: refused: a link is on the way to it, or it is one, and read, write and edit follow no link in this run's folder (bash can)`, path, error);
      return new FileError(CODES[error.code] ?? "unknown", `${path}: ${error.message}`, path, error);
    }
    return new FileError("unknown", `${path}: ${(error as Error)?.message ?? String(error)}`, path);
  };
  /** `use` on the place of `path`, its failure as pi's. */
  async function on<T>(path: string, use: (place: Place) => Promise<T>): Promise<Result<T, FileError>> {
    const place = placeOf(path);
    if (!place.ok) return place;
    try {
      return ok(await use(place.value));
    } catch (error) {
      return err(failure(error, place.value.abs));
    }
  }
  /** A file whole, its wait for other large reads (pieced.ts) ended by a stop of the tool call that asked. */
  const wholeRead = ({ workspace, rel }: Place, context: Context | undefined) => workspace.read(rel, context?.abortSignal ? { signal: context.abortSignal } : undefined);
  const infoOf = (stat: Stat, abs: string): FileInfo => ({
    name: posix.basename(abs), path: abs, kind: stat.kind === "dir" ? "directory" : stat.kind === "link" ? "symlink" : "file", size: stat.size, mtimeMs: stat.mtimeMs,
  });
  /** A folder a file tool was pointed at, refused as pi's with what is in it: the run's tools have no listing tool of
   *  their own, and bash may be off, so `read` of a folder (".") is how a model finds the files it was given. At most
   *  FOLDER_ENTRIES names, a folder's with a trailing "/"; a folder that can't be listed is refused in pi's words alone. */
  const folderRefusal = async ({ workspace, rel, abs }: Place): Promise<FileError> => {
    const words = `EISDIR: illegal operation on a directory, read '${abs}'`;
    let entries: string[];
    try {
      entries = (await workspace.list(rel)).map((entry) => (entry.kind === "dir" ? `${entry.name}/` : entry.name));
    } catch {
      return new FileError("is_directory", words, abs);
    }
    if (entries.length === 0) return new FileError("is_directory", `${words}. It is a folder, and it is empty.`, abs);
    const shown = entries.slice(0, FOLDER_ENTRIES);
    const more = entries.length > shown.length ? `\n…and ${entries.length - shown.length} more` : "";
    return new FileError("is_directory", `${words}. It is a folder; read opens a file in it by its path. Its ${entries.length} entries:\n${shown.join("\n")}${more}`, abs);
  };
  /** What is at `place`, a file to read: not there, a folder, a link or anything else is refused as pi's (a folder with
   *  its entries, folderRefusal). */
  const fileAt = async (place: Place): Promise<Stat> => {
    const { workspace, rel, abs } = place;
    if (rel === "") throw await folderRefusal(place);
    const stat = await workspace.stat(rel);
    if (stat === undefined) throw new FileError("not_found", `ENOENT: no such file or directory, open '${abs}'`, abs);
    if (stat.kind === "dir") throw await folderRefusal(place);
    if (stat.kind === "link") throw failure(new WorkspaceError("ESCAPE", "a link"), abs);
    if (stat.kind !== "file") throw new FileError("permission_denied", `${abs}: refused: it is not a regular file`, abs);
    return stat;
  };
  const unoffered = (name: string) => async (): Promise<Result<never, FileError>> =>
    err(new FileError("not_supported", `${name} is not offered here: the run's file tools read, write and edit, and bash runs commands`));

  /** A file read through one reader: what one read tool call opens. On a remote disk each Workspace call is a round
   *  trip, and pi's read looks at a file several times (its type, then its text, each in ranges), so the reader keeps
   *  what it has: its first info() is the stat it was opened with, and a file of at most WHOLE_READ_BYTES is read whole
   *  at its first read (one read bounded at that size, keep) and its ranges cut from that. Any later info() is a fresh stat and drops the kept bytes, so pi's
   *  re-read of a file that changed while it was read (read.ts: one retry) reads it anew. */
  const reader = (place: Place, opened: Stat): BinaryReader => {
    const { workspace, rel, abs } = place;
    let first: Stat | undefined = opened;
    let kept: Uint8Array | undefined;
    let size = opened.size;
    /** The file whole into `kept`, by one read bounded at WHOLE_READ_BYTES + 1: a file that grew past the bound since
     *  its stat (replaced by a bigger one) is read in ranges, as any file over the bound is, never fetched whole. */
    const keep = async (): Promise<void> => {
      if (kept !== undefined || size > WHOLE_READ_BYTES) return;
      const bytes = await workspace.read(rel, { offset: 0, length: WHOLE_READ_BYTES + 1 });
      if (bytes.length > WHOLE_READ_BYTES) size = bytes.length;
      else kept = bytes;
    };
    return {
    info: async () => {
      try {
        if (first !== undefined) {
          const stat = first;
          first = undefined;
          return ok(infoOf(stat, abs));
        }
        kept = undefined;
        const stat = await fileAt(place);
        size = stat.size;
        return ok(infoOf(stat, abs));
      } catch (error) {
        return err(failure(error, abs));
      }
    },
    read: async (offset, length) => {
      try {
        await keep();
        if (kept !== undefined) return ok(kept.subarray(Math.min(offset, kept.length), Math.min(offset + length, kept.length)));
        return ok(await workspace.read(rel, { offset, length }));
      } catch (error) {
        return err(failure(error, abs));
      }
    },
    scanLines: async ({ startLine, endLine }) => {
      try {
        const scanner = new LineScanner(startLine, endLine);
        await keep();
        for (let offset = 0; ;) {
          const chunk = kept !== undefined ? kept.subarray(Math.min(offset, kept.length), Math.min(offset + SCAN_CHUNK, kept.length)) : await workspace.read(rel, { offset, length: SCAN_CHUNK });
          if (chunk.length === 0) break;
          scanner.push(chunk);
          offset += chunk.length;
          if (chunk.length < SCAN_CHUNK) break;
        }
        return ok(scanner.finish());
      } catch (error) {
        return err(failure(error, abs));
      }
    },
    close: async () => {
      kept = undefined;
    },
    };
  };

  async function exec(command: string | readonly string[], given: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    const where = placeOf(given?.cwd ?? cwd);
    if (!where.ok) return err(new ExecutionError("spawn_error", `Working directory is outside the workspace: ${given?.cwd}\nCannot execute bash commands.`));
    const timeoutS = given?.timeout ?? options.defaultTimeoutS;
    const decoders = { stdout: new StreamDecoder(), stderr: new StreamDecoder() };
    let callbackError: ExecutionError | undefined;
    const emit = (text: string, stream: "stdout" | "stderr"): void => {
      if (text === "" || given?.onOutput === undefined || callbackError !== undefined) return;
      try {
        given.onOutput(text, context, { stream });
      } catch (error) {
        callbackError = new ExecutionError("callback_error", (error as Error)?.message ?? String(error), error as Error);
      }
    };
    // The spill: the output held until it passes pi's thresholds, then all of it appended to its file, in order.
    const spill = given?.spill;
    let seenBytes = 0;
    let seenNewlines = 0;
    let held: Buffer[] = [];
    let heldBytes = 0;
    let spillRel: string | undefined;
    let flushing: Promise<void> = Promise.resolve();
    let spillError: unknown;
    // Beside the log's path where a cut command's last append failed.
    const unsure = (): string => (spillError === undefined ? "" : " (may be incomplete)");
    const flush = (): void => {
      if (spillRel === undefined || heldBytes === 0) return;
      const data = Buffer.concat(held);
      held = [];
      heldBytes = 0;
      const to = spillRel;
      flushing = flushing.then(() => own.workspace.append(to, data)).catch((error: unknown) => { spillError ??= error; });
    };
    const keep = (chunk: Uint8Array): void => {
      if (spill === undefined || chunk.length === 0) return;
      held.push(Buffer.from(chunk));
      heldBytes += chunk.length;
      if (spillRel === undefined) {
        seenBytes += chunk.length;
        for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a, at + 1)) seenNewlines++;
        const lines = seenNewlines + (chunk[chunk.length - 1] === 0x0a ? 0 : 1);
        if (seenBytes <= spill.afterBytes && lines <= spill.afterLines) return;
        spillRel = `${OUTPUT_DIR}/${randomBytes(8).toString("hex")}.log`;
      }
      if (heldBytes >= SPILL_FLUSH_BYTES) flush();
    };
    // The command's environment, asked once as it starts (a fallback to sh runs with the same).
    const fixed = { ...options.env, ...(given?.env ?? {}) };
    const env = options.commandEnv ? await options.commandEnv(fixed) : fixed;
    const run = (argv: readonly string[]) => where.value.workspace.exec(argv, {
      cwd: where.value.rel, env, timeoutMs: Math.max(1, Math.round(timeoutS * 1000)), maxOutput: 0,
      ...(context.abortSignal ? { signal: context.abortSignal } : {}), ...(options.network ? { network: options.network } : {}),
      onOutput: ({ stream, data }) => {
        emit(decoders[stream].decode(data), stream);
        keep(data);
      },
    });
    // Merge at the shell so writes stay ordered. Keep the prefix on the same line for shell diagnostics.
    const line = typeof command === "string" ? `${options.prelude ?? ""}exec 2>&1; ${command}` : undefined;
    const argvs = line !== undefined ? [["bash", "-c", line], ["sh", "-c", line]] : [[...command]];
    let ran: Awaited<ReturnType<typeof run>> | undefined;
    // What the stream decoders still hold, and what was lost on the way, after the output.
    const outputEnd = (result: Awaited<ReturnType<typeof run>>): void => {
      emit(decoders.stdout.decode(), "stdout");
      emit(decoders.stderr.decode(), "stderr");
      // Said in the log too, which else reads as the whole output.
      if (result.lost !== undefined) {
        const said = noteLine(`${result.lost} bytes of this command's output were lost: it wrote faster than they could be read. Send the output to a file to keep all of it.`);
        emit(said, "stderr");
        keep(Buffer.from(said));
      }
      if (result.note !== undefined) emit(noteLine(result.note), "stderr");
    };
    try {
      for (const argv of argvs) {
        try {
          ran = await run(argv);
          break;
        } catch (error) {
          // Only a program that was not found: a command that ran and whose save failed is never run again.
          if (!(error instanceof WorkspaceError && error.code === "NOT_FOUND" && error.ran === undefined && argv !== argvs.at(-1))) throw error;
        }
      }
    } catch (error) {
      // A command whose folder was not saved: its output went to onOutput as any command's does, and the failure's words
      // say how it ended. pi puts them after the output, where no cut of a long one reaches (bash's keeps its end).
      const unsaved = error instanceof WorkspaceError ? error.ran : undefined;
      if (unsaved !== undefined) outputEnd(unsaved);
      flush();
      await flushing;
      if (context.abortSignal?.aborted) {
        const aborted = new ExecutionError("aborted", "aborted");
        if (spillRel !== undefined) aborted.spillPath = `${own.at}/${spillRel}${unsure()}`;
        return err(aborted);
      }
      const words = (error as Error)?.message ?? String(error);
      const failed = new ExecutionError("spawn_error", unsaved === undefined ? words : `${words}\n${endWords(unsaved, timeoutS)}`, error as Error);
      if (unsaved !== undefined && spillRel !== undefined) failed.spillPath = `${own.at}/${spillRel}${unsure()}`;
      return err(failed);
    }
    outputEnd(ran!);
    flush();
    await flushing;
    if (callbackError) return err(callbackError);
    const spillPath = spillRel === undefined ? undefined : `${own.at}/${spillRel}`;
    if (ran!.timedOut) {
      const timedOut = new ExecutionError("timeout", `timeout:${given?.timeout}`);
      if (spillPath !== undefined) timedOut.spillPath = `${spillPath}${unsure()}`;
      return err(timedOut);
    }
    if (spillError !== undefined) return err(new ExecutionError("unknown", `Failed to preserve complete shell output: ${(spillError as Error)?.message ?? String(spillError)}`, spillError as Error));
    // The kernel's one rule: the code, or 128 + n for signal n; 1 when neither is known, as pi's own environment says.
    const exitCode = exitCodeOf({ exitCode: ran!.code, signal: ran!.signal, timedOut: ran!.timedOut }) ?? 1;
    return ok({ exitCode, ...(spillPath === undefined ? {} : { spillPath }) });
  }

  return {
    id,
    cwd,
    absolutePath: async (path) => {
      const place = placeOf(path);
      return place.ok ? ok(place.value.abs) : place;
    },
    joinPath: async (parts) => ok(posix.join(...parts)),
    // The mutation queue then keys a file by its absolute path: the port follows no link, so that is the file.
    canonicalPath: unoffered("canonicalPath"),
    exists: async (path) => {
      const found = await on(path, async ({ workspace, rel }) => (await workspace.stat(rel)) !== undefined);
      // A path refused is there: the operation that follows says why.
      return found.ok ? found : found.error instanceof OutsideWorkspace ? found : ok(true);
    },
    fileInfo: (path) => on(path, async ({ workspace, rel, abs }) => {
      const stat = await workspace.stat(rel);
      if (stat === undefined) throw new FileError("not_found", `ENOENT: no such file or directory, open '${abs}'`, abs);
      return infoOf(stat, abs);
    }),
    readTextFile: (path, context) => on(path, async (place) => {
      await fileAt(place);
      return Buffer.from(await wholeRead(place, context)).toString("utf8");
    }),
    readBinaryFile: (path, context) => on(path, async (place) => {
      await fileAt(place);
      return wholeRead(place, context);
    }),
    openBinaryReader: (path) => on(path, async (place) => reader(place, await fileAt(place))),
    openTextLineReader: unoffered("openTextLineReader"),
    readTextLines: unoffered("readTextLines"),
    writeFile: (path, content) => on(path, async ({ workspace, rel, abs }) => {
      if (rel === "") throw new FileError("is_directory", `${abs}: is the run's folder, not a file`, abs);
      await workspace.write(rel, content);
    }),
    appendFile: (path, content) => on(path, ({ workspace, rel }) => workspace.append(rel, content)),
    createDir: (path) => on(path, ({ workspace, rel }) => workspace.mkdir(rel)),
    remove: (path, options) => on(path, ({ workspace, rel }) => workspace.remove(rel, { ...(options?.recursive ? { recursive: true } : {}), ...(options?.force ? { force: true } : {}) })),
    listDir: (path) => on(path, async ({ workspace, rel, abs }) => (await workspace.list(rel)).map((entry) => ({
      name: entry.name, path: posix.join(abs, entry.name), kind: entry.kind === "dir" ? "directory" as const : "file" as const, size: entry.size, mtimeMs: 0,
    }))),
    truncateFile: unoffered("truncateFile"),
    flushFile: unoffered("flushFile"),
    flushDir: unoffered("flushDir"),
    renameFile: unoffered("renameFile"),
    openDirReader: unoffered("openDirReader"),
    watch: unoffered("watch"),
    createTempDir: unoffered("createTempDir"),
    createTempFile: unoffered("createTempFile"),
    exec,
    cleanup: async () => undefined,
  };
}

/** The image types read opens anywhere in a computer, by extension; the bytes must say the same (imageTypeOf). */
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** The largest image read hands the model, in bytes: 3.75 MiB, whose base64 is the 5 MiB the strictest platform a
 *  harness sends images to takes (the claude-agent adapter's CLAUDE_AGENT_MAX_IMAGE_BYTES, Amazon Bedrock's). */
export const READ_IMAGE_MAX_BYTES = 3_932_160;
/** The computer's side of an image read: at most `$2` bytes of `$1`. A file over the bound never leaves the computer
 *  whole: the server holds one byte past it at most, and refuses it. */
const READ_IMAGE_SCRIPT = '[ -f "$1" ] && [ -r "$1" ] || exit 6; head -c "$2" -- "$1"';
/** The image type the bytes say they are, or undefined: the magic bytes of PNG, JPEG, GIF and WebP. */
function imageTypeOf(bytes: Uint8Array): string | undefined {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}
/** A path read may open as an image anywhere in a computer: an absolute path (not `~`, not a URL) whose extension is an
 *  image's. */
const imagePath = (path: string): boolean => path.startsWith("/") && !path.startsWith("//") && IMAGE_EXTENSIONS[posix.extname(path).slice(1).toLowerCase()] !== undefined;

/**
 * pi's read (from fileTools), which in a computer also opens an image at any path there, such as one rendered to /tmp:
 * read through the computer itself (Workspace.exec, the attached workspace's), never on this machine, and only when the
 * bytes are an image's; anything else outside the run's folder is refused as before. `names` are the folder's names
 * (portPath), `env` the shell environment the read runs with. Only for a run with a computer: with none, a path outside
 * the folder is this machine's, and read never opens it.
 */
export function readAnywhereInComputer(read: ToolRegistration, workspace: Workspace, names: readonly string[], env: Readonly<Record<string, string>>): ToolRegistration {
  return {
    ...read,
    async execute(args, api, context) {
      const path = (args as { path?: unknown } | null)?.path;
      if (typeof path !== "string" || !imagePath(path) || portPath(path, names) !== undefined) return read.execute(args, api, context);
      const ran = await workspace.exec(["sh", "-c", READ_IMAGE_SCRIPT, "agentrun-read-image", path, String(READ_IMAGE_MAX_BYTES + 1)], {
        env, timeoutMs: 30_000, maxOutput: READ_IMAGE_MAX_BYTES + 1, ...(context.abortSignal ? { signal: context.abortSignal } : {}),
      }).catch(() => undefined);
      // Said as what it is: a path the computer could not read (no such file, no permission), or bytes that are no image's.
      if (!ran || ran.code !== 0) throw new Error(`${path} could not be read in the box`);
      const bytes = ran.stdout;
      const mimeType = imageTypeOf(bytes);
      if (!mimeType) throw new Error(`${path} is not an image`);
      if (bytes.byteLength > READ_IMAGE_MAX_BYTES) throw new Error(`${path} is an image over read's ${READ_IMAGE_MAX_BYTES} bytes: scale it down first (for example with ffmpeg in bash).`);
      // A line naming it, then the image: an answer is never an empty text, on pi or on another harness.
      return forModelBlocks([{ type: "text", text: `${path}: ${mimeType}, ${bytes.byteLength} bytes` }, { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType }]);
    },
  };
}

/** A failed call's error with what the environment said, where pi's message gives only its code (edit's "Error code:
 *  permission_denied."), so the model reads why and what it can do. */
const withCause = (error: unknown): unknown => {
  const cause = (error as { cause?: unknown } | null)?.cause;
  return error instanceof Error && cause instanceof FileError && !(cause instanceof OutsideWorkspace) && !error.message.includes(cause.message) ? new Error(`${error.message} ${cause.message}`, { cause }) : error;
};

/** pi's bash, as pi ships it: the kernel's registry bounds its timeout and says so. */
export function bashTool(): ToolRegistration {
  const bash = (CodingTools.tools ?? []).find((tool) => tool.name === "bash");
  if (bash === undefined) throw new Error("pi's coding tools carry no bash");
  return bash;
}

/** An edit call's arguments as pi's edit takes them: its replacements under pi's names (edit-arguments.ts), then pi's own
 *  repair. Every harness's call gets it: the executors' and, before pi checks them against the schema, pi's own. */
export function preparedEdit(args: unknown): unknown {
  const given = editArguments(args);
  const edit = ((CodingTools.tools ?? []) as readonly ToolRegistration[]).find((tool) => tool.name === "edit");
  return edit?.prepareArguments ? edit.prepareArguments(given) : given;
}

/** pi's read, write and edit, each refusal of a path outside the run's folder named by the path the call gave, as it
 *  gave it ("../../.token: outside the workspace"), and nothing else of a tool changed but read's replay: safe, as it
 *  always was (a read changes nothing, so a call a crash cut off runs again), and edit's repair of its arguments, which
 *  takes the names other edit tools give a replacement too (edit-arguments.ts). */
export function fileTools(): ToolRegistration[] {
  return ((CodingTools.tools ?? []) as readonly ToolRegistration[]).filter((tool) => tool.name !== "bash").map((tool): ToolRegistration => ({
    ...tool,
    ...(tool.name === "read" ? { replay: "safe" as const } : {}),
    ...(tool.name === "edit" ? { prepareArguments: (args: unknown) => preparedEdit(args) as never } : {}),
    async execute(args, api, context) {
      try {
        return await tool.execute(args, api, context);
      } catch (error) {
        const given = (args as { path?: unknown } | undefined)?.path;
        if (!(error instanceof OutsideWorkspace) || error instanceof GivenOutside || typeof given !== "string" || given === "") throw withCause(error);
        throw new GivenOutside(given);
      }
    },
  }));
}
