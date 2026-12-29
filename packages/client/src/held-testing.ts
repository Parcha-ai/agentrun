// @parcha/agentrun-client/computers/testing: FakeComputers, held computers in this process for a launcher's tests (the
// Python client's agentrun.computers.testing). No network, no server, nothing billed.
//
// A computer is a directory: its "/" a temporary folder with /work made in it, and each volume a folder of the fake's
// own that every computer naming it shares. A command runs one of two ways: the first responder whose match fits its
// argv answers it, else it runs here as a child process in the computer's folder for its cwd (default /work), in a
// process group of its own that a signal, a release or close() ends whole; paths inside its argv are this machine's.
// Files, pushes and waits go through the same protocol calls a server takes, under the computer's rules (a push makes
// only files, directories and symlinks, never through a symlink; a stream keeps its last 8 MiB). A start under the same
// idempotency key is the same computer; `limits.max_seconds` ends a computer at its cap (advance() moves the clock),
// `ended_by` "expired"; a computer let go reads as the server reads it, state "ended" with its `ended_by` ("release" or
// "expired") and run_status "cancelled", is listed a day after its end (as the server lists it), and refuses every call.
// `unsupported` plays an older server that refuses some of
// the contract's features, as NotSupportedYet.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { AgentRunRefused } from "./errors.js";
import { type Backend, CHUNK, Computers, NotSupportedYet } from "./held.js";

type Json = Record<string, unknown>;

/** What the computer keeps of each stream of a command: its last 8 MiB. A read from before them says how many bytes it
 *  no longer holds (`dropped`), as the computer does. */
export const RING_BYTES = 8 << 20;
/** How many uploads (tar.push.begin, not yet ended) the computer keeps open at once. */
export const MAX_PUSHES = 8;
/** How long a computer let go is still listed after its end, as the server lists it: a day. */
export const ENDED_LISTED_MS = 24 * 60 * 60_000;
const MAX_SECONDS = 24 * 3600;

/** What a responder's command did; `hang` keeps it running until it is signalled, released, or capped. */
export interface FakeResult {
  exitCode?: number;
  stdout?: string | Uint8Array;
  stderr?: string | Uint8Array;
  hang?: boolean;
}

/** A command a responder answers, and its computer's files. */
export interface FakeCall {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  computerId: string;
  path(path: string): string;
  read(path: string): Buffer;
  write(path: string, data: string | Uint8Array): void;
}

export type Responder = (call: FakeCall) => FakeResult | number | void;
export type Match = readonly string[] | ((argv: string[]) => boolean);

const FIELDS: Record<string, [string, string]> = { name: ["name", "not_allowed"], maxSeconds: ["limits", "not_allowed"], volumes: ["needs.volumes", "not_allowed"], image: ["needs.image", "wrong_type"] };

class Refused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class FakeProcess {
  signal: string | null = null;
  #ended = false;
  #code: number | null = null;
  readonly #waiters = new Set<() => void>();
  constructor(readonly out: string, readonly child: ChildProcess | undefined, readonly result: FakeResult | undefined) {
    if (child) {
      child.on("exit", (code, signal) => {
        this.#code = code;
        this.signal = signal ? signal.replace(/^SIG/, "") : null;
        this.#end();
      });
      child.on("error", () => {
        this.#code = 127;
        this.#end();
      });
    } else if (!result?.hang) this.#end();
  }
  #end(): void {
    this.#ended = true;
    for (const one of this.#waiters) one();
  }
  get running(): boolean {
    return !this.#ended;
  }
  async wait(ms: number): Promise<Json> {
    if (!this.#ended && ms > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        this.#waiters.add(done);
      });
    }
    if (!this.#ended) return { running: true, exitCode: null, signal: null };
    const exitCode = this.signal ? null : this.child ? this.#code : (this.result?.exitCode ?? 0);
    return { running: false, exitCode, signal: this.signal };
  }
  /** Send `signal` to the command's group, as the computer does (a responder's command just ends by it). */
  kill(signal: string): void {
    if (!this.child) {
      if (!this.#ended) {
        this.signal = signal;
        this.#end();
      }
      return;
    }
    if (this.child.pid === undefined) return;
    try {
      process.kill(-this.child.pid, `SIG${signal}` as NodeJS.Signals);
    } catch {
      // The group has ended.
    }
  }
  /** End the command and everything it started in its group, the leader gone or not. */
  stop(): void {
    if (this.child || this.running) this.kill("KILL");
  }
  /** Resolves once the command's whole group has ended (five seconds at most). */
  async gone(): Promise<void> {
    const pid = this.child?.pid;
    if (pid === undefined) return;
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await sleep(10)) {
      if (!this.#ended) continue;
      try {
        process.kill(-pid, 0);
      } catch {
        return;
      }
    }
  }
}

