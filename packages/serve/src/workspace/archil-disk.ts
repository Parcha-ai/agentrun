// The part of an Archil disk ArchilWorkspace calls (archil.ts): its file API and its serverless exec, behind one seam,
// so the workspace is tested against a fake (test/fixtures/archil-fake.mjs) and runs on Archil's Node SDK, the npm
// package `disk`, pinned at 1.12.0. What the SDK does, read from its shipped types and source:
// - Credentials: one account API key, sent as `Authorization: Bearer <key>` both to the control plane (disks.get, grep,
//   exec) and to the disk's S3-compatible endpoint (objects). The key is an option, a function asked on every call
//   (serve keeps keys in its sealed store); nothing here reads the environment, and every setting is passed to the SDK
//   so it reads none of its own either. The key is never logged, returned or put in an error.
// - Endpoints: the region names the control plane. The S3 endpoint is given here explicitly (the settings' s3Url: the
//   one the owner gave, else the region's, archil-settings.ts ARCHIL_S3_URLS): the SDK derives it from the region
//   internally, and no exported part of it says which it is. The same URL goes to the SDK's public `s3BaseUrl` option and to the ranged read below, so both talk to one
//   endpoint. Since the account key goes to it, it must be https on an Archil host for the disk's region (the live one:
//   s3.green.us-east-1.aws.prod.archil.com for aws-us-east-1); plain http only to this machine's loopback, in tests.
// - The object calls' connection: the SDK sends every call on one HTTP/2 session per host, shared by the whole process
//   (an undici Agent of its own, one connection), and keeps sending on a session Archil's gateway reset a stream on
//   with NGHTTP2_ENHANCE_YOUR_CALM: its own tries and serve's all landed on the session told to calm down, measured on
//   a refused start. So the SDK's Disk is given a client of serve's for its object calls (s3Client), on a session of
//   serve's (s3Session): one per host for the process, as before, but one whose call failed with an HTTP/2 stream or
//   session error or a GOAWAY is let go (renewS3Session), and the next call, a try again included, opens a new one.
//   The old one closes once its calls in flight end. The control plane (disks.get, exec, grep) stays on the SDK's.
// - Objects: putObject is one PUT up to 16 MiB, above it a multipart upload that appears whole when it completes, its
//   parts sent one at a time (PART_CONCURRENCY: the SDK's default sends 4, and a few 16 MiB streams at once on one
//   session are what the gateway resets); appendObject takes at most 1 MiB a call and the SDK never retries it (a retry
//   could append twice); deleteObject is idempotent; listObjects is ListObjectsV2, one level under a "/" delimiter
//   unless recursive, in pages. The disk is a filesystem, so "a/" is a directory: putting an empty "a/" makes one. There
//   is no rename, copy or link call.
// - A create that never replaces (createObject) is S3's `If-None-Match: *`, which the SDK has no option for, and which a
//   live probe showed Archil honour: a second conditional PUT of a key answers 412 PreconditionFailed and keeps the
//   first object, two at once leave one 200 and one 412, and a conditional CompleteMultipartUpload over a key that is
//   there answers 412 and keeps it. So up to 16 MiB it is one plain PUT of this module's own, to the same URL as the
//   ranged read below, with the same Bearer key and no redirect followed, tried again as the SDK tries its puts. A 412
//   on a later try is not taken as held: a try that committed and lost its answer also answers 412 then, so the object
//   is read back, and it is this create's when it is these bytes; so is it when the last try fails (a lost connection,
//   a 429 or a 5xx), since that try may have landed too. Above 16 MiB the SDK's multipart upload stages the
//   parts and this module's own conditional complete, tried once (the SDK does not retry a complete either: a complete
//   that landed is not there to complete again), finishes it; a complete whose answer was lost, or that answered 200
//   with an <Error> body (S3 sends the status before the complete is done), is read back the same way, and one whose
//   body is PreconditionFailed is held. An upload that made nothing is aborted. Whether a folder at the key fails a conditional PUT was not probed:
//   the Workspace looks for one first (archil.ts writeNew).
// - A ranged read is the S3 Range header, which the SDK has no option for: it is a plain GET of
//   <S3 endpoint>/<disk>/<key> with the same Bearer key and a Range header, tried again on a 429, a 5xx or a failed
//   connection, as the SDK does its own reads. A redirect is never followed (the key would go with it), and each try
//   gives up after readTimeoutMs. No more than the range is read: a 206 whose Content-Range is another slice is refused,
//   and from a 200 that ignored the range the bytes before it are dropped as they stream and none after it are read.
//   Only the bytes kept are held.
// - A streamed ranged read (getRangeStream) whose connection breaks after its reply began goes on from the byte it
//   broke at, on a new request (READ_TRIES in all). The two parts are joined only while the object's strong ETag (sent
//   as If-Match, and compared), its size and its Last-Modified are the same. With no ETag, or a difference, the read starts
//   again from its first byte where none was handed on yet, else it fails (ReadBroke). What that does not notice: a file
//   written in place at the same size within the second of its last change, or with its old time put back. A new request
//   waits first: one sent at once after an HTTP/2 session failed is given that same session by undici, and fails on it.
//   A read held whole (getRange) has handed nothing on, so it is read again from its first byte, within the same limits.
// - grep: ripgrep's regex, a directory, recursive or not, a deadline of at most 30 s, 1,000 results by default; when it
//   stops early its matches are a sample, not the first ones.
// - exec: Archil.exec({ disks, command, baseImage | imageId }) runs one shell line in a fresh container with each disk
//   mounted at /mnt/archil/<name>. A mount with `subdirectory` exposes that folder only, and with `queueMs` (and no
//   checkoutPaths) it holds that folder for the line, waiting up to queueMs for another client's hold. `disks` is a map
//   from mount name to a mount, so one disk can be mounted twice, each a different folder (the types allow it; the docs
//   neither promise nor forbid it). It answers once the line ended, with stdout and stderr as text (cut by Archil
//   somewhere below 14 MB, measured live) and the exit code. The SDK retries it only when the connection failed, so a
//   line never runs twice. With no image, Archil's default exec image (measured live: git 2.34.1); serve's claim names
//   DEFAULT_ARCHIL_EXEC_IMAGE unless the owner saved another (archil-settings.ts).
import { ARCHIL_TOOL_UID } from "@parcha/agentrun-computer";
import type { Archil as ArchilClient, Disk as SdkDisk } from "disk";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { logLine } from "../log-line.js";
import { stderrLog } from "./computer-intervals.js";
import { type GrepExec, grepAnswer, grepCommand, GREP_MOUNT } from "./archil-grep.js";
export { GrepPatternRefused } from "./archil-grep.js";
import { syncTally } from "./sync-tally.js";
import { GREP_FILE_MAX } from "./workspace.js";

