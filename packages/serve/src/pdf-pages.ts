// pdf_pages: a document's first pages as PNG files in the run's work directory, and its text, for a workflow's call node
// `via: "tool"`. The document is a file name under the server's documents directory (`--documents`,
// AGENTRUN_SERVE_DOCUMENTS) or the run's work directory, read through the run's Workspace (which follows no link). Pages
// are drawn by poppler's pdftoppm in a scratch folder of this server's, then written through the run's Workspace to
// `pages/<stem>/<dpi>/<n>.png`, the stem the document's own (pagesStem), at the asked dpi lowered so a page's long side
// stays within MAX_PAGE_PX (Jev's image limit); the dpi used is in the answer and the path, so a draw at another dpi
// never replaces an image an earlier receipt points to. A PNG or JPEG passes through as its one page, scaled down with
// ffmpeg when a side is over the cap. The image refs it answers are work-relative, the form a decision node's `images`
// takes.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { helperEnv } from "./helper-env.js";
import { pdfWorkPath } from "./pdf-pages-path.js";
import { isWorkspaceError, READ_MAX, type Workspace, workspaceAt } from "./workspace/index.js";

export { PDF_PAGES_TOOL } from "./pdf-pages-path.js";
/** The read-only directory a run's documents are read from: the server's `--documents`. */
export const DOCUMENTS_ENV = "AGENTRUN_SERVE_DOCUMENTS";
const TEXT_CAP = 20_000;
const MAX_PAGES = 50;
/** The longest side a drawn page may have, in pixels: Jev's image limit (1568 per side; 1569 is refused). */
export const MAX_PAGE_PX = 1568;
// Each helper starts with helperEnv(): PATH, the locale and TMPDIR, never the server's secrets (helper-env.ts).
const run = promisify(execFile);

/** `dpi`: the dpi the pages were drawn at (at most the asked one); null for an image that passed through. */
export type PdfPages = { name: string; pageCount: number; dpi: number | null; pages: { page: number; image: string }[]; text: string };
/** PdfPages as JSON Schema, served as pdf_pages's `output_schema` in capabilities.tools (tools.ts): open, so a field added
 *  here later never fails a call node's `out` made from it. */
export const PDF_PAGES_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: "object",
  required: ["name", "pageCount", "dpi", "pages", "text"],
  properties: {
    name: { type: "string" },
    pageCount: { type: "integer" },
    dpi: { type: ["number", "null"] },
    pages: { type: "array", items: { type: "object", required: ["page", "image"], properties: { page: { type: "integer" }, image: { type: "string" } } } },
    text: { type: "string" },
  },
});

/** The bounds and defaults of pdf_pages's two numbers: what `drawn` checks and what its `input_schema` serves, one
 *  constant each, so the two never differ. */
const MAX_PAGES_ARG = Object.freeze({ type: "integer", minimum: 1, maximum: MAX_PAGES, default: 3, description: "How many pages to draw, from the first." });
const DPI_ARG = Object.freeze({ type: "integer", minimum: 36, maximum: 300, default: 110, description: "The resolution to draw at, lowered so a page's long side is at most 1568 px." });
/** What a call node gives pdf_pages (its `args`), as JSON Schema, served as pdf_pages's `input_schema` in
 *  capabilities.tools (tools.ts): the bounds `drawn` checks, from the same constants. */
export const PDF_PAGES_INPUT_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: "object",
  required: ["path"],
  properties: {
    path: { type: "string", pattern: "\\S", description: "The document: a path in the run's work directory (an attached file is inputs/<name>) or the server's documents." },
    maxPages: MAX_PAGES_ARG,
    dpi: DPI_ARG,
  },
});

/** Where pdf_pages reads and draws: the run's Workspace, the server's documents directory when it has one. */
export type PdfWhere = { work: Workspace; documents?: string | undefined; signal?: AbortSignal };

