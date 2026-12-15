// The disk's grep (archil-disk.ts ArchilDisk.grep) as ripgrep in one Archil exec that mounts the folder searched alone,
// read-only. Archil's own grep endpoint follows a symbolic link to a file, resolved from the disk's root: a link a
// run's exec made to another folder's file was searched as if it were in the run's folder, and its matches counted
// toward the stop reason and the matches the answer carried, whatever was dropped after. In this exec the folder is
// all there is: ripgrep's walk does not follow links, and a link's target outside the folder is not in the container.
// A read-only mount never waits in the folder's delegation queue, so a grep does not wait for a command running there.
// No imports: tested as it is, with no Archil and no ripgrep.

/** Where the folder is mounted in the exec: /mnt/archil/<GREP_MOUNT>. */
export const GREP_MOUNT = "grep";
/** The bytes of one answer line kept (path, line number and text; the text is cut to the port's 500 characters later). */
export const GREP_LINE_BYTES = 4096;

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export type GrepExec = {
  /** The folder searched, a key from the disk's root. */
  readonly directory: string;
  readonly pattern: string;
  readonly recursive: boolean;
  readonly maxResults: number;
  readonly maxDurationSeconds: number;
  /** ripgrep's own globs (-g), matched as ripgrep matches them, from the folder. */
  readonly globs?: readonly string[];
  /** The largest file searched, in bytes. */
  readonly fileMax: number;
};

/**
 * The shell line: ripgrep in the mounted folder, every file of it (hidden ones, and those an ignore file names), a
 * binary one skipped, links not followed, files over `fileMax` skipped; killed at the deadline; its lines cut to
 * GREP_LINE_BYTES and to one more than `maxResults` (one more says there were more). Its exit status is the last line of
 * stderr, as `rg-exit:<status>`.
 */
export function grepCommand(request: GrepExec): string {
  const args = [
    "rg", "--no-config", "--no-heading", "--with-filename", "--line-number", "--null", "--color", "never",
    "--hidden", "--no-ignore", "--max-filesize", String(request.fileMax),
    ...(request.recursive ? [] : ["--max-depth", "1"]),
    ...(request.globs ?? []).flatMap((glob) => ["-g", glob]),
    "-e", request.pattern, "--", ".",
  ];
  // POSIX sh: the status is ripgrep's own, said from inside the group, before the pipe's other ends.
  return [
    `cd /mnt/archil/${GREP_MOUNT} || { echo rg-exit:3 >&2; exit 0; }`,
    `{ timeout -s KILL ${Math.max(1, Math.ceil(request.maxDurationSeconds))} ${args.map(quote).join(" ")}; echo "rg-exit:$?" >&2; } | cut -b 1-${GREP_LINE_BYTES} | head -n ${request.maxResults + 1}`,
  ].join("\n");
}

export type GrepAnswer = {
  readonly matches: readonly { readonly file: string; readonly line: number; readonly text: string }[];
  readonly stoppedReason: "completed" | "max_results" | "deadline" | "incomplete";
};

/** ripgrep refused the pattern: the disk's grep's 400. */
export class GrepPatternRefused extends Error {
  readonly status = 400;
}

/**
 * The exec's answer read back: each line `./<path>\0<line>:<text>` as a match at `<directory>/<path>`, its text with no
 * line end; the stop reason from ripgrep's exit status (0 or 1 completed, killed at the deadline, 2 a file it could not
 * read) and from the lines (more than `maxResults`: the first `maxResults`, max_results).
 */
export function grepAnswer(request: GrepExec, stdout: string, stderr: string): GrepAnswer {
  const status = /rg-exit:(\d+)\s*$/.exec(stderr)?.[1];
  const said = stderr.replace(/rg-exit:\d+\s*$/, "");
  if (status === "2" && /regex parse error|error parsing|unrecognized escape|unclosed|look-around|backreferences/i.test(said)) {
    throw new GrepPatternRefused(`ripgrep refused the pattern: ${said.replace(/\s+/g, " ").trim().slice(0, 300)}`);
  }
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const matches: { file: string; line: number; text: string }[] = [];
  for (const raw of lines) {
    const cut = raw.indexOf("\0");
    if (cut === -1) continue;
    const path = raw.slice(0, cut).replace(/^\.\//, "");
    const rest = /^(\d+):([\s\S]*)$/.exec(raw.slice(cut + 1));
    if (path === "" || rest === null) continue;
    matches.push({ file: `${request.directory}/${path}`, line: Number(rest[1]), text: rest[2]!.replace(/\r$/, "") });
  }
  if (matches.length > request.maxResults) return { matches: matches.slice(0, request.maxResults), stoppedReason: "max_results" };
  // timeout -s KILL: the shell reports 128 + 9. A broken pipe (141, or ripgrep's own quiet exit) comes only after head
  // had all its lines, which is max_results above.
  const stoppedReason = status === "0" || status === "1" ? "completed"
    : status === "137" || status === "124" ? "deadline"
    : "incomplete";
  return { matches, stoppedReason };
}
