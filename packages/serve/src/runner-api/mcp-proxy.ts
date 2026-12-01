// The server's MCP proxy for runners in remote mode (design D5): a claim's MCP credentials (a saved header or bearer, an
// OAuth token set, a per-run credential its launch sealed, a Composio key read from the server's environment, a GitHub App
// token) are opened, refreshed and re-sealed here, by the claim step a runner on the store runs (runner/mcp-claim.ts
// mcpClaim), and never leave the server. The runner's gateway (runner/mcp-run.ts mcpForRemoteClaim) holds the claim's pin
// and each server's state alone (open, check, fresh), and sends each MCP request of a server here
// (`POST /claims/{run}/mcp/{server}`, runner/remote-mcp.ts), where:
//  - the server must be one the claim's revision grants, as its pin holds it: any other is refused before anything opens;
//  - each JSON-RPC message in the request must be one the gateway sends for the pin (allowedMessage): a tools/call of a
//    pinned tool, a resource read or listing only where the pin holds that resource tool, the session's own messages;
//    anything else is refused, so a runner can't use the credential for a tool its agent was never granted;
//  - the claim step's entry for it must be open now, at the pinned URL: a removed, moved, signed-out or expired one is
//    refused, nothing sent;
//  - the URL's address is checked as a runner on the store checks it (mcp-run.ts mcpReach), then the credential is added,
//    and the request goes there with no redirect followed;
//  - the answer streams back as the server answered it (Streamable HTTP's JSON or SSE), each event cut of the
//    credential's values before it leaves, so a server that echoes its credential never hands it to the runner, and cut
//    off past MAX_RESPONSE.
// Only the request headers MCP's transport needs cross from the runner, and only the answer headers it reads cross back.
import type { McpClaimStep } from "../runner/mcp-claim.js";
import type { McpReach } from "../runner/mcp-run.js";
import type { OAuthNetwork } from "../mcp-oauth.js";
import { MAX_RESPONSE, scrub } from "../mcp-wire.js";
import { mcpServerOf } from "../tool-names.js";
import { type ResourceOperation, resourceToolOperation } from "../mcp-resources.js";
import { readLaunchBody } from "../run-launch.js";
import type { Claim, Store } from "../store/store.js";
import { ClaimRefused } from "../runner/loop-contract.js";
import { claimLapsed, HELD_SWEEP_MS } from "./held-claims.js";

/** The header the server marks a proxied answer with, so the runner tells an MCP server's own answer (any status) from
 *  the runner API's refusal. */
export const MCP_PROXIED_HEADER = "agentrun-mcp-proxied";
/** The request headers that cross from the runner to the MCP server: what the Streamable HTTP transport sends besides
 *  the credential. Never an Authorization, a cookie or a header of the runner's choosing. */
export const MCP_REQUEST_HEADERS: readonly string[] = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
/** The answer headers that cross back: what the transport and the gateway read. */
const MCP_ANSWER_HEADERS: readonly string[] = ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after", "www-authenticate"];
/** The methods a Streamable HTTP client sends. */
const MCP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "DELETE"]);

