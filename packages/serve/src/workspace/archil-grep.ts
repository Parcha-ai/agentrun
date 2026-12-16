// The disk's grep (archil-disk.ts ArchilDisk.grep) as ripgrep in one Archil exec that mounts the folder searched alone,
// read-only. Archil's own grep endpoint follows a symbolic link to a file, resolved from the disk's root: a link a
// run's exec made to another folder's file was searched as if it were in the run's folder, and its matches counted
// toward the stop reason and the matches the answer carried, whatever was dropped after. In this exec the folder is
// all there is: ripgrep's walk does not follow links, and a link's target outside the folder is not in the container.
// The folder mounted is the run's own root, a path the server made, never the model's path: that is given to ripgrep
// inside the container, where a link in it resolves among the run's files alone. A read-only mount never waits in the
// folder's delegation queue, so a grep does not wait for a command running there.
// No imports: tested as it is, with no Archil and no ripgrep.

/** Where the folder is mounted in the exec: /mnt/archil/<GREP_MOUNT>. */
export const GREP_MOUNT = "grep";
/** The bytes of one answer line kept (path, line number and text; the text is cut to the port's 500 characters later). */
export const GREP_LINE_BYTES = 4096;

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export type GrepExec = {
  /** The folder mounted, a key from the disk's root: the run's root. */
  readonly directory: string;
  /** The folder searched, relative to `directory` ("" for all of it), a path the caller has checked. */
  readonly within?: string;
  readonly pattern: string;
  readonly recursive: boolean;
  readonly maxResults: number;
  readonly maxDurationSeconds: number;
  /** ripgrep's own globs (-g), matched as ripgrep matches them, from the folder. */
  readonly globs?: readonly string[];
  /** The largest file searched, in bytes. */
  readonly fileMax: number;
};

/** A name with a line break, as a ripgrep glob: last, so it excludes such a file or folder whatever the caller's globs. */
const LINE_BREAK_NAMES = "!*\n*";
/** The bytes of ripgrep's own stderr kept: its end. */
export const GREP_STDERR_BYTES = 2048;
/** The line the shell says before ripgrep's stderr when it kept only that stderr's end. */
export const GREP_CUT = "rg-cut";

/**
 * The shell line: ripgrep in the mounted folder, from `./<within>`, every file there (hidden ones, and those an ignore
 * file names), a binary one skipped, links not followed, files over `fileMax` skipped, and none with a line break in its
 * name or its folders' (one line of output is one match); killed at the deadline; its lines cut to GREP_LINE_BYTES and
 * to one more than `maxResults` (one more says there were more). Its stderr is the last GREP_STDERR_BYTES of ripgrep's,
 * then its exit status, as the last line `rg-exit:<status>`.
 */
export function grepCommand(request: GrepExec): string {
  // The caller's path is a workspace path already (relativeSegments); this holds even for a caller that skipped it.
  const within = request.within ?? "";
  if (within !== "" && within.split("/").some((segment) => segment === "" || segment === "." || segment === ".." || /[\0\n]/.test(segment))) {
    throw new Error(`grep's path ${JSON.stringify(within)} is not a plain relative path`);
  }
  const args = [
    "rg", "--no-config", "--no-heading", "--with-filename", "--line-number", "--null", "--color", "never",
    "--hidden", "--no-ignore", "--max-filesize", String(request.fileMax),
    ...(request.recursive ? [] : ["--max-depth", "1"]),
    ...(request.globs ?? []).flatMap((glob) => ["-g", glob]), "-g", LINE_BREAK_NAMES,
    "-e", request.pattern, "--", ".",
  ];
  // POSIX sh. ripgrep's status is written from inside the group, after it ends, and said after the pipe's other ends
  // have, in a folder of this call's own (mktemp), so two searches in one container never read each other's. No
  // folder to make, or no mount to go into, says status 3: incomplete.
  // The path is gone into, not given to ripgrep: ripgrep follows a link named as its path, and a link could name a
  // file of the container's own. Once in, the folder is held whatever its name later becomes, and it must be the
  // mount's root or below it, or nothing is searched (status 4: incomplete).
  const into = within === "" ? [] : [
    `root=$(pwd -P) && cd -P -- ${quote(`./${within}`)} 2>/dev/null || { echo rg-exit:4 >&2; exit 0; }`,
    `case "$(pwd -P)/" in "$root"/*) ;; *) echo rg-exit:4 >&2; exit 0 ;; esac`,
  ];
  return [
    `t=$(mktemp -d 2>/dev/null) || { echo rg-exit:3 >&2; exit 0; }`,
    `cd ${quote(`/mnt/archil/${GREP_MOUNT}`)} || { echo rg-exit:3 >&2; exit 0; }`,
    ...into,
    `{ timeout -s KILL ${Math.max(1, Math.ceil(request.maxDurationSeconds))} ${args.map(quote).join(" ")} 2>"$t/err"; echo "$?" >"$t/code"; } | cut -b 1-${GREP_LINE_BYTES} | head -n ${request.maxResults + 1}`,
    // Said first, by the shell alone, when the tail below cuts: bytes, which no reading of the text can count again.
    `[ $(wc -c < "$t/err") -gt ${GREP_STDERR_BYTES} ] && echo ${GREP_CUT} >&2`,
    `tail -c ${GREP_STDERR_BYTES} "$t/err" >&2 2>/dev/null`,
    `echo "" >&2; echo "rg-exit:$(cat "$t/code" 2>/dev/null)" >&2`,
  ].join("\n");
}

