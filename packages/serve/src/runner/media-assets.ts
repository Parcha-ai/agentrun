// Files for one media program. Only immutable handles cross the VM boundary. Persist paths and
// digests under the run claim. The URL cache belongs to this attempt alone.
import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { JsonValue } from "@parcha/agentrun-kernel";
import { canonicalArgs } from "../approval-card.js";
import { FAL_REQUEST_MS, type FalAnswer, type FalJobDeps } from "../fal-gateway.js";
import { onFalMedia } from "../fal-price.js";
import { FETCH_USER_AGENT } from "../fetch-user-agent.js";
import { DOWNLOAD_TYPE, extensionOf } from "../file-types.js";
import { gatewayBase } from "../provider.js";
import { saveOnce } from "../save-once.js";
import { SAVE_MAX_BYTES, SAVE_TIMEOUT_MS, SERVER_SLOTS, savePath, typeFor } from "../web-save.js";
import { relativePath } from "../workspace/paths.js";
import type { MediaAsset, MediaSource } from "./media-program.js";
import { INPUT_FILE_MIB, INPUT_FILES_MAX, type InputFileFault, MediaProblem } from "./media-failure.js";

export type MediaResolver = (source: Exclude<MediaSource, string>, maxBytes: number, signal: AbortSignal) =>
  Promise<{ bytes: Uint8Array; mime: string }>;
export type MediaPin = MediaAsset & { path: string; sha256: string; sourceHash?: string; source?: Exclude<MediaSource, string> };
type Dependencies = Pick<FalJobDeps, "work" | "key" | "base" | "guard" | "fetch" | "slots" | "route"> & {
  runId: string;
  signal: AbortSignal;
  resolve?: MediaResolver;
  pins: readonly MediaPin[];
  checkpoint: (pins: MediaPin[]) => Promise<void>;
  /** A save that may already have copied its file before an interrupted claim. */
  recoveringSave?: { path: string; ref: string };
  beforeSave?: (intent: { path: string; ref: string }) => Promise<void>;
};

const INPUT_MAX = INPUT_FILE_MIB * 1024 * 1024;
const REPLY_MAX = 16 * 1024;
/** The most bytes one read of a stored file asks for. A run's process reads its files over its runner's channel, whose
 *  message holds at most 32 MiB (run-channel.ts MAX_FRAME), so a larger file is read in pieces. */
const READ_PIECE = 8 * 1024 * 1024;
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const handle = ({ ref, bytes, mime }: MediaPin): MediaAsset => ({ ref, bytes, mime });
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const word = (v: unknown): v is string => typeof v === "string" && v.length <= 1024 && /\S/.test(v);
const pathOk = (v: unknown): v is string => word(v) && !/^[a-z]:|[\\\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)/i.test(v)
  && !v.startsWith("/") && !v.endsWith("/") && !v.includes("//") && relativePath(v) === v;

/** A file the caller gave that can't be used, in a field the model's schema declares (`field`). */
const badFile = (why: InputFileFault, field?: string) => new MediaProblem({ kind: "input_file", why, ...(field ? { field } : {}) });

function https(value: string): boolean {
  const url = URL.parse(value);
  return value.length <= 8192 && /^https:\/\//.test(value) && !/[\s\\]/.test(value)
    && url?.protocol === "https:" && !url.username && !url.password && !url.port;
}

// Inline arguments have not gone through the upload binding's shape check.
function source(v: unknown, otherwise: InputFileFault = "form"): MediaSource {
  if (typeof v === "string" && https(v)) return v;
  if (object(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1) {
      if (keys[0] === "attachment_id" && word(v.attachment_id)) return { attachment_id: v.attachment_id };
      if (keys[0] === "file_id" && word(v.file_id)) return { file_id: v.file_id };
      if (keys[0] === "disk_path" && pathOk(v.disk_path)) return { disk_path: v.disk_path };
      if (keys[0] === "context_path" && pathOk(v.context_path)) return { context_path: v.context_path };
    }
    if (keys.length === 2 && Object.hasOwn(v, "run_id") && Object.hasOwn(v, "path") && word(v.run_id) && pathOk(v.path)) {
      return { run_id: v.run_id, path: v.path };
    }
  }
  throw badFile(otherwise);
}

