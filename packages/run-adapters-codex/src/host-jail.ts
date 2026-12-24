// The code-mode host under agentrun-jail. Codex runs a code-mode model's `exec` in its own host,
// `codex-code-mode-host`, which it finds from its own executable's real path and from nowhere else (verify.ts
// codeModeHostOf): in its package's layout, `codex-resources/codex-code-mode-host` first. This module's wrapper goes
// there, and runs the package's real host (`bin/codex-code-mode-host`, CODE_MODE_HOST_SHA256's) under agentrun-jail:
// no environment, no descriptor but stdio, no_new_privs, Landlock to the host alone, the script seccomp filter with an
// AF_UNIX socketpair (the host opens one as it starts), the uid's tasks and its CPU capped, and its writable memory
// bounded by RLIMIT_DATA (its V8 reserves about 1.35 TiB of address space it never touches).
//
// The setting is serve's script jail's (AGENTRUN_SCRIPT_JAIL, AGENTRUN_SCRIPT_JAIL_PATH, packages/serve's
// script-jail.ts): off (unset or "off": the host runs as Codex starts it, which the adapter logs once), or required (a
// code-mode model's session opens only with the wrapper in place and the jail there, the host jailed; else it is
// refused in words, and nothing runs). The adapter tells the wrapper which in Codex's environment
// (AGENTRUN_CODE_MODE_HOST_JAIL); the wrapper refuses to run anything when it is told neither. Written for AgentRun.
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

/** Serve's script-jail setting, which the host's jail follows, the jail's binary it names, and the jail's path in the image. */
export const SCRIPT_JAIL_ENV = "AGENTRUN_SCRIPT_JAIL";
export const SCRIPT_JAIL_PATH_ENV = "AGENTRUN_SCRIPT_JAIL_PATH";
export const SCRIPT_JAIL_BINARY = "/usr/local/bin/agentrun-jail";
/** What the adapter tells the wrapper, in Codex's environment: the jail's absolute path, or "off". */
export const HOST_JAIL_ENV = "AGENTRUN_CODE_MODE_HOST_JAIL";
/** With the jail, the real host's path as the adapter checked it: the wrapper execs that, never a name. */
export const HOST_PATH_ENV = "AGENTRUN_CODE_MODE_HOST_PATH";

/** The host's jail as the setting says: off, required (with the jail's binary), or a value that is neither. */
export type CodeModeHostJail = { readonly mode: "off" } | { readonly mode: "required"; readonly binary: string } | { readonly mode: "misset"; readonly value: string };

/** What the setting in `env` says, as serve's scriptJailOf reads it. */
export function codeModeHostJailOf(env: NodeJS.ProcessEnv = process.env): CodeModeHostJail {
  const value = env[SCRIPT_JAIL_ENV]?.trim() ?? "";
  if (value === "" || value === "off") return { mode: "off" };
  if (value === "required") return { mode: "required", binary: env[SCRIPT_JAIL_PATH_ENV]?.trim() || SCRIPT_JAIL_BINARY };
  return { mode: "misset", value };
}

/** The jail's flags for the host (packages/serve/runas/jail, host_test.go's hostFlags):
 *  - --group-leader-ok: Codex starts its host as a process-group leader of its own, where setsid answers EPERM; the
 *    jail then runs it only with no controlling terminal, its filter refusing TIOCSTI and TIOCLINUX;
 *  - --unix-pairs: the host opens one AF_UNIX socketpair as it starts (its runtime's signal driver); every socket
 *    stays refused;
 *  - --memory 2 TiB, --data 1.5 GiB: V8's sandbox reserves about 1.35 TiB it never touches (VmPeak 1452344928 kB, measured
 *    on 0.174.0), which RLIMIT_DATA does not count; its writable memory is about 0.51 GiB (VmData 539448 kB) with
 *    no script, so its scripts have about 1 GiB of it (scripts.ts LOST_SCRIPT says so to the model);
 *  - --cpu 86400: the host lives as long as Codex's app-server, every script of the session in it;
 *  - --threads 8192, --threads-hard-ok: RLIMIT_NPROC counts every task of the uid, and the host, which lives as long as
 *    Codex does, starts threads as it needs them (21 at rest): 256, a script's headroom, failed its next thread once the
 *    uid's other tasks grew past it (a yielded cell ended "code-mode host transport failed"). Its filter refuses a clone
 *    that is no thread, so this bounds only its threads; each is a task whose kernel stack RLIMIT_DATA does not count,
 *    about 160 MiB at 8192. Where the hard RLIMIT_NPROC in force is lower, the host gets that hard limit;
 *  - --hold-stops: a platform that stops a machine may signal every process in it. Codex blocks those signals for itself
 *    (host/machine.ts HOLD_STOPS) and clears that for its host, which one ended with its script, failing the run. */
