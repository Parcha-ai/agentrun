// Serve's one Web per run (webOf) and the parts it injects: pi-browser's guard and reader, the run's ledger as Pay,
// serve's words for a free search's limit, the server's log, and the `--faux` switches that put a test's fakes in each
// provider's place.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import { JEV_PUBLISHED_PRICING, jevProvider } from "@parcha/agentrun-jev";
import { createWeb, type FetchProvider, type Guard, JEV_MODEL, jevWebDecider, type KeyedProvider, type Receipt, type SearchProvider, type Web, type WebClient, type WebDecider } from "@parcha/agentrun-web";
import { hostedJev, ranking } from "./jev-operator.js";
import { deciderFrom, destinationsWords, FIRECRAWL_API_URL, providerOf } from "@parcha/agentrun-web/server";
import { FAUX_JEV_ENV, FAUX_PARALLEL_ENV, fauxFetch, gatewayJevProvider, handedKeyOf, JEV_KEY_ENV, jevGatewayBase, jevRunKeyOf } from "./decisions.js";
import { FETCH_USER_AGENT } from "./fetch-user-agent.js";
import { pageGuardFrom, webJevOff, webResultGuardFrom } from "./env-switch.js";
import { hostedSearched, type SearchModels } from "./hosted-search.js";
import { FAUX_ENV } from "./model.js";
import { bookingRefusal, paidRequest, roomOf, webSlot } from "./paid-calls.js";
import { PaidRefused, type Pay } from "@parcha/agentrun-web";
import { settledCharge, settledUsd } from "@parcha/agentrun-web/server";
import { held } from "./runner/held.js";
import { digest, DirectRefusal, dispatchTool, observation, type Direct } from "./direct-tools.js";
import { errLine } from "./line-out.js";
import { logLine } from "./print.js";
import { until } from "./until.js";
import { fetchChainOf, planeOf, searchChainOf } from "./tool-plane.js";
import { type HeldView, heldViewOf, webHoldOptions } from "./web-holds.js";
import { admitFetchOf, fetchRunOf } from "./fetch-budget.js";
import { webResultOf } from "./web-result.js";
import { type Robots, robotsFor } from "./fetch-robots.js";

/** pi-browser's guard and reader, loaded at the first fetch, so a run that never fetches never loads pi-browser. Its
 *  fetch sends serve's User-Agent (FETCH_USER_AGENT). */
export const GUARD: Guard = {
  fetch: async (url, options) => (await import("@parcha/pi-browser")).publicFetch(url, { ...options, userAgent: FETCH_USER_AGENT }),
  check: async (url, options) => (await import("@parcha/pi-browser")).publicCheck(url, options),
  html: async (html, url, options) => (await import("@parcha/pi-browser")).readPage(html, url, options),
};

/** Serve's words for the keyless search's limit: retry, or a Firecrawl or Parallel key where the console saves it (the keys page's
 *  Tool keys group: key-words.ts' firecrawl and parallel rows). */
export const RATE_LIMITED = "Free web search is rate-limited right now. Try again in a minute, or add a Firecrawl key (or a Parallel key) in Settings → API Keys → Tool keys to search with a key.";

/** Under `--faux` only: a module whose default export gives `{ lookup, fetchImpl }` for the fetch. */
export const FAUX_WEB_ENV = "AGENTRUN_SERVE_FAUX_WEB";
/** Under `--faux` only: a module whose default export is the fetch keyless Exa's MCP exchange goes through. */
export const FAUX_EXA_ENV = "AGENTRUN_SERVE_FAUX_EXA";
/** Under `--faux` only: the URL of a fake MCP server asked in place of keyless Firecrawl. With none named, Firecrawl is
 *  never asked. */
export const FAUX_FIRECRAWL_ENV = "AGENTRUN_SERVE_FAUX_FIRECRAWL";
/** Under `--faux` only: a module whose default export is the fetch Firecrawl on its key (its /v2/search and /v2/scrape)
 *  goes through, as AGENTRUN_SERVE_FAUX_PARALLEL is Parallel's. */
export const FAUX_FIRECRAWL_KEYED_ENV = "AGENTRUN_SERVE_FAUX_FIRECRAWL_KEYED";
/** The base of the host's Firecrawl relay. Set, keyed Firecrawl's search and scrape go to
 *  `<base>/r/<route>/op/firecrawl_search|firecrawl_scrape` on the run's Firecrawl web token, and the relay forwards them
 *  to Firecrawl on the account the token names: the run owner's own (fwt1) or the host's (fwp1). Unset, keyed Firecrawl
 *  calls Firecrawl's API on the run's key. */