/** Whose fault a public address's failed download is: the caller's when the download refused it (not public, a redirect,
 *  a file past the limit) or its host's name does not exist; none for a connection that failed, which may be this server's. */
function addressFault(error: unknown): InputFileFault | undefined {
  const { failure, code } = error as { failure?: { code?: unknown; message?: unknown }; code?: unknown };
  if (failure?.code === "refused") return failure.message === `refused: the file is over ${INPUT_FILE_MIB} MiB` ? "too_large" : "unreadable";
  return code === "ENOTFOUND" ? "unreadable" : undefined;
}

// Reuse web_save's signature and alias checks, including for octet-stream downloads.
function mediaType(bytes: Uint8Array, declared: string): string {
  const audio = /^audio\//i.test(declared) || Buffer.from(bytes.subarray(8, 11)).toString("latin1").match(/^M4[AB]$/);
  for (const ext of ["png", "jpg", "webp", "gif", audio ? "m4a" : "mp4", "wav", "mp3", "ogg", "flac", "aac", "webm", "glb"]) {
    const checked = typeFor(bytes, declared, "file." + ext);
    if ("type" in checked) return checked.type;
  }
  throw badFile("type");
}

async function transfer(deps: Dependencies, pin: MediaPin, bytes: Uint8Array): Promise<string> {
  const key = deps.key?.();
  if (!key || !deps.base || deps.route === "direct") throw new Error("Media upload requires a model gateway and run key.");
  const body = new FormData();
  body.append("file", new Blob([Uint8Array.from(bytes)], { type: pin.mime }), "file." + extensionOf(pin.mime));
  const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(FAL_REQUEST_MS)]);
  try {
    const response = await (deps.fetch ?? fetch)(gatewayBase("model gateway", deps.base) + "/grep/fal/upload", {
      method: "POST", body, headers: { authorization: "Bearer " + key }, redirect: "error", signal,
    });
    if (!response.ok || response.redirected || !response.body || Number(response.headers.get("content-length")) > REPLY_MAX) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > REPLY_MAX) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(part.value);
    }
    const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const url = onFalMedia(reply.url);
    if (url && https(url) && reply.size_bytes === pin.bytes && reply.content_type === pin.mime) return url;
  } catch {
    deps.signal.throwIfAborted();
  }
  throw new Error("Media upload failed or returned an invalid receipt.");
}

const link = /\/\/|(?:https?|data|blob|file):|fal\.media\b/i;
const reserved = ["attachment_id", "file_id", "context_path", "disk_path", "run_id", "ref"];
const unsafeKey = (key: string) => ["__proto__", "prototype", "constructor"].includes(key) || link.test(key);

// Keep data even for text-only models. Drop links in keys and free text as well as file objects.
function dataOf(result: unknown, key?: string): JsonValue {
  let nodes = 4096;
  const privateText = (text: string) => link.test(text) || !!key && text.includes(key);
  function clean(v: unknown, depth: number): JsonValue {
    if (--nodes < 0 || depth > 24) throw new RangeError();
    if (typeof v === "string") return privateText(v) ? null : v;
    if (typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.map((item) => clean(item, depth + 1));
    if (!object(v)) return null;
    return Object.fromEntries(Object.entries(v)
      .filter(([name]) => !privateText(name) && !unsafeKey(name) && !reserved.includes(name) && !/(?:^|_)urls?$/i.test(name))
      .map(([key, value]) => [key, clean(value, depth + 1)]));
  }
  try {
    const data = clean(result, 0);
    return Buffer.byteLength(JSON.stringify(data)) <= 128 * 1024 ? data : null;
  } catch {
    return null;
  }
}

/** `error`, a file's own fault, with the declared field it was given in; any other error as it came. */
const withField = (error: unknown, field: string | undefined): unknown =>
  field && error instanceof MediaProblem && error.reason.kind === "input_file" && !error.reason.field ? badFile(error.reason.why, field) : error;
function inField<T>(field: string | undefined, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw withField(error, field);
  }
}

