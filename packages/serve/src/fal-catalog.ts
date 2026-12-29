// The fal models an agent can pick from (GET /settings/fal/models), priced models alone: an agent never prices a job.
//  - On the model gateway (AGENT_MODEL_BASE_URL), fal's catalog as on a server's own fal key (below): each job is priced
//    when it runs, at fal's list price for its input read through the gateway, so no price is shown. Where the operator
//    still sets a price list (AGENT_FAL_PRICES, the server's config), a model it names carries the price of one job, and
//    on a first page those fal's page does not list follow, by id. A list that does not read offers nothing (every job is
//    refused), and a catalog fal does not answer leaves the operator's models alone, with a note.
//  - On a server's own fal key (FAL_KEY), a short featured order, then fal's own model catalog (api.fal.ai/v1/models),
//    searched by name or by category, each model one serve can price (falPricedBy): its rate decided, and, for a video
//    model, the input that sets the length fal bills it by named, by a rule written here or by a length rule fal's
//    OpenAPI gives it (fal-length-rule.ts: a reading kept an hour, at most FAL_OFFER_LOOKUPS read anew a listing, one not
//    known yet left out). Each job is priced at fal's list price for its input
//    when it is made; a model priced by its count (`priced_by: "count"`) is priced only where fal bills it per image,
//    megapixel, audio or 1000 characters, which only fal's pricing (read with a key, when a job is made) says. The catalog is public and is read with no key: this
//    server sends none. Only image, video and audio models are offered (the fal tool saves those), never a training
//    endpoint.
//  - On a server with neither, nothing, and a note saying why.
// A pick is an id (tool_settings.fal.models, fal-gateway-models.ts): nothing here takes a price.
//
// fal limits unkeyed reads (a 429 names a Retry-After of about a minute), so each answer is kept CACHE_MS by its query,
// and a 429 is answered as fal's catalog being busy, with the wait it named, never as an empty list.
import { textUpTo } from "./answer-text.js";
import { ApiError, invalid } from "./errors.js";
import { FETCH_USER_AGENT } from "./fetch-user-agent.js";
import { FAL_KEY_ENV, falRouteOf, falStartWords } from "./fal-gateway.js";
import { FAL_PRICES_ENV, falModelIdIssue, falOperatorPrices } from "./fal-gateway-models.js";
import { derivesLength, falHidden, falPricedBy } from "./fal-price.js";
import { FAL_LENGTH_RULES, type FalDerived, type FalLengthRules } from "./fal-length-rule.js";

/** fal's public model catalog. */
export const FAL_CATALOG = "https://api.fal.ai/v1/models";
/** fal's catalog categories of the image, video and audio models the fal tool makes and saves. */
export const FAL_MEDIA_CATEGORIES = ["text-to-image", "image-to-image", "text-to-video", "image-to-video", "video-to-video", "audio-to-video", "text-to-audio", "audio-to-audio", "video-to-audio", "text-to-speech", "speech-to-speech", "speech-to-text", "audio-to-text", "video-to-text"] as const;
const MEDIA: ReadonlySet<string> = new Set(FAL_MEDIA_CATEGORIES);
/** How long one answer of fal's is kept, by its query. */
export const CACHE_MS = 10 * 60_000;
/** The most queries kept. */
const CACHE_MAX = 200;
/** How many models one page of fal's catalog is asked for. */
export const PAGE = 40;
/** One read of fal's catalog. */
export const READ_MS = 15_000;
/** The longest search text. */
export const QUERY_MAX_CHARS = 100;
/** The most video models one listing reads fal's OpenAPI for (offeredModels): the rest wait for a later listing. */
export const FAL_OFFER_LOOKUPS = 6;
/** One deadline for a listing's OpenAPI reads. */
export const FAL_OFFER_LOOKUP_MS = 5_000;
/** The most of one answer of fal's read. */
const ANSWER_MAX_BYTES = 2 * 1024 * 1024;
const CURSOR = /^[A-Za-z0-9_=-]{1,200}$/;
const DATE = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/;

/** One model offered: its id (as the fal tool and tool_settings.fal.models take it), its name and category as fal's
 *  catalog gives them, `featured` for one of FAL_FEATURED, and fal's retirement date and replacement where it names them. */
export type FalCatalogModel = { id: string; name: string; category: string; featured?: true; retires_at?: string; replacement?: string };
/** A catalog model as the listing offers it on a server's own fal key, with how serve prices a job of it (falPricedBy):
 *  `length`, from the input that sets the length fal bills; `count`, from the count its input states. */
