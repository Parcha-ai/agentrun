// File replies shared by the console, its local share preview and the public share host.
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, sep } from "node:path";
import { ApiError } from "./errors.js";
import { servePath } from "./serve-file.js";

// img-src names Google's favicon service and the four hosts it redirects to: the console's Keys page shows a provider's
// icon from it (apps/console/src/components/ProviderIcon.tsx), sent with no referrer. `blob:` is the page's own object
// URLs: a workflow run's page images, which the console reads with its client and draws from the bytes
// (packages/workflow-ui/src/components/NodeDrawer.tsx RunImage). frame-src: this origin's pages (a run's own HTML runs
// in artifact-frame.html, sandboxed) and the page's own object URLs: a run's PDF, read from its route and typed
// application/pdf by the console whatever the route said (ArtifactView.tsx PdfView), so the browser's PDF viewer shows it and
// it never reads as a page. Everything else is this origin's.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https://www.google.com https://t0.gstatic.com https://t1.gstatic.com https://t2.gstatic.com https://t3.gstatic.com; frame-src 'self' blob:; base-uri 'none'; form-action https://github.com; frame-ancestors 'none'";
export const SECURITY = { "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
/** The share page's CSP (share.html at /share/<run>): this origin's scripts, styles, data and images, and nothing from
 *  anywhere else. It is the page a share host serves, under the same policy; no favicon host, so a URL in a run's answer
 *  can never make a third party fetch anything. */
export const SHARE_PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const HTML = "text/html; charset=utf-8";

/** The console's build, beside the server. */
export const CONSOLE_DIR = servePath("dist/console/");
/** The kinds of file Vite builds the console into; any other is not served. */
const CONSOLE_TYPES: Record<string, string> = { ".html": HTML, ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".woff": "font/woff" };
/** A segment of an asset's path as sent: no dot segment, no hidden file, no percent-encoding, no separator. */
const CONSOLE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export function send(req: IncomingMessage, res: ServerResponse, status: number, type: string, body: Buffer | string, headers: Record<string, string> = {}): void {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  res.writeHead(status, { ...SECURITY, "content-type": type, "content-length": bytes.length, ...headers });
  res.end(req.method === "HEAD" ? undefined : bytes);
}

export const refuse = (req: IncomingMessage, res: ServerResponse, error: ApiError) =>
  send(req, res, error.status, "application/json", JSON.stringify(error.body(String(res.getHeader("x-request-id") ?? ""))), error.headers);

const missingFile = (req: IncomingMessage, res: ServerResponse, raw: string) =>
  refuse(req, res, new ApiError("not_found", `no file ${raw} in the console`));

/** A file of the console: a known type inside `dir`, read through no link that leaves it. Vite's hashed assets are cached
 *  for a year; index.html is no-store. `hosted`: answer headers of its own (a CSP), and for a share host the page's text
 *  rewritten. */
export async function file(req: IncomingMessage, res: ServerResponse, raw: string, dir: string, rel: string, status = 200, hosted?: { headers: Record<string, string>; rewrite?: (text: string) => string }): Promise<void> {
  const type = CONSOLE_TYPES[extname(rel).toLowerCase()];
  if (!type || !rel.split("/").every((segment) => CONSOLE_SEGMENT.test(segment))) return missingFile(req, res, raw);
  const [root, real] = await Promise.all([realpath(dir).catch(() => null), realpath(join(dir, rel)).catch(() => null)]);
  if (!root || !real) {
    // A refusal (a wrong link token) stays a refusal on a server without its console: only a plain miss is a 404.
    return rel === "index.html" ? send(req, res, status === 200 ? 404 : status, "text/plain; charset=utf-8", "This server was built without its console: run pnpm install --frozen-lockfile && pnpm run build at the repository's root, which builds the console first, then start the server again.\n") : missingFile(req, res, raw);
  }
  if (!real.startsWith(root + sep) || !(await stat(real)).isFile()) return missingFile(req, res, raw);
  const bytes = await readFile(real);
  send(req, res, status, type, hosted?.rewrite ? hosted.rewrite(bytes.toString("utf8")) : bytes, { "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-store", ...hosted?.headers });
}

/** A share host's pages' CSP (share-host.ts): the local preview's, so a public page, as the owner's preview of it, makes no
 *  outbound fetch (a graph's image URL among them). */
export const SHARE_HOST_CSP = SHARE_PAGE_CSP;
const HOSTED = { "content-security-policy": SHARE_HOST_CSP, "x-robots-tag": "noindex" };
/** The page's asset URLs as Vite writes them with base "./" (`./assets/x`), moved under the share host's /r/_assets/: the
 *  page answers at /r/<id> and /r/<id>/, where a relative URL would land elsewhere. */
const hostedAssets = (text: string) => text.replace(/(\s(?:src|href)=["'])\.\/assets\//g, "$1/r/_assets/");
/** A share host's page for a share (the console's share.html), its asset URLs under /r/_assets/, under SHARE_HOST_CSP.
 *  `status`: 410 for a deleted share and 404 for none, where the page's own read of the bundle says why. */
export const sendHostedSharePage = (req: IncomingMessage, res: ServerResponse, dir: string | undefined, status = 200) => file(req, res, "/r/<id>", dir ?? CONSOLE_DIR, "share.html", status, { headers: HOSTED, rewrite: hostedAssets });
/** A share host's asset at /r/_assets/`rel`: the console's assets/`rel`, the same rules as /assets/. */
export const sendHostedAsset = (req: IncomingMessage, res: ServerResponse, raw: string, dir: string | undefined, rel: string) =>
  rel.toLowerCase().endsWith(".html") ? missingFile(req, res, raw) : file(req, res, raw, dir ?? CONSOLE_DIR, `assets/${rel}`, 200, { headers: HOSTED });
