// The MCP registry and OAuth sign-ins in flight, in the one store (store.mcp, store.mcpOauth), sealed with the store's one
// rule (store/seal.ts): the registry row's credential under AAD mcp_servers|<row key>|sealed (its name, or a workspace's
// "<workspace>/<name>" through a view, mcp-workspace.ts) with the url
// origin inside the plaintext, and a pending sign-in's secret parts (the PKCE verifier and the OAuth client, with its
// secret) under AAD mcp_oauth_pending|<state>|sealed. McpServersOverStore (mcp-servers-store.ts) and McpSignIns
// (mcp-oauth.ts) keep the SDK tool-probe, validation and sign-in flow over these. The store never opens a credential;
// only this process (and a runner) does, with the seal key.
import {
  type Mcp, type McpCredential, type McpCredentialMark, type McpOauth, type McpOwnersMark, type McpRemoved, type McpRewriteSeen, type McpServerRow, type McpServerWrite, type McpTokensMark, openMcpCredential, type OpenedMcpCredential,
  sealColumn, sealedAt, sealMcpCredential, unsealColumn,
} from "./store/index.js";
import { GITHUB_MCP_ONLY, GITHUB_MCP_ORIGIN, githubMcpUrl } from "./github.js";
import { refuseAbsorbedName, tokenLeftOf } from "./mcp-probe.js";

/** The most server-supplied text (server_info JSON, instructions) a row holds: both come from the remote server
 *  (untrusted), so they are bounded at save, never stored unbounded. */
export const MCP_META_MAX_BYTES = 16 * 1024;

/** `text` trimmed to MCP_META_MAX_BYTES on a character boundary (never a split UTF-8 char), or null when there is none. */
function boundedInstructions(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  if (Buffer.byteLength(text, "utf8") <= MCP_META_MAX_BYTES) return text;
  let out = Buffer.from(text, "utf8").subarray(0, MCP_META_MAX_BYTES).toString("utf8");
  while (Buffer.byteLength(out, "utf8") > MCP_META_MAX_BYTES) out = out.slice(0, -1);
  return out;
}

/** `info` as given when its JSON is within the cap, else null: a JSON value can't be truncated without breaking it, so an
 *  oversized one is dropped rather than stored unbounded or corrupt. */
function boundedServerInfo(info: unknown): unknown {
  if (info === null || info === undefined) return null;
  return Buffer.byteLength(JSON.stringify(info), "utf8") <= MCP_META_MAX_BYTES ? info : null;
}

/** A registry, or a view of it (mcp-workspace.ts McpView), whose rowKey says the row key a name is kept, and sealed, under. */
type Keyed = { rowKey?(name: string): string };
const rowKeyOf = (mcp: Keyed, name: string): string => mcp.rowKey?.(name) ?? name;

/** A server's save: its row's fields, its credential in the clear (sealed on the way to the store). */
type McpServerSave = { name: string; url: string; auth: string; protocol?: string | null; tools: unknown; prices?: unknown; serverInfo?: unknown; instructions?: string | null; credential?: McpCredential; listedAt?: number; updatedAt?: number; credentialChangedAt?: number | null };

/** Saves a server's registry row, its credential sealed (§7): a server with a credential (bearer, headers, or an OAuth
 *  token set) seals it under the row with the url's origin inside; one with none (auth type "none") stores null. The
 *  remote server's reported info and instructions are bounded at save (untrusted). Replaces the file the registry wrote. */
export async function saveMcpServer(
  store: { mcp: Pick<Mcp, "put"> & Keyed },
  sealKey: Buffer,
  server: McpServerSave,
  /** `githubMcpOrigin`: the one origin a github_app server may have (GITHUB_MCP_ORIGIN; a test's fake). */
  { githubMcpOrigin = GITHUB_MCP_ORIGIN }: { githubMcpOrigin?: string } = {},
): Promise<McpServerRow> {
  return store.mcp.put(serverWrite(sealKey, server, githubMcpOrigin, rowKeyOf(store.mcp, server.name)));
}

/** saveMcpServer, only while the server's credential is still `expected` (its mark as the writer read it: null, no
 *  server by that name), compared and written in one statement (Mcp.putIfCredential). Undefined, writing nothing, when
 *  another save, a sign-in or a removal changed it since. `tokens`: the API token's save, which writes over a saved row
 *  only while that row still carries the token's mark, compared in the same statement. `owns`: the owner's save, which
 *  drops the token's mark in the transaction that writes the row, once it is written (McpOwnersMark). */
export async function saveMcpServerIfCredential(
  store: { mcp: Pick<Mcp, "putIfCredential"> & Keyed },
  sealKey: Buffer,
  server: McpServerSave,
  expected: McpCredentialMark,
  { githubMcpOrigin = GITHUB_MCP_ORIGIN, tokens, owns }: { githubMcpOrigin?: string; tokens?: McpTokensMark; owns?: McpOwnersMark } = {},
): Promise<McpServerRow | undefined> {
  return store.mcp.putIfCredential(serverWrite(sealKey, server, githubMcpOrigin, rowKeyOf(store.mcp, server.name)), expected, tokens, owns);
}