const inside = (base: string, path: string) => {
  const rel = relative(base, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
};

/** `path` under `base`, symlinks resolved, or undefined when it is not a file there. */
async function confined(base: string, path: string): Promise<string | undefined> {
  const root = await realpath(base).catch(() => undefined);
  if (!root) return undefined;
  const asked = resolve(root, path);
  if (!inside(root, asked)) return undefined;
  const real = await realpath(asked).catch(() => undefined);
  if (!real || !inside(root, real)) return undefined;
  return (await stat(real)).isFile() ? real : undefined;
}

/** A document found: which of the two holds it, its path below that one, its name, and its bytes' place on this
 *  server (the documents' own file, or a scratch copy of the run's). */
type Located = { base: "documents" | "work"; rel: string; name: string; file: string };

/** Where a document named `path` is, the documents directory first (links resolved, never outside it), then the run's
 *  work directory through its Workspace (no link followed), copied into `scratch` to be drawn from. */
async function locate(path: unknown, where: PdfWhere, scratch: string): Promise<Located> {
  if (typeof path !== "string" || !path.trim()) throw new Error("pdf_pages: path is a file name");
  if (isAbsolute(path)) throw new Error(`pdf_pages: path ${path} is absolute; name a file under the documents or the run's work directory`);
  if (where.documents) {
    const found = await confined(where.documents, path);
    if (found) return { base: "documents", rel: relative(await realpath(where.documents), found).split(sep).join("/"), name: basename(found), file: found };
  }
  const rel = pdfWorkPath(path);
  const bytes = rel === undefined ? undefined : await where.work.read(rel, where.signal ? { signal: where.signal } : undefined).catch((error: unknown) => {
    if (isWorkspaceError(error, "TOO_LARGE")) throw new Error(`pdf_pages: ${path} is over ${READ_MAX} bytes`);
    if (isWorkspaceError(error) && error.code !== "UNAVAILABLE" && error.code !== "TIMEOUT") return undefined;
    throw error;
  });
  if (rel === undefined || bytes === undefined) throw new Error(`pdf_pages: no file ${path} under the documents${where.documents ? "" : " (this server has no --documents)"} or the run's work directory`);
  const name = posix.basename(rel);
  const file = join(scratch, `document${extname(name).toLowerCase()}`);
  await writeFile(file, bytes);
  return { base: "work", rel, name, file };
}

/** The one directory name a document's pages are drawn under, in `work/pages/`: its path below the documents (or work)
 *  directory without the extension, each run of other characters than letters, digits, `.`, `_` and `-` (a `/` too)
 *  made `_`, cut to its last 48 characters with no leading dot, then `-` and 12 hex characters of the sha256 of which
 *  directory and that path. So two documents of one file name in different folders never share a page, the same file
 *  always draws under the same name (through a link too), and the name is never a separator, `.` or `..`. */
export function pagesStem({ base, rel }: Pick<Located, "base" | "rel">): string {
  const path = rel.split(sep).join("/");
  const readable = path.slice(0, path.length - extname(path).length).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-48).replace(/^\.+/, "") || "doc";
  return `${readable}-${createHash("sha256").update(`${base}:${path}`).digest("hex").slice(0, 12)}`;
}

/** `value`, an integer within `arg`'s bounds, or `arg`'s default where it is absent. */
const integer = (value: unknown, arg: { minimum: number; maximum: number; default: number }, name: string) => {
  if (value === undefined || value === null) return arg.default;
  if (typeof value !== "number" || !Number.isInteger(value) || value < arg.minimum || value > arg.maximum) throw new Error(`pdf_pages: ${name} is an integer from ${arg.minimum} to ${arg.maximum}`);
  return value;
};