export const HOST_JAIL_FLAGS: readonly string[] = Object.freeze(["--group-leader-ok", "--unix-pairs", "--threads-hard-ok", "--memory", "2199023255552", "--data", "1610612736", "--cpu", "86400", "--threads", "8192", "--hold-stops"]);

const HOST = "codex-code-mode-host";

/** The wrapper, byte for byte (CODE_MODE_HOST_WRAPPER_SHA256 is its sha256). It runs only as Codex runs its host (by its
 *  absolute path, `--listen grpc+stdio://`), and only the real host beside it, in `bin/`. */
export const CODE_MODE_HOST_WRAPPER = `#!/bin/sh
# codex-code-mode-host, jailed: written by @parcha/agentrun-harness-codex where Codex looks for its code-mode host
# first, and checked against CODE_MODE_HOST_WRAPPER_SHA256 before Codex runs. It runs the package's real host
# (bin/${HOST}, checked against CODE_MODE_HOST_SHA256) under the jail ${HOST_JAIL_ENV} names, which the
# adapter sets: an absolute path runs it jailed; "off" runs it as Codex would; anything else runs nothing. Jailed,
# both are the real paths the adapter checked (the jail's, and the host's in ${HOST_PATH_ENV}), never a name a link
# could point elsewhere by the time they run.
fail() { echo "${HOST} (jailed): $1; nothing ran" >&2; exit 126; }
[ "$#" -eq 2 ] && [ "$1" = --listen ] && [ "$2" = grpc+stdio:// ] || fail "Codex passed arguments this wrapper does not know"
case $0 in /*/codex-resources/${HOST}) ;; *) fail "it was not started by its absolute path" ;; esac
case \${${HOST_JAIL_ENV}-} in
off) exec "\${0%/codex-resources/${HOST}}/bin/${HOST}" --listen grpc+stdio:// ;;
/*) case \${${HOST_PATH_ENV}-} in /*) ;; *) fail "${HOST_PATH_ENV} names no host" ;; esac
  exec "$${HOST_JAIL_ENV}" exec --parent "$PPID" ${HOST_JAIL_FLAGS.join(" ")} --read "$${HOST_PATH_ENV}" -- "$${HOST_PATH_ENV}" --listen grpc+stdio:// ;;
*) fail "${HOST_JAIL_ENV} names no jail" ;;
esac
`;

export const sha256Of = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The package Codex at real path `exe` runs in, by Codex's own rule (install-context.rs CodexPackageLayout): its folder
 *  is `bin`, with a codex-package.json beside it. Undefined for any other layout, where no wrapper can go. */
export function codexPackageOf(exe: string): string | undefined {
  const bin = dirname(exe);
  if (bin.split("/").at(-1) !== "bin") return undefined;
  const pkg = dirname(bin);
  return isFile(join(pkg, "codex-package.json")) ? pkg : undefined;
}

/** Where the wrapper goes for Codex at real path `exe` (codex-resources/, which Codex reads first), and the real host
 *  it runs (bin/): undefined outside a package's layout. */
export function hostWrapperOf(exe: string): { wrapper: string; host: string } | undefined {
  const pkg = codexPackageOf(exe);
  return pkg ? { wrapper: join(pkg, "codex-resources", HOST), host: join(pkg, "bin", HOST) } : undefined;
}

/** Whether the file at `path` is the wrapper, byte for byte. */
export function isHostWrapper(path: string): boolean {
  try {
    return readFileSync(path, "utf8") === CODE_MODE_HOST_WRAPPER;
  } catch {
    return false;
  }
}

/** Writes the wrapper into the package Codex at real path `exe` runs in (an install's step: serve's, as it installs
 *  Codex, and CI's), in place whole (a temporary file renamed over), readable and runnable by every user. Throws when
 *  Codex is in no package's layout, or its package has no real host in bin/ or no codex-resources/ to write into. */
