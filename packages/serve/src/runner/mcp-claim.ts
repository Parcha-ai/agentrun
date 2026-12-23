// The runner's MCP claim step: once per claim, before the run's loop starts.
//
// The pin. A run's pin (the granted MCP tools as their servers listed them, each server's URL then, its prices) is its
// revision's, made when the revision was saved (the server's save lists each granted server once, mcp-gateway.ts
// mcpPinOf) and read here (store.mcp.pin): a claim never lists a server, and every claim of the run reads the same pin.
// A run that existed when the store was upgraded may be of a revision saved with no pin: its claim pins that revision
// once, as its first run's start would have (mcp-pin-first.ts pinFirst, the one path), and every later claim reads it.
// A granted MCP tool the revision's pin does not hold then (a server that can't be listed now, a tool it no longer lists)
// refuses the claim in words, nothing sent.
// At every claim the pin is checked again: a pinned tool that is a meta tool now refuses the claim in words, nothing sent.
//
// The credentials. The pinned servers' credentials are unsealed (store/seal.ts openMcpCredential) into this step's
// memory only: handed to the run's gateway, never written to the journal, a command row, the timeline or a log line.
// Every value handed over (a header's, a bearer's token alone, an access token refreshed mid-claim, a github_app token
// minted or minted again) is held by the run's redactors (`hold`) at that moment, through the one place an entry is
// made, so a log line or error text the run writes is cut of it as the gateway's own scrub cuts a call's answer. The
// entries are dropped at release(), at the loop's end, or when the claim's signal aborts. A credential that can't be
// used gives its server's calls a reason (mcp-probe.ts UNUSABLE) and they are refused unsent: sealed under another key
// or for another origin than its row's url (damaged), a sign-in refused or expired (signedOut), a refresh that got no
// answer (silent), an address the check refuses (blocked). A runner never starts without the seal key
// (seal-key.ts bootSealKey), so a claim always has one.
//
// A per_run server keeps no credential: the run's caller hands one with the run or a message (mcp_auth), sealed in the
// run's launch row for the run's life (store/seal.ts sealRunMcpAuth) and erased by the write that ends it. Each fresh()
// opens it again, so a message's new credential reaches the run's next model request; a run handed none has the server's
// tools left out of its own (mcp-run.ts mcpForClaim), and a call that still names it is refused unsent
// (UNUSABLE.perRunMissing).
//
// A per-run Composio server (composio-made.ts composioPerRun) is bound by each run's caller ({composio_user_id,
// connected_account_id?} in mcp_auth, sealed in its launch): its entry carries them as `query` (mcp-gateway.ts). Each
// open reads the owner's Composio users again (composio-owners.ts): a binding of one that the owner's session didn't hand
// (the token's, or one sealed before the seal marked who handed it) is refused unsent (UNUSABLE.composioOwnersUser); on
// an API-only store, any binding of one is (COMPOSIO_OWNERS_USER_WORDS).
// A Composio server saved with api_key_env (composio-made.ts key_env) seals no key: each open reads the variable's value
// as the runner was handed it at its start (secrets.ts secret, never its environment), for an address on Composio's origin
// alone (composioEnvKey), and only for a server the run is granted: the run's process never holds it. Unset, or a row at
// another address, the claim is refused before the loop starts (pinOf), in words naming it, and nothing is sent.
// A per_run server the API token saved at an origin off the API-only list (mcp-api-only-origins.ts), or a workspace's own
// server whose credential the token sealed there, is refused at the claim (pinOf) and at each call after it (check): its
// entry holds only those words, so nothing goes to that origin.
//
// fresh(). After the pin check and before the loop, and again on a command-row resume: an OAuth access token past its
// expiry is refreshed, bounded (the call within MCP_REFRESH_CALL_MS; a request not yet dialled within 4 s, and tried again
// only when it provably never left: a refused or unmade connection, an address check out of time; one request that left
// is sent once, its answer awaited within the call's deadline, and after no answer the lease is held to its end so no
// claim sends the possibly spent refresh token again), under the server's refresh lease (leaseRefresh, then the
// network outside any transaction, then keepRefreshed writing the new set iff the credential is still the one it started
// from, and clearing the lease if still ours; a newer credential drops ours, logged by name): one refresh at a time,
// so a provider that rotates refresh tokens never sees one spent twice; a claim without the lease takes the set its
// holder keeps, woken when a holder in this process lets the lease go (read once more at the lease's end for one
// elsewhere), never polling. A refresh once sent is never cut short: a shutdown, a lost claim or the run's end stops
// only what is not yet sent, and an answer still on the wire is awaited within its deadline and kept, since the
// authorization server may already have spent the old refresh token. A token still valid but near its expiry is
// used at once and refreshed behind it, never holding the claim. After any awaited refresh the claim's epoch is
// confirmed again: a claim lost meanwhile is Fenced, and the loop never starts.
//
// check(). Before each call leaves (the gateway's `before`), the server's row stamp is read (store.mcp.stamp: its url,
// auth, credential_changed_at and its token's end by the store's clock; no tools, no sealed bytes): a server removed
// since loses its entry, so the call is refused unsent; a credential replaced or a server moved since is opened again, so
// the next call sends the new one (or is refused for the move); and an OAuth access token within REFRESH_MARGIN_MS of its
// end is refreshed through open's lease path: behind the call while the token is still valid (the call goes at once on
// it), waited on only when it has run out. Concurrent calls to one server share one such open.
import { composioOutsideNamespace, heldApiOnlyMcpOrigins, offApiOnlyMcpOrigins, TOKEN_SAVED_MCP_AUTHS } from "../mcp-api-only-origins.js";
import { bindingRuns, ownersComposioUsers, ownersUser } from "../composio-owners.js";
import { randomUUID } from "node:crypto";
import { EndpointRefused, REFRESH_REQUEST_MS, refreshed, refused, RequestUnsent, type Seen, systemNetwork, type OAuthNetwork, type TokenSet } from "../mcp-oauth.js";
import { expandMcpGrants, type McpCredentials, type McpPin } from "../mcp-gateway.js";
import { type PinListing, pinFirst } from "../mcp-pin-first.js";
import { mcpNameOf, mcpServerOf } from "../tool-names.js";
import { mcpRowWorkspace, runMcp } from "../mcp-workspace.js";
import type { VaultLease } from "../onepassword/lease.js";
import { holdsRef, refIn, resolveSlots, type SecretAudit } from "../onepassword/resolve.js";
import { outsideWorkspace } from "../workspace-scope.js";
import { COMPOSIO_ORIGIN, composioEnvKey, composioMadeKey, composioPerRun, recordedMade } from "../composio-made.js";
import { sourceOf } from "../mcp-sources.js";
import { mcpSourceKey } from "../store/mcp-record-keys.js";
import { resolveComposioBinding } from "../composio-grants.js";
import { asking, COMPOSIO_OWNERS_USER_WORDS, composioListsAccount, composioRunQuery } from "../composio-preset.js";
import { META_REASON, metaToolOf } from "../mcp-meta.js";
import { resourceToolProblem } from "../mcp-resources.js";
import { credentialInQuery, credentialInQueryWords, gatewayAddress, isGatewayPath, shownUrl } from "../mcp-probe.js";
import { privateOAuthHosts } from "../mcp-private-hosts.js";
import { GITHUB_MCP_ONLY, GITHUB_MCP_ORIGIN, githubMcpUrl } from "../github.js";
import { type GithubAppAccess, type GithubTimer, githubTokens } from "./mcp-github.js";
import { ClaimRefused } from "./loop-contract.js";
import { absorbedNameTaker, REFRESH_MARGIN_MS, UNKNOWN_EXPIRY_MS, UNUSABLE } from "../mcp-probe.js";
import { type ComposioBinding, type McpCredential, openRunMcpAuth, type RunMcpAuth, type RunMcpEntry } from "../store/seal.js";
import { getMcpServer, keepRefreshedCredential, openMcpRow } from "../mcp-store.js";
import { type Claim, Fenced, MCP_REFRESH_CALL_MS, type McpServerRow, type Store } from "../store/index.js";