// Walk the scoped OpenAPI input schema alongside a private copy of the call. Validate all file
// positions before the first transfer. Full endpoint validation still runs on the substituted input.
type Schema = Record<string, unknown>;
function plan(input: Record<string, JsonValue>, root: unknown, asset: (file: unknown) => MediaPin) {
  const pending: { file: MediaSource | MediaPin; field?: string; replace: (url: string) => void }[] = [];
  function expand(raw: unknown[]): Schema[] {
    const seen = new Set<Schema>();
    function visit(node: unknown): void {
      if (!object(node) || seen.has(node)) return;
      if (seen.size === 64) throw new Error("Media input schema is too complex.");
      seen.add(node);
      if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
        let target = root;
        for (const part of node.$ref.slice(2).split("/")) {
          const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
          target = object(target) && Object.hasOwn(target, key) ? target[key] : undefined;
        }
        visit(target);
      }
      for (const union of [node.anyOf, node.oneOf, node.allOf]) if (Array.isArray(union)) union.forEach(visit);
    }
    raw.forEach(visit);
    return [...seen];
  }

  function walk(v: JsonValue, schemas: Schema[], name: string, replace: (url: string) => void): void {
    const named = /(?:^|_)(?:image|audio|video|mask|file|voice|music|sound|frame|mesh|model|texture|media|depth|reference|control|source|input|style|pose|end|start|first|last)\d*_urls?$/i.test(name)
      || /^urls?$/i.test(name);
    const media = named || schemas.some((s) => typeof s.contentMediaType === "string" && /^(image|video|audio|model)\//.test(s.contentMediaType));
    const file = media && schemas.some((s) => s.type === "string" || Array.isArray(s.type) && s.type.includes("string")
      || s.format === "uri" || s.format === "url");
    if (v === null) return;
    const field = schemas.length && name ? name : undefined;
    // No schema at all (a model fal's catalog has no row for, whose OpenAPI did not read either): a file field can't be
    // told from any other, so an input giving a file (a field named for one, an asset or a file reference, a link) stages
    // and sends nothing.
    if (root === undefined && (media || object(v) && Object.keys(v).some((key) => reserved.includes(key)) || typeof v === "string" && link.test(v))) {
      throw new MediaProblem({ kind: "model_schema" });
    }
    if (Array.isArray(v)) {
      const items = expand(schemas.map((s) => s.items));
      if (media && !items.length) throw badFile("undeclared", field);
      v.forEach((item, i) => walk(item, items, name, (url) => { v[i] = url; }));
      return;
    }
    if (file) {
      if (pending.length === INPUT_FILES_MAX) throw badFile("too_many");
      pending.push({ file: inField(field, () => object(v) && Object.hasOwn(v, "ref") ? asset(v) : source(v)), ...(field ? { field } : {}), replace });
      return;
    }
    if (media) throw badFile("undeclared", field);
    if (object(v)) {
      for (const [key, item] of Object.entries(v)) {
        if (reserved.includes(key) || unsafeKey(key) || /(?:^|_)(?:bytes|base64)$/i.test(key)) {
          throw badFile("undeclared", field);
        }
        const children = schemas.map((s) => object(s.properties) && Object.hasOwn(s.properties, key) ? s.properties[key] : undefined);
        walk(item, expand(children), key, (url) => { v[key] = url; });
      }
    } else if (typeof v === "string" && (link.test(v) || /^(?:[A-Za-z0-9+/]{4}){256,}={0,2}$/.test(v))) {
      throw badFile("undeclared", field);
    }
  }
  walk(input, expand([root]), "", () => {});
  return pending;
}

/** A finished output that is in the run's files and could not be read back. Its job was made and paid for, so the caller
 *  collects the same job again (media-effects.ts), never makes it again. */
export class OutputUnread extends Error {
  override name = "OutputUnread";
}

