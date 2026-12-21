import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { decodeRouteParam } from "../http-request.js";
import type { ApiKeys } from "../api-keys.js";
import { ApiError } from "../errors.js";
import type { HarnessCapability } from "../harness.js";
import type { HarnessKeysOverStore } from "../harness-keys.js";
import { KEY_REFUSALS_KEY, keyRefusalsOf } from "../key-refusals.js";
import { byConsoleSession, byOwnerSession } from "../page.js";
import type { ToolKeysOverStore } from "../tool-keys-store.js";
import type { Json } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

interface KeyDeps {
  apiKeys: Pick<ApiKeys, "list" | "create" | "revoke">;
  apiKeysRefused(): Promise<string | undefined>;
  keyIdFor(req: IncomingMessage): string | undefined;
  tokenIdFor(req: IncomingMessage): string | undefined;
  toolKeys: Pick<ToolKeysOverStore, "view" | "check" | "save" | "remove">;
  harnessKeys: Pick<HarnessKeysOverStore, "list" | "recipe" | "held" | "save" | "remove">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  getOffers(): HarnessCapability[];
  readSetting(key: typeof KEY_REFUSALS_KEY): Promise<unknown>;
  checkFetch(id: string): Promise<typeof fetch | undefined>;
  signal: AbortSignal;
  keysChanged(): Promise<void>;
  relist(): Promise<void>;
  probe(why: "harness-key"): Promise<void>;
}

function empty(res: ServerResponse) {
  return void res.writeHead(204, { "cache-control": "no-store" }).end();
}

export function keyRoutes({
  apiKeys, apiKeysRefused, keyIdFor, tokenIdFor,
  toolKeys, harnessKeys, bodyOf, getOffers, readSetting, checkFetch, signal, keysChanged, relist, probe,
}: KeyDeps) {
  /** After a harness key is saved or removed (harness-keys.ts): the listings built again, cut of it, and the offers probed
   *  again, as a recipe is offered once every key it runs on is saved here (harnessKeysSavedHere). No environment changes. */
  const harnessKeysChanged = async () => {
    await relist();
    await probe("harness-key");
  };

  // A server that began to close stores nothing: it may have released its lock, and another server may hold this
  // directory and its keys by now.
  function checkOpen() {
    if (signal.aborted) throw new ApiError("unavailable", "The server is shutting down: the key was not saved.");
  }

  async function listToolKeys(res: ServerResponse) {
    // The offers the server holds, not capabilities': a model key's row names the harnesses its key would run too.
    // With what runs last heard each model key's provider say of it (key-refusals.ts), from its one store row.
    return send(res, 200, toolKeys.view(getOffers(), keyRefusalsOf(await readSetting(KEY_REFUSALS_KEY))));
  }

  async function saveToolKey(req: IncomingMessage, res: ServerResponse, id: string) {
    // Never through `idempotent`: its record keeps the body, and this body is the values. Checked against its
    // provider before it is kept: a key the provider refuses is 422, and nothing is kept.
    const body = await bodyOf(req);
    const check = await toolKeys.check(id, body, checkFetch, signal);
    checkOpen();
    await toolKeys.save(id, body, check);
    await keysChanged();
    return empty(res);
  }

  async function deleteToolKey(res: ServerResponse, id: string) {
    await toolKeys.remove(id);
    await keysChanged();
    return empty(res);
  }

  function listHarnessKeys(res: ServerResponse) {
    return send(res, 200, harnessKeys.list());
  }

  // Never through `idempotent`: its record keeps the body, and this body is the value. The owner's session alone (the
  // dispatch's secret-write check, harness-keys.ts registerSecretWrite), for a recipe this server names and a key it
  // runs on; the next claim of a run on that harness opens it, with no restart. Then the listings are built again, cut
  // of it, and the harness offers probed again: whether the recipe is offered turns on its keys being saved.
  async function saveHarnessKey(req: IncomingMessage, res: ServerResponse, id: string, second: string) {
    const recipe = harnessKeys.recipe(id);
    const body = await bodyOf(req);
    checkOpen();
    await harnessKeys.save(recipe, decodeRouteParam(second, "saveHarnessKey"), body);
    await harnessKeysChanged();
    return empty(res);
  }

  // A recipe this server names, or an id whose recipe it no longer names that still has keys kept: removed all the same.
  async function deleteHarnessKey(res: ServerResponse, id: string, second: string) {
    await harnessKeys.remove(harnessKeys.held(id), decodeRouteParam(second, "deleteHarnessKey"));
    await harnessKeysChanged();
    return empty(res);
  }

  function getCaller(req: IncomingMessage, res: ServerResponse) {
    // caller/1: who opened this request, from the credential the gate above took, on every request and kept nowhere.
    // A page session first (page.ts put the server's token on its request); then a key made in the console; then a
    // server token, by the id its configuration gave it (AGENTRUN_TOKENS, else `default`), never anything of its
    // bytes. The workspace is the one the request acts in, which the gate took from its header (workspace-scope.ts):
    // never the raw header, which the gate refused already when it is no workspace's.
    const scoped = workspaceNow();
    const workspace = scoped === undefined ? null : { id: scoped, name: scoped };
    const fresh = { "cache-control": "no-store" };
    if (byOwnerSession(req) || byConsoleSession(req)) return send(res, 200, { kind: "session", key: null, workspace }, fresh);
    const keyId = keyIdFor(req);
    if (keyId !== undefined) {
      const name = apiKeys.list().keys.find((held) => held.id === keyId)?.name;
      return send(res, 200, { kind: "workspace_key", key: name === undefined ? null : { id: keyId, name }, workspace }, fresh);
    }
    const tokenId = tokenIdFor(req);
    return send(res, 200, { kind: "server_token", key: tokenId === undefined ? null : { id: tokenId, name: tokenId }, workspace }, fresh);
  }

  async function revokeCaller(req: IncomingMessage, res: ServerResponse) {
    // caller/1's revoke: the credential this request carries opens nothing from now on, as its owner's revoke in the
    // console (revokeApiKey) makes it; the next request with it is 401. Only a key made in the console is revoked so:
    // a page session ends when its person signs out, and a server token is set where the server is started. Either
    // is refused in words, nothing changed.
    if (byOwnerSession(req) || byConsoleSession(req)) throw new ApiError("forbidden", "A signed-in session is not revoked here: sign out to end it. DELETE /caller revokes an API key, sent as the request's bearer.");
    const keyId = keyIdFor(req);
    if (keyId === undefined) throw new ApiError("key_set_by_server", "This request carries the server's own token (AGENTRUN_TOKEN or AGENTRUN_TOKENS), which is not revoked here: change it where the server is started.");
    await apiKeys.revoke(keyId);
    return empty(res);
  }

  async function listApiKeys(res: ServerResponse) {
    return send(res, 200, apiKeys.list(await apiKeysRefused()));
  }

  async function createApiKey(req: IncomingMessage, res: ServerResponse) {
    // A secret write: the dispatch's one check let only the owner's session this far (api-keys.ts). Never through
    // `idempotent`, whose record would keep the answer, and the answer holds the key. Refused, in words, where the
    // server is one person's (apiKeysRefused), asked in the create's own turn.
    return send(res, 201, await apiKeys.create(await bodyOf(req), apiKeysRefused));
  }

  async function revokeApiKey(res: ServerResponse, id: string) {
    await apiKeys.revoke(id);
    return empty(res);
  }

  return {
    listToolKeys, saveToolKey, deleteToolKey, listHarnessKeys, saveHarnessKey, deleteHarnessKey,
    getCaller, revokeCaller, listApiKeys, createApiKey, revokeApiKey,
  };
}