class Machine {
  readonly processes = new Map<string, FakeProcess>();
  readonly pushes = new Map<string, { at: string; data: Buffer[] }>();
  uploads = 0;
  /** When it ended, on the fake's clock (ms); undefined while it is held. */
  endedAt: number | undefined;
  constructor(readonly id: string, readonly root: string, readonly info: Json, readonly born: number) {}
  path(path: string): string {
    return join(this.root, posix.resolve("/work", path));
  }
}

// ---- tar.push.end: the computer's extraction ---------------------------------------------------------------------------

interface TarEntry {
  name: string;
  type: string;
  mode: number;
  mtime: number;
  link: string;
  body: Buffer;
}

const field = (block: Buffer, at: number, width: number): string => {
  const raw = block.subarray(at, at + width);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? width : end).toString("utf8");
};

function octal(block: Buffer, at: number, width: number): number {
  const text = field(block, at, width).trim();
  if (!/^[0-7]*$/.test(text)) throw new Refused("invalid", `the archive cannot be read: a header's number is ${JSON.stringify(text)}`);
  return text ? parseInt(text, 8) : 0;
}

function paxRecords(body: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.subarray(at, space).toString());
    if (space < 0 || !(length > 0)) throw new Refused("invalid", "the archive cannot be read: a PAX record has no length");
    const record = body.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    records[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return records;
}

/** A tar's entries, its PAX ('x', 'g') and GNU long-name ('L', 'K') headers applied to the entry they come before. */
function* tarEntries(tar: Buffer): Generator<TarEntry> {
  let pax: Record<string, string> = {};
  let [longName, longLink] = ["", ""];
  for (let at = 0; at + 512 <= tar.length; ) {
    const block = tar.subarray(at, at + 512);
    if (block.every((byte) => byte === 0)) return;
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
    if (sum !== octal(block, 148, 8)) throw new Refused("invalid", `the archive cannot be read: a header's checksum is wrong after ${at} bytes`);
    const type = block[156] === 0 ? "0" : String.fromCharCode(block[156]!);
    let size = octal(block, 124, 12);
    const own = type === "x" || type === "g" || type === "L" || type === "K";
    if (!own && pax.size !== undefined) size = Number(pax.size);
    const body = tar.subarray(at + 512, at + 512 + size);
    if (body.length < size) throw new Refused("invalid", "the archive cannot be read: it ends inside an entry");
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") pax = paxRecords(body);
    else if (type === "L") longName = field(body, 0, body.length);
    else if (type === "K") longLink = field(body, 0, body.length);
    else if (type !== "g") {
      const prefix = field(block, 257, 6) === "ustar" ? field(block, 345, 155) : "";
      const name = pax.path ?? (longName || (prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100)));
      yield { name, type, mode: octal(block, 100, 8), mtime: Number(pax.mtime ?? octal(block, 136, 12)), link: pax.linkpath ?? (longLink || field(block, 157, 100)), body };
      [pax, longName, longLink] = [{}, "", ""];
    }
  }
}

/** The computer's rules: only files, directories and symlinks; no entry outside `root`, and nothing written through a
 *  symlink (a file or link replaces what is there by a rename, never following it); a directory's mode applied once
 *  the archive ends. The count of entries written. */
