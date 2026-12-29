// The programs an agent starts to do its own work (a daemon, the shell that supervises it, a probe at its start), which
// the own-process watch takes as the agent's under ownTools "refused" (recipe.helpers). Each is named by what starts it,
// the file it runs and its exact arguments: anything else below the agent, a helper's child that no entry names among
// them, is still a tool of the agent's own. Written for AgentRun.
import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { endedSince, environOf, EXEC_GRACE_MS, readAgain, type FileId, type Origin, type OwnProcess } from "./own-processes.js";

/** One of a helper's arguments, in order:
 *  - a string: matched as written but for its holes, each in braces, a brace never anything else: `{home}` the private
 *    HOME of the agent's start, `{work}` the folder it works in (none given: nothing matches), `{agent}` the agent's own
 *    pid, `{int}` a whole number (1 to 10 digits), `{hex:N}` exactly N lowercase hex digits (N from 1 to 128), none of
 *    the last three holding a `/` or a `.`, so a path written with them stays where it is written; and `{env:NAME}` the
 *    value the session's model proxy gave this start in that variable (AcpProxy's `env`), exactly: with none given, or
 *    an empty one, nothing matches;
 *  - `{ sha256 }`: an argument whose UTF-8 bytes have this sha256 (a script the helper runs, pinned with its release);
 *  - `{ rest }`: the last one, at most one, never the first: the arguments left are those of the helper it names, which
 *    this one starts with them ("$@"). They are matched against that helper's here, and again when that process shows. */
export type AcpHelperArg = string | { readonly sha256: string } | { readonly rest: string };

/** A program the agent itself starts (recipe.helpers). */
export interface AcpHelper {
  /** Its name in the recipe: what a helper it starts names as its parent. Lowercase letters, digits and dashes. */
  readonly name: string;
  /** What starts it: `agent`, the agent's own process, or another helper by its name. */
  readonly parent: string;
  /** The file it runs, absolute: resolved to its real path when the adapter is made (`/bin/sh` is dash on Debian), and
   *  matched against the file the process runs (/proc/<pid>/exe). A copy of it anywhere else is not it. */
  readonly program: string;
  /** Its arguments, the first among them, each matched as AcpHelperArg says. Every one is there, none more. */
  readonly argv: readonly AcpHelperArg[];
  /** The loader variables (LOADER_VARIABLES) the agent starts it with, each by its exact value. One in its environment
   *  that the agent was not started with, or was with another value, and that is not named here with that value, makes
   *  the process no helper. */
  readonly env?: Readonly<Record<string, string>>;
}

/** The environment variables that make a program load or run code other than its file's: a preload, a library or module
 *  path, a script a shell sources, git config, an OpenSSL config or module folder (Node reads OPENSSL_CONF). The same program with the same arguments runs other code under one, so a
 *  helper is matched by its environment too. A trailing `*` names every variable whose name starts so. */
export const LOADER_VARIABLES = ["NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV", "LD_*", "GIT_CONFIG*", "GIT_EXEC_PATH", "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "GCONV_PATH"] as const;
const isLoader = (name: string) => LOADER_VARIABLES.some((each) => (each.endsWith("*") ? name.startsWith(each.slice(0, -1)) : name === each));

/** A helper with its program resolved on this host: `exe` its real path and `file` that file, both undefined when it is
 *  not there (no process is then that helper). */
export type ResolvedHelper = AcpHelper & { readonly exe: string | undefined; readonly file?: FileId | undefined; readonly sealed?: boolean };

/** The most helpers a recipe names, and the most arguments and characters of one. */
export const HELPERS_MOST = 32;
const ARGS_MOST = 128;
const ARG_CHARS = 4096;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** A hole in a string argument. */
const HOLE = /\{(home|work|agent|int|hex:(?:12[0-8]|1[01][0-9]|[1-9][0-9]?)|env:[A-Z][A-Z0-9_]{0,63})\}/g;
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, key: string) => Object.keys(value).length === 1 && Object.hasOwn(value, key);

/** What is wrong with a recipe's helpers, each in words; none when the watch can read them. Only under ownTools
 *  "refused", whose watch they are for. */
