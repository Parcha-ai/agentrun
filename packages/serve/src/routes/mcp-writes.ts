import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { apiOnlyMcpSave, apiOnlyRefusal } from "../api-only.js";
import { isComposioKeyEnv } from "../composio-made.js";
import { COMPOSIO_PER_RUN, type ComposioControl, composioForget, composioNote, composioSave, composioTokenUser } from "../composio-preset.js";
import type { ComposioTriggers } from "../composio-triggers.js";
import { ApiError, type InputIssue, invalid } from "../errors.js";
import { MCP_SETTINGS_PAGE, signInCookie, startedHere } from "../mcp-oauth.js";
import { privateHostsRoute } from "../mcp-private-hosts.js";
import { ownOrigin, overHttps } from "../page.js";
import { nameOf as mcpNameOf } from "../mcp-probe.js";
import type { ComposioDropped, McpServersOverStore, SaveGuard } from "../mcp-servers-store.js";
import type { McpCredentialMark, Store } from "../store/index.js";
import { isObject, type Json } from "../validate.js";
import type { StoreTurn } from "../store-turn.js";
import { workspaceNow } from "../workspace-scope.js";

interface McpWriteDeps {
  readonly mcpServers: Pick<McpServersOverStore,
    "composioPreset" | "save" | "keyEnvOf" | "get" | "tokenStandsOn" | "tokenAccountOn" | "remove"
    | "callbackOrigin" | "oauthStart" | "oauthCallback" | "clientDocument" | "refresh" | "privateHosts" | "setPrivateHosts">;
  readonly composioTriggers: Pick<ComposioTriggers, "inTurnOf" | "inUse" | "deleting" | "rotate" | "forget">;
  readonly mcp: Pick<Store["mcp"], "server">;
  readonly stopping: Pick<AbortController, "signal">;
  readonly apiOnlyMcpOrigins: readonly string[];
  readonly workspaceMcpPublicHttps: boolean;
  apiOnly(): boolean | undefined;
  control(): ComposioControl;
  scopedOffApiOnlyOrigins(name: unknown): Promise<boolean>;
  refreshMcpMeta(): Promise<void>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  /** A turn on the store (store-turn.ts). */
  readonly onStore: StoreTurn;
}

