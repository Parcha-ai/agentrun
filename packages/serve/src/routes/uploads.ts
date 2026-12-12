import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "../errors.js";
import { isJson } from "../page.js";
import { logLine } from "../print.js";
import type { UploadedFile, UploadStore } from "../uploads.js";
import type { Json } from "../validate.js";
import { outsideWorkspace, workspaceNow } from "../workspace-scope.js";
import type { cursorOf, limitOf, nextCursor } from "./pagination.js";

/** The file records a scoped file list reads at once while it fills a page from every workspace's newest-first ids. */
const FILE_LIST_BATCH = 64;

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface UploadRouteDeps {
  uploadsHere(make?: boolean): Promise<UploadStore>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: () => Promise<Answer>): Promise<Answer>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
  readonly log: ((line: string) => void) | undefined;
  readonly limitOf: typeof limitOf;
  readonly cursorOf: typeof cursorOf;
  readonly nextCursor: typeof nextCursor;
}

export function uploadRoutes({ uploadsHere, bodyOf, idempotent, send, log, limitOf, cursorOf, nextCursor }: UploadRouteDeps) {
  /** The uploads index's first pass while it runs (UploadStore.index): one at a time. */
  let uploadsIndexing: Promise<void> | undefined;

  async function createFile(req: IncomingMessage, res: ServerResponse, url: URL) {
    // A `path` in the query, or a body that is not JSON: the file sent in one call, its bytes the body. Else the
    // contract's JSON reservation, its bytes sent after with PUT /files/{file_id}.
    const kept = await uploadsHere(true);
    if (url.searchParams.has("path") || !isJson(req)) {
      const received = await kept.take(url.searchParams, req.headers["content-type"], req);
      try {
        const answer = await idempotent(req, "/files", received.fingerprint, async () => ({ status: 201, body: await received.commit() }));
        return send(res, answer.status, answer.body, answer.headers);
      } finally {
        await received.discard();
      }
    }
    const body = await bodyOf(req);
    const answer = await idempotent(req, "/files", body, async () => ({ status: 201, body: await kept.reserve(body) }));
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function uploadFile(req: IncomingMessage, res: ServerResponse, id: string) {
    return send(res, 200, await (await uploadsHere()).receive(id, req));
  }

  async function listFiles(res: ServerResponse, url: URL) {
    const kept = await uploadsHere();
    // This server's own: its uploads, newest first, a page at a time, so an id is never lost with the answer that gave it.
    const limit = limitOf(url.searchParams.get("limit"));
    const offset = cursorOf(url.searchParams.get("cursor"));
    const workspace = workspaceNow();
    const readBatch = (ids: string[]) => Promise.all(ids.map((fileId) => kept.get(fileId)));
    if (workspace === undefined) {
      const ids = await kept.ids();
      const files = (await readBatch(ids.slice(offset, offset + limit))).filter((file) => file !== null);
      return send(res, 200, { files, next_cursor: nextCursor(offset + limit, ids.length) });
    }
    // A scoped request's: its workspace's files alone (get reads another's as none), counted from the newest before the
    // page is cut, so a page is never short of them and the cursor counts them alone. One read more says if one follows.
    // Its ids are its workspace's index where the store keeps a whole one (UploadStore.idsIn), else every file's, and the
    // index is then made once, in the background: once that pass has listed the index, the ids are the workspace's names
    // and the files the pass found unnamed. Records are read FILE_LIST_BATCH at a time in parallel (each may be a remote
    // read), taken in order.
    let indexed = await kept.idsIn?.(workspace);
    if (indexed === undefined && kept.index && !uploadsIndexing) {
      const index = kept.index.bind(kept);
      uploadsIndexing = outsideWorkspace(index)
        .then(() => void log?.(logLine("uploads_indexed", {})))
        .catch((error: Error) => void log?.(logLine("uploads_index_failed", { why: String(error?.message ?? error).slice(0, 300), level: "error" })))
        .finally(() => (uploadsIndexing = undefined));
      indexed = await kept.idsIn?.(workspace);
    }
    const ids = indexed ?? (await kept.ids());
    const files: UploadedFile[] = [];
    let skipped = 0;
    let more = false;
    for (let at = 0; at < ids.length && !more; at += FILE_LIST_BATCH) {
      for (const file of await readBatch(ids.slice(at, at + FILE_LIST_BATCH))) {
        if (!file) continue;
        if (skipped < offset) skipped += 1;
        else if (files.length < limit) files.push(file);
        else {
          more = true;
          break;
        }
      }
    }
    return send(res, 200, { files, next_cursor: more ? nextCursor(offset + limit, Infinity) : null });
  }

  async function getFile(res: ServerResponse, id: string) {
    const file = await (await uploadsHere()).get(id);
    if (!file) throw new ApiError("not_found", `no file ${id}: GET /v2/files lists the files this server keeps`);
    return send(res, 200, file);
  }

  async function deleteFile(res: ServerResponse, id: string) {
    await (await uploadsHere()).remove(id);
    return void res.writeHead(204, { "cache-control": "no-store" }).end();
  }

  return { createFile, uploadFile, listFiles, getFile, deleteFile };
}