export function installHostWrapper(exe: string): string {
  const at = hostWrapperOf(exe);
  if (!at) throw new Error(`Codex at ${exe} is in no package's layout (a codex-package.json beside its bin/): no wrapper can go where it looks for its code-mode host`);
  if (!isFile(at.host)) throw new Error(`Codex's package holds no ${HOST} at ${at.host} for the wrapper to run`);
  if (!existsSync(dirname(at.wrapper))) throw new Error(`Codex's package has no ${dirname(at.wrapper)}`);
  if (isHostWrapper(at.wrapper)) return at.wrapper;
  const next = `${at.wrapper}.${process.pid}.next`;
  writeFileSync(next, CODE_MODE_HOST_WRAPPER, { mode: 0o755 });
  chmodSync(next, 0o755);
  renameSync(next, at.wrapper);
  return at.wrapper;
}

/** Links a walk follows before it gives up, as the kernel's own limit (MAXSYMLINKS). */
const MAX_LINKS = 40;

/** The walk of `path` to the file it names, link by link, as the kernel resolves it at exec: every folder entry on every
 *  hop lstat'd, a link's target (absolute, or relative to the folder that holds the link) spliced in before the rest of
 *  the path, so a link anywhere (a folder link mid-path, a link to a link) is seen and checked as an entry of its own.
 *  `reach` says why the users the walk keeps out could change an entry (`link` when it is one), `last` why they could
 *  write the file at the end. Returns the real path the walk ends at and the entries it went through, or the first why. */
function walkWith(path: string, reach: (at: string, link: boolean) => string | undefined, last: (at: string) => string | undefined): { real: string; entries: string[] } | { why: string } {
  if (!isAbsolute(path)) return { why: `${path} is not an absolute path` };
  const entries: string[] = [sep];
  const root = reach(sep, false);
  if (root) return { why: root };
  let at: string = sep;
  let rest = path.split(sep).filter(Boolean);
  let links = 0;
  while (rest.length) {
    const name = rest.shift()!;
    if (name === ".") continue;
    if (name === "..") {
      at = dirname(at);
      continue;
    }
    const next = at === sep ? `${sep}${name}` : `${at}${sep}${name}`;
    let link = false;
    try {
      link = lstatSync(next).isSymbolicLink();
    } catch {}
    const why = reach(next, link);
    if (why) return { why };
    entries.push(next);
    if (!link) {
      at = next;
      continue;
    }
    if (++links > MAX_LINKS) return { why: `${path} goes through more than ${MAX_LINKS} links` };
    const target = readlinkSync(next);
    rest = [...target.split(sep).filter(Boolean), ...rest];
    if (isAbsolute(target)) at = sep;
  }
  const end = last(at);
  return end ? { why: end } : { real: at, entries };
}

/** walkWith's lstat of one entry: it, or why it can't be read. */
function entryOf(at: string): import("node:fs").Stats | string {
  try {
    return lstatSync(at);
  } catch (error) {
    return `${at} can't be read: ${(error as NodeJS.ErrnoException).code}`;
  }
}

/** Whether the file system with device number `dev` is beyond the reach of a process that owns some of its entries, from
 *  that process's own facts: `mountinfo` (its /proc/self/mountinfo) mounts it at least once and only read-only, so
 *  neither an entry nor its folder can be changed, renamed or added to through any path it sees; and `status` (its
 *  /proc/self/status) says it holds no capability (permitted, effective, ambient) and has no_new_privs, so it can't
 *  remount one read-write, nor exec its way to a capability that could. A run walled in a namespace of its own (a tmpfs
 *  root of its uid's, remounted read-only, every capability dropped) owns its / and the folders made on the way to
 *  what is bound into it, and can change none of them. */