/** The pages and text of the document `args.path`, drawn in a scratch folder and written through the run's Workspace. */
export async function pdfPages(args: Record<string, unknown>, where: PdfWhere): Promise<PdfPages> {
  const scratch = await mkdtemp(join(tmpdir(), "agentrun-pdf-pages-"));
  try {
    return await drawn(args, where, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function drawn(args: Record<string, unknown>, where: PdfWhere, scratch: string): Promise<PdfPages> {
  const located = await locate(args.path, where, scratch);
  const { file, name } = located;
  const maxPages = integer(args.maxPages, MAX_PAGES_ARG, "maxPages");
  const dpi = integer(args.dpi, DPI_ARG, "dpi");
  const ext = extname(name).toLowerCase();
  const stem = pagesStem(located);
  const signal = where.signal;
  if ([".png", ".jpg", ".jpeg"].includes(ext)) {
    const out = `1${ext === ".png" ? ".png" : ".jpg"}`;
    const { imageDimensions } = await import("@parcha/agentrun-dsl");
    const bytes = new Uint8Array(await readFile(file));
    const size = imageDimensions(bytes);
    let page = bytes;
    if (size && Math.max(size.width, size.height) > MAX_PAGE_PX) {
      const scale = size.width >= size.height ? `${MAX_PAGE_PX}:-2` : `-2:${MAX_PAGE_PX}`;
      const scaled = join(scratch, `scaled${ext === ".png" ? ".png" : ".jpg"}`);
      await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-vf", `scale=${scale}`, "-frames:v", "1", scaled], { signal, maxBuffer: 1 << 20, env: helperEnv() }).catch((error: Error) => {
        throw error.name === "AbortError" ? error : new Error(`pdf_pages: ${name} is ${size.width}x${size.height}, over ${MAX_PAGE_PX} px on a side, and ffmpeg did not scale it: ${hostless(error, located, scratch)}`);
      });
      page = new Uint8Array(await readFile(scaled));
    }
    // A call cut (its deadline, a sibling's failure, the run's stop) writes nothing into work/.
    signal?.throwIfAborted();
    await where.work.write(`pages/${stem}/${out}`, page);
    return { name, pageCount: 1, dpi: null, pages: [{ page: 1, image: `pages/${stem}/${out}` }], text: "" };
  }
  const info = await run("pdfinfo", [file], { signal, maxBuffer: 1 << 20, env: helperEnv() }).catch((error: Error) => {
    throw error.name === "AbortError" ? error : new Error(`pdf_pages: ${name} is not a PDF poppler reads: ${hostless(error, located, scratch)}`);
  });
  const pageCount = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1] ?? 0);
  const last = Math.min(maxPages, Math.max(pageCount, 1));
  // The largest side of the pages drawn, in points (1/72 in), and the dpi that keeps it within MAX_PAGE_PX.
  const sizes = await run("pdfinfo", ["-f", "1", "-l", String(last), file], { signal, maxBuffer: 1 << 20, env: helperEnv() }).then((r) => r.stdout, () => info.stdout);
  const points = Math.max(0, ...[...sizes.matchAll(/size:\s+([\d.]+) x ([\d.]+) pts/g)].flatMap((m) => [Number(m[1]), Number(m[2])]));
  // Two pixels short of the cap: pdftoppm rounds a page's size up.
  const used = points > 0 ? Math.max(1, Math.min(dpi, Math.floor(((MAX_PAGE_PX - 2) * 72) / points))) : dpi;
  // pdftoppm pads its page numbers to the document's page count: drawn apart, then named by page.
  const out = await mkdtemp(join(scratch, "draw-"));
  await run("pdftoppm", ["-png", "-r", String(used), "-f", "1", "-l", String(last), file, join(out, "p")], { signal, maxBuffer: 1 << 20, env: helperEnv() }).catch((error: Error) => {
    throw error.name === "AbortError" ? error : new Error(`pdf_pages: pdftoppm did not draw ${name}: ${hostless(error, located, scratch)}`);
  });
  const pngs = (await readdir(out)).filter((f) => /^p-\d+\.png$/.test(f)).map((f) => ({ f, page: Number(/(\d+)\.png$/.exec(f)![1]) })).sort((a, b) => a.page - b.page);
  const pages: PdfPages["pages"] = [];
  for (const { f, page } of pngs) {
    const drawn = await readFile(join(out, f));
    // A call cut (its deadline, a sibling's failure, the run's stop) stops before its next page: a read abandoned or
    // retried never goes on drawing into work/ beside its retry. A page whose write was under way still lands, and the
    // pages written stay; a retry draws the same pages, at the same paths, over them.
    signal?.throwIfAborted();
    await where.work.write(`pages/${stem}/${used}/${page}.png`, drawn);
    pages.push({ page, image: `pages/${stem}/${used}/${page}.png` });
  }
  const { stdout } = await run("pdftotext", ["-l", String(last), "-enc", "UTF-8", file, "-"], { signal, maxBuffer: 16 << 20, env: helperEnv() }).catch((error: Error) => {
    throw error.name === "AbortError" ? error : new Error(`pdf_pages: pdftotext did not read ${name}: ${hostless(error, located, scratch)}`);
  });
  const text = stdout.length > TEXT_CAP ? `${stdout.slice(0, TEXT_CAP - 1)}…` : stdout;
  return { name, pageCount, dpi: used, pages, text };
}