function extract(tar: Buffer, root: string): number {
  let entries = 0;
  const dirs = new Map<string, number>();
  try {
    for (const entry of tarEntries(tar)) {
      if (!["0", "5", "2"].includes(entry.type)) throw new Refused("invalid", `entry ${JSON.stringify(entry.name)} has type ${JSON.stringify(entry.type)}: a push makes only files, directories and symlinks`);
      if (entry.name.startsWith("/") || entry.name.split("/").includes("..")) throw new Refused("denied", `entry ${JSON.stringify(entry.name)} is outside the target directory`);
      const name = posix.normalize(entry.name).replace(/\/+$/, "");
      if (name === "." || name === "") continue;
      const parts = name.split("/");
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        const onWay = lstatSync(parent, { throwIfNoEntry: false });
        if (!onWay) {
          mkdirSync(parent, { mode: 0o755 });
          chmodSync(parent, 0o755);
        } else if (!onWay.isDirectory()) throw new Refused("denied", `entry ${JSON.stringify(entry.name)} is outside the target directory: a symlink or a file is on its way`);
      }
      const leaf = join(parent, parts.at(-1)!);
      const there = lstatSync(leaf, { throwIfNoEntry: false });
      const isDir = entry.type === "5";
      if (there && there.isDirectory() !== isDir) throw new Refused("exists", `entry ${JSON.stringify(entry.name)} meets a ${there.isDirectory() ? "directory" : "file"} already there`);
      const perm = entry.mode & 0o777;
      if (isDir) {
        if (!there) mkdirSync(leaf, { mode: 0o700 });
        chmodSync(leaf, perm | 0o700);
        dirs.set(leaf, perm);
      } else {
        const temp = join(parent, `.fake-tmp-${randomUUID()}`);
        if (entry.type === "2") symlinkSync(entry.link, temp);
        else {
          writeFileSync(temp, entry.body, { flag: "wx", mode: 0o600 });
          chmodSync(temp, perm);
          // A Date: utimes takes a negative number of seconds as now.
          utimesSync(temp, new Date(entry.mtime * 1000), new Date(entry.mtime * 1000));
        }
        renameSync(temp, leaf);
      }
      entries += 1;
    }
  } finally {
    for (const [path, mode] of [...dirs].sort(([a], [b]) => b.split("/").length - a.split("/").length)) chmodSync(path, mode);
  }
  return entries;
}

// ---- The backend ---------------------------------------------------------------------------------------------------------

class FakeBackend implements Backend {
  readonly root = mkdtempSync(join(tmpdir(), "agentrun-fake-computers-"));
  readonly starts: Json[] = [];
  readonly execs: Json[] = [];
  readonly calls: [string, string, Json][] = [];
  readonly responders: [Match, Responder][] = [];
  readonly machines = new Map<string, Machine>();
  readonly keys = new Map<string, string>();
  offsetMs = 0;
  constructor(readonly unsupported: ReadonlySet<string>) {}

  now(): number {
    return Date.now() + this.offsetMs;
  }
  volume(name: string): string {
    const path = join(this.root, "volumes", name);
    mkdirSync(path, { recursive: true });
    return path;
  }

