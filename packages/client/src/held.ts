// @parcha/agentrun-client/computers: held computers from a TypeScript launcher, the Python client's agentrun.computers
// in this language. Start one (a GPU, an image, volumes, a lifetime cap), push code to it, run commands, read results
// back, release it; a launcher's tests run on FakeComputers (./computers/testing) with no network.
//
//   const computers = new Computers(new AgentRun());
//   await using c = await computers.start({ gpu: "H100!", image: "im-...", volumes: { "/mnt/cache": "my-cache" }, maxSeconds: 3600 });
//   await c.push("recipe", "/work/recipe", { ignore: ["node_modules"] });
//   const p = await c.run(["python3", "train.py"], { cwd: "/work/recipe", timeoutMs: 3_300_000, check: true });
//
// Every call is a held computer's route (POST /computers/held, GET, DELETE, /exec, /ports) or one protocol call over
// POST /computers/held/{id}/call, so the fake answers the same calls and runs this same code. Node only: push reads a
// local directory.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { type AgentRun, SEND } from "./client.js";
import { AgentRunError, AgentRunRefused } from "./errors.js";

/** The longest one process.wait asks for: under the 60 s a client such as Claude Code gives a silent call. */
export const WAIT_SLICE_MS = 50_000;
/** The most one files.read gives, and what one files.write or tar.push.write carries (the protocol's MAX_CHUNK_BYTES). */
export const CHUNK = 512 * 1024;

type Json = Record<string, unknown>;

/** The server refused a field this client sends for a feature it does not have yet. `feature` is the option that
 *  asked for it: leave it out, or use a server that has it. */
export class NotSupportedYet extends AgentRunError {
  readonly kind = "unsupported";
  constructor(readonly feature: string, readonly field: string, readonly reason: string) {
    super(`This server doesn't support ${feature} yet (it refused ${field}: ${reason}). Leave ${feature} out, or use a server that has it.`);
    this.name = "NotSupportedYet";
  }
}

/** The computer refused a protocol call: `code` is its error code ("not_found", "denied", ...). */
export class ComputerCallError extends AgentRunError {
  readonly kind = "refused";
  constructor(readonly method: string, readonly code: string, message: string) {
    super(`The computer refused ${method}: ${code}: ${message}`);
    this.name = "ComputerCallError";
  }
}

/** run(..., { check: true }) of a command that did not exit 0. */
export class CommandFailed extends AgentRunError {
  readonly kind = "refused";
  constructor(readonly process: Process) {
    const how = process.exitCode !== null ? `exit ${process.exitCode}` : `signal ${process.signal}`;
    const tail = process.stderr.slice(-2000);
    super(`${process.argv[0]} ended with ${how}${tail ? `: ${tail}` : ""}`);
    this.name = "CommandFailed";
  }
}

/** An image built from a registry ref: `build` runs in order as shell lines, `env` is set in it. */
export interface ImageSpec {
  from: string;
  build?: string[];
  env?: Record<string, string>;
}

export interface StartOptions {
  kind?: "sandbox" | "desktop" | "phone";
  /** "H100", "H100:4", "H100!" (a trailing `!` is taken so a Modal launcher's string works unchanged, and dropped). */
  gpu?: string;
  cpus?: number;
  memoryGb?: number;
  size?: string;
  /** A provider image id or a registry ref, or an image to build. */
  image?: string | ImageSpec;
  /** Mount path to volume name: a persistent volume, made if missing. */
  volumes?: Record<string, string>;
  name?: string;
  /** The computer's whole lifetime: the server releases it at the cap. */
  maxSeconds?: number;
  provider?: string;
  region?: string;
  holdMinutes?: number;
}

const GPU = /^([A-Za-z0-9][A-Za-z0-9._-]*?)(!?)(?::([1-9][0-9]*))?$/;

/** A GPU as launchers write it, as the start body's needs.gpu. */
export function gpuOf(text: string): { type: string; count: number } {
  const found = GPU.exec(text.trim());
  if (!found) throw new TypeError(`gpu ${JSON.stringify(text)} is not a GPU type with an optional count, such as "H100", "H100!" or "A100-80GB:2"`);
  return { type: found[1]!, count: Number(found[3] ?? 1) };
}