/** Every credential value of `headers`: each header's value, and its token alone with any one-word scheme taken off
 *  (`Bearer `), which a server may echo bare (as the gateway's scrub cuts them). */
const credentialValues = (headers: Record<string, string>): string[] =>
  Object.values(headers).flatMap((value) => [value, value.replace(/^[A-Za-z][A-Za-z0-9_-]*\s+(?=\S+$)/, "")]);

/** Whether two sealed credentials are the same bytes (none equals none). */
const sameSealed = (a: Uint8Array | null, b: Uint8Array | null): boolean => (a === null || b === null ? a === b : Buffer.from(a).equals(Buffer.from(b)));

/** What resolves a server's referenced headers for a claim (mcpClaim's `vault`). */
export interface McpVault {
  lease(): VaultLease;
  carry(values: readonly string[]): void;
  audit(lines: readonly SecretAudit[]): void;
}

/** How long a header whose reference 1Password refused waits before the next call asks again, so a run calling on a
 *  refused server does not ask 1Password at every call. */
const VAULT_RETRY_MS = 30_000;

/** A claim the MCP step refused, in the words a person reads: nothing was sent. */
export class McpClaimRefused extends ClaimRefused {
  override name = "McpClaimRefused";
}

export interface McpClaimOptions {
  /** `settings`: the private-network OAuth hosts the owner allows (privateOAuthHosts), read at each refresh. `where`:
   *  the store's identity, which a wait on another claim's refresh lease is keyed by. */
  store: Pick<Store, "mcp" | "runs" | "settings" | "where" | "agents">;
  claim: Pick<Claim, "runId" | "epoch">;
  /** The run's granted tools, by catalog name (`mcp:<server>/<tool>` among them). */
  grants: readonly string[];
  /** Additional servers pinned in this pane's launch, never written to the agent's revision. */
  paneMcpPin?: McpPin;
  /** A server's listing as a save lists it (mcp-pin-first.ts registryListing): how a claim of a run whose revision has no
   *  pin pins it. None: such a claim is refused in words. */
  pinListing?: (server: string, grants: readonly string[], stop?: AbortSignal) => Promise<PinListing>;
  /** The runner's seal key (the server's): a runner never starts without one (seal-key.ts bootSealKey). */
  sealKey: Buffer;
  /** The claim's signal: aborted when the claim is lost or the runner stops. */
  signal: AbortSignal;
  /** A refresh's bound: each request's time and how many tries (REFRESH_REQUEST_MS, two). */
  bounds?: { requestMs?: number; tries?: number };
  /** The clock, in ms. */
  now?: () => number;
  /** The authorization servers' network (mcp-oauth.ts). */
  network?: OAuthNetwork;
  /** Whether this runner may reach a loopback address (McpForClaimOptions.loopback): a refresh's request to a loopback
   *  authorization server is sent only then. Absent, never. */
  loopback?: boolean;
  /** The own addresses of the local-install server beside this runner (McpForClaimOptions.own): a loopback authorization
   *  server on one of their ports is refused, as the server refuses it. */
  own?: readonly string[];
  /** For a github_app server (auth github_app, nothing sealed): the server's GitHub App mint and the run's repository
   *  (runner/mcp-github.ts). None: such a server's calls are refused in words. */
  githubApp?: GithubAppAccess;
  /** For tests only (no environment or CLI flag maps onto it): the one origin a github_app server may have, a fake for
   *  GitHub's hosted MCP (GITHUB_MCP_ORIGIN). */
  githubMcpOrigin?: string;
  /** For tests only (no environment or CLI flag maps onto it): the one origin a key read from the environment is sent to,
   *  a fake for Composio's (COMPOSIO_ORIGIN; composioEnvKey). */
  composioMcpOrigin?: string;
  /** The run's redactors (runner/redact.ts, the spec's `cut`): every credential value this step hands the gateway (each
   *  header's value and a Bearer's bare token: a saved one, a refreshed OAuth token, a minted GitHub App token, a per_run
   *  server's handed one at the claim and at each fresh()) is held by them as it is handed over, before any call carries
   *  it. None: the gateway's per-call scrub alone. */
  hold?: (values: string[]) => void;
  /** The claim's 1Password (onepassword/): a header the owner saved as a reference (`op://…`, `op-env://…`) is resolved
   *  through `lease`, its value carried (`carry`, the run's redactor, before anything sends it) and each grant or refusal
   *  written to the run's timeline (`audit`). None: such a header's server is refused unsent, in words. */
  vault?: McpVault;
  /** For tests: the timer a github_app token's refresh and expiry are armed on. */
  githubTimer?: GithubTimer;
  /** For tests: the timer a wait on another claim's refresh lease, and its next read of the row, are armed on. */
  timer?: SettleTimer;
  /** Where a refreshed set dropped for a newer credential is said, by its server's name only (console.warn by default). */
  log?: (line: string) => void;
  /** The run's model gateway, for a gateway server (auth `gateway`, its url a path there): the gateway's base as this
   *  runner names it (run-model-key.ts runGatewayBase), which the path is called on, and the run's own model key for it
   *  (claim-secrets.ts claimModelKey), read at each open and before each call, so a message's new key is the next call's.
   *  `fresh`, the key's own: read again at each fresh(). A gateway server is called with that key alone, never the
   *  server's: with none held, or no gateway here, its calls are refused unsent in words (UNUSABLE.gatewayNoKey,
   *  gatewayNone). */
  modelGateway?: { readonly base: string; key(): string | undefined; fresh?(): Promise<void> };
}

export interface McpClaimStep {
  generation?(server: string): number | null | undefined;
  /** The run's pin; undefined when it grants no MCP tool. */
  readonly pin: McpPin | undefined;
  /** Each pinned server's URL now, with its headers or why they can't be used: the run's gateway's `credentials`, which
   *  it reads at every request, so a refresh or a removal here reaches a gateway already built. */
  readonly credentials: McpCredentials;
  /** Refresh what has expired, and open the credentials again; then confirm the claim. Before a resumed loop's next
   *  model request. */
  fresh(): Promise<void>;
  /** Drop every credential held: the loop ended, or the claim is lost. */
  release(): void;
  /** Before each call of `server` (the gateway's beforeCall): its row stamp read (opened again when it changed or its
   *  access token near its end refreshed behind the call while still valid, waited on once run out; its entry dropped when it is no longer saved), then a github_app token
   *  whose App was disconnected or replaced since it was minted is dropped, revoked, and the call refused in words. */
  beforeCall(server: string, signal: AbortSignal): Promise<void>;
  /** The Composio query still authorized after the request's asynchronous checks. */
  currentQuery(server: string): Promise<Record<string, string> | undefined>;
}

type OAuthCredential = McpCredential & { type: "oauth"; set: TokenSet; expired?: true };