/** The store's write of `server`: its credential sealed at its row key (`sealedAs`), its info and instructions bounded. */
function serverWrite(sealKey: Buffer, server: McpServerSave, githubMcpOrigin: string, sealedAs: string): McpServerWrite {
  // A save writes through here; a rewrite and a refreshed credential check the name themselves (refuseAbsorbedName).
  refuseAbsorbedName(server.name);
  // A github_app row at any other address is never written: the App's tokens go to GitHub's hosted MCP alone.
  if (server.auth === "github_app" && !githubMcpUrl(server.url, githubMcpOrigin)) throw new Error(`The MCP server ${server.name} is not kept: ${GITHUB_MCP_ONLY}.`);
  const sealed = server.credential ? sealMcpCredential(sealKey, sealedAs, server.credential, server.url) : null;
  return {
    name: server.name, url: server.url, auth: server.auth, protocol: server.protocol ?? null, tools: server.tools, prices: server.prices ?? null,
    serverInfo: boundedServerInfo(server.serverInfo), instructions: boundedInstructions(server.instructions), sealed,
    ...(server.listedAt !== undefined ? { listedAt: server.listedAt } : {}), ...(server.updatedAt !== undefined ? { updatedAt: server.updatedAt } : {}),
    ...(server.credentialChangedAt !== undefined ? { credentialChangedAt: server.credentialChangedAt } : {}),
    // Its access token's remaining life, measured here on the clock that stamped its set: the store stamps the token's end
    // on its own clock from it, the one every claim judges the token by.
    tokenLeftMs: tokenLeftOf(server.credential),
  };
}

/** Rewrites a server's row as it was read, its sealed credential kept as it is (store.mcp.rewrite): written iff the row
 *  still has the credential, address, auth type and last edit `seen`; undefined, writing nothing, when one changed
 *  meanwhile or the row went. Bounded and github_app-guarded as saveMcpServer. `owns`: as saveMcpServerIfCredential's. */
export async function rewriteMcpServer(
  store: { mcp: Pick<Mcp, "rewrite"> },
  server: { name: string; url: string; auth: string; protocol?: string | null; tools: unknown; prices?: unknown; serverInfo?: unknown; instructions?: string | null; listedAt?: number; updatedAt?: number },
  seen: McpRewriteSeen,
  { githubMcpOrigin = GITHUB_MCP_ORIGIN, owns }: { githubMcpOrigin?: string; owns?: McpOwnersMark } = {},
): Promise<McpServerRow | undefined> {
  if (server.auth === "github_app" && !githubMcpUrl(server.url, githubMcpOrigin)) throw new Error(`The MCP server ${server.name} is not kept: ${GITHUB_MCP_ONLY}.`);
  refuseAbsorbedName(server.name);
  return store.mcp.rewrite({
    name: server.name, url: server.url, auth: server.auth, protocol: server.protocol ?? null, tools: server.tools, prices: server.prices ?? null,
    serverInfo: boundedServerInfo(server.serverInfo), instructions: boundedInstructions(server.instructions),
    ...(server.listedAt !== undefined ? { listedAt: server.listedAt } : {}), ...(server.updatedAt !== undefined ? { updatedAt: server.updatedAt } : {}),
  }, seen, owns);
}

/** The server's row goes; what it held as it went (its address, its credential opened, as openServerCredential does), or
 *  undefined when there was no row. */
export async function removeMcpServer(store: { mcp: Pick<Mcp, "remove"> & Keyed }, sealKey: Buffer, name: string): Promise<RemovedMcpServer | undefined> {
  return removedServer(sealKey, name, rowKeyOf(store.mcp, name), await store.mcp.remove(name));
}

/** The server's row goes, only while its credential is still `expected` (Mcp.removeIfCredential), and with `tokens` (the
 *  API token's delete) only while it still carries the token's mark, both in the deleting statement. Undefined when not. */
export async function removeMcpServerIfCredential(store: { mcp: Pick<Mcp, "removeIfCredential"> & Keyed }, sealKey: Buffer, name: string, expected: NonNullable<McpCredentialMark>, tokens?: McpTokensMark): Promise<RemovedMcpServer | undefined> {
  return removedServer(sealKey, name, rowKeyOf(store.mcp, name), await store.mcp.removeIfCredential(name, expected, tokens));
}

/** A removed row: its address and its credential opened (§7), the credential the one the deleting statement saw. */
export type RemovedMcpServer = { url: string; opened: OpenedMcpCredential | undefined };
const removedServer = (sealKey: Buffer, name: string, sealedAs: string, removed: McpRemoved | undefined): RemovedMcpServer | undefined => {
  if (!removed) return undefined;
  try {
    return { url: removed.url, opened: openMcpCredential(sealKey, { name, sealedAs, url: removed.url, sealed: removed.sealed }) };
  } catch {
    return { url: removed.url, opened: undefined };
  }
};