export const FIRECRAWL_PROXY_BASE_ENV = "FIRECRAWL_PROXY_BASE_URL";

/** A Firecrawl web token, the only Firecrawl credential a run sends to the relay:
 *  `<kind>.<route id>.<route generation>.<expiry, unix seconds>.<job id, 32 hex>.<signature, 43 base64url>`, its kind
 *  `fwt1` (the run owner's own Firecrawl account, which Firecrawl bills) or `fwp1` (a platform token: the host's own
 *  Firecrawl key, which the host pays for). The relay checks its signature and expiry, and swaps in the Route's own
 *  bearer, which no run ever holds (a `cfr1.` Route bearer is fixed and never expires, so a run that held one could use
 *  the connection forever: it is refused here). Serve reads only the kind and the route; it checks no signature. */
export const FIRECRAWL_WEB_TOKEN = /^(fwt1|fwp1)\.([a-z0-9][a-z0-9-]{0,62})\.[1-9][0-9]{0,8}\.[1-9][0-9]{0,11}\.[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/;

/** Who pays for the calls a Firecrawl web token is relayed on: `owner` for a web token of the run owner's own
 *  connection (fwt1), which Firecrawl bills, so each is booked at $0 (WebConfig.ownerPaid); `platform` for a platform
 *  token (fwp1), the host's own key, so each is priced at Firecrawl's plan and booked under firecrawl, held against the
 *  run's cap unless the server absorbs firecrawl (absorbed.ts). Undefined for a key that is neither. */
export function firecrawlTokenPaidBy(token: string): "owner" | "platform" | undefined {
  const kind = FIRECRAWL_WEB_TOKEN.exec(token)?.[1];
  return kind === "fwt1" ? "owner" : kind === "fwp1" ? "platform" : undefined;
}

/** Keyed Firecrawl's transport through the relay at `base` on the run's web `token`: search and scrape alone, each
 *  `POST <base>/r/<route>/op/<operation>`, the route the token's own, its request's headers (the token as its bearer)
 *  and body as the Firecrawl client made them, and a redirect refused, so the token goes nowhere else. It throws
 *  before anything is sent where the token is not a web token or the base is not a plain http(s) URL, saying neither. */
export function firecrawlProxySend(base: string, token: string, send: typeof fetch = fetch): typeof fetch {
  const route = FIRECRAWL_WEB_TOKEN.exec(token)?.[2];
  if (!route) throw new Error(`${FIRECRAWL_PROXY_BASE_ENV} is set, and the run's FIRECRAWL_API_KEY is not a Firecrawl web token (fwt1 or fwp1): nothing is sent to the relay`);
  let proxy: URL;
  try {
    proxy = new URL(base);
  } catch {
    throw new Error(`${FIRECRAWL_PROXY_BASE_ENV} is not a URL`);
  }
  if (proxy.username || proxy.password || proxy.search || proxy.hash || !["http:", "https:"].includes(proxy.protocol)) throw new Error(`${FIRECRAWL_PROXY_BASE_ENV} must be a plain http or https URL, with no user, query or fragment`);
  const prefix = proxy.href.replace(/\/$/, "");
  return (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input.toString());
    const operation = target.origin === FIRECRAWL_API_URL && target.pathname === "/v2/search" ? "firecrawl_search"
      : target.origin === FIRECRAWL_API_URL && target.pathname === "/v2/scrape" ? "firecrawl_scrape" : undefined;
    if (!operation || target.search || (init?.method ?? "POST").toUpperCase() !== "POST") throw new Error("Firecrawl's relay takes search and scrape alone");
    return send(`${prefix}/r/${route}/op/${operation}`, { ...init, headers: new Headers(init?.headers), redirect: "error" });
  };
}

/** The fetch's resolver and transport: the faux module's under `--faux` with one named, else none. */
export async function fetchOptions(env: NodeJS.ProcessEnv, fauxEnv: string): Promise<Omit<PublicFetchOptions, "maxBytes" | "signal">> {
  const faux = env[fauxEnv] ? env[FAUX_WEB_ENV] : undefined;
  if (!faux) return {};
  return ((await import(pathToFileURL(faux).href)) as { default: () => Omit<PublicFetchOptions, "maxBytes" | "signal"> }).default();
}

