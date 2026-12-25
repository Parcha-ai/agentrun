import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import type { AgentEntry } from "../agents-store.js";
import { ApiError } from "../errors.js";
import { type GitHubConnect, type GitHubConnection, INSTALLED_PATH, startedHere as gitHubStartedHere, stateCookie } from "../github-connection.js";
import { overHttps, ownOrigin } from "../page.js";
import { logLine } from "../print.js";
import { SCOUT_TEMPLATE, Suggestions, type SuggestionsDeps } from "../suggestions.js";
import type { TemplateRegistry, Package } from "../templates.js";
import { isObject, type Json } from "../validate.js";
import type { StoreTurn } from "../store-turn.js";
import { scopedSettings, WORKSPACE_NO_GITHUB, workspaceNow } from "../workspace-scope.js";
import { RowCutUnserved } from "../row-cut-pool.js";
import { CutNotReadYet } from "../run-cut.js";

interface GitHubRouteDeps extends Pick<SuggestionsDeps, "settings" | "startScan" | "cancelScan" | "makeAgent" | "publicUrl" | "used"> {
  readonly github: Pick<GitHubConnection, "view" | "settingsUrl" | "remove">;
  readonly githubConnect: Pick<GitHubConnect, "api" | "repoInstallation" | "tokenWith" | "revokeToken" | "start" | "callback" | "installed" | "failed" | "reconcile" | "repositories">;
  readonly registry: Pick<TemplateRegistry, "get">;
  readonly stopping: Pick<AbortController, "signal">;
  readonly log: ((line: string) => void) | undefined;
  listAgents(): Promise<AgentEntry[]>;
  applyTemplate(pkg: Package, body: Json): Promise<{ applied: { agent_id: string } }>;
  readView(runId: string): Promise<Json | undefined>;
  needRun(id: string): Promise<{ agentId: string }>;
  hostStarts(): boolean;
  turnOff(detail: string): Promise<number>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  /** A turn on the store (store-turn.ts). */
  readonly onStore: StoreTurn;
}

