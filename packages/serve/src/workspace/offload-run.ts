// One command on the run's second computer (offload-computer.ts), from start to end: the repository packed on the run's
// own computer, read through the runner, unpacked on the second one, the command run there, and what it left brought back.
// It takes plain arguments and a protocol client of the run's own computer, whatever that computer is, so another way to
// ask for it can call the same function.
//
// What crosses: the files git tracks and the new ones it does not ignore, and .git's objects and refs. What never does:
// .git's settings (addresses with keys in them, helpers, hooks), files whose names say they hold secrets, files that hold
// a value the runner keeps secret, and links that lead out of the repository. Each is said, a held value never.
import { type ComputerClient, MAX_CHUNK_BYTES, PROCESS_LOG_BYTES, pushTar, type Result, type TarEntry, tarStream, untarPieces, WORK, writeFile } from "@parcha/agentrun-computer";
import { splitAt, tailOf } from "../computer-exec.js";
import type { OffloadCheck } from "../offload-check.js";
import { OFFLOAD_DIR, OFFLOAD_FILES, type OffloadAsk } from "../offload-names.js";
import type { Redact } from "../runner/redact.js";
import { credentialFilePath } from "../secret-rules.js";
import { type HeldChecks, heldChecks } from "./held-files.js";
import { OFFLOAD_LIFE_MS, OFFLOAD_SIZES, type OffloadComputers } from "./offload-computer.js";

/** The most that goes out, in bytes and files, and the most that comes back. */
export const OFFLOAD_OUT_BYTES = 300 * 1024 * 1024;
export const OFFLOAD_OUT_FILES = 50_000;
export const OFFLOAD_BACK_BYTES = 50 * 1024 * 1024;
/** How long a command may run: what is left of the computer's life, less the time to bring its results back. */
const BACK_MS = 5 * 60_000;
/** How long one step on the run's own computer may take. */
const STEP_MS = 5 * 60_000;
/** How long a command stopped at its limit has to be seen ended: its last output is in its log and streams only then. */
const STOPPED_MS = 10_000;
const TAIL_BYTES = 24 * 1024;
const TAIL_LINES = 400;
/** The most names one line of the answer lists, and the most characters of one. */
const NAMED = 20;
const NAME_CHARS = 200;

export type OffloadRunDeps = {
  readonly own: ComputerClient;
  /** The run's folder on its own computer. */
  readonly root: string;
  readonly second: OffloadComputers;
  /** The host's say on it, asked just before it is made. */
  readonly check?: OffloadCheck;
  readonly redact: Redact;
  readonly signal?: AbortSignal | undefined;
  readonly log?: ((line: string) => void) | undefined;
  /** Told what the call waits for, as each wait begins. */
  readonly say?: (words: string) => void;
  /** Where the repository goes on the second computer. */
  readonly there?: string;
  readonly limits?: { readonly bytes?: number; readonly files?: number; readonly back?: number; readonly runMs?: number; readonly stoppedMs?: number };
};
export type OffloadAnswer = { readonly text: string; readonly isError?: true };

/** What ends the call in words of its own. */
class Refused extends Error {}
const refuse = (words: string): never => {
  throw new Refused(words);
};
const isPath = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= 4096 && !/[\0-\x1f\x7f]/.test(value);
/** `path` as a relative path with no `.`, `..` or empty part; undefined where it is none. "" is the folder itself. */
function inside(path: string): string | undefined {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return path.startsWith("/") || parts.includes("..") ? undefined : parts.join("/");
}

/** The call's arguments, or what is wrong with them. */
export function offloadAsk(args: Record<string, unknown>): OffloadAsk | string {
  const { command, size, folder, files = [] } = args;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return "command is the shell command to run.";
  const of = OFFLOAD_SIZES.find((one) => one === size);
  if (of === undefined) return `size is ${OFFLOAD_SIZES.join(", ")}: the computer's processors.`;
  if (folder !== undefined && (!isPath(folder) || inside(folder) === undefined)) return "folder is a path in your folder, relative to it, with no .. part.";
  if (!Array.isArray(files) || files.length > OFFLOAD_FILES || !files.every((one) => isPath(one) && inside(one))) return `files is up to ${OFFLOAD_FILES} paths relative to the repository's top, with no .. part.`;
  return { command, size: of, ...(folder === undefined ? {} : { folder: inside(folder as string)! }), files: files.map((one) => inside(one as string)!) };
}