/** What a provider that takes them is told of the run, made once for each run's Web (webOf): `model` (Parallel's
 *  client_model), the run's model as its bare id, the last segment of its name, lowercase, none where the run names none;
 *  and `session` (Parallel's session_id, one for a task's Search and Extract, as its guidance asks), 32 random hex
 *  characters, the same on every search and fetch of this Web and another for each other run's. The session is never
 *  the run's id or made from it, so nothing of the run reaches the provider. */
export function clientOf(env: NodeJS.ProcessEnv): WebClient {
  const model = planeOf(env).model?.split("/").pop()?.trim().toLowerCase();
  return { ...(model ? { model } : {}), session: randomUUID().replaceAll("-", "") };
}

/** The run's models a native search goes through, asked when a search runs: ToolHost.search, EffectRun.search. */
export type SearchOn = () => Promise<SearchModels | undefined>;
/** The models of the search in flight. */
export const searchingOn = new AsyncLocalStorage<SearchOn | undefined>();

const serverLog = (line: string): void => void process.stderr.write(`agentrun-serve: ${line}\n`);

/** A code as a log line may carry it: a short identifier (HTTP_429, CONNECT), else nothing. */
const codeWord = (code: unknown): string | undefined => (typeof code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : undefined);

/** A web call's receipt as one log line, `web_receipt`: its `op`, the `provider` that answered (none where none did),
 *  `tries` (each provider asked, in turn, as provider:outcome, a failure's code after a "/", and the results the
 *  search's after left out of its answer as "(after_dropped:N)" where it left any out), the `classifier` (off,
 *  or ran or not_run with the items it was given and kept, its model, and its error's code or why it skipped), the
 *  call's `cost_usd`, and `cache=hit` for a page the run had read. Ids, counts and figures only: never the URL asked,
 *  the objective or queries, a page's or result's text, an error's message or a key. */
export function receiptLine(receipt: Receipt): string {
  const tries = receipt.tries.map((one) => {
    const code = codeWord(one.failure?.code);
    return `${one.provider}:${one.outcome}${code ? `/${code}` : ""}${one.dropped ? `(after_dropped:${one.dropped})` : ""}`;
  });
  const record = receipt.classifier === "off" ? undefined : receipt.classifier;
  const error = codeWord(record?.error?.code);
  const classifier: Record<string, string | number> = record
    ? {
        classifier: record.ran ? "ran" : "not_run",
        classifier_in: record.items.in,
        classifier_kept: record.items.kept,
        ...(record.model ? { classifier_model: record.model } : {}),
        ...(error ? { classifier_error: error } : {}),
        ...(record.skipped ? { classifier_skipped: record.skipped } : {}),
      }
    : { classifier: "off" };
  return logLine("web_receipt", { op: receipt.op, provider: receipt.provider ?? "none", tries: tries.length ? tries.join(",") : "none", ...classifier, cost_usd: Number(receipt.cost.usd.toFixed(6)), ...(receipt.cache ? { cache: receipt.cache } : {}) });
}

/** `receipt`'s line (receiptLine) on the server's log: one per web_search or web_fetch call a run's Web answers. */
export const logReceipt = (receipt: Receipt): void => serverLog(receiptLine(receipt));

/** Under --faux, the variable naming each keyless provider's fake: one with none named is left out. */
const FAUX_FAKES: Readonly<Partial<Record<string, string>>> = { "firecrawl-keyless": FAUX_FIRECRAWL_ENV, "exa-keyless": FAUX_EXA_ENV };

/** `tools`, GET /capabilities' (cached), each web tool with `held`, read live: the server's holds at `now` on any provider
 *  it asks where it resolves on some harness, or on that provider's key (web-holds.ts). None held, no field. */
export function withHeld<T extends { name: string; resolves?: Readonly<Record<string, string>> }>(tools: readonly T[], now: number = Date.now()): (T | (T & { held: HeldView[] }))[] {
  return tools.map((tool) => {
    const op = tool.name === "web_search" ? "search" : tool.name === "web_fetch" ? "fetch" : undefined;
    if (!op || !tool.resolves) return tool;
    const asked = new Set(Object.values(tool.resolves).flatMap((resolved): readonly string[] => (op === "search" ? searchChainOf(resolved) : fetchChainOf(resolved))));
    const held = heldViewOf(op, asked, now);
    return held.length ? { ...tool, held } : tool;
  });
}

/** The providers each web tool asks where the run's plane resolves it. Under --faux, a keyless provider the server names
 *  no fake for is left out, so a test never reaches the network. */
