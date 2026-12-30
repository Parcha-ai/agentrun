// The names of the run's files a Claude Code terminal offers after `@` (docs/claude-attach.md): one fixed, read-only
// command in the run's computer lists the run's folder whole, the list is kept for a moment, and what the person typed is
// searched here, never made part of a command. It is a look, not work: it runs outside any tool call, so it starts no
// computer and replaces none (computer-for-claim.ts lostAware), and it writes nothing on the run.
import type { Hands } from "@parcha/agentrun-kernel/kernel";
import { workspaceDiff } from "./workspace-diff.js";
import { within } from "../workspace/computer-reconnect.js";

/** The most names one list holds, folders among them. */
export const FILE_NAMES_MAX = 50_000;
/** The most a listing's output is read, in bytes: the command stops there. */
export const FILE_NAMES_BYTES = 4 << 20;
/** How long a listing may take. */
export const FILE_NAMES_MS = 5_000;
/** How long a list answers before it is fetched again. */
export const FILE_NAMES_KEPT_MS = 10_000;
/** The most names in one answer. */
export const FILE_NAMES_ANSWERED = 15;
/** The longest query searched for: a longer one finds nothing. */
const QUERY_MAX = 1024;

/** The run's folder, listed: in a git checkout its tracked files and the new ones git doesn't ignore, each after its
 *  status letter (`-t`), a deleted one told again under `R`; elsewhere every file and link but those under `.git` and
 *  `node_modules`, each as `./…`. NUL between names. A repository's own `core.fsmonitor` program is not run. */
export const LIST_COMMAND = `if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then git -c core.fsmonitor=false ls-files -z -t --cached --others --deleted --exclude-standard; else find . \\( -name .git -o -name node_modules \\) -prune -o \\( -type f -o -type l \\) -print0; fi | head -c ${FILE_NAMES_BYTES}`;

/** What a terminal's `file_suggestions` is answered: paths from the run's folder (`cwd`), a folder's ending in `/`. */
export interface FileSuggestions {
  readonly suggestions: readonly { readonly path: string }[];
  readonly cwd: string;
}

interface Name {
  readonly path: string;
  /** `path` in lower case, and where its last part begins. */
  readonly lower: string;
  readonly last: number;
}

/** A name with a control character, a line break, a sign that turns the writing direction, or bytes that were no UTF-8
 *  (U+FFFD): it names no file a person can send. */
const UNSENDABLE = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufffd]/;

/** The names in a listing's output, with the folders they are in, the shortest first. What follows the last NUL is cut
 *  short, and dropped. */
export function namesOf(output: string): readonly Name[] {
  const records = output.split("\0").slice(0, -1);
  // A tracked file deleted from the folder is listed as cached and again under `R`; one a sparse checkout leaves out
  // (`S`) is not there either.
  const gone = new Set(records.filter((record) => record.startsWith("R ")).map((record) => record.slice(2)));
  const paths = new Set<string>();
  // A few very deep files name thousands of long folders: the folders' names together are bounded as the output is, which
  // bounds the files' own. So a folder too many costs no file its place.
  let chars = 0;
  for (const record of records) {
    if (paths.size >= FILE_NAMES_MAX) break;
    const walked = record.startsWith("./");
    const path = record.slice(2);
    if (!walked && (record.startsWith("R ") || record.startsWith("S ") || gone.has(path))) continue;
    // `.agentrun/` is the runner's own scratch in the run's folder.
    if (!path || UNSENDABLE.test(path) || path.startsWith(".agentrun/")) continue;
    // Its folders, from the nearest up: one that is there already has its own there too.
    for (let slash = path.lastIndexOf("/", path.length - 2); slash > 0 && paths.size < FILE_NAMES_MAX; slash = path.lastIndexOf("/", slash - 1)) {
      if (chars + slash + 1 > FILE_NAMES_BYTES) continue;
      const folder = path.slice(0, slash + 1);
      if (paths.has(folder)) break;
      paths.add(folder);
      chars += folder.length;
    }
    if (paths.size < FILE_NAMES_MAX) paths.add(path);
  }
  return [...paths]
    .map((path) => ({ path, lower: path.toLowerCase(), last: path.lastIndexOf("/", path.length - 2) + 1 }))
    .sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
}

/** Whether `text` holds the characters of `query`, in that order. */
function inOrder(text: string, query: string): boolean {
  let at = 0;
  for (let i = 0; i < text.length && at < query.length; i++) if (text.charCodeAt(i) === query.charCodeAt(at)) at++;
  return at === query.length;
}

