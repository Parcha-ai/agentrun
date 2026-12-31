// web_save: one public file saved into the run's Workspace (a bare name under media/), so a link that expires becomes a
// file the run keeps. It downloads through the public-host guard's bytes variant (pi-browser publicDownload, web_fetch's
// hop loop) and writes once through the Workspace, never over a path in use, a media type only when its bytes agree.
import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { TSchema } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import { DOWNLOAD_TYPE, extensionOf, MODEL_DOWNLOADS, typeOf } from "./file-types.js";
import { mediaSeconds } from "./media-duration.js";
import { clip, hostOf, URL_MAX } from "@parcha/agentrun-web/server";
import { forModel } from "./result.js";
import { isWorkspaceError, type Stat, toldPath, type Workspace, workspaceErrorWords } from "./workspace/index.js";
import { FETCH_USER_AGENT } from "./fetch-user-agent.js";
import type { Robots } from "./fetch-robots.js";
import { heldAt, saveOnce } from "./save-once.js";
import { type Slots as SaveSlots, slots as saveSlots } from "./slots.js";
import { MEDIA_DIR, savePath, WEB_SAVE_TOOL } from "./web-save-path.js";

export { MEDIA_DIR, savePath, WEB_SAVE_TOOL } from "./web-save-path.js";
/** The most bytes a saved file may have. */
export const SAVE_MAX_BYTES = 200 * 1024 * 1024;
/** One deadline for a whole download: a 200 MiB file at about 350 KB/s. A page's 30 s (@parcha/agentrun-web page.ts
 *  TIMEOUT_MS) would cut a large file on any link under about 7 MB/s. */
export const SAVE_TIMEOUT_MS = 600_000;
/** The longest path web_save takes, and the most characters of a declared type and of a failure's words an answer
 *  carries: with the URL's URL_MAX, they bound every answer (host-bounds.test.mjs). */
export const PATH_MAX_CHARS = 1_024;
export const TYPE_MAX_CHARS = 255;
export const WORDS_MAX_CHARS = 2_000;

/** The saved types whose length their bytes give (media-duration.ts), in the words every description of web_save uses. */
export const LENGTH_TYPES = "mp3, wav, mp4 or m4a";
/** `duration_s`: an audio or video file's length in seconds (to the millisecond), when its bytes give it (LENGTH_TYPES);
 *  absent for any other file, so an agent can time a cut or price a job billed by length. */
/** `overruled`: with `bySignature`, the types the path's extension and the host's Content-Type said that the bytes are not,
 *  for the caller's log; never on a save without it. */
export type Saved = { ok: true; path: string; bytes: number; content_type: string; duration_s?: number; url: string; overruled?: { path: string; host: string } };
export type Unsaved = { ok: false; url: string; path?: string; refused: string } | { ok: false; url: string; path?: string; error: string };
/** The guard's resolver and fetch (a test's, or the fakes'), the caller's signal, a lower cap, other slots than the
 *  server's (a test's), and `admit`, asked with the URL before it is downloaded and with each redirect's target on a host
 *  not asked about yet in this download before it is dialled: words refuse the download, nothing more sent (the run's
 *  robots.txt check, web-run.ts robotsOf). */
/** `bySignature`: the extensions of the media types whose byte signature decides the save (signatureOf), for a caller that
 *  named the path itself from a type someone else declared (fal's outputs), never for a path a person chose: bytes of one
 *  of those types save under its extension whatever the path's extension or the host's Content-Type said. Unset (web_save,
 *  and every other caller): the path's and the host's types are checked against the bytes, and a disagreement refused. */
export type SaveOptions = Omit<PublicFetchOptions, "maxBytes"> & {
  maxBytes?: number; timeoutMs?: number; slots?: SaveSlots; admit?: (url: string) => Promise<string | undefined>;
  beforeWrite?: () => Promise<void>;
  bySignature?: ReadonlySet<string>;
  /** Internal observer of a fresh, successful save. Never passed to the network or tool. */
  onSaved?: (url: string, type: string, bytes: Uint8Array) => void;
};

/** What `admit` refused a redirect's target with, thrown to end the download there (publicDownload beforeRedirect). */
class AdmitRefused extends Error {}