  async start(body: Json, key: string): Promise<Json> {
    this.starts.push(structuredClone(body));
    const needs = (body.needs ?? {}) as Json;
    const asks: Record<string, boolean> = { name: "name" in body, maxSeconds: "limits" in body, volumes: "volumes" in needs, image: typeof needs.image === "object" };
    const refused = Object.entries(FIELDS).filter(([feature]) => this.unsupported.has(feature) && asks[feature]);
    if (refused.length) {
      throw new AgentRunRefused("POST /computers/held", 422, "input_invalid", { code: "input_invalid", message: "the request is not valid", fields: refused.map(([, [field, reason]]) => ({ field, reason, message: `The body keeps no field ${field}.` })) });
    }
    const seconds = (body.limits as { max_seconds?: number } | undefined)?.max_seconds ?? MAX_SECONDS;
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
      throw new AgentRunRefused("POST /computers/held", 422, "input_invalid", { code: "input_invalid", message: `limits.max_seconds must be a whole number from 1 to ${MAX_SECONDS}` });
    }
    const known = this.keys.get(key);
    if (known) return { id: known, kind: body.kind, state: "starting", provider: "fake", tried: [] };
    const id = `fake-${this.machines.size + 1}`;
    const root = join(this.root, "computers", id);
    mkdirSync(join(root, "work"), { recursive: true });
    for (const [at, volume] of Object.entries((needs.volumes ?? {}) as Record<string, string>)) {
      const mount = join(root, posix.normalize(at));
      mkdirSync(dirname(mount), { recursive: true });
      symlinkSync(this.volume(volume), mount, "dir");
    }
    const spec = needs.image;
    const image = spec && typeof spec === "object" ? { ref: (spec as Json).from, id: `fake-im-${createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16)}` } : (spec ?? null);
    const born = this.now();
    const info: Json = { id, provider: "fake", kind: body.kind, state: "started", until: null, image, gpu: needs.gpu ?? null, size: null, size_file: null, run_status: "running", gpu_seconds: 0, ...(body.name !== undefined ? { name: body.name } : {}), limits: { max_seconds: seconds }, expires_at: new Date(born + seconds * 1000).toISOString() };
    this.machines.set(id, new Machine(id, root, info, born));
    this.keys.set(key, id);
    return { id, kind: body.kind, state: "starting", provider: "fake", tried: [] };
  }

  async get(id: string): Promise<Json> {
    return { ...this.machine(id, "GET /computers/held/{id}", false).info };
  }
  async list(): Promise<Json[]> {
    // As the server lists them: each held, and each let go in the last day (ENDED_LISTED_MS), on the fake's clock.
    return [...this.machines.values()].map((one) => this.tick(one)).filter((one) => one.endedAt === undefined || this.now() - one.endedAt <= ENDED_LISTED_MS).map((one) => ({ ...one.info }));
  }
  async release(id: string): Promise<Json> {
    const machine = this.machine(id, "DELETE /computers/held/{id}", false);
    this.end(machine, "release");
    await Promise.all([...machine.processes.values()].map((one) => one.gone()));
    return { id, released: true, run_status: machine.info.run_status, ended_by: machine.info.ended_by };
  }

  async exec(id: string, body: Json): Promise<Json> {
    const machine = this.machine(id, "POST /computers/held/{id}/exec");
    const argv = [...(body.argv as string[])];
    const env = { ...((body.env ?? {}) as Record<string, string>) };
    const cwd = (body.cwd as string | undefined) ?? "/work";
    const pid = `p${machine.processes.size + 1}`;
    const out = join(this.root, "processes", id, pid);
    mkdirSync(out, { recursive: true });
    this.execs.push({ id, argv, env, cwd });
    const responder = this.responders.find(([match]) => (typeof match === "function" ? match(argv) : match.every((one, i) => argv[i] === one)))?.[1];
    if (responder) {
      const call: FakeCall = {
        argv, env, cwd, computerId: id, path: (path) => machine.path(path), read: (path) => readFileSync(machine.path(path)),
        write: (path, data) => {
          mkdirSync(dirname(machine.path(path)), { recursive: true });
          writeFileSync(machine.path(path), data);
        },
      };
      const answered = responder(call);
      const result: FakeResult = typeof answered === "object" ? answered : { exitCode: answered ?? 0 };
      writeFileSync(join(out, "stdout"), result.stdout ?? "");
      writeFileSync(join(out, "stderr"), result.stderr ?? "");
      machine.processes.set(pid, new FakeProcess(out, undefined, result));
    } else {
      const here = machine.path(cwd);
      mkdirSync(here, { recursive: true });
      const [stdout, stderr] = [openSync(join(out, "stdout"), "w"), openSync(join(out, "stderr"), "w")];
      const child = spawn(argv[0]!, argv.slice(1), { cwd: here, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: machine.path("/work"), ...env }, stdio: ["ignore", stdout, stderr], detached: true });
      closeSync(stdout);
      closeSync(stderr);
      machine.processes.set(pid, new FakeProcess(out, child, undefined));
    }
    return { id, process_id: pid, pid: null };
  }

  async call(id: string, method: string, params: Json): Promise<Json> {
    const machine = this.machine(id, "POST /computers/held/{id}/call");
    this.calls.push([id, method, params]);
    const handler = (this.handlers as Record<string, ((m: Machine, p: Json) => Json | Promise<Json>) | undefined>)[method];
    if (!handler) return { ok: false, error: { code: "unsupported", message: `the fake has no ${method}` } };
    try {
      return { ok: true, value: await handler(machine, params) };
    } catch (error) {
      if (error instanceof Refused) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  }

  async port(id: string, port: number): Promise<Json> {
    this.machine(id, "POST /computers/held/{id}/ports");
    if (this.unsupported.has("port")) throw new NotSupportedYet("port()", "POST /computers/held/{id}/ports", "no route");
    // A name under .invalid (RFC 2606): the fake opens nothing, and no URL it gives reaches anything.
    return { url: `https://${id}-${port}.fake.invalid/`, auth: { kind: "none" } };
  }

  readonly handlers = {
    "files.read": (machine: Machine, params: Json): Json => {
      const path = machine.path(String(params.path));
      if (!existsSync(path) || !statSync(path).isFile()) throw new Refused("not_found", `no file ${params.path}`);
      const data = readFileSync(path);
      const offset = Number(params.offset ?? 0);
      const piece = data.subarray(offset, offset + Math.min(Number(params.length ?? CHUNK), CHUNK));
      return { data: piece.toString("base64"), eof: offset + piece.length >= data.length, size: data.length };
    },
    "files.write": (machine: Machine, params: Json): Json => {
      const path = machine.path(String(params.path));
      if (params.parents) mkdirSync(dirname(path), { recursive: true });
      else if (!existsSync(dirname(path))) throw new Refused("not_found", `no directory for ${params.path}`);
      (params.append ? appendFileSync : writeFileSync)(path, Buffer.from(String(params.data), "base64"));
      if (params.mode !== undefined) chmodSync(path, Number(params.mode));
      return { size: statSync(path).size };
    },
    "tar.push.begin": (machine: Machine, params: Json): Json => {
      if (machine.pushes.size >= MAX_PUSHES) throw new Refused("limit", `a connection has at most ${MAX_PUSHES} pushes open: end one first`);
      machine.uploads += 1;
      const id = `t${machine.uploads}`;
      machine.pushes.set(id, { at: String(params.path), data: [] });
      return { id };
    },
    "tar.push.write": (machine: Machine, params: Json): Json => {
      this.push(machine, params).data.push(Buffer.from(String(params.data), "base64"));
      return {};
    },
    "tar.push.end": (machine: Machine, params: Json): Json => {
      const push = this.push(machine, params);
      machine.pushes.delete(String(params.id));
      const target = machine.path(push.at);
      mkdirSync(target, { recursive: true });
      return { entries: extract(Buffer.concat(push.data), realpathSync(target)) };
    },
    "process.wait": (machine: Machine, params: Json): Promise<Json> => this.process(machine, params).wait(Number(params.timeoutMs)),
    "process.read": (machine: Machine, params: Json): Json => {
      const process = this.process(machine, params);
      const data = readFileSync(join(process.out, String(params.stream)));
      // The computer keeps a stream's last RING_BYTES: a read from before them starts at the first it holds.
      const asked = Number(params.offset);
      const offset = Math.max(asked, data.length - RING_BYTES);
      const piece = data.subarray(offset, offset + Math.min(Number(params.maxBytes ?? CHUNK), CHUNK));
      return { data: piece.toString("base64"), nextOffset: offset + piece.length, dropped: offset - asked, exited: !process.running && offset + piece.length >= data.length, size: data.length };
    },
    "process.signal": async (machine: Machine, params: Json): Promise<Json> => {
      const process = this.process(machine, params);
      process.kill(String(params.signal));
      if (params.signal === "KILL") await process.gone();
      return {};
    },
  };

  push(machine: Machine, params: Json): { at: string; data: Buffer[] } {
    const found = machine.pushes.get(String(params.id));
    if (!found) throw new Refused("not_found", `no push ${JSON.stringify(params.id)} on this connection: it ended, failed, or was never begun`);
    return found;
  }

  process(machine: Machine, params: Json): FakeProcess {
    const found = machine.processes.get(String(params.id));
    if (!found) throw new Refused("not_found", `no process ${params.id}`);
    return found;
  }

  machine(id: string, route: string, live = true): Machine {
    const machine = this.machines.get(id);
    if (!machine) throw new AgentRunRefused(route, 404, "not_found", { code: "not_found", message: `no computer ${id}` });
    this.tick(machine);
    if (live && machine.info.state === "ended") throw new AgentRunRefused(route, 410, "gone", { code: "gone", message: `computer ${id} was let go (${machine.info.ended_by})` });
    return machine;
  }

  tick(machine: Machine): Machine {
    if (machine.info.state === "ended") return machine;
    let alive = (this.now() - machine.born) / 1000;
    const cap = (machine.info.limits as { max_seconds: number }).max_seconds;
    if (alive >= cap) {
      alive = cap;
      this.end(machine, "expired", machine.born + cap * 1000);
    }
    machine.info.gpu_seconds = Math.floor(alive) * ((machine.info.gpu as { count: number } | null)?.count ?? 0);
    return machine;
  }

  end(machine: Machine, why: string, at: number = this.now()): void {
    if (machine.info.state === "ended") return;
    for (const process of machine.processes.values()) process.stop();
    machine.endedAt = at;
    Object.assign(machine.info, { state: "ended", until: null, run_status: "cancelled", ended_by: why });
  }
}