export type FalOfferedModel = FalCatalogModel & { priced_by: "length" | "count" };
export type FalCatalogPage = { models: FalCatalogModel[]; next_cursor?: string };

/** The featured order, led by the picker on a server's own fal key: one or two of each kind, every one fal lists and serve
 *  prices end to end: its unit is decided in fal-price.ts's table or read in its test, and a minimal job of it is held. A choice of what to show first, nothing more: any model
 *  fal's catalog offers whose rate is decided can be picked. */
export const FAL_FEATURED: readonly Omit<FalCatalogModel, "featured">[] = [
  { id: "fal-ai/flux/schnell", name: "FLUX.1 [schnell]", category: "text-to-image" },
  { id: "fal-ai/nano-banana-2", name: "Nano Banana 2", category: "text-to-image" },
  { id: "fal-ai/nano-banana-2/edit", name: "Nano Banana 2", category: "image-to-image" },
  { id: "fal-ai/veo3.1/fast", name: "Veo 3.1 Fast", category: "text-to-video" },
  { id: "fal-ai/kling-video/v3/pro/image-to-video", name: "Kling Video v3 Image to Video [Pro]", category: "image-to-video" },
  { id: "fal-ai/elevenlabs/music", name: "Elevenlabs Music", category: "text-to-audio" },
  { id: "fal-ai/elevenlabs/tts/eleven-v3", name: "Elevenlabs Tts Eleven V3", category: "text-to-audio" },
];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

/** One entry of fal's catalog as offered, or none: an entry with no id the fal tool takes (falModelIdIssue), not an image,
 *  video or audio model, or a training endpoint. */
export function offeredOf(entry: unknown): FalCatalogModel | undefined {
  if (!isObject(entry) || typeof entry.endpoint_id !== "string" || falModelIdIssue(entry.endpoint_id)) return undefined;
  const meta = isObject(entry.metadata) ? entry.metadata : {};
  const category = typeof meta.category === "string" ? meta.category : "";
  if (!MEDIA.has(category) || meta.kind === "training") return undefined;
  const retires = typeof entry.retires_at === "string" && DATE.test(entry.retires_at) ? entry.retires_at : undefined;
  const replacement = typeof entry.replacement === "string" && !falModelIdIssue(entry.replacement) ? entry.replacement : undefined;
  return { id: entry.endpoint_id, name: text(meta.display_name, 200) ?? entry.endpoint_id, category, ...(retires ? { retires_at: retires } : {}), ...(replacement ? { replacement } : {}) };
}

/** A listing's query, checked: `q` (search text), `category` (one of FAL_MEDIA_CATEGORIES), `cursor` (a later page, as an
 *  answer's next_cursor gave it). 422 for one that is none of those. */
export function falCatalogQuery(params: URLSearchParams): { q?: string; category?: string; cursor?: string } {
  const issues = [];
  const q = params.get("q")?.trim() || undefined;
  const category = params.get("category") || undefined;
  const cursor = params.get("cursor") || undefined;
  if (q && q.length > QUERY_MAX_CHARS) issues.push({ field: "q", reason: "too_long", message: `q is at most ${QUERY_MAX_CHARS} characters` });
  if (category && !MEDIA.has(category)) issues.push({ field: "category", reason: "not_an_option", message: `category is one of ${FAL_MEDIA_CATEGORIES.join(", ")}` });
  if (cursor && !CURSOR.test(cursor)) issues.push({ field: "cursor", reason: "invalid", message: "cursor is a next_cursor an earlier answer gave" });
  for (const name of params.keys()) if (!["q", "category", "cursor"].includes(name)) issues.push({ field: name, reason: "not_allowed", message: `${name} is not a query of this listing: q, category and cursor are` });
  if (issues.length) throw invalid(issues);
  return { ...(q ? { q } : {}), ...(category ? { category } : {}), ...(cursor ? { cursor } : {}) };
}

/** What a listing reads fal's catalog with (tests: a fetch, a clock), and `lengths`, the length rules read from fal's
 *  OpenAPI (none: the ones every fal meter shares, fal-length-rule.ts). */
export type FalCatalogDeps = { fetch?: typeof fetch; now?: () => number; signal?: AbortSignal; lengths?: FalLengthRules };
type Kept = { at: number; page: FalCatalogPage };
const kept = new Map<string, Kept>();

/** Forgets every kept answer (tests). */
export const forgetFalCatalog = (): void => {
  kept.clear();
  tried.clear();
};

/** One page of fal's catalog for `query`, kept CACHE_MS. A 429 is 424 `upstream_failed` with fal's wait
 *  (`retry_after_ms`); any other failure is 424 too, in words; never an empty list. */