/** A refusal of the proxy's, with the status and code the runner API answers it with. */
export class McpProxyRefused extends Error {
  override readonly name = "McpProxyRefused";
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** An answer the runner API streams as it comes (runner-api/routes.ts), never read whole first. */
export class StreamedAnswer {
  constructor(readonly status: number, readonly headers: Readonly<Record<string, string>>, readonly body: ReadableStream<Uint8Array> | null) {}
}

/** What the proxy opens a claim's MCP with: the server's store, seal key and environment, and how it reaches MCP servers
 *  (the server's loopback opt-in and own addresses, as a runner beside it is told them; a test's network and fetch). */
export interface McpProxyDeps {
  readonly store: Store;
  readonly sealKey: Buffer;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  readonly loopback?: boolean;
  /** The server's own addresses, read at each claim's open (they are known once it listens): never reached on loopback. */
  readonly own?: () => readonly string[];
  readonly network?: OAuthNetwork;
  readonly fetch?: typeof fetch;
  readonly bounds?: { requestMs?: number; tries?: number };
  readonly githubMcpOrigin?: string;
  readonly composioMcpOrigin?: string;
}

/** One server's state as the runner's gateway reads it (McpCredentials less every value): its URL now, why its
 *  credential did not open, and when a minted one ends. */
export type McpServerState = { readonly url: string; readonly unopened?: string; readonly expires_at?: number };
/** A claim's MCP as the runner is told it: its pin, and each pinned server's state. */
export type McpOpened = { readonly pin: NonNullable<McpClaimStep["pin"]>; readonly servers: Readonly<Record<string, McpServerState>> };

/** What a runner's request names: its method, the transport's headers, and its body (JSON text). */
export type McpRequest = { readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string };

type Served = { readonly step: McpClaimStep; readonly reach: McpReach | undefined; readonly stop: AbortController };

/** The runner's modules, loaded at the first claim's MCP (never at the server's start: they load the server's in turn). */
const runnerCode = async () => {
  const [claim, run, pinFirst, github] = await Promise.all([import("../runner/mcp-claim.js"), import("../runner/mcp-run.js"), import("../mcp-pin-first.js"), import("../runner/github-app.js")]);
  return { mcpClaim: claim.mcpClaim, mcpReach: run.mcpReach, registryListing: pinFirst.registryListing, githubAppAccess: github.githubAppAccess };
};

/** The servers `grants` (a revision's tools) grant. */
export const grantedServers = (grants: readonly string[]): ReadonlySet<string> => new Set(grants.flatMap((tool) => mcpServerOf(tool) ?? []));

/** The claim's MCP for each claim the server answers for, by run and epoch: its claim step opened once, at the claim's
 *  first MCP call, and let go at its release, a later claim of its run, or at the first sweep after its lease ran out
 *  with no release. */
export class ServedMcp {
  readonly #deps: McpProxyDeps;
  readonly #served = new Map<string, { readonly claim: Claim; readonly made: Promise<Served | undefined> }>();
  readonly #sweep: NodeJS.Timeout;
  constructor(deps: McpProxyDeps, sweepMs = HELD_SWEEP_MS) {
    this.#deps = deps;
    this.#sweep = setInterval(() => void this.#lapsed(), sweepMs);
    this.#sweep.unref();
  }

  /** How many claims it holds: for tests. */
  get size(): number {
    return this.#served.size;
  }

  /** The claim's pin and servers' state; null when its revision grants no MCP tool. */
  async open(claim: Claim): Promise<McpOpened | null> {
    const served = await this.#of(claim);
    return served ? stateOf(served.step) : null;
  }

  /** The claim step's check before a call of `server` (McpClaimStep.beforeCall: its row's stamp read, a credential
   *  replaced or near its end opened again or refreshed here), then every server's state. */
  async check(claim: Claim, server: string, signal: AbortSignal): Promise<McpOpened> {
    const served = await this.#granted(claim, server);
    await served.step.beforeCall(server, signal);
    return stateOf(served.step);
  }

  /** The claim step's credentials opened again (McpClaimStep.fresh: an expired OAuth token refreshed and re-sealed here,
   *  a per-run one a message handed), then every server's state. */
  async fresh(claim: Claim): Promise<McpOpened | null> {
    const served = await this.#of(claim);
    if (!served) return null;
    await served.step.fresh();
    return stateOf(served.step);
  }

