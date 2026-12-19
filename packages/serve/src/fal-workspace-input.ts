// A file in the run's folder given to a fal job. fal fetches a job's input files by URL, and a run's folder has none, so a
// value written `file://cwd/<path>` anywhere in a job's input is read from the run's folder, uploaded to fal's storage
// through the model gateway on the run's own key (<gateway>/grep/fal/upload, the route a media program's files go by,
// runner/media-assets.ts), and replaced by the fal.media URL the upload answers. The model sees and writes the path;
// fal is sent the stored copy. Only whole values are read: words that mention a path are sent as written.
//
// Every refusal comes before the job's hold: a path outside the run's folder, a file not there, one that is no image,
// audio or video, too many files, a server with no gateway (its own fal key has no upload route here), or an upload
// that fails. The caller's input is never changed; the job is sent a copy.
import { extensionOf } from "./file-types.js";
import { onFalMedia } from "./fal-price.js";
import type { GatewayRunKeyReader } from "./gateway-run-key.js";
import { gatewayBase } from "./provider.js";
import { typeFor } from "./web-save.js";
import { relativePath } from "./workspace/paths.js";
import type { Workspace } from "./workspace/workspace.js";

/** How a job's input names a file in the run's folder: `file://cwd/` and the file's path in it (any case of the prefix). */
export const FAL_WORKSPACE_PREFIX = "file://cwd/";
/** The largest file of the run's that is uploaded for a job: the gateway upload's own limit. */
export const FAL_WORKSPACE_FILE_MAX = 50 * 1024 * 1024;
/** The most distinct files of the run's one job may name. */
export const FAL_WORKSPACE_FILES_MAX = 16;
/** How deep in a job's input a file is looked for; an input deeper than this is refused later (sendableJson). */
const DEPTH_MAX = 32;
const REPLY_MAX = 16 * 1024;
const PREFIX = /^file:\/\/cwd\//i;

/** The statuses a gateway answers an upload with when it takes none on this key (no upload grant, no route): asking
 *  again changes nothing. */
const NO_UPLOAD = new Set([401, 403, 404, 405]);

/** falStorageUpload's failure; `final` when the gateway takes no uploads on this key (NO_UPLOAD). Same words either way. */
export class FalUploadFailed extends Error {
  constructor(readonly final = false) {
    super("Media upload failed or returned an invalid receipt.");
  }
}

export type FalUploadDeps = { key: GatewayRunKeyReader | undefined; base: string | undefined; route?: "gateway" | "direct"; fetch?: typeof fetch; signal?: AbortSignal };

/** `bytes` (of type `mime`) stored on fal's storage through the model gateway on the run's own key: the https URL on
 *  fal's own media its receipt names, once the receipt states the same size and type. Throws in words otherwise. */
export async function falStorageUpload(deps: FalUploadDeps, bytes: Uint8Array, mime: string, timeoutMs: number, size = bytes.byteLength): Promise<string> {
  const key = deps.key?.();
  if (!key || !deps.base || deps.route === "direct") throw new Error("Media upload requires a model gateway and run key.");
  const body = new FormData();
  body.append("file", new Blob([Uint8Array.from(bytes)], { type: mime }), "file." + extensionOf(mime));
  const signal = AbortSignal.any([...(deps.signal ? [deps.signal] : []), AbortSignal.timeout(timeoutMs)]);
  let final = false;
  try {
    const response = await (deps.fetch ?? fetch)(gatewayBase("model gateway", deps.base) + "/grep/fal/upload", {
      method: "POST", body, headers: { authorization: "Bearer " + key }, redirect: "error", signal,
    });
    if (!response.ok || response.redirected || !response.body || Number(response.headers.get("content-length")) > REPLY_MAX) {
      await response.body?.cancel();
      final = NO_UPLOAD.has(response.status);
      throw new Error();
    }
    const reader = response.body.getReader();
    const chunks = [];
    let read = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      read += part.value.byteLength;
      if (read > REPLY_MAX) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(part.value);
    }
    const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const url = onFalMedia(reply.url);
    if (url && https(url) && reply.size_bytes === size && reply.content_type === mime) return url;
  } catch {
    deps.signal?.throwIfAborted();
  }
  throw new FalUploadFailed(final);
}

function https(value: string): boolean {
  const url = URL.parse(value);
  return value.length <= 8192 && /^https:\/\//.test(value) && !/[\s\\]/.test(value)
    && url?.protocol === "https:" && !url.username && !url.password && !url.port;
}

