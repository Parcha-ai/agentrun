import type { IncomingMessage, ServerResponse } from "node:http";
import { abortOnClose, send } from "../http-reply.js";
import { capacityOverStore, capacityWindowOf } from "../capacity.js";
import { ApiError } from "../errors.js";
import { falModelOptions } from "../fal-catalog.js";
import { falEstimating, publicMedia } from "../fal-price.js";
import { FAL_QUOTE_MAX_BODY, FAL_QUOTE_OPERATOR_ONLY, quoteFalJob } from "../fal-quote.js";
import { hostName, isLoopbackName } from "../host-check.js";
import { ianaZone, serverZone } from "../calendar/parse.js";
import { FAUX_ENV } from "../model.js";
import { pricesInForce } from "../prices.js";
import type { Status } from "../run-view.js";
import { analyticsFilter, analyticsView, statsView } from "../stats.js";
import type { Store } from "../store/index.js";
import { analytics as analyticsOverStore } from "../store-reads/analytics.js";
import { learningCountsOverStore } from "../store-reads/learning.js";
import { stats as statsOverStore } from "../store-reads/stats.js";
import { unifiedUsage } from "../unified-usage.js";
import type { Json } from "../validate.js";
import { fetchOptions } from "../web-run.js";
import { within, type WrappedRead, WRAPPED_WAIT_MS, wrappedView, wrappedYearBounds } from "../wrapped.js";

interface ServerReadDeps {
  readonly store: Store;
  ownershipIssues(): string[];
  readWrapped(year: number, timezone: string, refresh?: boolean): Promise<WrappedRead>;
  wrappedWaitMs(): number | undefined;
  runningViews(shared?: Store): (id: string) => Promise<Json | undefined>;
  byHost(req: IncomingMessage): boolean;
  bodyOf(req: IncomingMessage, max?: number, limit?: string): Promise<Json>;
}

