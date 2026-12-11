// The type a file is served as, by its extension: a run's files, a home's, and an upload whose reservation names none.
import { extname } from "node:path";

/** A Map, so only its own extensions resolve: an object's would also give its prototype's (`.constructor`, `.__proto__`). */
const TYPES: ReadonlyMap<string, string> = new Map(Object.entries({
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json", jsonl: "application/x-ndjson",
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
  mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", glb: "model/gltf-binary",
}));
/** The known types a file is always a download as: a PDF, and a 3D model (binary glTF), which no page plays. */
const DOWNLOAD_TYPES: ReadonlySet<string> = new Set(["application/pdf", "model/gltf-binary"]);
/** The types a file is served as in the page (every known type but DOWNLOAD_TYPES); any other is a download. */
export const INLINE_TYPES: ReadonlySet<string> = new Set([...TYPES.values()].filter((type) => !DOWNLOAD_TYPES.has(type)));
/** The type of a file at `path`, by its extension; undefined for one the table does not know. */
export const typeOf = (path: string): string | undefined => TYPES.get(extname(path).slice(1).toLowerCase());
/** The usual extension of a file of `type` (the first the table lists for it, so jpg for image/jpeg); undefined for one it does not serve. */
export const extensionOf = (type: string): string | undefined => [...TYPES].find(([, served]) => served === type)?.[0];