export function ordersOf(env: NodeJS.ProcessEnv): { search: SearchProvider[]; fetch: FetchProvider[] } {
  const { web_search: search, web_fetch: fetch } = planeOf(env);
  const faked = (id: string) => !env[FAUX_ENV] || FAUX_FAKES[id] === undefined || Boolean(env[FAUX_FAKES[id]!]);
  return { search: searchChainOf(search).filter(faked), fetch: fetchChainOf(fetch).filter(faked) };
}

/** Strip the run's payment callback and log usage on the server. A missing guard cannot borrow a ranking key. */
function operatorGuard(guard?: WebDecider["guard"]): WebDecider["guard"] {
  return async (url, status, text, { signal, deadlineMs, source }) => {
    if (!guard) throw Object.assign(new Error("No operator page judge available"), { code: "unavailable" });
    const fields = { payer: "operator", provider: "jev", model: JEV_MODEL };
    try {
      const answer = await guard(url, status, text, { signal, deadlineMs, ...(source && { source }) });
      errLine(logLine("page_guard_usage", {
        ...fields, input_tokens: answer.tokens?.in ?? "unknown", output_tokens: answer.tokens?.out ?? "unknown",
        cost_usd: answer.cost.usd ?? "unknown", basis: answer.cost.basis,
      }));
      return answer;
    } catch (error) {
      const cost = error as { costUsd?: number; costBasis?: string };
      errLine(logLine("page_guard_usage", { ...fields, cost_usd: cost?.costUsd ?? "unknown", basis: cost?.costBasis ?? "unknown" }));
      throw error;
    }
  };
}

export function hostedGuard(env: NodeJS.ProcessEnv): Pick<WebDecider, "guard"> | undefined {
  const binding = hostedJev(env);
  if (!binding) return undefined;
  return { guard: binding.relayed && binding.guard ? binding.guard : operatorGuard(binding.guard) };
}

// Each request carries the key, so a redirect is an error and is never followed. The faux Jev gets the same init.
const jevSend = (env: NodeJS.ProcessEnv) => async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  ((await fauxFetch(env, FAUX_JEV_ENV)) ?? fetch)(input, { ...init, redirect: "error" });

/** Jev on the server's TypeSafe key `key`, its requests sent as `env` says. */
const directJev = (env: NodeJS.ProcessEnv, key: string) => jevWebDecider({ key, jevProvider, price: JEV_PUBLISHED_PRICING, fetch: jevSend(env) });

/** The page and result check alone on TypeSafe's key `key`, for a runner to answer a run's process with while the key
 *  stays out of that process (claim-secrets.ts). It asks nothing else: no ranking, picking or decision. */
export const checkOn = (env: NodeJS.ProcessEnv, key: string): WebDecider["guard"] => directJev(env, key).decider.guard;

/** Jev on the server's TypeSafe key `key`, its page check the operator's: booked to no run. */
function keyedJev(env: NodeJS.ProcessEnv, key: string) {
  const direct = directJev(env, key);
  return { ...direct, decider: { ...direct.decider, guard: operatorGuard(direct.decider.guard) } };
}

/** The page and result check alone, on the server's TypeSafe key, whether or not Jev ranks for the run: an agent's
 *  `jev: "off"` turns ranking and picking off, never the check. None without the key, or on the operator's route, whose
 *  check is hostedGuard's. */
export function keyedGuard(env: NodeJS.ProcessEnv): Pick<WebDecider, "guard"> | undefined {
  if (hostedJev(env)) return undefined;
  const key = handedKeyOf(env, JEV_KEY_ENV);
  return key === undefined ? undefined : { guard: keyedJev(env, key).decider.guard };
}

/** Jev for the run's web tools (web's jevWebDecider: jev-1.16.0; the Web ranks what it scores): on the TypeSafe key the claim handed
 *  it (handedKeyOf: in `env`, the claim's own environment, never process.env), else, on the gateway route, through the
 *  model gateway's TypeSafe route on the run's own model key the claim laid (decisions.ts jevRunKeyOf): a decider the Web
 *  asks for at each call, none while the run holds no key of its own, so a run a message hands its first key has its
 *  later calls ranked in the same Web (its pages and holds kept), and a run that never holds one is never sifted. Unless
 *  Jev is off, in the run's plane (the server's switch at launch, tool-plane.ts planeFor) or by AGENTRUN_WEB_JEV_OFF in
 *  `env`. None on an OpenRouter key: the web decider runs on TypeSafe's API alone. Its requests go through `env`'s
 *  faux Jev under --faux, priced at Jev's published price for the run's cap. */