/** The names that answer `query`, best first: those whose last part begins with it (with a `/` in it, those whose path
 *  does too), then those that hold it, then those that hold its characters in that order; upper and lower case alike;
 *  among equals the shorter path first. An empty query: the top level. A name `redact` changes is left out. */
export function search(names: readonly Name[], query: string, redact: (text: string) => string): { path: string }[] {
  const wanted = query.replace(/^(?:\.\/)+/, "").toLowerCase();
  if (wanted.length > QUERY_MAX) return [];
  const ranks: [Name[], Name[], Name[]] = [[], [], []];
  for (const name of names) {
    const { lower, last } = name;
    // One shorter than the query can't hold it.
    if (lower.length < wanted.length) continue;
    if (!wanted) {
      if (last === 0) ranks[0].push(name);
    } else if (lower.startsWith(wanted, last) || (wanted.includes("/") && lower.startsWith(wanted))) ranks[0].push(name);
    else if (lower.includes(wanted)) ranks[1].push(name);
    else if (inOrder(lower, wanted)) ranks[2].push(name);
  }
  const found: { path: string }[] = [];
  for (const rank of ranks) {
    for (const { path } of rank) {
      if (found.length === FILE_NAMES_ANSWERED) return found;
      if (redact(path) === path) found.push({ path });
    }
  }
  return found;
}

export interface FileNamesOptions {
  /** The run's shell (run-tools.ts): a command there runs in the run's folder, as its tools see it. */
  readonly hands: Pick<Hands, "exec">;
  /** The run's folder as its tools name it. */
  readonly cwd: string;
  /** Whether the run's computer is there now, made already: never one that a command would start. */
  readonly there: () => boolean | Promise<boolean>;
  /** The run's redactor. */
  readonly redact: (text: string) => string;
  /** The values it covers. */
  readonly held?: () => readonly string[];
  /** A test's clock and bound. */
  readonly now?: () => number;
  readonly listMs?: number;
}

/** A run's list of file names, one for all its terminals: `query`'s answer. It never rejects: with no computer there, or
 *  a listing that fails or takes too long, it names nothing. One listing runs at a time; the list is kept
 *  FILE_NAMES_KEPT_MS, and while a new one is fetched the old one answers. */
export function fileNames({ hands, cwd, there, redact, now = Date.now, listMs = FILE_NAMES_MS }: FileNamesOptions): (query: string) => Promise<FileSuggestions> {
  let kept: { readonly names: readonly Name[]; readonly at: number } | undefined;
  /** The listing under way: settled within `listMs`, whatever its command does. */
  let listing: Promise<void> | undefined;
  /** Whether its command has not ended: no other begins beside it. */
  let running = false;
  const list = async (signal: AbortSignal): Promise<readonly Name[]> => {
    const read: string[] = [];
    let chars = 0;
    const ran = await hands.exec(LIST_COMMAND, {
      timeoutS: listMs / 1000,
      onOutput: ({ stream, data }) => {
        if (stream !== "stdout" || chars >= FILE_NAMES_BYTES) return;
        read.push(data);
        chars += data.length;
      },
    }, signal);
    if (ran.timedOut || ran.exitCode !== 0) throw new Error("the listing did not end");
    return namesOf(read.join(""));
  };
  const fetch = (): Promise<void> => {
    if (running) return listing!;
    running = true;
    const stop = new AbortController();
    const listed = list(stop.signal).catch(() => undefined).finally(() => (running = false));
    return (listing = within(listed, [], listMs).then((names) => {
      if (!names) stop.abort();
      kept = names && { names, at: now() };
    }));
  };
  return async (query) => {
    const none = { suggestions: [], cwd };
    try {
      if (!(await there())) {
        kept = undefined;
        return none;
      }
      if (!kept || now() - kept.at >= FILE_NAMES_KEPT_MS) {
        const next = fetch();
        if (!kept) await next;
      }
      return kept ? { suggestions: search(kept.names, query, redact), cwd } : none;
    } catch {
      return none;
    }
  };
}

/** The read-only controls of a joined Claude terminal share the same shell, computer check and redactor. */
export function fileViews(options: FileNamesOptions & { readonly diffMs?: number }) {
  return { files: fileNames(options), diff: workspaceDiff(options) };
}