/** One object of a listing: its whole key, its size in bytes, and its time (S3's lastModified, in ms) when the listing
 *  gives one. */
/** `etag`: the S3 ETag the listing gave, unquoted and in lower case. */
export type ArchilObject = { readonly key: string; readonly size: number; readonly mtimeMs?: number; readonly etag?: string };
/** One page of a listing: objects at that level, and the "<prefix>…/" directories below it (with a delimiter). */
export type ArchilListPage = { readonly objects: readonly ArchilObject[]; readonly commonPrefixes: readonly string[]; readonly next?: string };
export type ArchilGrepRequest = {
  /** The folder mounted: the run's root, a path the server made. */
  readonly directory: string;
  /** The folder searched, relative to `directory` ("" or none for all of it). */
  readonly within?: string;
  readonly pattern: string;
  readonly recursive: boolean;
  readonly maxResults: number;
  readonly maxDurationSeconds: number;
  readonly globs?: readonly string[];
};
export type ArchilGrepAnswer = {
  readonly matches: readonly { readonly file: string; readonly line: number; readonly text: string }[];
  readonly stoppedReason: string;
};
/** The image an exec runs in, pinned by digest: a public OCI reference `<name>@sha256:<64 hex>`, or an image built
 *  through Archil's images API with the digest it was built at (checked against Archil before the first exec). */
export type ArchilImage = { readonly baseImage: string } | { readonly imageId: string; readonly digest: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** `image` checked as an ArchilImage pinned by digest, and copied: only its own fields, nothing else it carries. */
export function pinnedImage(image: unknown): ArchilImage {
  const refuse = (): never => { throw new Error("an Archil exec image is pinned by digest: { baseImage: \"<name>@sha256:<64 hex>\" } or { imageId: \"<64 hex>\", digest: \"sha256:<64 hex>\" }"); };
  if (typeof image !== "object" || image === null) return refuse();
  const { baseImage, imageId, digest } = image as Record<string, unknown>;
  if (baseImage !== undefined) {
    if (imageId !== undefined || digest !== undefined || typeof baseImage !== "string" || !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(baseImage)) return refuse();
    return { baseImage };
  }
  if (typeof imageId !== "string" || !/^[0-9a-f]{64}$/.test(imageId) || typeof digest !== "string" || !DIGEST.test(digest)) return refuse();
  return { imageId, digest };
}

/** An exec's network: its egress denied, so the container reaches nothing but the disk's own mounts. */
export type ArchilExecNetwork = { readonly egress: { readonly default: "deny" } };
/** The one network an exec is given: no egress. */
export const DENY_EGRESS: ArchilExecNetwork = Object.freeze({ egress: Object.freeze({ default: "deny" as const }) });

/** One exec: `command` runs with each folder of `mounts` (mount name → folder of the disk), and nothing else of the
 *  disk, at /mnt/archil/<name>, each held for the line (waiting up to queueMs for another client's hold), in `image` or
 *  Archil's default, with `network` (absent: Archil's default, egress open). */
export type ArchilExecRequest = {
  readonly mounts: Readonly<Record<string, string>>;
  readonly queueMs: number;
  /** A mount's own wait, by its name, in place of queueMs. */
  readonly queues?: Readonly<Record<string, number>>;
  readonly command: string;
  readonly image?: ArchilImage;
  readonly network?: ArchilExecNetwork;
};
export type ArchilExecAnswer = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

/** The disk itself is not there: Archil's lookup of it, made before the SDK's first call and again after any call
 *  answered 404, answered 404 (removed, at the start or mid-run, or the key's account or region holds none of that id).
 *  Every call that meets it fails with it. It carries no HTTP `status`, so no caller reads it as a missing file or
 *  folder. */
export class ArchilDiskMissing extends Error {
  constructor(readonly disk: string, readonly region: string, words: string, options?: ErrorOptions) {
    super(`the Archil disk ${disk} is not there in region ${region}: ${words}`, options);
    this.name = "ArchilDiskMissing";
  }
}

/**
 * An Archil disk, keys relative to its root. A failed call rejects with an error carrying the HTTP `status` when there
 * was an answer (the SDK's ArchilS3Error and ArchilApiError do, and so does the ranged read here), or ArchilDiskMissing
 * when Archil has no such disk.
 */
/** A part of a multipart upload, as the disk took it. */
export type UploadedPart = { readonly partNumber: number; readonly etag: string };

export type ImportExec = {
  readonly command: string;
  readonly disks: {
    /** Omitted only to remove staging files from the target. */
    readonly source?: { disk: string; subdirectory: string; readOnly: true };
    readonly record_source?: { disk: string; subdirectory: string; readOnly: true };
    readonly record_target?: { disk: string; subdirectory: string; readOnly: boolean; queueMs: number };
    /** Omitted only to read the source when the target folder does not exist. */
    readonly target?: { disk: string; subdirectory: string; readOnly: boolean; queueMs: number };
  };
};

export interface ArchilDisk {
  /** A provider that can mount an agent folder from another disk read-only beside this one. */
  importExec?(request: ImportExec): Promise<ArchilExecAnswer>;
  readonly id: string;
  /** GET `key` with the Range header `range` ("bytes=a-b"): the bytes a to b (fewer at the object's end), with status
   *  206, or 200 when the gateway ignored the range (the bytes before a are dropped as they stream, and none after b
   *  are read); a 206 whose Content-Range is another slice is refused; 416 (an empty body) when it starts past the
   *  end. The body holds only those bytes. One whose connection breaks is read again from a, up to READ_TRIES requests in
   *  all; past that it throws ReadBroke. `signal`: ends it, a pause between two tries included. */
  getRange(key: string, range: string, signal?: AbortSignal): Promise<{ readonly status: number; readonly body: Uint8Array }>;
  /** The bytes getRange gives, as one GET's body streams, each chunk handed on as it comes: so a large read is one
   *  request, never many ranges (each of which a gateway that ignores Range would answer from the object's start).
   *  One whose connection breaks goes on from there on a new request, while the object's version (ETag, size,
   *  Last-Modified) is the same, up to READ_TRIES requests in all; past that, or where it is another, it throws ReadBroke.
   *  `signal`: ends it, a pause between two tries included.
   *  `log` receives one line if the resumed range completes. */
  getRangeStream(key: string, range: string, signal?: AbortSignal, log?: (line: string) => void): AsyncIterable<Uint8Array>;
  /** Resolves once the disk answered 200: the object is committed. */
  putObject(key: string, body: Uint8Array): Promise<void>;
  /** `key` made with `body` only where nothing is (If-None-Match: *): true once the disk committed it, false when
   *  something was there (Archil's 412), which is kept. */
  createObject(key: string, body: Uint8Array): Promise<boolean>;
  /** At most 1 MiB. Resolves once the disk answered 200. */
  appendObject(key: string, body: Uint8Array): Promise<void>;
  /** A multipart upload of `key` begun, by its id: nothing is at `key` from it until completeUpload. */
  createUpload(key: string): Promise<string>;
  /** Part `partNumber` (from 1) of upload `uploadId`: at least 5 MiB, but for the last part. */
  uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<UploadedPart>;
  /** The upload's parts made the object at `key`, replacing what was there. Not tried again: a complete that landed is
   *  not there to complete again. */
  completeUpload(key: string, uploadId: string, parts: readonly UploadedPart[]): Promise<void>;
  /** The upload's parts dropped; one already gone is no failure. */
  abortUpload(key: string, uploadId: string): Promise<void>;
  deleteObject(key: string): Promise<void>;
  /** The keys that were not deleted, with why. */
  deleteObjects(keys: readonly string[]): Promise<readonly { readonly key: string; readonly code?: string; readonly message?: string }[]>;
  /** One page of the listing of `prefix`: `token` the page after a page's `next`; `startAfter` (a first page's only) the
   *  keys after that one alone, in the disk's key order (S3's start-after). */
  listPage(prefix: string, options: { readonly recursive: boolean; readonly token?: string; readonly startAfter?: string }): Promise<ArchilListPage>;
  grep(request: ArchilGrepRequest): Promise<ArchilGrepAnswer>;
  exec(request: ArchilExecRequest): Promise<ArchilExecAnswer>;
}

export type ArchilDiskOptions = {
  /** The disk's id, dsk-<16 hex digits>. */
  readonly disk: string;
  /** Its region, e.g. aws-us-east-1: it names the control plane. */
  readonly region: string;
  /** The account API key, asked for on every call (serve gives it from its sealed store; nothing here reads the
   *  environment). A new key is taken up by the next call. */
  readonly key: () => string | Promise<string>;
  /** The disk's S3-compatible endpoint (the setting AGENTRUN_ARCHIL_S3_URL): https, on an Archil host for `region`. */
  readonly s3BaseUrl: string;
  /** Another control plane than the region's: a test's loopback server, which also lets s3BaseUrl be a loopback one. */
  readonly baseUrl?: string;
  /** How long one try of a ranged read may take (default 60 s). */
  readonly readTimeoutMs?: number;
  /** A preview probes a listed empty file once, including when a link answers 501. */
  readonly singleStreamAttempt?: boolean;
};

const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])$/; // key-gate: loopback-rule names loopback hosts to allow plain http only to them, in tests