export function helperProblems(helpers: unknown, ownTools: unknown): string[] {
  if (helpers === undefined) return [];
  if (!Array.isArray(helpers) || helpers.length === 0 || helpers.length > HELPERS_MOST) return [`helpers is a list of 1 to ${HELPERS_MOST} programs the agent starts`];
  if (ownTools !== "refused") return ['helpers are the programs the own-process watch lets be: only under ownTools "refused"'];
  const problems: string[] = [];
  const parents = new Map<string, unknown>();
  for (const helper of helpers) {
    const name = isObject(helper) ? helper.name : undefined;
    if (typeof name !== "string" || !NAME.test(name) || name === "agent") problems.push(`the helper ${JSON.stringify(name ?? null)} is not named in lowercase letters, digits and dashes (and never "agent")`);
    else if (parents.has(name)) problems.push(`two helpers are named ${name}`);
    else parents.set(name, (helper as Record<string, unknown>).parent);
  }
  for (const helper of helpers as Record<string, unknown>[]) {
    if (!isObject(helper)) continue;
    const at = `the helper ${JSON.stringify(String(helper.name).slice(0, 40))}`;
    if (!Object.keys(helper).every((key) => ["name", "parent", "program", "argv", "env"].includes(key))) problems.push(`${at} has fields other than name, parent, program, argv and env`);
    const env = helper.env;
    if (env !== undefined && (!isObject(env) || !Object.entries(env).every(([name, value]) => isLoader(name) && typeof value === "string" && value.length <= ARG_CHARS))) problems.push(`${at}'s env is not loader variables (${LOADER_VARIABLES.join(", ")}) each with its exact value`);
    // Up its parents to the agent, never round: a helper whose parents loop could be started by nothing the watch knows.
    let up: unknown = helper.parent;
    for (let steps = 0; typeof up === "string" && up !== "agent" && steps <= helpers.length; steps += 1) up = parents.get(up);
    if (up !== "agent") problems.push(`${at} is started by ${JSON.stringify(helper.parent ?? null)}, which is neither the agent nor a helper started by it`);
    const program = helper.program;
    if (typeof program !== "string" || !isAbsolute(program) || normalize(program) !== program) problems.push(`${at} runs ${JSON.stringify(program ?? null)}, which is not an absolute path`);
    const argv = helper.argv;
    if (!Array.isArray(argv) || argv.length === 0 || argv.length > ARGS_MOST) {
      problems.push(`${at} has no list of 1 to ${ARGS_MOST} arguments`);
      continue;
    }
    argv.forEach((arg: unknown, i: number) => {
      if (typeof arg === "string") {
        if (arg.length > ARG_CHARS) problems.push(`${at}'s argument ${i} is longer than ${ARG_CHARS} characters`);
        else if (/[{}]/.test(arg.replace(HOLE, ""))) problems.push(`${at}'s argument ${i} holds a brace that is no hole ({home}, {work}, {agent}, {int}, {hex:N}, {env:NAME})`);
        else if (/(?:^|\/)\.\.(?:\/|$)/.test(arg)) problems.push(`${at}'s argument ${i} holds a .. path segment`);
      } else if (isObject(arg) && only(arg, "sha256")) {
        if (typeof arg.sha256 !== "string" || !SHA256.test(arg.sha256)) problems.push(`${at}'s argument ${i} is a sha256 that is not 64 lowercase hex digits`);
      } else if (isObject(arg) && only(arg, "rest")) {
        if (i === 0 || i !== argv.length - 1) problems.push(`${at}'s rest of the arguments is not its last argument, after its first`);
        else if (typeof arg.rest !== "string" || parents.get(arg.rest) !== helper.name) problems.push(`${at}'s rest of the arguments names ${JSON.stringify(arg.rest ?? null)}, which is not a helper it starts`);
      } else problems.push(`${at}'s argument ${i} is none of a string, { "sha256" } and { "rest" }`);
    });
  }
  return problems;
}

