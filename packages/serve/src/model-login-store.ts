// EXPERIMENTAL: a reserved place on a workspace's own disk (workspace/workspace-disk.ts) where a host keeps one sealed model
// login per connection, as PUT, GET and DELETE /v2/workspace/disk/model-logins/{connection_id} take it (modelloginstore/1).
// A connection is the host's own, by the id a run names it by (RunCreate `model_access`, model-access.ts). The server
// never opens an object, never makes one and never hands one to a run: a run's login comes from the launch hook
// (`model_login`), sealed to the run's own process.
//
// Who: the server's own token, sent for no person (server.ts byHost), alone. A key made in the console, a page's session
// and a server token sent for a person (AgentRun-Caller) are 403 before the id, the body or the disk is read.
//
// Where: .model-logins/<SHA-256 of the connection id> at the disk's root. A folder of its own at the root, not one under
// wt/, repos/, desk/ or agents/, since those four are what panes, the server's mirrors and people write and the file
// routes serve. Its name starts with a dot, which the file routes refuse at any depth and every list leaves out; they
// refuse it by name too, however it is spelled (workspace-disk-files.ts), so it stays refused if that rule ever moves. An
// object is named by its id's hash: a connection id may hold dots and colons and differ by case alone, and a hash is one
// plain name on any disk.
//
// THE BYTES MUST BE CIPHERTEXT, AND BOUND BY THE HOST. The folder is kept from the API and a pane's /ws, not from
// everyone who mounts the disk: a run's mount token reaches the whole disk, and whoever holds the
// disk's account key (each runner does) can overwrite, delete or put back an older one. So the host seals the login
// under a key this server never holds, and names in the seal's authenticated data (AEAD associated data) the workspace,
// the person, the provider, the connection, its generation and its version, checked against the host's own record when
// it opens one: an object moved, swapped or replayed then fails to open or reads as out of date.
//
// Whole or not at all: a write is one object PUT, which the disk commits at once, so a reader sees the old object or the
// new one. (The disk's file API has no rename, so there is no temporary file to leave behind.) An object's version is the
// SHA-256 of its bytes, its ETag. If-Match on a write or a delete is read and applied in one turn per connection in this
// process; the disk offers no compare-and-swap, so two servers writing one connection at the same moment can both pass
// it, and a host with several writers keeps its own lease.
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ArchilRoutes } from "./archil-routes.js";
import { ApiError } from "./errors.js";
import { bytesOf } from "./http-body.js";
import { send } from "./http-reply.js";
import { CONNECTION_ID } from "./model-access.js";
import { registerNotSecretWrite } from "./secret-writes.js";
import { workspaceNow } from "./workspace-scope.js";
import { isWorkspaceError, type Workspace } from "./workspace/index.js";
import type { StoreTurn } from "./store-turn.js";
import { MODEL_LOGINS_FOLDER } from "./workspace/workspace-disk.js";

/** The largest sealed login a write takes (`limits.sealed_model_login_max_bytes`): a sealed credential file is a few KiB. */
export const SEALED_MODEL_LOGIN_MAX = 64 * 1024;
/** The refusal's `details.reason` for any caller but the server's own token sent for no person. */
export const MODEL_LOGIN_STORE_SERVER_TOKEN = "model_login_store_server_token";

registerNotSecretWrite("writeSealedModelLogin", "A sealed model login is ciphertext this server holds no key to, and only the server's own token, sent for no person, writes one.");
registerNotSecretWrite("deleteSealedModelLogin", "A sealed model login is ciphertext this server holds no key to, and only the server's own token, sent for no person, deletes one.");

export type ModelLoginOperation = "readSealedModelLogin" | "writeSealedModelLogin" | "deleteSealedModelLogin";

export interface ModelLoginStoreDeps {
  readonly archil: Pick<ArchilRoutes, "workspaceDiskFiles">;
  /** The server's own token, sent for no person (server.ts byHost). */
  byHost(req: IncomingMessage): boolean;
  /** A connection's turn on the store (store-turn.ts), so a write's If-Match is checked and written with no other
   *  server's write between. */
  readonly onStore: StoreTurn;
}

const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Whether If-Match `given` names `version` (undefined: no object there, which nothing names). Strong tags alone match, so a
 *  weak, unquoted or empty one names none and is refused, never taken as no condition. */