/** The S3 endpoint, checked: https on an Archil host whose name carries the region ("aws-us-east-1" → "…​.us-east-1.aws.
 *  …archil.com"), or, when the control plane is a loopback one too (a test), http(s) to this machine's loopback. */
function checkS3Url(s3BaseUrl: unknown, region: string, baseUrl: string | undefined): URL {
  const refuse = (why: string): never => { throw new Error(`the Archil S3 endpoint (AGENTRUN_ARCHIL_S3_URL) ${why}`); };
  if (typeof s3BaseUrl !== "string") return refuse("is not given");
  let url: URL;
  try {
    url = new URL(s3BaseUrl);
  } catch {
    return refuse("is not a URL");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") refuse("carries more than a scheme, a host and a path");
  if (baseUrl !== undefined && LOOPBACK.test(url.hostname)) {
    let control: URL | undefined;
    try { control = new URL(baseUrl); } catch { control = undefined; }
    if (control !== undefined && LOOPBACK.test(control.hostname) && (url.protocol === "http:" || url.protocol === "https:")) return url;
  }
  if (url.protocol !== "https:") refuse("must be https: the account key goes to it");
  const parts = /^([a-z]+)-(.+)$/.exec(region);
  if (parts === null) refuse(`cannot be checked against region ${JSON.stringify(region)}`);
  const [, provider, location] = parts!;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".archil.com") || !host.includes(`.${location}.${provider}.`)) refuse(`must be an Archil host for region ${region}, not ${host}`);
  return url;
}

/** A failed call of this module's own (a ranged read, a conditional create): the status, and the gateway's code. */
class S3CallError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** Archil's answer, for the runner log (archil-again.ts archilAnswer): its body (an XML error, never an object's
   *  bytes), its request id, and how long its Retry-After asked to wait. */
  readonly body: string;
  readonly requestId: string | undefined;
  readonly retryAfterMs: number | undefined;
  constructor(operation: string, status: number, statusText: string, body: string, headers?: Headers) {
    const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
    super(`S3 ${operation} failed: ${status}${code === undefined ? "" : ` ${code}`} ${statusText}`.trim());
    this.name = "S3CallError";
    this.status = status;
    this.code = code;
    this.body = body.slice(0, 2_000);
    this.requestId = headers?.get("x-amz-request-id") ?? /<RequestId>([^<]*)<\/RequestId>/.exec(body)?.[1] ?? undefined;
    this.retryAfterMs = retryAfterMsOf(headers?.get("retry-after"));
  }
}