async function catalogPage(query: { q?: string; category?: string; cursor?: string; endpoint_id?: string }, deps: FalCatalogDeps): Promise<FalCatalogPage> {
  const now = deps.now ?? Date.now;
  const params = new URLSearchParams({ limit: String(PAGE) });
  if (query.q) params.set("q", query.q);
  if (query.category) params.set("category", query.category);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.endpoint_id) params.set("endpoint_id", query.endpoint_id);
  const url = `${FAL_CATALOG}?${params}`;
  const hit = kept.get(url);
  if (hit && now() - hit.at < CACHE_MS) return hit.page;
  const within = AbortSignal.timeout(READ_MS);
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url, { headers: { "user-agent": FETCH_USER_AGENT, accept: "application/json" }, redirect: "error", signal: deps.signal ? AbortSignal.any([deps.signal, within]) : within });
  } catch (error) {
    throw new ApiError("upstream_failed", `fal's model catalog did not answer: ${error instanceof Error ? error.message.slice(0, 200) : "the request failed"}. Nothing was listed.`);
  }
  if (response.status === 429) {
    const seconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds : 60;
    throw new ApiError("upstream_failed", `fal's model catalog is busy (it limits listings without a key): try again in ${wait} s. Nothing was listed.`, { retry_after_ms: wait * 1000 });
  }
  // One endpoint looked up (falCatalogModel) that fal's catalog does not have: fal answers 404, which lists none of it.
  if (response.status === 404 && query.endpoint_id) {
    await response.body?.cancel().catch(() => undefined);
    const none: FalCatalogPage = { models: [] };
    if (kept.size >= CACHE_MAX) kept.delete(kept.keys().next().value!);
    kept.set(url, { at: now(), page: none });
    return none;
  }
  if (!response.ok) throw new ApiError("upstream_failed", `fal's model catalog answered ${response.status}. Nothing was listed.`);
  let raw: string | undefined;
  try {
    // Read up to the limit and no further, so an answer past it is never held whole.
    raw = await textUpTo(response, ANSWER_MAX_BYTES);
  } catch (error) {
    throw new ApiError("upstream_failed", `fal's model catalog stopped answering part way: ${error instanceof Error ? error.message.slice(0, 200) : "the read failed"}. Nothing was listed.`);
  }
  if (raw === undefined) throw new ApiError("upstream_failed", `fal's model catalog answered more than the ${ANSWER_MAX_BYTES / (1024 * 1024)} MiB this server reads. Nothing was listed.`);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ApiError("upstream_failed", "fal's model catalog answered no JSON. Nothing was listed.");
  }
  if (!isObject(body) || !Array.isArray(body.models)) throw new ApiError("upstream_failed", "fal's model catalog answered no list of models. Nothing was listed.");
  const next = body.has_more === true && typeof body.next_cursor === "string" && CURSOR.test(body.next_cursor) ? body.next_cursor : undefined;
  const page: FalCatalogPage = { models: body.models.map(offeredOf).filter((model): model is FalCatalogModel => model !== undefined), ...(next ? { next_cursor: next } : {}) };
  if (kept.size >= CACHE_MAX) kept.delete(kept.keys().next().value!);
  kept.set(url, { at: now(), page });
  return page;
}

/** One page of fal's image, video and audio models, as fal's catalog lists them. The first page of a listing with no search
 *  text leads with FAL_FEATURED (of its category, where it names one), each marked `featured`, and leaves them out of the
 *  catalog's models after it and on its later pages; fal's own entry for a featured model gives its name, category and retirement where it lists
 *  one on that page. */
export async function falCatalogModels(params: URLSearchParams, deps: FalCatalogDeps = {}): Promise<FalCatalogPage> {
  const query = falCatalogQuery(params);
  const page = await catalogPage(query, deps);
  if (query.q) return page;
  const featured = FAL_FEATURED.filter((model) => !query.category || model.category === query.category);
  const ids = new Set(featured.map((model) => model.id));
  // A later page of the same listing leaves the featured models out too: the first page led with them.
  if (query.cursor) return { ...page, models: page.models.filter((model) => !ids.has(model.id)) };
  const listed = new Map(page.models.map((model) => [model.id, model]));
  return {
    models: [...featured.map((model): FalCatalogModel => ({ ...model, ...listed.get(model.id), featured: true })), ...page.models.filter((model) => !ids.has(model.id))],
    ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
  };
}

/** fal's catalog entry for one endpoint id (fal's `endpoint_id` lookup, kept as a page is), or undefined where fal's catalog
 *  has none. A catalog that can't be read throws as a page does (424 `upstream_failed`, in words). */