/** The start body the contract takes, from a launcher's options. */
export function startBody(options: StartOptions): Json {
  const needs: Json = {};
  if (options.gpu !== undefined) needs.gpu = gpuOf(options.gpu);
  if (options.size !== undefined) needs.size = options.size;
  if (options.cpus !== undefined) needs.cpus = options.cpus;
  if (options.memoryGb !== undefined) needs.memory_gb = options.memoryGb;
  if (options.image !== undefined) needs.image = typeof options.image === "string" ? options.image : { from: options.image.from, build: options.image.build ?? [], env: options.image.env ?? {} };
  if (options.volumes && Object.keys(options.volumes).length) needs.volumes = { ...options.volumes };
  return {
    kind: options.kind ?? "sandbox",
    ...(Object.keys(needs).length ? { needs } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.maxSeconds !== undefined ? { limits: { max_seconds: options.maxSeconds } } : {}),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.region !== undefined ? { region: options.region } : {}),
    ...(options.holdMinutes !== undefined ? { hold_minutes: options.holdMinutes } : {}),
  };
}

const FEATURES: Record<string, string> = { name: "name", limits: "maxSeconds", "needs.volumes": "volumes", "needs.image": "image (an ImageSpec)" };

/** The 422 a server without a feature answers, as NotSupportedYet; anything else undefined. */
export function notSupported(error: unknown, body: Json): NotSupportedYet | undefined {
  if (!(error instanceof AgentRunRefused) || error.status !== 422 || !error.error) return undefined;
  const sentImage = typeof (body.needs as Json | undefined)?.image === "object";
  const given = (error.error as Json).fields ?? ((error.error as Json).details as Json | undefined)?.fields;
  for (const one of Array.isArray(given) ? given : []) {
    const at = String((one as Json)?.field ?? "");
    const reason = String((one as Json)?.reason ?? "");
    const top = at.startsWith("limits") ? "limits" : at;
    if (["name", "limits", "needs.volumes"].includes(top) && reason === "not_allowed") return new NotSupportedYet(FEATURES[top]!, at, reason);
    if (top === "needs.image" && sentImage && reason === "wrong_type") return new NotSupportedYet(FEATURES[top]!, at, reason);
  }
  return undefined;
}

// ---- The backend: the server's routes, or the fake's -----------------------------------------------------------------

/** What a Computers needs of the server: its held-computer routes. `start` answers once the computer is up. */
export interface Backend {
  start(body: Json, idempotencyKey: string): Promise<Json>;
  get(id: string): Promise<Json>;
  list(): Promise<Json[]>;
  release(id: string): Promise<Json>;
  exec(id: string, body: Json): Promise<Json>;
  call(id: string, method: string, params: Json, timeoutMs: number): Promise<Json>;
  port(id: string, port: number): Promise<Json>;
}

/** The server's routes through an AgentRun client. */
export class ServerBackend implements Backend {
  constructor(readonly client: AgentRun, readonly pollMs = 1_000) {}
  async start(body: Json, idempotencyKey: string): Promise<Json> {
    return (await this.client.computers.start(body as never, { "Idempotency-Key": idempotencyKey }, { pollMs: this.pollMs })) as Json;
  }
  async get(id: string): Promise<Json> {
    return (await this.client.computers.get(id)) as Json;
  }
  async list(): Promise<Json[]> {
    return (await this.client.computers.list()).computers as unknown as Json[];
  }
  async release(id: string): Promise<Json> {
    return (await this.client.computers.release(id)) as Json;
  }
  async exec(id: string, body: Json): Promise<Json> {
    return (await this.client.computers.exec(id, body as never)) as Json;
  }
  async call(id: string, method: string, params: Json, timeoutMs: number): Promise<Json> {
    return (await this.client.computers.call(id, { method, params } as never, { timeoutMs })) as Json;
  }
  async port(id: string, port: number): Promise<Json> {
    // POST /computers/held/{id}/ports is the contract's; a server without it answers 404 "no route".
    try {
      const response = await this.client[SEND]({ method: "POST", path: `/computers/held/${encodeURIComponent(id)}/ports`, route: "POST /computers/held/{id}/ports", retryable: false, headers: { "content-type": "application/json" }, body: JSON.stringify({ port }) });
      return (await response.json()) as Json;
    } catch (error) {
      const message = String((error as AgentRunRefused).error?.message ?? "");
      if (error instanceof AgentRunRefused && [404, 405].includes(error.status) && message.startsWith("no route")) throw new NotSupportedYet("port()", "POST /computers/held/{id}/ports", "no route");
      throw error;
    }
  }
}

// ---- Processes -------------------------------------------------------------------------------------------------------