/** Whether this user may use `file` as `mode` says (access(2)). */
const allowed = (file: string, mode: number): boolean => {
  try {
    accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
};

/** Each helper with its program's real path on this host (realpath: links followed, as the kernel names the file a
 *  process runs) and that file's device and inode, read once, when the adapter is made: another file put at the path
 *  since is not it. `sealed`: this user may execute that file and not read it, so the kernel refuses this user the
 *  file and environment of a process that runs it. A program that is not there resolves to nothing, said by `log`. */
export function resolveHelpers(helpers: readonly AcpHelper[], log: (message: string, fields?: Record<string, unknown>) => void = () => {}): ResolvedHelper[] {
  return helpers.map((helper) => {
    try {
      const exe = realpathSync(helper.program);
      const { dev, ino } = statSync(exe);
      return { ...helper, exe, file: { dev, ino }, ...(allowed(exe, constants.X_OK) && !allowed(exe, constants.R_OK) ? { sealed: true } : {}) };
    } catch {
      log("acp: a helper's program is not on this host, so no process the agent starts is taken for it", { helper: helper.name, program: helper.program });
      return { ...helper, exe: undefined };
    }
  });
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** `template` (a string argument) as a pattern, its holes filled for this start: `home`, the agent's `agent` pid, and
 *  what this start was given (`given`): its work folder as `work`, and its proxy's variables by their names. */
function patternOf(template: string, home: string, agent: number, given: Readonly<Record<string, string>>): RegExp {
  const parts = template.split(HOLE);
  // split with the hole's one group: text, a hole's word, text, and so on.
  const source = parts.map((part, i) => {
    if (i % 2 === 0) return escaped(part);
    if (part === "home") return escaped(home);
    if (part === "agent") return String(agent);
    if (part === "int") return "[0-9]{1,10}";
    if (part === "work" || part!.startsWith("env:")) {
      const name = part === "work" ? part : part!.slice("env:".length);
      // No value for it: a pattern nothing meets.
      return Object.hasOwn(given, name) && given[name] ? escaped(given[name]) : "(?!)";
    }
    return `[0-9a-f]{${Number(part.slice("hex:".length))}}`;
  });
  return new RegExp(`^${source.join("")}$`);
}

/** Whether an argument is what a helper's entry says of it, for this start; each pattern made once. */
function matcher(home: string, agent: number, given: Readonly<Record<string, string>>): (arg: string, template: string) => boolean {
  const patterns = new Map<string, RegExp>();
  return (arg, template) => {
    let pattern = patterns.get(template);
    if (!pattern) patterns.set(template, (pattern = patternOf(template, home, agent, given)));
    return pattern.test(arg);
  };
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Whether `argv` is `want`'s, all of it: each string by its pattern (`matches`), each sha256 by its digest, and a rest by
 *  the arguments of the helper it names. */
function argsMatch(argv: readonly string[], want: readonly AcpHelperArg[], named: ReadonlyMap<string, AcpHelper>, matches: (arg: string, template: string) => boolean): boolean {
  for (const [i, each] of want.entries()) {
    if (typeof each === "object" && "rest" in each) {
      const next = named.get(each.rest);
      return next !== undefined && argsMatch(argv.slice(i), next.argv, named, matches);
    }
    const arg = argv[i];
    if (arg === undefined) return false;
    if (typeof each === "string" ? !matches(arg, each) : sha256(arg) !== each.sha256) return false;
  }
  return argv.length === want.length;
}

/** What the watch reads of a process as it judges it, beyond its walk: what it runs, read again now if it is still the
 *  process the walk read (readAgain), whether it has ended since its walk read it (endedSince), and the agent's own
 *  environment (environOf). */
export interface ProcessReads {
  again(pid: number, start: number | undefined): Pick<Read, "sealed" | "argv"> & { readonly exe: string | undefined; readonly file: FileId | undefined; readonly environ: readonly string[] | undefined } | undefined;
  ended(pid: number, start: number | undefined): boolean;
  environ(pid: number): readonly string[] | undefined;
}

const PROC_READS: ProcessReads = { again: (pid, start) => readAgain(pid, start), ended: (pid, start) => endedSince(pid, start), environ: (pid) => environOf(pid) };

/** What one read of a process holds that a helper is matched by. */
type Read = Pick<OwnProcess, "pid" | "start" | "exe" | "file" | "environ" | "sealed" | "argv">;

/** Whether a process's environment (`entries`, environOf) holds no loader variable but one the agent was started with,
 *  with the same value (`agent`, its entries), or one its helper's entry names with that value (`pinned`). */
function loadsNothingElse(entries: readonly string[], agent: ReadonlySet<string>, pinned: Readonly<Record<string, string>> = {}): boolean {
  return entries.every((entry) => {
    const at = entry.indexOf("=");
    const name = at < 0 ? entry : entry.slice(0, at);
    return !isLoader(name) || agent.has(entry) || (at >= 0 && Object.hasOwn(pinned, name) && pinned[name] === entry.slice(at + 1));
  });
}

/** The processes below the launch that are the agent's helpers, by pid, each with the names of every helper it is. A
 *  process is a helper when what started it is a process its entry names as parent (the agent, at pid `agent`, or a
 *  process that is that helper), it runs the entry's file (its real path, and the device and inode it had when the
 *  adapter was made), its arguments are the entry's (`given`: the start's work folder as `work`, for {work}, and what
 *  its proxy gave it, for {env:NAME}), and its environment holds no loader variable the agent was not started with but
 *  those its entry names (loadsNothingElse), each as the walk read them in one pass (ownProcesses). One whose file and
 *  environment the kernel refuses this user (`sealed`) is matched by its parent and arguments alone, and only to an
 *  entry whose program is a file this user may execute and not read. The agent's own environment is read at most once a
 *  call. One on
 *  the launch's way (`way`), or whose program cannot be read yet (pending: forked, not exec'd), is never one: a pending
 *  one has its grace (strayOf), and what it starts no helper's parent. `below` lists a parent before its children, as
 *  ownProcesses does. A process may exec while the walk reads it or its children (env into the shell it runs, in the
 *  same pid), so each is tried once more as it is read again: one whose file is not the one its shape names, and the
 *  parent of a child that is no helper under what it was read as. What started each is kept in `origins` while it runs:
 *  a process whose parent ended (the system gives it another) is judged as what started it, and one whose start by a
 *  helper or the agent was never read is no helper, unless what holds it now starts it. */
export function helpersAmong(below: readonly OwnProcess[], way: ReadonlySet<number>, agent: number, helpers: readonly ResolvedHelper[], home: string, reads: ProcessReads = PROC_READS, origins: Map<number, Origin> = new Map(), given: Readonly<Record<string, string>> = {}): Map<number, string[]> {
  const found = new Map<number, string[]>();
  if (helpers.length === 0) return found;
  let agentEnv: ReadonlySet<string> | undefined;
  const named = new Map(helpers.map((helper) => [helper.name, helper]));
  const matches = matcher(home, agent, given);
  /** The helpers started by one of `parents` that the process read as `p` is. One whose file is not its shape's
   *  (`again`: once) is read again and matched as it is now. */
  const helpersOf = (p: Read, parents: readonly string[], again = true): string[] => {
    // The kernel names neither the file nor the environment of a process that runs a program this user may execute and
    // not read. It is a helper only by its parent and its exact arguments, and only of an entry whose own program is
    // such a file: one that can be read must be read. What it starts is still matched as any other.
    if (p.sealed) return helpers.filter((h) => h.sealed && parents.includes(h.parent) && argsMatch(p.argv, h.argv, named, matches)).map((h) => h.name);
    const shaped = helpers.filter((h) => parents.includes(h.parent) && h.exe !== undefined && h.exe === p.exe && argsMatch(p.argv, h.argv, named, matches));
    if (shaped.length === 0) {
      // Its file read before an exec and its arguments after it (env, then the shell it runs in the same pid): the file of
      // one helper of this parent and the exact arguments of another. That alone is read again; anything else is no helper.
      const torn = again && helpers.some((h) => parents.includes(h.parent) && h.exe !== undefined && h.exe === p.exe) && helpers.some((h) => parents.includes(h.parent) && argsMatch(p.argv, h.argv, named, matches));
      const now = torn ? reads.again(p.pid, p.start) : undefined;
      return now ? helpersOf({ ...p, ...now }, parents, false) : [];
    }
    // A file or an environment the walk could not read is no helper's, unless the process ended while the walk read it
    // (gone, its pid another's, or a zombie, by its start): it runs no more, and is judged without it. Best effort for a
    // process that lives under a few ms; one that still runs and cannot be read is no helper.
    const { file, environ } = p;
    const gone = (file === undefined || environ === undefined) && reads.ended(p.pid, p.start);
    const resolved = shaped.filter((h) => h.file !== undefined);
    const same = file === undefined ? (gone ? resolved : []) : resolved.filter((h) => h.file!.dev === file.dev && h.file!.ino === file.ino);
    // Its file and arguments are not all it is: NODE_OPTIONS=--require, LD_PRELOAD or BASH_ENV runs other code in it.
    if (environ !== undefined && same.length > 0) agentEnv ??= new Set(reads.environ(agent) ?? []);
    const names = environ === undefined ? (gone ? same : []) : same.filter((h) => loadsNothingElse(environ, agentEnv!, h.env));
    const now = names.length === 0 && again ? reads.again(p.pid, p.start) : undefined;
    return now ? helpersOf({ ...p, ...now }, parents, false) : names.map((h) => h.name);
  };
  const parentsOf = (pid: number) => (pid === agent ? ["agent"] : found.get(pid));
  const read = new Map(below.map((p) => [p.pid, p]));
  for (const pid of origins.keys()) if (!read.has(pid)) origins.delete(pid);
  /** What started `p`: the names of the process it is a child of, or of the one it was when that has ended. */
  const startedBy = (p: OwnProcess): readonly string[] | undefined => {
    const was = origins.get(p.pid);
    if (was === undefined || was.start !== p.start) return parentsOf(p.parent);
    return was.parent === p.parent ? (parentsOf(p.parent) ?? was.parents) : was.parents;
  };
  const keep = (p: OwnProcess, parents: readonly string[]) => {
    const was = origins.get(p.pid);
    if (p.start !== undefined && !(was?.start === p.start && was.parent !== p.parent)) origins.set(p.pid, { start: p.start, parent: p.parent, parents, ...(was?.start === p.start && was.names ? { names: was.names } : {}), ...(was?.start === p.start && p.pending && was.leftAt !== undefined ? { leftAt: was.leftAt } : {}) });
  };
  for (const p of below) {
    if (way.has(p.pid)) continue;
    const parents = startedBy(p);
    if (parents === undefined) continue;
    keep(p, parents);
    if (p.pending) {
      // One matched while it ran shows no program once it is on its way out, before the kernel calls it ended and until
      // its parent reaps it: it is what it was, as it runs nothing more. With other threads still there it is let be for
      // as long as a fork is (EXEC_GRACE_MS), then judged as it reads. One never matched is no helper, ended or not.
      const was = origins.get(p.pid);
      if (!was?.names || was.start !== p.start) continue;
      const now = performance.now();
      if (p.leaving === "threads" && was.leftAt === undefined) origins.set(p.pid, { ...was, leftAt: now });
      if (p.leaving === "alone" || (p.leaving === "threads" && now - (was.leftAt ?? now) < EXEC_GRACE_MS) || reads.ended(p.pid, p.start)) found.set(p.pid, [...was.names]);
      continue;
    }
    let names = helpersOf(p, parents);
    const up = read.get(p.parent);
    if (names.length === 0 && p.parent !== agent && up !== undefined) {
      const now = reads.again(up.pid, up.start);
      const above = startedBy(up);
      const upNames = now && above ? helpersOf({ ...up, ...now }, above, false) : [];
      if (upNames.length > 0) {
        found.set(up.pid, upNames);
        keep(p, upNames);
        names = helpersOf(p, upNames);
      }
    }
    if (names.length === 0) continue;
    found.set(p.pid, names);
    const was = origins.get(p.pid);
    if (was !== undefined && was.start === p.start) origins.set(p.pid, { ...was, names });
  }
  return found;
}

/** What of one read of a process is not what a helper's entry says, for the log: never an argument's text or a value. */
export interface HelperMiss {
  /** The helper it is nearest to. */
  readonly helper: string;
  /** Not its parent, not its file's path, not that file (or "unread"): each only when so. */
  readonly parent?: true;
  readonly path?: true;
  readonly file?: "other" | "unread";
  /** The first argument that is not the entry's, by its number, and how many there are. */
  readonly argument?: number;
  readonly arguments?: number;
  /** The loader variables it holds that neither the agent nor the entry gives it: a name some entry pins, as it is, any
   *  other as "another name" (whoever starts a process names its variables). "unread": its own or the agent's could not
   *  be read. */
  readonly variables?: readonly string[] | "unread";
}

/** `argv` with its rest written out as the arguments of the helper it names, so that each is compared by its number. */
function restWritten(argv: readonly AcpHelperArg[], named: ReadonlyMap<string, AcpHelper>): readonly AcpHelperArg[] {
  return argv.flatMap((each) => (typeof each === "object" && "rest" in each ? restWritten(named.get(each.rest)?.argv ?? [], named) : [each]));
}

/** Why the process read as `p`, started by the helpers named `parents`, is none of `helpers`: the entry the fewest parts
 *  of it miss, and those parts. For the log alone: nothing is allowed by it. Undefined with no entry to compare it with. */
export function missOf(p: Pick<OwnProcess, "exe" | "file" | "environ" | "argv">, parents: readonly string[], agent: number, helpers: readonly ResolvedHelper[], home: string, agentEnv: readonly string[] | undefined, given: Readonly<Record<string, string>> = {}): HelperMiss | undefined {
  const matches = matcher(home, agent, given);
  const named = new Map(helpers.map((helper) => [helper.name, helper]));
  const own = new Set(agentEnv);
  const known = new Set(helpers.flatMap((h) => Object.keys(h.env ?? {})));
  let nearest: { miss: HelperMiss; parts: number } | undefined;
  for (const h of helpers) {
    const want = restWritten(h.argv, named);
    const wrong = argsMatch(p.argv, want, named, matches) ? undefined : p.argv.findIndex((_, i) => !argsMatch(p.argv.slice(0, i + 1), want.slice(0, i + 1), named, matches));
    const variables = agentEnv && p.environ?.filter((entry) => !loadsNothingElse([entry], own, h.env)).map((entry) => entry.split("=", 1)[0]!).map((name) => (known.has(name) ? name : "another name"));
    const miss: HelperMiss = {
      helper: h.name,
      ...(parents.includes(h.parent) ? {} : { parent: true }),
      ...(h.exe !== undefined && h.exe === p.exe ? {} : { path: true }),
      ...(p.file === undefined ? { file: "unread" } : h.file?.dev === p.file.dev && h.file.ino === p.file.ino ? {} : { file: "other" }),
      ...(wrong === undefined ? {} : { argument: wrong < 0 ? p.argv.length : wrong, arguments: p.argv.length }),
      ...(variables === undefined ? { variables: "unread" } : variables.length ? { variables: [...new Set(variables)] } : {}),
    };
    const parts = [miss.parent, miss.path, miss.file, miss.argument, miss.variables].filter((part) => part !== undefined).length;
    if (!nearest || parts < nearest.parts || (parts === nearest.parts && (miss.argument ?? Infinity) > (nearest.miss.argument ?? Infinity))) nearest = { miss, parts };
  }
  return nearest?.miss;
}

/** What the log says of `stray`, a process that ends the run: the file it runs, why it is none of `helpers`
 *  (missOf), and what one more read of it says ("gone", "fits" one of them, or its own miss). Read while the agent and
 *  the process are still there, for the log alone: nothing it finds lets a process be. A read that fails says so. */
export function strayWords(stray: OwnProcess, parents: readonly string[], agent: number, helpers: readonly ResolvedHelper[], home: string, given: Readonly<Record<string, string>> = {}, reads: ProcessReads = PROC_READS): Record<string, unknown> {
  // Read of an agent that has ended, an environment is empty: no words of what it had.
  const read = reads.environ(agent);
  const env = read?.length ? read : undefined;
  const now = reads.again(stray.pid, stray.start);
  const said = (p: Pick<OwnProcess, "exe" | "file" | "environ" | "argv">) => {
    const miss = missOf(p, parents, agent, helpers, home, env, given);
    return miss && Object.keys(miss).length === 1 ? "fits" : miss;
  };
  return { file: stray.exe?.replace(/[^\x20-\x7e]/g, "?").slice(0, 100), miss: said(stray), again: now ? said(now) : "gone" };
}