/** The MCP step of `options.claim`: its pin made or read and checked, its credentials opened (refreshed as due). */

/** Why a call of a server under a name an absorbed provider takes is refused before its OAuth refresh. */
const renameWords = (name: string, provider: string): string =>
  `${name}: its name is the provider ${provider}'s, which this server pays itself, so its priced steps would leave a run's cost cap; rename the server`;

export async function mcpClaim(given: McpClaimOptions): Promise<McpClaimStep> {
  // Each server its tools name is read from its run's workspace's own row when it has one, else from the shared row of
  // that name (mcp-workspace.ts runMcp): a workspace's run never reads another's.
  const granted = [...new Set(given.grants.flatMap((name) => mcpServerOf(name) ?? []))];
  const workspace = await given.store.runs.workspace(given.claim.runId);
  const options: McpClaimOptions = { ...given, store: await runMcp(given.store, workspace, granted) };
  /** The registry as stored, every row under its row key: what the owner saved is read here, never through the run's view. */
  const registry = given.store;
  const { store, claim, sealKey, signal } = options;
  const now = options.now ?? Date.now;
  const timer = options.timer ?? systemTimer;
  const network = options.network ?? systemNetwork;
  const log = options.log ?? ((line: string) => console.warn(line));
  const requestMs = options.bounds?.requestMs ?? REFRESH_REQUEST_MS;
  const tries = options.bounds?.tries ?? 2;
  // The whole refresh call (every try) is given up at the store's one deadline, MCP_REFRESH_CALL_MS (two tries of 4 s),
  // or sooner at a test's own bound; its lease (MCP_REFRESH_LEASE_MS, the store's default) outlasts that, so the lease
  // never lapses while the call may still spend the refresh token. A holder that dies frees it for the next claim.
  const callMs = Math.min(MCP_REFRESH_CALL_MS, requestMs * tries);
  const holder = `${claim.runId}@${claim.epoch}:${randomUUID()}`;
  const pin = await pinOf(options);
  const credentials: McpCredentials = Object.create(null);
  // The generation of the headers actually installed for a bound server. An open in progress
  // has already read its row stamp, but has not yet verified or replaced those headers.
  const boundServers = new Map<string, number | null | undefined>();
  // Refreshes started behind a token still valid: stopped at release.
  const behind = new AbortController();
  let released = false;
  /** What each pinned server's entry was opened from (its row's url, auth and credential time, and an OAuth token's end
   *  on this claim's clock), which check() compares the row's stamp with. */
  const stamps = new Map<string, { url: string; auth: string; changedAt: number | null; end?: number; until?: number | null; vault?: { retryAt?: number }; key?: string }>();
  /** Each referenced header's last outcome, by `<server>\u0000<header>`: an audit line is written when it changes (a first
   *  grant, a refusal, a grant again), never at every call that reads it again. */
  const audited = new Map<string, string>();
  /** The servers check() found removed: nothing (a github_app token's refresh among it) puts their entry back. */
  const gone = new Set<string>();
  /** The servers the API-only origin list refused when last opened (offApiOnlyMcpOrigins: per_run, or a sealed credential
   *  the token saved): check() opens one again when the list says otherwise now. */
  const offList = new Set<string>();
  /** The opens check() started, by server: concurrent calls share one. */
  const reopening = new Map<string, Promise<unknown>>();
  // Servers whose refresh behind a still-valid token is going: one at a time per server from this claim.
  const behindGoing = new Set<string>();

  // A github_app server's installation token: minted at each claim, refreshed mid-run, held here only.
  const github = githubTokens(options.githubApp, { now, ...(options.githubTimer ? { arm: options.githubTimer } : {}) });

  const release = () => {
    released = true;
    behind.abort();
    github.release();
    for (const name of Object.keys(credentials)) delete credentials[name];
  };
  signal.addEventListener("abort", release, { once: true });

  /** The OAuth token set refreshed at its authorization server, bounded: the new set, or why not. One request is sent per
   *  lease: `stop` and the try's own time (requestMs) bound a request only until it is dialled, and it is tried again only
   *  when it provably never left (RequestUnsent). Once sent, the authorization server may already have spent the refresh
   *  token (a provider that rotates them, and may revoke the grant on its reuse), so it is never cut short nor sent again:
   *  its answer is awaited within the call's deadline. `silent` with `held`: it left and no answer came (or an unclear
   *  failure), so the lease is held to its end and no claim sends that refresh token again meanwhile. */
  const refresh = async (row: McpServerRow, set: TokenSet, stop: AbortSignal): Promise<{ set: TokenSet } | { refused: true } | { silent: true; held?: true } | { unsent: true } | { blocked: string }> => {
    if (!set.tokens.refresh_token) return { refused: true };
    const call = AbortSignal.timeout(callMs);
    const reach = { allowed: await privateOAuthHosts(store), loopback: options.loopback === true, own: options.own ?? [] };
    for (let tried = 0; tried < tries && !call.aborted; tried++) {
      // Every try before this one provably never left: nothing is spent.
      if (stop.aborted) return { unsent: true };
      const seen: Seen = {};
      try {
        return { set: await bounded(refreshed(set, row.url, AbortSignal.any([call, stop, AbortSignal.timeout(requestMs)]), network, reach, { within: call, seen }), call) };
      } catch (error) {
        if (await refused(error)) return { refused: true };
        // Its authorization server's address is refused here (mcp-oauth.ts checked): nothing was sent, and a second try
        // meets the same refusal.
        if (error instanceof EndpointRefused) return { blocked: error.message };
        // Never left: tried again, while the call has time.
        if (error instanceof RequestUnsent) continue;
        // It answered with an error and granted nothing (a 5xx, an OAuth error but a revocation): no token is in flight,
        // so the lease is let go for the next claim; never sent again by this one.
        if (seen.failed?.status !== undefined) return { silent: true };
        // It left and no answer came, or failed unclearly: the refresh token may be spent.
        return { silent: true, held: true };
      }
    }
    return { silent: true };
  };

  /** The row as another claim's refresh leaves it: read; while a lease holds it, read again when a holder in this process
   *  lets it go (settledOf, keyed by the store's `where`, so another instance over the same data wakes it too), or at the
   *  next poll (MCP_SETTLE_POLL_MS) for a holder in another process; until the row is let go, its lease lapses (taken
   *  over as it is), or `stop`. */
  const settled = async (name: string, stop: AbortSignal): Promise<McpServerRow | undefined> => {
    for (;;) {
      // Waiting before the read, so a holder that lets go between the read and the wait still wakes it.
      const wait = settledOf(store.where, name, MCP_SETTLE_POLL_MS, stop, timer);
      const row = await getMcpServer(store, name);
      // The lease is the store's: judged by the store's clock (refreshLapsed), never this claim's, which on another
      // machine may run ahead of it and read a live lease as lapsed.
      const lapsed = row?.refreshLapsed === true;
      if (!row || row.refreshHolder === null || lapsed || stop.aborted) return wait.cancel(), row;
      await wait.done;
    }
  };

  /** Writes `credential` as the server's sealed credential iff the row's is still the one this refresh started from
   *  (`row.sealed`, its lease's), whoever holds the lease now: its token is spent at the provider, so a lease that lapsed
   *  never loses it. False when the credential changed meanwhile (a newer set, an owner's save): ours is dropped, nothing
   *  written, never retried, and said by the server's name only. */
  const keep = async (row: McpServerRow, credential: OAuthCredential): Promise<boolean> => {
    const { origin: _origin, ...plain } = credential as OAuthCredential & { origin?: string };
    // The set's token life, measured on the clock that stamped it (this process's, mcp-oauth.ts): the store lays it on its own.
    const kept = await keepRefreshedCredential(store, sealKey, row, plain as McpCredential, holder);
    if (!kept) log(`mcp ${row.name}: its credential changed while this claim refreshed it; the refreshed set was dropped and the server's current one is used`);
    return kept;
  };

  /** A shared server's headers with each reference (onepassword/refs.ts) resolved through the claim's lease: the entry's
   *  headers, or its calls refused unsent naming each header refused and why. A reference resolves only in a credential
   *  the owner's session saved on a shared server: a workspace's own row (one the API token may seal) never reads the
   *  operator's 1Password. The server is read again at every call (check: `vault`), so a token removed or revoked, or a
   *  value past the lease's time, reaches the next call. */
  const vaultHeaders = async (name: string, row: McpServerRow, headers: Record<string, string>, query: Record<string, string> | undefined): Promise<{ headers?: Record<string, string>; unopened?: string; query?: Record<string, string> }> => {
    const stamp = stamps.get(name);
    if (mcpRowWorkspace(row.sealedAs ?? row.name) !== undefined) return { unopened: `${name}: a workspace's server can't read this server's 1Password; save its headers as values` };
    if (!options.vault) return { unopened: `${name}: its headers name 1Password references, and this runner has no 1Password` };
    const got = await resolveSlots(headers, { lease: options.vault.lease(), carry: options.vault.carry, to: `mcp:${name}` });
    const changed = got.audit.filter((line) => {
      const key = `${name}\u0000${line.name}`;
      const outcome = line.outcome === "granted" ? "granted" : `refused:${line.reason}`;
      if (audited.get(key) === outcome) return false;
      audited.set(key, outcome);
      return true;
    });
    if (changed.length) options.vault.audit(changed);
    const refused = Object.entries(got.refused);
    if (stamp) stamp.vault = refused.length ? { retryAt: now() + VAULT_RETRY_MS } : {};
    if (refused.length) return { unopened: `${name}: ${refused.map(([header, why]) => `its ${header} header from 1Password was refused (${why})`).join("; ")}` };
    return { headers: got.values, ...(query ? { query } : {}) };
  };

  /** One pinned server's credential, opened, refreshed when due (awaited for an expired token; behind it for one near
   *  its expiry, at the claim and before a call alike). `again`: a row another claim's refresh left,
   *  opened as it is, never refreshed from here once more. */
  /** A server's referenced headers, opened and held back to be resolved with the rest of a fresh()'s (`later`). */
  type Later = { refs: string[]; resolve: () => Promise<void> };
  const open = async (name: string, pinnedUrl: string, again?: McpServerRow, later?: Later[]): Promise<{ awaited: boolean }> => {
    const row = again ?? (await getMcpServer(store, name));
    // Forgotten since the pin: its entry goes (an earlier open's URL and headers with it), so the gateway finds no URL
    // for it and refuses its calls unsent.
    if (!row) {
      stamps.delete(name);
      delete credentials[name];
      return { awaited: false };
    }
    gone.delete(name);
    const opening = { url: row.url, auth: row.auth, changedAt: row.credentialChangedAt };
    stamps.set(name, opening);
    const entry = (extra: { headers?: Record<string, string>; unopened?: string; query?: Record<string, string>; at?: string; tool_prefix?: string }) => {
      // Held by the run's redactor before anything else: a value opened is a value to cut, sent or not.
      if (extra.headers) options.hold?.(credentialValues(extra.headers));
      if (extra.query) options.hold?.(Object.values(extra.query));
      if (released || gone.has(name)) return;
      // Headers and a run's account go only to the URL the run was pinned to: a server moved since is refused per call by
      // the gateway.
      const pinned = row.url === pinnedUrl;
      if (boundServers.has(name)) {
        // A later open owns the entry. A delayed lookup cannot restore older headers or
        // undo a refusal, even when both lookups requested the same account.
        if (stamps.get(name) !== opening) {
          if (extra.unopened || !extra.query) throw new Error("Composio verification superseded");
          return;
        }
        if (!extra.query && !extra.unopened) extra = { unopened: "the run's Composio binding changed" };
        boundServers.set(name, pinned && extra.query && extra.headers ? opening.changedAt : undefined);
      }
      credentials[name] = { url: row.url, ...(extra.at ? { at: extra.at, gateway: true as const, ...(extra.tool_prefix ? { tool_prefix: extra.tool_prefix } : {}) } : {}), ...(extra.unopened ? { unopened: extra.unopened } : { ...(extra.headers && pinned ? { headers: extra.headers } : {}), ...(extra.query && pinned ? { query: extra.query } : {}) }) };
    };
    // A GitHub App's server keeps no credential: its token is minted for this run (awaited, so the claim is confirmed
    // after it), kept fresh mid-run, and never stored.
    if (row.auth === "github_app") return await github.open(name, entry), { awaited: true };
    // A per_run server the API token saved, or a workspace's own credential the token sealed, at an origin no longer on
    // the API-only list: no entry but those words, nothing opened (pinOf refuses the same at the claim). Only the auth
    // types the token saves are read for it, as check() reads them.
    const off = TOKEN_SAVED_MCP_AUTHS.includes(row.auth) ? await offApiOnlyMcpOrigins(store, name, row) : undefined;
    if (off) offList.add(name);
    else offList.delete(name);
    if (off) return entry({ unopened: off }), { awaited: false };
    // A gateway server keeps none: it is called on the run's model gateway with the run's own model key (gatewayEntry).
    // Its tools are called by the names its gateway lists them by: their recorded names after the prefix the gateway adds
    // (its record's tool_prefix, mcp-probe.ts prefixedName).
    if (row.auth === "gateway") {
      const prefix = sourceOf(row, await store.settings.get(mcpSourceKey(name))).tool_prefix;
      return entry({ ...gatewayEntry(name, row.url), ...(prefix ? { tool_prefix: prefix } : {}) }), { awaited: false };
    }
    // A per_run server keeps none either: its credential is the one the run's caller handed it (mcp_auth), sealed in the
    // run's launch, read again at every fresh() so a message's new one reaches the run's next request.
    if (row.auth === "per_run") return entry(await perRun(name, row.url)), { awaited: false };
    // A per-run Composio server: the run's account, or its calls refused unsent; its key is opened below as any server's.
    const account = row.auth === "headers" ? await composioAccount(name, row) : undefined;
    if (account && "unopened" in account) return entry({ unopened: account.unopened }), { awaited: false };
    // One the API token saved calling as a user outside its namespace (saved before it): refused unsent, as said at start.
    const outside = account ? undefined : await composioOutsideNamespace(store, name, row);
    if (outside) return entry({ unopened: outside }), { awaited: false };
    const query = account?.query;
    // A workspace account must still be active under this exact provider user and toolkit. Use only
    // the saved project's key, after checking its destination, and never send an unchecked query.
    const useHeaders = async (headers: Record<string, string>): Promise<{ awaited: boolean }> => {
      if (account && workspace != null && account.binding.connected_account_id) {
        const { user_id, connected_account_id } = account.binding;
        const key = Object.entries(headers).find(([header]) => header.toLowerCase() === "x-api-key")?.[1];
        const { toolkit } = sourceOf(row, await store.settings.get(mcpSourceKey(name)));
        const allowed = key && toolkit && row.url === pinnedUrl && new URL(row.url).origin === (options.composioMcpOrigin ?? COMPOSIO_ORIGIN)
          && await composioListsAccount(asking({}, key, signal, "nothing was sent", [user_id, connected_account_id]), user_id, toolkit, connected_account_id).catch(() => undefined) === "listed";
        if (!allowed) return entry({ unopened: "the workspace's Composio account could not be verified" }), { awaited: true };
        // A message, owner change or grant revocation can arrive during the provider lookup.
        // Only the pair just checked may leave on this call.
        perRunRead = undefined;
        const current = await composioAccount(name, row);
        if (!current || "unopened" in current || current.binding.user_id !== user_id || current.binding.connected_account_id !== connected_account_id) {
          return entry({ unopened: "the workspace's Composio binding changed during verification" }), { awaited: true };
        }
      }
      entry({ headers, ...(query ? { query } : {}) });
      return { awaited: workspace != null && !!account?.binding.connected_account_id };
    };
    // Its key named by api_key_env: the value the runner was handed at its start, for an address on Composio's origin
    // alone; else its calls refused unsent, naming why (composioEnvKey).
    const keyEnv = await keyEnvOf(store, name, row);
    if (keyEnv) {
      const got = composioEnvKey(name, row.url, keyEnv, options.composioMcpOrigin);
      if ("key" in got) return useHeaders({ "x-api-key": got.key });
      return entry({ unopened: got.refused }), { awaited: false };
    }
    if (row.sealed === null) return entry(account ? { unopened: UNUSABLE.damaged } : {}), { awaited: false };
    // A seal problem first: no refresh is ever sent for a credential this runner cannot open.
    const opened = openMcpRow(sealKey, row);
    if (!("credential" in opened)) return entry(opened.unusable === "none" ? {} : { unopened: UNUSABLE.damaged }), { awaited: false };
    const credential = opened.credential;
    if (credential.type === "headers") {
      if (!holdsRef(credential.headers)) return useHeaders({ ...credential.headers });
      if (account && workspace != null) return entry({ unopened: UNUSABLE.damaged }), { awaited: false };
      if (later) {
        // A shared row's references only, as vaultHeaders reads them: a workspace's row is refused before the lease.
        const refs = mcpRowWorkspace(row.sealedAs ?? row.name) === undefined ? Object.values(credential.headers).flatMap((text) => refIn(text)?.ref ?? []) : [];
        later.push({ refs, resolve: async () => entry(await vaultHeaders(name, row, credential.headers, query)) });
        return { awaited: false };
      }
      return entry(await vaultHeaders(name, row, credential.headers, query)), { awaited: false };
    }
    if (account) return entry({ unopened: UNUSABLE.damaged }), { awaited: false };
    const oauth = credential as OAuthCredential;
    if (oauth.expired) return entry({ unopened: UNUSABLE.signedOut }), { awaited: false };
    const set = oauth.set;
    const bearer = (tokens: TokenSet) => ({ authorization: `Bearer ${tokens.tokens.access_token}` });
    // What is left of the access token: by the store's clock (tokenLeftMs, its end stamped by the store when the credential
    // was written), less what this claim's own clock has counted since the row was read; never this claim's clock against
    // the set's expires_at, which the writer stamped on its clock. A row written with no measure of its token (no writer of
    // serve's) is judged by the set's end on this claim's clock.
    const readAt = now();
    const end = set.expires_at ? Date.parse(set.expires_at) : Date.parse(set.obtained_at) + UNKNOWN_EXPIRY_MS;
    const left = (): number => (row.tokenLeftMs === null ? end - now() : row.tokenLeftMs - (now() - readAt));
    // The token's end as the store stamped it, for the per-call check: another claim's refresh moves it (stamp.tokenUntil).
    // Read with the sealed set in the one row (never a second query): a refresh between two reads would pair the old token
    // with the new token's end, and the old one would be sent past its expiry.
    const until = row.tokenUntil;
    stamps.set(name, { url: row.url, auth: row.auth, changedAt: row.credentialChangedAt, end: readAt + left(), until });
    /** The refresh's outcome, put only while the server's stamp is still the credential this open read: a later open
     *  that read another one (the owner signed in again or replaced it, another claim's refresh moved its token) set the
     *  entry from that row, and a refresh of the old one that ends after it (failed past the old token's end, say) never
     *  writes over it. A later open of the same credential (a fresh(), a call's check) leaves it this refresh's to put. */
    const settledEntry = (extra: { headers?: Record<string, string>; unopened?: string }) => {
      const now_ = stamps.get(name);
      if (now_ && now_.url === row.url && now_.auth === row.auth && now_.changedAt === row.credentialChangedAt && now_.until === until) entry(extra);
      else if (extra.headers) options.hold?.(credentialValues(extra.headers));
    };
    if (left() > REFRESH_MARGIN_MS) return entry({ headers: bearer(set) }), { awaited: false };
    // A server under a name an absorbed provider takes keeps no refreshed set (mcp-store.ts keepRefreshedCredential):
    // every claim due to refresh it, the lease's holder or one waiting on it, is refused in the same words before any
    // lease or refresh, so the refresh token stays unspent for when it is renamed.
    const absorbedBy = absorbedNameTaker(name);
    if (absorbedBy !== undefined) return entry({ unopened: renameWords(name, absorbedBy) }), { awaited: false };
    // Another claim's refresh left this row and it is still due: never refreshed from here once more.
    if (again) return entry(left() > 0 ? { headers: bearer(set) } : { unopened: UNUSABLE.silent }), { awaited: false };
    /** The row another claim's refresh (or an owner's save) left, opened as it is, never refreshed from here once more;
     *  a server forgotten meanwhile loses its entry. */
    const takeLeft = async (left: McpServerRow | undefined): Promise<void> => {
      if (left) await open(name, pinnedUrl, left);
      else delete credentials[name];
    };
    const settle = async (stop: AbortSignal, again = false): Promise<void> => {
      // One refresh at a time per server, across claims and runners: a provider that rotates its refresh tokens spends
      // the one used, so a second refresh with it would sign the server out. Without the lease, take the row the
      // holder leaves.
      const lease = await store.mcp.leaseRefresh(name, { seen: row.sealed, holder });
      if (!lease.leased) {
        const left = await settled(name, stop);
        if (stop.aborted || released || !left) return;
        // Its holder kept nothing and its lease ran out (a refresh that got no answer holds the lease to its end, so its
        // possibly spent token is sent by no one meanwhile): the refresh is this claim's to try now, once.
        if (!again && left.refreshLapsed && sameSealed(left.sealed, row.sealed)) return settle(stop, true);
        await open(name, pinnedUrl, left);
        return;
      }
      try {
        // Read once more under the lease before anything is sent: a claim whose lease lapsed may have kept its set just
        // as this one was granted (keepRefreshed lands for whoever holds the lease), and its refresh token is the one the
        // provider has now. Ours is spent: never sent, the lease let go, the row opened as that claim left it.
        const current = await getMcpServer(store, name);
        if (!current || !sameSealed(current.sealed, lease.row.sealed)) {
          await store.mcp.releaseRefresh(name, holder).catch(() => undefined);
          if (!stop.aborted && !released) await takeLeft(current);
          return;
        }
        // Checked again under the lease: the setting may have changed since the check above.
        const taken = absorbedNameTaker(name);
        if (taken !== undefined) {
          await store.mcp.releaseRefresh(name, holder).catch(() => undefined);
          return settledEntry({ unopened: renameWords(name, taken) });
        }
        const got = await refresh(lease.row, set, stop);
        // Stopped before anything was sent: the lease is let go, the refresh token unspent.
        if ("unsent" in got) return void (await store.mcp.releaseRefresh(name, holder).catch(() => undefined));
        // Refused unsent by the address check: the lease is let go, the refresh token unspent, and an access token past
        // its expiry is refused in the check's words (a private host the owner may allow names where).
        if ("blocked" in got) {
          await store.mcp.releaseRefresh(name, holder).catch(() => undefined);
          if (left() <= 0) settledEntry({ unopened: `${UNUSABLE.blocked}: ${got.blocked}` });
          return;
        }
        if ("set" in got) {
          // Kept whatever stopped this step meanwhile (a shutdown, a lost claim, the run's end): the authorization server
          // spent the old refresh token, so the new set is the only one any claim can use. The write is the server's row,
          // not the run's; entry() hands it to this step only while it is held.
          if (await keep(lease.row, { type: "oauth", set: got.set })) return settledEntry({ headers: bearer(got.set) });
          if (stop.aborted || released) return;
          // The credential changed while it refreshed (a newer set, an owner's save): use the row as it is now.
          const left = await getMcpServer(store, name);
          return void (await takeLeft(left));
        }
        if ("refused" in got) {
          // The sign-in is over: kept as expired, so no later claim tries the refresh token again. A credential changed
          // meanwhile is the one to use.
          if (await keep(lease.row, { ...oauth, expired: true })) return settledEntry({ unopened: UNUSABLE.signedOut });
          if (stop.aborted || released) return;
          return void (await takeLeft(await getMcpServer(store, name)));
        }
        // No answer within its deadline. When its request left (held), the lease is held to its end: the refresh token may
        // be spent, and no claim sends it again before then. Otherwise (it never left, or the server answered and granted
        // nothing) the lease is let go and the refresh token kept for the next try. An access token past its expiry is never
        // handed over.
        if (!("held" in got)) await store.mcp.releaseRefresh(name, holder).catch(() => undefined);
        if (left() <= 0) settledEntry({ unopened: UNUSABLE.silent });
      } finally {
        // The lease is let go (kept, released, or left to lapse on a failed write): the claims waiting on it read the row.
        settledNow(store.where, name);
      }
    };
    if (left() > 0) {
      // Still valid: used at once, refreshed behind it (one at a time per server from this claim: a call that finds one
      // going starts none), so an authorization server that is slow or down never holds a call whose token still works.
      entry({ headers: bearer(set) });
      if (!behindGoing.has(name)) {
        behindGoing.add(name);
        void settle(AbortSignal.any([signal, behind.signal])).catch(() => undefined).finally(() => behindGoing.delete(name));
      }
      return { awaited: false };
    }
    // Run out: the refresh is waited on, bounded by its call's deadline.
    await settle(signal);
    return { awaited: true };
  };

  /** The run's handed MCP credentials, opened from its launch: read once per fresh() (perRunRead), not once per server. */
  let perRunRead: Promise<RunMcpAuth | undefined> | undefined;
  /** What the run's caller handed `name` (mcp_auth, opened from its launch) when it is of `shape`; or why there is none.
   *  Only for the origin its url had when it was handed: a server moved since gets none. */
  const handed = async <K extends "headers" | "composio">(name: string, url: string, shape: K): Promise<Extract<RunMcpEntry, Record<K, unknown>> | { unopened: string }> => {
    perRunRead ??= store.runs.launch(claim.runId).then((launch) => openRunMcpAuth(sealKey, claim.runId, launch.sealed));
    const all = await perRunRead;
    if (all === undefined) return { unopened: UNUSABLE.damaged };
    const given = Object.hasOwn(all, name) ? all[name] : undefined;
    if (!given || !(shape in given)) return { unopened: UNUSABLE.perRunMissing };
    if (given.origin !== new URL(url).origin) return { unopened: UNUSABLE.damaged };
    return given as Extract<RunMcpEntry, Record<K, unknown>>;
  };
  /** A per_run server's headers for this run; or why there are none. */
  const perRun = async (name: string, url: string): Promise<{ headers?: Record<string, string>; unopened?: string }> => {
    const given = await handed(name, url, "headers");
    return "unopened" in given ? given : { headers: { ...given.headers } };
  };

  /** A per-run Composio server's account for this run, as the query its requests add (composio-preset.ts
   *  composioRunQuery); or why there is none. Undefined: `row` is no per-run Composio server (its own record says so:
   *  composioPerRun). A binding of a user the owner calls as (composio-owners.ts ownersComposioUsers, the start's own
   *  check, read again: one sealed before the check, or before the owner's server was saved) is refused unsent: on an
   *  API-only store whoever handed it, on a full one unless the owner's session did (bindingRuns). */
  const composioAccount = async (name: string, row: McpServerRow): Promise<{ query: Record<string, string>; binding: ComposioBinding } | { unopened: string } | undefined> => {
    if (!composioPerRun(row, await store.settings.get(composioMadeKey(name)))) return undefined;
    if (!boundServers.has(name)) boundServers.set(name, undefined);
    const given = await handed(name, row.url, "composio");
    if ("unopened" in given) return given;
    // Every server the owner saved, read from the registry as the start's check reads it (outside any workspace), never
    // from the run's view: there a shared one under the name of the run's workspace's own server is hidden behind it, and
    // its user is the owner's all the same.
    const owners = await outsideWorkspace(() => ownersComposioUsers(registry));
    const apiOnly = (await heldApiOnlyMcpOrigins(store)) !== undefined;
    if (apiOnly ? ownersUser(owners, given.composio.user_id) : !bindingRuns(given.composio, owners)) return { unopened: apiOnly ? COMPOSIO_OWNERS_USER_WORDS : UNUSABLE.composioOwnersUser };
    const sealed = given.composio;
    const local = sealed.local_user_id ?? sealed.user_id;
    if (workspace != null && (ownersUser(owners, local) || ownersUser(owners, sealed.user_id))) return { unopened: COMPOSIO_OWNERS_USER_WORDS };
    const current = await resolveComposioBinding(registry.settings, workspace, name, row.url, local, sealed.connected_account_id).catch(() => undefined);
    // An older seal contains only the provider pair. It can stand only on an explicit grant for
    // that same pair under the same local name. Never reinterpret an existing seal as a different user.
    const old = workspace != null && sealed.local_user_id === undefined && sealed.composio_server_id === undefined;
    if (!current || current.user_id !== sealed.user_id || (old ? !current.composio_server_id :
      current.local_user_id !== sealed.local_user_id || current.composio_server_id !== sealed.composio_server_id)) {
      return { unopened: "this Composio binding is not authorized for the run's workspace" };
    }
    return { query: composioRunQuery(current), binding: current };
  };

  /** A gateway server's entry: its path on the runner's model gateway (gatewayAddress) with the run's own model key as its
   *  bearer, or why its calls are refused unsent: no gateway on this runner, a url that is no path on one (a row saved
   *  some other way), or no key of the run's own. The key is stamped, so a call after a message's new key opens it again. */
  const gatewayEntry = (name: string, url: string): { headers?: Record<string, string>; unopened?: string; at?: string } => {
    const gateway = options.modelGateway;
    if (!gateway || !isGatewayPath(url)) return { unopened: UNUSABLE.gatewayNone };
    const key = gateway.key();
    const stamp = stamps.get(name);
    if (stamp) stamp.key = key;
    if (key === undefined) return { unopened: UNUSABLE.gatewayNoKey };
    return { headers: { authorization: `Bearer ${key}` }, at: gatewayAddress(gateway.base, url).href };
  };

  const fresh = async () => {
    if (!pin || released) return;
    // The run's model key read again first (a message's new one), so a gateway server opens with it: only for a claim
    // that opened one (the claim's own first open reads the key the claim just read), so no other claim waits on it.
    if (options.modelGateway?.fresh && Object.values(credentials).some((entry) => entry.gateway || entry.unopened === UNUSABLE.gatewayNoKey)) await options.modelGateway.fresh();
    perRunRead = undefined;
    let awaited = false;
    // Each server opened as before, its headers' 1Password references held back, then told to the claim's lease all at
    // once before any is read: an Environment two servers share is read once and keeps each one's variable.
    const later: Later[] = [];
    for (const [name, pinned] of Object.entries(pin)) if ((await open(name, pinned.url, undefined, later)).awaited) awaited = true;
    if (later.length) {
      options.vault?.lease().expect(later.flatMap((one) => one.refs));
      for (const one of later) await one.resolve();
    }
    // A refresh waited on: the claim may have moved on meanwhile; never start (or go on with) a loop it no longer holds.
    if (awaited) await confirm(store, claim);
  };

  const check = async (name: string): Promise<void> => {
    if (!pin || released || !Object.hasOwn(pin, name)) return;
    const stamp = await store.mcp.stamp(name);
    if (released) return;
    if (!stamp) {
      // Removed since: its entry goes, so its calls are refused unsent; nothing puts it back.
      gone.add(name);
      stamps.delete(name);
      delete credentials[name];
      return;
    }
    // A server of an auth type the API token saves (per_run, or a workspace's own headers or bearer credential): the
    // API-only origin list read at every call, not only at the claim, since a runner of its own holds its runs past a
    // server's restart with the list changed. Refused or let in since its last open: opened again. The list is read
    // first: with none held (a full server's store) the row is not read, and nothing is refused.
    let listMoved = false;
    if (TOKEN_SAVED_MCP_AUTHS.includes(stamp.auth)) {
      const held = await heldApiOnlyMcpOrigins(store);
      const row = held ? await getMcpServer(store, name) : undefined;
      listMoved = (row !== undefined && (await offApiOnlyMcpOrigins(store, name, row, held)) !== undefined) !== offList.has(name);
      if (released) return;
    }
    // A gateway server's key is the run's own model key: read again before each call, so a call that waited (an approval)
    // across a message's new key goes on that key, never on the one the claim opened with, which may be revoked by now.
    if (stamp.auth === "gateway" && options.modelGateway?.fresh) {
      await options.modelGateway.fresh();
      if (released) return;
    }
    // No row stamp changes when a message replaces a binding, an owner connects the user,
    // or the operator revokes a grant. Refresh even for an already connected MCP client.
    if (boundServers.has(name)) {
      perRunRead = undefined;
      if ((await open(name, pin[name]!.url)).awaited) await confirm(store, claim);
      return;
    }
    const was = stamps.get(name);
    const changed = !was || gone.has(name) || listMoved || was.url !== stamp.url || was.auth !== stamp.auth || was.changedAt !== stamp.credentialChangedAt
      // A gateway server's key: the run's own model key now, which a message may have replaced since it was opened.
      || (stamp.auth === "gateway" && was.key !== options.modelGateway?.key());
    // The token's end by the store's clock (tokenLeftMs), else as this claim opened it.
    const left = stamp.tokenLeftMs ?? (was?.end !== undefined ? was.end - now() : null);
    // And whether the row still holds the token this claim opened: another claim's refresh moves the row's token end (not
    // its credential's change time), so the row has a fresh token while this claim holds the one about to expire.
    const moved = stamp.auth === "oauth" && was?.until !== undefined && stamp.tokenUntil !== was.until;
    // An entry that did not open (a refresh that failed or never answered, a sign-in that expired) is read again only when
    // the row changed (the owner signed in again or replaced it) or another claim moved its token: never refreshed once
    // more on its own, since a refresh that left may already have spent the refresh token.
    const unopened = credentials[name]?.unopened !== undefined;
    const due = moved || (!unopened && stamp.auth === "oauth" && left !== null && left <= REFRESH_MARGIN_MS)
      // A server whose headers came from 1Password: opened again at every call through the lease (which holds the values,
      // so this reads the token's row and no more), so a disconnect or a revoked token reaches the next call; one refused
      // asks again only after VAULT_RETRY_MS.
      || (was?.vault !== undefined && (was.vault.retryAt === undefined || now() >= was.vault.retryAt));
    if (!changed && !due) return;
    let going = reopening.get(name);
    if (!going) {
      going = open(name, pin[name]!.url).finally(() => reopening.delete(name));
      reopening.set(name, going);
    }
    await going;
  };

  await fresh();
  // Before each call (the gateway's beforeCall; a throw refuses the call unsent): the server's
  // row stamp first (removed: dropped and refused; changed: opened again; an access token near its end: refreshed under
  // the lease, behind the call while still valid, waited on once run out), then a github_app token's App (disconnected or replaced since the mint: dropped and refused).
  const beforeCall = async (server: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if (released) return;
    await check(server);
    if (!released) await github.check(server);
  };
  // The provider checked the pair in beforeCall. Immediately before each HTTP request, read the
  // local authorities again without repeating that network lookup or refreshing shared credentials.
  const currentQuery = async (server: string) => {
    if (released || !boundServers.has(server)) return undefined;
    const row = await getMcpServer(store, server);
    if (!row || row.auth !== "headers" || row.url !== pin?.[server]?.url) return undefined;
    const installed = () => row.credentialChangedAt === boundServers.get(server) && row.credentialChangedAt === stamps.get(server)?.changedAt;
    if (!installed()) return undefined;
    perRunRead = undefined;
    const account = await composioAccount(server, row);
    return !released && installed() && account && "query" in account ? account.query : undefined;
  };
  return { pin, credentials, fresh, release, beforeCall, currentQuery, generation: server => released ? undefined : stamps.get(server)?.changedAt };
}