  /** One MCP request of `server` for the claim, sent with its credential, its answer streamed back cut of it. */
  async forward(claim: Claim, server: string, request: McpRequest, signal: AbortSignal): Promise<StreamedAnswer> {
    if (!MCP_METHODS.has(request.method)) throw new McpProxyRefused(400, "bad_request", `an MCP request is GET, POST or DELETE, not ${JSON.stringify(request.method)}`);
    const served = await this.#granted(claim, server);
    const pinned = served.step.pin![server]!;
    const refused = refusedMessage(request, pinned.tools);
    if (refused !== undefined) {
      this.#deps.log(`run ${claim.runId}: its runner sent the MCP server ${server} ${refused}, which its pin does not hold`);
      throw new McpProxyRefused(403, "mcp_method", `run ${claim.runId}'s agent may not send the MCP server ${server} ${refused}: its pin holds no such tool`);
    }
    // The credential checked here, before every request, as the gateway's beforeCall checks it before every call: a server
    // removed, signed out or moved since is refused though the runner never asked mcp:check.
    await served.step.beforeCall(server, signal);
    const entry = served.step.credentials[server];
    // Its entry as the claim step holds it now: gone (removed since), unopened (signed out, damaged, blocked), moved off
    // its pinned URL, or past a minted token's end are each refused, nothing sent.
    if (entry === undefined) throw new McpProxyRefused(403, "mcp_unusable", `The MCP server ${server} is no longer saved on this server; nothing was sent.`);
    if (entry.unopened !== undefined) throw new McpProxyRefused(403, "mcp_unusable", entry.unopened);
    if (entry.url !== pinned.url) throw new McpProxyRefused(403, "mcp_unusable", `The MCP server ${server} moved since the run's agent was saved; nothing was sent.`);
    if (entry.expires_at !== undefined && Date.now() >= entry.expires_at) throw new McpProxyRefused(403, "mcp_unusable", `The MCP server ${server}'s credential for this run has ended; nothing was sent.`);
    const at = new URL(entry.url);
    for (const [name, value] of Object.entries(entry.query ?? {})) at.searchParams.set(name, value);
    const reached = await served.reach!(at.href, signal, server);
    if ("refused" in reached) throw new McpProxyRefused(403, "mcp_address", `The MCP server ${server}'s address is refused: ${reached.refused}; nothing was sent.`);
    const headers = new Headers();
    for (const name of MCP_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const values = [...Object.values(entry.headers ?? {}), ...Object.values(entry.query ?? {})];
    for (const [name, value] of Object.entries(entry.headers ?? {})) headers.set(name, value);
    const send = reached.send ?? this.#deps.fetch ?? fetch;
    let upstream: Response;
    try {
      upstream = await send(at.href, { method: request.method, headers, ...(request.body !== undefined && request.method !== "GET" ? { body: request.body } : {}), redirect: "manual", signal });
    } catch (error) {
      throw new McpProxyRefused(502, "mcp_unreached", `The MCP server ${server} could not be reached: ${scrub(error instanceof Error ? error.message : String(error), values)}`);
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => undefined);
      throw new McpProxyRefused(502, "mcp_redirect", `The MCP server ${server} answered a redirect (HTTP ${upstream.status}), which is never followed.`);
    }
    const answered: Record<string, string> = { [MCP_PROXIED_HEADER]: "1" };
    for (const name of MCP_ANSWER_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) answered[name] = scrub(value, values);
    }
    const sse = /^text\/event-stream\b/i.test(upstream.headers.get("content-type") ?? "");
    return new StreamedAnswer(upstream.status, answered, upstream.body ? upstream.body.pipeThrough(cutStream(values, sse)) : null);
  }