export type GrepAnswer = {
  readonly matches: readonly { readonly file: string; readonly line: number; readonly text: string }[];
  readonly stoppedReason: "completed" | "max_results" | "deadline" | "incomplete";
};

/** The exec ran, but reading its answer failed. */
export class GrepAnswerError extends Error {}

/** ripgrep refused the pattern or a glob: the disk's grep's 400 (archil.ts refuses the grep in those words). */
export class GrepPatternRefused extends GrepAnswerError {
  readonly status = 400;
}

/**
 * The exec's answer read back: each line `./<path>\0<line>:<text>` as a match at `<directory>/<path>`, its text with no
 * line end, and a path with an empty, "." or ".." segment dropped; the stop reason from the lines (more than
 * `maxResults`: the first `maxResults`, max_results) and from ripgrep's exit status: 0 or 1 completed; 2 completed
 * with what it found, a file it could not read (gone mid-walk under a command running in the folder, a name too long)
 * left out as Local leaves one out, unless ripgrep refused the pattern or a glob, which throws; killed at the deadline,
 * deadline; no status said, or another, incomplete.
 */
export function grepAnswer(request: GrepExec, stdout: string, stderr: string): GrepAnswer {
  try {
    return readAnswer(request, stdout, stderr);
  } catch (error) {
    if (error instanceof GrepAnswerError) throw error;
    throw new GrepAnswerError("could not read ripgrep's answer", { cause: error });
  }
}

function readAnswer(request: GrepExec, stdout: string, stderr: string): GrepAnswer {
  const status = /(?:^|\n)rg-exit:(\d+)\s*$/.exec(stderr)?.[1];
  const said = stderr.replace(/(?:^|\n)rg-exit:\d*\s*$/, "");
  // ripgrep's own refusal: a line it starts itself ("rg: regex parse error", "rg: error parsing glob", a regex over
  // its size limit); a file's error line starts "rg: ./<path>".
  if (status === "2" && /(?:^|\n)rg: (?:regex parse error|error parsing glob|compiled regex exceeds size limit)/.test(said)) {
    throw new GrepPatternRefused(`ripgrep refused it: ${said.replace(/\s+/g, " ").trim().slice(0, 300)}`);
  }
  // 2 is read as a search that ran when every line ripgrep said is a file's own error ("rg: ./<path>: ... (os error
  // N)": a file it could not read is skipped). The search starts at "." (the path is gone into), so the start can't
  // have that shape. Anything else (a flag it does not know, the start gone) is not a clean answer. A cut tail's first
  // line lost its start, never its end: it is a file's when it ends as one does, so a file's error longer than the tail
  // (a path over PATH_MAX) still reads as a search that ran.
  const marked = said.startsWith(`${GREP_CUT}\n`);
  const told = (marked ? said.slice(GREP_CUT.length + 1) : said).split("\n");
  const cut = marked ? (told.shift() ?? "").trimEnd() : "";
  const errors = told.map((line) => line.trimEnd()).filter((line) => line !== "");
  const filesOnly = (cut === "" || /\(os error \d+\)$/.test(cut)) && (errors.length > 0 || cut !== "")
    && errors.every((line) => /^rg: \.\/.+: .*\(os error \d+\)$/.test(line));
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const matches: { file: string; line: number; text: string }[] = [];
  for (const raw of lines) {
    const cut = raw.indexOf("\0");
    if (cut === -1) continue;
    const path = raw.slice(0, cut).replace(/^\.\//, "");
    const rest = /^(\d+):([\s\S]*)$/.exec(raw.slice(cut + 1));
    if (rest === null || path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) continue;
    matches.push({ file: `${request.directory}/${request.within ? `${request.within}/` : ""}${path}`, line: Number(rest[1]), text: rest[2]!.replace(/\r$/, "") });
  }
  if (matches.length > request.maxResults) return { matches: matches.slice(0, request.maxResults), stoppedReason: "max_results" };
  // timeout -s KILL: the shell reports 128 + 9. A broken pipe (141, or ripgrep's own quiet exit) comes only after head
  // had all its lines, which is max_results above.
  const stoppedReason = status === "0" || status === "1" || (status === "2" && filesOnly) ? "completed"
    : status === "137" || status === "124" ? "deadline"
    : "incomplete";
  return { matches, stoppedReason };
}