export function jevWebOf(env: NodeJS.ProcessEnv): { decider: WebDecider | (() => WebDecider | undefined); model: typeof JEV_MODEL } | undefined {
  if (planeOf(env).jev === "off" || webJevOff(env)) return undefined;
  const send = jevSend(env);
  const binding = hostedJev(env);
  if (binding?.route === "unavailable") return undefined;
  if (binding?.provider) {
    const provider = binding.provider;
    const rank = deciderFrom({ ...provider, decide(request, ctx) {
      const current = ranking.getStore();
      return current ? current.decide(request, ctx) : provider.decide(request, ctx);
    } }, { price: JEV_PUBLISHED_PRICING });
    return { decider: { ...rank, guard: binding.relayed && binding.guard ? binding.guard : operatorGuard(binding.guard) }, model: JEV_MODEL };
  }
  const key = binding ? undefined : handedKeyOf(env, JEV_KEY_ENV);
  if (key !== undefined) return keyedJev(env, key);
  const base = binding?.base ?? jevGatewayBase(env);
  const read = jevRunKeyOf(env);
  if (base === undefined || read === undefined) return undefined;
  // Made at the first call the run holds a key for; its provider reads the key again at each request (gatewayJevProvider).
  let made: WebDecider | undefined;
  const decider = (): WebDecider | undefined => {
    const now = read();
    if (typeof now !== "string" || now.trim() === "") return undefined;
    made ??= { ...jevWebDecider({
      key: now, jevProvider: (options) => gatewayJevProvider(jevProvider, base, read, options.fetch), price: JEV_PUBLISHED_PRICING, fetch: send,
    }).decider, guard: operatorGuard() };
    return made;
  };
  return { decider, model: JEV_MODEL };
}

/** One Web for each environment a run's calls are given (main's run process hands process.env; the runner hands each
 *  claim its own), so one run's key, client, pages and breakers never serve another. */
const webs = new WeakMap<NodeJS.ProcessEnv, Web>();
const directWeb = new WeakMap<NodeJS.ProcessEnv, Exclude<Direct, undefined>>();
export const heldWeb = (env: NodeJS.ProcessEnv) => directWeb.get(env) === false ? held() : undefined;
export const hasDirectWeb = (env: NodeJS.ProcessEnv) => directWeb.has(env);
export function bindDirectWeb(env: NodeJS.ProcessEnv, tools: Direct) {
  if (tools !== undefined) directWeb.set(env, tools);
}

// One approved tool invocation can use several providers. Keep the approval
// local to that invocation, never on the shared Web or its environment.
const webApproval = new AsyncLocalStorage<{ claim(signal?: AbortSignal): Promise<void>; sends: number; blocked: boolean }>();
export async function withWebApproval<T>(check: { spend?: () => Promise<string | undefined>; release?: () => Promise<void> },
    run: () => Promise<T>): Promise<T> {
  const { spend, release } = check;
  if (!spend) return run();
  let spent: Promise<string | undefined> | undefined;
  let interrupted = false;
  const approval = {
    sends: 0,
    blocked: false,
    async claim(signal?: AbortSignal) {
      if (approval.blocked) throw new PaidRefused("Web call stopped before dispatch.");
      try {
        signal?.throwIfAborted();
        spent ??= spend();
        const refusal = await (signal ? until(spent, signal) : spent);
        signal?.throwIfAborted();
        if (refusal !== undefined) throw new PaidRefused(refusal);
      } catch (error) {
        approval.blocked = true;
        interrupted = signal?.aborted === true;
        throw error;
      }
    },
  };
  try { return await webApproval.run(approval, run); }
  finally {
    approval.blocked = true;
    if (spent && !approval.sends) {
      // The store write may still commit after the caller stops. Give back
      // only a successful spend, without extending the cancelled request.
      const cleanup = spent.then(refusal => refusal === undefined ? release?.() : undefined);
      if (interrupted) void cleanup.catch(() => serverLog(logLine("web_approval_release_failed", {})));
      else await cleanup;
    }
  }
}

// Direct fetch and keyless providers have no paid claim.
// Check at dispatch so an unused fallback cannot consume the approval.
async function claimWebSend(signal?: AbortSignal) {
  const approval = webApproval.getStore();
  if (!approval) return;
  await approval.claim(signal);
  signal?.throwIfAborted();
  if (approval.blocked) throw new PaidRefused("Web call stopped before dispatch.");
  approval.sends++;
}