export function mediaAssets(deps: Dependencies) {
  const { work, signal } = deps;
  const urls = new Map<string, string>();
  let pins = [...deps.pins];
  const checked = new Set<string>();
  async function recheck(pin: MediaPin) {
    if (!pin.source || checked.has(pin.ref)) return;
    const current = await resolve(pin.source);
    if (hash(current.bytes) !== pin.sha256) throw badFile("changed");
    checked.add(pin.ref);
  }

  async function limited<T>(action: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const release = await (deps.slots ?? SERVER_SLOTS).take(signal);
    try {
      signal.throwIfAborted();
      return await action();
    } finally {
      release();
    }
  }

  async function register(pin: MediaPin): Promise<MediaPin> {
    signal.throwIfAborted();
    const next = [...pins, pin];
    await deps.checkpoint(next);
    pins = next;
    return pin;
  }

  function asset(file: unknown): MediaPin {
    if (object(file) && Object.keys(file).length === 3) {
      const pin = pins.find((p) => p.ref === file.ref);
      if (pin && pin.bytes === file.bytes && pin.mime === file.mime) return pin;
    }
    throw badFile("asset");
  }

  async function read(path: string, size: number, sha256?: string) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > SAVE_MAX_BYTES) throw new Error("Invalid media file size.");
    const stat = await work.stat(path);
    if (stat?.kind !== "file" || stat.size !== size) throw new Error("Missing or changed media file.");
    // One buffer of the file's size, at most SAVE_MAX_BYTES, filled a piece at a time.
    const bytes = new Uint8Array(size);
    for (let at = 0; at < size; at += READ_PIECE) {
      signal.throwIfAborted();
      const length = Math.min(READ_PIECE, size - at);
      const piece = await work.read(path, { offset: at, length });
      if (piece.byteLength !== length) throw new Error("Media file changed.");
      bytes.set(piece, at);
    }
    if (sha256 && hash(bytes) !== sha256) throw new Error("Media file changed.");
    return bytes;
  }

  async function resolve(ref: MediaSource) {
    if (typeof ref !== "string" && !deps.resolve) throw new Error("File references are unavailable.");
    try {
      if (typeof ref !== "string") return await deps.resolve!(ref, INPUT_MAX, signal);
      const { publicDownload } = await import("@parcha/pi-browser");
      const file = await publicDownload(ref, {
        ...deps.guard, maxBytes: INPUT_MAX, httpsOnly: true, maxRedirects: 0, userAgent: FETCH_USER_AGENT,
        signal: AbortSignal.any([signal, AbortSignal.timeout(SAVE_TIMEOUT_MS)]),
      });
      if (file.bytes) return { bytes: file.bytes, mime: file.contentType };
      // The address answered, and with no file. A 4xx is about the address; too many requests, a time out and a 5xx are its
      // host's for now, so the file may be good.
      if (file.status >= 400 && file.status < 500 && ![408, 425, 429].includes(file.status)) throw badFile("unreadable");
    } catch (error) {
      signal.throwIfAborted();
      // A source the resolver named as the caller's (a disk path a media run cannot read) keeps its own reason.
      if (error instanceof MediaProblem) throw error;
      const fault = typeof ref === "string" ? addressFault(error) : undefined;
      if (fault) throw badFile(fault);
    }
    throw new Error("Cannot read this media source. Check access and the 50 MiB file limit.");
  }

  async function snapshot(ref: MediaSource): Promise<MediaPin> {
    const sourceHash = hash(canonicalArgs(ref));
    const existing = pins.find((pin) => pin.sourceHash === sourceHash);
    if (existing) return existing;
    const { bytes, mime: declared } = await resolve(ref);
    signal.throwIfAborted();
    if (bytes.byteLength > INPUT_MAX) throw badFile("too_large");
    const mime = mediaType(bytes, declared);
    const sha256 = hash(bytes);
    const path = "media/inputs/" + sha256 + "." + extensionOf(mime);
    const saved = await saveOnce(work, path, bytes);
    if ("held" in saved) await read(path, bytes.byteLength, sha256);
    const pin = await register({ ref: randomUUID(), path, sha256, sourceHash, bytes: bytes.byteLength, mime,
      ...(typeof ref === "string" ? {} : { source: ref }) });
    checked.add(pin.ref);
    return pin;
  }

  async function prepare(file: MediaSource | MediaPin) {
    return limited(async () => {
      const pin = typeof file !== "string" && "ref" in file ? file : await snapshot(file);
      if (pin.mime === DOWNLOAD_TYPE) throw badFile("type");
      await recheck(pin);
      if (pin.bytes > INPUT_MAX) throw badFile("too_large");
      let url = urls.get(pin.sha256);
      if (!url) {
        const bytes = await read(pin.path, pin.bytes, pin.sha256);
        signal.throwIfAborted();
        url = await transfer(deps, pin, bytes);
        urls.set(pin.sha256, url);
      }
      return { pin, url };
    });
  }

  return {
    async upload(ref: MediaSource) {
      return handle((await prepare(source(ref, "upload_form"))).pin);
    },

    async stage(input: Record<string, JsonValue>, inputSchema: unknown) {
      signal.throwIfAborted();
      const copy = structuredClone(input);
      for (const { file, field, replace } of plan(copy, inputSchema, asset)) {
        replace((await prepare(file).catch((error: unknown) => { throw withField(error, field); })).url);
      }
      return copy;
    },

    async collect(answer: Extract<FalAnswer, { ok: true }>) {
      signal.throwIfAborted();
      if (answer.unsaved?.length) throw new MediaProblem({ kind: "output_unsaved" });
      const files: MediaAsset[] = [];
      for (const file of answer.files) {
        const pin = await limited(async () => {
          if (!pathOk(file.path) || !file.path.startsWith("media/")) throw new Error("Invalid media output path.");
          const existing = pins.find((p) => p.path === file.path);
          const bytes = await read(file.path, file.bytes, existing?.sha256).catch((error: unknown) => {
            signal.throwIfAborted();
            throw new OutputUnread(error instanceof Error ? error.message : String(error), { cause: error });
          });
          const type = typeFor(bytes, file.content_type, file.path);
          if ("refused" in type || (type.type !== DOWNLOAD_TYPE && !/^(image|video|audio|model)\//.test(type.type))) throw new Error("Invalid media output.");
          return existing ?? register({ ref: randomUUID(), path: file.path, sha256: hash(bytes), bytes: file.bytes, mime: type.type });
        });
        files.push(handle(pin));
      }
      return { files, data: dataOf(answer.result, deps.key?.()) };
    },

    async save({ file, path }: { file: MediaAsset; path: string }) {
      return limited(async () => {
        const pin = asset(file);
        if (!pathOk(path) || link.test(path)) throw new MediaProblem({ kind: "save_path" });
        await recheck(pin);
        const at = savePath(path);
        if (at.length > 1024 || !at.startsWith("media/") || /^media\/(?:inputs\/|fal-)/i.test(at)) {
          throw new MediaProblem({ kind: "save_path" });
        }
        const bytes = await read(pin.path, pin.bytes, pin.sha256);
        // All model downloads share one MIME type, so preserve their extension too.
        if (pin.mime === DOWNLOAD_TYPE && extname(at).toLowerCase() !== extname(pin.path).toLowerCase()) throw new MediaProblem({ kind: "save_extension" });
        const checked = typeFor(bytes, pin.mime, at);
        if ("refused" in checked || checked.type !== pin.mime) throw new MediaProblem({ kind: "save_extension" });
        signal.throwIfAborted();
        const recovering = deps.recoveringSave?.path === at && deps.recoveringSave.ref === file.ref;
        if (!recovering) {
          if (await work.stat(at)) throw new MediaProblem({ kind: "save_exists" });
          await deps.beforeSave?.({ path: at, ref: file.ref });
        }
        signal.throwIfAborted();
        if ("held" in await saveOnce(work, at, bytes)) {
          if (!recovering) throw new MediaProblem({ kind: "save_exists" });
          await read(at, pin.bytes, pin.sha256);
        }
        return { run_id: deps.runId, path: at, mime: pin.mime, bytes: pin.bytes };
      });
    },
  };
}