  /** Lets go of the claim's MCP of every claim of `runId` but the one at `epoch` (none: all of them). */
  forget(runId: string, epoch?: number): void {
    for (const key of [...this.#served.keys()]) if (key.startsWith(`${runId}:`) && key !== `${runId}:${epoch}`) this.#drop(key);
  }

  /** Lets go of every claim's MCP: the API closes. */
  close(): void {
    clearInterval(this.#sweep);
    for (const key of [...this.#served.keys()]) this.#drop(key);
  }

  #drop(key: string): void {
    const held = this.#served.get(key);
    this.#served.delete(key);
    void held?.made.then((made) => made?.stop.abort(), () => undefined);
  }

  /** Lets go of each claim's MCP whose lease ran out with no release. */
  async #lapsed(): Promise<void> {
    for (const [key, held] of [...this.#served]) {
      if (this.#served.get(key) === held && (await claimLapsed(this.#deps.store, held.claim)) && this.#served.get(key) === held) this.#drop(key);
    }
  }

  /** The claim's MCP, for a call of `server`: refused unless the claim's revision grants it, as its pin holds it. */
  async #granted(claim: Claim, server: string): Promise<Served> {
    const served = await this.#of(claim);
    if (!served?.step.pin || !Object.hasOwn(served.step.pin, server)) {
      this.#deps.log(`run ${claim.runId}: its runner asked for the MCP server ${JSON.stringify(server)}, which the run's agent is not granted`);
      throw new McpProxyRefused(403, "mcp_grant", `run ${claim.runId}'s agent is not granted the MCP server ${JSON.stringify(server)}`);
    }
    return served;
  }

  #of(claim: Claim): Promise<Served | undefined> {
    const key = `${claim.runId}:${claim.epoch}`;
    let held = this.#served.get(key);
    if (!held) {
      this.forget(claim.runId, claim.epoch);
      held = { claim, made: this.#open(claim) };
      const kept = held;
      kept.made.catch(() => this.#served.get(key) === kept && this.#served.delete(key));
      this.#served.set(key, held);
    }
    return held.made;
  }

  async #open(claim: Claim): Promise<Served | undefined> {
    const { store, sealKey } = this.#deps;
    const run = await store.runs.get(claim.runId);
    if (!run) throw new ClaimRefused(`run ${claim.runId}: its row is gone from the store`);
    const revision = await store.agents.revision(run.revisionId);
    if (!revision) throw new ClaimRefused(`run ${claim.runId}: its revision ${run.revisionId} is gone from the store`);
    const grants = ((revision.body as { tools?: unknown } | null)?.tools as readonly string[] | undefined) ?? [];
    if (grantedServers(grants).size === 0) return undefined;
    const launch = readLaunchBody((await store.runs.launch(claim.runId)).body);
    const { mcpClaim, mcpReach, registryListing, githubAppAccess } = await runnerCode();
    const stop = new AbortController();
    const fromGitHub = launch?.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github";
    const githubApp = await githubAppAccess(store, sealKey, launch?.input, { run: claim.runId, fromGitHub, ...(launch?.repo !== undefined ? { repo: launch.repo } : {}) });
    const own = this.#deps.own?.() ?? [];
    const common = {
      ...(this.#deps.network ? { network: this.#deps.network } : {}),
      ...(this.#deps.loopback ? { loopback: true } : {}),
      own,
    };
    let step: McpClaimStep;
    try {
      step = await mcpClaim({
        store, claim, grants, sealKey, signal: stop.signal, log: this.#deps.log,
        pinListing: registryListing(store, sealKey, { loopback: this.#deps.loopback === true, own, ...(this.#deps.network ? { network: this.#deps.network } : {}), ...(githubApp ? { githubApp } : {}), ...(this.#deps.githubMcpOrigin ? { appOrigin: this.#deps.githubMcpOrigin } : {}), ...(this.#deps.composioMcpOrigin ? { composioOrigin: this.#deps.composioMcpOrigin } : {}) }),
        ...common,
        ...(this.#deps.bounds ? { bounds: this.#deps.bounds } : {}),
        ...(githubApp ? { githubApp } : {}),
        ...(this.#deps.githubMcpOrigin ? { githubMcpOrigin: this.#deps.githubMcpOrigin } : {}),
        ...(this.#deps.composioMcpOrigin ? { composioMcpOrigin: this.#deps.composioMcpOrigin } : {}),
      });
    } catch (error) {
      stop.abort();
      throw error;
    }
    if (!step.pin) {
      stop.abort();
      return undefined;
    }
    stop.signal.addEventListener("abort", () => step.release(), { once: true });
    try {
      const reach = await mcpReach({ store, claim, ...common, ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}) }, step.pin);
      return { step, reach, stop };
    } catch (error) {
      stop.abort();
      throw error;
    }
  }
}

/** The session's own messages, which the gateway's client sends whatever the pin (the official SDK's: the 2026-07-28
 *  revision's discover and subscription stream, a 2025-era server's initialize), its keep-alive, the tool listing, and its
 *  notifications (initialized, cancelled, progress). None reads or does anything a tool does. */
const SESSION_METHODS: ReadonlySet<string> = new Set(["server/discover", "initialize", "ping", "tools/list", "subscriptions/listen"]);
/** The resource methods, by the resource tool a pin holds for each (mcp-resources.ts). */
const RESOURCE_METHODS: Readonly<Record<string, ResourceOperation>> = { "resources/list": "list", "resources/templates/list": "templates", "resources/read": "read" };

/** Why `request` is not one the gateway sends for a server pinned with `tools`, in words naming what it asked; undefined
 *  when every message in it is (a GET or DELETE carries none). A body that is not JSON-RPC is refused whole. */
function refusedMessage(request: McpRequest, tools: readonly { readonly name: string }[]): string | undefined {
  if (request.body === undefined || request.body === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.body);
  } catch {
    return "a body that is not JSON";
  }
  const resources = new Set(tools.map((tool) => resourceToolOperation(tool)).filter((one): one is ResourceOperation => one !== undefined));
  const plain = new Set(tools.filter((tool) => resourceToolOperation(tool) === undefined).map((tool) => tool.name));
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (typeof message !== "object" || message === null) return "a message that is not JSON-RPC";
    const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
    // A reply to the server's own request (no method) carries nothing of the credential's.
    if (method === undefined) continue;
    if (typeof method !== "string") return "a message that is not JSON-RPC";
    if (SESSION_METHODS.has(method) || method.startsWith("notifications/")) continue;
    if (method === "tools/call") {
      if (typeof params?.name === "string" && plain.has(params.name)) continue;
      return `a call of the tool ${JSON.stringify(params?.name)}`;
    }
    if (Object.hasOwn(RESOURCE_METHODS, method) && resources.has(RESOURCE_METHODS[method]!)) continue;
    return `the method ${JSON.stringify(method)}`;
  }
  return undefined;
}

/** The step's pin and each pinned server's state, with no value of its credential. */
function stateOf(step: McpClaimStep): McpOpened {
  const servers: Record<string, McpServerState> = {};
  for (const server of Object.keys(step.pin ?? {})) {
    const entry = step.credentials[server];
    if (!entry) continue;
    servers[server] = { url: entry.url, ...(entry.unopened !== undefined ? { unopened: entry.unopened } : {}), ...(entry.expires_at !== undefined ? { expires_at: entry.expires_at } : {}) };
  }
  return { pin: step.pin!, servers };
}

/** A stream's bytes cut of `values`, at the end of each SSE event (`sse`: the answer is text/event-stream, and a value
 *  never spans two events), or whole at the end of the answer; past MAX_RESPONSE it errors. */
function cutStream(values: readonly string[], sse: boolean): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let held = "";
  let read = 0;
  const cut = (text: string) => (values.length > 0 ? scrub(text, values) : text);
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > MAX_RESPONSE) return controller.error(new Error(`its answer is longer than ${MAX_RESPONSE} bytes`));
      held += decoder.decode(chunk, { stream: true });
      if (!sse) return;
      // Every whole event read so far goes on at once, cut; a part of the next waits for the rest of it.
      const lf = held.lastIndexOf("\n\n");
      const crlf = held.lastIndexOf("\r\n\r\n");
      const end = Math.max(lf < 0 ? -1 : lf + 2, crlf < 0 ? -1 : crlf + 4);
      if (end < 0) return;
      controller.enqueue(encoder.encode(cut(held.slice(0, end))));
      held = held.slice(end);
    },
    flush(controller) {
      held += decoder.decode();
      if (held) controller.enqueue(encoder.encode(cut(held)));
    },
  });
}
