// POST /v2/computers/held/{id}/push: a folder of code onto a held computer in one request. The body is a tar archive
// (gzip or not: its first bytes say), unpacked into `to` by the computer's own tar.push (the computer package's
// pushTar, each write a protocol call on the computer's call route, as computers_call's are). What it holds is read
// first: files, folders and symbolic links alone, by relative names with no `..` part; the names `ignore` matches left
// out. Its files_hash is a sha256 over what is pushed (filesHash), so the same tree has the same hash however it was
// archived (the order of its entries, their times, their owners, gzip or not), and a push whose files_hash is the
// last one's into the same folder of the same computer answers `unchanged: true` and sends nothing, unless `force`.
// The files the archive does not name are left as they are in `to`: a push adds and replaces, never deletes.
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { type ComputerClient, pushTar, type TarEntry, tarOf, untar } from "@parcha/agentrun-computer";
import { ApiError, invalid } from "./errors.js";
import type { Settings } from "./store/index.js";
import { isObject, type Json } from "./validate.js";

/** The most bytes a push's body has, and its archive once unzipped: what is read is held in memory whole. */
export const MAX_PUSH_BYTES = 256 * 1024 * 1024;
/** The most `ignore` patterns a push takes, and the most characters of one. */
export const MAX_IGNORE = 100;
const MAX_PATTERN = 256;

/** One entry of a push, as filesHash reads it: its name relative to `to`, its kind, its permission bits, and a file's
 *  bytes or a link's target. */
type Pushed = { name: string; type: "file" | "dir" | "symlink"; mode: number; mtime?: number; body?: Uint8Array; link?: string };

/**
 * A push's files_hash: sha256, hex, over its entries sorted by name (byte order), each written as its kind's letter (f a
 * file, d a folder, l a symbolic link), a NUL, its name, a NUL, its permission bits in octal, a NUL, and a file's length
 * in decimal, a NUL and its bytes, or a link's target; then a NUL. Times, owners and the archive's order are no part of it.
 */
