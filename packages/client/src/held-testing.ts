// @parcha/agentrun-client/computers/testing: FakeComputers, held computers in this process for a launcher's tests (the
// Python client's agentrun.computers.testing). No network, no server, nothing billed.
//
// A computer is a directory: its "/" a temporary folder with /work made in it, and each volume a folder of the fake's
// own that every computer naming it shares. A command runs one of two ways: the first responder whose match fits its
// argv answers it, else it runs here as a child process in the computer's folder for its cwd (default /work); paths
// inside its argv are this machine's. Files, pushes and waits go through the same protocol calls a server takes. A
// start under the same idempotency key is the same computer; `limits.max_seconds` ends a computer at its cap
// (advance() moves the clock), `ended_by` "cap"; a released computer refuses every call. `unsupported` plays an older
// server that refuses some of the contract's features, as NotSupportedYet.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, closeSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { AgentRunRefused } from "./errors.js";
import { type Backend, CHUNK, Computers, NotSupportedYet } from "./held.js";

type Json = Record<string, unknown>;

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

class FakeProcess {
  signal: string | null = null;
  #ended = false;
  #code: number | null = null;
  readonly #waiters = new Set<() => void>();
  constructor(readonly out: string, readonly child: ChildProcess | undefined, readonly result: FakeResult | undefined) {
    if (child) {
      child.on("exit", (code, signal) => {
        this.#code = code;
        this.signal ??= signal ? signal.replace(/^SIG/, "") : null;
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
  kill(signal: string): void {
    if (!this.#ended) this.signal = signal;
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal === "KILL" ? "SIGKILL" : `SIG${signal}` as NodeJS.Signals);
    else this.#end();
  }
}

class Machine {
  readonly processes = new Map<string, FakeProcess>();
  readonly pushes = new Map<string, { at: string; data: Buffer[] }>();
  constructor(readonly id: string, readonly root: string, readonly info: Json, readonly born: number) {}
  path(path: string): string {
    return join(this.root, posix.resolve("/work", path));
  }
}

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
    const known = this.keys.get(key);
    if (known) return { ...this.machines.get(known)!.info };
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
    const info: Json = { id, provider: "fake", kind: body.kind, state: "started", until: null, image, gpu: needs.gpu ?? null, size: null, size_file: null, run_status: "running", gpu_seconds: 0, ...(body.name !== undefined ? { name: body.name } : {}), ...(body.limits !== undefined ? { limits: body.limits } : {}) };
    this.machines.set(id, new Machine(id, root, info, this.now()));
    this.keys.set(key, id);
    return { ...info };
  }

  async get(id: string): Promise<Json> {
    return { ...this.machine(id, "GET /computers/held/{id}", false).info };
  }
  async list(): Promise<Json[]> {
    return [...this.machines.values()].map((one) => this.tick(one)).filter((one) => one.info.state !== "released").map((one) => ({ ...one.info }));
  }
  async release(id: string): Promise<Json> {
    const machine = this.machine(id, "DELETE /computers/held/{id}", false);
    this.end(machine, "released");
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
    return { url: `http://127.0.0.1:${port}`, auth: { kind: "none" } };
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
      const id = `t${machine.pushes.size + 1}`;
      machine.pushes.set(id, { at: String(params.path), data: [] });
      return { id };
    },
    "tar.push.write": (machine: Machine, params: Json): Json => {
      machine.pushes.get(String(params.id))!.data.push(Buffer.from(String(params.data), "base64"));
      return {};
    },
    "tar.push.end": (machine: Machine, params: Json): Json => {
      const push = machine.pushes.get(String(params.id))!;
      machine.pushes.delete(String(params.id));
      const target = machine.path(push.at);
      mkdirSync(target, { recursive: true });
      const tar = Buffer.concat(push.data);
      const listed = spawnSync("tar", ["-t"], { input: tar, encoding: "utf8" });
      const names = listed.stdout.split("\n").filter(Boolean);
      if (listed.status !== 0 || names.some((name) => name.startsWith("/") || name.split("/").includes(".."))) throw new Refused("invalid", "a tar entry leaves the directory");
      const extracted = spawnSync("tar", ["-x", "-C", target], { input: tar });
      if (extracted.status !== 0) throw new Refused("invalid", String(extracted.stderr));
      return { entries: names.length };
    },
    "process.wait": (machine: Machine, params: Json): Promise<Json> => this.process(machine, params).wait(Number(params.timeoutMs)),
    "process.read": (machine: Machine, params: Json): Json => {
      const process = this.process(machine, params);
      const data = readFileSync(join(process.out, String(params.stream)));
      const offset = Number(params.offset);
      const piece = data.subarray(offset, offset + Math.min(Number(params.maxBytes ?? CHUNK), CHUNK));
      return { data: piece.toString("base64"), nextOffset: offset + piece.length, dropped: 0, exited: !process.running && offset + piece.length >= data.length, size: data.length };
    },
    "process.signal": (machine: Machine, params: Json): Json => {
      this.process(machine, params).kill(String(params.signal));
      return {};
    },
  };

  process(machine: Machine, params: Json): FakeProcess {
    const found = machine.processes.get(String(params.id));
    if (!found) throw new Refused("not_found", `no process ${params.id}`);
    return found;
  }

  machine(id: string, route: string, live = true): Machine {
    const machine = this.machines.get(id);
    if (!machine) throw new AgentRunRefused(route, 404, "not_found", { code: "not_found", message: `no computer ${id}` });
    this.tick(machine);
    if (live && machine.info.state === "released") throw new AgentRunRefused(route, 410, "gone", { code: "gone", message: `computer ${id} was released (${machine.info.ended_by})` });
    return machine;
  }

  tick(machine: Machine): Machine {
    if (machine.info.state === "released") return machine;
    let alive = (this.now() - machine.born) / 1000;
    const cap = (machine.info.limits as { max_seconds?: number } | undefined)?.max_seconds;
    if (cap !== undefined && alive >= cap) {
      alive = cap;
      this.end(machine, "cap");
    }
    machine.info.gpu_seconds = Math.floor(alive) * ((machine.info.gpu as { count: number } | null)?.count ?? 0);
    return machine;
  }

  end(machine: Machine, why: string): void {
    if (machine.info.state === "released") return;
    for (const process of machine.processes.values()) if (process.running) process.kill("KILL");
    Object.assign(machine.info, { state: "released", run_status: "canceled", ended_by: why });
  }
}

/** Computers in this process. Nothing it started is released for you, so `left()` says what a launcher forgot;
 *  `close()` (or `using`) kills what still runs and removes its folders. */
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
    super(fake);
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
    return [...this.#fake.machines.values()].filter((one) => this.#fake.tick(one).info.state !== "released").map((one) => one.id);
  }
  close(): void {
    for (const machine of this.#fake.machines.values()) for (const process of machine.processes.values()) if (process.running) process.kill("KILL");
    rmSync(this.root, { recursive: true, force: true });
  }
  [Symbol.dispose](): void {
    this.close();
  }
}
