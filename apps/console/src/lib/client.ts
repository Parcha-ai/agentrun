import type { SourceSyncStatus, SourceProjectReceipt } from "./sourceSync";
import type { Observations } from "./observations";
import type { NativeBinding, NativeRuntime, NativeSelector, NativeTarget } from "./native";
import type { ConnectorEnrollment, ConnectorEnrollmentCapabilities, RemoteConnector } from "./connectors";
import type { Stats } from "./mission";
import type { Agent, Definition, SaveWarning } from "./agentForm";
import type { AgentLearning, Corrections, LearningChange, LearningDiff, LearningFile, LearningProblem, RunLearningResultData, Page } from "./learning";
import type { ComposioConnection, ComposioToolkit, ComposioTools, McpAuth, McpPreview, McpRefresh, McpServer } from "./mcp";
import type { RunGraph } from "@/workflow-ui/lib/runGraph";
import { allAsAsking, asAsking } from "./pausedQuestion";
import { applyPage } from "./timeline";
import { isServerRestart, RESTART_BUDGET_MS, restartDelayMs } from "./restart-policy";
import type { ApiError, ApiKeyMade, ApiKeys, Wrapped, Capabilities, HarnessKeys, HarnessOfferView, ChatGPTSignOut, ChatGPTStart, ChatGPTView, ClaudeLoginSignOut, ClaudeLoginView, LocalModel, ModelGateway, ModelGatewayBody, ModelGatewayTest, EmailAccount, EmailAccountBody, EmailTest, EmailTestBody, FalModelsPage, FalModelsQuery, Firing, GitHubConnectStart, GitHubDisconnected, GitHubRepositories, GitHubStatus, ScanStarted, Suggestion, SuggestionCreated, SuggestionDetail, SuggestionsList, InputIssue, McpPrivateHosts, SecretGrant, SecretGrants, MarketplaceList, TemplateApplied, TemplateApply, TemplateImported, TemplateView, RaiseAnswer, GradeAnswer, GradeBody, Run, RunComputer, RunningComputers, RunLearningRead, LearningAudits, LearningCost, LearningLoop, Promotions, WorkflowRevisions, ReplayStarted, ReplayRead, ComputerHoldAnswer, HandBackOutcome, RunFiles, RunStatus, RunTrace, RunUsage, TimelinePage, TimelineRow, SessionSecrets, SignInForgotten, ToolKeys, ToolSettings, Trigger, TriggerCreate, TriggerDeleted, TriggerInput, TriggerMade, TriggerSecret, TriggerSecretSet, TriggerUpdated, ComposioEvents, ComposioTriggers, Slack, SlackAttempt, SlackBody, Webhook, WebhookAttempt, WebhookRotated, WebhookSaved, Archil, ArchilBody, ArchilTest, WorkspaceDisk, WorkspaceDiskFiles, WorkspaceDiskMade, WorkspaceDiskFile, Computers, ComputerChoices, ComputerKeysBody, ComputerProvider, ComputerTest, Pairing, Project, ProjectCreate, ProjectFileList, ProjectList, MissionCreate, MissionDetail, MissionList, MissionStopResult } from "./v2";

// The refusal type lives in its own module (clientError.ts), so a page that only reads a refusal (the share page, through
// the Timeline) loads none of the client's routes.
export { ClientError, type FieldIssue } from "./clientError";
import { ClientError, type FieldIssue } from "./clientError";
import type { WorkflowCheck } from "@/workflow-ui/client";

/** A failed request as a page says it: a refusal as the server's `code: message`, any other failure by its message. */
export const problemOf = (e: unknown) => (e instanceof ClientError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));

/** POST /v2/workflows/validate's answer, as the workflow views take it (packages/workflow-ui/src/client.ts). */
export type { WorkflowCheck };

/** A project the server found on its machine, for the owner to choose at setup: the id setup sends back, its folder, how
 *  many sessions an import would take from it, from which tools, and when the latest of them ended. */
export type ImportCandidate = { id: string; name: string; path: string; sessions: number; sources: string[]; last_active: string | null };
/** `GET /v2/setup/import`'s answer. Before the owner is set: the server can import, still counting (202), then its counts
 *  (null for each when the count failed) and the projects to choose from (`candidates`, the latest active first; the
 *  server names at most 500). After: the import's state (`failed`: given up before it finished).
 *  `{ offer: false }`: none, either way. */
export type ImportOffer = { counting: true } | { projects: number | null; sessions: number | null; candidates?: ImportCandidate[] };
export type ImportState = { state: "running" } | { state: "done"; agents: number; runs: number; skipped: number } | { state: "stopped" } | { state: "failed" };
export type SetupImport = ImportOffer | ImportState;
type NoOffer = { offer: false };

/** A runs list's filter (GET /v2/runs's `status`, `archived` and `label`): runs in one status, the archived runs in place
 *  of the others, and runs holding one `<key>:<value>` label (one per request, as the route takes it). */
/** `source`: the runs imported from one source (`claude-code`, ...), or `live` for the runs made here (GET /v2/runs only).
 *  `from` and `to`: the runs started in [from, to), each an instant with its zone (the console's own dates made instants);
 *  `model`: the runs that used one model, `provider/model` (GET /v2/runs only). */
export type RunsFilter = { status?: RunStatus; archived?: boolean; label?: string; source?: string; from?: string; to?: string; model?: string };

const runsQuery = (limit: number, cursor: string | null | undefined, { status, archived, label, source, from, to, model }: RunsFilter = {}) => {
  const q = new URLSearchParams({ limit: String(limit) });
  if (cursor) q.set("cursor", cursor);
  if (status) q.set("status", status);
  if (archived) q.set("archived", "true");
  if (label) q.set("label", label);
  if (source) q.set("source", source);
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  if (model) q.set("model", model);
  return `?${q}`;
};

export type { Capabilities, HarnessOfferView };
export type Client = ReturnType<typeof createClient>;

/** The wait before restart try `tries + 1`: a backoff from 500 ms capped at 5 s, never under the server's own wait (its
 *  Retry-After, in seconds or as a date, or its error's retry_after_ms). */
function restartWait(tries: number, res: Response, retryAfterMs: number | undefined): number {
  const header = res.headers.get("retry-after")?.trim() ?? "";
  const named = /^\d+$/.test(header) ? Number(header) * 1000 : header ? Date.parse(header) - Date.now() : 0;
  return Math.max(Number.isFinite(named) ? named : 0, typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) ? retryAfterMs : 0, restartDelayMs(tries));
}
/** How long a read goes on asking a server that has too many reads under way (429, retryable), before it is refused. */
const BUSY_BUDGET_MS = 15_000;
/** Resolves after `ms`, or rejects with the signal's reason once it aborts. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = () => (clearTimeout(timer), reject(signal!.reason));
    const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Unlike a schedule, a message has no fallback zone. Intl accepts numeric offsets too. */
function writerZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || !/^[A-Za-z]/.test(zone)) return;
    if (/^Etc\//i.test(zone) || /^(?:UTC|UCT|Universal|Zulu|Greenwich|GMT(?:[+-]?\d+)?)$/i.test(zone)) return;
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** The paths whose 401 is the answer to signing in (a wrong password, a wrong setup code), not a session that ended. */
const SIGNING_IN = new Set(["/auth/sign-in", "/setup"]);

/** The console's client for `agentrun.v2/0`, on the page's own origin: the server's HttpOnly cookie is the session, and
 *  every write is same-origin JSON (the server refuses a cookie write from another origin). `onSignedOut`: called on
 *  every 401 but signing in's own, so the console knows its session ended (a sign-out in another tab, an expiry) at
 *  the first read the server refuses, whichever page made it. */
export function createClient({ fetch: f = globalThis.fetch.bind(globalThis), base = "/v2", onSignedOut }: { fetch?: typeof fetch; base?: string; onSignedOut?: () => void } = {}) {
  async function call<T>(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; text?: boolean; blob?: boolean } = {}): Promise<T> {
    return (await callTagged<T>(method, path, opts)).body;
  }
  /** A request and its response's ETag (an agent's current revision, for the next If-Match). `text`: the body as text
   *  whatever its type (a run's file is its bytes, never parsed). `blob`: the body as its bytes, a Blob of its type (an
   *  image to draw). */
  async function callTagged<T>(method: string, path: string, { body, headers = {}, signal, text = false, blob = false }: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; text?: boolean; blob?: boolean } = {}): Promise<{ body: T; etag: string | null; status: number }> {
    // Every write is JSON, a bodiless DELETE too: the server takes the cookie on a write only with this type.
    const json = body !== undefined || (method !== "GET" && method !== "HEAD");
    // A read, or a write with an Idempotency-Key, rides out a server restarting (restartWait); any other write is sent once.
    const restartable = !json || Object.keys(headers).some((name) => name.toLowerCase() === "idempotency-key");
    let res: Response;
    let e: (ApiError & { fields?: FieldIssue[]; retry_after_ms?: number; problems?: LearningProblem[] }) | undefined;
    for (let since: number | undefined, restarts = 0; ; ) {
      res = await f(`${base}${path}`, {
        method,
        signal,
        credentials: "same-origin",
        headers: { accept: "application/json", ...(json ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.ok) break;
      e = ((await res.json().catch(() => null)) as { error?: typeof e } | null)?.error;
      const busy = !json && res.status === 429 && e?.retryable === true;
      if (!busy && (!restartable || !isServerRestart(res.status, e))) break;
      const budget = busy ? BUSY_BUDGET_MS : RESTART_BUDGET_MS;
      since ??= Date.now();
      const wait = restartWait(++restarts, res, e?.retry_after_ms);
      if (Date.now() + wait - since > budget) break;
      await sleep(wait, signal);
      // A wait in a suspended tab ends late: past the budget, this 503 is the answer.
      if (Date.now() - since > budget) break;
    }
    if (!res.ok) {
      if (res.status === 401 && !SIGNING_IN.has(path)) onSignedOut?.();
      const err = new ClientError(res.status, e?.code ?? "http_error", e?.message ?? `${method} ${path}: ${res.status}`, e?.retryable ?? false, e?.request_id);
      if (e?.fields) err.fields = e.fields;
      if (typeof e?.retry_after_ms === "number") err.retryAfterMs = e.retry_after_ms;
      if (e?.details && typeof e.details === "object" && !Array.isArray(e.details)) err.details = e.details;
      if (Array.isArray(e?.problems)) err.problems = e.problems;
      throw err;
    }
    const out = blob ? ((await res.blob()) as T) : !text && (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as T) : ((await res.text()) as T);
    return { body: out, etag: res.headers.get("etag"), status: res.status };
  }
  const agent = (id: string) => `/agents/${encodeURIComponent(id)}`;
  const diskFileRoute = (path: string): string => {
    const segments = path.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) throw new ClientError(400, "invalid_file_path", "the path has an empty, . or .. segment", false);
    return `/workspace/disk/files/${segments.map(encodeURIComponent).join("/")}`;
  };
  const run = (id: string) => `/runs/${encodeURIComponent(id)}`;
  // A run file's route, each segment of its path encoded; none for a path with a "." or ".." segment: encoded or not, a
  // URL drops or climbs it, and the request would reach another route (another run's files) under the reader's own
  // credentials. A read refuses such a path (runFile); a URL for one is none (fileUrl).
  const runFileRoute = (id: string, path: string): string | undefined => {
    const segments = path.split("/");
    return segments.some((s) => s === "." || s === "..") ? undefined : `${run(id)}/files/${segments.map(encodeURIComponent).join("/")}`;
  };
  const runFile = (id: string, path: string): string => {
    const route = runFileRoute(id, path);
    if (route === undefined) throw new Error(`Not a run file's path: ${path}`);
    return route;
  };
  const project = (id: string) => `/projects/${encodeURIComponent(id)}`;
  const projectFileRoute = (id: string, path: string): string | undefined => {
    const segments = path.split("/");
    return segments.some((s) => s === "" || s === "." || s === "..") ? undefined : `${project(id)}/files/${segments.map(encodeURIComponent).join("/")}`;
  };
  const projectFile = (id: string, path: string): string => {
    const route = projectFileRoute(id, path);
    if (route === undefined) throw new Error(`Not a project file's path: ${path}`);
    return route;
  };
  const mission = (id: string) => `/missions/${encodeURIComponent(id)}`;
  const replays = (id: string, name: string, digest: string) => `${agent(id)}/learning/workflows/${encodeURIComponent(name)}/revisions/${encodeURIComponent(digest)}/replays`;
  const mcpServer = (name: string) => `/settings/mcp-servers/${encodeURIComponent(name)}`;
  const trigger = (id: string) => `/triggers/${encodeURIComponent(id)}`;
  // A create's warnings come on its answer, and the agent's page that opens next reads the agent again (a read carries
  // none): they are kept here and put on a read of that same revision, until the next save or make-current of the agent,
  // after which they may be stale (the host can be set up since), so they go.
  const created = new Map<string, { revision: string; warnings: SaveWarning[] }>();
  const learningFile = (id: string, file: string) => `${agent(id)}/learning/files/${encodeURIComponent(file)}`;
  // A learning file reads as text (text/markdown), with its version as the ETag; a refusal is still JSON.
  const asFile = (r: { body: string; etag: string | null }): LearningFile => ({ text: r.body, etag: r.etag });
  const fileAccept = { accept: "text/markdown, application/json" };
  // Use the console's existing reads. Sends never wait for one, and a late response cannot undo a newer read.
  let latest = 0;
  let offered = false;
  async function capabilities() {
    const read = ++latest;
    let caps: Capabilities | undefined;
    try {
      caps = await call<Capabilities>("GET", "/capabilities");
      return caps;
    } finally {
      if (read === latest) offered = caps?.features?.messages?.time_zone === true;
    }
  }

  // A lost response leaves the key with its sender. Keep just the zone (including its absence) until it lands.
  const pending = new Map<string, string | undefined>();
  async function postWords<T>(path: string, body: object, key: string, writer: "person" | "generated" = "person") {
    if (!pending.has(key)) pending.set(key, writer === "person" && offered ? writerZone() : undefined);
    const result = await callTagged<T>("POST", path, {
      body: { ...body, time_zone: pending.get(key) },
      headers: { "idempotency-key": key },
    });
    pending.delete(key);
    return result;
  }

  return {
    capabilities,
    /** The session, on a server with accounts or without (`accounts`), with whether it may write a secret. */
    session: () => callTagged<SessionSecrets>("GET", "/auth/session").then((r) => ({ status: r.status, body: r.body as unknown })),
    signIn: (password: string) => call<{ signed_in: boolean }>("POST", "/auth/sign-in", { body: { password } }),
    /** Sets the owner's password. `importProjects`: the projects the owner ticked in setup's list (their candidates'
     *  ids), which the server imports once the password is set; with none ticked nothing is sent, and nothing imported. */
    setup: (password: string, code?: string, importProjects: readonly string[] = []) =>
      call<{ signed_in: boolean; importing?: boolean }>("POST", "/setup", { body: { password, ...(code ? { code } : {}), ...(importProjects.length ? { import: [...importProjects] } : {}) } }),
    /** `GET /v2/setup/import` (a serve extension, on a server on this machine only): before the owner is set, the
     *  projects setup's list offers and how many sessions they hold; after, to the signed-in owner, how the import asked for at setup stands. Null
     *  where the server offers none (`{ offer: false }`, or a 404: a server without accounts has no such route, and once
     *  the owner is set it is none to a caller not signed in) or refuses the read. */
    setupImport: (signal?: AbortSignal) => call<SetupImport | NoOffer>("GET", "/setup/import", { signal }).then((r) => ((r as Partial<NoOffer> | null)?.offer === false ? null : (r as SetupImport)), (e) => {
      if (e instanceof ClientError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }),
    /** Signs this browser out; every other browser stays signed in. */
    signOut: () => call<{ signed_out: boolean }>("POST", "/auth/sign-out", { body: {} }),
    /** `POST /v2/setup/code` (a serve extension, before the owner is set, with no credential): has the server print a new
     *  setup code to its log when the last one is expired or spent, and keeps one still good. Whether one was printed and
     *  when the code now good runs out; never the code. */
    setupCode: () => call<{ printed: boolean; expires_at: string }>("POST", "/setup/code", { body: {} }),
    /** Signs out every browser and phone signed in to this server, this one too. */
    signOutEverywhere: () => call<{ signed_out: boolean }>("POST", "/auth/sign-out-everywhere", { body: {} }),
    /** Counts and sums from the server's store, for Mission Control (`GET /v2/stats`, a serve extension). */
    stats: () => call<Stats>("GET", "/stats"),
    /** GET /v2/wrapped: a year of the work under the machine the server runs on (403 from any other server). */
    wrapped: (year?: number, signal?: AbortSignal) => call<Wrapped>("GET", `/wrapped${year === undefined ? "" : `?year=${year}`}`, { signal }),
    listRuns: (limit = 50, cursor?: string | null, filter?: RunsFilter) => call<{ runs: Run[]; next_cursor: string | null }>("GET", `/runs${runsQuery(limit, cursor, filter)}`).then(allAsAsking),
    /** Filtered before pagination; never reads a recent-history page as the active fleet. */
    listFactoryRuns: (scope: import("./v2").FactoryScope, cursor?: string | null, signal?: AbortSignal) => {
      const q = new URLSearchParams({ scope, limit: "50" });
      if (cursor) q.set("cursor", cursor);
      return call<import("./v2").FactoryRunPage>("GET", `/runs?${q}`, { signal }).then(allAsAsking);
    },
    /** The runs that need a person, newest start first, without the failed runs that ended before `failedSince`: the same
     *  instant with each page, since the cursor belongs to it. Without it, or from a server that doesn't know the parameter,
     *  failures of any age are among them (lib/needs `readNeeded`). */
    listRunsNeedingPerson: (cursor?: string | null, failedSince?: string) => {
      const q = new URLSearchParams({ scope: "needs_person", limit: "100" });
      if (failedSince) q.set("failed_since", failedSince);
      if (cursor) q.set("cursor", cursor);
      return call<import("./needs").NeedsPage>("GET", `/runs?${q}`).then(allAsAsking);
    },
    /** `filter`: one status and the archived runs only, or (the agent page's) just `archived`: the archived runs only (an
     *  archived agent's runs are all archived with it). */
    listAgentRuns: (id: string, limit = 50, cursor?: string | null, filter: RunsFilter | boolean = {}) => call<{ runs: Run[]; next_cursor: string | null }>("GET", `${agent(id)}/runs${runsQuery(limit, cursor, typeof filter === "boolean" ? { archived: filter } : filter)}`).then(allAsAsking),
    discoverNative: (project: string, runtime?: NativeRuntime) => call<{ machine_id: string; targets: NativeTarget[] }>("POST", "/native/discover", { body: { project, ...(runtime ? { runtime } : {}) } }),
    connectNative: (body: { project: string; runtime: NativeRuntime; selector: NativeSelector }) => call<{ agent: Agent; native: NativeBinding }>("POST", "/native/connect", { body }),
    sourceSync: (id: string) => call<SourceSyncStatus>("GET", `${agent(id)}/source`),
    setSourceSync: (id: string, enabled: boolean) => call<SourceSyncStatus>("PATCH", `${agent(id)}/source`, { body: { enabled } }),
    moveToAgentRun: (id: string) => call<{ agent: Agent; source: SourceSyncStatus }>("POST", `${agent(id)}/source/move`, { body: {} }),
    resolveSourceSync: (id: string, revision: string, snapshot: string) => call<{ agent: Agent; source: SourceSyncStatus }>("POST", `${agent(id)}/source/resolve`, { body: { revision, snapshot } }),
    reviewSourceProject: (id: string, receipts: SourceProjectReceipt[]) => call<SourceSyncStatus>("POST", `${agent(id)}/source/project-review`, { body: { receipts } }),
    bindSourceTool: (id: string, tool: string, server: string) => call<SourceSyncStatus>("POST", `${agent(id)}/source/tools`, { body: { tool, server } }),
    getNative: (id: string) => call<{ native: NativeBinding | null }>("GET", `${agent(id)}/native`),
    verifyNative: (id: string) => call<{ native: NativeBinding }>("POST", `${agent(id)}/native/verify`, { body: {} }),
    disconnectNative: (id: string) => call<{ native: NativeBinding }>("POST", `${agent(id)}/native/disconnect`, { body: {} }),
    observations: ({ days = 30, sessionId }: { days?: 7 | 30; sessionId?: string } = {}, signal?: AbortSignal) => {
      const query = new URLSearchParams({ days: String(days) });
      if (sessionId) query.set("session_id", sessionId);
      return call<Observations>("GET", `/observations?${query}`, { signal });
    },
    listConnectors: () => call<{ connectors: RemoteConnector[] }>("GET", "/connectors"),
    enrollConnector: (label?: string, capabilities?: ConnectorEnrollmentCapabilities) => call<ConnectorEnrollment>("POST", "/connectors/enrollment", { body: { ...(label?.trim() ? { label: label.trim() } : {}), ...(capabilities ? { capabilities } : {}) } }),
    upgradeConnectorSync: (connector_id: string, capabilities: ConnectorEnrollmentCapabilities) => call<ConnectorEnrollment>("POST", "/connectors/enrollment", { body: { connector_id, capabilities } }),
    revokeConnector: (id: string) => call<{ connector: RemoteConnector }>("DELETE", `/connectors/${encodeURIComponent(id)}`),
    listAgents: ({ archived = false, cursor }: { archived?: boolean; cursor?: string | null } = {}) => {
      const q = new URLSearchParams();
      if (archived) q.set("archived", "true");
      if (cursor) q.set("cursor", cursor);
      return call<{ agents: Agent[]; next_cursor: string | null }>("GET", `/agents${q.size ? `?${q}` : ""}`);
    },
    getAgent: async (id: string) => {
      const r = await callTagged<Agent>("GET", agent(id));
      const kept = created.get(id);
      return { agent: kept && kept.revision === r.body.revision && !r.body.warnings ? { ...r.body, warnings: kept.warnings } : r.body, etag: r.etag };
    },
    createAgent: async (body: { definition: Definition; skills?: Record<string, string> }) => {
      const made = await call<Agent>("POST", "/agents", { body });
      if (made.warnings?.length) created.set(made.agent_id, { revision: made.revision, warnings: made.warnings });
      return made;
    },
    /** Saves a new revision. `etag` is the revision the edit was made on: the server refuses the save (412) when another
     *  landed first. The answer's ETag is the new revision, for the next edit. */
    updateDefinition: async (id: string, body: { definition: Partial<Definition>; note?: string; skills?: Record<string, string> }, etag: string | null) => {
      const r = await callTagged<Agent>("PUT", `${agent(id)}/definition`, { body, headers: etag ? { "if-match": etag } : {} });
      created.delete(id);
      return { agent: r.body, etag: r.etag };
    },
    listRevisions: (id: string, cursor?: string | null) => call<{ revisions: { revision: string; version: number; current: boolean; note: string | null; created_at: string; kind: string; definition: Definition }[]; next_cursor: string | null }>("GET", `${agent(id)}/revisions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
    /** The complete immutable skill file set for the revision being edited. */
    getRevisionSkills: (id: string, revision: string) => call<{ revision: string; skills: Record<string, string> }>("GET", `${agent(id)}/revisions/${encodeURIComponent(revision)}/skills`),
    setCurrent: async (id: string, revision: string) => { const r = await call<Agent>("POST", `${agent(id)}/current`, { body: { revision } }); created.delete(id); return r; },
    archiveAgent: (id: string) => call<Agent>("POST", `${agent(id)}/archive`, { body: {} }),
    unarchiveAgent: (id: string) => call<Agent>("POST", `${agent(id)}/unarchive`, { body: {} }),
    /** What an agent learned: its corrections.md, its workflow drafts, the changes, and how its runs did. */
    agentLearning: (id: string) => call<AgentLearning>("GET", `${agent(id)}/learning`),
    /** corrections.md whole, its version (the If-Match of a write) and its cap. */
    corrections: async (id: string) => (await callTagged<Corrections>("GET", `${agent(id)}/learning/corrections`)).body,
    /** Replaces corrections.md whole, on the version `etag` (412 when it changed since: a run's correction, or another
     *  edit). The text goes as JSON, the one write the server takes under the page's session. The answer is the file as it
     *  now is, and its new version. */
    writeCorrections: (id: string, text: string, etag: string) => call<Corrections>("PUT", `${agent(id)}/learning/corrections`, { body: { text }, headers: { "if-match": etag } }),
    /** An agent's cost per run, run after run: its latest `limit` runs (the server's default when absent) and what the
     *  whole series shows. */
    learningCost: (id: string, limit?: number) => call<LearningCost>("GET", `${agent(id)}/learning/cost${limit ? `?limit=${limit}` : ""}`),
    learningPromotions: (id: string) => call<Promotions>("GET", `${agent(id)}/learning/promotions`),
    learningLoop: (id: string) => call<LearningLoop>("GET", `${agent(id)}/learning/loop`),
    /** The audit ledger of the agent's serving learned workflows: one row per finished audit, oldest first. */
    learningAudits: (id: string) => call<LearningAudits>("GET", `${agent(id)}/learning/audits`),
    learnedWorkflowRevisions: (id: string, name: string, limit?: number) => call<WorkflowRevisions>("GET", `${agent(id)}/learning/workflows/${encodeURIComponent(name)}/revisions${limit ? `?limit=${limit}` : ""}`),
    /** Starts a replay of one revision of a learned workflow on the server's default inputs (POST .../revisions/{digest}/replays):
     *  the owner's session only; 409 replay_conflict, agent_not_runnable or too few inputs of the agent's own runs for a check. */
    startLearnedWorkflowReplay: (id: string, name: string, digest: string) => call<ReplayStarted>("POST", `${replays(id, name, digest)}`, { body: {} }),
    /** A replay as it stands, and decided once its runs ended (GET .../replays/{replay_id}). */
    learnedWorkflowReplay: (id: string, name: string, digest: string, replay: string) => call<ReplayRead>("GET", `${replays(id, name, digest)}/${encodeURIComponent(replay)}`),
    learningLog: (id: string, cursor: string) => call<Page<LearningChange>>("GET", `${agent(id)}/learning/log?cursor=${encodeURIComponent(cursor)}`),
    /** A workflow draft's file (its workflow.json, or its README) whole, and its version. */
    readLearningFile: async (id: string, file: string) => asFile(await callTagged<string>("GET", learningFile(id, file), { headers: fileAccept, text: true })),
    /** Retires a workflow draft, by its README: no later run is given it, its record kept. 412 when it changed since `etag`. */
    retireWorkflow: async (id: string, readme: string, etag: string) => asFile(await callTagged<string>("POST", `${learningFile(id, readme)}/retire`, { body: {}, headers: { ...fileAccept, "if-match": etag }, text: true })),
    /** Approves a workflow draft that waits for the owner's OK, by its README, so later runs are given it; 412 when it
     *  changed since `etag`. */
    approveWorkflow: async (id: string, readme: string, etag: string) => asFile(await callTagged<string>("POST", `${learningFile(id, readme)}/approve`, { body: {}, headers: { ...fileAccept, "if-match": etag }, text: true })),
    /** A retired workflow draft made active again, by its README, on version `etag`: the owner's session only, and checked
     *  again as a new one is (POST …/learning/files/{file}/restore). */
    restoreWorkflow: async (id: string, readme: string, etag: string) => asFile(await callTagged<string>("POST", `${learningFile(id, readme)}/restore`, { body: {}, headers: { ...fileAccept, "if-match": etag }, text: true })),
    /** Forgets one of an agent's saved browser sign-ins (DELETE /agents/{id}/sign-ins/{key}): every vendor's under the key. */
    forgetSignIn: (id: string, key: string) => call<SignInForgotten>("DELETE", `${agent(id)}/sign-ins/${encodeURIComponent(key)}`),
    getRun: (id: string) => call<Run>("GET", run(id)).then(asAsking),
    /** An ended run's whole record as a share bundle (`agentrun.share/1`, every string scrubbed): what a judge reads. */
    runExport: (id: string, { signal }: { signal?: AbortSignal } = {}) => call<unknown>("GET", `${run(id)}/export`, { signal }),
    /** The run's recorded learning outcome: what its merge kept, what the checks refused, and its commits; null when it
     *  did not learn. */
    runLearningResult: (id: string) => call<RunLearningResultData | null>("GET", `${run(id)}/learning`),
    /** What the run's learning changed in its agent's learning folder, file by file (each with its patch, or why it is
     *  withheld). */
    runLearningDiff: (id: string) => call<LearningDiff>("GET", `${run(id)}/learning/diff`),
    /** The run's learning (GET /v2/runs/{id}/learning): with `used`, the learned workflows it called. Null for a run that
     *  does not learn. */
    runLearning: (id: string) => call<RunLearningRead>("GET", `${run(id)}/learning`),
    /** The run's computer, every kind with a screen: off, none or live with its viewer, and who drives (GET /v2/runs/{id}/computer). */
    runComputer: (id: string) => call<RunComputer>("GET", `${run(id)}/computer`),
    /** The owner takes the run's desktop or phone (a browser is taken in its own viewer): `pending` until the agent's step
     *  in flight ends, then the person's. The owner's password session only. */
    takeOverComputer: (id: string) => call<ComputerHoldAnswer>("POST", `${run(id)}/computer/take-over`, { body: {} }),
    /** Hands the run's computer back, every kind: answers the agent's ask (`outcome`, done when not given), else ends the
     *  owner's take. The first answer wins. The owner's password session only. */
    handBackComputer: (id: string, outcome?: HandBackOutcome) => call<ComputerHoldAnswer>("POST", `${run(id)}/computer/hand-back`, { body: outcome ? { outcome } : {} }),
    /** Hides a run from the runs list (or shows it again), its history kept. The answer is the run. */
    archiveRun: (id: string) => call<Run>("POST", `${run(id)}/archive`, { body: {} }).then(asAsking),
    unarchiveRun: (id: string) => call<Run>("POST", `${run(id)}/unarchive`, { body: {} }).then(asAsking),
    /** Raises an agentic run's spend cap (only a raise: above its current cap, else 422). A run paused at its cap goes on
     *  (`resumed`); an ended run is 409 not_continuable. */
    raiseCap: (id: string, maxCostUsd: number, afterMessageId?: string | null) => call<RaiseAnswer>("PATCH", run(id), { body: { max_cost_usd: maxCostUsd, ...(afterMessageId !== undefined ? { after_message_id: afterMessageId } : {}) } }),
    /** Grades an ended run's answer right or wrong (PUT /v2/runs/{id}/grade): a later grade replaces it. The answer says
     *  the feedback round it opened the run again on (`feedback`), if any. */
    gradeRun: (id: string, body: GradeBody) => call<GradeAnswer>("PUT", `${run(id)}/grade`, { body }),
    /** Starts a run. The server answers 202 with the run; the same key with the same body answers with that same run.
     *  `labels`: the caller's own, set once here (a race's lane carries its race's). */
    startRun: async (agentId: string, body: { input: unknown; revision?: string; effort?: string; max_cost_usd?: number; file_ids?: string[]; labels?: Record<string, string>; project_id?: string }, idempotencyKey: string, writer?: "person" | "generated") => {
      const r = await postWords<Run>(`${agent(agentId)}/runs`, body, idempotencyKey, writer);
      return { run: r.body, status: r.status };
    },
    getTimeline: (id: string, { after, waitMs, signal }: { after?: number; waitMs?: number; signal?: AbortSignal } = {}) => {
      const q = new URLSearchParams();
      if (after !== undefined) q.set("after", String(after));
      if (waitMs !== undefined) q.set("wait_ms", String(waitMs));
      return call<TimelinePage>("GET", `${run(id)}/timeline${q.size ? `?${q}` : ""}`, { signal });
    },
    listFiles: (id: string) => call<RunFiles>("GET", `${run(id)}/files`),
    /** Deletes an upload (`DELETE /v2/files/{id}`): one the person removed before a run named it. */
    deleteUpload: (fileId: string) => call<string>("DELETE", `/files/${encodeURIComponent(fileId)}`),
    /** A run's file as text, under the run's own cut (`?cut=run`): each held value and secret shape cut, the text withheld
     *  whole where a value still shows in another form (a split literal, one piece a line). The share export and a grader
     *  read a run's file the same way. The raw bytes are the file's own route (fileUrl), a download alone. */
    readFile: async (id: string, path: string) => call<string>("GET", `${runFile(id, path)}?cut=run`, { text: true }),
    /** One send, one key: a retry of the same send reuses its key, so the server keeps the first request's identity. */
    /** `askedAt`: the question this answers, by when it was asked: refused (412) once the run waits on another, or on none. */
    sendMessage: (id: string, content: string, idempotencyKey: string, askedAt?: string) =>
      postWords<{ mode: string; message_id: string }>(`${run(id)}/messages`, { content, ...(askedAt ? { question_asked_at: askedAt } : {}) }, idempotencyKey).then((r) => r.body),
    /** A workflow run's graph, live: each node's state, its decisions and tool calls, and the totals. */
    getRunGraph: (id: string, signal?: AbortSignal) => call<RunGraph>("GET", `${run(id)}/graph`, { signal }),
    /** A run's trace: each model request and tool call as a span, with its time, tokens and cost. */
    runTrace: (id: string, signal?: AbortSignal) => call<RunTrace>("GET", `${run(id)}/trace`, { signal }),
    /** A run's cost line by line (GET /v2/runs/{id}/usage): by model, by the vendor that charged for a tool, by browser provider. */
    runUsage: (id: string, signal?: AbortSignal) => call<RunUsage>("GET", `${run(id)}/usage`, { signal }),
    /** Pauses a workflow run: calls in flight finish, and no new node starts until it resumes. */
    pauseRun: (id: string) => call<{ paused: boolean }>("POST", `${run(id)}/pause`, { body: {} }),
    resumeRun: (id: string) => call<{ paused: boolean }>("POST", `${run(id)}/resume`, { body: {} }),
    /** The server's own check of a workflow (the DSL's validator, no code run, nothing stored). 404 on a server without it. */
    validateWorkflow: (body: { workflow: unknown; tools?: string[]; tool_settings?: Record<string, unknown>; approvals?: string }, signal?: AbortSignal) => call<WorkflowCheck>("POST", "/workflows/validate", { body, signal }),
    /** GET /v2/stats with its `analytics` bounded: runs started at or after `from`, of `agent`. Every other number is the
     *  whole store's. */
    statsOver: ({ from, agent: of }: { from?: string; agent?: string }) => {
      const q = new URLSearchParams();
      if (from) q.set("from", from);
      if (of) q.set("agent", of);
      return call<Stats>("GET", `/stats${q.size ? `?${q}` : ""}`);
    },
    /** A run file's URL on this origin, for a download's link or a recording's player: the session cookie goes with it.
     *  None for a path with a "." or ".." segment, which the reads above and below refuse: it is called as a page draws,
     *  so a page leaves that file's link or player out rather than fail. */
    fileUrl: (id: string, path: string): string | undefined => {
      const route = runFileRoute(id, path);
      return route === undefined ? undefined : `${base}${route}`;
    },
    /** A run file's bytes as a Blob (a page image the workflow views draw), read as every other request is: the same
     *  credentials, a 401 ending the session, a restart ridden out. */
    readFileBlob: async (id: string, path: string, signal?: AbortSignal) => call<Blob>("GET", runFile(id, path), { blob: true, signal, headers: { accept: "*/*" } }),
    /** The fal models an agent can pick, priced models alone (the operator's list on the gateway, fal's catalog on the
     *  server's own fal key): read-only, never a price to set. */
    falModels: (query: FalModelsQuery = {}, signal?: AbortSignal) => {
      const params = new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
      return call<FalModelsPage>("GET", `/settings/fal/models${params.size ? `?${params}` : ""}`, { signal });
    },
    /** The tool keys and where each field is set, never a value (a serve extension; 404 on a server without it). */
    listToolKeys: () => call<ToolKeys>("GET", "/settings/tool-keys"),
    /** Saves the given fields of one key (204); its other fields stay. No Idempotency-Key: the same PUT twice is the same
     *  state, and the server keeps no record of a body that holds the values. */
    saveToolKey: (id: string, values: Record<string, string>) => call<unknown>("PUT", `/settings/tool-keys/${encodeURIComponent(id)}`, { body: { values } }),
    removeToolKey: (id: string) => call<unknown>("DELETE", `/settings/tool-keys/${encodeURIComponent(id)}`),
    /** Each plan-billed recipe's keys and which are saved, never a value (a serve extension; 404 on a server without it). */
    listHarnessKeys: () => call<HarnessKeys>("GET", "/settings/harness-keys"),
    /** Saves one key of a plan-billed recipe for that harness alone (204). The owner's session alone; no Idempotency-Key,
     *  as a tool key's save has none. */
    saveHarnessKey: (harness: string, key: string, value: string) => call<unknown>("PUT", `/settings/harness-keys/${encodeURIComponent(harness)}/${encodeURIComponent(key)}`, { body: { value } }),
    removeHarnessKey: (harness: string, key: string) => call<unknown>("DELETE", `/settings/harness-keys/${encodeURIComponent(harness)}/${encodeURIComponent(key)}`),
    /** This server's ChatGPT sign-in, never a token (a serve extension; 404 on a server without it). */
    chatGPT: () => call<unknown>("GET", "/settings/chatgpt"),
    /** Starts a sign-in: OpenAI's page to open. A new start cancels the one waiting. */
    startChatGPT: () => call<ChatGPTStart>("POST", "/settings/chatgpt/sign-in"),
    /** Finishes the sign-in that waits with the whole address its tab ended on. */
    finishChatGPT: (redirectUrl: string) => call<ChatGPTView>("POST", "/settings/chatgpt/sign-in/finish", { body: { redirect_url: redirectUrl } }),
    /** Signs out here and revokes the sign-in at OpenAI: whether OpenAI confirmed it (`revoked`), and when it didn't, what
     *  to do (`message`). A server from before the answer had a body says nothing (204, an empty text). */
    signOutChatGPT: () => call<ChatGPTSignOut | "">("DELETE", "/settings/chatgpt"),
    /** Claude Code's login on this machine: on or off, and what the CLI says of it (404 where the server has it off). */
    claudeLogin: () => call<unknown>("GET", "/settings/claude-login"),
    /** Turns it on at `place`, with the owner's word that they alone run agents here. */
    turnOnClaudeLogin: (place: ClaudeLoginView["place"]) => call<ClaudeLoginView>("PUT", "/settings/claude-login", { body: { place, only_me: true } }),
    turnOffClaudeLogin: () => call<ClaudeLoginView>("DELETE", "/settings/claude-login"),
    /** Starts the CLI's own sign-in on the server's machine, which opens a browser there. */
    startClaudeLogin: () => call<ClaudeLoginView>("POST", "/settings/claude-login/login"),
    /** Signs out of AgentRun's own login and turns the mode off: whether all of the login is gone (ClaudeLoginSignOut), and
     *  the view. */
    signOutClaudeLogin: () => call<ClaudeLoginSignOut>("POST", "/settings/claude-login/sign-out"),
    /** The model gateway in force: the environment's, the one saved here, or none. Never its key. */
    modelGateway: () => call<ModelGateway>("GET", "/settings/model-gateway"),
    /** Saves the gateway and puts it in force, with no restart. */
    saveModelGateway: (body: ModelGatewayBody) => call<ModelGateway>("PUT", "/settings/model-gateway", { body }),
    /** Removes the saved gateway and its key: the provider keys are back in force. */
    removeModelGateway: () => call<ModelGateway>("DELETE", "/settings/model-gateway"),
    /** Asks a gateway which models it lists: the form's address and key when given, else the one in force. */
    testModelGateway: (body: { base_url?: string; api_key?: string | null }) => call<ModelGatewayTest>("POST", "/settings/model-gateway/test", { body }),
    /** This machine, its Ollama, the free local model recommended for them and the pull here (the owner's session alone; 404
     *  on a server without it). */
    localModel: () => call<LocalModel>("GET", "/settings/local-model"),
    /** Starts pulling the recommended `tag` into the Ollama here; its progress is on localModel. */
    pullLocalModel: (tag: string) => call<LocalModel>("POST", "/settings/local-model/pull", { body: { tag } }),
    /** Each kind of computer, whether this server offers it and why not, and its providers with their keys by name, never a
     *  value. */
    computers: () => call<Computers>("GET", "/computers"),
    runningComputers: () => call<RunningComputers>("GET", "/computers/running"),
    /** Saves a provider's keys, declared names only; null removes one. No Idempotency-Key: the same PUT twice is the same
     *  state. The answer is the provider, never a value. */
    saveComputerKeys: (provider: string, keys: ComputerKeysBody) => call<ComputerProvider>("PUT", `/computers/${encodeURIComponent(provider)}/keys`, { body: keys }),
    /** One account-level read of a provider with its saved keys; it never makes a computer. */
    testComputer: (provider: string) => call<ComputerTest>("POST", `/computers/${encodeURIComponent(provider)}/test`),
    /** Each picked key's choices, read from the vendor with the provider's saved keys (Orgo's workspaces); it never makes a
     *  computer. */
    computerChoices: (provider: string) => call<ComputerChoices>("GET", `/computers/${encodeURIComponent(provider)}/choices`),
    /** A code that pairs a person's own computer: its driver, on any OS, trades it for its own token, once, before it
     *  expires. No Idempotency-Key: a second POST is a second code, and the first still pairs until it expires. */
    createPairing: () => call<Pairing>("POST", "/computers/pairings"),
    /** Removes a paired computer (204): its token ends, its socket closes, and a run holding it loses it. */
    removeComputer: (id: string) => call<unknown>("DELETE", `/computers/${encodeURIComponent(id)}`),
    /** Archil (Mode 2): on or off, its disk settings and its key by name, never a value. */
    archil: () => call<Archil>("GET", "/workspace/archil"),
    /** Turns Archil on, or changes it: the settings replaced, the key given sealed (null removes it). The answer is the view. */
    saveArchil: (body: ArchilBody) => call<Archil>("PUT", "/workspace/archil", { body }),
    /** Turns Archil off (back to Mode 1); its key is kept. The answer is the view. */
    archilOff: () => call<Archil>("DELETE", "/workspace/archil"),
    /** One listing of the disk's root with the saved key. */
    testArchil: () => call<ArchilTest>("POST", "/workspace/archil/test"),
    /** EXPERIMENTAL: the workspace's own disk, its folders and each agent's; null until it is made. */
    workspaceDisk: () => call<WorkspaceDisk>("GET", "/workspace/disk"),
    /** The files of the workspace's disk under `under` (a folder from the disk's root), as the disk's list gives them. */
    workspaceDiskFiles: (under: string) => call<WorkspaceDiskFiles>("GET", `/workspace/disk/files?under=${encodeURIComponent(under)}`),
    /** Makes the workspace's disk, or lays it out again (a file people edited is kept). */
    ensureWorkspaceDisk: () => call<WorkspaceDiskMade>("POST", "/workspace/disk"),
    /** A file of the workspace's disk, as text; refused for a path with a "." or ".." segment (a URL would drop or climb it). */
    readWorkspaceDiskFile: (path: string) => call<string>("GET", diskFileRoute(path), { text: true }),
    /** Writes a file under desk/ or an agent's folder, whole, as JSON {content} (a session's writes are JSON). */
    writeWorkspaceDiskFile: (path: string, content: string) => call<WorkspaceDiskFile>("PUT", diskFileRoute(path), { body: { content } }),
    /** The API keys made for this server's apps, never a key (a serve extension). */
    apiKeys: () => call<ApiKeys>("GET", "/settings/api-keys"),
    /** Makes a key named `name`: its value is in the answer (`api_key`), this once. No Idempotency-Key: its record would
     *  keep the key, and a second POST is a second key. */
    createApiKey: (name: string) => call<ApiKeyMade>("POST", "/settings/api-keys", { body: { name } }),
    /** Revokes a key (204): it opens nothing from now on. */
    revokeApiKey: (id: string) => call<unknown>("DELETE", `/settings/api-keys/${encodeURIComponent(id)}`),
    /** The webhook, never its secret (a serve extension). */
    webhook: () => call<Webhook>("GET", "/settings/webhook"),
    /** Sets the webhook's URL; the first PUT makes its secret and answers it, once (`secret`). */
    saveWebhook: (url: string) => call<WebhookSaved>("PUT", "/settings/webhook", { body: { url } }),
    removeWebhook: () => call<unknown>("DELETE", "/settings/webhook"),
    /** A new signing secret for the webhook's URL, shown this once; the old one signs nothing from now on. No body. */
    rotateWebhookSecret: () => call<WebhookRotated>("POST", "/settings/webhook/secret"),
    /** A `webhook.test` message, tried once now: its attempt. */
    testWebhook: () => call<WebhookAttempt>("POST", "/settings/webhook/test", { body: {} }),
    /** Slack, never its URL (a serve extension). */
    slack: () => call<Slack>("GET", "/settings/slack"),
    /** Saves Slack's URL (the owner's session alone), its events, or both: the answer is Slack as saved, never the URL. */
    saveSlack: (body: SlackBody) => call<Slack>("PUT", "/settings/slack", { body }),
    removeSlack: () => call<unknown>("DELETE", "/settings/slack"),
    /** A test message, posted once now: its attempt. */
    testSlack: () => call<SlackAttempt>("POST", "/settings/slack/test", { body: {} }),
    /** Slack's last attempts, newest first. */
    slackDeliveries: () => call<{ attempts: SlackAttempt[] }>("GET", "/settings/slack/deliveries"),
    /** A message of Slack's log posted again, once now: its attempt. */
    redeliverSlack: (id: string) => call<SlackAttempt>("POST", `/settings/slack/deliveries/${encodeURIComponent(id)}/redeliver`, { body: {} }),
    /** The server's email account, never its password (a serve extension). */
    emailAccount: () => call<EmailAccount>("GET", "/settings/email"),
    /** Saves the account: the server seals its password and answers the account without it. */
    saveEmailAccount: (body: EmailAccountBody) => call<EmailAccount>("PUT", "/settings/email", { body }),
    removeEmailAccount: () => call<unknown>("DELETE", "/settings/email"),
    /** Signs in to IMAP and SMTP, sending nothing and saving nothing: `body`'s account, or the saved one (its password
     *  standing in for one left out). */
    testEmailAccount: (body: EmailTestBody = {}) => call<EmailTest>("POST", "/settings/email/test", { body }),
    /** The last attempts, newest first. */
    /** Triggers (serve's trigger/1): schedules and webhooks, each starting an agent's capped runs. */
    listTriggers: () => call<{ triggers: Trigger[] }>("GET", "/triggers"),
    getTrigger: (id: string) => call<Trigger>("GET", trigger(id)),
    /** A trigger made: under `key` (Idempotency-Key), so a retry answers the same trigger, a webhook's with `note` in place
     *  of its secret, which the first answer showed once. */
    createTrigger: (body: TriggerCreate, key: string) => call<TriggerMade>("POST", "/triggers", { body, headers: { "idempotency-key": key } }),
    /** A webhook trigger's new signing secret, shown this once; the old one signs nothing from now on. */
    /** No body: the route refuses any, `{}` too, and makes the new secret itself. */
    rotateTriggerSecret: (id: string) => call<TriggerSecret>("POST", `${trigger(id)}/secret`),
    /** A stream trigger's secret is Stream's own: given as `secret` (PUT), sealed there, answered with its metadata alone. */
    setTriggerSecret: (id: string, secret: string) => call<TriggerSecretSet>("PUT", `${trigger(id)}/secret`, { body: { secret } }),
    /** A trigger from an app answers `composio` beside it when Composio could not follow a pause or resume. */
    updateTrigger: (id: string, body: TriggerInput) => call<TriggerUpdated>("PATCH", trigger(id), { body }),
    /** None (204), or `composio`'s note when Composio could not follow the delete. */
    deleteTrigger: (id: string) => call<TriggerDeleted>("DELETE", trigger(id)),
    /** Runs a schedule now: `key` is the click's own Idempotency-Key, so the same click sent again fires once. */
    fireTrigger: (id: string, key: string) => call<Firing>("POST", `${trigger(id)}/fire`, { body: {}, headers: { "idempotency-key": key } }),
    /** Its last firings, newest first. */
    triggerFirings: (id: string) => call<{ firings: Firing[] }>("GET", `${trigger(id)}/firings`),
    webhookDeliveries: () => call<{ attempts: WebhookAttempt[] }>("GET", "/settings/webhook/deliveries"),
    /** A message of the log sent again, once now, under its webhook-id: its attempt. */
    redeliverWebhook: (id: string) => call<WebhookAttempt>("POST", `/settings/webhook/deliveries/${encodeURIComponent(id)}/redeliver`, { body: {} }),
    /** The server's provider per capability that has a choice (its default where it sets none). */
    /** Remote MCP servers (a serve extension): a read shows a credential's state, never its value. A preview stores
     *  nothing; a save with no credential in `auth` keeps the sealed one. */
    /** The templates this server offers. */
    listTemplates: () => call<{ templates: TemplateView[] }>("GET", "/templates"),
    /** The marketplace's templates, as the server read them: always 200, its `state` saying whether it could. */
    listMarketplaceTemplates: () => call<MarketplaceList>("GET", "/marketplace/templates"),
    /** Makes a template's agent (and its triggers) under one Idempotency-Key: the same request again answers what it did. */
    applyTemplate: (name: string, body: TemplateApply, idempotencyKey: string) =>
      call<TemplateApplied>("POST", `/templates/${encodeURIComponent(name)}/apply`, { body, headers: { "idempotency-key": idempotencyKey } }),
    /** A package read from GitHub at a commit and checked: a dry run stores nothing; the first from a publisher needs
     *  `trust_publisher`. */
    importTemplate: (source: string, options: { dryRun?: boolean; trustPublisher?: boolean } = {}) =>
      call<TemplateImported>("POST", "/templates/import", { body: { source, ...(options.dryRun ? { dry_run: true } : {}), ...(options.trustPublisher ? { trust_publisher: true } : {}) } }),
    /** An imported package removed (a bundled one is 403). */
    deleteTemplate: (id: string) => call<unknown>("DELETE", `/templates/${encodeURIComponent(id)}`),
    listMcpServers: () => call<{ servers: McpServer[] }>("GET", "/settings/mcp-servers"),
    /** `name`: the saved server an edit form previews, so its address as shown (origin and `/…`) is previewed at the saved endpoint. */
    previewMcpServer: (url: string, auth: McpAuth, name?: string) => call<McpPreview>("POST", "/settings/mcp-servers/preview", { body: { url, auth, ...(name ? { name } : {}) } }),
    /** Sends no prices: the server keeps the saved ones for the tools still listed at the same address. `toolkit` only
     *  when given (null clears it); left out, the server keeps what it has. The source is never sent: what made it. */
    /** A change that moves a Composio server off Composio answers `composio` beside it: what it removed there. */
    saveMcpServer: (name: string, url: string, auth: McpAuth, kind: { toolkit?: string | null } = {}) => call<McpServer & { composio?: { removed: boolean; note: string } }>("PUT", mcpServer(name), { body: { url, auth, ...kind } }),
    /** The Composio preset: a toolkit's actions, for the picker (the owner's session alone; the key goes to Composio). */
    composioTools: (api_key: string, toolkit: string, signal?: AbortSignal) => call<ComposioTools>("POST", "/settings/mcp-servers/composio/tools", { body: { api_key, toolkit }, signal }),
    /** The Composio preset's toolkit picker: the toolkits Composio offers, by name (the owner's session alone). */
    composioToolkits: (api_key: string, signal?: AbortSignal) => call<{ toolkits: ComposioToolkit[]; connected?: ComposioConnection[] }>("POST", "/settings/mcp-servers/composio/toolkits", { body: { api_key }, signal }),
    /** Has Composio make a managed MCP server for the chosen actions and saves it as an MCP server; `connect_url` when the
     *  toolkit needs the person's account connected; `not_served` names chosen actions Composio's server left out. */
    saveComposioServer: (name: string, api_key: string, toolkit: string, tools: string[], account: { user_id?: string; auth_config_id?: string } = {}) => call<{ server: McpServer; connect_url?: string; not_served?: string[]; composio?: { removed: boolean; note: string } }>("PUT", `${mcpServer(name)}/composio`, { body: { api_key, toolkit, tools, ...account } }),
    refreshMcpServer: (name: string) => call<McpRefresh>("POST", `${mcpServer(name)}/refresh`, { body: {} }),
    /** 204 when it is gone; 200 with a note when a Composio server it made could not be removed there (the row is gone either way). */
    deleteMcpServer: (name: string) => call<{ deleted: true; composio?: { removed: boolean; note: string } } | undefined>("DELETE", mcpServer(name)),
    /** A saved Composio server's toolkit's events, for a trigger from an app. */
    composioEvents: (name: string) => call<ComposioEvents>("GET", `${mcpServer(name)}/composio/events`),
    /** A saved Composio server's triggers, and where its project's webhook subscription sends events. */
    composioTriggers: (name: string) => call<ComposioTriggers>("GET", `${mcpServer(name)}/composio/triggers`),
    /** Rotates the subscription's secret on Composio and keeps the new one here: no secret in the answer. */
    rotateComposioSecret: (name: string) => call<{ rotated: true }>("POST", `${mcpServer(name)}/composio/rotate-secret`, { body: {} }),
    /** Deletes the project's subscription on Composio once no trigger uses it. */
    deleteComposioSubscription: (name: string) => call<{ deleted: true }>("DELETE", `${mcpServer(name)}/composio/subscription`),
    /** Starts an OAuth sign-in to the server at `url`: the page the person opens to approve it. */
    startMcpSignIn: (name: string, body: { url: string; scopes?: string[]; client_id?: string; client_secret?: string; toolkit?: string | null }) => call<{ authorization_url: string }>("POST", `${mcpServer(name)}/oauth/start`, { body }),
    /** The private-network hosts an MCP server's authorization server may be on; none by default. */
    mcpPrivateHosts: () => call<McpPrivateHosts>("GET", "/settings/mcp-servers/oauth/private-hosts"),
    /** Replaces them (the owner's password session alone): the list as the server keeps it. */
    saveMcpPrivateHosts: (hosts: string[]) => call<McpPrivateHosts>("PUT", "/settings/mcp-servers/oauth/private-hosts", { body: { hosts } }),
    /** The keys granted to agents' panes from 1Password: names and references, never a value. */
    secretGrants: () => call<SecretGrants>("GET", "/settings/secret-grants"),
    /** Replaces them whole (the owner's password session alone): the list as the server keeps it. */
    saveSecretGrants: (grants: SecretGrant[]) => call<SecretGrants>("PUT", "/settings/secret-grants", { body: { grants } }),
    /** Whether this server has a GitHub App, and the App when it does: always a 200, `{connected: false}` with none. */
    githubConnection: () => call<GitHubStatus>("GET", "/integrations/github"),
    /** Starts connecting one: the form the browser posts to GitHub. 409 github_already_connected, github_no_public_url or
     *  github_no_seal_key, in the server's words. */
    connectGitHub: (org?: string, contents?: "write") => call<GitHubConnectStart>("POST", "/integrations/github/connect", { body: { ...(org ? { org } : {}), ...(contents ? { contents } : {}) } }),
    /** The repositories the App is installed on, as GitHub lists them now. 409 github_not_connected with no App. */
    githubRepositories: () => call<GitHubRepositories>("GET", "/integrations/github/repositories"),
    /** Suggested agents: each scanned repository and its suggestions (open and created). */
    listSuggestions: (repo?: string) => call<SuggestionsList>("GET", `/suggestions${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`),
    /** Starts a scan of a repository (or answers the one still running). */
    scanRepository: (repo: string) => call<ScanStarted>("POST", "/suggestions/scans", { body: { repo } }),
    /** `name`: the agent's name a create would be sent; the files come rendered with it. */
    getSuggestion: (id: string, name?: string) => call<SuggestionDetail>("GET", `/suggestions/${encodeURIComponent(id)}${name ? `?name=${encodeURIComponent(name)}` : ""}`),
    discardSuggestion: (id: string) => call<Suggestion>("POST", `/suggestions/${encodeURIComponent(id)}/discard`, { body: {} }),
    restoreSuggestion: (id: string) => call<Suggestion>("POST", `/suggestions/${encodeURIComponent(id)}/restore`, { body: {} }),
    /** Pushes the agent's package and client on a new branch, makes the agent here and opens the pull request. 409
     *  github_permission_missing (details: missing, permissions_url, installation_url) before anything is written. */
    createSuggestedAgent: (id: string, name?: string) => call<SuggestionCreated>("POST", `/suggestions/${encodeURIComponent(id)}/create`, { body: name ? { name } : {} }),
    /** Disconnects it: every GitHub trigger turns off; the note says what to delete on GitHub. */
    disconnectGitHub: () => call<GitHubDisconnected>("DELETE", "/integrations/github"),
    toolSettings: () => call<ToolSettings>("GET", "/settings/tools"),
    /** Replaces the server's providers: a capability the body leaves out takes its default. The answer is each one's now. */
    saveToolSettings: (settings: ToolSettings) => call<ToolSettings>("PUT", "/settings/tools", { body: settings }),
    stop: (id: string) => call<unknown>("POST", `${run(id)}/stop`, { body: {} }),
    /** Answers the tool call the run waits on the owner's approval of (`pending.id`, approvals/1): 204. The owner's
     *  password session alone may (a token is 403); the first answer wins, so the same one again is 204 and another 409
     *  `not_continuable` with `details: { reason: "already_answered", decision }`. `note`: with deny, the reason the model
     *  is told; sent only when given. */
    /** `confirmed`: the second confirm an allow of a destructive call needs (`confirm_destructive`). */
    answerApproval: (id: string, approvalId: string, decision: "allow" | "deny", note?: string, confirmed?: true) =>
      call<unknown>("POST", `${run(id)}/approvals/${encodeURIComponent(approvalId)}`, { body: { decision, ...(note ? { note } : {}), ...(confirmed ? { confirm_destructive: true } : {}) } }),
    /** Named projects under `<data>/projects/<slug>/` (projects/1). */
    listProjects: () => call<ProjectList>("GET", "/projects"),
    createProject: (body: ProjectCreate, idempotencyKey?: string) =>
      call<Project>("POST", "/projects", { body, ...(idempotencyKey ? { headers: { "idempotency-key": idempotencyKey } } : {}) }),
    getProject: (id: string) => call<Project>("GET", project(id)),
    listProjectFiles: (id: string) => call<ProjectFileList>("GET", `${project(id)}/files`),
    readProjectFile: async (id: string, path: string) => call<string>("GET", `${projectFile(id, path)}?cut=run`, { text: true }),
    projectFileUrl: (id: string, path: string): string | undefined => {
      const route = projectFileRoute(id, path);
      return route === undefined ? undefined : `${base}${route}`;
    },
    readProjectFileBlob: async (id: string, path: string, signal?: AbortSignal) => call<Blob>("GET", projectFile(id, path), { blob: true, signal, headers: { accept: "*/*" } }),
    /** Missions over native team + wake lead runs (missions/1). */
    listMissions: (projectId?: string) => call<MissionList>("GET", `/missions${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ""}`),
    createMission: (body: MissionCreate, idempotencyKey?: string) =>
      call<MissionDetail>("POST", "/missions", { body, ...(idempotencyKey ? { headers: { "idempotency-key": idempotencyKey } } : {}) }),
    getMission: (id: string) => call<MissionDetail>("GET", mission(id)),
    stopMission: (id: string, { idempotencyKey, lastMessageId }: { idempotencyKey?: string; lastMessageId?: string } = {}) => {
      const query = lastMessageId !== undefined ? `?last_message_id=${encodeURIComponent(lastMessageId)}` : "";
      return call<MissionStopResult>("POST", `${mission(id)}/stop${query}`, {
        body: {},
        ...(idempotencyKey ? { headers: { "idempotency-key": idempotencyKey } } : {}),
      });
    },
    cancel: (id: string) => call<unknown>("POST", `${run(id)}/cancel`, { body: {} }),
  };
}

/** Every item of a listing the server pages (`next_cursor`), read to its end (at most `max` pages). */
export async function allPages<P extends { next_cursor: string | null }, T>(page: (cursor: string | null) => Promise<P>, items: (p: P) => T[], max = 100): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < max; i++) {
    const p = await page(cursor);
    out.push(...items(p));
    if (!p.next_cursor) break;
    cursor = p.next_cursor;
  }
  return out;
}

/** The most pages newestRuns reads: each page of runs gets at least one run further, so a server that keeps answering a
 *  cursor ends here. */
const RUN_PAGES_MOST = 40;

/** The newest `want` runs of a list, each once, and whether the list has more. A page of runs can hold fewer than its
 *  limit, or none, while more follow (the server ends a page early while it builds runs again), so this reads on by
 *  `next_cursor` until it has them all. A run started between two reads shifts the next page onto one already read. */
export async function newestRuns(page: (limit: number, cursor: string | null) => Promise<{ runs: Run[]; next_cursor: string | null }>, want: number): Promise<{ runs: Run[]; more: boolean }> {
  const runs = new Map<string, Run>();
  let cursor: string | null = null;
  for (let i = 0; i < RUN_PAGES_MOST; i++) {
    const read = await page(Math.min(want, 50), cursor);
    for (const run of read.runs) if (!runs.has(run.run_id)) runs.set(run.run_id, run);
    cursor = read.next_cursor;
    if (!cursor || runs.size >= want) break;
  }
  return { runs: [...runs.values()].slice(0, want), more: !!cursor || runs.size > want };
}

/** Follows a run's timeline from its cursor until the server says the timeline is final and has no more rows (or
 *  `signal` aborts), handing the merged rows to `onRows` after each page. With no `onRows` it watches the run's status
 *  alone: each page goes to `onPage` and only the cursor is kept, no row is merged or held. A request in flight when
 *  `signal` aborts is cancelled, and nothing after the abort is published. Resolves with the last page. */
export async function follow(
  v2: Client,
  runId: string,
  { onRows, onPage, signal, waitMs = 25000, minDelayMs = 250 }: { onRows?: (rows: TimelineRow[]) => void; onPage?: (page: TimelinePage) => void; signal?: AbortSignal; waitMs?: number; minDelayMs?: number },
): Promise<TimelinePage> {
  let rows: TimelineRow[] = [];
  let after: number | undefined;
  let last: TimelinePage | undefined;
  while (!signal?.aborted) {
    const page = await v2.getTimeline(runId, after === undefined ? { signal } : { after, waitMs, signal }).catch((e) => { if (signal?.aborted) return null; throw e; });
    if (!page || signal?.aborted) break;
    last = page;
    if (onRows) rows = applyPage(rows, page);
    onPage?.(page);
    onRows?.(rows);
    if (page.final && !page.has_more) break;
    after = page.next_after;
    const delay = Math.max(minDelayMs, page.unchanged ? (page.poll_after_ms ?? 0) : 0);
    if (delay) await new Promise((r) => setTimeout(r, delay));
  }
  return last as TimelinePage;
}
