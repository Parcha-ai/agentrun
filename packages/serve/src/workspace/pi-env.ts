// pi's file environment over a Workspace: pi's own read, write and edit tools, and its bash, run on a run's Workspace
// (a folder here, the owner's disk, or the folder inside a computer) without knowing which. One environment for every
// place, so a tool's arguments, output and words are pi's wherever the run's folder is.
//
// Paths. The model names the run's folder by `cwd`: the folder's own path on this machine with no computer, /workspace
// in one. A path is resolved against it (posix, no link followed: the port refuses links), and one that leaves it is
// refused as "outside the workspace", which fileTools names by the path the call gave ("../x: outside the workspace").
// `aliases` are other absolute names of the same folder a path may come by (a harness's own working directory, the
// folder's real path), taken as `cwd`. `~` and a `file:` URL are outside.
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
import { piToolPath, portPath, relativePath } from "./paths.js";
import type { CommandEnv } from "../runner/operator-github.js";
import { type Stat, type Workspace, WorkspaceError } from "./workspace.js";

/** The most names a read of a folder lists (fileAt). */
export const FOLDER_ENTRIES = 200;
/** Where a long bash output is spilled whole, in the run's folder. */
export const OUTPUT_DIR = ".agentrun/output";
/** How much of a spill is held before it is appended to its file. */
const SPILL_FLUSH_BYTES = 1024 * 1024;
/** The most of a spill an append before the last holds back for the next (spillCut). */
export const SPILL_CARRY_BYTES = 64 * 1024;

const isBlank = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

/** The spellings of each held value a spill's cut looks for the start of, blanks taken out (the redactor finds a value
 *  split by blanks too, and a value may hold blanks itself): as written, JSON-escaped, percent-encoded, hex in either
 *  case, base64 and base64url. */
export function spillForms(values: readonly string[]): Uint8Array[] {
  const forms: Uint8Array[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value === "") continue;
    const bytes = Buffer.from(value, "utf8");
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), bytes.toString("hex"), bytes.toString("hex").toUpperCase(), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url")]) {
      const stripped = Buffer.from(form.replace(/[ \t\r\n]/g, ""), "utf8");
      if (stripped.length > 0) forms.push(stripped);
    }
  }
  return forms;
}

/** Whether `data` from `at` to its end, blanks skipped, is a proper start of `form` (blanks already out of it). */
function startsForm(data: Uint8Array, at: number, form: Uint8Array): boolean {
  let k = 0;
  for (let j = at; j < data.length; j++) {
    if (isBlank(data[j])) continue;
    if (k >= form.length || data[j] !== form[k]) return false;
    k++;
  }
  return k > 0 && k < form.length;
}

