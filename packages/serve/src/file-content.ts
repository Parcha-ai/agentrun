// A ready upload's bytes (GET /v2/files/{file_id}/content): what the backend in front of this server reads, with a server
// token, to check the files a run names before it admits the run. It is a pre-route (pre-routes.ts), unpublished: no
// client of the served document calls it, and a key made in the console, the console's page session and a server token
// sent for a person (AgentRun-Caller) are refused here, so the host's own token alone reads the bytes, and a proxy that
// serves its users the document's operations never hands them on. A client reads what a run wrote
// under /runs/{run_id}/files.
//
// The file is the caller's as GET /v2/files/{file_id} reads it: in a request's workspace (workspace-scope.ts) only that
// workspace's, another's reading as missing. Only a ready file has bytes to read; a pending one is missing here. The
// bytes are streamed from the upload a piece at a time (uploads.ts content), never more than the file's `size_bytes`,
// which the answer's Content-Length names: an answer that ends short of it was cut, and its reader can tell.
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { ApiError } from "./errors.js";
import type { UploadStore } from "./uploads.js";

/** Its path as sent, its file id the one group. */
export const FILE_CONTENT = /^\/v2\/files\/([^/]+)\/content$/;

/** What opened the request: the host's server token (AGENTRUN_TOKENS, naming no person); the same token sent for a
 *  person (AgentRun-Caller), the console's page session or a key made in the console (each opens what a token opens
 *  elsewhere, never this); a credential this server does not take; or none. */
export type ContentOpener = "token" | "person" | "session" | "key" | "wrong" | "none";

/** Answers GET (and HEAD) on `raw` (FILE_CONTENT's path) for `opener`, from the uploads `uploads` finds now. */
export async function answerFileContent(req: IncomingMessage, res: ServerResponse, raw: string, opener: ContentOpener, uploads: () => Promise<UploadStore>): Promise<void> {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") throw new ApiError("method_not_allowed", `${method} is not a method of ${raw}`, {}, { allow: "GET, HEAD" });
  if (opener === "none" || opener === "wrong") throw new ApiError("unauthenticated", "this address needs Authorization: Bearer <a server token (AGENTRUN_TOKENS)>", {}, { "www-authenticate": "Bearer" });
  if (opener === "key" || opener === "session") throw new ApiError("forbidden", "a file's bytes are read here with a server token (AGENTRUN_TOKENS) alone, never a key made in the console or the console's session");
  if (opener === "person") throw new ApiError("forbidden", "a file's bytes are read here by the host's server token alone, never one sent for a person (AgentRun-Caller)");
  const id = FILE_CONTENT.exec(raw)?.[1] ?? "";
  const kept = await uploads();
  const file = await kept.get(id);
  // A pending file has no bytes yet: missing here, as another workspace's and an unknown id are.
  if (!file || file.status !== "ready") throw new ApiError("not_found", `no ready file ${id}: GET /v2/files/${id} says whether it is ready`);
  const bytes = await kept.content(file);
  if (!bytes) throw new ApiError("not_found", `the file ${id}'s bytes are gone`);
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(file.size_bytes), "cache-control": "no-store", "x-content-type-options": "nosniff" });
  if (method === "HEAD") {
    bytes.destroy();
    return void res.end();
  }
  await pipeline(bytes, res);
}
