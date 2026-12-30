// The type a file is served as, by its extension: a run's files, a home's, and an upload whose reservation names none.
import { extname } from "node:path";

/** These downloads share a serving type. It cannot identify an extension in reverse (extensionOf). */
export const MODEL_DOWNLOADS: ReadonlySet<string> = new Set(["fbx", "obj", "stl", "ply", "usdz", "gltf", "mtl", "bvh"]);
export const DOWNLOAD_TYPE = "application/octet-stream";

/** A Map, so only its own extensions resolve: an object's would also give its prototype's (`.constructor`, `.__proto__`). */
const TYPES: ReadonlyMap<string, string> = new Map(Object.entries({
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json", jsonl: "application/x-ndjson",
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
  mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", aac: "audio/aac", glb: "model/gltf-binary",
}));
/** The entries in TYPES served as downloads: a PDF, and a 3D model (binary glTF), which no page plays. */
const DOWNLOAD_TYPES: ReadonlySet<string> = new Set(["application/pdf", "model/gltf-binary"]);
/** The types a file is served as in the page (every entry in TYPES but DOWNLOAD_TYPES); any other is a download. */
export const INLINE_TYPES: ReadonlySet<string> = new Set([...TYPES.values()].filter((type) => !DOWNLOAD_TYPES.has(type)));
/** The type of a file at `path`, by its extension; undefined for one the table does not know. */
export const typeOf = (path: string): string | undefined => {
  const extension = extname(path).slice(1).toLowerCase();
  return MODEL_DOWNLOADS.has(extension) ? DOWNLOAD_TYPE : TYPES.get(extension);
};
/** The usual extension of a file of `type` (the first the table lists for it, so jpg for image/jpeg); undefined for one it does not serve. */
export const extensionOf = (type: string): string | undefined => [...TYPES].find(([, served]) => served === type)?.[0];
/** The content-disposition of a download named `name` (RFC 6266): an ASCII stand-in for old clients (each character past
 *  printable ASCII, a quote or a backslash as _), and the name itself as filename*, so a header never carries a raw byte
 *  past Latin-1 and a name past ASCII still reaches the person whole. */
export const attachment = (name: string): string => {
  // Control and format characters (bidi overrides and marks among them, which can make a dialog show another name) and
  // lone surrogates (which encodeURIComponent throws on) become _ in both forms.
  const shown = name.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "_");
  const ascii = shown.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(shown).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};