export async function falCatalogModel(id: string, deps: FalCatalogDeps = {}): Promise<FalCatalogModel | undefined> {
  const page = await catalogPage({ endpoint_id: id }, deps);
  return page.models.find((model) => model.id === id);
}

/** A model the operator prices on the model gateway: its id and the USD of one job (AGENT_FAL_PRICES). */
export type FalPricedModel = { id: string; price_usd: number };
/** A model offered on the gateway: one of fal's catalog serve can price (with the operator's price where it names one),
 *  or one the operator prices that the page does not list. */
export type FalGatewayModel = (FalOfferedModel & { price_usd?: number }) | FalPricedModel;
/** GET /settings/fal/models: the server's route to fal (falRouteOf), how each job on it is priced (`pricing`, absent on
 *  `none`), the models offered, `next_cursor` for the next catalog page, and `note` for a partial page or a route issue. */
export type FalModelOptions =
  | { route: "gateway"; pricing: string; models: FalGatewayModel[]; next_cursor?: string; note?: string }
  | { route: "direct"; pricing: string; models: FalOfferedModel[]; next_cursor?: string; note?: string }
  | { route: "none"; models: []; note: string };

/** A catalog model as offered on a server's own fal key, or none where serve can't price a job of it: its rate is not
 *  decided, or it is a video model (fal bills a video by its length or per video) whose length no input is known to set,
 *  so its every job would be refused. `derived`: what fal's OpenAPI gives such a video model (fal-length-rule.ts); one
 *  with a length rule is offered priced by length, as a job of it is when fal bills it per second. */
export function offerOf(model: FalCatalogModel, derived?: FalDerived): FalOfferedModel | undefined {
  const by = falPricedBy(model.id);
  if (!by) return undefined;
  if (by === "count" && model.category.endsWith("-to-video")) return derived && "rule" in derived ? { ...model, priced_by: "length" } : undefined;
  return { ...model, priced_by: by === "count" ? "count" : "length" };
}

/** When each model was last read for a listing (offeredModels), by a count that only rises: the least recently tried go
 *  first, so models whose reads keep failing (never kept) can't take every listing's reads. At most TRIED_MAX kept. */
const tried = new Map<string, number>();
let tries = 0;
const TRIED_MAX = 2000;

/** `models` as offered (offerOf), each video model that only a length rule from fal's OpenAPI could price read through
 *  `lengths`: the reading kept for it (an hour) when there is one, else at most FAL_OFFER_LOOKUPS read anew, together,
 *  within FAL_OFFER_LOOKUP_MS, those never tried or tried longest ago first. A model whose reading is not known (past the
 *  cap, or a read that failed) is left out, and a later listing reads it. */
async function offeredModels(models: readonly FalCatalogModel[], lengths: FalLengthRules, signal?: AbortSignal): Promise<{ models: FalOfferedModel[]; note?: string }> {
  const needs = models.filter((model) => falPricedBy(model.id) === "count" && model.category.endsWith("-to-video") && derivesLength(model.id, "seconds"));
  const derived = new Map<string, FalDerived>();
  for (const model of needs) {
    const known = lengths.known?.(model.id);
    if (known) derived.set(model.id, known);
  }
  const reads = needs
    .filter((model) => !derived.has(model.id))
    .sort((a, b) => (tried.get(a.id) ?? -1) - (tried.get(b.id) ?? -1))
    .slice(0, FAL_OFFER_LOOKUPS);
  for (const model of reads) {
    tried.delete(model.id);
    tried.set(model.id, (tries += 1));
  }
  while (tried.size > TRIED_MAX) tried.delete(tried.keys().next().value!);
  if (reads.length) {
    const within = AbortSignal.timeout(FAL_OFFER_LOOKUP_MS);
    const bound = signal ? AbortSignal.any([signal, within]) : within;
    // A read that fails gives words, never a rule, and is not kept: the model is left out of this listing.
    await Promise.all(reads.map(async (model) => derived.set(model.id, await lengths.ruleFor(model.id, bound))));
  }
  // A schema that rules out a model is cached. A failed or cancelled read, like a deferred one, needs another look.
  const incomplete = needs.some(({ id }) => {
    const reading = derived.get(id);
    return !reading || ("why" in reading && lengths.known && !lengths.known(id));
  });
  return {
    models: models.flatMap((model) => offerOf(model, derived.get(model.id)) ?? []),
    ...(incomplete ? { note: "Some video models could not be checked. Check this page again to look for more models." } : {}),
  };
}

