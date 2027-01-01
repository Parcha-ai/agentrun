// One command on the run's second computer (offload-computer.ts), from start to end: the repository packed on the run's
// own computer, read through the runner, unpacked on the second one, the command run there, and what it left brought back.
// It takes plain arguments and a protocol client of the run's own computer, whatever that computer is, so another way to
// ask for it can call the same function.
//
// What crosses: the files git tracks and the new ones it does not ignore, and .git's objects and refs. What never does:
// .git's settings (addresses with keys in them, helpers, hooks), files whose names say they hold secrets, files that hold
// a value the runner keeps secret, and links that lead out of the repository. Each is said, a held value never.
import { createHash, type Hash, randomUUID } from "node:crypto";
import { pipeline, type Transform } from "node:stream";
import { createGunzip, createGzip, gzipSync } from "node:zlib";
import { type ComputerClient, type ComputerError, MAX_CHUNK_BYTES, PROCESS_LOG_BYTES, pullTarStream, pushTar, type Result, type TarEntry, tarStream, untarPieces, WORK, writeFile } from "@parcha/agentrun-computer";
import { splitAt, tailOf } from "../computer-exec.js";
import { sizeEnv } from "../computer-size.js";
import type { OffloadCheck } from "../offload-check.js";
import { OFFLOAD_DIR, OFFLOAD_FILES, type Keep, type OffloadAsk } from "../offload-names.js";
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
/** The most the archives kept for every run's copy may come to in this runner's memory at once, and how long a call waits
 *  for room among them. With no room its archives are read a piece at a time instead, once to check and once to send.
 *  Not counted: what a provider's connection holds of the pulls it is answering, at most two pieces of 64 MiB (the
 *  computer package's TREE_PIECE_BYTES and TREE_PULLS), the pieces on their way to the second computer (SENT_AT_ONCE), and
 *  what the saves of a run's folder hold. */
export const OFFLOAD_HELD_BYTES = 256 * 1024 * 1024;
const ROOM_MS = 60_000;
/** What a tar of one file has beside the file's bytes, at most: its headers, and the zeros at its end. */
const TAR_ROOM = 64 * 1024;
/** How many pieces of the copy are on their way to the second computer at once. */
const SENT_AT_ONCE = 8;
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
  readonly context?: Parameters<OffloadComputers["keep"]>[1];
  /** The host's say on it, asked just before it is made. */
  readonly check?: OffloadCheck;
  readonly redact: Redact;
  readonly signal?: AbortSignal | undefined;
  readonly log?: ((line: string) => void) | undefined;
  /** Told what the call waits for, as each wait begins. */
  readonly say?: (words: string) => void;
  /** Where the repository goes on the second computer. */
  readonly there?: string;
  readonly limits?: { readonly bytes?: number; readonly files?: number; readonly back?: number; readonly runMs?: number; readonly stoppedMs?: number; readonly roomMs?: number };
  /** The room the archives are held in: this runner's one (HELD) unless a test gives its own. */
  readonly room?: CopyRoom;
};
export type OffloadAnswer = { readonly saved?: string[]; readonly text: string; readonly isError?: true };

/** Whether a number a computer said is a size: never a negative one, which would give room instead of taking it. */
const isSize = (n: number | undefined): n is number => Number.isSafeInteger(n) && n! >= 0;

/** The numbers of a line a computer answered, one that is not digits alone as NaN: an empty one is no 0. */
const numbers = (line: string): number[] => line.split(" ").map((word) => (/^\d+$/.test(word) ? Number(word) : Number.NaN));