/** A command started on a computer. `wait()` resolves once it ended (in waits of at most 50 s each), with exitCode,
 *  signal, stdout and stderr read. */
export class Process {
  running = true;
  exitCode: number | null = null;
  signal: string | null = null;
  stdout = "";
  stderr = "";
  constructor(readonly computer: Computer, readonly id: string, readonly argv: readonly string[]) {}

  /** Wait for the end, `timeoutMs` at most (none: as long as it takes); a TimeoutError past it, the process left
   *  running. Resolves to the process, its output read. */
  async wait(options: { timeoutMs?: number } = {}): Promise<this> {
    const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
    while (this.running) {
      const left = Math.min(WAIT_SLICE_MS, deadline - Date.now());
      if (left <= 0) throw Object.assign(new Error(`${this.argv[0]} still running after ${options.timeoutMs} ms`), { name: "TimeoutError" });
      await this.#waitOnce(left);
    }
    [this.stdout, this.stderr] = [new TextDecoder().decode(await this.read("stdout")), new TextDecoder().decode(await this.read("stderr"))];
    return this;
  }

  /** The exit code if it ended (null while it runs, or when a signal ended it), asked without waiting. */
  async poll(): Promise<number | null> {
    await this.#waitOnce(0);
    return this.exitCode;
  }

  async #waitOnce(ms: number): Promise<void> {
    const value = await this.computer.call("process.wait", { id: this.id, timeoutMs: Math.floor(ms) }, ms + 15_000);
    this.running = value.running === true;
    if (!this.running) [this.exitCode, this.signal] = [(value.exitCode as number | null) ?? null, (value.signal as string | null) ?? null];
  }

  /** Every byte of `stream` the computer still holds. */
  async read(stream: "stdout" | "stderr" = "stdout"): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for (let offset = 0; ; ) {
      const value = await this.computer.call("process.read", { id: this.id, stream, offset, maxBytes: CHUNK });
      const data = Buffer.from(String(value.data ?? ""), "base64");
      chunks.push(data);
      offset = Number(value.nextOffset ?? offset + data.length);
      if (!data.length || (value.exited === true && offset >= Number(value.size ?? offset))) return Buffer.concat(chunks);
    }
  }

  /** Send TERM (default), INT, HUP or KILL to the process's group. */
  async kill(signal: "TERM" | "INT" | "HUP" | "KILL" = "TERM"): Promise<void> {
    await this.computer.call("process.signal", { id: this.id, signal });
  }
}

// ---- Pushes ----------------------------------------------------------------------------------------------------------

type Entry = { rel: string; path: string; link?: string; mode: number };

const globRe = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);

/** The files and symlinks under `dir` a push sends, sorted by path; one matching an `ignore` glob (by its relative path
 *  or its own name) is left out, with everything under it. A symlink is sent as the link, never followed. */