/** The run's pin combines its revision's saved tools and a pane's additions, held to the run's grants and checked
 *  against the meta tools known now. A granted tool the pin does not hold refuses the claim in words. */
async function pinOf({ store, claim, grants, paneMcpPin, githubMcpOrigin = GITHUB_MCP_ORIGIN, composioMcpOrigin, pinListing, signal }: McpClaimOptions): Promise<McpPin | undefined> {
  // A github_app server anywhere but GitHub's hosted MCP ends the run here, before any token is minted or anything sent:
  // the App's tokens go to GitHub alone (github.ts githubMcpUrl, the one check).
  const offGithub = (server: string, url: string, auth: string | undefined) => {
    // A URL with a credential in its query (a row saved before the save refused one) ends the run before anything is
    // sent; the URL is never named, its credential with it.
    const inQuery = credentialInQuery(url);
    if (inQuery) throw new McpClaimRefused(`The MCP server ${server} can't be used: ${credentialInQueryWords(inQuery)} Nothing was sent.`);
    if (auth === "github_app" && !githubMcpUrl(url, githubMcpOrigin)) throw new McpClaimRefused(`The MCP server ${server} (${shownUrl(url)}) can't be used: ${GITHUB_MCP_ONLY}. Nothing was sent.`);
  };
  if (!grants.some((name) => mcpServerOf(name) !== undefined)) return undefined;
  let found = (await store.mcp.pin(claim.runId))?.body as McpPin | undefined;
  // A run of a revision saved with no pin (one that existed at the upgrade): pinned now, once (pinFirst).
  if (found === undefined && pinListing) {
    const run = await store.runs.get(claim.runId);
    const revision = run ? await store.agents.revision(run.revisionId) : undefined;
    if (revision) found = await pinFirst(revision, { saved: async (server) => (await store.mcp.server(server)) !== undefined, pinListing: (server, granted) => pinListing(server, granted, signal), pinOnce: (id, pin) => store.agents.pinOnce(id, pin) });
  }
  // Merge after the legacy revision pin has been made. The revision always owns a server it grants.
  const saved = paneMcpPin ? { ...paneMcpPin, ...found } : (found ?? {});
  // A server's wildcard grants the tools of it the save pinned (mcp-gateway.ts expandMcpGrants); one the pin does not
  // hold stays a wildcard, refused below as any grant the pin does not hold.
  const granted = expandMcpGrants(grants, saved).flatMap((name): { name: string; server: string; tool: string | undefined }[] => {
    const parsed = mcpNameOf(name);
    return parsed ? [{ name, ...parsed }] : mcpServerOf(name) !== undefined ? [{ name, server: mcpServerOf(name)!, tool: undefined }] : [];
  });
  // Every tool the revision pinned, granted or not, against the meta tools known now (the list grows after a save).
  for (const [server, { url, tools }] of Object.entries(saved)) {
    for (const tool of tools) {
      if (metaToolOf(url, tool.name)) throw new McpClaimRefused(`mcp:${server}/${tool.name} can't be granted: ${META_REASON}`);
      const problem = resourceToolProblem(tool);
      if (problem) throw new McpClaimRefused(`mcp:${server}/${tool.name} can't be granted: ${problem}. Save the agent again. Nothing was sent.`);
    }
  }
  // The granted tools alone, keyed by server with no prototype (a server named `constructor` is a server like any other).
  const pinned: McpPin = Object.create(null);
  for (const { name, server, tool } of granted) {
    const at = Object.hasOwn(saved, server) ? saved[server]! : undefined;
    const listed = tool === undefined ? undefined : at?.tools.find((one) => one.name === tool);
    if (!at || !listed) throw new McpClaimRefused(`The MCP tool ${name} was not pinned when this agent's revision was saved, so this run cannot call it. Save the agent again to pin it. Nothing was sent.`);
    const kept = (pinned[server] ??= { url: at.url, tools: [], ...(at.meter ? { meter: at.meter } : {}) });
    if (!kept.tools.some((one) => one.name === listed.name)) kept.tools.push(listed);
    const price = at.prices && Object.hasOwn(at.prices, listed.name) ? at.prices[listed.name] : undefined;
    if (price !== undefined) (kept.prices ??= Object.create(null) as Record<string, number>)[listed.name] = price;
  }
  for (const [server, { url, tools }] of Object.entries(pinned)) {
    const row = await store.mcp.server(server);
    // A server moved to a provider's host since the save: its pinned tool is a meta tool there.
    for (const tool of tools) if (row && metaToolOf(row.url, tool.name)) throw new McpClaimRefused(`mcp:${server}/${tool.name} can't be granted: ${META_REASON}`);
    offGithub(server, url, row?.auth);
    // A Composio server whose key variable is unset, or whose address is off Composio's origin: the run never starts
    // without its tools, and nothing is sent.
    const keyEnv = row ? await keyEnvOf(store, server, row) : undefined;
    const got = row && keyEnv ? composioEnvKey(server, row.url, keyEnv, composioMcpOrigin) : undefined;
    if (got && "refused" in got) throw new McpClaimRefused(`${got.refused} Nothing was sent.`);
    // A per_run server the API token saved at an origin no longer on the API-only list: the run never starts, nothing sent.
    const off = row ? await offApiOnlyMcpOrigins(store, server, row) : undefined;
    if (off) throw new McpClaimRefused(off);
  }
  // As plain JSON, as the stored pin reads (the harnesses and the run's directory take it as such).
  return JSON.parse(JSON.stringify(pinned)) as McpPin;
}