export function heldReadOnly(dev: bigint, mountinfo: string, status: string): boolean {
  const field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)\\s*$`, "m").exec(status)?.[1];
  const none = (name: string) => {
    const hex = field(name);
    return hex !== undefined && /^[0-9a-f]+$/i.test(hex) && BigInt(`0x${hex}`) === 0n;
  };
  if (!none("CapPrm") || !none("CapEff") || !none("CapAmb") || field("NoNewPrivs") !== "1") return false;
  let mounts = 0;
  for (const line of mountinfo.split("\n")) {
    // mount ID, parent ID, major:minor, root, mount point, the mount's own options (ro or rw first), ...
    const fields = line.split(" ");
    const numbers = /^(\d+):(\d+)$/.exec(fields[2] ?? "");
    if (!numbers || fields.length < 6) continue;
    const major = BigInt(numbers[1]!);
    const minor = BigInt(numbers[2]!);
    // glibc's makedev, as stat(2) gives st_dev.
    const id = ((major & 0xfffff000n) << 32n) | ((major & 0xfffn) << 8n) | ((minor & 0xffffff00n) << 12n) | (minor & 0xffn);
    if (id !== dev) continue;
    mounts += 1;
    if (!fields[5]!.split(",").includes("ro")) return false;
  }
  return mounts > 0;
}

/** heldReadOnly for the entry at `at`, from this process's /proc: false when any of it can't be read. */
function heldHere(at: string): boolean {
  try {
    return heldReadOnly(lstatSync(at, { bigint: true }).dev, readFileSync("/proc/self/mountinfo", "utf8"), readFileSync("/proc/self/status", "utf8"));
  } catch {
    return false;
  }
}

/** The walk of `path` (walkWith) for the run user (`uid`). Each entry must be beyond its reach: not its own (an owner
 *  can make it writable or retarget a link) unless on a file system it can't change at all (heldReadOnly), and in a
 *  folder it can't write (a folder it writes lets it rename the entry away and put another, or another link, there),
 *  unless the folder is sticky and the entry is not its own. The file at the end must not be writable by it either.
 *  Writable is access(2)'s answer, so `uid` is this process's. Root can change any file. */
export function walkBeyond(path: string, uid: number = process.getuid?.() ?? -1): { real: string; entries: string[] } | { why: string } {
  if (uid === 0) return { why: "the run user is root, which can change any file" };
  return walkWith(
    path,
    (at, link) => {
      const entry = entryOf(at);
      if (typeof entry === "string") return entry;
      const what = link ? `, a link on the way to ${path}` : "";
      if (entry.uid === uid && !heldHere(at)) return `${at} is the run user's (uid ${uid})${what}`;
      if (at === sep) return undefined;
      const folder = dirname(at);
      if (writable(folder) && (statSync(folder).mode & 0o1000) === 0) return `${folder} is writable by the run user (uid ${uid})${link ? `, and holds ${at}${what}` : ""}`;
      return undefined;
    },
    (at) => (writable(at) ? `${at} is writable by the run user (uid ${uid})` : undefined),
  );
}

/** The walk of `path` (walkWith) for every user but root and `owner` (this process's: a runner, about to run the file as
 *  itself), whichever uids they are: each entry must be root's or `owner`'s, in a folder that neither its group nor other
 *  users may write unless it is sticky (which keeps them from renaming an entry not their own), and the file at the end
 *  writable by neither. By the entries' owners and mode bits, not access(2), which answers only for this process. */
export function walkBeyondOthers(path: string, owner: number = process.getuid?.() ?? -1): { real: string; entries: string[] } | { why: string } {
  const others = (mode: number) => (mode & 0o002 ? "every user" : mode & 0o020 ? "its group" : undefined);
  return walkWith(
    path,
    (at, link) => {
      const entry = entryOf(at);
      if (typeof entry === "string") return entry;
      const what = link ? `, a link on the way to ${path}` : "";
      if (entry.uid !== 0 && entry.uid !== owner) return `${at} is uid ${entry.uid}'s, neither root's nor this runner's (uid ${owner})${what}`;
      if (at === sep) return undefined;
      const folder = statSync(dirname(at));
      const who = others(folder.mode);
      if (who && (folder.mode & 0o1000) === 0) return `${dirname(at)} is writable by ${who}${link ? `, and holds ${at}${what}` : ""}`;
      return undefined;
    },
    (at) => {
      const who = others(statSync(at).mode);
      return who ? `${at} is writable by ${who}` : undefined;
    },
  );
}

/** Why the run user (`uid`, this process's: Codex and its host run as it) could change the file at `path`, or put
 *  another in its place, or retarget a link on the way to it; undefined when it can't. The wrapper, the real host,
 *  Codex and the jail are checked by their bytes before a session opens, and run after: a run user that could change
 *  one could swap it between the two, and Codex would start a host no jail holds. walkBeyond says what each entry on
 *  the way must be. */