/** Whether a file's name says it holds a secret: it stays behind, whatever is in it. */
export function secretName(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return credentialFilePath(path) || /^(?:\.env.*|id_.*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/.test(name) || /(?:^|\/)\.(?:ssh|aws|gnupg)\//i.test(path);
}

/** Whether a link at `name` to `target` stays in the copy: `..` parts at its start alone, no more than the folders above it. */
function staysIn(name: string, target: string): boolean {
  if (target === "" || target.startsWith("/")) return false;
  const parts = target.split("/").filter((part) => part !== "" && part !== ".");
  const up = parts.findIndex((part) => part !== "..");
  const ups = up < 0 ? parts.length : up;
  return ups < name.split("/").length && !parts.slice(ups).includes("..");
}

const value = <T>(answer: Result<T>, what: string): T => (answer.ok ? answer.value : refuse(`${what}: ${answer.error.message}`));

/** A file's bytes as they come, a piece at a time: past `most`, or where the computer refuses, it throws in words. */
async function* piecesOf(client: ComputerClient, path: string, most: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  for (let offset = 0; ; ) {
    const read = value(await client.call("files.read", { path, offset, length: MAX_CHUNK_BYTES }, { ...(signal ? { signal } : {}) }), "a file could not be read");
    const data = Buffer.from(read.data, "base64");
    offset += data.length;
    if (offset > most) refuse("a file grew while it was read");
    if (data.length) yield data;
    if (read.eof || data.length === 0) return;
  }
}
const whole = async (pieces: AsyncIterable<Uint8Array>): Promise<Buffer> => {
  const held: Uint8Array[] = [];
  for await (const one of pieces) held.push(one);
  return Buffer.concat(held);
};

/** One script on a computer: its output, or its last words where it failed. */
async function sh(client: ComputerClient, script: string, args: readonly string[], signal?: AbortSignal): Promise<{ readonly out: string; readonly failed?: string }> {
  const ran = value(await client.call("exec.run", { argv: ["sh", "-c", script, "sh", ...args], timeoutMs: STEP_MS }, { ...(signal ? { signal } : {}) }), "a step could not be run");
  const text = (of: string) => Buffer.from(of, "base64").toString("utf8");
  if (ran.exitCode === 0) return { out: text(ran.stdout) };
  return { out: "", failed: ran.timedOut ? `it took more than ${STEP_MS / 60_000} minutes` : text(ran.stderr).trim().split("\n").slice(-3).join(" ").slice(0, 500) || `exit code ${ran.exitCode}` };
}

/** $1 the folder to copy, $2 the run's. Prints both and the repository's top as they really are, and a new folder that holds
 *  the names git gives (all, gone) and .git's own files (history: its objects and refs, HEAD, the index). */
const LIST = `set -e
cd -- "$2"; root=$(pwd -P)
cd -- "$1"; top=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d); cd -- "$top"
git ls-files -z --cached --others --exclude-standard > "$tmp/all"
git ls-files -z --deleted > "$tmp/gone"
: > "$tmp/history"
if [ -d .git ] && [ ! -L .git ] && [ ! -e .git/objects/info/alternates ]; then
  for one in HEAD index packed-refs shallow refs objects; do
    [ ! -e ".git/$one" ] || find ".git/$one" -type f ! -name 'tmp_*' ! -name '*.lock' -print0 >> "$tmp/history"
  done
fi
printf '%s\\n%s\\n%s\\n' "$root" "$top" "$tmp"`;
/** $1 the folder, $2 the archive to write, $3 the most bytes and one more, then \`tar\`'s own arguments: the archive's size
 *  and tar's exit code. Cut at $3, so a folder that is too large never fills the disk. */
const PACK = `cd -- "$1"; to=$2; most=$3; shift 3
{ tar -cf - "$@" 2>/dev/null; echo $? > "$to.code"; } | head -c "$most" > "$to"
wc -c < "$to"; cat "$to.code"`;

async function pack(client: ComputerClient, from: string, to: string, most: number, what: readonly string[], signal?: AbortSignal): Promise<{ readonly bytes: number; readonly code: number }> {
  const ran = await sh(client, PACK, [from, to, String(most + 1), ...what], signal);
  const [bytes, code] = ran.out.trim().split(/\s+/).map(Number);
  if (ran.failed !== undefined || !Number.isSafeInteger(bytes)) refuse(`the files could not be packed: ${ran.failed ?? "no answer"}`);
  return { bytes: bytes!, code: code ?? 1 };
}

/** `names` as one line of the answer says them. */
const named = (names: readonly string[]): string => {
  const said = names.slice(0, NAMED).map((name) => (isPath(name) ? name : JSON.stringify(name))).map((name) => (name.length > NAME_CHARS ? `${name.slice(0, NAME_CHARS)}...` : name));
  return `${said.join(", ")}${names.length > NAMED ? ` and ${names.length - NAMED} more` : ""}`;
};
/** The answer: how the command ended, what stayed behind, what came back, and the end of its output (`from`: where in it). */
export function offloadText(end: string, behind: Behind, notes: readonly string[], output?: { readonly bytes: Buffer; readonly from: number }): string {
  const text = output?.bytes.subarray(splitAt(output.bytes, output.from)).toString("utf8").trimEnd().split("\n") ?? [];
  const last = text.slice(-TAIL_LINES);
  const said = !output ? [] : ["", !output.bytes.length ? "It wrote no output." : output.from > 0 || last.length < text.length ? "The end of its output:" : "Its output:", ...last];
  return [end, ...behind.lines(), ...notes, ...said].join("\n").trimEnd();
}

/** What stays behind, by why; said once each. */
export class Behind {
  readonly #by = new Map<string, string[]>();
  add(why: string, name: string): void {
    this.#by.set(why, [...(this.#by.get(why) ?? []), name]);
  }
  lines(): string[] {
    return [...this.#by].map(([why, names]) => `${why}: ${named(names)}`);
  }
}

/** The repository packed on the run's own computer: its archives and which of their files go. */
type Packed = { readonly archives: readonly { readonly path: string; readonly bytes: number; readonly go: ReadonlySet<string> }[]; readonly history: boolean };

async function packed(deps: OffloadRunDeps, folder: string, behind: Behind, notes: string[], made: (tmp: string) => void, checks: HeldChecks): Promise<Packed> {
  const { own, signal } = deps;
  const most = deps.limits?.bytes ?? OFFLOAD_OUT_BYTES;
  const files = deps.limits?.files ?? OFFLOAD_OUT_FILES;
  const tooMuch = (what: string): never => refuse(`the repository has more than ${what} to copy, the most a second computer takes. Offload a smaller repository, or let git ignore what the command doesn't need.`);
  const listed = await sh(own, LIST, [folder, deps.root], signal);
  if (listed.failed !== undefined) refuse(`only a git repository can be copied, and git answered: ${listed.failed}`);
  const [root, top, tmp, rest] = listed.out.split("\n");
  if (!root || !top || !tmp || rest !== "") refuse("the repository's folder has a name that can't be copied");
  made(tmp!);
  if (top !== root && !top!.startsWith(`${root}/`)) refuse("the repository's top is outside your folder, so it isn't copied");
  const names = async (list: string): Promise<string[]> => (await whole(piecesOf(own, `${tmp}/${list}`, 64 * 1024 * 1024, signal))).toString("utf8").split("\0").filter(Boolean);
  const gone = new Set(await names("gone"));
  const all = new Set((await names("all")).filter((name) => !gone.has(name)));
  const back = `${top === root ? "" : `${top!.slice(root!.length + 1)}/`}`;
  const go: string[] = [];
  for (const name of all) {
    const parts = name.split("/");
    if (`${back}${name}`.startsWith(`${OFFLOAD_DIR}/`)) continue;
    if (!isPath(name) || name.includes("\uFFFD") || inside(name) !== name || parts.some((part) => part.toLowerCase() === ".git")) behind.add("Left behind, a name that can't be copied", name);
    // Git lists a link and what was a folder there before it: the second is read through the link, out of the repository.
    else if (parts.some((_, at) => at > 0 && all.has(parts.slice(0, at).join("/")))) behind.add("Left behind, reached through a link", name);
    else if (secretName(name)) behind.add("Left behind, it may hold a secret", name);
    else go.push(name);
  }
  if (go.length === 0) refuse("the repository has no file to copy");
  if (go.length > files) tooMuch(`${files} files`);
  const write = async (list: string, of: readonly string[]) => value(await writeFile(own, `${tmp}/${list}`, Buffer.from(of.map((name) => `./${name}\0`).join("")), signal ? { signal } : {}), "the list of files could not be written");
  const archive = async (list: string, room: number) => pack(own, top!, `${tmp}/${list}.tar`, room, ["--null", "--no-recursion", "-T", `${tmp}/${list}`], signal);
  await write("tree", go);
  const tree = await archive("tree", most);
  if (tree.bytes > most) tooMuch(`${Math.floor(most / 1024 / 1024)} MB`);
  if (tree.code > 1) notes.push("Some files changed or went while they were copied.");

  // Read once before anything is rented: which files hold a value the runner keeps secret, and what each entry is.
  const goes = new Set<string>();
  for await (const entry of untarPieces(piecesOf(own, `${tmp}/tree.tar`, most, signal))) {
    const name = inside(entry.name) ?? "";
    if (entry.type === "file") {
      let tail: Buffer = Buffer.alloc(0);
      let held: boolean | "unserved" | "late" = checks.path(name);
      for await (const piece of entry.chunks!) {
        if (held !== false) continue;
        const read = Buffer.concat([tail, piece]);
        held = await checks.holds(read);
        tail = Buffer.from(read.subarray(Math.max(0, read.length - checks.reach())));
      }
      if (held === true) behind.add("Left behind, it holds a value this server keeps secret", name);
      else if (held !== false) behind.add("Left behind, it could not be checked for secrets", name);
      else goes.add(name);
    } else if (entry.type === "symlink") {
      if (staysIn(name, entry.link ?? "") && checks.path(`${name} ${entry.link}`) === false) goes.add(name);
      else behind.add("Left behind, a link that leads out of the repository", name);
    } else if (entry.type === "dir") behind.add("Left behind, a repository of its own", name);
    else behind.add("Left behind, neither a plain file nor a link", name);
  }
  const archives = [{ path: `${tmp}/tree.tar`, bytes: tree.bytes, go: goes }];

  const history = (await names("history")).filter((name) => isPath(name) && inside(name) === name);
  if (history.length && history.length + go.length <= files) {
    await write("git", history);
    const git = await archive("git", most - tree.bytes);
    if (git.bytes <= most - tree.bytes && git.code <= 1) return { archives: [...archives, { path: `${tmp}/git.tar`, bytes: git.bytes, go: new Set(history) }], history: true };
  }
  notes.push(history.length ? "Git's history was too large to copy with the files, so git doesn't work there." : "Git's history was not copied (it is kept outside the repository's folder), so git doesn't work there.");
  return { archives, history: false };
}

/** What is sent: each archive's entries that go, and settings of the copy's own for git. */
async function* sent(own: ComputerClient, of: Packed, signal?: AbortSignal): AsyncGenerator<TarEntry> {
  if (of.history) for (const name of [".git", ".git/objects", ".git/refs"]) yield { name, type: "dir", mode: 0o755 };
  for (const { path, bytes, go } of of.archives) {
    for await (const entry of untarPieces(piecesOf(own, path, bytes, signal))) {
      const name = inside(entry.name);
      if (name === undefined || !go.has(name)) continue;
      if (entry.type === "file") yield { name, type: "file", mode: entry.mode & 0o755, size: entry.size!, chunks: entry.chunks! };
      else if (entry.type === "symlink" && staysIn(name, entry.link ?? "")) yield { name, type: "symlink", mode: 0o777, link: entry.link! };
    }
  }
  if (of.history) yield { name: ".git/config", type: "file", mode: 0o644, body: Buffer.from("[core]\n\trepositoryformatversion = 0\n\tbare = false\n") };
}

/** Whether offload/ can be written: nothing there, or a folder. A link there would take what comes back somewhere else. */
async function backFolder(own: ComputerClient, root: string, signal?: AbortSignal): Promise<boolean> {
  const at = await own.call("files.stat", { path: `${root}/${OFFLOAD_DIR}` }, signal ? { signal } : {});
  if (!at.ok && at.error.code !== "not_found") refuse(`${OFFLOAD_DIR}/ could not be read: ${at.error.message}`);
  if (at.ok && at.value.type !== "dir") refuse(`${OFFLOAD_DIR} in your folder is not a folder, and what comes back is written there. Move it away first.`);
  return at.ok;
}
/** A new folder under offload/, by the next number free. */
async function newBackFolder(own: ComputerClient, root: string, signal?: AbortSignal): Promise<string> {
  const options = signal ? { signal } : {};
  if (!(await backFolder(own, root, signal))) {
    value(await own.call("files.mkdir", { path: `${root}/${OFFLOAD_DIR}` }, options), `${OFFLOAD_DIR}/ could not be made`);
    // Kept out of the repository it may stand in, so out of the next copy too.
    value(await writeFile(own, `${root}/${OFFLOAD_DIR}/.gitignore`, Buffer.from("*\n"), options), `${OFFLOAD_DIR}/ could not be written`);
  }
  for (let n = 1; n < 10_000; n++) {
    const name = `${OFFLOAD_DIR}/${n}`;
    if ((await own.call("files.stat", { path: `${root}/${name}` }, options)).ok) continue;
    value(await own.call("files.mkdir", { path: `${root}/${name}` }, options), `${name}/ could not be made`);
    return name;
  }
  return refuse(`${OFFLOAD_DIR}/ is full: clear it first`);
}

/** The files asked for, from the second computer into `into`/files as plain files: their names. */
async function bringBack(deps: OffloadRunDeps, client: ComputerClient, there: string, asked: readonly string[], into: string, behind: Behind, notes: string[], signal: AbortSignal): Promise<string[]> {
  const most = deps.limits?.back ?? OFFLOAD_BACK_BYTES;
  const archive = `${there}.back.tar`;
  const { bytes } = await pack(client, there, archive, most, ["--", ...asked.map((name) => `./${name}`)], signal);
  if (bytes > most) {
    notes.push(`The files asked for come to more than ${Math.floor(most / 1024 / 1024)} MB, so none was brought back.`);
    return [];
  }
  const back: string[] = [];
  const entries = async function* (): AsyncGenerator<TarEntry> {
    for await (const entry of untarPieces(piecesOf(client, archive, most, signal))) {
      const name = inside(entry.name);
      if (entry.type === "dir") continue;
      if (!name || !isPath(name) || entry.type !== "file" || name.split("/").some((part) => part.toLowerCase() === ".git") || back.length >= OFFLOAD_OUT_FILES) {
        behind.add("Not brought back, only plain files are", name || "?");
        continue;
      }
      yield { name, type: "file", mode: 0o644, size: entry.size!, chunks: entry.chunks! };
      back.push(name);
    }
  };
  value(await pushTar(deps.own, `${deps.root}/${into}/files`, tarStream(entries()), { signal }), "the files could not be brought back");
  const none = asked.filter((name) => !back.some((one) => one === name || one.startsWith(`${name}/`)));
  if (none.length) notes.push(`Not there: ${named(none)}`);
  return back;
}

/** Runs one command on the run's second computer, and lets it go. Never throws; never runs the command twice. */
export async function offloadRun(deps: OffloadRunDeps, ask: OffloadAsk): Promise<OffloadAnswer> {
  const { own, root, second, signal } = deps;
  const there = deps.there ?? `${WORK}/repo`;
  const log = deps.log ?? (() => {});
  const checks = heldChecks(deps.redact, log);
  const behind = new Behind();
  const notes: string[] = [];
  const no = (words: string): OffloadAnswer => ({ text: offloadText(words, behind, notes), isError: true });
  let tmp: string | undefined;
  let gone: AbortSignal | undefined;
  let started = false;
  let ended: { readonly code: number | null; readonly signal: string | null; readonly cut?: true } | undefined;
  try {
    await backFolder(own, root, signal);
    const copy = await packed(deps, ask.folder ? `${root}/${ask.folder}` : root, behind, notes, (at) => (tmp = at), checks);
    deps.say?.(`Waiting for a second computer of ${ask.size} processors to start…`);
    const begun = Date.now();
    const had = await second.take(ask.size, signal, deps.check);
    if (!had.ok) return no(had.words);
    const { client } = had.computer;
    gone = had.computer.gone;
    const until = signal ? AbortSignal.any([signal, gone]) : gone;
    deps.say?.("The second computer is there. Copying the repository to it…");
    value(await pushTar(client, there, tarStream(sent(own, copy, until)), { signal: until }), "the repository could not be copied");

    deps.say?.("Waiting for the command on the second computer to end…");
    const ranAt = Date.now();
    let overAt: number | undefined;
    const logFile = `${there}.log`;
    started = true;
    const run = value(await client.call("process.start", { argv: ["sh", "-c", 'exec "$@" 2>&1', "sh", "bash", "-lc", ask.command], cwd: there, log: logFile }, { signal: until }), "the command could not be started");
    const last = deps.limits?.runMs === undefined ? begun + OFFLOAD_LIFE_MS - BACK_MS : ranAt + deps.limits.runMs;
    for (let misses = 0; !ended; ) {
      const left = last - Date.now();
      if (left <= 0) {
        await client.call("process.signal", { id: run.id, signal: "KILL" }, { signal: until });
        ended = { code: null, signal: "KILL", cut: true };
        overAt = Date.now();
        // process.wait answers an end only once all the program wrote is in its log and streams: read before it, they may be short.
        const stoppedMs = deps.limits?.stoppedMs ?? STOPPED_MS;
        const over = await client.call("process.wait", { id: run.id, timeoutMs: stoppedMs }, { signal: until });
        if (!over.ok || over.value.running) notes.push(`The end of its output may be missing: the command was not seen to end within ${stoppedMs / 1000} s of its stop.`);
        break;
      }
      const waited = await client.call("process.wait", { id: run.id, timeoutMs: Math.min(left, 50_000) }, { signal: until });
      // Asked again a few times: a wait that failed says nothing of the command, which is never started again.
      if (!waited.ok) {
        if (until.aborted || (misses += 1) > 3) refuse(waited.error.message);
        await new Promise((resolve) => setTimeout(resolve, 500));
      } else if (!waited.value.running) ended = { code: waited.value.exitCode, signal: waited.value.signal };
      else misses = 0;
    }
    const seconds = Math.round(((overAt ?? Date.now()) - ranAt) / 1000);

    const into = await newBackFolder(own, root, until);
    const output = await tailOf(async (method, params) => value(await client.call(method as "process.read", params as never, { signal: until }), "its output could not be read") as never, run.id, "stdout", TAIL_BYTES);
    const kept = await checks.data(await whole(piecesOf(client, logFile, PROCESS_LOG_BYTES, until)));
    if ("refused" in kept) notes.push(`The whole log was not saved: it ${kept.refused}.`);
    else {
      value(await writeFile(own, `${root}/${into}/log.txt`, typeof kept.data === "string" ? Buffer.from(kept.data) : kept.data, { mode: 0o644, signal: until }), "the log could not be saved");
      notes.push(`Log: ${into}/log.txt${output.size > PROCESS_LOG_BYTES ? ` (its first ${PROCESS_LOG_BYTES / 1024 / 1024} MB)` : ""}`);
    }
    if (ask.files.length) {
      const back = await bringBack(deps, client, there, ask.files, into, behind, notes, until);
      if (back.length) notes.push(`Brought back into ${into}/files/: ${named(back)}`);
    }
    const end = ended.cut ? `Stopped after ${seconds} s: a second computer lives ${OFFLOAD_LIFE_MS / 60_000} minutes at most.` : ended.signal ? `Ended by signal ${ended.signal} after ${seconds} s.` : `Exit code ${ended.code} after ${seconds} s.`;
    return { text: offloadText(end, behind, notes, output), ...(ended.code === 0 ? {} : { isError: true as const }) };
  } catch (error) {
    const words = error instanceof Refused ? error.message : "a step failed";
    if (!(error instanceof Refused)) log(`a second computer's command failed: ${error instanceof Error ? error.message : String(error)}`);
    const why = signal?.aborted ? "the call was stopped" : gone?.aborted ? ((gone.reason as Error | undefined)?.message ?? "it was let go") : words;
    if (!started) return no(`Not run: ${why}.`);
    if (ended) return no(`The command ended (${ended.code === null ? "stopped" : `exit code ${ended.code}`}), but its results were lost: ${why}. It was not run again.`);
    return no(`The second computer was lost before the command ended: ${why}. What it did is gone, and it was not run again.`);
  } finally {
    await second.letGo("its command is over");
    if (tmp && /\/tmp\.[A-Za-z0-9]+$/.test(tmp)) await sh(own, 'rm -rf -- "$1"', [tmp]).catch(() => undefined);
  }
}