/** The variable a Composio server saved with api_key_env reads its key from (its record's key_env): a headers row that
 *  seals none. None for every other row. */
async function keyEnvOf(store: Pick<Store, "settings">, name: string, row: Pick<McpServerRow, "auth" | "sealed" | "createdAt">) {
  if (row.auth !== "headers" || row.sealed !== null) return undefined;
  return recordedMade(await store.settings.get(composioMadeKey(name)), row.createdAt)?.key_env;
}

/** The claim still the run's: its epoch unchanged, else Fenced. */
async function confirm(store: Pick<Store, "runs">, claim: Pick<Claim, "runId" | "epoch">): Promise<void> {
  const run = await store.runs.get(claim.runId);
  if (run?.epoch !== claim.epoch) throw new Fenced(claim.runId, claim.epoch);
}

/** How often a claim waiting on another claim's refresh lease reads the server's row again: a holder in another process
 *  (another runner, the server) wakes nothing here, so the row is how its let-go is seen. A refresh call runs up to
 *  MCP_REFRESH_CALL_MS and its lease MCP_REFRESH_LEASE_MS, so a waiter reads the row at most about two dozen times a lease
 *  and sees a holder elsewhere let go within this. A holder in this process wakes it at once. */
export const MCP_SETTLE_POLL_MS = 500;