export function replaceableBy(path: string, uid: number = process.getuid?.() ?? -1): string | undefined {
  const walked = walkBeyond(path, uid);
  return "why" in walked ? walked.why : undefined;
}

/** Whether this process may write `path` (access(2), as the kernel decides it for this process's user). */
function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Under required, what the adapter logs once when it is made on a Codex at `codex` the run user could change: its
 *  code-mode models are refused, its classic models run as they did. */
export function replaceableCodexWords(codex: string, why: string): string {
  return `Codex at ${codex} runs no code-mode model here: the code-mode host's jail is required, and the run user could change Codex (${why}). Its classic models run.`;
}

/** A classic model's session on a Codex the run user could change, under required: the wrapper, when it is there, is
 *  told no jail ("unset"), so it runs nothing; no jail and no host path are named. */
export function heldBackEnv(codex: string): Record<string, string> {
  let exe: string;
  try {
    exe = realpathSync(codex);
  } catch {
    exe = codex;
  }
  const at = hostWrapperOf(exe);
  return at !== undefined && isHostWrapper(at.wrapper) ? { [HOST_JAIL_ENV]: "unset" } : {};
}

/** A code-mode model's session can't open: the setting or the jail. Nothing ran. */
export function unjailedHostWords(why: string): string {
  return `${HOST} can't run here: this runner can't jail it (${why}), and a code-mode model's scripts run jailed or not at all. Nothing was run.`;
}

/** What a session of Codex at `codex` (the path it is started by) gets under `jail`: the value the wrapper is told
 *  (when the wrapper is there), or, for a code-mode model under a setting that can't be met, why it is refused. Under
 *  required, Codex, the wrapper, the real host and the jail must each be beyond the run user's reach (replaceableBy).
 *  A classic model's session is never refused here: Codex starts no host for it. (Under required, a Codex the run user
 *  could change is marked when the adapter is made, and its sessions never reach this: adapter.ts.) */
export function hostJailFor(codex: string, jail: CodeModeHostJail, codeMode: boolean, uid?: number): { env: Record<string, string>; unjailed: boolean } | { refused: string } {
  let exe: string;
  try {
    exe = realpathSync(codex);
  } catch {
    exe = codex;
  }
  const at = hostWrapperOf(exe);
  const wrapped = at !== undefined && isHostWrapper(at.wrapper);
  if (jail.mode === "misset") {
    if (codeMode) return { refused: unjailedHostWords(`${SCRIPT_JAIL_ENV} is ${JSON.stringify(jail.value.slice(0, 80))}, which is neither off nor required`) };
    return { env: wrapped ? { [HOST_JAIL_ENV]: "unset" } : {}, unjailed: false };
  }
  if (jail.mode === "off") return { env: wrapped ? { [HOST_JAIL_ENV]: "off" } : {}, unjailed: codeMode };
  const binary = jail.binary;
  const why = !binary.startsWith("/") ? `${SCRIPT_JAIL_PATH_ENV} ${JSON.stringify(binary.slice(0, 120))} is not an absolute path` : !isFile(binary) ? `no jail at ${binary}` : !at ? `Codex at ${exe} is in no package's layout, where its host's wrapper goes` : !wrapped ? `its wrapper is not at ${at.wrapper}` : undefined;
  if (why) return codeMode ? { refused: unjailedHostWords(why) } : { env: wrapped ? { [HOST_JAIL_ENV]: "unset" } : {}, unjailed: false };
  if (!codeMode) return { env: { [HOST_JAIL_ENV]: binary }, unjailed: false };
  // Each walked link by link (walkBeyond); the wrapper is told the jail and the host by the real paths the walks end at.
  const real: string[] = [];
  for (const [what, path] of [["Codex", codex], ["its host's wrapper", at!.wrapper], ["its real host", at!.host], ["the jail", binary]] as const) {
    const walked = walkBeyond(path, uid);
    if ("why" in walked) return { refused: unjailedHostWords(`the run user could change ${what} after its check: ${walked.why}`) };
    real.push(walked.real);
  }
  return { env: { [HOST_JAIL_ENV]: real[3]!, [HOST_PATH_ENV]: real[2]! }, unjailed: false };
}