/** A Retry-After header's wait in ms: seconds, or an HTTP date; undefined when there is none or it can't be read. */
function retryAfterMsOf(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1_000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** `error` marked with how long its call ran, from `at` (its tries the SDK made again included), for the runner log
 *  (archil-again.ts archilAnswer). The first mark stays. */
function timed(error: unknown, at: number): unknown {
  if (error !== null && typeof error === "object" && !Object.hasOwn(error, "archilMs")) {
    try {
      Object.defineProperty(error, "archilMs", { value: Date.now() - at, enumerable: false });
    } catch {
      // A frozen error keeps no mark.
    }
  }
  return error;
}

/** The most requests one ranged read sends, however far each one got. */
export const READ_TRIES = 5;
/** The longest a ranged read waits, all its tries together, from a failure to the next reply: no try starts past it. */
export const READ_WAIT_MS = 120_000;
/** Why a read that broke part way did not go on: its tries were spent, the object there now is another version, or
 *  the endpoint gave no ETag to tell. */
export type ReadBrokeWhy = "spent" | "changed" | "unversioned";
/** A read whose connection broke after its reply began, and which could not go on. `cause`: the last failure. */
export class ReadBroke extends Error {
  constructor(readonly why: ReadBrokeWhy, readonly tries: number, key: string, options: ErrorOptions) {
    super(`the connection broke while ${key} was read (${tries} ${tries === 1 ? "try" : "tries"}, ${why})`, options);
    this.name = "ReadBroke";
  }
}
/** The tries of one read: at most `most` requests, none started once `waitMs` was spent between a failure and the reply
 *  after it, each after a longer pause; `signal` ends a pause at once. */
class Tries {
  used = 1;
  #waited = 0;
  #since: number | undefined;
  constructor(readonly most: number, readonly waitMs: number, readonly signal?: AbortSignal) {}
  /** The endpoint replied: what is read from now on is no wait. */
  replied(): void {
    if (this.#since !== undefined) this.#waited += Date.now() - this.#since;
    this.#since = undefined;
  }
  /** Whether another request may be sent after a failure, its pause waited out. Rejects once the signal aborts. */
  async again(): Promise<boolean> {
    this.signal?.throwIfAborted();
    this.replied();
    const wait = 100 * 2 ** this.used;
    if (this.used >= this.most || this.#waited + wait > this.waitMs) return false;
    this.#since = Date.now();
    await delay(wait, undefined, this.signal === undefined ? {} : { signal: this.signal }).catch(() => this.signal?.throwIfAborted());
    this.used++;
    return true;
  }
}
/** Whether a read failed because the endpoint went silent, which had its whole time already. */
const isTimeout = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === "TimeoutError";
/** What broke a 206 whose body ended, with no error, before the bytes its Content-Range names. */
const endedShort = (got: number, of: number): Error => new Error(`the reply ended after ${got} of its ${of} bytes`);
/** A ranged read's first and last byte. */
const rangeOf = (range: string): readonly [first: number, last: number] => {
  const asked = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (asked === null) throw new Error(`a ranged read asks for "bytes=<first>-<last>", not ${JSON.stringify(range)}`);
  return [Number(asked[1]), Number(asked[2])];
};
/** What an answer says of the object it is of: its ETag where it is a strong one, its whole size, its Last-Modified. */
type Version = { readonly etag?: string; readonly total?: number; readonly modified?: string };
const versionOf = (response: Response): Version => {
  const tag = response.headers.get("etag") ?? "";
  const total = response.status === 206
    ? /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1]
    // A compressed body's Content-Length is not the object's.
    : response.headers.has("content-encoding") ? undefined : response.headers.get("content-length") ?? undefined;
  const modified = response.headers.get("last-modified") ?? undefined;
  return { ...(/^"[^"]+"$/.test(tag) ? { etag: tag } : {}), ...(total === undefined ? {} : { total: Number(total) }), ...(modified === undefined ? {} : { modified }) };
};
/** Whether `now` is another version than `was`: another ETag, or another size or Last-Modified where both answers say it
 *  (a write in place can leave the ETag as it was). */
const otherVersion = (was: Version, now: Version): boolean =>
  now.etag !== was.etag
  || (was.total !== undefined && now.total !== undefined && was.total !== now.total)
  || (was.modified !== undefined && now.modified !== undefined && was.modified !== now.modified);
const READ_TIMEOUT_MS = 60_000;
/** The most bytes a create sends as one PUT (the SDK's putObject switches to multipart above it too); above it, the
 *  size of each part. */
const ONE_PUT_MAX = 16 * 1024 * 1024;
const PUT_TRIES = 3;
/** How long one try of a create's PUT or complete may take. */
const WRITE_TIMEOUT_MS = 300_000;
/** How long a create's PUT may take in all its tries: the longest a write to the store is still waited for. */
export const WRITE_TRIES_MS = PUT_TRIES * WRITE_TIMEOUT_MS;
/** The owner every write that can make an object gives it, and any folder the gateway makes above it: the tool user a
 *  mount's commands run as (mount-archil.ts). Without it the gateway makes them root's (0:0), and an overwrite without it
 *  turns the tool user's file into root's. No mode: a new file is 0644, a folder 0755, as without it (an overwrite sets
 *  0644 either way). */
const OWNER = { uid: ARCHIL_TOOL_UID, gid: ARCHIL_TOOL_UID } as const;
const OWNER_HEADERS = { "x-archil-uid": String(ARCHIL_TOOL_UID), "x-archil-gid": String(ARCHIL_TOOL_UID) } as const;
/** Whether an answer may be another at the next try. A read of a link is a 501, however often it is asked. */
const transient = (status: number): boolean => status === 429 || (status >= 500 && status !== 501);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A fetch failure's words when it was a redirect, which is never followed (the key would go with it). */
const redirectOf = (error: unknown): string | undefined => {
  const why = String((error as { cause?: { message?: unknown } })?.cause?.message ?? (error as Error)?.message ?? error);
  return /redirect/i.test(why) ? why : undefined;
};
/** A redirect a create was answered with, not followed. */
class RedirectRefused extends Error {}

/** How many parts of one multipart putObject are sent at once. */
export const PART_CONCURRENCY = 1;
/** How long an idle session to the S3 gateway stays open: the SDK's own. */
const S3_IDLE_MS = 30_000;
/** One HTTP/2 session per S3 host (an undici Agent, one connection per origin), as the SDK keeps its own. */
type S3Session = { readonly agent: Agent };
let s3Current: S3Session | undefined;
/** The session object calls go on now, made the first time it is asked for. */
const s3Session = (): S3Session => (s3Current ??= { agent: new Agent({ allowH2: true, connections: 1, keepAliveTimeout: S3_IDLE_MS }) });
/** `failed`, a session a call failed on as sessionRefused says, let go when it is still the one calls go on: the next
 *  call opens a new one, and `failed` closes once its calls in flight end. One that was let go already is left. */
function renewS3Session(failed: S3Session): void {
  if (s3Current !== failed) return;
  s3Current = undefined;
  failed.agent.close().catch(() => undefined);
}
/** The codes for an HTTP/2 stream or session that failed. Node's: a stream the peer reset (with ENHANCE_YOUR_CALM among
 *  others), a session it closed or sent GOAWAY on. undici's UND_ERR_INFO: a stream closed before its answer with no
 *  error said, or a session that ended or went quiet. */
const SESSION_CODE = /^(?:ERR_HTTP2_(?:STREAM_ERROR|SESSION_ERROR|GOAWAY_SESSION|INVALID_SESSION|STREAM_CANCEL)|UND_ERR_INFO)$/;
/** Whether a call failed on its HTTP/2 session, so that session is not one to try again on: a stream or session error
 *  (SESSION_CODE) or a GOAWAY or ENHANCE_YOUR_CALM in the words of the error or a cause under it, at most five deep. */
export function sessionRefused(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 5 && at !== null && typeof at === "object"; depth++, at = (at as { cause?: unknown }).cause) {
    const { code, message } = at as { code?: unknown; message?: unknown };
    if (typeof code === "string" && SESSION_CODE.test(code)) return true;
    if (typeof message === "string" && /ENHANCE_YOUR_CALM|GOAWAY/.test(message)) return true;
  }
  return false;
}
/** The client the SDK's Disk sends its object calls through (Disk's `raw`, all it uses for them): on s3Session, with the
 *  key and the user agent the SDK sends. A call that failed on its session lets it go (renewS3Session) before it
 *  throws, so the SDK's own next try already goes on a new one. Nothing else of the client is called. */
type S3Client = ConstructorParameters<typeof SdkDisk>[1];
function s3Client(apiKey: string, userAgent: string): S3Client {
  const notS3 = async (): Promise<never> => { throw new Error("serve's client of an Archil disk calls its S3 gateway alone"); };
  return {
    GET: notS3, PUT: notS3, POST: notS3, DELETE: notS3, PATCH: notS3,
    raw: async (method, url, init = {}) => {
      const session = s3Session();
      // The SDK tries a broken call again, so one that then landed is told nowhere but in its sync's tally.
      const tally = syncTally.getStore();
      const call = `${method} ${url}`;
      tally?.asked(call);
      try {
        const response = await undiciFetch(url, { method, headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": userAgent, ...init.headers }, body: init.body ?? null, dispatcher: session.agent, ...(tally?.cut ? { signal: tally.cut } : {}) });
        if (transient(response.status)) tally?.broke(call, { status: response.status });
        else tally?.answered(call);
        return response as unknown as Response;
      } catch (error) {
        tally?.broke(call, { error });
        if (sessionRefused(error)) renewS3Session(session);
        throw error;
      }
    },
  };
}
const escapeXml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** How long a body whose every byte is here is still read for its end. */
const BODY_END_MS = 1_000;
/** Reads on to the end of a body whose bytes all came, so its stream closes by the end the endpoint sends and other
 *  reads on the connection are left alone. One that sends no end in time is let go; a stopped read is the caller's
 *  to refuse. */
async function toItsEnd(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, BODY_END_MS)));
  await Promise.race([reader.read().then(() => undefined, () => undefined), late]);
  clearTimeout(timer);
}
/** At most `limit` bytes of `response`'s body after its first `skip` bytes, which are dropped as they stream; once
 *  `limit` is reached the rest is not read (the stream is cancelled). Only the bytes kept are held, in a buffer of
 *  exactly their size. */
async function slice(response: Response, skip: number, limit: number): Promise<Uint8Array> {
  const kept: Uint8Array[] = [];
  let skipped = 0;
  let filled = 0;
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  try {
    while (filled < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      if (skipped < skip) {
        const drop = Math.min(chunk.length, skip - skipped);
        skipped += drop;
        chunk = chunk.subarray(drop);
      }
      if (chunk.length === 0) continue;
      const take = chunk.subarray(0, Math.min(chunk.length, limit - filled));
      kept.push(take);
      filled += take.length;
    }
    if (response.status === 206) await toItsEnd(reader);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(filled);
  let at = 0;
  for (const part of kept) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

class SdkArchilDisk implements ArchilDisk {
  readonly id: string;
  readonly #options: ArchilDiskOptions;
  readonly #s3: string;
  #ready: Promise<{ readonly client: ArchilClient; readonly disk: SdkDisk }> | undefined;
  /** The key #ready was made with: a different one from `key()` makes a new client. */
  #readyKey: string | undefined;
  /** Built images already checked to be at their pinned digest ("<imageId> <digest>"). */
  readonly #checkedImages = new Set<string>();

  constructor(options: ArchilDiskOptions) {
    const url = checkS3Url(options.s3BaseUrl, options.region, options.baseUrl);
    if (typeof options.key !== "function") throw new Error("the Archil API key is given as a function that returns it");
    this.#options = options;
    this.#s3 = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
    this.id = options.disk;
  }

  /** The key, asked for now. */
  async #key(): Promise<string> {
    const apiKey = await this.#options.key();
    if (typeof apiKey !== "string" || apiKey === "") throw new Error("no Archil API key was given");
    return apiKey;
  }

  /** The client and the disk for the key asked for now: made again only when the key changed (one disks.get). Every
   *  setting is passed to the SDK, so it reads none of its own from the environment. */
  async #sdk(): Promise<{ readonly client: ArchilClient; readonly disk: SdkDisk }> {
    const apiKey = await this.#key();
    if (this.#ready !== undefined && this.#readyKey === apiKey) return this.#ready;
    const ready = (async () => {
      const { region, baseUrl } = this.#options;
      const { Archil, Disk, USER_AGENT } = await import("disk");
      const client = new Archil({ apiKey, region, s3BaseUrl: this.#s3, ...(baseUrl === undefined ? {} : { baseUrl }) });
      const found = await client.disks.get(this.id).catch((error: unknown) => {
        if ((error as { status?: unknown } | null)?.status !== 404) throw error;
        throw new ArchilDiskMissing(this.id, region, String((error as Error)?.message ?? error), { cause: error });
      });
      // The same disk, its object calls on serve's session (s3Client).
      const disk = new Disk(found.toJSON(), s3Client(apiKey, USER_AGENT), region, this.#s3);
      return { client, disk };
    })();
    // A failed start (the key refused, the disk not found) is tried again by the next call.
    ready.catch(() => { if (this.#ready === ready) { this.#ready = undefined; this.#readyKey = undefined; } });
    this.#ready = ready;
    this.#readyKey = apiKey;
    return ready;
  }

  /** `call` made with the client and the disk. */
  async #call<T>(call: (sdk: { readonly client: ArchilClient; readonly disk: SdkDisk }) => Promise<T>): Promise<T> {
    const at = Date.now();
    return call(await this.#sdk()).catch(async (error: unknown) => {
      try {
        return await this.#after(error);
      } catch (thrown) {
        throw timed(thrown, at);
      }
    });
  }

  /** Throws `error`. A 404 is a missing key, or the disk itself removed at Archil since #sdk looked it up: the disk is
   *  looked up again (one disks.get), so a disk not there fails the call that met it as ArchilDiskMissing. The 404 is
   *  kept only once the lookup found the disk; a lookup that failed otherwise is the call's failure. */
  async #after(error: unknown): Promise<never> {
    if ((error as { status?: unknown } | null)?.status === 404) {
      this.#ready = undefined;
      await this.#sdk();
    }
    throw error;
  }

  /** The client made and the disk looked up: one disks.get. A key of the wrong kind fails here (401 or 403). */
  async ready(): Promise<void> {
    await this.#sdk();
  }

  /** <S3 endpoint>/<disk>/<key>, each segment encoded: where this module's own calls go. */
  #url(key: string): string {
    return `${this.#s3}/${encodeURIComponent(this.id)}/${key.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`;
  }

  async getRange(key: string, range: string, signal?: AbortSignal): Promise<{ readonly status: number; readonly body: Uint8Array }> {
    const at = Date.now();
    const tries = new Tries(READ_TRIES, READ_WAIT_MS, signal);
    const tried = () => {
      const timeout = AbortSignal.timeout(this.#options.readTimeoutMs ?? READ_TIMEOUT_MS);
      return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    };
    for (;;) {
      let broke: unknown;
      try {
        const { response, skip, limit } = await this.#ranged(key, range, tried, tries);
        if (response === undefined) return { status: 416, body: new Uint8Array(0) };
        try {
          // A 200 ignored the range: the same slice, the bytes before it dropped as they stream, and nothing read past it.
          const body = await slice(response, skip, limit);
          signal?.throwIfAborted();
          if (response.status !== 206 || body.length === limit) return { status: response.status, body };
          broke = endedShort(body.length, limit);
        } catch (error) {
          if (isTimeout(error)) throw error;
          broke = error;
        }
      } catch (error) {
        signal?.throwIfAborted();
        throw timed(error, at);
      }
      if (!(await tries.again())) throw timed(new ReadBroke("spent", tries.used, key, { cause: broke }), at);
    }
  }

  async *getRangeStream(key: string, range: string, signal?: AbortSignal, log = stderrLog): AsyncGenerator<Uint8Array> {
    // The timeout is a pause's, not the read's: it runs while this waits on the endpoint, never while the caller holds a
    // chunk, so a large read the caller takes slowly is not cut off. Each try has its own signal, so a try that timed out
    // leaves the next one whole; the one that answered goes on to govern its body.
    const ms = this.#options.readTimeoutMs ?? READ_TIMEOUT_MS;
    let idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      const current = idle;
      timer = setTimeout(() => current.abort(new DOMException(`the Archil S3 endpoint sent nothing of ${key} for ${ms} ms`, "TimeoutError")), ms);
    };
    const waiting = <T>(promise: Promise<T>): Promise<T> => {
      arm();
      return promise.finally(() => clearTimeout(timer));
    };
    const tried = () => {
      idle = new AbortController();
      arm();
      return signal === undefined ? idle.signal : AbortSignal.any([idle.signal, signal]);
    };
    const at = Date.now();
    const tries = new Tries(this.#options.singleStreamAttempt ? 1 : READ_TRIES, READ_WAIT_MS, signal);
    const [first, last] = rangeOf(range);
    /** The bytes handed on, and the version of the object they are of. */
    let sent = 0;
    // The request itself can be retried before any body arrives. Count only reads whose body broke.
    let resumed = false;
    let version: Version = {};
    /** What broke the last try. */
    let broke: unknown;
    for (;;) {
      const got = await this.#ranged(key, `bytes=${first + sent}-${last}`, tried, tries, sent > 0 ? version.etag : undefined)
        .catch((error: unknown) => {
          signal?.throwIfAborted();
          throw timed(error, at);
        })
        .finally(() => clearTimeout(timer));
      if (got.response === undefined) {
        // Not the object read so far (412), or past its end now (416): another one.
        if (sent > 0) throw timed(new ReadBroke("changed", tries.used, key, { cause: broke }), at);
        return;
      }
      const reader = got.response.body?.getReader();
      if (reader === undefined) return;
      const now = versionOf(got.response);
      let skipped = 0;
      let taken = 0;
      try {
        // Compared here too, whatever the endpoint made of If-Match.
        if (sent > 0 && otherVersion(version, now)) throw timed(new ReadBroke(now.etag === undefined ? "unversioned" : "changed", tries.used, key, { cause: broke }), at);
        // What the first answer said stands; a later one adds only what it did not say.
        version = sent > 0 ? { ...now, ...version } : now;
        broke = undefined;
        while (taken < got.limit) {
          let step: Awaited<ReturnType<typeof reader.read>>;
          try {
            step = await waiting(reader.read());
          } catch (error) {
            signal?.throwIfAborted();
            // An endpoint that went silent had its whole time already.
            if (isTimeout(error)) throw error;
            broke = error;
            break;
          }
          if (step.done) {
            // A 200 may be of a file shorter than the range; a 206 said how many bytes it has.
            if (got.response.status !== 206) return;
            broke = endedShort(taken, got.limit);
            break;
          }
          let chunk = step.value;
          if (skipped < got.skip) {
            const drop = Math.min(chunk.length, got.skip - skipped);
            skipped += drop;
            chunk = chunk.subarray(drop);
          }
          if (chunk.length === 0) continue;
          const piece = chunk.subarray(0, Math.min(chunk.length, got.limit - taken));
          taken += piece.length;
          sent += piece.length;
          yield piece;
        }
        if (broke === undefined && got.response.status === 206) {
          await toItsEnd(reader);
          signal?.throwIfAborted();
        }
      } finally {
        clearTimeout(timer);
        await reader.cancel().catch(() => undefined);
      }
      if (broke === undefined) {
        if (resumed && sent === last - first + 1 && !signal?.aborted) {
          log(logLine("archil_read_resumed", { tries: tries.used, bytes: sent, elapsed_ms: Date.now() - at }));
        }
        return;
      }
      if (sent > 0 && version.etag === undefined) throw timed(new ReadBroke("unversioned", tries.used, key, { cause: broke }), at);
      if (!(await tries.again())) throw timed(new ReadBroke("spent", tries.used, key, { cause: broke }), at);
      resumed = true;
    }
  }

  /** The answer to a GET of `range` of `key`: a 206 of that slice (its Content-Range checked), or a 200 that ignored the
   *  range, whose first `skip` bytes are to be dropped; none where it starts past the end (416), or is not the object
   *  `version` names (412). Tried again on a failed
   *  connection, a 429 or a 5xx, as `tries` allows; a redirect is never followed. `signal` is made for each try.
   *  `version`: the ETag the object must still have (If-Match). */
  async #ranged(key: string, range: string, signal: () => AbortSignal, tries: Tries, version?: string): Promise<{ readonly response?: Response; readonly skip: number; readonly limit: number }> {
    const url = this.#url(key);
    const [start, end] = rangeOf(range);
    const limit = end - start + 1;
    const headers = { Authorization: `Bearer ${await this.#key()}`, Range: range, ...(version === undefined ? {} : { "If-Match": version }) };
    for (;;) {
      let response: Response;
      try {
        // No redirect is followed: the key would go with it.
        response = await fetch(url, { method: "GET", headers, redirect: "error", signal: signal() });
      } catch (error) {
        const redirected = redirectOf(error);
        if (redirected !== undefined) throw new Error(`the Archil S3 endpoint answered a ranged read with a redirect, which is not followed: ${redirected}`);
        if (!(await tries.again())) throw error;
        continue;
      }
      tries.replied();
      if (response.status === 206) {
        // The slice asked for, or a refusal: other bytes are never taken for it.
        const sent = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
        if (sent === null || Number(sent[1]) !== start || Number(sent[2]) > end) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`the Archil S3 endpoint answered ${range} of ${key} with Content-Range ${JSON.stringify(response.headers.get("content-range"))}, not that slice`);
        }
        return { response, skip: 0, limit: Number(sent[2]) - start + 1 };
      }
      if (response.ok) return { response, skip: start, limit };
      const body = await response.text().catch(() => "");
      if (response.status === 416 || (response.status === 412 && version !== undefined)) return { skip: 0, limit: 0 };
      if (transient(response.status) && (await tries.again())) continue;
      return this.#after(new S3CallError("GetObject (ranged)", response.status, response.statusText, body, response.headers));
    }
  }

  async putObject(key: string, body: Uint8Array): Promise<void> {
    await this.#call(({ disk }) => disk.putObject(key, body, { ...OWNER, concurrency: PART_CONCURRENCY }));
  }

  async createObject(key: string, body: Uint8Array): Promise<boolean> {
    return body.length <= ONE_PUT_MAX ? this.#putNew(key, body) : this.#putNewInParts(key, body);
  }

  /** A conditional call of this module's own to `url` (`method`, `body`, `contentType`, and `extra` headers). A redirect
   *  is never followed: it fails RedirectRefused, which no caller tries again. */
  async #conditional(url: string, method: "PUT" | "POST", body: Uint8Array<ArrayBuffer> | string, contentType: string, extra: Readonly<Record<string, string>> = {}): Promise<Response> {
    const headers = { ...extra, Authorization: `Bearer ${await this.#key()}`, "Content-Type": contentType, "If-None-Match": "*" };
    try {
      return await fetch(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
    } catch (error) {
      const redirected = redirectOf(error);
      if (redirected !== undefined) throw new RedirectRefused(`the Archil S3 endpoint answered a create with a redirect, which is not followed: ${redirected}`);
      throw error;
    }
  }

  /** One conditional PUT, tried again on a failed connection, a 429 or a 5xx. A 412 on the first try is held; on a later
   *  one the object is read back (#holds), since a try that committed and lost its answer answers 412 too. So is the
   *  object when the last try fails that way: made when it is these bytes, else that try's failure. A redirect is never
   *  tried again or read back. */
  async #putNew(key: string, body: Uint8Array): Promise<boolean> {
    const url = this.#url(key);
    // A copy fetch takes as a body (at most ONE_PUT_MAX): the bytes handed in may be a view of any buffer.
    const sent = Uint8Array.from(body);
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.#conditional(url, "PUT", sent, "application/octet-stream", OWNER_HEADERS);
      } catch (error) {
        if (error instanceof RedirectRefused) throw error;
        if (attempt >= PUT_TRIES) {
          if (await this.#holds(key, body).catch(() => false)) return true;
          throw error;
        }
        await pause(100 * 2 ** attempt);
        continue;
      }
      const words = await response.text().catch(() => "");
      if (response.ok) return true;
      if (response.status === 412) return attempt === 1 ? false : this.#holds(key, body);
      if (transient(response.status) && attempt < PUT_TRIES) {
        await pause(100 * 2 ** attempt);
        continue;
      }
      if (transient(response.status) && (await this.#holds(key, body).catch(() => false))) return true;
      return this.#after(new S3CallError("PutObject (If-None-Match: *)", response.status, response.statusText, words, response.headers));
    }
  }

  /** The SDK's multipart upload of `body` in parts of ONE_PUT_MAX, finished by a conditional complete (#completeNew); an
   *  upload that made nothing is aborted. */
  async #putNewInParts(key: string, body: Uint8Array): Promise<boolean> {
    const { uploadId } = await this.#call(({ disk }) => disk.multipart.create(key, "application/octet-stream", OWNER));
    let made = false;
    try {
      const parts: { readonly partNumber: number; readonly etag: string }[] = [];
      for (let at = 0; at < body.length; at += ONE_PUT_MAX) {
        const part = body.subarray(at, at + ONE_PUT_MAX);
        const partNumber = parts.length + 1;
        parts.push(await this.#call(({ disk }) => disk.multipart.uploadPart(key, uploadId, partNumber, part)));
      }
      made = await this.#completeNew(key, uploadId, parts, body);
      return made;
    } finally {
      if (!made) await this.#call(({ disk }) => disk.multipart.abort(key, uploadId)).catch(() => undefined);
    }
  }

  /** CompleteMultipartUpload with If-None-Match: *, tried once: a complete that landed is not there to complete again. One
   *  whose answer was lost (a failed connection, a 5xx) is read back: made when the object is these bytes. S3 can answer
   *  a complete 200 with its error in the body: a PreconditionFailed body is held, any other is read back like a 5xx. */
  async #completeNew(key: string, uploadId: string, parts: readonly { readonly partNumber: number; readonly etag: string }[], body: Uint8Array): Promise<boolean> {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${parts.map(({ partNumber, etag }) => `<Part><PartNumber>${partNumber}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    let response: Response;
    try {
      response = await this.#conditional(`${this.#url(key)}?uploadId=${encodeURIComponent(uploadId)}`, "POST", xml, "application/xml");
    } catch (error) {
      if (!(error instanceof RedirectRefused) && (await this.#holds(key, body).catch(() => false))) return true;
      throw error;
    }
    // A 200 whose body was cut off is a lost answer too: S3 sends the status before it knows how the complete went.
    const words = await response.text().catch(() => undefined);
    const failedIn200 = response.ok && (words === undefined || /<Error[\s>]/.test(words));
    if (response.ok && !failedIn200) return true;
    if (response.status === 412 || (failedIn200 && /<Code>PreconditionFailed<\/Code>/.test(words ?? ""))) return false;
    if ((failedIn200 || transient(response.status)) && (await this.#holds(key, body).catch(() => false))) return true;
    return this.#after(new S3CallError("CompleteMultipartUpload (If-None-Match: *)", response.status, response.statusText, words ?? "", response.headers));
  }

  /** Whether the object at `key` is `body`, byte for byte: one byte past its length is asked for, so a longer object is
   *  not. Nothing there is false. */
  async #holds(key: string, body: Uint8Array): Promise<boolean> {
    const got = await this.getRange(key, `bytes=0-${body.length}`).catch((error: unknown) => {
      if ((error as { status?: unknown } | null)?.status === 404) return undefined;
      throw error;
    });
    if (got === undefined) return false;
    const there = got.status === 416 ? new Uint8Array(0) : got.body;
    return Buffer.compare(there, body) === 0;
  }

  async appendObject(key: string, body: Uint8Array): Promise<void> {
    await this.#call(({ disk }) => disk.appendObject(key, body, OWNER));
  }

  async createUpload(key: string): Promise<string> {
    return (await this.#call(({ disk }) => disk.multipart.create(key, "application/octet-stream", OWNER))).uploadId;
  }

  async uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<UploadedPart> {
    const { etag } = await this.#call(({ disk }) => disk.multipart.uploadPart(key, uploadId, partNumber, body));
    return { partNumber, etag };
  }

  async completeUpload(key: string, uploadId: string, parts: readonly UploadedPart[]): Promise<void> {
    await this.#call(({ disk }) => disk.multipart.complete(key, uploadId, parts.map(({ partNumber, etag }) => ({ partNumber, etag }))));
  }

  async abortUpload(key: string, uploadId: string): Promise<void> {
    await this.#call(({ disk }) => disk.multipart.abort(key, uploadId));
  }

  async deleteObject(key: string): Promise<void> {
    await this.#call(({ disk }) => disk.deleteObject(key));
  }

  async deleteObjects(keys: readonly string[]): Promise<readonly { readonly key: string; readonly code?: string; readonly message?: string }[]> {
    return (await this.#call(({ disk }) => disk.deleteObjects([...keys], { quiet: true }))).errors;
  }

  async listPage(prefix: string, options: { readonly recursive: boolean; readonly token?: string; readonly startAfter?: string }): Promise<ArchilListPage> {
    const page = await this.#call(({ disk }) => disk.listObjects(prefix, {
      recursive: options.recursive, singlePage: true, ...(options.token === undefined ? {} : { continuationToken: options.token }),
      ...(options.startAfter === undefined ? {} : { startAfter: options.startAfter }),
    }));
    const next = page.isTruncated ? page.nextContinuationToken : undefined;
    return {
      objects: page.objects.map(({ key, size, lastModified, etag }) => ({
        key, size, ...(lastModified === undefined ? {} : { mtimeMs: lastModified.getTime() }), ...(etag ? { etag: etag.replaceAll('"', "").toLowerCase() } : {}),
      })),
      commonPrefixes: page.commonPrefixes, ...(next === undefined ? {} : { next }),
    };
  }

  /**
   * The folder's grep as ripgrep in one exec that mounts that folder alone, read-only (archil-grep.ts): Archil's grep
   * endpoint follows a link to a file from the disk's root, so a run's link to another folder's file was searched, and
   * counted, as if it were the run's. The exec's image is Archil's default, which has ripgrep, whatever image the
   * workspace's commands run in.
   */
  async grep(request: ArchilGrepRequest): Promise<ArchilGrepAnswer> {
    const exec: GrepExec = { ...request, fileMax: GREP_FILE_MAX };
    const answer = await this.#call(({ client }) => client.exec({
      command: grepCommand(exec),
      disks: { [GREP_MOUNT]: { disk: this.id, subdirectory: request.directory, readOnly: true } },
    }));
    return grepAnswer(exec, answer.stdout, answer.stderr);
  }

  async importExec({ command, disks }: ImportExec): Promise<ArchilExecAnswer> {
    const { client } = await this.#sdk();
    return client.exec({ command, disks, network: DENY_EGRESS });
  }

  async exec(request: ArchilExecRequest): Promise<ArchilExecAnswer> {
    const { client } = await this.#sdk();
    // The image's own fields, picked by name; the command and the folder mount are set last, so nothing an image
    // object carries can replace them.
    const image = request.image === undefined ? undefined : pinnedImage(request.image);
    if (image !== undefined && "imageId" in image) {
      const pin = `${image.imageId} ${image.digest}`;
      if (!this.#checkedImages.has(pin)) {
        const built = await client.images.get(image.imageId);
        if (built.status !== "ready" || built.digest !== image.digest) {
          throw new Error(`the Archil exec image ${image.imageId} is ${built.status} at digest ${built.digest ?? "(none)"}, not at its pinned digest ${image.digest}: nothing was run`);
        }
        this.#checkedImages.add(pin);
      }
    }
    const answer = await client.exec({
      ...(image === undefined ? {} : "baseImage" in image ? { baseImage: image.baseImage } : { imageId: image.imageId }),
      // The network's one field, picked by name, as the image's are.
      ...(request.network === undefined ? {} : { network: { egress: { default: request.network.egress.default } } }),
      command: request.command,
      disks: Object.fromEntries(Object.entries(request.mounts).map(([name, subdirectory]) => [name, { disk: this.id, ...(subdirectory === "" ? {} : { subdirectory }), queueMs: request.queues?.[name] ?? request.queueMs }])),
    }).catch((error: unknown) => this.#after(error));
    return { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr };
  }
}

/** Disk `options.disk` through Archil's SDK, its key asked of `options.key` on every call. */
export const archilDisk = (options: ArchilDiskOptions): ArchilDisk & { ready(): Promise<void> } => new SdkArchilDisk(options);