export function mcpWriteRoutes({
  mcpServers, composioTriggers, mcp, stopping, apiOnlyMcpOrigins, workspaceMcpPublicHttps,
  apiOnly, control, scopedOffApiOnlyOrigins, refreshMcpMeta, bodyOf, onStore,
}: McpWriteDeps) {
  /** What a save refused while Composio triggers use the server says to do once they are gone (composio-triggers.ts inUse). */
  const SAVE_AFTER_TRIGGERS = "then save the server again";
  /** What a save over a preset server left at Composio (ComposioDropped), removed there with the key it was made with, in
   *  words; when that key doesn't open here, all of it said to remove by hand. */
  const composioLeft = async (name: string, dropped: ComposioDropped) =>
    "unusable" in dropped && (dropped.mcp || dropped.cleanup.remove.length) ? composioNote(name, dropped.cleanup, dropped.mcp ?? false, true)
      : await composioForget(control(), "key" in dropped ? dropped.key : "", dropped.mcp, name, stopping.signal, dropped.cleanup);
  // The Composio preset's saves, the saves of the servers it made, and the MCP servers' deletes, one at a time, Composio's
  // calls included: a delete never removes there an auth config or account that a save still at Composio reuses (it would
  // find no record of it yet), and a save never reuses one a delete is removing. A failure of one never stops the next.
  // Those of every server on the store: each takes the one turn there too (onStore).
  let composioLast: Promise<unknown> = Promise.resolve();
  const inComposioTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = () => onStore("composio", work);
    const turn = composioLast.then(next, next);
    composioLast = turn.catch(() => undefined);
    return turn;
  };

  const saveInUse = (id: string) => () => composioTriggers.inUse(id, SAVE_AFTER_TRIGGERS);

  async function saveMcpServer(req: IncomingMessage, res: ServerResponse, id: string, path: string, secretSeen: McpCredentialMark | undefined, byToken: boolean) {
    const body = await bodyOf(req);
    const preset = await mcpServers.composioPreset(id);
    // API-only, where this route is served only with the operator's MCP origins or a model gateway: a per_run server
    // at one of them alone, under a name no Composio preset has (api-only.ts apiOnlyMcpSave); in a workspace, also one
    // with headers or a bearer token, sealed in its own row; a server on the model gateway, which keeps no credential. Anything else is the refused route's own 404, before anything reaches the
    // address. The secret-write gate has already refused a credential outside a workspace, and a save over a server
    // the token did not save or (outside a workspace) one that seals a credential (403).
    if (apiOnly() && !apiOnlyMcpSave(body, preset, apiOnlyMcpOrigins, workspaceNow() !== undefined, workspaceMcpPublicHttps)) throw new ApiError("not_found", apiOnlyRefusal(`/v2${path}`));
    // A server that isn't a Composio preset's is saved at once, as ever: no save waits on another's listing.
    if (!preset) {
      const saved = await mcpServers.save(id, body, stopping.signal, secretSeen, undefined, undefined, undefined, undefined, byToken);
      await refreshMcpMeta();
      return send(res, 200, saved);
    }
    // A preset server's: listed as any save is, at once; then its write and cleanup in the Composio turn and its
    // project's. A save that moves it off Composio is refused while Composio triggers use it, in the delete's words;
    // else it removes there what its save made (the MCP server, then what no other saved server uses), as a delete
    // does, with the key it was saved with, and says so.
    const over: { dropped?: ComposioDropped; note?: Awaited<ReturnType<typeof composioLeft>> } = {};
    const guard: SaveGuard = {
      turn: (work) => inComposioTurn(async () => {
        const done = await composioTriggers.inTurnOf(id, work);
        if (over.dropped) over.note = await composioLeft(id, over.dropped);
        return done;
      }),
      inUse: saveInUse(id),
    };
    const saved = await mcpServers.save(id, body, stopping.signal, secretSeen, undefined, undefined, (left) => (over.dropped = left), guard, byToken);
    await refreshMcpMeta();
    return send(res, 200, over.note ? { ...saved, composio: over.note } : saved);
  }

  async function saveComposioServer(req: IncomingMessage, res: ServerResponse, id: string, secretSeen: McpCredentialMark | undefined, byToken: boolean) {
    // The name is checked before Composio is called: a refused name leaves nothing made there.
    mcpNameOf(id);
    const body = await bodyOf(req);
    // A workspace's Composio server is per_run on the toolkit's own auth config: each run names its user and account,
    // checked as the run's binding. A Composio user or auth config of the save's own is the shared project's, which
    // another workspace's save could name too, so its account would be theirs: 422 before anything is sent.
    if (workspaceNow() !== undefined && isObject(body)) {
      const issues: InputIssue[] = [];
      if (body.user_id !== COMPOSIO_PER_RUN) issues.push({ field: "user_id", reason: "not_allowed", message: `A save in a workspace is per-run: send user_id "${COMPOSIO_PER_RUN}", and each run names its Composio user and account in mcp_auth.` });
      if (body.auth_config_id !== undefined) issues.push({ field: "auth_config_id", reason: "not_allowed", message: "A save in a workspace stands on the toolkit's own auth config: send no auth_config_id." });
      if (issues.length) throw invalid(issues);
    }
    // In the Composio turn. A save over a preset server removes there, once it is saved, the MCP server the save before
    // made and what that save made that this one no longer stands on (an account of another user, an auth config of
    // another toolkit), with the key it was made with, and says so as a delete does; what another saved server uses is
    // that one's now, and said too. A save as another user or auth config is refused while Composio triggers use the
    // server, in the delete's words, checked in its project's turn before the row is written. An API-only server's token
    // saves one that names its key by api_key_env (the secret-write gate), and over a saved server only one it saved
    // (mcp-secret-writes.ts tokenWriteOverRefused), landing only while the row still has the credential the gate read
    // (secretSeen) and the token's mark. The token's save stands on no auth config or ACTIVE account that no server it
    // saved holds (tokenStandsOn, tokenAccountOn), as a Composio user in its own namespace (composioTokenUser). The body
    // names no address or headers (composioSave refuses them).
    const answer = await inComposioTurn(async () => {
      const existing = await mcp.server(id);
      const keyEnv = existing ? await mcpServers.keyEnvOf(existing) : undefined;
      if (keyEnv && isObject(body) && isComposioKeyEnv(body.api_key_env) && body.api_key_env !== keyEnv) {
        throw invalid([{ field: "api_key_env", reason: "not_allowed", message: `The saved server ${id} uses ${keyEnv}. Save another Composio project under a different server name.` }]);
      }
      const over: { dropped?: ComposioDropped } = {};
      const guard: SaveGuard = { turn: (work) => composioTriggers.inTurnOf(id, work), inUse: saveInUse(id) };
      const saved = await composioSave(body, control(), (mcp, made, stands) => mcpServers.save(id, mcp, stopping.signal, secretSeen, made, stands, (left) => (over.dropped = left), guard, byToken), id, stopping.signal, async () => (await mcpServers.get(id)).url, byToken ? (config) => mcpServers.tokenStandsOn(config) : undefined, byToken ? (user, account) => mcpServers.tokenAccountOn(user, account) : undefined, byToken ? composioTokenUser : undefined);
      await refreshMcpMeta();
      return over.dropped ? { ...saved, composio: await composioLeft(id, over.dropped) } : saved;
    });
    return send(res, 200, answer, { "cache-control": "no-store" });
  }

  async function deleteMcpServer(res: ServerResponse, id: string, secretSeen: McpCredentialMark | undefined, byToken: boolean) {
    // Our row goes first, by the checked removal (a 412 sends Composio nothing), and answers what it removed: a Composio
    // preset server's MCP server on Composio is deleted next, as the row removed named it and with its saved key, then
    // what its save made for it there that no other saved server uses (its connect link's account, its auth config).
    // Composio refusing or not answering, or a key that does not open, never keeps our row. A preset's answer says in
    // words what went there, what stays and why, and what to remove by hand. One that Composio triggers still use is kept: refused, naming them, checked and deleted in
    // its Composio project's turn, so a trigger still being made on it is counted (composio-triggers.ts deleting). All of
    // it in the Composio turn, so a Composio save still at work finishes first and its record is counted.
    const forgotten = await inComposioTurn(async () => {
      const { composio: made } = await composioTriggers.deleting(id, () => mcpServers.remove(id, secretSeen, byToken));
      await refreshMcpMeta();
      return !made ? undefined : "unusable" in made ? composioNote(id, made.cleanup) : await composioForget(control(), made.key, made.id, id, stopping.signal, made.cleanup);
    });
    if (forgotten) return send(res, 200, { deleted: true, composio: forgotten }, { "cache-control": "no-store" });
    return void res.writeHead(204, { "cache-control": "no-store" }).end();
  }

  // An MCP server's OAuth sign-in: the browser coming back from its authorization server carries no token (the state
  // it brings is the check, mcp-oauth.ts), and the client metadata document is for that server to fetch.
  async function mcpOAuthCallback(req: IncomingMessage, res: ServerResponse, url: URL) {
    // Its state's start set a cookie in the browser that started it: no other browser finishes that sign-in.
    const state = url.searchParams.get("state");
    if (!startedHere(req.headers.cookie, req.socket.localPort, state)) throw new ApiError("forbidden", "This sign-in was started in another browser, or its 10 minutes are over: start it again in Settings → MCP servers, in this browser.");
    const location = await mcpServers.oauthCallback(url.searchParams, stopping.signal);
    // A sign-in that finished kept the server's tools again: the grant-check snapshot reads them.
    await refreshMcpMeta();
    // Its sign-in is over: its cookie goes.
    return void res.writeHead(302, { location, "cache-control": "no-store", "set-cookie": signInCookie(req.socket.localPort, state!, overHttps(req), 0) }).end();
  }

  function mcpOAuthClient(res: ServerResponse) {
    return send(res, 200, mcpServers.clientDocument(), { "cache-control": "public, max-age=3600" });
  }

  const noStore = () => ({ "cache-control": "no-store" });

  async function rotateComposioSecret(res: ServerResponse, id: string) {
    return send(res, 200, await composioTriggers.rotate(id), noStore());
  }

  async function deleteComposioSubscription(res: ServerResponse, id: string) {
    return send(res, 200, await composioTriggers.forget(id), noStore());
  }

  async function refreshMcpServer(res: ServerResponse, id: string, path: string) {
    // A workspace's own server at an origin taken off the operator's MCP origins: refused before it is listed again.
    if (await scopedOffApiOnlyOrigins(id)) throw new ApiError("not_found", apiOnlyRefusal(`/v2${path}`));
    const refreshed = await mcpServers.refresh(id, stopping.signal);
    await refreshMcpMeta();
    return send(res, 200, refreshed);
  }

  async function startMcpOAuth(req: IncomingMessage, res: ServerResponse, id: string) {
    // The cookie is set on the address the request came to, and the authorization server sends the browser back
    // to the callback's: they must be the one origin, or the callback never sees the cookie. The redirect URI
    // stays that one address (a registered client names it), and a start from another answers where to go.
    const origin = mcpServers.callbackOrigin;
    if (ownOrigin(req) !== origin) throw new ApiError("wrong_origin", `This server's sign-in comes back to ${origin}, and finishes only in a browser that started it there: open the console at ${origin}${MCP_SETTINGS_PAGE} and sign in from it.`, { details: { open: `${origin}${MCP_SETTINGS_PAGE}` } });
    const started = await mcpServers.oauthStart(id, await bodyOf(req));
    const state = new URL(started.authorization_url).searchParams.get("state") ?? "";
    return send(res, 200, started, { "set-cookie": signInCookie(req.socket.localPort, state, overHttps(req)) });
  }

  async function getMcpPrivateHosts(res: ServerResponse) {
    return send(res, 200, await privateHostsRoute(mcpServers, { method: "GET" }), noStore());
  }

  async function putMcpPrivateHosts(req: IncomingMessage, res: ServerResponse) {
    return send(res, 200, await privateHostsRoute(mcpServers, { method: "PUT", body: () => bodyOf(req) }), noStore());
  }

  return {
    saveMcpServer, saveComposioServer, deleteMcpServer, mcpOAuthCallback, mcpOAuthClient,
    rotateComposioSecret, deleteComposioSubscription, refreshMcpServer, startMcpOAuth, getMcpPrivateHosts, putMcpPrivateHosts,
  };
}