/** Bytes held against one bound by every call of this runner, first come, first served. */
export class CopyRoom {
  #held = 0;
  readonly #line: { readonly bytes: number; readonly go: () => void }[] = [];
  constructor(readonly max: number) {}
  get held(): number {
    return this.#held;
  }
  get waiting(): number {
    return this.#line.length;
  }
  /** `bytes` of it once they are free: the way to give them back, or undefined where there is never that much, or none
   *  was free within `ms`, or `signal` aborted. */
  async take(bytes: number, ms: number, signal?: AbortSignal): Promise<(() => void) | undefined> {
    if (!isSize(bytes) || bytes > this.max || signal?.aborted) return undefined;
    if (this.#line.length === 0 && this.#held + bytes <= this.max) this.#held += bytes;
    else {
      const got = await new Promise<boolean>((resolve) => {
        const end = (had: boolean) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", late);
          resolve(had);
        };
        const one = { bytes, go: () => end(true) };
        const late = () => {
          this.#line.splice(this.#line.indexOf(one), 1);
          end(false);
          this.#next();
        };
        const timer = setTimeout(late, ms);
        signal?.addEventListener("abort", late, { once: true });
        this.#line.push(one);
      });
      if (!got) return undefined;
    }
    let back = false;
    return () => {
      if (back) return;
      back = true;
      this.#held -= bytes;
      this.#next();
    };
  }
  #next(): void {
    for (let one = this.#line[0]; one && this.#held + one.bytes <= this.max; one = this.#line[0]) {
      this.#line.shift();
      this.#held += one.bytes;
      one.go();
    }
  }
}
const HELD = new CopyRoom(OFFLOAD_HELD_BYTES);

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