// Parallel adds a random session to each Web. A resumed claim gets a new
// Web, but the same approved search or extract must still match its receipt.
function replayBody(provider: string, path: string, body: unknown) {
  if (provider !== "parallel" || (path !== "/v1/search" && path !== "/v1/extract") || typeof body !== "string") return body;
  const input: unknown = JSON.parse(body);
  if (!input || typeof input !== "object" || !Object.hasOwn(input, "session_id")) return body;
  delete (input as Record<string, unknown>).session_id;
  return JSON.stringify(input);
}

export function webPay(env: NodeJS.ProcessEnv, proxy: boolean): Pay {
  return async (fee, send, request) => {
    const tools = directWeb.get(env);
    const binding = fee.by === "jev" ? hostedJev(env) : undefined;
    const operator = binding?.route === "operator_gateway";
    if (tools === false) throw new PaidRefused("Web admission unavailable for this route.");
    const rank = operator ? await binding.ranking?.() : undefined;
    if (operator && !rank) throw Object.assign(new Error("Operator Jev ranking is unavailable. Retry the request."), {
      code: "operator_jev_unavailable", unsent: true, retryable: true,
    });
    if (tools === undefined) return rank
      ? paidRequest({ ...fee, by: "typesafe", operatorRank: rank.tag }, held => ranking.run(rank, send, held))
      : paidRequest(fee, send);
    if (!request || (proxy && fee.by === "firecrawl") ||
        (fee.by === "jev" && !rank && (binding || handedKeyOf(env, JEV_KEY_ENV) === undefined))) {
      throw new PaidRefused("Web admission unavailable for this route.");
    }
    // Protected dispatch owns the rated booking. Carry the same payer and handle on that step.
    if (rank) fee = { ...fee, by: "typesafe" };
    if (fee.unpriced && !request.reportsBilled) {
      throw new PaidRefused("Unpriced web requests require a provider that reports a billed figure.");
    }
    const { call, ordinal, paid } = webSlot();
    const call_id = "web-" + digest([call, ordinal]);
    const signal = request.signal ?? new AbortController().signal;
    const approval = webApproval.getStore();
    let admitted = false;
    try {
      if (approval?.blocked) throw new PaidRefused("Web call stopped before dispatch.");
      const snapshot = digest([request.path, request.body]);
      const body = replayBody(fee.by, request.path, request.body);
      const action = { carrier: "web", provider: fee.by, operation: request.path, call_id,
        input_digest: body === request.body ? snapshot : digest([request.path, body]) };
      const provider_micros = fee.unpriced ? null : Math.round(fee.usd * 1e6);
      const direct: typeof tools = approval ? { ...tools, beforeClaim: async (...args) => {
        await tools.beforeClaim?.(...args);
        await approval.claim(signal);
      } } : tools;
      return await dispatchTool(rank ? { ...direct, operatorRank: rank.tag } : direct, paid, signal, action,
        async () => ({ provider_micros, estimated: false, quote_basis: fee.unpriced ? "unknown" : fee.usd ? "catalog" : "free" }),
        async (c, booking) => {
          admitted = true;
          if (approval?.blocked || signal.aborted || c.provider_micros !== provider_micros || snapshot !== digest([request.path, request.body])) {
            if (approval) approval.blocked = true;
            await booking.release();
            await tools.journal.record({ ...observation(c, "unsent"), reason: "request_changed", billable: false });
            return { kind: "unsent" as const, why: "Web request changed before dispatch." };
          }
          // Throws are uncertain. Only explicit evidence of no send frees the approval.
          if (approval) approval.sends++;
          const sent = await (rank ? ranking.run({ ...rank, admittedBy: tools.runner }, send, fee.usd) : send(fee.usd));
          if ("unbilled" in sent) {
            if (approval) { approval.sends--; approval.blocked = true; }
            await booking.release();
            await tools.journal.record({ ...observation(c, "unsent"), reason: "provider_unsent", billable: false });
            return { kind: "unsent" as const, why: sent.unbilled };
          }
          const billed = sent.billed;
          const stated = billed === true ? sent.providerUsd :
            billed === false && (sent.providerUsd === undefined || sent.providerUsd === 0) ? 0 : undefined;
          const actual = stated !== undefined && Number.isFinite(stated) && stated >= 0 ? Math.round(stated * 1e6) : null;
          if (actual === null || !Number.isSafeInteger(actual)) {
            // Preserve the answer and the hold until provider evidence resolves the charge.
            await tools.journal.record(observation(c, "uncertain"));
            return { kind: "held" as const, usd: fee.usd };
          }
          const local = Math.round(settledUsd(sent, fee.usd) * 1e6);
          // The cap covers both the provider bill and the web price. Preserve
          // the admitted rating inside the quote, including sponsorship.
          const basis = Math.max(actual, local);
          const correct = billed && (provider_micros === null || basis > provider_micros);
          const rated = correct ? booking.measuredMicros(call_id, basis) : undefined;
          if (!Number.isSafeInteger(local) || (correct && rated === undefined)) {
            await tools.journal.record({ ...observation(c, "uncertain"), actual_provider_micros: actual });
            return { kind: "held" as const, usd: fee.usd };
          }
          try {
            if (billed) await booking.settle(call_id, local, rated);
            else await booking.release();
          } finally {
            await tools.journal.record({ ...observation(c, billed ? "metered" : "not_charged"),
              actual_provider_micros: actual, billable: billed,
              ...(local !== actual && { web_settled_micros: local }) });
          }
          return settledCharge(sent, fee.usd);
        }, async () => { throw new PaidRefused("Web call already dispatched."); });
    } catch (error) {
      if (approval) approval.blocked = true;
      if (error instanceof PaidRefused) throw error;
      if (!admitted && roomOf(error)) throw new PaidRefused((await bookingRefusal(error, call, fee)).refused);
      if (error instanceof DirectRefusal) throw new PaidRefused(error.message);
      throw new PaidRefused("Web call could not be confirmed. Do not retry this request.");
    }
  };
}
/** One Robots for each run's environment, as its Web: web_fetch and web_save count a host's first pages together and
 *  share its robots.txt. */