const LETTER = { file: "f", dir: "d", symlink: "l" } as const;
export function filesHash(entries: readonly Pushed[]): string {
  const hash = createHash("sha256");
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  for (const entry of sorted) {
    hash.update(`${LETTER[entry.type]}\0${entry.name}\0${entry.mode.toString(8)}\0`);
    if (entry.type === "file") hash.update(`${entry.body!.length}\0`).update(entry.body!);
    if (entry.type === "symlink") hash.update(entry.link!);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** One `ignore` pattern as globMatch reads it: a character, `?` (one but `/`), `*` (any run but `/`), `**` (any run). */
type GlobToken = string | { any: "one" | "part" | "all" };
export type Glob = readonly GlobToken[];

/**
 * Whether `glob` matches the whole of `text`, with work bounded by their lengths' product: one pass over the text per
 * token, each keeping which ends of the text the tokens so far can reach. A pattern of many stars against a long name
 * (a regular expression's backtracking) costs no more than any other.
 */
export function globMatch(glob: Glob, text: string): boolean {
  let reach = new Array<boolean>(text.length + 1).fill(false);
  reach[0] = true;
  for (const token of glob) {
    const next = new Array<boolean>(text.length + 1).fill(false);
    for (let at = 0; at <= text.length; at++) {
      if (typeof token === "string") next[at] = at > 0 && reach[at - 1]! && text[at - 1] === token;
      else if (token.any === "one") next[at] = at > 0 && reach[at - 1]! && text[at - 1] !== "/";
      else next[at] = reach[at]! || (at > 0 && next[at - 1]! && (token.any === "all" || text[at - 1] !== "/"));
    }
    reach = next;
  }
  return reach[text.length]!;
}

/**
 * Whether `name` (a relative path, `/`-separated) is one `pattern` leaves out: the pattern matches the name or a folder
 * above it. `*` matches within one part, `**` across parts, `?` one character; a pattern with no `/` matches any one part
 * (`node_modules`, `*.pyc`), one with a `/` the path from the top (`build/out`, `docs/**`). A trailing `/` is dropped.
 */
export function ignored(name: string, patterns: readonly Glob[]): boolean {
  const parts = name.split("/");
  return patterns.some((pattern) => parts.some((_, i) => globMatch(pattern, parts.slice(0, i + 1).join("/")) || globMatch(pattern, parts[i]!)));
}

/** `ignore`'s patterns as ignored() matches them, each a whole-text match; each one checked (422 on `ignore`). ignored()
 *  tries each on every path from the top and on every one part, so one with a `/` can only match a path from the top. */
export function ignorePatterns(given: unknown): Glob[] {
  if (given === undefined) return [];
  const list = typeof given === "string" ? [given] : given;
  if (!Array.isArray(list) || list.length > MAX_IGNORE || list.some((one) => typeof one !== "string" || one === "" || one.length > MAX_PATTERN || one.includes("\0"))) {
    throw invalid([{ field: "ignore", reason: "wrong_type", message: `ignore is up to ${MAX_IGNORE} patterns, each 1 to ${MAX_PATTERN} characters: node_modules, *.pyc, build/out, docs/**` }]);
  }
  return (list as string[]).map((one) => {
    const pattern = one.replace(/^\.\//, "").replace(/\/+$/, "");
    const glob: GlobToken[] = [];
    for (let at = 0; at < pattern.length; at++) {
      if (pattern.startsWith("**", at)) glob.push({ any: "all" }), at++;
      else if (pattern[at] === "*") glob.push({ any: "part" });
      else if (pattern[at] === "?") glob.push({ any: "one" });
      else glob.push(pattern[at]!);
    }
    return glob;
  });
}

/** A body as the archive it holds: gunzipped where it starts as gzip does (1f 8b), at most MAX_PUSH_BYTES. */
function archiveOf(body: Buffer): Buffer {
  if (body.length < 2 || body[0] !== 0x1f || body[1] !== 0x8b) return body;
  try {
    return gunzipSync(body, { maxOutputLength: MAX_PUSH_BYTES });
  } catch (error) {
    const over = (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
    throw over ? new ApiError("payload_too_large", `the archive unzips past ${MAX_PUSH_BYTES} bytes`, { details: { limit: "max_push_bytes" } }) : new ApiError("bad_request", `the body starts as gzip and does not unzip: ${(error as Error).message}`);
  }
}

/** A name as the push keeps it, cleaned as the computer unpacks it: its `.` parts and empty ones (`./`, `//`, a trailing
 *  `/`) dropped; undefined for the top folder itself. One that is absolute or has a `..` part is refused, as computerd
 *  would refuse it. */
function nameOf(entry: TarEntry): string | undefined {
  const parts = entry.name.split("/");
  if (entry.name.startsWith("/") || parts.includes("..")) throw new ApiError("bad_request", `the archive names ${JSON.stringify(entry.name)}: a push's names are relative, with no .. part`);
  const name = parts.filter((part) => part !== "" && part !== ".").join("/");
  return name === "" ? undefined : name;
}

/** What a push sends: the body's entries (files, folders and links), those `ignore` matches left out, as one archive,
 *  and their files_hash, count and bytes. An archive it cannot read, or one with another kind of entry (a hard link, a
 *  device), is refused (400). */
export function pushOf(body: Buffer, patterns: readonly Glob[]): { tar: Buffer; filesHash: string; files: number; bytes: number } {
  let entries: TarEntry[];
  try {
    entries = untar(archiveOf(body), { mtime: true });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("bad_request", `the body is no tar archive this server reads: ${(error as Error).message}`);
  }
  const pushedAt = Math.floor(Date.now() / 1000);
  const kept: Pushed[] = [];
  const named = new Map<string, string>();
  for (const entry of entries) {
    const name = nameOf(entry);
    if (name === undefined || ignored(name, patterns)) continue;
    // Two names that clean to one path unpack to one file, the later winning: its hash would not say which.
    const before = named.get(name);
    if (before !== undefined) throw new ApiError("bad_request", `the archive names ${name} twice (${JSON.stringify(before)} and ${JSON.stringify(entry.name)}): a push names each path once`);
    named.set(name, entry.name);
    if (entry.type === "other") throw new ApiError("bad_request", `the archive holds ${JSON.stringify(entry.name)}, which is no file, folder or symbolic link: a push takes those alone`);
    kept.push({ name, type: entry.type, mtime: entry.mtime ?? pushedAt, mode: entry.mode & 0o7777, ...(entry.type === "file" ? { body: entry.body ?? new Uint8Array() } : {}), ...(entry.type === "symlink" ? { link: entry.link ?? "" } : {}) });
  }
  const files = kept.filter((one) => one.type === "file");
  const tar = tarOf(kept);
  return { tar, filesHash: filesHash(kept), files: files.length, bytes: files.reduce((sum, one) => sum + one.body!.length, 0) };
}

/** Where the last push into a folder of a computer is kept (deps.walks), under its run and the folder. */
export const PUSH_PREFIX = "computers.push.";
const pushKey = (runId: string, to: string): string => `${PUSH_PREFIX}${runId}.${createHash("sha256").update(to).digest("hex").slice(0, 16)}`;

/**
 * What POST /computers/held/{id}/push asks, from its query: `to` (an absolute folder), `ignore` (each one), `force`.
 * `to` is cleaned here, once (its `.` parts, repeated and trailing slashes dropped), and the cleaned path alone is used
 * after: for the push's row, its hold and every call to the computer, so `/app`, `/app/` and `/app/.` are one folder.
 * One with a `..` part, or that cleans to `/`, is refused.
 */
export function pushAsk(query: URLSearchParams): { to: string; patterns: Glob[]; force: boolean } {
  const given = query.get("to");
  const force = query.get("force");
  const to = given === null ? null : `/${given.split("/").filter((part) => part !== "" && part !== ".").join("/")}`;
  const issues = [
    given === null ? { field: "to", reason: "missing", message: "to is the folder on the computer the archive unpacks into: an absolute path, made where missing" } : !given.startsWith("/") || given.includes("\0") || given.split("/").includes("..") || to === "/" ? { field: "to", reason: "invalid", message: "to is an absolute path with no .. part, under / (not / itself)" } : undefined,
    force === null || force === "true" || force === "false" ? undefined : { field: "force", reason: "wrong_type", message: "force is true (push even when files_hash is the last push's) or false" },
  ].filter((one) => one !== undefined);
  if (issues.length) throw invalid(issues);
  // Patterns comma-separated, the parameter repeated or both (a client that sends one value a parameter sends a list so).
  const ignore = query.getAll("ignore").flatMap((one) => one.split(",")).filter((one) => one !== "");
  return { to: to!, patterns: ignorePatterns(ignore.length === 0 ? undefined : ignore), force: force === "true" };
}

/**
 * How long a push in flight holds its folder (a row `{to, pushing, since}`): past it, one whose server went away before
 * it finished is taken over by the next push. Longer than any push takes: 256 MiB at the call route's pace.
 */
export const PUSH_HOLD_MS = 30 * 60_000;

/** Whether folders `a` and `b` (cleaned, absolute) overlap: the same, or one inside the other. */
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** A folder's row: the last push that finished (`files_hash`), or the push in flight (`pushing`, its token, `since`). */
type PushRow = { to: string; files_hash?: string; pushing?: string; since?: number };

/**
 * The push of `body` onto computer `runId` (`client`: its protocol calls), as POST /computers/held/{id}/push answers
 * it: {id, to, files_hash, files, bytes, unchanged, entries}.
 *
 * Unchanged (the files_hash of the last push into `to` that finished, and no push since): nothing is sent and entries
 * is 0, once a files.stat of `to` on the computer says it is up (a computer let go is refused as the call route refuses
 * it) and the folder is there (one gone is pushed again).
 *
 * Otherwise the push holds the folder first (its row replaced by `{to, pushing, since}`, a compare-and-set), so no hash
 * stays while files change: a push that fails part way leaves none, and the next one is sent. Folders overlap where one
 * is the other or inside it (/app and /app/sub): another push into a folder overlapping this one's on the same computer
 * while one is in flight is 409 push_busy (retryable), nothing sent, since two archives unpacked at once leave a folder
 * neither hash describes; and a push drops the saved hash of every overlapping folder before it sends, since it may
 * change their files. Once the computer unpacked it whole, its files_hash replaces its hold. The computer's refusal is
 * 409 push_refused with its words.
 */
export async function pushAnswer(client: { call: (method: string, params: Json) => Promise<unknown> }, walks: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "removeIf" | "all">, runId: string, body: Buffer, query: URLSearchParams): Promise<Json> {
  const ask = pushAsk(query);
  const push = pushOf(body, ask.patterns);
  const key = pushKey(runId, ask.to);
  const answer = { id: runId, to: ask.to, files_hash: push.filesHash, files: push.files, bytes: push.bytes };
  const had = (await walks.get(key)) as PushRow | undefined;
  const busy = (row: PushRow | undefined): boolean => row?.pushing !== undefined && Date.now() - (row.since ?? 0) < PUSH_HOLD_MS;
  const refusedBusy = (to = ask.to) => new ApiError("push_busy", `another push into ${to} on computer ${runId} is in flight${to === ask.to ? "" : `, which holds ${ask.to} too`}: try again once it finished`, { details: { id: runId, to: ask.to, held_by: to } });
  // The other roots of this computer's pushes that hold or hold files of this one's: the same folder, one above it or one
  // below it (the push's row of each, as stored).
  const overlapping = async () => (await walks.all({ prefix: `${PUSH_PREFIX}${runId}.` })).filter((row) => row.key !== key && isObject(row.value as Json) && typeof (row.value as PushRow).to === "string" && overlaps((row.value as PushRow).to, ask.to));
  const inFlight = (rows: Awaited<ReturnType<typeof overlapping>>) => rows.find((row) => busy(row.value as PushRow));
  if (busy(had)) throw refusedBusy();
  const before = inFlight(await overlapping());
  if (before) throw refusedBusy((before.value as PushRow).to);
  if (!ask.force && isObject(had as Json) && had!.pushing === undefined && had!.files_hash === push.filesHash && had!.to === ask.to) {
    // The call route refuses a call to a computer let go (409 computer_not_live), as the push it would send.
    const stat = (await client.call("files.stat", { path: ask.to, follow: true })) as { ok: boolean; error?: { code?: string; message?: string } };
    if (stat.ok) return { ...answer, unchanged: true, entries: 0 };
    if (stat.error?.code !== "not_found") throw new ApiError("push_refused", `the computer did not read ${ask.to}: ${stat.error?.message ?? "no answer"}`, { details: { id: runId, code: stat.error?.code ?? null } });
  }
  const mine: PushRow = { to: ask.to, pushing: randomUUID(), since: Date.now() };
  const held = had === undefined ? ((await walks.putIfAbsent(key, mine)) as PushRow | undefined)?.pushing === mine.pushing : await walks.replaceIf(key, had, mine);
  if (!held) throw refusedBusy();
  // Read again once held: of two overlapping pushes that held at once, each finds the other and neither sends. Then the
  // saved hash of each overlapping root goes, since this push may change its files.
  const around = await overlapping();
  const other = inFlight(around);
  if (other) {
    await walks.removeIf(key, mine);
    throw refusedBusy((other.value as PushRow).to);
  }
  await Promise.all(around.map((row) => walks.removeIf(row.key, row.value)));
  let pushed: Awaited<ReturnType<typeof pushTar>>;
  try {
    // The call route answers a protocol answer ({ok, value} or {ok: false, error}), the shape a ComputerClient's call has.
    pushed = await pushTar(client as unknown as ComputerClient, ask.to, push.tar);
  } catch (error) {
    await walks.removeIf(key, mine);
    throw error;
  }
  if (!pushed.ok) {
    await walks.removeIf(key, mine);
    throw new ApiError("push_refused", `the computer did not take the push into ${ask.to}: ${pushed.error.message}`, { details: { id: runId, code: pushed.error.code } });
  }
  // False when its hold ran past PUSH_HOLD_MS and another push took the folder: that one's row stays.
  await walks.replaceIf(key, mine, { to: ask.to, files_hash: push.filesHash });
  return { ...answer, unchanged: false, entries: pushed.value.entries };
}