const validName = (name: unknown): name is string => typeof name === "string" && /^[a-z0-9-]{1,40}$/.test(name);
/** The call's arguments, or what is wrong with them. */
export function offloadAsk(args: Record<string, unknown>, enabled = false): OffloadAsk | { end: string } | string {
  if ("end" in args || "keep" in args) {
    if (!enabled) return "Keeping a second computer is off.";
    if ("end" in args) return Object.keys(args).length === 1 && validName(args.end) ? { end: args.end } : "Give end the name alone.";
    if ("size" in args) return "Leave size out with keep.";
    if (Object.keys(args).some(k => !["command", "keep", "folder", "files"].includes(k))) return "Give command, keep and optionally folder and files.";
    const keep = args.keep as Partial<Keep>;
    if (!keep || !validName(keep.name)) return "Give keep a name of 1 to 40 lowercase letters, digits or dashes.";
    if (Object.keys(keep).some(k => !["name", "minutes", "because"].includes(k))) return "Give keep only name, minutes and because.";
    if (!Number.isInteger(keep.minutes) || keep.minutes! < 1 || keep.minutes! > 240) return "Give minutes as a whole number from 1 to 240.";
    if (typeof keep.because !== "string" || !keep.because.trim() || keep.because.length > 200 || /[\r\n]|[.!?]\s+\S/.test(keep.because)) return "Give because as one sentence of up to 200 characters.";
  }
  const { command, size, folder, files = [] } = args;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return "command is the shell command to run.";
  const of = OFFLOAD_SIZES.find((one) => one === size);
  if (!args.keep && of === undefined) return `size is ${OFFLOAD_SIZES.join(", ")}: the computer's processors.`;
  if (folder !== undefined && (!isPath(folder) || inside(folder) === undefined)) return "folder is a path in your folder, relative to it, with no .. part.";
  if (!Array.isArray(files) || files.length > OFFLOAD_FILES || !files.every((one) => isPath(one) && inside(one))) return `files is up to ${OFFLOAD_FILES} paths relative to the repository's top, with no .. part.`;
  return { command, ...(of ? { size: of } : { keep: args.keep as Keep }), ...(folder === undefined ? {} : { folder: inside(folder as string)! }), files: files.map((one) => inside(one as string)!) };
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

/** A file's bytes by one tar.pull of it, which a provider may answer from downloads of large pieces, where files.read is a
 *  call a piece. `bytes` is the size the computer said, and the pull ends once more than that came of it, its headers
 *  counted too: what is there in truth is never brought here. */
async function* pulled(client: ComputerClient, path: string, bytes: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  let got = 0;
  let came = 0;
  const counted = async function* () {
    for await (const piece of pullTarStream(client, path, signal ? { signal } : {}).chunks) {
      came += piece.length;
      if (came > bytes + TAR_ROOM) refuse("a file grew while it was read");
      yield piece;
    }
  };
  for await (const entry of untarPieces(counted())) {
    if (entry.type !== "file") break;
    if (entry.size! > bytes) refuse("a file grew while it was read");
    for await (const piece of entry.chunks!) {
      got += piece.length;
      if (got > bytes) refuse("a file grew while it was read");
      yield piece;
    }
    break;
  }
  if (got < bytes) throw new Error(`a pull ended at ${got} of ${bytes} bytes`);
}
/** `source` through one of zlib's streams; what either throws, this throws. */
async function* through(source: AsyncIterable<Uint8Array>, turn: Transform): AsyncGenerator<Uint8Array> {
  pipeline(source, turn, () => {});
  yield* turn as AsyncIterable<Uint8Array>;
}
/** A gzip's bytes unpacked, never more than `most` of them. */
async function* unpacked(source: AsyncIterable<Uint8Array>, most: number): AsyncGenerator<Uint8Array> {
  let got = 0;
  for await (const piece of through(source, createGunzip({ chunkSize: MAX_CHUNK_BYTES }))) {
    got += piece.length;
    if (got > most) refuse("a file grew while it was read");
    yield piece;
  }
}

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
/** $1 the repository's top, $2 LIST's folder with the names that go in tree.names.gz, $3 the most bytes of both archives,
 *  $4 1 where .git's files go too. Writes tree.gz and history.gz, each a gzip of an archive cut at the most it may be, and
 *  prints a line for each: the archive's size, the gzip's size and tar's exit code. */
const PACK_GZ = `cd -- "$1" || exit 1; tmp=$2; most=$3
gzip -dc < "$tmp/tree.names.gz" > "$tmp/tree" || exit 1
one() {
  { { tar -cf - --null --no-recursion -T "$tmp/$1" 2>/dev/null; echo $? > "$tmp/$1.code"; } | head -c "$(($2 + 1))" | tee /dev/fd/3 | wc -c > "$tmp/$1.size"; } 3>&1 | gzip -1 > "$tmp/$1.gz" || exit 1
  size=$(($(cat "$tmp/$1.size")))
  echo "$size $(($(wc -c < "$tmp/$1.gz"))) $(cat "$tmp/$1.code")"
}
one tree "$most"
[ "$size" -gt "$most" ] || [ "$4" != 1 ] || one history "$((most - size))"`;
/** $1 the gzip that was sent, $2 its size, $3 the folder it is unpacked into. */
const UNPACK = `[ "$(($(wc -c < "$1")))" = "$2" ] || { echo "it did not come whole" >&2; exit 1; }
umask 022; mkdir -p -- "$3" && { gzip -dc < "$1" || : > "$1.bad"; } | tar -xpof - -C "$3" && [ ! -e "$1.bad" ]
code=$?; rm -f -- "$1" "$1.bad"; exit $code`;

// Extract to a fresh folder. Only paths from the previous copy go away. Never follow
// a link left by a program in the old tree when removing or replacing a path.
const REFRESH = `set -eu
stage=$(mktemp -d "$3.stage.XXXXXXXX")
trap 'rm -rf -- "$stage" "$1"' EXIT
[ "$(wc -c < "$1")" -eq "$2" ]
tar -xzof "$1" -C "$stage"
python3 - "$stage" "$3" <<'PYTHON'
import filecmp, json, os, pathlib, shutil, sys
src, dst = map(pathlib.Path, sys.argv[1:])
manifest = dst.with_suffix(".copied")
def remove(p):
    if p.is_symlink() or p.is_file(): p.unlink()
    elif p.is_dir(): shutil.rmtree(p)
if dst.is_symlink(): dst.unlink()
dst.mkdir(exist_ok=True)
old = json.loads(manifest.read_text()) if manifest.is_file() and not manifest.is_symlink() else []
if manifest.is_symlink(): manifest.unlink()
copied = []
def move(folder, to):
    for child in folder.iterdir():
        target = to / child.name
        if not child.is_symlink() and child.is_dir():
            if target.is_symlink() or not target.is_dir(): remove(target)
            target.mkdir(exist_ok=True)
            move(child, target)
        else:
            copied.append(str(target.relative_to(dst)))
            if target.is_symlink():
                if child.is_symlink() and os.readlink(child) == os.readlink(target): continue
            elif target.is_dir(): remove(target)
            elif target.is_file() and not child.is_symlink():
                if child.stat().st_mode == target.stat().st_mode and filecmp.cmp(child, target, shallow=False): continue
            os.replace(child, target)
move(src, dst)
for name in set(old) - set(copied):
    path = pathlib.Path(name)
    if path.is_absolute() or not path.parts or ".." in path.parts: continue
    p = dst / path
    if not any(q.is_symlink() for q in p.parents) and (p.is_file() or p.is_symlink()): p.unlink()
manifest.write_text(json.dumps(copied))
PYTHON`;

async function pack(client: ComputerClient, from: string, to: string, most: number, what: readonly string[], signal?: AbortSignal): Promise<{ readonly bytes: number; readonly code: number }> {
  const ran = await sh(client, PACK, [from, to, String(most + 1), ...what], signal);
  const [bytes, code] = ran.out.trim().split(/\s+/).map(Number);
  if (ran.failed !== undefined || !isSize(bytes)) refuse(`the files could not be packed: ${ran.failed ?? "no answer"}`);
  return { bytes, code: code ?? 1 };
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

/** One gzipped archive on the run's own computer: its size, its size unpacked, and which of its entries go. */
type Archive = { readonly path: string; readonly bytes: number; readonly unpacked: number; readonly go: ReadonlySet<string> };
/** The repository packed on the run's own computer. `held`: the tree's gzip as it was checked, where there was room for
 *  it. With none, it is read there again to be sent, and `sum` is the sum of what was checked. */
type Packed = { readonly tree: Archive; readonly held?: readonly Uint8Array[]; readonly sum: string; readonly git?: Archive };
/** What a call has beside its arguments: the time each part took, by name, and its bytes in this runner's memory. */
type Call = { readonly lap: (part: string) => void; readonly made: (tmp: string) => void; readonly holds: (back: () => void) => void };

async function packed(deps: OffloadRunDeps, folder: string, behind: Behind, notes: string[], call: Call, checks: HeldChecks): Promise<Packed> {
  const { own, signal } = deps;
  const most = deps.limits?.bytes ?? OFFLOAD_OUT_BYTES;
  const files = deps.limits?.files ?? OFFLOAD_OUT_FILES;
  const tooMuch = (what: string): never => refuse(`the repository has more than ${what} to copy, the most a second computer takes. Offload a smaller repository, or let git ignore what the command doesn't need.`);
  const listed = await sh(own, LIST, [folder, deps.root], signal);
  if (listed.failed !== undefined) refuse(`only a git repository can be copied, and git answered: ${listed.failed}`);
  const [root, top, tmp, rest] = listed.out.split("\n");
  if (!root || !top || !tmp || rest !== "") refuse("the repository's folder has a name that can't be copied");
  call.made(tmp!);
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
  const history = (await names("history")).filter((name) => isPath(name) && inside(name) === name);
  const both = history.length > 0 && history.length + go.length <= files;
  call.lap("list");
  value(await writeFile(own, `${tmp}/tree.names.gz`, gzipSync(go.map((name) => `./${name}\0`).join("")), signal ? { signal } : {}), "the list of files could not be written");
  const ran = await sh(own, PACK_GZ, [top!, tmp!, String(most), both ? "1" : ""], signal);
  const [tree, git] = ran.out.trim().split("\n").map(numbers);
  // git's line is left out where git doesn't go, or the files alone are past the bound; one that is there is held to the same.
  if (ran.failed !== undefined || !tree || ![tree, ...(git ? [git] : [])].every((line) => line.length === 3 && line.every(isSize))) refuse(`the files could not be packed: ${ran.failed ?? "no answer"}`);
  const [size, bytes, code] = tree as [number, number, number];
  if (size > most) tooMuch(`${Math.floor(most / 1024 / 1024)} MB`);
  const gitFits = git !== undefined && git[0]! <= most - size;
  const gitGoes = gitFits && git[2]! <= 1;
  // 1: tar saw a file change as it read it, which may be there as a mix of both; 2: one could not be read, or is gone.
  if (code > 0 || (gitGoes && git[2]! > 0)) notes.push("Some files changed or went while they were copied.");
  call.lap("pack");

  // Held here whole where there is room: read once, and what is sent is what was checked.
  let held: Uint8Array[] | undefined;
  const give = await (deps.room ?? HELD).take(bytes, deps.limits?.roomMs ?? ROOM_MS, signal);
  if (give) {
    const kept: Uint8Array[] = [];
    // Let go of here too: the call outlives its copy by as long as the command runs.
    call.holds(() => {
      kept.length = 0;
      give();
    });
    try {
      for await (const piece of pulled(own, `${tmp}/tree.gz`, bytes, signal)) kept.push(piece);
      held = kept;
    } catch (error) {
      if (error instanceof Refused || signal?.aborted) throw error;
      deps.log?.(`a second computer's copy is read a piece at a time: ${error instanceof Error ? error.message : String(error)}`);
      kept.length = 0;
      give();
    }
  }
  call.lap("read");

  // Read once before anything is rented: which files hold a value the runner keeps secret, and what each entry is.
  const goes = new Set<string>();
  const checked = createHash("sha256");
  for await (const entry of untarPieces(unpacked(summed(of(own, { path: `${tmp}/tree.gz`, bytes }, held, signal), checked), size))) {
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
  call.lap("check");
  const copy = { tree: { path: `${tmp}/tree.gz`, bytes, unpacked: size, go: goes }, sum: checked.digest("hex"), ...(held ? { held } : {}) };
  if (gitGoes) return { ...copy, git: { path: `${tmp}/history.gz`, bytes: git![1]!, unpacked: git![0]!, go: new Set(history) } };
  if (gitFits) notes.push("Git's history could not be read whole, so git doesn't work there.");
  else notes.push(history.length ? "Git's history was too large to copy with the files, so git doesn't work there." : "Git's history was not copied (it is kept outside the repository's folder), so git doesn't work there.");
  return copy;
}

/** An archive's gzip: as held, or read on the run's own computer a piece at a time. */
const of = (own: ComputerClient, { path, bytes }: Pick<Archive, "path" | "bytes">, held?: readonly Uint8Array[], signal?: AbortSignal): AsyncIterable<Uint8Array> =>
  held ? (async function* () { yield* held; })() : piecesOf(own, path, bytes, signal);

/** `source` as it is, each of its bytes in `sum` too. */
async function* summed(source: AsyncIterable<Uint8Array>, sum: Hash): AsyncGenerator<Uint8Array> {
  for await (const piece of source) {
    sum.update(piece);
    yield piece;
  }
}

/** What is sent: each archive's entries that go, and settings of the copy's own for git. `read`: the sum of
 *  the tree's bytes as they are read for it. */
async function* sent(own: ComputerClient, copy: Packed, read: Hash, signal?: AbortSignal): AsyncGenerator<TarEntry> {
  if (copy.git) for (const name of [".git", ".git/objects", ".git/refs"]) yield { name, type: "dir", mode: 0o755 };
  const each: [Archive, AsyncIterable<Uint8Array>][] = [[copy.tree, summed(of(own, copy.tree, copy.held, signal), read)]];
  if (copy.git) each.push([copy.git, copy.held ? pulled(own, copy.git.path, copy.git.bytes, signal) : of(own, copy.git, undefined, signal)]);
  for (const [{ go, unpacked: size }, source] of each) {
    for await (const entry of untarPieces(unpacked(source, size))) {
      const name = inside(entry.name);
      if (name === undefined || !go.has(name)) continue;
      if (entry.type === "file") yield { name, type: "file", mode: entry.mode & 0o755, size: entry.size!, chunks: entry.chunks! };
      else if (entry.type === "symlink" && staysIn(name, entry.link ?? "")) yield { name, type: "symlink", mode: 0o777, link: entry.link! };
    }
  }
  if (copy.git) yield { name: ".git/config", type: "file", mode: 0o644, body: Buffer.from("[core]\n\trepositoryformatversion = 0\n\tbare = false\n") };
}

/** `source` in pieces of one call's most, the last one shorter. */
async function* evenly(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  let held: Uint8Array[] = [];
  let size = 0;
  for await (const piece of source) {
    held.push(piece);
    size += piece.length;
    if (size < MAX_CHUNK_BYTES) continue;
    const all = Buffer.concat(held);
    let at = 0;
    for (; all.length - at >= MAX_CHUNK_BYTES; at += MAX_CHUNK_BYTES) yield all.subarray(at, at + MAX_CHUNK_BYTES);
    held = [all.subarray(at)];
    size = all.length - at;
  }
  if (size) yield Buffer.concat(held);
}

/** `source` written to a new file at `path`, SENT_AT_ONCE pieces on their way at once, each at its own offset: its size.
 *  Throws in words at the first piece refused, once none is on its way. */
async function sendFile(client: ComputerClient, path: string, source: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<number> {
  let size = 0;
  let failed: string | undefined;
  const going = new Set<Promise<void>>();
  try {
    for await (const piece of evenly(source)) {
      signal.throwIfAborted();
      const offset = size;
      size += piece.length;
      const one = client.call("files.write", { path, data: piece.toString("base64"), ...(offset ? { offset } : { mode: 0o600, parents: true }) }, { signal }).then(
        (wrote) => void (wrote.ok || (failed ??= wrote.error.message)),
        (error: unknown) => void (failed ??= error instanceof Error ? error.message : String(error)),
      ).finally(() => going.delete(one));
      going.add(one);
      // The first makes the file; the rest write into it.
      if (offset === 0) await one;
      else if (going.size >= SENT_AT_ONCE) await Promise.race(going);
      if (failed !== undefined) break;
    }
  } finally {
    await Promise.all(going);
  }
  return failed === undefined ? size : refuse(`the repository could not be copied: ${failed}`);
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

/** What the agent is told where a save of the run's folder failed with `error` before its command was started. */
function unsavedWords({ unlanded }: ComputerError, redact: Redact): string {
  const which = unlanded?.map((one) => redact(one).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 300)).join("; ");
  return `Not run: the run's files have to be saved first, and that failed${which ? ` (${which})` : ""}. The command did not run, here or on a second computer. Make the same call again.`;
}

/** Runs one command on the run's second computer, and lets it go. Never throws; never runs the command twice. */
export async function offloadRun(given: OffloadRunDeps, ask: OffloadAsk): Promise<OffloadAnswer> {
  /** The last save of the run's folder that failed after a step on its own computer: its error's words, and the agent's. */
  let unsaved: { readonly error: string; readonly words: string } | undefined;
  const own: ComputerClient = {
    close: () => given.own.close(),
    call: async (method, params, options) => {
      const answer = await given.own.call(method, params, { ...options, keepAnswer: true });
      if (!answer.ok && "answer" in answer.error) unsaved = { error: answer.error.message, words: unsavedWords(answer.error, given.redact) };
      return answer;
    },
  };
  const deps = { ...given, own };
  const { root, second, signal } = deps;
  const there = deps.there ?? `${WORK}/repo`;
  const log = deps.log ?? (() => {});
  const checks = heldChecks(deps.redact, log);
  const behind = new Behind();
  const notes: string[] = [];
  const no = (words: string): OffloadAnswer => ({ text: offloadText(words, behind, notes), isError: true });
  let tmp: string | undefined;
  let gone: AbortSignal | undefined;
  let started = false;
  let keptCall: import("./keep-computer.js").KeptCall | undefined;
  let release = (): void => {};
  let lapAt = Date.now();
  const laps: string[] = [];
  const lap = (part: string): void => {
    const now = Date.now();
    laps.push(`${part}_ms=${now - lapAt}`);
    lapAt = now;
  };
  let ended: { readonly code: number | null; readonly signal: string | null; readonly cut?: true } | undefined;
  try {
    await backFolder(own, root, signal);
    const copy = await packed(deps, ask.folder ? `${root}/${ask.folder}` : root, behind, notes, { lap, made: (at) => (tmp = at), holds: (back) => (release = back) }, checks);
    if (!ask.keep) deps.say?.(`Waiting for a second computer of ${ask.size ?? 2} processors to start…`);
    const begun = Date.now();
    const had = ask.keep ? await second.keep(ask.keep, { ...deps.context!, say: deps.say }, signal) : await second.take(ask.size, signal, deps.check);
    if (!had.ok) return no(had.words);
    const { client } = had.computer;
    if ("before" in had.computer) keptCall = had.computer as import("./keep-computer.js").KeptCall;
    gone = had.computer.gone;
    if (had.computer.note) notes.push(had.computer.note);
    const until = signal ? AbortSignal.any([signal, gone]) : gone;
    lap("order");
    deps.say?.("The second computer is there. Copying the repository to it…");
    const once = copy.held !== undefined;
    const read = createHash("sha256");
    const size = await sendFile(client, `${there}.tar.gz`, through(tarStream(sent(own, copy, read, until)), createGzip({ level: 1 })), until);
    release();
    lap("send");
    // Not what was checked: a program of the run's changed the archive between its two reads. Nothing of it is unpacked there.
    if (read.digest("hex") !== copy.sum) refuse("the repository's copy changed after it was checked");
    const laid = await sh(client, keptCall ? REFRESH : UNPACK, [`${there}.tar.gz`, String(size), there], until);
    if (laid.failed !== undefined) refuse(`the repository could not be copied: ${laid.failed}`);
    lap("unpack");
    laps.push(`files=${copy.tree.go.size}`, `tree_bytes=${copy.tree.unpacked}`, `tree_gzip=${copy.tree.bytes}`, `git_gzip=${copy.git?.bytes ?? 0}`, `sent_bytes=${size}`, `read=${once ? "once" : "twice"}`);
    log(`a second computer's copy: ${laps.splice(0).join(" ")}`);

    deps.say?.("Waiting for the command on the second computer to end…");
    const ranAt = Date.now();
    let overAt: number | undefined;
    const logFile = keptCall ? `${there}.${randomUUID()}.log` : `${there}.log`;
    if (keptCall && !await keptCall.before()) refuse("the claim or the kept computer ended");
    started = true;
    // Losing the start reply must never leave an unrecorded command running. Only a shell
    // waiting for a line can outlive that reply, for at most thirty seconds.
    const shell = keptCall ? ["bash", "-c", 'read -t 30 -r && exec "$@" </dev/null 2>&1'] : ["sh", "-c", 'exec "$@" 2>&1'];
    const run = value(await client.call("process.start", { argv: [...shell, "sh", "bash", "-lc", ask.command], cwd: there, log: logFile,
      env: sizeEnv(ask.keep ? { cpus: 2, memory_gb: 4 } : { cpus: ask.size, memory_gb: ask.size * 4 }),
      ...(keptCall ? { stdin: true, orphans: "keep" as const } : {}) }, { signal: until }), "the command could not be started");
    if (keptCall) {
      if (!await keptCall.started(run.id) || !await keptCall.before()) refuse("the claim or the kept computer ended");
      value(await client.call("process.write", { id: run.id, data: Buffer.from("go\n").toString("base64"), close: true }, { signal: until }), "the command could not be started");
    }
    const last = deps.limits?.runMs === undefined ? (keptCall ? ranAt + OFFLOAD_LIFE_MS : begun + OFFLOAD_LIFE_MS - BACK_MS) : ranAt + deps.limits.runMs;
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
    await keptCall?.finished();
    const seconds = Math.round(((overAt ?? Date.now()) - ranAt) / 1000);

    const into = await newBackFolder(own, root, until);
    const output = await tailOf(async (method, params) => value(await client.call(method as "process.read", params as never, { signal: until }), "its output could not be read") as never, run.id, "stdout", TAIL_BYTES);
    const kept = await checks.data(await whole(piecesOf(client, logFile, PROCESS_LOG_BYTES, until)));
    if ("refused" in kept) notes.push(`The whole log was not saved: it ${kept.refused}.`);
    else {
      value(await writeFile(own, `${root}/${into}/log.txt`, typeof kept.data === "string" ? Buffer.from(kept.data) : kept.data, { mode: 0o644, signal: until }), "the log could not be saved");
      notes.push(`Log: ${into}/log.txt${output.size > PROCESS_LOG_BYTES ? ` (its first ${PROCESS_LOG_BYTES / 1024 / 1024} MB)` : ""}`);
    }
    let saved: string[] | undefined;
    if (ask.files.length) {
      const back = await bringBack(deps, client, there, ask.files, into, behind, notes, until);
      if (back.length) saved = back.map(name => into + "/files/" + name);
      if (back.length) notes.push(`Brought back into ${into}/files/: ${named(back)}`);
    }
    const end = ended.cut && keptCall ? `Stopped after ${seconds} s. A command can run for one hour. The computer stays. Start a server in the background.` : ended.cut ? `Stopped after ${seconds} s: a second computer lives ${OFFLOAD_LIFE_MS / 60_000} minutes at most.` : ended.signal ? `Ended by signal ${ended.signal} after ${seconds} s.` : `Exit code ${ended.code} after ${seconds} s.`;
    return { ...(saved ? { saved } : {}), text: offloadText(end, behind, notes, output), ...(ended.code === 0 ? {} : { isError: true as const }) };
  } catch (error) {
    const words = error instanceof Refused ? error.message : "a step failed";
    if (!(error instanceof Refused)) log(`a second computer's command failed: ${error instanceof Error ? error.message : String(error)}`);
    const why = signal?.aborted ? "the call was stopped" : gone?.aborted ? ((gone.reason as Error | undefined)?.message ?? "it was let go") : words;
    if (!started) return no(unsaved && why.includes(unsaved.error) ? unsaved.words : `Not run: ${why}.`);
    if (ended) return no(`The command ended (${ended.code === null ? "stopped" : `exit code ${ended.code}`}), but its results were lost: ${why}. It was not run again.`);
    if (keptCall) return no(`The command was interrupted: ${why}. It was not run again.`);
    return no(`The second computer was lost before the command ended: ${why}. What it did is gone, and it was not run again.`);
  } finally {
    release();
    if (laps.length) log(`a second computer's copy, not finished: ${laps.join(" ")}`);
    if (keptCall) await keptCall.close();
    else if (!ask.keep) await second.letGo("its command is over");
    if (tmp && /\/tmp\.[A-Za-z0-9]+$/.test(tmp)) await sh(own, 'rm -rf -- "$1"', [tmp]).catch(() => undefined);
  }
}