/** Every saved server's row, by name (its credential stays sealed). */
export async function listMcpServers(store: { mcp: Pick<Mcp, "servers"> }): Promise<McpServerRow[]> {
  return store.mcp.servers();
}

/** One saved server's row (its credential stays sealed), or undefined when no such server. */
export async function getMcpServer(store: { mcp: Pick<Mcp, "server"> }, name: string): Promise<McpServerRow | undefined> {
  return store.mcp.server(name);
}

/** The credential of a row already read, opened (§7), as openServerCredential does for a name. */
export function openMcpRow(sealKey: Buffer, row: Pick<McpServerRow, "name" | "sealedAs" | "url" | "sealed">): OpenedMcpCredential {
  return openMcpCredential(sealKey, { name: row.name, ...(row.sealedAs !== undefined ? { sealedAs: row.sealedAs } : {}), url: row.url, sealed: row.sealed });
}

/** A saved server's credential opened (§7): the credential with its origin, or why not — none saved; unopened (another
 *  seal key, or not the store's format); damaged (saved for another origin than the row's url, so it is never sent).
 *  undefined when no such server. */
export async function openServerCredential(store: { mcp: Pick<Mcp, "server"> }, sealKey: Buffer, name: string): Promise<OpenedMcpCredential | undefined> {
  const row = await getMcpServer(store, name);
  return row && openMcpRow(sealKey, row);
}

/** A refreshed OAuth `credential` sealed and kept as the server's, only while its row's credential is still the one the
 *  refresh started from (`row.sealed`): Mcp.keepRefreshed, whose `holder` is the refresh lease's. */
export async function keepRefreshedCredential(
  store: { mcp: Pick<Mcp, "keepRefreshed"> },
  sealKey: Buffer,
  row: Pick<McpServerRow, "name" | "sealedAs" | "url" | "sealed">,
  credential: McpCredential,
  holder: string,
): Promise<boolean> {
  // A refreshed set is a write too: a server under a name an absorbed provider takes keeps none (refuseAbsorbedName).
  refuseAbsorbedName(row.name);
  const { kept } = await store.mcp.keepRefreshed(row.name, { seen: row.sealed, sealed: sealMcpCredential(sealKey, row.sealedAs ?? row.name, credential, row.url), holder, tokenLeftMs: tokenLeftOf(credential) });
  return kept;
}

/** Saves an MCP OAuth sign-in in flight, its secret parts sealed (§7, AAD mcp_oauth_pending|<state>|sealed): the PKCE
 *  verifier and the OAuth `client` (which carries the owner's pre-registered client_secret, and any secret a dynamic
 *  registration issued) as one sealed JSON blob the store never opens. The rest of the sign-in's working state (discovery,
 *  resource, url, was, scope, kind) is the plain `working` JSON, which holds no secret. */
export async function putPendingSignIn(
  store: { mcpOauth: Pick<McpOauth, "put"> },
  sealKey: Buffer,
  pending: { state: string; server: string; verifier: string; client?: unknown; working?: unknown; expiresAt: number },
): Promise<void> {
  const secret = JSON.stringify({ verifier: pending.verifier, ...(pending.client !== undefined ? { client: pending.client } : {}) });
  await store.mcpOauth.put({
    state: pending.state,
    server: pending.server,
    sealed: sealColumn(sealKey, sealedAt.oauthPending(pending.state), secret),
    working: pending.working ?? null,
    expiresAt: pending.expiresAt,
  });
}

/** Takes a pending sign-in at its callback, once: the store deletes and returns it in one atomic statement
 *  (store.mcpOauth.take), gone when past its expiry (with `now`), so a replay or an expired state reads as undefined and no
 *  second callback can take the same one. Its sealed verifier and client are opened here (at their own AAD), the store never
 *  opens them, and its plain working state is returned; undefined when there is none, it has expired, or the seal does not
 *  open. The one take path: nothing reads a pending sign-in any other way. */
export async function takePendingSignIn(
  store: { mcpOauth: Pick<McpOauth, "take"> },
  sealKey: Buffer,
  state: string,
  now?: number,
): Promise<{ server: string; verifier: string; client?: unknown; working: unknown; expiresAt: number } | undefined> {
  const row = await store.mcpOauth.take(state, now);
  if (!row) return undefined;
  try {
    const opened = JSON.parse(unsealColumn(sealKey, sealedAt.oauthPending(state), row.sealed).toString("utf8")) as { verifier: string; client?: unknown };
    return { server: row.server, verifier: opened.verifier, ...(opened.client !== undefined ? { client: opened.client } : {}), working: row.working, expiresAt: row.expiresAt };
  } catch {
    return undefined;
  }
}