/** A helper program's failure, its first line, with no place on this server in it: the document's bytes (a scratch copy, or
 *  the documents' own file) named by its path in the run or the documents (inputs/x.pdf), and the scratch folder as
 *  `scratch`. It reaches the run's output (a call's error, a map's unreadable row), which never names a host path. */
function hostless(error: Error, { file, rel }: Located, scratch: string): string {
  // Replaced before the line is cut: a file name may hold a line break, which would cut the place before it is replaced.
  return String(error.message).split(file).join(rel).split(scratch).join("scratch").split("\n")[0];
}

/** At most `limit` bytes of `file` from its start, read once: a file that grows while it is read is never read past them.
 *  `file` is a path already resolved and checked (confined): opened without following a link, so one swapped in for it
 *  after the check is refused (ELOOP), never read. */
export async function readCapped(file: string, limit: number): Promise<Uint8Array> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < limit) {
      const { bytesRead, buffer } = await handle.read({ buffer: Buffer.alloc(Math.min(1 << 20, limit - total)) });
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  } finally {
    await handle.close();
  }
}

/** `bytes` written into the run's folder at `rel` where nothing is there yet (writeNew; write on a Workspace without it).
 *  A path the run's folder already holds something at (a folder, a file the run wrote since it was read) is left as it
 *  is: the decision still has its image, and only the copy is not made. A disk that fails (UNAVAILABLE, TIMEOUT) fails
 *  the load, as a read from it does. */
async function keptAt(work: Workspace, rel: string, bytes: Uint8Array): Promise<void> {
  try {
    if (work.writeNew) await work.writeNew(rel, bytes);
    else await work.write(rel, bytes);
  } catch (error) {
    if (!isWorkspaceError(error) || error.code === "UNAVAILABLE" || error.code === "TIMEOUT") throw error;
  }
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const MAX_IMAGE_BYTES = 16 << 20;

/** A decision node's image by its ref, a relative path found as pdf_pages finds a document, in the other order: the run's
 *  work directory first (a page pdf_pages drew, a file under inputs/), read through the run's Workspace (the run's process
 *  still hands its folder's path), then the server's documents directory (`documents`, --documents), read-only, links
 *  resolved and never outside it (confined). Neither root is left by a `..` or a link.
 *  `keep`: an image read from the documents directory is also kept in the run's work directory at its ref, so the run's
 *  files hold every image a decision saw: a run's graph links each by its ref as one of the run's files (graph-view.ts),
 *  which GET /runs/{id}/files serves from the run's folder alone. It never replaces what the run's folder holds there. */
export const imageLoader = (given: Workspace | string, documents?: string, options: { keep?: boolean } = {}) => async (ref: string): Promise<{ bytes: Uint8Array; mime: string }> => {
  const work = workspaceAt(given);
  const mime = IMAGE_TYPES[extname(String(ref)).toLowerCase()];
  if (!mime) throw new Error(`the image ${ref} is not a PNG, JPEG, WebP or GIF file`);
  const named = typeof ref === "string" && !isAbsolute(ref);
  const rel = named ? pdfWorkPath(ref) : undefined;
  // One byte past the cap tells a file over it from one at it.
  const bytes = rel === undefined ? undefined : await work.read(rel, { length: MAX_IMAGE_BYTES + 1 }).catch((error: unknown) => {
    if (isWorkspaceError(error) && error.code !== "UNAVAILABLE" && error.code !== "TIMEOUT") return undefined;
    throw error;
  });
  if (bytes !== undefined) {
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`the image ${ref} is over 16 MiB`);
    return { bytes, mime };
  }
  const found = named && documents ? await confined(documents, ref) : undefined;
  if (found !== undefined) {
    const read = await readCapped(found, MAX_IMAGE_BYTES + 1);
    if (read.length > MAX_IMAGE_BYTES) throw new Error(`the image ${ref} is over 16 MiB`);
    if (options.keep && rel !== undefined) await keptAt(work, rel, read);
    return { bytes: read, mime };
  }
  if (rel === undefined) throw new Error(`the image ${ref} is not a path under the run's work directory${documents ? " or the documents directory" : ""}`);
  throw new Error(`the run's work directory has no file ${ref}${documents ? ", nor has the documents directory" : ""}`);
};
