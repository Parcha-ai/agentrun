import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "../errors.js";
import type { HarnessCapability } from "../harness.js";
import type { HarnessKeysOverStore } from "../harness-keys.js";
import { KEY_REFUSALS_KEY, keyRefusalsOf } from "../key-refusals.js";
import type { ToolKeysOverStore } from "../tool-keys-store.js";
import type { Json } from "../validate.js";

interface KeyDeps {
  toolKeys: Pick<ToolKeysOverStore, "view" | "check" | "save" | "remove">;
  harnessKeys: Pick<HarnessKeysOverStore, "list" | "recipe" | "held" | "save" | "remove">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown): void;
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
  toolKeys, harnessKeys, bodyOf, send, getOffers, readSetting, checkFetch, signal, keysChanged, relist, probe,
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
    await harnessKeys.save(recipe, decodeURIComponent(second), body);
    await harnessKeysChanged();
    return empty(res);
  }

  // A recipe this server names, or an id whose recipe it no longer names that still has keys kept: removed all the same.
  async function deleteHarnessKey(res: ServerResponse, id: string, second: string) {
    await harnessKeys.remove(harnessKeys.held(id), decodeURIComponent(second));
    await harnessKeysChanged();
    return empty(res);
  }

  return { listToolKeys, saveToolKey, deleteToolKey, listHarnessKeys, saveHarnessKey, deleteHarnessKey };
}