/** `at` moved back to the start of the UTF-8 character it falls in, so neither append holds part of one. */
function utf8Start(data: Uint8Array, at: number): number {
  let cut = at;
  while (cut > 0 && cut < data.length && ((data[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return cut;
}

/** Where an append of `data` before the last ends, the rest carried to the next (at most SPILL_CARRY_BYTES):
 *  - at the earliest place within the carry from which what follows is the start of a held value, in any of its
 *    spellings (spillForms; blanks skipped), so a value split across the flush goes whole in the next append, which the
 *    Workspace cuts, and never leaves its start on the disk;
 *  - else just after the last blank within the carry; else the carry's length from the end;
 *  - always at the start of a UTF-8 character: an append that ends inside one would read as binary, which the Workspace
 *    refuses where it holds a held value instead of cutting it. */
export function spillCut(data: Uint8Array, forms: readonly Uint8Array[] = []): number {
  const floor = Math.max(0, data.length - SPILL_CARRY_BYTES);
  const placed = (at: number): number => utf8Start(data, outsideMatches(data, at, forms, floor));
  for (let at = floor; at < data.length; at++) {
    if (isBlank(data[at])) continue;
    for (const form of forms) if (data[at] === form[0] && startsForm(data, at, form)) return placed(at);
  }
  for (let at = data.length - 1; at >= floor; at--) if (isBlank(data[at])) return placed(at + 1);
  return placed(floor);
}

/** Where `data` ends from `at` on (blanks skipped) a whole `form`: the index past its last byte, or -1. */
function wholeFormEnd(data: Uint8Array, at: number, form: Uint8Array): number {
  let k = 0;
  for (let j = at; j < data.length; j++) {
    if (k === form.length) return j;
    if (isBlank(data[j])) continue;
    if (data[j] !== form[k]) return -1;
    k++;
  }
  return k === form.length ? data.length : -1;
}

/** `cut` moved back to the start of any whole held value (in any of its spellings, blanks skipped) it falls inside, again
 *  until it falls inside none, never below `floor`: a cut never splits a value that is whole in the append, which the
 *  Workspace would then see in neither part. One value's whole spelling can end where another's start begins. */
function outsideMatches(data: Uint8Array, cut: number, forms: readonly Uint8Array[], floor: number): number {
  let at = cut;
  for (let moved = true; moved && at > floor;) {
    moved = false;
    for (let start = floor; start < at && !moved; start++) {
      if (isBlank(data[start])) continue;
      for (const form of forms) {
        if (data[start] !== form[0]) continue;
        if (wholeFormEnd(data, start, form) > at) {
          at = start;
          moved = true;
          break;
        }
      }
    }
  }
  return at;
}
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
  /** The values the run's redactor holds, read at each spill append (spillCut): where a split one starts, the append
   *  stops, so the next carries it whole. None: the cut falls at a blank. */
  readonly held?: () => readonly string[];
};

const CODES: Partial<Record<WorkspaceError["code"], FileErrorCode>> = { NOT_FOUND: "not_found", REFUSED: "permission_denied", ESCAPE: "permission_denied", TOO_LARGE: "invalid", EXISTS: "invalid" };

let envs = 0;

/** pi's ExecutionEnv over `workspace`, the run's folder named `options.cwd`. */
export function piEnv(workspace: Workspace, options: PiEnvOptions): ExecutionEnv {
  const id = `workspace-${++envs}`;
  const cwd = posix.resolve(options.cwd);
  const names = [cwd, ...(options.aliases ?? []).map((alias) => posix.resolve(alias))];

  /** `path` relative to the run's folder, for the port, or the refusal of one outside it. */
  const relative = (path: string): Result<string, FileError> => {
    const port = portPath(path, names);
    if (port === undefined) return err(new OutsideWorkspace(path));
    try {
      return ok(relativePath(port));
    } catch {
      return err(new OutsideWorkspace(path));
    }
  };
  /** `path` as the model's absolute path (under `cwd`), or the refusal of one outside the run's folder. */
  const absolute = (path: string): Result<string, FileError> => {
    const rel = relative(path);
    return rel.ok ? ok(rel.value === "" ? cwd : `${cwd}/${rel.value}`) : rel;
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
  /** `use` on the port's path of `path`, its failure as pi's. */
  async function on<T>(path: string, use: (rel: string, abs: string) => Promise<T>): Promise<Result<T, FileError>> {
    const abs = absolute(path);
    if (!abs.ok) return abs;
    const rel = relative(abs.value);
    if (!rel.ok) return rel;
    try {
      return ok(await use(rel.value, abs.value));
    } catch (error) {
      return err(failure(error, abs.value));
    }
  }
  const infoOf = (stat: Stat, abs: string): FileInfo => ({
    name: posix.basename(abs), path: abs, kind: stat.kind === "dir" ? "directory" : stat.kind === "link" ? "symlink" : "file", size: stat.size, mtimeMs: stat.mtimeMs,
  });
  /** A folder a file tool was pointed at, refused as pi's with what is in it: the run's tools have no listing tool of
   *  their own, and bash may be off, so `read` of a folder (".") is how a model finds the files it was given. At most
   *  FOLDER_ENTRIES names, a folder's with a trailing "/"; a folder that can't be listed is refused in pi's words alone. */
  const folderRefusal = async (rel: string, abs: string): Promise<FileError> => {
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
  /** What is at `rel`, a file to read: not there, a folder, a link or anything else is refused as pi's (a folder with
   *  its entries, folderRefusal). */
  const fileAt = async (rel: string, abs: string): Promise<Stat> => {
    if (rel === "") throw await folderRefusal(rel, abs);
    const stat = await workspace.stat(rel);
    if (stat === undefined) throw new FileError("not_found", `ENOENT: no such file or directory, open '${abs}'`, abs);
    if (stat.kind === "dir") throw await folderRefusal(rel, abs);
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
  const reader = (rel: string, abs: string, opened: Stat): BinaryReader => {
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
        const stat = await fileAt(rel, abs);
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
    const where = relative(given?.cwd ?? cwd);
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
    /** The held output appended to the spill: all of it at the end (`last`), else up to spillCut, the rest held. */
    const flush = (last = true): void => {
      if (spillRel === undefined || heldBytes === 0) return;
      const whole = Buffer.concat(held);
      const end = last ? whole.length : spillCut(whole, spillForms(options.held?.() ?? []));
      const data = whole.subarray(0, end);
      held = end < whole.length ? [whole.subarray(end)] : [];
      heldBytes = whole.length - end;
      if (data.length === 0) return;
      const to = spillRel;
      flushing = flushing.then(() => workspace.append(to, data)).catch((error: unknown) => { spillError ??= error; });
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
      if (heldBytes >= SPILL_FLUSH_BYTES) flush(false);
    };
    // The command's environment, asked once as it starts (a fallback to sh runs with the same).
    const fixed = { ...options.env, ...(given?.env ?? {}) };
    const env = options.commandEnv ? await options.commandEnv(fixed) : fixed;
    const run = (argv: readonly string[]) => workspace.exec(argv, {
      cwd: where.value, env, timeoutMs: Math.max(1, Math.round(timeoutS * 1000)), maxOutput: 0,
      ...(context.abortSignal ? { signal: context.abortSignal } : {}), ...(options.network ? { network: options.network } : {}),
      onOutput: ({ stream, data }) => {
        emit(decoders[stream].decode(data), stream);
        keep(data);
      },
    });
    const line = typeof command === "string" ? `${options.prelude ?? ""}${command}` : undefined;
    const argvs = line !== undefined ? [["bash", "-c", line], ["sh", "-c", line]] : [[...command]];
    let ran: Awaited<ReturnType<typeof run>> | undefined;
    try {
      for (const argv of argvs) {
        try {
          ran = await run(argv);
          break;
        } catch (error) {
          if (!(error instanceof WorkspaceError && error.code === "NOT_FOUND" && argv !== argvs.at(-1))) throw error;
        }
      }
    } catch (error) {
      flush();
      await flushing;
      if (context.abortSignal?.aborted) {
        const aborted = new ExecutionError("aborted", "aborted");
        if (spillRel !== undefined) aborted.spillPath = `${cwd}/${spillRel}`;
        return err(aborted);
      }
      return err(new ExecutionError("spawn_error", (error as Error)?.message ?? String(error), error as Error));
    }
    emit(decoders.stdout.decode(), "stdout");
    emit(decoders.stderr.decode(), "stderr");
    flush();
    await flushing;
    if (callbackError) return err(callbackError);
    const spillPath = spillRel === undefined ? undefined : `${cwd}/${spillRel}`;
    if (ran!.timedOut) {
      const timedOut = new ExecutionError("timeout", `timeout:${given?.timeout}`);
      if (spillPath !== undefined) timedOut.spillPath = spillPath;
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
    absolutePath: async (path) => absolute(path),
    joinPath: async (parts) => ok(posix.join(...parts)),
    // The mutation queue then keys a file by its absolute path: the port follows no link, so that is the file.
    canonicalPath: unoffered("canonicalPath"),
    exists: async (path) => {
      const found = await on(path, async (rel) => (await workspace.stat(rel)) !== undefined);
      // A path refused is there: the operation that follows says why.
      return found.ok ? found : found.error instanceof OutsideWorkspace ? found : ok(true);
    },
    fileInfo: (path) => on(path, async (rel, abs) => {
      const stat = rel === "" ? await workspace.stat("") : await workspace.stat(rel);
      if (stat === undefined) throw new FileError("not_found", `ENOENT: no such file or directory, open '${abs}'`, abs);
      return infoOf(stat, abs);
    }),
    readTextFile: (path) => on(path, async (rel, abs) => {
      await fileAt(rel, abs);
      return Buffer.from(await workspace.read(rel)).toString("utf8");
    }),
    readBinaryFile: (path) => on(path, async (rel, abs) => {
      await fileAt(rel, abs);
      return workspace.read(rel);
    }),
    openBinaryReader: (path) => on(path, async (rel, abs) => reader(rel, abs, await fileAt(rel, abs))),
    openTextLineReader: unoffered("openTextLineReader"),
    readTextLines: unoffered("readTextLines"),
    writeFile: (path, content) => on(path, async (rel, abs) => {
      if (rel === "") throw new FileError("is_directory", `${abs}: is the run's folder, not a file`, abs);
      await workspace.write(rel, content);
    }),
    appendFile: (path, content) => on(path, (rel) => workspace.append(rel, content)),
    createDir: (path) => on(path, (rel) => workspace.mkdir(rel)),
    remove: (path, options) => on(path, (rel) => workspace.remove(rel, { ...(options?.recursive ? { recursive: true } : {}), ...(options?.force ? { force: true } : {}) })),
    listDir: (path) => on(path, async (rel, abs) => (await workspace.list(rel)).map((entry) => ({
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
      // A read under the view (readViewInComputer) has its file's bytes already, from the descriptor it checked: pi's read
      // shows them, an image too, and the path is never opened again here.
      if ((api as { env?: unknown }).env instanceof Object && VIEW_ENV in ((api as { env: object }).env)) return read.execute(args, api, context);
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

/** What marks the one-file environment a read under the view hands pi's read (readViewInComputer): a wrapper under it
 *  shows the bytes it has and opens nothing again. */
const VIEW_ENV: unique symbol = Symbol("agentrun view read");
/** The most of a file under the workspace's view (/ws) read hands the model's read in one go, in bytes. */
export const READ_VIEW_MAX_BYTES = 8 * 1024 * 1024;
/** The computer's side of a read under the view: `$1` opened first (on fd 3, through any links), then where that open
 *  landed read back from the open itself (/proc/self/fd/3), and only an open that landed under `$3` (the view, its real
 *  path) is read, from that same descriptor: a link out of it is refused (7), so is a folder or a link swapped in
 *  between a check and the read, which can't happen here, since nothing is resolved twice. Anything not a readable
 *  regular file is refused (6), a FIFO before it is opened (an open of one would wait for a writer) and again after; a
 *  folder lists its entries, through the descriptor too (8). At most `$2` bytes. Only
 *  reads: the view is mounted read-only, and nothing here writes. */
const READ_VIEW_SCRIPT = [
  'r=$(realpath -e -- "$3" 2>/dev/null) || exit 6',
  '[ -p "$1" ] && exit 6',
  '{ exec 3<"$1"; } 2>/dev/null || exit 6',
  '[ -p /proc/self/fd/3 ] && exit 6',
  'p=$(readlink /proc/self/fd/3) || exit 6',
  'case "$p" in "$r"|"$r"/*) ;; *) exit 7;; esac',
  'if [ -d /proc/self/fd/3 ]; then ls -1Ap -- /proc/self/fd/3/ | head -n 200; exit 8; fi',
  '[ -f /proc/self/fd/3 ] || exit 6',
  'head -c "$2" <&3',
].join("\n");

/** Whether `path` names the view (`root`) or something under it, as an absolute path, ".." resolved. */
const underView = (path: string, root: string): boolean => {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) return false;
  const abs = posix.resolve(path);
  return abs === root || abs.startsWith(`${root}/`);
};

/**
 * pi's read, which in a computer that mounts the workspace's disk read-only at `root` (/ws, run-view.ts) also opens a
 * file under it: read through the computer itself (Workspace.exec, the attached workspace's), never on this machine,
 * through a link only when the link stays under the view, at most READ_VIEW_MAX_BYTES; pi's read then says it as it says
 * any file (text by lines, an image as one). Writes are untouched: write and edit refuse anything outside the run's
 * folder, /ws included, and the view's mount refuses every write whatever asks. Anything not under the view is `read`'s.
 */
export function readViewInComputer(read: ToolRegistration, workspace: Workspace, env: Readonly<Record<string, string>>, root: string): ToolRegistration {
  return {
    ...read,
    async execute(args, api, context) {
      const path = piToolPath(String((args as { path?: unknown } | null)?.path ?? ""));
      if (!underView(path, root)) return read.execute(args, api, context);
      const abs = posix.resolve(path);
      const ran = await workspace.exec(["sh", "-c", READ_VIEW_SCRIPT, "agentrun-read-view", abs, String(READ_VIEW_MAX_BYTES + 1), root], {
        env, timeoutMs: 60_000, maxOutput: READ_VIEW_MAX_BYTES + 1, ...(context.abortSignal ? { signal: context.abortSignal } : {}),
      }).catch((error: unknown) => { throw new Error(`${abs} could not be read in the box: ${(error as Error)?.message ?? String(error)}`); });
      if (ran.code === 7) throw new Error(`${abs}: refused: a link on the way to it leads out of ${root}, and read follows a link under ${root} only there`);
      if (ran.code === 8) throw new Error(`EISDIR: illegal operation on a directory, read '${abs}'. It is a folder; read opens a file in it by its path. Its entries:\n${Buffer.from(ran.stdout).toString("utf8").trimEnd()}`);
      if (ran.code !== 0) throw new Error(`ENOENT: no such file or directory, open '${abs}' (under ${root}, the workspace's disk, read-only)`);
      const bytes = ran.stdout;
      // The computer kept less than it was sent (its output ring dropped bytes): never its tail as the whole file.
      if (bytes.byteLength > READ_VIEW_MAX_BYTES) throw new Error(`${abs} is over read's ${READ_VIEW_MAX_BYTES} bytes under ${root}: read part of it with bash (head, tail or sed -n).`);
      if (ran.truncated) throw new Error(`${abs} could not be read whole in the box (its output was cut short), so none of it is shown: read part of it with bash (head, tail or sed -n).`);
      // An image is shown from these same bytes, as an image read in a computer shows one (readAnywhereInComputer), never
      // by opening its path again.
      const mimeType = imageTypeOf(bytes);
      if (mimeType) {
        if (bytes.byteLength > READ_IMAGE_MAX_BYTES) throw new Error(`${abs} is an image over read's ${READ_IMAGE_MAX_BYTES} bytes: scale it down first (for example with ffmpeg in bash).`);
        return forModelBlocks([{ type: "text", text: `${abs}: ${mimeType}, ${bytes.byteLength} bytes` }, { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType }]);
      }
      const info: FileInfo = { name: posix.basename(abs), path: abs, kind: "file", size: bytes.byteLength, mtimeMs: 0 };
      const at = (offset: number, length: number) => bytes.subarray(Math.min(offset, bytes.length), Math.min(offset + length, bytes.length));
      const reader: BinaryReader = {
        info: async () => ok(info),
        read: async (offset, length) => ok(at(offset, length)),
        scanLines: async ({ startLine, endLine }) => {
          const scanner = new LineScanner(startLine, endLine);
          scanner.push(bytes);
          return ok(scanner.finish());
        },
        close: async () => undefined,
      };
      const refused = (name: string) => async (): Promise<Result<never, FileError>> => err(new FileError("permission_denied", `${name}: ${root} is read-only`, abs));
      // The one file, as pi's read asks for it: its path as given (already absolute), there, and its bytes.
      const viewEnv = new Proxy({ [VIEW_ENV]: true } as unknown as ExecutionEnv, {
        has: (_target, key) => key === VIEW_ENV,
        get: (_target, key) => {
          if (key === VIEW_ENV) return true;
          if (key === "absolutePath") return async () => ok(abs);
          if (key === "exists") return async () => ok(true);
          if (key === "fileInfo") return async () => ok(info);
          if (key === "openBinaryReader") return async () => ok(reader);
          if (key === "readBinaryFile") return async () => ok(bytes);
          if (key === "readTextFile") return async () => ok(Buffer.from(bytes).toString("utf8"));
          if (key === "cwd") return root;
          if (key === "id") return "workspace-view";
          return refused(String(key));
        },
      });
      return read.execute(args, Object.create(api as object, { env: { value: viewEnv } }) as typeof api, context);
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

/** pi's read, write and edit, each refusal of a path outside the run's folder named by the path the call gave, as it
 *  gave it ("../../.token: outside the workspace"), and nothing else of a tool changed but read's replay: safe, as it
 *  always was (a read changes nothing, so a call a crash cut off runs again). */
export function fileTools(): ToolRegistration[] {
  return ((CodingTools.tools ?? []) as readonly ToolRegistration[]).filter((tool) => tool.name !== "bash").map((tool): ToolRegistration => ({
    ...tool,
    ...(tool.name === "read" ? { replay: "safe" as const } : {}),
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
