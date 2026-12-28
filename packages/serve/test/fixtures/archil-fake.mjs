// A fake Archil disk behind ArchilDisk (serve/src/workspace/archil-disk.ts), in memory, for ArchilWorkspace's tests.
// It answers the way the disk's file API and serverless exec do, as far as the SDK, Archil's docs and one live run on
// a dev disk showed:
// - a disk is a filesystem: a file where a directory has to be, or a directory where a file is put, is refused (a 400;
//   the real code is not documented, and the workspace does not read it);
// - a put or an append is invisible until it is acknowledged: the bytes are staged, the call waits on `hold` (a promise
//   a test can keep pending), and only then are they committed, at once, and the call resolves;
// - a create (createObject: a PUT with If-None-Match: *, as a live probe showed Archil honour it) is a put that commits
//   only when nothing is at the key when it is acknowledged, and answers whether it did (false: Archil's 412). Over a
//   folder it is refused as a put is (the probe did not cover a folder there);
// - a ranged read takes the Range header itself ("bytes=a-b"): 206 with the slice, 416 past the end;
// - an append takes at most 1 MiB a call (400 EntityTooLarge above it);
// - a listing comes in pages of `pageSize` entries: one level under a "/" delimiter, or, recursive, every key flat,
//   folders included as "<key>/" markers (as the live run showed: an exec's empty folders were listed); a first page
//   with start-after holds the keys after it in byte order alone (S3's start-after);
// - symbolic links (only an exec can make one), as the live run showed: a link lists as an object (a file), a GET of
//   it answers 501 NotImplemented, a GET through a linked folder 404, a put or an append through one 409 ("an existing
//   object blocks the path"), and nothing is listed under one; a DELETE of a link removes the link only;
// - grep runs the pattern (JavaScript's regex standing in for ripgrep's) in a worker, stops at maxResults
//   ("max_results") or at maxDurationSeconds ("deadline"), skips binary files and links, reads globs as ripgrep does,
//   and returns its matches in no useful order (reversed here), as the real one returns a sample;
// - exec mounts ONLY its subdirectories (`mounts`: name → folder of the disk): it runs the command line with /bin/sh as a
//   local child, in its own process group, killed when the line ends (the container's end), on one temporary folder per
//   mount holding just that folder's keys, at the place /mnt/archil/<name> names; what each holds afterwards replaces
//   its folder (files, folders and links), and nothing else on the disk changes. Each must be a folder; while an exec
//   holds them, a put, an append or a delete under one is refused with 409, as the service refuses a write to a path
//   another client holds. A computer's FUSE mount of a folder (`delegate`, a test's) takes Archil's write delegation:
//   while it holds, a put, an append or a delete under that folder is refused with 409 OperationAborted, as the live
//   service refused a run's skills laid after its computer mounted the run's folder. `banner` (a test's) is printed
//   before the command's own stdout, as a platform's message would be, and `answerLimit` cuts the answer's stdout, as a
//   platform's limit on an answer would;
// - a disk Archil no longer has (`gone`, a test's: { region, words }) fails every call, the ranged read included, as the
//   seam fails it when Archil's lookup of the disk answers 404 (archil-disk.ts ArchilDiskMissing; the seam looks again
//   after any 404, so a disk removed mid-run fails the same way), naming the disk, the region and Archil's words;
// - a put or an append under a folder that is not there (`parentless`) is 404 NoSuchKey, as staging's Archil answered,
//   where the default makes the parents as the SDK's documentation says.
// Every call is recorded in `calls`: { op, key | prefix | directory | mounts, ... }; every exec's materialized file keys
// (per mount, relative to its folder) in `materialized`.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import * as seam from "../../dist/workspace/archil-disk.js";

export const APPEND_MAX = 1024 * 1024;

export class FakeDiskError extends Error {
  constructor(status, code, message) {
    super(`${status} ${code}: ${message}`);
    this.name = "FakeDiskError";
    this.status = status;
    this.code = code;
  }
}

const parentsOf = (key) => {
  const parts = key.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
};

/** ripgrep's -g rule, as far as these tests need it: a glob with no "/" is matched against the file's name, one with a
 *  "/" against its path from the directory searched; `[…]` is a class, `{a,b}` alternatives, and a backslash takes the
 *  next character as itself. */