const robotsKept = new WeakMap<NodeJS.ProcessEnv, Robots>();

/** The run's robots.txt check (fetch-robots.ts): robots.txt fetched through GUARD, so with AgentRun's User-Agent; a
 *  page it refuses logged as web_robots_refused once an origin while its robots.txt is kept, under the run its claim
 *  names (never the host or the URL). */
export function robotsOf(env: NodeJS.ProcessEnv): Robots {
  let robots = robotsKept.get(env);
  if (!robots) {
    robots = robotsFor({ fetch: GUARD.fetch, refused: () => serverLog(logLine("web_robots_refused", { run: fetchRunOf(env) ?? "none" })) });
    robotsKept.set(env, robots);
  }
  return robots;
}

/** The run's Web. Each keyed provider either web tool asks has its key read here, once, from the variable its registry
 *  entry names. It starts with the server's keyless holds (web-holds.ts: its spawn environment's, and the server's own
 *  where it runs in the server). The same handoff reports the live limits it meets. Each page web_fetch would send for
 *  is first checked against its host's robots.txt, past the run's first pages of the host (robotsOf), then counted
 *  against web_fetch's budget for its host (fetch-budget.ts: the run's and its workspace's,
 *  kept by its runner; where the run's tools run in the server, by the server, for the run its claim named,
 *  fetchRunOf); a page robots.txt refuses is never counted. Made, it writes the run's one start line, web_destinations: each tool's order, keyed or
 *  keyless, any hold known then, and its classifier (Jev's model and that it ranks, or off); never a key. A search's deadlines
 *  are its call's (web-search.ts), never the Web's. */