/** The path in the run's folder `value` names, or undefined where it names none there (empty, absolute, `..`, `.`, a
 *  backslash, a control character, an empty segment), its percent-escapes read first. */
function pathOf(value: string): string | undefined {
  let path = value.slice(FAL_WORKSPACE_PREFIX.length);
  try {
    path = decodeURIComponent(path);
  } catch {
    // A lone % stays in the file's name as written.
  }
  if (!path || path.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(path)) return undefined;
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return undefined;
  return relativePath(path) === path ? path : undefined;
}

/** Each distinct string value in `value` that names a run's file, in the order met. */
function named(value: unknown, depth: number, found: Set<string>): void {
  if (depth > DEPTH_MAX) return;
  if (typeof value === "string") {
    if (PREFIX.test(value)) found.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) named(item, depth + 1, found);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) named(item, depth + 1, found);
  }
}

/** A copy of `value` with each string `urls` names replaced by its URL. */
function replaced(value: unknown, urls: ReadonlyMap<string, string>, depth: number): unknown {
  if (depth > DEPTH_MAX) return value;
  if (typeof value === "string") return urls.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => replaced(item, urls, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaced(item, urls, depth + 1)]));
  return value;
}

export type FalWorkspaceInputs = { input: Record<string, unknown>; files: readonly string[] } | { refused: string; retryable?: true };

/** `input` with each file of the run's it names (`file://cwd/<path>`) uploaded to fal's storage and replaced by its
 *  URL, with the paths uploaded; `input` itself where it names none; else why the job is refused, before anything is
 *  sent. `retryable`: the upload failed, not the input. */
export async function falWorkspaceInputs(input: Record<string, unknown>, deps: FalUploadDeps & { work: Workspace }, timeoutMs: number): Promise<FalWorkspaceInputs> {
  const found = new Set<string>();
  named(input, 0, found);
  if (found.size === 0) return { input, files: [] };
  const unsent = "Nothing was sent and nothing was charged";
  // Each value by the path it names: a file named twice, or with the prefix in another case, is uploaded once.
  const paths = new Map<string, string>();
  for (const value of found) {
    const path = pathOf(value);
    if (!path) return { refused: `refused: ${JSON.stringify(value.slice(0, 300))} is no path in this run's folder (file://cwd/ and a path inside it, such as file://cwd/media/style.png). ${unsent}.` };
    paths.set(value, path);
  }
  const files = [...new Set(paths.values())];
  if (files.length > FAL_WORKSPACE_FILES_MAX) return { refused: `refused: input names ${files.length} files in this run's folder, and one job takes at most ${FAL_WORKSPACE_FILES_MAX}. ${unsent}.` };
  if (deps.route === "direct" || !deps.base) return { refused: `refused: this server sends fal jobs on its own fal key and has no upload to fal's storage, so a file in this run's folder can't be given to fal; give it as a public URL. ${unsent}.` };
  const stored = new Map<string, string>();
  for (const path of files) {
    let bytes: Uint8Array;
    try {
      const stat = await deps.work.stat(path);
      if (stat?.kind !== "file") return { refused: `refused: ${path} is not a file in this run's folder. ${unsent}.` };
      if (stat.size > FAL_WORKSPACE_FILE_MAX) return { refused: `refused: ${path} is ${stat.size} bytes, over the ${FAL_WORKSPACE_FILE_MAX} a file given to fal may be. ${unsent}.` };
      bytes = await deps.work.read(path, { length: stat.size });
    } catch {
      deps.signal?.throwIfAborted();
      return { refused: `refused: ${path} could not be read from this run's folder. ${unsent}.`, retryable: true };
    }
    const type = typeFor(bytes, "", path);
    if ("refused" in type || !/^(image|audio|video)\//.test(type.type)) return { refused: `refused: ${path} is not an image, audio or video file whose extension matches its bytes, which is what fal takes as an input file. ${unsent}.` };
    try {
      stored.set(path, await falStorageUpload(deps, bytes, type.type, timeoutMs));
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (error instanceof FalUploadFailed && error.final) return { refused: `refused: this server's model gateway takes no uploads on this run's key, so ${path} can't be given to fal; give it as a public URL. ${unsent}.` };
      return { refused: `refused: ${path} could not be uploaded to fal's storage just now. ${unsent}; call again to try once more.`, retryable: true };
    }
  }
  const urls = new Map([...paths].map(([value, path]) => [value, stored.get(path)!]));
  return { input: replaced(input, urls, 0) as Record<string, unknown>, files };
}