/** A timer: `fire` after `ms`, unless cleared. For tests, mcpClaim's `timer`. */
export type SettleTimer = (fire: () => void, ms: number) => { clear(): void };
const systemTimer: SettleTimer = (fire, ms) => {
  const handle = setTimeout(fire, ms);
  return { clear: () => clearTimeout(handle) };
};

/** The claims of this process waiting on a server's refresh lease, by the store's `where` (Store.where: two instances
 *  over the same data are one key, two over different data never are) and the server's name: woken when a holder in this
 *  process lets the lease go. */
const waiting = new Map<string, Map<string, Set<() => void>>>();

/** A wait for `name`'s lease to be let go by a holder in this process (settledNow), at most `ms`, or until `stop`. */
function settledOf(where: string, name: string, ms: number, stop: AbortSignal, timer: SettleTimer): { done: Promise<void>; cancel(): void } {
  const servers = waiting.get(where) ?? new Map<string, Set<() => void>>();
  waiting.set(where, servers);
  const waiters = servers.get(name) ?? new Set<() => void>();
  servers.set(name, waiters);
  let wake!: () => void;
  const done = new Promise<void>((resolve) => (wake = resolve));
  const armed = timer(() => finish(), ms);
  const finish = () => {
    armed.clear();
    stop.removeEventListener("abort", finish);
    waiters.delete(finish);
    if (waiters.size === 0 && servers.get(name) === waiters) servers.delete(name);
    if (servers.size === 0 && waiting.get(where) === servers) waiting.delete(where);
    wake();
  };
  waiters.add(finish);
  stop.addEventListener("abort", finish, { once: true });
  return { done, cancel: finish };
}

/** Wakes every claim of this process waiting on `name`'s refresh lease in the store at `where`. */
function settledNow(where: string, name: string): void {
  for (const finish of [...(waiting.get(where)?.get(name) ?? [])]) finish();
}

/** `work`, or a rejection as soon as `signal` aborts (a refresh's own fetch may not see the abort at once). */
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