export function webOf(env: NodeJS.ProcessEnv, runnerBudget?: ReturnType<typeof admitFetchOf>): Web {
  const made = webs.get(env);
  if (made) return made;
  const order = ordersOf(env);
  const keys: Partial<Record<KeyedProvider, string>> = {};
  for (const id of new Set([...order.search, ...order.fetch])) {
    const named = providerOf(id).key?.env;
    const key = named ? handedKeyOf(env, named) : undefined;
    if (key !== undefined) keys[id as KeyedProvider] = key;
  }
  const fakeFirecrawl = env[FAUX_ENV] ? env[FAUX_FIRECRAWL_ENV] : undefined;
  // Through the host's relay, on a web token. One for the run owner's own Firecrawl connection (fwt1): Firecrawl bills
  // that account, never the workspace, so each request is booked at $0 (WebConfig.ownerPaid). A platform token (fwp1),
  // the host's own key: each request is priced at Firecrawl's plan and booked under firecrawl, as on a server's key.
  const proxyBase = env[FIRECRAWL_PROXY_BASE_ENV]?.trim();
  const firecrawlProxy = proxyBase && keys.firecrawl ? firecrawlProxySend(proxyBase, keys.firecrawl, fetch) : undefined;
  const ownerPaid = firecrawlProxy !== undefined && firecrawlTokenPaidBy(keys.firecrawl!) === "owner";
  const jev = jevWebOf(env);
  const operatorRank = hostedJev(env)?.route === "operator_gateway";
  const robots = robotsOf(env);
  const runId = fetchRunOf(env);
  const budget = runnerBudget ?? admitFetchOf(runId ?? randomUUID());
  const pageGuard = pageGuardFrom(env);
  const resultGuard = webResultGuardFrom(env);
  const resultLog = (line: string) => errLine(line, "info", runId);
  const checkResult = webResultOf(env, resultGuard, resultLog);
  const uncheckedResult = runId && !checkResult && resultGuard !== "off" ? (tool: string) => {
    resultLog(logLine("result_guard", {
      mode: resultGuard, surface: "agentrun_web", tool, run_id: runId, judge: "none",
      action: "deliver", reason_class: "none", latency_ms: 0, judged_chars: 0, route: "none",
    }));
  } : undefined;
  const web = createWeb({
    order,
    // Jev's scores rank each search's results, the most relevant first (judge's default).
    judge: { requireRanking: operatorRank, decider: jev?.decider ?? (() => undefined), guardDecider: hostedGuard(env) ?? (jev ? undefined : keyedGuard(env)), pageGuard, resultGuard, checkResult, uncheckedResult, checkResultLogsAbort: true },
    ...(Object.keys(keys).length ? { keys } : {}),
    ...(ownerPaid ? { ownerPaid: ["firecrawl" as const] } : {}),
    client: clientOf(env),
    beforeKeyless: claimWebSend,
    native: async (query, n, signal) => hostedSearched(query, n, planeOf(env).model, signal, await searchingOn.getStore()?.()),
    guard: { ...GUARD, async fetch(url, options) {
      // A failed admission must not fall through to a direct fetch and cache
      // its answer while the approved call is waiting to resume.
      await claimWebSend(options.signal);
      return GUARD.fetch(url, options);
    } },
    pay: webPay(env, firecrawlProxy !== undefined),
    ...(fakeFirecrawl ? { endpoints: { "firecrawl-keyless": fakeFirecrawl } } : {}),
    send: {
      parallel: async (...args) => ((await fauxFetch(env, FAUX_PARALLEL_ENV)) ?? fetch)(...args),
      firecrawl: firecrawlProxy ?? (async (...args) => ((await fauxFetch(env, FAUX_FIRECRAWL_KEYED_ENV)) ?? fetch)(...args)),
      ...(env[FAUX_ENV] && env[FAUX_EXA_ENV] ? { "exa-keyless": async (...args: Parameters<typeof fetch>) => (await fauxFetch(env, FAUX_EXA_ENV))!(...args) } : {}),
    },
    words: { rateLimited: RATE_LIMITED },
    log: (event, fields) => {
      if (event === "page_guard" || event === "result_guard") resultLog(logLine(event, { ...fields, ...(runId && { run_id: runId }) }));
      else serverLog(logLine(event, fields));
    },
    // robots.txt first, its fetch on the run's network (the faux one under --faux); then the budget, counted, and a
    // refusal logged, under the run its claim names (fetchRunOf), an id of this Web's own where no claim made the
    // environment.
    admit: async (host, url) => (await robots.check(url, await fetchOptions(env, FAUX_ENV))) ?? budget(host),
    ...webHoldOptions(env, serverLog),
  });
  // A separate run process cannot mint a quote. Its runner rebuilds the
  // provider request from the launch and the web tool's arguments.
  const seam = heldWeb(env);
  if (seam) {
    web.search = (input, options) => seam.webSearch({ ...input, n: input.n ?? options?.n }, options?.signal);
    web.fetch = (url, options) => {
      const part = options?.part ?? options?.fallback;
      return seam.webFetch({ url, offset: part?.offset, max_chars: part?.maxChars, objective: options?.find }, options?.signal);
    };
  }
  webs.set(env, web);
  serverLog(logLine("web_destinations", { ...destinationsWords(web.destinations()), ...(keys.firecrawl === undefined ? {} : { firecrawl_via: firecrawlProxy ? "relay" : "api" }), classifier: jev ? `jev ${jev.model} rerank+label` : "off" }));
  return web;
}