const names = (given: string, version: string | undefined): boolean =>
  version !== undefined && given.split(",").some((tag) => tag.trim() === "*" || tag.trim() === `"${version}"`);

export function modelLoginStore({ archil, byHost, onStore }: ModelLoginStoreDeps) {
  /** The last write or delete of each connection in flight here: the next starts after it, whatever it did. */
  const turns = new Map<string, Promise<unknown>>();
  async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = () => onStore(createHash("sha256").update(key).digest("hex"), work);
    const turn = (turns.get(key) ?? Promise.resolve()).then(next, next);
    turns.set(key, turn);
    try {
      return await turn;
    } finally {
      if (turns.get(key) === turn) turns.delete(key);
    }
  }

  const failed = (what: string, error: unknown): ApiError =>
    new ApiError("upstream_failed", `The workspace's disk did not ${what} the sealed model login: ${String((error as Error)?.message ?? error).slice(0, 300)}`);

  /** The object at `name`, or undefined when none is there. One larger than a write takes is none this route wrote. */
  async function held(folder: Workspace, name: string): Promise<Uint8Array | undefined> {
    let bytes: Uint8Array;
    try {
      bytes = await folder.read(name, { length: SEALED_MODEL_LOGIN_MAX + 1 });
    } catch (error) {
      if (isWorkspaceError(error, "NOT_FOUND")) return undefined;
      throw failed("read", error);
    }
    return bytes;
  }

  async function matched(req: IncomingMessage, folder: Workspace, name: string, absentIsFine: boolean): Promise<void> {
    const given = req.headers["if-match"];
    if (given === undefined) return;
    const bytes = await held(folder, name);
    const version = bytes && versionOf(bytes);
    if ((version === undefined && absentIsFine) || names(given, version)) return;
    throw new ApiError("precondition_failed", version === undefined ? "If-Match names a version, and this connection has no sealed model login." : "If-Match does not name the version of this connection's sealed model login that is there.", { details: { reason: "version_mismatch", version: version ?? null } });
  }

  return async function modelLoginRoute(req: IncomingMessage, res: ServerResponse, operation: ModelLoginOperation, connectionId: string): Promise<void> {
    if (!byHost(req)) throw new ApiError("forbidden", "Only this server's own token, sent for no person (no AgentRun-Caller), reads, writes or deletes a sealed model login.", { details: { reason: MODEL_LOGIN_STORE_SERVER_TOKEN } });
    if (!CONNECTION_ID.test(connectionId)) throw new ApiError("bad_request", "a connection id is 1 to 128 letters, digits, '.', '_', ':' or '-'");
    const bytes = operation === "writeSealedModelLogin" ? await bytesOf(req, SEALED_MODEL_LOGIN_MAX, "sealed_model_login_max_bytes") : undefined;
    if (bytes?.length === 0) throw new ApiError("bad_request", "the body is the sealed model login's bytes, and it is empty");
    const workspace = workspaceNow() ?? null;
    const folder = (await archil.workspaceDiskFiles(workspace))(MODEL_LOGINS_FOLDER);
    const name = createHash("sha256").update(connectionId).digest("hex");

    if (operation === "readSealedModelLogin") {
      const object = await held(folder, name);
      if (object === undefined) throw new ApiError("not_found", "this connection has no sealed model login", { details: { reason: "no_model_login" } });
      if (object.length === 0 || object.length > SEALED_MODEL_LOGIN_MAX) throw failed("read", "what is there is empty or over the size a write takes, so no write here made it. Write or delete it");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(object.length), etag: `"${versionOf(object)}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void res.end(req.method === "HEAD" ? undefined : object);
    }

    return inTurn(JSON.stringify([workspace, connectionId]), async () => {
      if (bytes !== undefined) {
        await matched(req, folder, name, false);
        await folder.write(name, bytes).catch((error: unknown) => { throw failed("take", error); });
        const version = versionOf(bytes);
        return send(res, 200, { connection_id: connectionId, version, size_bytes: bytes.length }, { etag: `"${version}"` });
      }
      await matched(req, folder, name, true);
      await folder.remove(name, { force: true }).catch((error: unknown) => { throw failed("remove", error); });
      res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void res.end();
    });
  };
}