/** What `ask()` answers, or a rejection with `signal`'s reason as soon as it aborts: a save stopped or out of time waits
 *  on nothing, and one stopped already asks nothing. What `ask` started goes on for its other waiters (a robots.txt
 *  read the run's Robots shares). */
function unlessAborted<T>(signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    ask().then(
      (value) => (signal.removeEventListener("abort", stop), resolve(value)),
      (error: unknown) => (signal.removeEventListener("abort", stop), reject(error)),
    );
  });
}

/** The most web_save downloads at once per runner, across its runs (SERVER_SLOTS); the rest wait under their own
 *  deadline. Each holds its file in memory until its one write: its size when its host states its length, about twice
 *  that at the peak when it does not (publicDownload). So a runner's downloads hold at most 800 MiB at 200 MiB a file,
 *  about 1.6 GiB when no host states a length; Mode 2's pieced writes (runner/big-writes.ts) can add 800 MiB more. */
export const SAVE_CONCURRENCY = 4;
/** Slots for downloads (slots.ts): `take` answers the slot's release, or rejects with the signal's reason if it aborts
 *  first. Re-exported here under web_save's names for its callers. */
export { type Slots as SaveSlots, slots as saveSlots } from "./slots.js";
/** The runner's one gate: at most SAVE_CONCURRENCY downloads at once per runner, across its runs. A run in the runner's
 *  own process takes it here; a run in a process of its own takes it over its channel (runner/save-slots.ts). */
export const SERVER_SLOTS = saveSlots(SAVE_CONCURRENCY);

/** A type the server saves by its signature (media it plays, and binary glTF, a 3D model served as a download): `types`,
 *  the types those bytes may be declared or named as, the first the one they are answered as. */