export function githubSuggestionRoutes({
  settings, github, githubConnect, listAgents, registry, log, bodyOf, stopping,
  applyTemplate, startScan, readView, cancelScan, turnOff, hostStarts, needRun, makeAgent, publicUrl, used, onStore,
}: GitHubRouteDeps) {
  // Suggested agents (suggestions.ts): scans run the bundled agent-scout, applied once and reused (one apply at a time
  // across the servers on the store: each looks for the scout in its turn there, so two never make two); a create pushes through the App's token for the one repository, then applies the package it pushed
  // as an imported template, so the agent here is made from the very files the pull request adds.
  // A scoped request's suggestions are its workspace's (scopedSettings), scanned by its own scout, and it never reaches
  // the server's App, which is the operator's: GitHub reads as not connected to it.
  const scouting = new Map<string, Promise<string>>();
  const suggestions = new Suggestions({
    settings: scopedSettings(settings, "suggestions"),
    github: {
      view: () => (workspaceNow() === undefined ? github.view() : undefined),
      settingsUrl: () => (workspaceNow() === undefined ? github.settingsUrl() : undefined),
      get api() { return githubConnect.api; },
      repoInstallation: async (repo, signal) => (workspaceNow() === undefined ? githubConnect.repoInstallation(repo, signal) : { unusable: WORKSPACE_NO_GITHUB, reason: "not_connected" as const }),
      tokenWith: async (installation, repo, permissions, signal) => (workspaceNow() === undefined ? githubConnect.tokenWith(installation, repo, permissions, signal) : { unusable: WORKSPACE_NO_GITHUB }),
      revokeToken: (token) => githubConnect.revokeToken(token),
    },
    scoutAgent: () => {
      const at = workspaceNow() ?? "";
      let going = scouting.get(at);
      if (going) return going;
      going = onStore(`scout.${at}`, async () => {
        const mine = (await listAgents()).find((one) => one.template?.id === SCOUT_TEMPLATE && !one.agent.archivedAt);
        const pkg = registry.get(SCOUT_TEMPLATE);
        if (mine && (!pkg || mine.template?.version === pkg.version)) return mine.agent.id;
        if (!pkg) throw new ApiError("unavailable", `This server does not ship the ${SCOUT_TEMPLATE} template, which scans a repository.`);
        // A scout whose current revision is an edit (PUT /agents/{id}/definition, the console's editor), not a package's,
        // keeps the edit: the shipped package is not written over it, and the skipped update is said in the log.
        if (mine && !mine.revision?.package) {
          log?.(logLine("scout_update_skipped", { agent: mine.agent.id, version: mine.template?.version ?? "", shipped: pkg.version, why: "edited" }));
          return mine.agent.id;
        }
        // A scout made from another version of the package (on a server since upgraded) gets the version shipped here
        // written onto it, as an apply with agent_id writes it: its id and runs stay, and what the package changed (its
        // budget, its skill) holds from its next scan.
        return (await applyTemplate(pkg, mine ? { parameters: {}, agent_id: mine.agent.id } : { parameters: {} })).applied.agent_id;
      }).finally(() => { scouting.delete(at); });
      scouting.set(at, going);
      return going;
    },
    startScan,
    readRun: async (runId) => {
      // A refused cut is no answer yet: the scan is as it was, read again at the next read, and the page's others stand.
      const view = await readView(runId).catch((error: unknown) => {
        if (error instanceof RowCutUnserved || error instanceof CutNotReadYet) return "not yet" as const;
        throw error;
      });
      if (view === "not yet") return { status: "running" };
      if (!view) return undefined;
      const result = isObject(view.result) ? view.result : undefined;
      const error = isObject(view.error) && typeof view.error.message === "string" ? view.error.message : typeof result?.output_error === "string" ? `Its answer did not meet the scout's schema: ${result.output_error}` : undefined;
      return { status: String(view.status), ...(result && result.output != null ? { output: result.output } : {}), ...(error ? { error } : {}), ...(typeof view.ended_at === "string" ? { endedAt: Date.parse(view.ended_at) } : {}) };
    },
    cancelScan,
    // An API-only server with a launch hook takes a workspace's runs from its host, which starts and bills each; a
    // workspace's scan is reserved here and its run, started there, bound to it.
    hostStarts,
    scoutRun: async (runId, agentId) => {
      const run = await needRun(runId).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "not_found") return undefined;
        throw error;
      });
      return run?.agentId === agentId;
    },
    agentFrom: async (id, sha) => (await listAgents()).find((one) => one.template?.id === id && one.template.sha === sha && !one.agent.archivedAt)?.agent.id,
    makeAgent,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(used ? { used } : {}),
  });

  const reconcile = () => githubConnect.reconcile((detail) => turnOff(detail));

  // Connect GitHub's two steps back from GitHub: the owner's browser, which carries no token. The callback's state is
  // its check, with the cookie its start set in that browser; an installation is kept only as GitHub, asked with the
  // App's own JWT, says it is the App's.
  // Both answer the browser with where to go, never an error body: on to install the App, or to the console's GitHub
  // settings, connected or with why not.
  async function gitHubCallback(req: IncomingMessage, res: ServerResponse, url: URL) {
    const state = url.searchParams.get("state") ?? "";
    // Another browser's (no cookie for this state) leaves the state as it is, for the browser that started it.
    if (!state || !gitHubStartedHere(req.headers.cookie, req.socket.localPort, state)) return void res.writeHead(302, { location: githubConnect.failed("state_invalid", "the browser brought no cookie for this state"), "cache-control": "no-store" }).end();
    const { location, installState } = await githubConnect.callback(url.searchParams.get("code"), state, stopping.signal);
    // Its state's cookie goes; the install state's is set, for the installed redirect GitHub sends this browser to.
    const cookies = [stateCookie(req.socket.localPort, state, overHttps(req), 0), ...(installState ? [stateCookie(req.socket.localPort, installState, overHttps(req), undefined, INSTALLED_PATH)] : [])];
    return void res.writeHead(302, { location, "cache-control": "no-store", "set-cookie": cookies }).end();
  }

  async function gitHubInstalled(req: IncomingMessage, res: ServerResponse, url: URL) {
    // Bound only by the install state the callback sent GitHub and the cookie it set in this browser.
    const state = url.searchParams.get("state");
    const bound = state && gitHubStartedHere(req.headers.cookie, req.socket.localPort, state) ? state : null;
    const location = await githubConnect.installed(url.searchParams.get("installation_id"), bound, stopping.signal);
    return void res.writeHead(302, { location, "cache-control": "no-store", ...(bound ? { "set-cookie": stateCookie(req.socket.localPort, bound, overHttps(req), 0, INSTALLED_PATH) } : {}) }).end();
  }

  async function connectGitHub(req: IncomingMessage, res: ServerResponse) {
    const started = githubConnect.start(await bodyOf(req), ownOrigin(req));
    // The callback finishes only in this browser: the cookie it brings back names this state.
    return send(res, 200, started, { "set-cookie": stateCookie(req.socket.localPort, started.state, overHttps(req)) });
  }

  async function getGitHubConnection(res: ServerResponse) {
    // A workspace has no GitHub here: the server's App is the operator's.
    if (workspaceNow() !== undefined) return send(res, 200, { connected: false });
    // Repaired from GitHub's own first, at most once a minute: a missed installation event is put right here.
    await reconcile();
    // Always a 200: not connected is an answer, never an error a browser logs as one.
    const view = github.view();
    return send(res, 200, view ? { connected: true, ...view } : { connected: false });
  }

  async function listGitHubRepositories(res: ServerResponse) {
    // The installations repaired from GitHub's own first, as getGitHubConnection does (at most once a minute): an
    // installation whose event was missed is listed, not hidden until a restart.
    if (workspaceNow() !== undefined) throw new ApiError("github_not_connected", WORKSPACE_NO_GITHUB);
    await reconcile();
    const listed = await githubConnect.repositories(stopping.signal);
    if ("unusable" in listed) throw new ApiError("github_not_connected", listed.unusable);
    return send(res, 200, listed, { "cache-control": "no-store" });
  }

  async function listSuggestions(url: URL, res: ServerResponse) {
    // The same repair first: the page's Refresh and Check again read installations as GitHub has them.
    if (workspaceNow() === undefined) await reconcile();
    return send(res, 200, await suggestions.list({ ...(url.searchParams.has("repo") ? { repo: url.searchParams.get("repo")! } : {}), ...(url.searchParams.has("status") ? { status: url.searchParams.get("status")! } : {}) }), { "cache-control": "no-store" });
  }

  async function scanForSuggestions(req: IncomingMessage, res: ServerResponse) {
    const scanned = await suggestions.scan(await bodyOf(req));
    // A host's reservation and its release name no run, so they carry no Location.
    const runId = scanned.body.run_id;
    return send(res, scanned.status, scanned.body, typeof runId === "string" ? { location: `/v2/runs/${runId}` } : {});
  }

  async function getSuggestion(id: string, url: URL, res: ServerResponse) {
    return send(res, 200, await suggestions.get(id, stopping.signal, url.searchParams.get("name") ?? undefined), { "cache-control": "no-store" });
  }

  async function discardSuggestion(id: string, res: ServerResponse) {
    return send(res, 200, await suggestions.discard(id));
  }

  async function restoreSuggestion(id: string, res: ServerResponse) {
    return send(res, 200, await suggestions.restore(id));
  }

  async function createSuggestedAgent(id: string, req: IncomingMessage, res: ServerResponse) {
    const created = await suggestions.create(id, await bodyOf(req), stopping.signal);
    return send(res, created.status, created.body);
  }

  async function disconnectGitHub(res: ServerResponse) {
    const view = github.view();
    if (!view) throw new ApiError("not_found", "No GitHub App is connected to this server.");
    const settingsUrl = github.settingsUrl();
    // Awaited: the App's rows go before the answer, so a Connect right after never races their removal.
    await github.remove();
    // Kept, and off: an agent keeps its triggers, which go on again once GitHub is connected again.
    const off = await turnOff("GitHub was disconnected from this server: connect it again in Settings, then turn the trigger on.");
    log?.(logLine("github", { condition: "github_disconnected", app_id: view.app_id, triggers_off: off }));
    return send(res, 200, { disconnected: true, triggers_off: off, note: `Delete the App itself on GitHub: ${settingsUrl}` });
  }

  return {
    gitHubCallback, gitHubInstalled, connectGitHub, getGitHubConnection, listGitHubRepositories, listSuggestions, scanForSuggestions,
    getSuggestion, discardSuggestion, restoreSuggestion, createSuggestedAgent, disconnectGitHub,
  };
}