function globMatches(glob, rel) {
  let out = "";
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "\\" && i + 1 < glob.length) out += glob[++i].replace(/[.+^${}()|[\]\\*?]/g, "\\$&");
    else if (c === "[" && glob.indexOf("]", i + 1) !== -1) {
      const end = glob.indexOf("]", i + 1);
      out += `[${glob.slice(i + 1, end).replace(/\\/g, "\\\\")}]`;
      i = end;
    } else if (c === "{") { braces++; out += "(?:"; }
    else if (c === "}" && braces > 0) { braces--; out += ")"; }
    else if (c === "," && braces > 0) out += "|";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const regex = new RegExp(`^${out}$`);
  return regex.test(glob.includes("/") ? rel : rel.split("/").at(-1));
}

const GREP_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const regex = new RegExp(workerData.pattern);
for (const file of workerData.files) {
  const lines = file.text.split("\\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((text, i) => { if (regex.test(text)) parentPort.postMessage({ file: file.key, line: i + 1, text }); });
}
parentPort.postMessage({ done: true });
`;

/** Collections are also mutated directly by tests, so their key changes invalidate the listing index here. */
class ListingMap extends Map {
  #changed;
  constructor(changed) {
    super();
    this.#changed = changed;
  }
  set(key, value) {
    if (!this.has(key)) this.#changed();
    return super.set(key, value);
  }
  delete(key) {
    const removed = super.delete(key);
    if (removed) this.#changed();
    return removed;
  }
  clear() {
    if (this.size) this.#changed();
    super.clear();
  }
}

class ListingSet extends Set {
  #changed;
  constructor(changed) {
    super();
    this.#changed = changed;
  }
  add(key) {
    if (!this.has(key)) this.#changed();
    return super.add(key);
  }
  delete(key) {
    const removed = super.delete(key);
    if (removed) this.#changed();
    return removed;
  }
  clear() {
    if (this.size) this.#changed();
    super.clear();
  }
}

/** A Map that keeps the time each key was last set: a file's S3 lastModified, as a listing gives it. */
class StampedMap extends ListingMap {
  times = new Map();
  set(key, value) { this.times?.set(key, Date.now()); return super.set(key, value); }
  delete(key) { this.times.delete(key); return super.delete(key); }
}

export class FakeArchilDisk {
  id = "dsk-00000000000fa4e0";
  #listing;
  #listingChanged = () => { this.#listing = undefined; };
  /** key -> bytes, each with its last set's time (`files.times`) */
  files = new StampedMap(this.#listingChanged);
  /** directory keys (no trailing "/") */
  dirs = new ListingSet(this.#listingChanged);
  /** key -> link target */
  links = new ListingMap(this.#listingChanged);
  calls = [];
  pageSize = 2;
  /** When set, a listing's start-after is ignored (every page from the first key), as a disk that does not take it would. */
  ignoresStartAfter = false;
  /** While set, a put or an append waits on it before it is committed. */
  hold = undefined;
  /** When set ({ region, words }), the disk is gone at Archil: every call fails with ArchilDiskMissing. */
  gone = undefined;
  /** When set, a put or an append under a folder that is not there is 404 NoSuchKey, as staging's Archil answered (an
   *  expert run's `.agents/skills/` on a fresh run folder): no parent is made for it. */
  parentless = false;
  /** Printed before every exec's own stdout, when set. */
  banner = undefined;
  /** The most characters of stdout an exec's answer carries, when set (as a platform's answer limit would cut it). */
  answerLimit = undefined;
  /** When set, an exec sent with a network policy is refused, nothing run, as a plan without network policies refuses it:
   *  { status, code, message } (Archil's code for it, per its plan docs: 403 network_plan_required), answered once
   *  `answered` (a promise, when given) settles. */
  refuseNetwork = undefined;
  /** When set, the disk's region has no serverless exec (gcp-us-central1): every exec is recorded and refused, nothing
   *  run, as Archil there answers "Exec is not enabled". */
  noExec = false;
  /** When set, an exec whose mount another exec holds waits for it, up to that mount's queueMs (its own in `queues`,
   *  else the request's), as the service queues a mount; unset, it is refused at once. */
  queueMounts = false;
  /** A test's: called right after a folder's entries are listed and before each entry (`full`, `key`) is read in `#absorb`. */
  beforeAbsorbRead = undefined;
  /** The paths each running exec holds. */
  #held = new Set();
  /** Each mount's write delegation (delegate): { path }, one per mount. */
  #delegated = new Set();
  /** Each key a write delegation refused, in order. */
  refusedByDelegation = [];
  /** What exec spawned: [file, args]. */
  spawned = [];
  /** Each exec's materialized file keys, per mount name, relative to that mount's subdirectory. */
  materialized = [];

  /** Records `call`, then fails it as a disk gone at Archil fails every call, when `gone` is set. */
  #record(call) {
    this.calls.push(call);
    if (this.gone !== undefined) throw new seam.ArchilDiskMissing(this.id, this.gone.region, this.gone.words);
  }

  #isHeld(key) {
    for (const path of this.#held) if (key === path || key.startsWith(`${path}/`)) return true;
    return false;
  }

  #refuseHeld(key) {
    if (this.#isHeld(key)) throw new FakeDiskError(409, "Conflict", `${key} is checked out by another client`);
    for (const { path } of this.#delegated) {
      if (key === path || key.startsWith(`${path}/`)) {
        this.refusedByDelegation.push(key);
        throw new FakeDiskError(409, "OperationAborted", `The path /${path} cannot be written because another client holds a write delegation`);
      }
    }
  }

  /** A computer's FUSE mount of `path` (a folder of the disk) taking Archil's write delegation for it: until the returned
   *  function lets it go, every put, append and delete at or under `path` over this file API is refused with 409
   *  OperationAborted, as the service refuses it, and the refused key is recorded in `refusedByDelegation`. */
  delegate(path) {
    const held = { path: path.replace(/\/$/, "") };
    this.#delegated.add(held);
    return () => void this.#delegated.delete(held);
  }

  /** A test's: an exec's mount of a folder a computer's mount holds (delegate) is refused, as one is that another exec
   *  holds (the delegation queue). Off: an exec runs beside a mount. */
  delegationHoldsExec = false;
  /** Each folder an exec's mount was refused, in order. */
  execsRefused = [];

  /** A link on the way to `key` (not `key` itself): Archil answers a write through it 409. */
  #linkOnTheWay(key) {
    return parentsOf(key).find((parent) => this.links.has(parent));
  }

  /** `key` may be a file: no directory there, and no file or link on the way to it. */
  #checkFile(key) {
    const link = this.#linkOnTheWay(key);
    if (link !== undefined) throw new FakeDiskError(409, "OperationAborted", `Cannot create the object: an existing object at /${link} blocks the path. Delete or rename it first.`);
    if (this.dirs.has(key)) throw new FakeDiskError(400, "InvalidRequest", `${key} is a directory`);
    for (const parent of parentsOf(key)) if (this.files.has(parent)) throw new FakeDiskError(400, "InvalidRequest", `${parent} is not a directory`);
  }

  #makeParents(key) {
    for (const parent of parentsOf(key)) this.dirs.add(parent);
  }

  async #ack() {
    while (this.hold !== undefined) await this.hold;
  }

  async getRange(key, range) {
    this.#record({ op: "getRange", key, range });
    if (this.links.has(key)) throw new FakeDiskError(501, "NotImplemented", "Not Implemented");
    const bytes = this.files.get(key);
    if (bytes === undefined) throw new FakeDiskError(404, "NoSuchKey", `${key} is not there`);
    const match = /^bytes=(\d+)-(\d+)?$/.exec(range);
    if (!match) throw new FakeDiskError(400, "InvalidRange", range);
    const start = Number(match[1]);
    const end = match[2] === undefined ? bytes.length - 1 : Math.min(Number(match[2]), bytes.length - 1);
    if (start >= bytes.length) return { status: 416, body: new Uint8Array(0) };
    return { status: 206, body: Uint8Array.from(bytes.subarray(start, end + 1)) };
  }

  /** getRange's bytes as one read's body streams, in pieces of 64 KiB. */
  async *getRangeStream(key, range) {
    this.#record({ op: "getRangeStream", key, range });
    if (this.links.has(key)) throw new FakeDiskError(501, "NotImplemented", "Not Implemented");
    const bytes = this.files.get(key);
    if (bytes === undefined) throw new FakeDiskError(404, "NoSuchKey", `${key} is not there`);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) throw new FakeDiskError(400, "InvalidRange", range);
    const end = Math.min(Number(match[2]), bytes.length - 1);
    for (let at = Number(match[1]); at <= end; at += 64 * 1024) yield Uint8Array.from(bytes.subarray(at, Math.min(at + 64 * 1024, end + 1)));
  }

  /** With `parentless`: a put or an append whose folder is not there is 404, as staging's Archil answered. */
  #refuseParentless(key) {
    if (!this.parentless) return;
    const parent = parentsOf(key.replace(/\/$/, "")).at(-1);
    if (parent !== undefined && !this.dirs.has(parent)) throw new FakeDiskError(404, "NoSuchKey", `${parent} is not there`);
  }

  async putObject(key, body) {
    this.#record({ op: "putObject", key, size: body.length });
    this.#refuseParentless(key);
    this.#refuseHeld(key.replace(/\/$/, ""));
    const staged = Uint8Array.from(body);
    if (key.endsWith("/")) {
      const dir = key.slice(0, -1);
      const link = this.#linkOnTheWay(dir) ?? (this.links.has(dir) ? dir : undefined);
      if (link !== undefined) throw new FakeDiskError(409, "OperationAborted", `Cannot create the object: an existing object at /${link} blocks the path. Delete or rename it first.`);
      if (this.files.has(dir)) throw new FakeDiskError(400, "InvalidRequest", `${dir} is a file`);
      for (const parent of parentsOf(dir)) if (this.files.has(parent)) throw new FakeDiskError(400, "InvalidRequest", `${parent} is not a directory`);
      await this.#ack();
      this.#makeParents(dir);
      this.dirs.add(dir);
      return;
    }
    if (this.links.has(key)) throw new FakeDiskError(409, "OperationAborted", `Cannot create the object: an existing object at /${key} blocks the path. Delete or rename it first.`);
    this.#checkFile(key);
    await this.#ack();
    this.#checkFile(key);
    this.#makeParents(key);
    this.files.set(key, staged);
  }

  async createObject(key, body) {
    this.#record({ op: "createObject", key, size: body.length });
    this.#refuseParentless(key);
    this.#refuseHeld(key);
    const staged = Uint8Array.from(body);
    const there = () => this.files.has(key) || this.links.has(key);
    if (this.#linkOnTheWay(key) === undefined && there()) return false;
    this.#checkFile(key);
    await this.#ack();
    if (this.#linkOnTheWay(key) === undefined && there()) return false;
    this.#checkFile(key);
    this.#makeParents(key);
    this.files.set(key, staged);
    return true;
  }

  async appendObject(key, body) {
    this.#record({ op: "appendObject", key, size: body.length, head: Buffer.from(body.subarray(0, 8)).toString("latin1") });
    if (body.length > APPEND_MAX) throw new FakeDiskError(400, "EntityTooLarge", `an append takes at most ${APPEND_MAX} bytes`);
    this.#refuseParentless(key);
    this.#refuseHeld(key);
    if (this.links.has(key)) throw new FakeDiskError(409, "OperationAborted", `Cannot create the object: an existing object at /${key} blocks the path. Delete or rename it first.`);
    this.#checkFile(key);
    const staged = Uint8Array.from(body);
    await this.#ack();
    this.#makeParents(key);
    const before = this.files.get(key) ?? new Uint8Array(0);
    this.files.set(key, Buffer.concat([before, staged]));
  }

  /** Multipart uploads begun and not yet completed or aborted: id -> { key, parts }. */
  uploads = new Map();
  #uploadIds = 0;

  async createUpload(key) {
    this.#record({ op: "createUpload", key });
    this.#refuseParentless(key);
    this.#refuseHeld(key);
    const uploadId = `upload-${++this.#uploadIds}`;
    this.uploads.set(uploadId, { key, parts: new Map() });
    return uploadId;
  }

  async uploadPart(key, uploadId, partNumber, body) {
    this.#record({ op: "uploadPart", key, partNumber, size: body.length });
    const upload = this.uploads.get(uploadId);
    if (upload === undefined || upload.key !== key) throw new FakeDiskError(404, "NoSuchUpload", `${uploadId} is no upload of ${key}`);
    upload.parts.set(partNumber, Uint8Array.from(body));
    return { partNumber, etag: `"${uploadId}-${partNumber}"` };
  }

  async completeUpload(key, uploadId, parts) {
    this.#record({ op: "completeUpload", key, parts: parts.length });
    const upload = this.uploads.get(uploadId);
    if (upload === undefined || upload.key !== key) throw new FakeDiskError(404, "NoSuchUpload", `${uploadId} is no upload of ${key}`);
    const bodies = parts.map(({ partNumber, etag }) => {
      if (etag !== `"${uploadId}-${partNumber}"` || !upload.parts.has(partNumber)) throw new FakeDiskError(400, "InvalidPart", `part ${partNumber} of ${uploadId}`);
      return upload.parts.get(partNumber);
    });
    for (const [at, body] of bodies.entries()) if (at < bodies.length - 1 && body.length < 5 * 1024 * 1024) throw new FakeDiskError(400, "EntityTooSmall", `part ${at + 1} of ${uploadId} is under 5 MiB`);
    this.#refuseParentless(key);
    this.#refuseHeld(key);
    if (this.links.has(key)) throw new FakeDiskError(409, "OperationAborted", `Cannot create the object: an existing object at /${key} blocks the path. Delete or rename it first.`);
    this.#checkFile(key);
    await this.#ack();
    this.#checkFile(key);
    this.#makeParents(key);
    this.files.set(key, Buffer.concat(bodies));
    this.uploads.delete(uploadId);
  }

  async abortUpload(key, uploadId) {
    this.#record({ op: "abortUpload", key });
    this.uploads.delete(uploadId);
  }

  async deleteObject(key) {
    this.#record({ op: "deleteObject", key });
    if (key.endsWith("/")) {
      const dir = key.slice(0, -1);
      this.#refuseHeld(dir);
      if (!this.dirs.has(dir)) return;
      const prefix = `${dir}/`;
      const inside = [...this.files.keys(), ...this.dirs, ...this.links.keys()].some((k) => k.startsWith(prefix));
      if (inside) throw new FakeDiskError(400, "DirectoryNotEmpty", `${dir} is not empty`);
      this.dirs.delete(dir);
      return;
    }
    this.#refuseHeld(key);
    // A link is removed, never what it points at.
    this.files.delete(key);
    this.links.delete(key);
  }

  async deleteObjects(keys) {
    const errors = [];
    for (const key of keys) {
      try {
        await this.deleteObject(key);
      } catch (error) {
        // A key's refusal is listed; a failure of the whole call (a disk that is gone) fails it, as the SDK's does.
        if (!(error instanceof FakeDiskError)) throw error;
        errors.push({ key, code: error.code, message: error.message });
      }
    }
    return errors;
  }

  /** The keys are sorted once per disk state. Each listing builds its delimiter view before taking pages from it. */
  #listingEntries(prefix, recursive) {
    if (this.#listing === undefined) {
      const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
      const keys = [...this.files.keys(), ...this.links.keys(), ...[...this.dirs].map((d) => `${d}/`)].sort(byBytes);
      this.#listing = { keys, byPrefix: new Map() };
    }
    const { keys, byPrefix } = this.#listing;
    const query = `${recursive ? "flat" : "children"}:${prefix}`;
    const cached = byPrefix.get(query);
    if (cached !== undefined) return cached;

    const entries = [];
    const seen = new Set();
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      const cut = key.indexOf("/", prefix.length);
      if (!recursive && cut !== -1) {
        const common = key.slice(0, cut + 1);
        if (!seen.has(common)) { seen.add(common); entries.push({ prefix: common }); }
        continue;
      }
      entries.push({ key });
    }
    byPrefix.set(query, entries);
    return entries;
  }

  async listPage(prefix, { recursive = false, token, startAfter } = {}) {
    this.#record({ op: "listPage", prefix, recursive, token, ...(startAfter === undefined ? {} : { startAfter }) });
    const entries = this.#listingEntries(prefix, recursive);
    // start-after (a first page's): the keys after it in byte order alone; a token is an index into the whole listing.
    const past = (entry) => Buffer.compare(Buffer.from(entry.key ?? entry.prefix), Buffer.from(startAfter)) > 0;
    const start = token !== undefined ? Number(token) : startAfter === undefined || this.ignoresStartAfter ? 0 : (() => {
      const at = entries.findIndex(past);
      return at === -1 ? entries.length : at;
    })();
    const page = entries.slice(start, start + this.pageSize);
    const next = start + this.pageSize < entries.length ? String(start + this.pageSize) : undefined;
    return {
      objects: page.filter((e) => e.key !== undefined).map(({ key }) => {
        const size = this.files.get(key)?.length ?? this.links.get(key)?.length ?? 0;
        // A file's etag is its MD5, as S3 gives an object put in one request.
        const bytes = this.files.get(key);
        const etag = bytes === undefined ? {} : { etag: createHash("md5").update(bytes).digest("hex") };
        return { key, size, ...(this.files.times.has(key) ? { mtimeMs: this.files.times.get(key) } : {}), ...etag };
      }),
      commonPrefixes: page.filter((e) => e.prefix !== undefined).map((e) => e.prefix),
      ...(next === undefined ? {} : { next }),
    };
  }

  async grep(request) {
    this.#record({ op: "grep", ...request });
    const { directory, within, pattern, recursive, maxResults, maxDurationSeconds, globs } = request;
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new seam.GrepPatternRefused(`bad pattern: ${error.message}`);
    }
    // The folder searched: `within` the folder mounted, as the real seam's ripgrep searches ./<within>.
    const searched = within === undefined || within === "" ? directory : `${directory}/${within}`;
    const base = searched === "" ? "" : `${searched}/`;
    const files = [...this.files.entries()]
      .filter(([key]) => key.startsWith(base) && (recursive || !key.slice(base.length).includes("/")))
      .filter(([key]) => !globs?.length || globs.some((glob) => globMatches(glob, key.slice(base.length))))
      .filter(([, bytes]) => !Buffer.from(bytes.subarray(0, 8000)).includes(0))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, bytes]) => ({ key, text: Buffer.from(bytes).toString("utf8") }));
    return new Promise((resolve) => {
      const matches = [];
      const worker = new Worker(GREP_WORKER, { eval: true, workerData: { pattern, files } });
      let reason;
      const stop = (why) => { if (reason === undefined) { reason = why; void worker.terminate(); } };
      const timer = setTimeout(() => stop("deadline"), maxDurationSeconds * 1000);
      worker.on("message", (message) => {
        if (message.done) { stop("completed"); return; }
        if (reason !== undefined) return;
        matches.push(message);
        if (matches.length >= maxResults) stop("max_results");
      });
      worker.on("exit", () => { clearTimeout(timer); resolve({ matches: matches.reverse(), stoppedReason: reason ?? "incomplete" }); });
    });
  }

  /** The subdirectory's keys written out under `mount`; the file keys written, relative to the subdirectory. */
  #materialize(mount, sub) {
    const base = `${sub}/`;
    const written = [];
    for (const dir of [...this.dirs].sort()) if (dir.startsWith(base)) mkdirSync(join(mount, dir.slice(base.length)), { recursive: true });
    for (const [key, bytes] of this.files) {
      if (!key.startsWith(base)) continue;
      const rel = key.slice(base.length);
      mkdirSync(dirname(join(mount, rel)), { recursive: true });
      writeFileSync(join(mount, rel), bytes);
      written.push(rel);
    }
    for (const [key, target] of this.links) {
      if (!key.startsWith(base)) continue;
      const rel = key.slice(base.length);
      mkdirSync(dirname(join(mount, rel)), { recursive: true });
      symlinkSync(target, join(mount, rel));
    }
    return written.sort();
  }

  /** The subdirectory replaced by what `mount` holds: links kept as links, never followed; the rest of the disk kept.
   *  An entry removed between the listing and its read (e.g. git's background maintenance.lock) counts as not there;
   *  any other read error still fails. */
  #absorb(mount, sub) {
    const base = `${sub}/`;
    for (const map of [this.files, this.links]) for (const key of [...map.keys()]) if (key.startsWith(base)) map.delete(key);
    for (const dir of [...this.dirs]) if (dir.startsWith(base)) this.dirs.delete(dir);
    const walk = (abs, rel) => {
      let names;
      try {
        names = readdirSync(abs);
      } catch (error) {
        if (abs !== mount && error?.code === "ENOENT") {
          this.dirs.delete(rel);
          return;
        }
        throw error;
      }
      for (const name of names) {
        const full = join(abs, name);
        const key = `${rel}/${name}`;
        try {
          this.beforeAbsorbRead?.(full, key);
          const stats = lstatSync(full);
          if (stats.isSymbolicLink()) this.links.set(key, readlinkSync(full));
          else if (stats.isDirectory()) { this.dirs.add(key); walk(full, key); }
          else if (stats.isFile()) this.files.set(key, readFileSync(full));
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          throw error;
        }
      }
    };
    walk(mount, sub);
  }

  async exec(request) {
    this.#record({ op: "exec", mounts: { ...request.mounts }, checkoutPaths: request.checkoutPaths, queueMs: request.queueMs, ...(request.queues === undefined ? {} : { queues: { ...request.queues } }), image: request.image, network: request.network, command: request.command });
    if (this.noExec) throw new FakeDiskError(400, "BadRequest", "Exec is not enabled");
    if (request.network !== undefined && this.refuseNetwork !== undefined) {
      const { status, code, message, answered } = this.refuseNetwork;
      if (answered) await answered;
      throw new FakeDiskError(status, code, message);
    }
    const mounts = Object.entries(request.mounts ?? {});
    if (mounts.length === 0) throw new FakeDiskError(400, "ValidationError", "an exec mounts at least one folder");
    for (const [name, sub] of mounts) {
      if (typeof sub !== "string" || sub === "") throw new FakeDiskError(400, "ValidationError", "this fake mounts a subdirectory only");
      if (!this.dirs.has(sub)) throw new FakeDiskError(400, "ValidationError", `mount of ${sub}: no such directory`);
      const until = Date.now() + (this.queueMounts ? (request.queues?.[name] ?? request.queueMs ?? 0) : 0);
      const busy = () => this.#isHeld(sub) || (this.delegationHoldsExec === true && [...this.#delegated].some(({ path }) => sub === path || sub.startsWith(`${path}/`)));
      while (busy() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
      if (busy()) this.execsRefused.push(sub);
      if (busy()) throw new FakeDiskError(400, "ValidationError", `mount of ${sub}: delegation queue expired`);
    }
    for (const [, sub] of mounts) this.#held.add(sub);
    const places = mounts.map(([name, sub]) => ({ name, sub, dir: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `archil-fake-mnt-${name}-`)) }));
    try {
      this.materialized.push(Object.fromEntries(places.map(({ name, sub, dir }) => [name, this.#materialize(dir, sub)])));
      let line = request.command;
      for (const { name, dir } of places) line = line.replaceAll(`/mnt/archil/${name}`, dir);
      const args = ["-c", line];
      this.spawned.push(["/bin/sh", args]);
      const answer = await new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", args, { cwd: "/", env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const out = [];
        const err = [];
        child.stdout.on("data", (c) => out.push(c));
        child.stderr.on("data", (c) => err.push(c));
        child.on("error", reject);
        child.on("close", (code) => {
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
          const stdout = (this.banner ?? "") + Buffer.concat(out).toString("utf8");
          resolve({ exitCode: code ?? 137, stdout: this.answerLimit === undefined ? stdout : stdout.slice(0, this.answerLimit), stderr: Buffer.concat(err).toString("utf8") });
        });
      });
      for (const { sub, dir } of places) this.#absorb(dir, sub);
      return answer;
    } finally {
      for (const { sub, dir } of places) {
        this.#held.delete(sub);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