/** How a job on the gateway is priced, and on a server's own fal key. */
export const GATEWAY_PRICING = `each job is held at fal's list price for its input, read through the model gateway when it runs: a model with no price shown is priced when it runs (by its length from the input that sets it, or by its count where fal bills it per image, megapixel, audio or 1000 characters, or at the most its input lets it cost where fal bills it in a unit no input counts exactly), and a job without a quote runs at the charge the gateway states, or with cost unknown if none; a model with a price shown is held at the operator's price of one job (${FAL_PRICES_ENV}, this server's config)`;
export const DIRECT_PRICING = `each job is priced at fal's list price for its input, read from fal's pricing API on this server's own fal key (${FAL_KEY_ENV}) when it is made: a model priced by its length from the input that sets it (including a duration named by fal's OpenAPI for a model billed per second), one priced by its count only where fal bills it per image, megapixel, audio or 1000 characters and its input states how many, one held at the most its input lets it cost where fal bills it in a unit no input counts exactly (booked at the cost fal reports, up to that); a job without a quote records an unknown cost here and fal still bills the server's key`;
/** Why a server with no route to fal offers nothing. */
export const NO_ROUTE = `this server reaches fal neither through a model gateway (AGENT_MODEL_BASE_URL) nor on its own fal key (${FAL_KEY_ENV}), so the fal tool makes no job and no model is offered`;

/** GET /settings/fal/models on a server whose `env` reaches fal as falRouteOf says: one page of fal's catalog
 *  (falCatalogModels) less every model serve can't price (offerOf), read with no key, on the gateway and on a server's own
 *  fal key alike. On the gateway, where the operator's price list (AGENT_FAL_PRICES) reads, a model it names carries its
 *  price, and on a first page the ones the page does not list follow (searched by `q` in their ids, none under a
 *  `category`); a list that does not read offers none, with the server's start line (falStartWords) as the note, fal not
 *  asked; and a catalog fal does not answer leaves the operator's models, with fal's words as the note (with no list, the
 *  catalog's error). With neither route, none and a note. Stores nothing, and never takes a price. */
export async function falModelOptions(params: URLSearchParams, env: NodeJS.ProcessEnv, deps: FalCatalogDeps = {}): Promise<FalModelOptions> {
  const route = falRouteOf(env)?.route;
  if (route === "gateway") {
    const query = falCatalogQuery(params);
    const read = falOperatorPrices(env);
    if (read && "issue" in read) return { route, pricing: GATEWAY_PRICING, models: [], note: falStartWords(env)?.line ?? read.issue };
    const prices = read?.prices ?? new Map<string, number>();
    const needle = query.q?.toLowerCase();
    // The operator's models a first page lists beside fal's (none on a later page or under a category: they name none).
    const operator = (shown: ReadonlySet<string>): FalPricedModel[] => (query.cursor || query.category ? [] : [...prices]
      // A session endpoint (fal-price.ts HIDDEN) is listed by no one, the operator's price or not: it makes no job.
      .filter(([id]) => !shown.has(id) && !falHidden(id) && (!needle || id.toLowerCase().includes(needle)))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, price_usd]) => ({ id, price_usd })));
    let page: FalCatalogPage;
    try {
      page = await falCatalogModels(params, deps);
    } catch (error) {
      // Only a first page with no category has the operator's models to stand in for it; a later page or a category
      // that fails is the catalog's error, so the caller can try that page again.
      if (!prices.size || query.cursor || query.category || !(error instanceof ApiError) || error.code !== "upstream_failed") throw error;
      return { route, pricing: GATEWAY_PRICING, models: operator(new Set()), note: `${error.message} The operator's priced models are listed alone.` };
    }
    // A later page (no category) leaves out the operator's models its first page already listed beside fal's, so no
    // model is listed twice across pages.
    const listedFirst = (id: string): boolean => Boolean(query.cursor) && !query.category && prices.has(id) && (!needle || id.toLowerCase().includes(needle));
    const offered = page.models.flatMap((model) => offerOf(model) ?? []).filter((model) => !listedFirst(model.id)).map((model): FalGatewayModel => (prices.has(model.id) ? { ...model, price_usd: prices.get(model.id)! } : model));
    return { route, pricing: GATEWAY_PRICING, models: [...offered, ...operator(new Set(offered.map((model) => model.id)))], ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}) };
  }
  if (route === "direct") {
    const page = await falCatalogModels(params, deps);
    const offered = await offeredModels(page.models, deps.lengths ?? FAL_LENGTH_RULES, deps.signal);
    return { route, pricing: DIRECT_PRICING, ...offered, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}) };
  }
  falCatalogQuery(params);
  return { route: "none", models: [], note: NO_ROUTE };
}