export function serverReadRoutes({ store, ownershipIssues, readWrapped, wrappedWaitMs, runningViews, byHost, bodyOf }: ServerReadDeps) {
  async function getCapacity(res: ServerResponse, url: URL) {
    return send(res, 200, await capacityOverStore(store.runners, capacityWindowOf(url)));
  }

  async function getWrapped(req: IncomingMessage, res: ServerResponse, url: URL) {
    // The session files of the machine this server runs on, read for whoever holds a token: only one owner's server on
    // their own machine answers (whyNotOwnersServer: loopback, no public URL, an owner, one API token and no live API key
    // made in the console, its own SQLite store). Keys are counted at each ask: they are made and revoked while it runs.
    // Dormant keys (API-only, --harness-sign-in) open nothing, so they are not callers here. A name an operator allowed (--allow-host) passes the server's Host check for its other routes, but a page
    // that rebound one to this address must not read the machine's files: here the Host is a loopback name or address.
    const notOwn = ownershipIssues();
    if (!isLoopbackName(hostName(req.headers.host))) notOwn.push("was reached at a name that is not this machine's own");
    if (notOwn.length) throw new ApiError("forbidden", `wrapped reads this machine's own session files, so only one owner's server on their own machine, reached by a loopback name, answers it. This one ${notOwn.join("; ")}.`);
    const requestedTimezone = url.searchParams.get("timezone");
    const timezone = requestedTimezone === null ? serverZone() : ianaZone(requestedTimezone);
    if (!timezone) throw new ApiError("bad_request", "timezone is an IANA time zone, such as America/Los_Angeles");
    const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric" }).format(new Date()));
    const given = url.searchParams.get("year");
    const year = given === null ? currentYear : Number(given);
    if (given !== null && !/^[1-9]\d{3}$/.test(given)) throw new ApiError("bad_request", "year is a four-digit year");
    if (year > currentYear) throw new ApiError("bad_request", "year is this year or an earlier one");
    const requestedRefresh = url.searchParams.get("refresh");
    if (requestedRefresh !== null && requestedRefresh !== "1") throw new ApiError("bad_request", "refresh is 1 when a new completed snapshot is required");
    // A long home is read on, shared, past the wait: the answer says when to ask again rather than hold the request.
    // A failed read is kept for its minute (keptReads): each ask in it is this 500, the reason in the server's log.
    const read = await within(readWrapped(year, timezone, requestedRefresh === "1"), wrappedWaitMs() ?? WRAPPED_WAIT_MS).catch(() => {
      throw new ApiError("internal", `This machine's session history for ${year} could not be read: the server's log says why. Ask again in a minute to read it again.`);
    });
    if (!read) throw new ApiError("unavailable", `This machine's session history for ${year} is still being read: ask again in a few seconds.`, { retry_after_ms: 5_000 });
    const analytics = await analyticsOverStore(store, wrappedYearBounds(year, timezone));
    return send(res, 200, wrappedView(read.wrapped, analytics.bySource.filter((g) => g.source !== "live").map((g) => ({ source: g.source, runs: g.runs })), read.unread, analytics.cache, analytics.secrets));
  }

  /** Request-scoped read cache for GET /v2/stats: shares the single full-table runs scan, agent index, and
   *  revision lookups across stats, analytics, unifiedUsage and learningCounts instead of repeating them 4x. */
  function cachedStatsStore(base: Store): Store {
    let allRuns: ReturnType<Store["runs"]["list"]> | undefined;
    let runsById: Promise<Map<string, Awaited<ReturnType<Store["runs"]["get"]>>>> | undefined;
    let liveAgents: ReturnType<Store["agents"]["list"]> | undefined;
    let archivedAgents: ReturnType<Store["agents"]["list"]> | undefined;
    let agentsById: Promise<Map<string, Awaited<ReturnType<Store["agents"]["get"]>>>> | undefined;
    const revisions = new Map<string, ReturnType<Store["agents"]["revision"]>>();

    const getAllRuns = () => (allRuns ??= base.runs.list({ purged: true }));
    const getRunsById = () => (runsById ??= getAllRuns().then((rows) => {
      const map = new Map<string, Awaited<ReturnType<Store["runs"]["get"]>>>();
      for (const r of rows) map.set(r.id, r);
      return map;
    }));
    const getLiveAgents = () => (liveAgents ??= base.agents.list({ archived: false, purged: true }));
    const getArchivedAgents = () => (archivedAgents ??= base.agents.list({ archived: true, purged: true }));
    const getAgentsById = () => (agentsById ??= Promise.all([getLiveAgents(), getArchivedAgents()]).then(([live, archived]) => {
      const map = new Map<string, Awaited<ReturnType<Store["agents"]["get"]>>>();
      for (const a of live) map.set(a.id, a);
      for (const a of archived) map.set(a.id, a);
      return map;
    }));
    const getRevision = (id: string) => {
      let p = revisions.get(id);
      if (p === undefined) {
        p = base.agents.revision(id);
        revisions.set(id, p);
      }
      return p;
    };

    const runsProxy = new Proxy(base.runs, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (id: string) => getRunsById().then((m) => m.get(id));
        }
        if (prop === "list") {
          return (...args: Parameters<Store["runs"]["list"]>) => {
            const opts = args[0];
            if (opts && opts.purged === true) {
              const keys = Object.keys(opts);
              if (keys.length === 1) return getAllRuns();
              if (keys.length === 2 && opts.agentId !== undefined) {
                const agentId = opts.agentId;
                return getAllRuns().then((rows) => rows.filter((r) => r.agentId === agentId));
              }
            }
            return target.list(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const agentsProxy = new Proxy(base.agents, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return (...args: Parameters<Store["agents"]["list"]>) => {
            const opts = args[0];
            if (opts && opts.purged === true && Object.keys(opts).length === 2 && typeof opts.archived === "boolean") {
              return opts.archived ? getArchivedAgents() : getLiveAgents();
            }
            return target.list(...args);
          };
        }
        if (prop === "get") {
          return (id: string) => getAgentsById().then((m) => m.get(id));
        }
        if (prop === "revision") {
          return getRevision;
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "runs") return runsProxy;
        if (prop === "agents") return agentsProxy;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }

  async function getStats(res: ServerResponse, url: URL) {
    const filter = analyticsFilter(url);
    const shared = cachedStatsStore(store);
    // Pre-warm distinct revisions in parallel once the single runs scan lands, avoiding sequential N+1 worker round-trips.
    const warmRevisions = shared.runs.list({ purged: true }).then((rows) => {
      const seen = new Set<string>();
      for (const r of rows) {
        if (!seen.has(r.revisionId)) {
          seen.add(r.revisionId);
          void shared.agents.revision(r.revisionId);
        }
      }
    });
    // The store's counts and cost sums (store-reads/stats), the runs' metrics summed (store-reads/analytics),
    // unified usage, and the learning counts all share the same request-scoped snapshot.
    const [s, a, tokens, learning] = await Promise.all([
      statsOverStore(shared),
      analyticsOverStore(shared, { ...filter }),
      unifiedUsage(shared, filter),
      learningCountsOverStore(shared, filter),
      warmRevisions,
    ]);
    // Each running row's status over the store (viewOverStore), for the active/needs_input/unknown buckets.
    const runningStatus = new Map<string, Status>();
    if (s.running.length > 0) {
      const listings = await store.runs.listings(s.running);
      const stale: string[] = [];
      const listingById = new Map(listings.map((l) => [l.id, l]));
      for (const id of s.running) {
        const l = listingById.get(id);
        const rawStatus = l && !l.behind ? l.listing?.item.status : undefined;
        const cached = typeof rawStatus === "string" ? (rawStatus as Status) : undefined;
        if (cached !== undefined) runningStatus.set(id, cached);
        else stale.push(id);
      }
      if (stale.length > 0) {
        const runningView = runningViews(shared);
        await Promise.all(stale.map(async (id) => { const v = await runningView(id); if (v?.status) runningStatus.set(id, v.status as Status); }));
      }
    }
    return send(res, 200, { ...statsView(s, (id) => runningStatus.get(id)), analytics: { ...analyticsView(a, filter), usage: tokens }, learning });
  }

  function getPrices(res: ServerResponse) {
    // Read at each request from this process's settings, where the runner beside it reads them too.
    return send(res, 200, pricesInForce(process.env));
  }

  async function listFalModels(req: IncomingMessage, res: ServerResponse, url: URL) {
    // The priced models alone (fal-catalog.ts), read at each request from this process's settings: the operator's
    // price list on the gateway, or fal's public catalog (no key read or sent) on the server's own fal key. Stores nothing.
    const controller = abortOnClose(req);
    return send(res, 200, await falModelOptions(url.searchParams, process.env, { signal: controller.signal }), { "cache-control": "no-store" });
  }

  async function quote(req: IncomingMessage, res: ServerResponse) {
    // The operator's alone (fal-quote.ts): its own token, for no person. A workspace's request never reaches here
    // (WORKSPACE_ROUTES leaves it out: 403 not_scoped). Pure: no fal key read or sent, nothing stored.
    if (!byHost(req)) throw new ApiError("forbidden", FAL_QUOTE_OPERATOR_ONLY);
    // Its own limit (FAL_QUOTE_MAX_BODY), read only once the request is the operator's; a 413 names its own field.
    const body = await bodyOf(req, FAL_QUOTE_MAX_BODY, "fal_quote_max_body_bytes");
    const done = abortOnClose(res);
    // Media fal bills a job by the length of is read on fal's own media alone, through web_save's public-host guard.
    const media = publicMedia(() => fetchOptions(process.env, FAUX_ENV));
    return send(res, 200, await quoteFalJob(body, { media, signal: done.signal, estimate: falEstimating(process.env) }), { "cache-control": "no-store" });
  }

  return { getCapacity, getWrapped, getStats, getPrices, listFalModels, quote };
}