/** Computers in this process. Nothing it started is released for you, so `left()` says what a launcher forgot;
 *  `close()` (or `using`) kills what still runs, each command's whole group, and removes its folders. */
export class FakeComputers extends Computers {
  readonly #fake: FakeBackend;
  /** Every start body sent, as the server would get it. */
  readonly starts: Json[];
  /** Every command started: {id, argv, env, cwd}. */
  readonly execs: Json[];
  /** Every protocol call: [computer id, method, params]. */
  readonly calls: [string, string, Json][];
  readonly root: string;

  constructor(options: { unsupported?: Iterable<string> } = {}) {
    const unsupported = new Set(options.unsupported ?? []);
    const unknown = [...unsupported].filter((one) => !(one in FIELDS) && one !== "port");
    if (unknown.length) throw new TypeError(`unsupported names ${unknown.join(", ")}: only name, maxSeconds, volumes, image and port`);
    const fake = new FakeBackend(unsupported);
    super(fake, { pollMs: 0 });
    this.#fake = fake;
    [this.starts, this.execs, this.calls, this.root] = [fake.starts, fake.execs, fake.calls, fake.root];
  }

  /** Answer the commands whose argv starts with `match` (or for which `match(argv)` is true) with `responder`. */
  on(match: Match, responder: Responder): this {
    this.#fake.responders.push([match, responder]);
    return this;
  }
  /** Move the fake's clock on: a computer past its maxSeconds ends at its next touch. */
  advance(seconds: number): void {
    this.#fake.offsetMs += seconds * 1000;
  }
  /** The folder here that is volume `name`. */
  volume(name: string): string {
    return this.#fake.volume(name);
  }
  /** The folder here that is `path` on computer `id`. */
  path(id: string, path: string): string {
    return this.#fake.machines.get(id)!.path(path);
  }
  /** The process ids still running on computer `id`. */
  running(id: string): string[] {
    return [...this.#fake.machines.get(id)!.processes].filter(([, one]) => one.running).map(([pid]) => pid);
  }
  /** The computers started and not released (by the launcher, or by their cap). */
  left(): string[] {
    return [...this.#fake.machines.values()].filter((one) => this.#fake.tick(one).info.state !== "ended").map((one) => one.id);
  }
  close(): void {
    for (const machine of this.#fake.machines.values()) for (const process of machine.processes.values()) process.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
  [Symbol.dispose](): void {
    this.close();
  }
}