export async function filesOf(dir: string, ignore: readonly string[] = []): Promise<Entry[]> {
  const globs = ignore.map(globRe);
  const skipped = (rel: string) => globs.some((glob) => glob.test(rel) || glob.test(rel.slice(rel.lastIndexOf("/") + 1)));
  const out: Entry[] = [];
  const walk = async (here: string, prefix: string) => {
    for (const name of (await readdir(here)).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (skipped(rel)) continue;
      const path = join(here, name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) out.push({ rel, path, link: await readlink(path), mode: 0o777 });
      else if (stat.isDirectory()) await walk(path, rel);
      else if (stat.isFile()) out.push({ rel, path, mode: stat.mode & 0o7777 });
    }
  };
  await walk(dir, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** sha256 over each file's relative path and content (a symlink's target): the Python client's files_hash. */
export async function filesHash(entries: readonly Entry[]): Promise<string> {
  const digest = createHash("sha256");
  for (const one of entries) {
    const content = one.link !== undefined ? Buffer.from(one.link) : await readFile(one.path);
    digest.update(`${one.rel}\0${createHash("sha256").update(content).digest("hex")}\n`);
  }
  return digest.digest("hex");
}

/** One ustar header block (with a PAX header block before it for a path or link past ustar's fields). */
function header(name: string, size: number, mode: number, type: "0" | "2" | "x", link = ""): Buffer {
  const block = Buffer.alloc(512);
  const put = (text: string, at: number, width: number) => block.write(text, at, Math.min(Buffer.byteLength(text), width), "utf8");
  const octal = (value: number, at: number, width: number) => put(value.toString(8).padStart(width - 1, "0"), at, width - 1);
  put(name, 0, 100);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.fill(" ", 148, 156);
  put(type, 156, 1);
  put(link, 157, 100);
  put("ustar\x0000", 257, 8);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

function pax(records: Record<string, string>): Buffer {
  let body = "";
  for (const [key, value] of Object.entries(records)) {
    // "<length> key=value\n", the length counting its own digits.
    const text = ` ${key}=${value}\n`;
    const base = Buffer.byteLength(text);
    let length = base + String(base).length;
    if (String(length).length !== String(base).length) length = base + String(length).length;
    body += `${length}${text}`;
  }
  const data = Buffer.from(body);
  return Buffer.concat([header("PaxHeader", data.length, 0o644, "x"), padded(data)]);
}

/** The entries as a tar (ustar, PAX for long names): what tar.push.write takes. */
export async function tarOf(entries: readonly Entry[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const one of entries) {
    const long = Buffer.byteLength(one.rel) > 100 || Buffer.byteLength(one.link ?? "") > 100;
    if (long) parts.push(pax({ path: one.rel, ...(one.link !== undefined ? { linkpath: one.link } : {}) }));
    const name = long ? one.rel.slice(0, 100) : one.rel;
    if (one.link !== undefined) parts.push(header(name, 0, one.mode, "2", long ? "" : one.link));
    else {
      const data = await readFile(one.path);
      parts.push(header(name, data.length, one.mode, "0"), padded(data));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** What push() sent: the tree's filesHash, how many files, the tar's bytes, and whether it was skipped. */
export interface Pushed {
  filesHash: string;
  files: number;
  bytes: number;
  skipped: boolean;
}

// ---- Computers -------------------------------------------------------------------------------------------------------

/** A held computer: run commands on it, move files, open a port, release it. `await using` releases it on the way out. */
export class Computer {
  released = false;
  readonly #pushed = new Map<string, string>();
  constructor(readonly computers: Computers, public info: Json) {}

  get id(): string {
    return String(this.info.id);
  }
  get provider(): string | undefined {
    return this.info.provider as string | undefined;
  }
  get name(): string | undefined {
    return this.info.name as string | undefined;
  }
  get image(): unknown {
    return this.info.image;
  }
  get gpu(): { type: string; count: number } | null | undefined {
    return this.info.gpu as { type: string; count: number } | null | undefined;
  }

  /** The computer as the server has it now (its state, gpu_seconds, ended_by), kept in `info`. */
  async refresh(): Promise<Json> {
    this.info = await this.computers.backend.get(this.id);
    return this.info;
  }

  /** One protocol call on the computer: its value; ComputerCallError when the computer refuses it. */
  async call(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    const answer = await this.computers.backend.call(this.id, method, params, timeoutMs);
    if (answer.ok === true) return (answer.value && typeof answer.value === "object" ? answer.value : {}) as Json;
    const error = (answer.error ?? {}) as Json;
    throw new ComputerCallError(method, String(error.code ?? "failed"), String(error.message ?? ""));
  }

  /** Start `argv` (no shell: pass ["sh", "-c", "..."] for one) in the background. */
  async exec(argv: readonly string[], options: { env?: Record<string, string>; cwd?: string } = {}): Promise<Process> {
    if (!Array.isArray(argv) || !argv.length) throw new TypeError("argv is a non-empty array of strings: the program and its arguments");
    const started = await this.computers.backend.exec(this.id, { argv: [...argv], ...(options.env ? { env: { ...options.env } } : {}), ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) });
    return new Process(this, String(started.process_id), argv);
  }

  /** exec, then wait. With check, CommandFailed unless it exited 0; past timeoutMs it is killed and TimeoutError thrown. */
  async run(argv: readonly string[], options: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; check?: boolean } = {}): Promise<Process> {
    const process = await this.exec(argv, options);
    try {
      await process.wait({ timeoutMs: options.timeoutMs });
    } catch (error) {
      if ((error as Error).name === "TimeoutError") await process.kill("KILL");
      throw error;
    }
    if (options.check && process.exitCode !== 0) throw new CommandFailed(process);
    return process;
  }

  /** The file at `path` on the computer, whole. An error with code ENOENT when there is none. */
  async read(path: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for (let offset = 0; ; ) {
      let value: Json;
      try {
        value = await this.call("files.read", { path, offset, length: CHUNK });
      } catch (error) {
        if (error instanceof ComputerCallError && error.code === "not_found") throw Object.assign(new Error(`ENOENT: no file ${path} on the computer`), { code: "ENOENT" });
        throw error;
      }
      const data = Buffer.from(String(value.data ?? ""), "base64");
      chunks.push(data);
      offset += data.length;
      if (value.eof === true || !data.length) return Buffer.concat(chunks);
    }
  }

  /** Write `data` to `path`, replacing it, its directories made. */
  async write(path: string, data: string | Uint8Array, options: { mode?: number } = {}): Promise<void> {
    const raw = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
    for (let at = 0; at < Math.max(raw.length, 1); at += CHUNK) {
      const piece = raw.subarray(at, at + CHUNK).toString("base64");
      await this.call("files.write", at === 0 ? { path, data: piece, parents: true, ...(options.mode !== undefined ? { mode: options.mode } : {}) } : { path, data: piece, append: true });
    }
  }

  /** Copy the tree at `localDir` into `to` on the computer (made if missing; files there replaced, others kept).
   *  `ignore` globs leave out matching paths. The same tree to the same place again on this handle sends nothing. */
  async push(localDir: string, to: string, options: { ignore?: readonly string[] } = {}): Promise<Pushed> {
    const entries = await filesOf(localDir, options.ignore);
    const hash = await filesHash(entries);
    if (this.#pushed.get(to) === hash) return { filesHash: hash, files: entries.length, bytes: 0, skipped: true };
    const tar = await tarOf(entries);
    const push = String((await this.call("tar.push.begin", { path: to })).id);
    for (let at = 0; at < tar.length; at += CHUNK) await this.call("tar.push.write", { id: push, data: tar.subarray(at, at + CHUNK).toString("base64") });
    await this.call("tar.push.end", { id: push });
    this.#pushed.set(to, hash);
    return { filesHash: hash, files: entries.length, bytes: tar.length, skipped: false };
  }

  /** A URL that reaches `port` inside the computer, and how it is guarded: {url, auth}. */
  port(port: number): Promise<Json> {
    return this.computers.backend.port(this.id, port);
  }

  /** Let the computer go. Again, or after the server let it go, does nothing. */
  async release(): Promise<void> {
    if (this.released) return;
    try {
      const { id: _, ...answer } = await this.computers.backend.release(this.id);
      Object.assign(this.info, answer);
    } catch (error) {
      if (!(error instanceof AgentRunRefused && [404, 410].includes(error.status))) throw error;
    }
    this.released = true;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.release();
  }
}

/** Held computers on one server (`new Computers(new AgentRun())`), or on FakeComputers' backend. */
export class Computers {
  readonly backend: Backend;
  constructor(client: AgentRun | Backend) {
    this.backend = "computers" in client ? new ServerBackend(client) : client;
  }

  /** A computer up and held for you. A field this server does not have yet throws NotSupportedYet; no other provider
   *  or default is tried. */
  async start(options: StartOptions = {}): Promise<Computer> {
    const body = startBody(options);
    let info: Json;
    try {
      info = await this.backend.start(body, randomUUID());
    } catch (error) {
      throw notSupported(error, body) ?? error;
    }
    return new Computer(this, { ...(options.name !== undefined ? { name: options.name } : {}), ...info });
  }

  /** `count` computers started at once; if any start fails, the others are released. Named `<name>-<i>`. */
  async spawn(count: number, options: StartOptions = {}): Promise<Computer[]> {
    if (!(count >= 1)) throw new RangeError("count is 1 or more");
    const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => this.start({ ...options, ...(options.name !== undefined ? { name: `${options.name}-${i}` } : {}) })));
    const failed = settled.find((one) => one.status === "rejected");
    const got = settled.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
    if (failed) {
      await Promise.allSettled(got.map((one) => one.release()));
      throw (failed as PromiseRejectedResult).reason;
    }
    return got;
  }

  /** The computer `id`, as a handle. */
  async get(id: string): Promise<Computer> {
    return new Computer(this, await this.backend.get(id));
  }

  /** The computers held for you now; with `name`, those started under it. */
  async list(options: { name?: string } = {}): Promise<Computer[]> {
    return (await this.backend.list()).filter((one) => options.name === undefined || one.name === options.name).map((one) => new Computer(this, one));
  }

  /** Wait for every process at once; them, ended, in order. */
  static gather(processes: readonly Process[], options: { timeoutMs?: number } = {}): Promise<Process[]> {
    return Promise.all(processes.map((one) => one.wait(options)));
  }
}