type Kind = { types: readonly string[]; test: (b: Uint8Array) => boolean };
const ascii = (b: Uint8Array, at: number, text: string) => b.length >= at + text.length && [...text].every((c, i) => b[at + i] === c.charCodeAt(0));
const MEDIA: readonly Kind[] = [
  { types: ["image/png"], test: (b) => b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x) },
  { types: ["image/jpeg"], test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { types: ["image/gif"], test: (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a") },
  { types: ["image/webp"], test: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") },
  { types: ["audio/wav"], test: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE") },
  // An ID3 tag, or an MPEG audio frame's sync: eleven set bits, then a layer that is not the reserved 00 (which is AAC's).
  { types: ["audio/mpeg"], test: (b) => ascii(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0) },
  { types: ["audio/ogg"], test: (b) => ascii(b, 0, "OggS") },
  // FLAC: its stream marker, "fLaC", first.
  { types: ["audio/flac"], test: (b) => ascii(b, 0, "fLaC") },
  // AAC in ADTS frames: the same twelve-bit sync, layer 00, and a whole seven-byte header whose sampling rate is not one
  // of the reserved three (13 to 15).
  { types: ["audio/aac"], test: (b) => b.length >= 7 && b[0] === 0xff && (b[1]! & 0xf6) === 0xf0 && ((b[2]! >> 2) & 0x0f) < 13 },
  // ISO media: an ftyp box first. Its brand says audio (M4A, M4B) or not; either type may be declared or named.
  { types: ["video/mp4", "audio/mp4"], test: (b) => ascii(b, 4, "ftyp") && !(ascii(b, 8, "M4A ") || ascii(b, 8, "M4B ")) },
  { types: ["audio/mp4", "video/mp4"], test: (b) => ascii(b, 4, "ftyp") },
  // EBML: WebM (and Matroska).
  { types: ["video/webm", "audio/webm"], test: (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  // Binary glTF (a .glb 3D model): its header's magic, "glTF", first.
  { types: ["model/gltf-binary"], test: (b) => ascii(b, 0, "glTF") },
];
/** Every type MEDIA checks: one of these declared must carry its signature. */
const MEDIA_TYPES = new Set(MEDIA.flatMap((kind) => kind.types));
/** Names hosts give some of those types besides the one file-types.ts serves. */
const ALIASES: ReadonlyMap<string, string> = new Map([["image/jpg", "image/jpeg"], ["image/pjpeg", "image/jpeg"], ["audio/mp3", "audio/mpeg"], ["audio/x-wav", "audio/wav"], ["audio/wave", "audio/wav"], ["audio/vnd.wave", "audio/wav"], ["audio/x-m4a", "audio/mp4"], ["audio/m4a", "audio/mp4"], ["audio/x-flac", "audio/flac"], ["audio/x-aac", "audio/aac"], ["audio/aacp", "audio/aac"],
  // Opus is saved in Ogg alone: a host's audio/opus must be Ogg's bytes (OggS), never bare Opus packets.
  ["audio/opus", "audio/ogg"]]);
/** Declared types that say nothing about the bytes. */
const UNTYPED = new Set(["", "application/octet-stream", "binary/octet-stream", "application/binary"]);
/** Declared XML: saved as plain text alone (.txt), so no browser parses it as XML or XHTML. */
const XML_DECLARED = new Set(["application/xml", "text/xml"]);
/** Where untyped or XML text is saved: plain text or CSV, served as that text with nosniff (run-files.ts), never as a page. */
const TEXT_SAVED = new Set(["text/plain", "text/csv"]);
/** A PDF's type, and its signature: the bytes start %PDF-. */
const PDF_TYPE = "application/pdf";
const startsPdf = (bytes: Uint8Array): boolean => ascii(bytes, 0, "%PDF-");
/** Bytes that are text: no NUL anywhere in the whole file, and UTF-8 throughout (a BOM is UTF-8). */
const isText = (bytes: Uint8Array): boolean => bytes.indexOf(0) === -1 && isUtf8(bytes);
/** A Content-Type as its bare type, lower case, its parameters dropped and its aliases resolved. */
export const bare = (type: string | undefined): string => {
  const plain = (type ?? "").split(";")[0]!.trim().toLowerCase();
  return ALIASES.get(plain) ?? plain;
};

/** The ftyp major brands of ISO files that are not MP4 or M4A: HEIF and AVIF images and sequences, QuickTime, 3GPP (its extended, general, streaming and progressive-download brands too: 3ge, 3gg, 3gs, 3gr) and 3GPP2. */
const NOT_MP4_BRAND = /^(?:hei[cxms]|hev[cxms]|mif1|msf1|avi[fs]|qt {2}|3g[p2egrs])/;

/** Whether `bytes` are an ISO media file (an ftyp box first) of a brand that is not MP4 or M4A. */
const notMp4 = (bytes: Uint8Array): boolean => ascii(bytes, 4, "ftyp") && NOT_MP4_BRAND.test(String.fromCharCode(...bytes.subarray(8, 12)));

/** Outputs that fal and monid save. A download needs its name even when its bytes have a signature:
 *  a ZIP header alone must never make a .zip a .usdz. */
export const SAVED_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "wav", "mp3", "ogg", "flac", "aac", "mp4", "m4a", "webm", "glb", ...MODEL_DOWNLOADS]);
export const SAVED_OUTPUTS = `images, audio, video and files ending in .glb, .${[...MODEL_DOWNLOADS].join(", .")}`;

/** Prefer a declared media type. A generic text or JSON declaration can still name a model download. */
export function extensionFor(file: { url: string; content_type?: string; file_name?: string }): string {
  const declared = file.content_type ? extensionOf(bare(file.content_type)) : undefined;
  if (declared && declared !== "json") return declared;
  const names = [URL.parse(file.url)?.pathname ?? "", file.file_name ?? ""].map((name) => extname(name).slice(1).toLowerCase());
  const named = names.find((ext) => /^[a-z0-9]{1,5}$/.test(ext));
  // The file name can identify a download behind a generic .bin link.
  const fileExt = names[1];
  if (named === "bin" && fileExt && MODEL_DOWNLOADS.has(fileExt)) return fileExt;
  if (named && MODEL_DOWNLOADS.has(named)) return named;
  if (declared) return declared;
  if (named === undefined) return "bin";
  const type = SAVED_EXTENSIONS.has(named) ? undefined : typeOf(`x.${named}`);
  return (type === undefined ? undefined : extensionOf(type)) ?? named;
}

/** The media type `bytes` are by their signature, and its extension, when that extension is one of `allowed`; else
 *  undefined (bytes of no media type, or of one outside `allowed`). A signature some types share (an ISO media file is
 *  video/mp4 or audio/mp4) is the first of `preferred` it allows, else its own first type; `types`, every type it allows. */
export function signatureOf(bytes: Uint8Array, allowed: ReadonlySet<string>, ...preferred: string[]): { type: string; extension: string; types: readonly string[] } | undefined {
  const kind = MEDIA.find((one) => one.test(bytes));
  if (!kind || notMp4(bytes)) return undefined;
  for (const type of [...preferred.filter((one) => kind.types.includes(one)), ...kind.types]) {
    const extension = extensionOf(type);
    if (extension && allowed.has(extension)) return { type, extension, types: kind.types };
  }
  return undefined;
}

/** A USDZ starts with a stored USD layer. The first ZIP local header has 30 fixed bytes,
 *  followed by the file name and extra field. Check both lengths without unpacking the archive. */
function startsUsdz(bytes: Uint8Array): boolean {
  if (bytes.length < 30 || !ascii(bytes, 0, "PK\x03\x04")) return false;
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.readUInt16LE(8) !== 0) return false;
  const nameEnd = 30 + header.readUInt16LE(26);
  if (nameEnd + header.readUInt16LE(28) > bytes.length) return false;
  const name = header.toString("latin1", 30, nameEnd);
  return !name.includes("\0") && /\.usd[ac]?$/i.test(name);
}

/** A model is always an attachment. Check a signature only for the requested extension.
 *  ASCII FBX starts with a comment or a section, binary STL has a facet count after its 80-byte header. */
function modelDownload(bytes: Uint8Array, said: string, ext: string): { type: string } | { refused: string } {
  const start = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart();
  if (said === "text/html" || said === "application/xhtml+xml" || start.startsWith("<"))
    return { refused: "refused: a model download cannot be HTML" };
  let valid: boolean;
  switch (ext) {
    case ".usdz": valid = startsUsdz(bytes); break;
    case ".ply": valid = ascii(bytes, 0, "ply") && (bytes[3] === 10 || bytes[3] === 13); break;
    case ".fbx":
      valid = ascii(bytes, 0, "Kaydara FBX Binary") || (/^(?:;|\w+\s*:\s*\{)/.test(start) && isText(bytes));
      break;
    case ".stl":
      valid = (bytes.length >= 84 && bytes.length === 84 + 50 * new DataView(bytes.buffer, bytes.byteOffset).getUint32(80, true))
        || (start.length > 0 && isText(bytes));
      break;
    default: valid = start.length > 0 && isText(bytes);
  }
  return valid ? { type: DOWNLOAD_TYPE } : { refused: `refused: the bytes do not match a ${ext} file` };
}

/** The type `bytes` are saved as at `path`, the host having declared `declared`, or why they are refused. */
export function typeFor(bytes: Uint8Array, declared: string, path: string): { type: string } | { refused: string } {
  if (declared.length > TYPE_MAX_CHARS) return { refused: `refused: the host's Content-Type is longer than ${TYPE_MAX_CHARS} characters` };
  const said = bare(declared);
  const named = typeOf(path) === undefined ? undefined : bare(typeOf(path));
  const ext = path.slice(path.lastIndexOf("/") + 1).includes(".") ? path.slice(path.lastIndexOf(".")) : "";
  const kind = MEDIA.find((one) => one.test(bytes));
  if (kind) {
    const sniffed = kind.types[0]!;
    if (!UNTYPED.has(said) && !kind.types.includes(said)) return { refused: `refused: the host says ${said}, but the bytes are ${sniffed}` };
    if (named && !kind.types.includes(named)) return { refused: `refused: the path's extension ${ext} is ${named}, but the bytes are ${sniffed}; save it under an extension of that type` };
    if (!named) {
      const type = kind.types.includes(said) ? said : sniffed;
      // audio/webm has no extension of its own; .webm (video/webm) holds it.
      return { refused: `refused: ${path} has no extension of ${type}; save it as ${path.slice(0, path.length - extname(path).length)}.${extensionOf(type) ?? extensionOf(sniffed)}` };
    }
    return { type: named };
  }
  if (MEDIA_TYPES.has(said)) return { refused: `refused: the host says ${said}, but the bytes are not ${said}` };
  if (named === DOWNLOAD_TYPE) return modelDownload(bytes, said, ext.toLowerCase());
  // A PDF by its signature, at a path that names a PDF: saved as one whatever else its host calls it (a text type,
  // none), as web_fetch, which refuses such a body as a PDF, tells the run to save it.
  if (named === PDF_TYPE && startsPdf(bytes)) return { type: PDF_TYPE };
  if (named !== undefined && named === said) return { type: said };
  // A list a government publishes often comes untyped (the UK's CSV) or as XML (the UN's): it saves as plain text or
  // CSV when its bytes are text, served back as that text with nosniff, so nothing renders or parses it as a page.
  if (named !== undefined && TEXT_SAVED.has(named) && (UNTYPED.has(said) || (XML_DECLARED.has(said) && named === "text/plain")))
    return isText(bytes) ? { type: named } : { refused: `refused: ${said || "a file with no type"} saves as ${named} only when its bytes are UTF-8 text with no NUL, and these are not` };
  return { refused: `refused: ${said ? `${said} is` : "a file with no type is"} not a media type this server plays${named ? `, and the path's extension ${ext} says ${named}` : ", and the path's extension does not say it is"}` };
}

/** A failure's words, at most WORDS_MAX_CHARS. */
const wordsOf = (error: unknown): string => clip(String((error as Error)?.message ?? error), WORDS_MAX_CHARS);


/** `args.url` downloaded and saved at `args.path` in `work`: what was saved, or why nothing was. Never throws. */
export async function webSave(args: unknown, work: Workspace, options: SaveOptions = {}): Promise<Saved | Unsaved> {
  const { url, path } = (args && typeof args === "object" ? args : {}) as { url?: unknown; path?: unknown };
  const shown = typeof url === "string" ? clip(url, URL_MAX) : "";
  if (typeof url !== "string" || !URL.canParse(url)) return { ok: false, url: shown, error: "url is not an absolute URL" };
  if (url.length > URL_MAX) return { ok: false, url: shown, error: `url is longer than ${URL_MAX.toLocaleString("en-US")} characters` };
  if (typeof path !== "string" || path === "") return { ok: false, url: shown, error: "path is required: where in the run's folder to save the file (a bare name goes under media/)" };
  if (path.length > PATH_MAX_CHARS) return { ok: false, url: shown, error: `path is longer than ${PATH_MAX_CHARS.toLocaleString("en-US")} characters` };
  let at = savePath(path);
  const failed = (error: unknown): Unsaved => {
    const words = workspaceErrorWords(error);
    if (words) return isWorkspaceError(error, "ESCAPE") || isWorkspaceError(error, "REFUSED") || isWorkspaceError(error, "EXISTS") ? { ok: false, url: shown, path: at, refused: clip(`refused: ${words}`, WORDS_MAX_CHARS) } : { ok: false, url: shown, path: at, error: clip(words, WORDS_MAX_CHARS) };
    return { ok: false, url: shown, path: at, error: wordsOf(error) };
  };
  const heldWords = (kind: Stat["kind"]): Unsaved => ({ ok: false, url: shown, path: at, refused: `refused: ${at} already holds a ${kind === "dir" ? "folder" : kind === "link" ? "link" : "file"}; web_save never overwrites, so pick another path` });
  try {
    // First before the download, so nothing is fetched for a path already taken.
    const before = await heldAt(work, at);
    if (before) return heldWords(before);
  } catch (error) {
    return failed(error);
  }
  const { timeoutMs = SAVE_TIMEOUT_MS, maxBytes = SAVE_MAX_BYTES, slots = SERVER_SLOTS, admit, bySignature, beforeWrite, onSaved, ...guard } = options;
  // The save's time runs from here: its waits on robots.txt, on a slot and on the download all count against it.
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(guard.signal ? [guard.signal] : [])]);
  const cut = (error: unknown, waited: string): Unsaved => {
    const name = (error as Error)?.name;
    if (name === "TimeoutError" && !guard.signal?.aborted) return { ok: false, url: shown, path: at, error: `the download did not finish in ${timeoutMs / 1000} s${waited}` };
    return { ok: false, url: shown, path: at, error: wordsOf(error) };
  };
  // Before a slot is taken or a byte sent: a URL its host's robots.txt does not allow waits for nothing.
  let said: string | undefined;
  try {
    said = admit ? await unlessAborted(signal, () => admit(url)) : undefined;
  } catch (error) {
    return cut(error, ": it waited all that time for the host's robots.txt");
  }
  if (said !== undefined) return { ok: false, url: shown, path: at, refused: clip(`refused: ${said}`, WORDS_MAX_CHARS) };
  const asked = new Set([hostOf(url)]);
  const beforeRedirect = admit
    ? async (target: string) => {
        await guard.beforeRedirect?.(target);
        const host = hostOf(target);
        if (asked.has(host)) return;
        const refused = await unlessAborted(signal, () => admit(target));
        if (refused !== undefined) throw new AdmitRefused(refused);
        asked.add(host);
      }
    : guard.beforeRedirect;
  const { BrowserFailureError, publicDownload } = await import("@parcha/pi-browser");
  let release: () => void;
  try {
    release = await slots.take(signal);
  } catch (error) {
    return cut(error, `: it waited all that time for a free download slot (at most ${slots.size} at once)`);
  }
  // The slot is held while the bytes are in memory: through the download, the type check and the write.
  try {
    let file: Awaited<ReturnType<typeof publicDownload>>;
    try {
      file = await publicDownload(url, { ...guard, ...(beforeRedirect ? { beforeRedirect } : {}), maxBytes, signal, userAgent: FETCH_USER_AGENT });
    } catch (error) {
      if (error instanceof AdmitRefused) return { ok: false, url: shown, path: at, refused: clip(`refused: ${error.message}`, WORDS_MAX_CHARS) };
      if (error instanceof BrowserFailureError && error.failure.code === "refused") return { ok: false, url: shown, path: at, refused: clip(error.message, WORDS_MAX_CHARS) };
      return cut(error, "");
    }
    const final = clip(file.url, URL_MAX);
    if (file.bytes === null) return { ok: false, url: final, path: at, error: `the host answered ${file.status}` };
    // With bySignature, media save under their detected extension. Model downloads always go through
    // typeFor under their original extension, even when their bytes look like playable media.
    const named = typeOf(at) === undefined ? "none" : bare(typeOf(at));
    const host = bare(file.contentType) || "none";
    // A type the path or the host said that the bytes may be is kept (an audio-only ISO file named .m4a stays one).
    // An ISO file of a brand no saved type is (a HEIF or AVIF image, QuickTime, 3GPP) shares MP4's signature but plays as
    // none: refused, never saved as an .mp4, whatever was declared.
    if (bySignature && notMp4(file.bytes)) return { ok: false, url: final, path: at, refused: "refused: the bytes are a HEIF, AVIF, QuickTime or 3GPP file, a type the run's files don't take" };
    const signed = bySignature && named !== DOWNLOAD_TYPE ? signatureOf(file.bytes, bySignature, named, host) : undefined;
    let overruled: Saved["overruled"];
    if (signed) {
      if (!signed.types.includes(named) || (!signed.types.includes(host) && !UNTYPED.has(host))) overruled = { path: named, host };
      at = `${at.slice(0, at.length - extname(at).length)}.${signed.extension}`;
    }
    const typed = signed ? { type: signed.type } : typeFor(file.bytes, file.contentType, at);
    if ("refused" in typed) return { ok: false, url: final, path: at, refused: clip(typed.refused, WORDS_MAX_CHARS) };
    try {
      // Again with the write: a file made at the path while the download ran is kept, not replaced, and of this run's
      // saves of one path at once one saves and the rest are held (saveOnce takes them one at a time). Where the
      // Workspace has writeNew (local, attached, an Archil run disk) a file another writer makes after this check is kept
      // too; where it doesn't, web_save keeps its check then a write.
      if (beforeWrite) await unlessAborted(signal, beforeWrite);
      const saved = await saveOnce(work, at, file.bytes, { checkThenWrite: true, ...(guard.signal ? { signal: guard.signal } : {}) });
      if ("held" in saved) return { ...heldWords(saved.held), url: final };
    } catch (error) {
      return { ...failed(error), url: final };
    }
    const seconds = lengthOf(file.bytes, typed.type);
    onSaved?.(file.url, typed.type, file.bytes);
    return { ok: true, path: toldPath(work, at), bytes: file.bytes.length, content_type: typed.type, ...(seconds === undefined ? {} : { duration_s: seconds }), url: final, ...(overruled ? { overruled } : {}) };
  } finally {
    release();
  }
}

/** An audio or video file's length in seconds, rounded to the millisecond; undefined for any other type, or when its bytes
 *  don't give it (mediaSeconds only reads its bytes, and never throws). */
function lengthOf(bytes: Uint8Array, type: string): number | undefined {
  if (!/^(audio|video)\//.test(type)) return undefined;
  const seconds = mediaSeconds(bytes);
  return seconds === undefined ? undefined : Math.round(seconds * 1000) / 1000;
}

/** The words the model reads: the answer's JSON. */
export const savedText = (answer: Saved | Unsaved): string => JSON.stringify(answer);

/** web_save on `work`, its download through `guard` (a test's or the fakes' resolver and fetch, none for the network), its
 *  slots `slots` (none: SERVER_SLOTS), each URL checked by `robots` (the run's robots.txt check, its robots.txt fetched
 *  on the same network as the download; none: not checked). */
export function webSaveTool(work: () => Promise<Workspace> | Workspace, guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal">> | Omit<PublicFetchOptions, "maxBytes" | "signal">, slots?: SaveSlots, robots?: Robots): ToolRegistration<TSchema, JsonValue> {
  return defineTool({
    name: WEB_SAVE_TOOL,
    description: `Download one file from a public URL into this run's folder, where it stays. Use it for a generated image, audio, video or model a service answered with a link that expires. path is where to save it, relative to the run's folder; a bare name (cat.png) goes under ${MEDIA_DIR}/. A path that already holds a file is refused, never overwritten. The file must be a type its bytes show: an image (png, jpeg, gif, webp), audio (mp3, wav, ogg, m4a, flac, aac), video (mp4, webm) or a 3D model (binary glTF, its bytes starting glTF: saved to a .glb, which the run's Files offer as a download), and the path must have an extension of that type (cat.png, mesh.glb, not cat or cat.bin). Model and motion files (.${[...MODEL_DOWNLOADS].join(", .")}) save as downloads only. Any other type (a page, a PDF, text) is saved only to a path whose extension names the type the host declares, except a PDF, which its bytes show (they start %PDF-): it saves to a .pdf whatever type other than an image, audio, video or 3D model the host gives it; and except text: a file the host sends with no type (application/octet-stream or none) saves to a .txt or a .csv, and one it declares XML saves to a .txt alone, each only when its bytes are UTF-8 text with no NUL. At most ${SAVE_MAX_BYTES / (1024 * 1024)} MiB and ${SAVE_TIMEOUT_MS / 60_000} minutes. A private or local address, a port other than 80 or 443, or a scheme other than http(s) is refused, at every redirect too. Answers JSON: { ok: true, path, bytes, content_type, duration_s?, url } (url the final one, after redirects; duration_s an audio or video file's length in seconds, when its bytes give it: ${LENGTH_TYPES}), or { ok: false, url, refused } when it was refused, { ok: false, url, error } when it failed; nothing is left at the path when it does not save.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string", description: "The file's absolute http(s) URL." },
        path: { type: "string", description: `Where to save it in the run's folder, e.g. ${MEDIA_DIR}/cat.png; a bare name goes under ${MEDIA_DIR}/.` },
      },
      required: ["url", "path"],
    } as unknown as TSchema,
    replay: "unsafe",
    execute: async (args, _api, context) => {
      const net = await guard();
      const admit = robots && (async (url: string) => robots.check(url, { ...(net.lookup ? { lookup: net.lookup } : {}), ...(net.fetchImpl ? { fetchImpl: net.fetchImpl } : {}) }));
      const answer = await webSave(args, await work(), { ...net, ...(context?.abortSignal ? { signal: context.abortSignal } : {}), ...(slots ? { slots } : {}), ...(admit ? { admit } : {}) });
      return forModel(savedText(answer), { details: answer as unknown as JsonValue });
    },
  });
}
