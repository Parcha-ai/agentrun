// Says when serve's fal pricing falls behind fal's own model catalog, in one GitHub issue, every day
// (.github/workflows/fal-freshness.yml). serve prices a fal job by the table in packages/serve/src/fal-price.ts (falTable):
// the endpoints whose length or settings set what fal bills, each with the unit and rate it was decided in. Against that
// table, the report lists:
// - retired: an endpoint the table names that fal's catalog no longer lists, or lists with a retirement date (and the
//   replacement it names);
// - undecided: an endpoint fal's catalog lists in a family fal bills by its settings, where the table decides some of the
//   family's endpoints and not this one, so a job on it is refused under a cap until its rate is decided;
// - new on fal: the image, video and audio models fal's catalog dates in the last NEW_DAYS days;
// - price shape, with FAL_KEY in the environment: skip endpoints missing from a complete catalog. List each other
//   named endpoint whose unit or base rate on fal's pricing API is not
//   the one the table decided, or that has no price there;
// - token rates: each token-billed endpoint whose public model page no longer states the per-token rates the table
//   decided (fal's pricing API states such a model in "units" at $1).
// It also counts the image, video and audio models fal lists that the table does not name, which serve could offer, and
// with FAL_KEY how many of those fal prices in a unit serve counts from a job's input alone, the ones it prices in a
// unit serve can't count before a job runs (by unit, with their first ids: a listing offers them, and a job on one is
// refused under a cap and booked at an unknown cost without one), how many it answers no price serve can hold a job at,
// and of those it prices per second, how many have a length rule from fal's public OpenAPI
// (fal-length-rule.ts), which serve prices them by with no table entry. A new model priced per second that has one is not listed as new: serve already prices it.
// Changing the table's prices, units or rates is a money change: this only reports.
//
// fal's catalog (api.fal.ai/v1/models) is public, and is read with no key: `--catalog-out` writes what the report needs
// of it as JSON, in a step with no secret, and the report reads that JSON (`--catalog`), checking that it holds only that
// (readFalCatalog). Unkeyed reads are rate limited (a 429 names a Retry-After of about a minute): the reader waits as told,
// within READ_DEADLINE_MS.
//   node scripts/fal-freshness.mjs                          the report, on stdout, with the catalog read live
//   node scripts/fal-freshness.mjs --catalog-out <file>     fal's catalog, as JSON, and nothing else
//   GH_TOKEN=... [FAL_KEY=...] node scripts/fal-freshness.mjs --catalog <file> --issue --run-url <the run's URL>
// The report reads the table from serve's build, so it needs serve built (packages/serve/dist).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './is-main.mjs';

export const ISSUE_TITLE = 'fal models: new, retired or repriced against serve\'s table';
export const FAL_MODELS = 'https://api.fal.ai/v1/models';
export const FAL_PRICING = 'https://api.fal.ai/v1/models/pricing';
/** How far back a model fal dates counts as new: a week and a day, so a model stays listed for a week of daily runs and a missed run misses none. */
export const NEW_DAYS = 8;
/** The catalog has one deadline and both pricing reads share another, including retries and rate limits. */
export const READ_DEADLINE_MS = 25 * 60_000;
/** How many endpoints one pricing request names. */
export const PRICING_BATCH = 50;
/** fal's catalog categories of the image, video and audio models the fal tool makes and saves. */
export const MEDIA = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video', 'video-to-video', 'audio-to-video', 'text-to-audio', 'audio-to-audio', 'video-to-audio', 'text-to-speech', 'speech-to-speech', 'speech-to-text', 'audio-to-text', 'video-to-text']);
/** The longest the OpenAPI reads for the length rules may take in all. */
export const LENGTH_DEADLINE_MS = 5 * 60_000;
/** How many ids a list shows before it says how many more. */
const SHOWN = 40;
/** A fal endpoint id, as serve checks one (fal-gateway-models.ts falModelIdIssue): <owner>/<app>[/<path>]. */
const ENDPOINT = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
/** A unit fal's pricing API states, as the report may print it: letters, digits and spaces, 1 to 40. fal's text goes into a
 *  public issue, so any other unit is never printed, only named an unrecognised one. */
const UNIT = /^[A-Za-z0-9 ]{1,40}$/;
/** The bucket every unit outside UNIT shares in uncountedOffers (it can't match UNIT, so no real unit takes it). */
export const UNRECOGNISED_UNIT = '?';
/** A unit fal states, for the report: in backticks where it passes UNIT, else "an unrecognised unit". */
export const unitWords = (unit) => (typeof unit === 'string' && UNIT.test(unit) ? `\`${unit}\`` : 'an unrecognised unit');
const DATE = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/;

const listed = (ids) => (ids.length <= SHOWN ? ids.map((id) => `\`${id}\``).join(', ') : `${ids.slice(0, SHOWN).map((id) => `\`${id}\``).join(', ')} and ${ids.length - SHOWN} more`);
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the report needs of one entry of fal's catalog: its id, category, date, retirement date and replacement, and
 *  whether it is a training endpoint. Undefined for an entry with no endpoint id. */
export function entryOf(model) {
  if (!isObject(model) || typeof model.endpoint_id !== 'string' || !ENDPOINT.test(model.endpoint_id)) return undefined;
  const meta = isObject(model.metadata) ? model.metadata : {};
  const text = (value, shape) => (typeof value === 'string' && (!shape || shape.test(value)) ? value : undefined);
  return {
    id: model.endpoint_id,
    ...(text(meta.category, /^[a-z0-9-]{1,40}$/) ? { category: meta.category } : {}),
    ...(text(meta.date, DATE) ? { date: meta.date } : {}),
    ...(text(model.retires_at, DATE) ? { retires_at: model.retires_at } : {}),
    ...(text(model.replacement, ENDPOINT) ? { replacement: model.replacement } : {}),
    ...(meta.kind === 'training' ? { training: true } : {}),
  };
}

/** `data` as a catalog `--catalog-out` wrote: `{ read_at, models }`, each model only entryOf's fields. Throws on anything
 *  else, so the report reads ids and dates, never markup or a field it does not know. */
export function readFalCatalog(data) {
  if (!isObject(data) || Object.keys(data).some((key) => key !== 'read_at' && key !== 'models')) throw new Error('the catalog is not { read_at, models }');
  if (typeof data.read_at !== 'string' || !DATE.test(data.read_at)) throw new Error('the catalog names no read_at time');
  if (!Array.isArray(data.models) || data.models.length === 0) throw new Error('the catalog lists no models');
  const fields = { id: ENDPOINT, category: /^[a-z0-9-]{1,40}$/, date: DATE, retires_at: DATE, replacement: ENDPOINT };
  for (const model of data.models) {
    if (!isObject(model) || typeof model.id !== 'string') throw new Error('a catalog model has no id');
    for (const [key, value] of Object.entries(model)) {
      if (key === 'training' ? value !== true : !(key in fields) || typeof value !== 'string' || !fields[key].test(value)) throw new Error(`catalog model ${JSON.stringify(model.id).slice(0, 200)} has a field the report does not read: ${key}`);
    }
  }
  return { read_at: data.read_at, models: data.models };
}

/** Waits as a 429 says (Retry-After seconds, else a minute), within `deadline`; false when the wait would pass it. */
async function waited(response, deadline, now, wait) {
  const seconds = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
  const ms = (Number.isFinite(seconds) && seconds >= 0 ? seconds : 60) * 1000 + 1000;
  if (now() + ms > deadline) return false;
  await wait(ms);
  return true;
}

const RETRY_DELAYS = [5000, 15000, 45000];

function retryDelay(response, fallback, now) {
  const value = response?.headers.get('retry-after')?.trim();
  if (!value) return fallback;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now()) : fallback;
}

/** Retry one page, including a dropped connection while reading its body. Rate limits have their own wait
 *  and do not consume a transient retry. No request or wait gets a fresh deadline. */
async function readPage(url, headers, { get, now, wait, deadline, deadlineMs, source }) {
  const minutes = deadlineMs / 60_000;
  const late = () => new Error(`${source} was not read within ${minutes} minutes`);
  let retries = 0;
  for (;;) {
    const left = deadline - now();
    if (left <= 0) throw late();
    let response, body, failure;
    try {
      response = await get(url, { headers, signal: AbortSignal.timeout(Math.min(30_000, left)) });
      if (response.ok) body = await response.json();
    } catch (error) {
      if (now() >= deadline) throw late();
      if (error instanceof SyntaxError) throw error;
      failure = error;
    }
    if (now() >= deadline) throw late();
    if (!failure) {
      if (response.status === 429) {
        if (!(await waited(response, deadline, now, wait))) throw new Error(`${source} stayed rate limited past ${minutes} minutes`);
        continue;
      }
      if (![500, 502, 503, 504].includes(response.status)) return { response, body };
      failure = new Error(`${source} answered ${response.status}`);
    }
    if (retries === RETRY_DELAYS.length) throw failure;
    const delay = retryDelay(response, RETRY_DELAYS[retries++], now);
    if (now() + delay >= deadline) throw late();
    await wait(delay);
  }
}

/** fal's whole catalog, page by page (100 a page, by its cursor), with no key: entryOf each model. */
export async function readCatalogPages({ fetch: get = fetch, now = Date.now, wait = sleep, deadlineMs = READ_DEADLINE_MS } = {}) {
  const models = [];
  const options = { get, now, wait, deadline: now() + deadlineMs, deadlineMs, source: "fal's catalog" };
  try {
    await catalogInto(models, options);
    return models;
  } catch (error) {
    throw new Error(`${error.message}, after ${models.length} models`, { cause: error });
  }
}

async function catalogInto(models, options) {
  let cursor;
  for (let page = 0; page < 1000; page += 1) {
    const url = `${FAL_MODELS}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { response, body } = await readPage(url, undefined, options);
    if (!response.ok) throw new Error(`fal's catalog answered ${response.status}`);
    if (!isObject(body) || !Array.isArray(body.models)) throw new Error('fal\'s catalog answered no models list');
    models.push(...body.models.map(entryOf).filter(Boolean));
    if (body.has_more !== true) return;
    if (typeof body.next_cursor !== 'string' || !body.next_cursor) throw new Error('fal\'s catalog said it has more and named no cursor');
    cursor = body.next_cursor;
  }
  throw new Error('fal\'s catalog ran past 1,000 pages');
}

/** fal's unit price and unit for each of `ids` on its pricing API, on `key`, PRICING_BATCH a request: a Map of id to
 *  `{ unit, unitPrice }`, read by serve's own reading of an answer (`priceIn`). An id fal answers no USD price for is not
 *  in it, nor one priced at $0, which serve reads as no price. fal answers a batch that names an id it does not know with
 *  a 404, so such a batch is asked again in halves until the 404 names one id alone: that id is added to `unpriced` (when
 *  given), and every other is read; a 404 for every id alone is an error. Every request, the halves' too, is made within
 *  the supplied absolute deadline, or `deadlineMs` from the start of a standalone read. */
export async function readPrices(ids, key, priceIn, { fetch: get = fetch, now = Date.now, wait = sleep, deadlineMs = READ_DEADLINE_MS, deadline = now() + deadlineMs, unpriced } = {}) {
  const prices = new Map();
  const options = { get, now, wait, deadline, deadlineMs, source: "fal's pricing API" };
  let completed = 0;
  /** One batch, its pages; false where fal answers 404 (an id in it it does not know), nothing read from it. */
  const readBatch = async (batch) => {
    let cursor;
    for (let page = 0; page < 100; page += 1) {
      const query = new URLSearchParams(batch.map((id) => ['endpoint_id', id]));
      if (cursor) query.set('cursor', cursor);
      const { response, body } = await readPage(`${FAL_PRICING}?${query}`, { authorization: `Key ${key}` }, options);
      if (response.status === 404 && page === 0) return false;
      if (!response.ok) throw new Error(`fal's pricing API answered ${response.status}`);
      for (const id of batch) {
        const price = priceIn(body, id);
        // $0 is no price to serve (falMeter refuses the job under a cap), so it is none here too.
        if (price && price.unitPrice > 0 && !prices.has(id)) prices.set(id, price);
      }
      if (!isObject(body) || body.has_more !== true) return true;
      if (typeof body.next_cursor !== 'string' || !body.next_cursor) throw new Error('fal\'s pricing API said it has more and named no cursor');
      cursor = body.next_cursor;
    }
    throw new Error('fal\'s pricing API ran past 100 pages for one batch');
  };
  /** A batch, or, where fal answers 404, each half of it in turn, down to the one id it does not know. */
  const read = async (batch) => {
    if (await readBatch(batch)) { completed += batch.length; return; }
    if (batch.length === 1) { completed += 1; lone += 1; unpriced?.add(batch[0]); return; }
    const half = Math.ceil(batch.length / 2);
    await read(batch.slice(0, half));
    await read(batch.slice(half));
  };
  // The ids fal answered 404 for alone, counted whether or not the caller asks for them (`unpriced`).
  let lone = 0;
  try {
    for (let at = 0; at < ids.length; at += PRICING_BATCH) await read(ids.slice(at, at + PRICING_BATCH));
    // A 404 for every id alone says the request is wrong, not that fal knows none of them.
    if (ids.length > 1 && lone === ids.length) throw new Error(`fal's pricing API answered 404 for each of the ${ids.length} ids alone`);
  } catch (error) {
    throw new Error(`${error.message}, after ${completed} of ${ids.length} endpoints`, { cause: error });
  }
  return prices;
}

/** The table (falTable) against fal's catalog, at `now` (ms):
 *  - `retired`: named endpoints the catalog does not list (`gone`) or lists with a retirement date;
 *  - `undecided`: catalog endpoints in a family billed by its settings that the table decides part of, not named;
 *  - `refusedFamilies`: families the table decides none of, each with how many endpoints the catalog lists in it;
 *  - `fresh`: image, video and audio models (MEDIA, not training) the catalog dates in the last NEW_DAYS days, not named;
 *  - `offer`: the image, video and audio models it lists that the table does not name, outside the families billed by
 *    their settings and not retiring, which serve could offer. */
export function diffTable(table, models, now) {
  const named = new Set(table.endpoints.map((entry) => entry.endpoint));
  const byId = new Map(models.map((model) => [model.id, model]));
  const familyOf = (id) => table.families.find((family) => id === family || id.startsWith(`${family}/`));
  const decided = new Set(table.endpoints.map((entry) => familyOf(entry.endpoint)).filter(Boolean));
  const retired = table.endpoints.flatMap(({ endpoint }) => {
    const model = byId.get(endpoint);
    if (!model) return [{ endpoint, gone: true }];
    return model.retires_at ? [{ endpoint, retires_at: model.retires_at, ...(model.replacement ? { replacement: model.replacement } : {}) }] : [];
  });
  const undecided = models.filter((model) => !named.has(model.id) && decided.has(familyOf(model.id))).map((model) => model.id).sort();
  const refusedFamilies = table.families.filter((family) => !decided.has(family)).map((family) => ({ family, count: models.filter((model) => familyOf(model.id) === family).length }));
  const media = (model) => !model.training && MEDIA.has(model.category) && !named.has(model.id);
  const since = new Date(now - NEW_DAYS * 86_400_000).toISOString();
  const fresh = models.filter((model) => media(model) && model.date && model.date >= since).map((model) => model.id).sort();
  const offer = models.filter((model) => media(model) && !familyOf(model.id) && !model.retires_at);
  return { retired, undecided, refusedFamilies, fresh, offer };
}

/** Each named endpoint whose price on fal's pricing API (`prices`, readPrices) is not the shape the table decided: none
 *  there or $0 (`missing`), a unit it is not priced in here (`unit`), or a rate other than its tiers' base (`rate`). */
export function priceShape(table, prices, unpriced = new Set()) {
  return table.endpoints.flatMap((entry) => {
    const price = prices.get(entry.endpoint);
    if (unpriced.has(entry.endpoint)) return [{ endpoint: entry.endpoint, unpriced: true }];
    if (!price) return [{ endpoint: entry.endpoint, missing: true }];
    const changes = [];
    if (entry.units && !entry.units.includes(price.unit)) changes.push(`priced per ${unitWords(price.unit)}, decided per ${entry.units.join(' or ')}`);
    if (entry.base !== undefined && price.unitPrice !== entry.base) changes.push(`$${price.unitPrice} a unit, its tiers decided against $${entry.base}`);
    return changes.length ? [{ endpoint: entry.endpoint, changes }] : [];
  });
}

/** Each token-billed endpoint (an entry with `tokenRates`) whose model page, as `readPage` returns its text, no longer
 *  states one of the rates the table decided, in USD per million tokens: `{ endpoint, missing: ['input $1.764', ...] }`.
 *  fal's pricing API states such a model in "units" at $1 (a dollar of its token usage), so its rates are read from the
 *  page fal publishes them on. */
export async function tokenRatesShape(table, readPage) {
  const changes = [];
  for (const entry of table.endpoints.filter((one) => one.tokenRates)) {
    const text = await readPage(entry.endpoint);
    // Each dollar amount as a number: $37.50 is 37.5, while $1.7649 is not 1.764 and $3.50 is not 3.
    const amounts = new Set([...text.matchAll(/\$([0-9][0-9,]*(?:\.[0-9]+)?)/g)].map(([, said]) => Number(said.replaceAll(',', ''))));
    const missing = Object.entries(entry.tokenRates).filter(([, rate]) => !amounts.has(Number(rate))).map(([name, rate]) => `${name} $${rate}`);
    if (missing.length) changes.push({ endpoint: entry.endpoint, missing });
  }
  return changes;
}

/** A model page's text on fal.ai, read with no key. */
export const readModelPage = (get = fetch) => async (endpoint) => {
  const answer = await get(`https://fal.ai/models/${endpoint}`, { signal: AbortSignal.timeout(30_000) });
  if (!answer.ok) throw new Error(`fal's model page for ${endpoint} answered ${answer.status}`);
  return answer.text();
};

/** How many of `offer` fal prices (`prices`) in a unit serve counts from a job's input alone (`countedBefore`). */
export const pricedOffers = (offer, prices, countedBefore) => offer.filter((model) => countedBefore.includes(prices.get(model.id)?.unit)).length;

/** Of `offer`, the models fal prices in a unit serve counts neither from a job's input (`countedBefore`) nor by a length
 *  (`seconds`, counted under lengthRules): a listing offers them, and a job on one is refused under a cap and booked at an
 *  unknown cost without one. Grouped by unit, most models first, each with its ids sorted; every unit outside UNIT shares
 *  one group, UNRECOGNISED_UNIT. */
export function uncountedOffers(offer, prices, countedBefore) {
  const byUnit = new Map();
  for (const model of offer) {
    const unit = prices.get(model.id)?.unit;
    if (unit === undefined || unit === 'seconds' || countedBefore.includes(unit)) continue;
    const key = UNIT.test(unit) ? unit : UNRECOGNISED_UNIT;
    byUnit.set(key, [...(byUnit.get(key) ?? []), model.id]);
  }
  return [...byUnit].map(([unit, ids]) => ({ unit, ids: ids.sort() })).sort((a, b) => b.ids.length - a.ids.length || (a.unit < b.unit ? -1 : 1));
}

/** How many of `offer` fal knows (no 404 for it alone, `unpriced`) but answers no price serve can hold a job at (`prices`
 *  holds none for it: none in USD, no unit, or $0). With pricedOffers, the per-second ones, uncountedOffers and the
 *  unpriced ones, every offer is counted once. */
export const noPriceOffers = (offer, prices, unpriced) => offer.filter((model) => !prices.has(model.id) && !unpriced.has(model.id)).length;

/** How many ids of a unit the report shows, and how many units: the rest are counted, never listed, so the issue body
 *  stays far inside GitHub's 65,536 characters however many models and units fal adds (for ids of the length fal's
 *  endpoints have, well under 100 characters; a unit is at most 40, UNIT). */
export const UNCOUNTED_SHOWN = 8;
export const UNCOUNTED_UNITS = 12;

/** Each of `ids` as fal's OpenAPI for it reads (serve's readFalOpenApi as `read`, falLengthRuleOf as `ruleOf`): 'derived'
 *  where it gives a length rule, 'refused' where it gives none, 'unread' where it can't be read or the deadline passed
 *  first. `concurrency` reads at a time. */
export async function lengthRules(ids, { read, ruleOf, now = Date.now, deadlineMs = LENGTH_DEADLINE_MS, concurrency = 4 }) {
  const deadline = now() + deadlineMs;
  const readings = new Map();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      const left = deadline - now();
      if (left <= 0) { readings.set(id, 'unread'); continue; }
      try {
        readings.set(id, 'rule' in ruleOf(await read(id, AbortSignal.timeout(Math.min(30_000, left))), id) ? 'derived' : 'refused');
      } catch {
        readings.set(id, 'unread');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return readings;
}

/** `diff` with each new model whose reading (`readings`, lengthRules) is 'derived' left out of `fresh`, and `lengths`: of
 *  `perSecond` (the offered models fal prices per second, as read), how many are derived, refused and unread, and how
 *  many new ones were left out. */
export function withLengths(diff, perSecond, readings) {
  const count = (state) => perSecond.filter((id) => readings.get(id) === state).length;
  const fresh = diff.fresh.filter((id) => readings.get(id) !== 'derived');
  return { diff: { ...diff, fresh }, lengths: { perSecond: perSecond.length, derived: count('derived'), refused: count('refused'), unread: count('unread'), freshDerived: diff.fresh.length - fresh.length } };
}

/** Read the table first. Offers and new models share the time left and their own set of unknown ids. */
export async function pricingChecks(table, diff, falKey, { priceIn, derivesLength, falRateDecided, readFalOpenApi, falLengthRuleOf }, options = {}) {
  if (!falKey) return { diff };
  const deadline = (options.now ?? Date.now)() + (options.deadlineMs ?? READ_DEADLINE_MS);
  // A retirement date alone does not mean the endpoint is gone. Without a catalog, check the whole table.
  const gone = new Set(diff?.retired.filter((entry) => entry.gone).map((entry) => entry.endpoint));
  const endpoints = table.endpoints.filter((entry) => !gone.has(entry.endpoint));
  let shape;
  try {
    const unpriced = new Set();
    const prices = await readPrices(endpoints.map((entry) => entry.endpoint), falKey, priceIn, { ...options, deadline, unpriced });
    shape = priceShape({ endpoints }, prices, unpriced);
  } catch (error) {
    shape = { failed: error.message };
  }
  const result = { diff, shape, omitted: gone.size };
  if (!diff) return result;

  const ids = [...new Set([...diff.offer.map((model) => model.id), ...diff.fresh])];
  const unpriced = new Set();
  try {
    const prices = await readPrices(ids, falKey, priceIn, { ...options, deadline, unpriced });
    const priced = pricedOffers(diff.offer, prices, table.countedBefore);
    const unpricedOffers = diff.offer.filter((model) => unpriced.has(model.id)).length;
    const uncounted = uncountedOffers(diff.offer, prices, table.countedBefore);
    const noPrice = noPriceOffers(diff.offer, prices, unpriced);
    // Read each eligible per-second model's OpenAPI once, including fresh models outside the offers.
    const perSecondOf = (list) => list.filter((id) => prices.get(id)?.unit === 'seconds' && derivesLength(id, 'seconds') && falRateDecided(id));
    const perSecond = perSecondOf(diff.offer.map((model) => model.id));
    const readings = await lengthRules([...new Set([...perSecond, ...perSecondOf(diff.fresh)])], { read: readFalOpenApi(), ruleOf: falLengthRuleOf });
    return { ...result, priced, unpricedOffers, uncounted, noPrice, ...withLengths(diff, perSecond, readings) };
  } catch (error) {
    return { ...result, offersFailed: error.message };
  }
}

/** The report: `{ behind, failed, text, offerable }`. `catalogFailed`, why the catalog could not be read; `shape`, the
 *  price check's result (priceShape's list), `{ skipped }` or `{ failed }`; `priced`, pricedOffers where it ran. */
export function report({ table, catalogFailed, diff, readAt, offersFailed, omitted = 0, shape = { skipped: 'no FAL_KEY' }, priced, unpricedOffers, lengths, uncounted = [], noPrice = 0, tokens = [] }) {
  const lines = [];
  let behind = false, failed = false;
  lines.push('## fal\'s catalog');
  if (catalogFailed) {
    failed = true;
    lines.push(`fal's catalog could not be read: ${catalogFailed}. Nothing below is checked against it.`);
  } else {
    lines.push(`Read ${readAt}. serve's table (packages/serve/src/fal-price.ts) names ${table.endpoints.length} endpoints.`);
    lines.push('', '### Retired');
    if (!diff.retired.length) lines.push('fal lists every endpoint the table names, with no retirement date.');
    for (const one of diff.retired) {
      behind = true;
      lines.push(one.gone ? `- \`${one.endpoint}\`: fal's catalog no longer lists it.` : `- \`${one.endpoint}\`: retires ${one.retires_at.slice(0, 10)}${one.replacement ? `; fal names \`${one.replacement}\` in its place` : ''}.`);
    }
    lines.push('', '### Undecided in a family billed by its settings');
    if (!diff.undecided.length) lines.push('The table decides every endpoint fal lists in the families it prices by their settings.');
    else {
      behind = true;
      lines.push(`A job on one is refused under a cap until its rate is decided: ${listed(diff.undecided)}.`);
    }
    const whole = diff.refusedFamilies.filter((one) => one.count);
    if (whole.length) lines.push(`Refused as whole families, by decision: ${whole.map((one) => `\`${one.family}\` (${one.count})`).join(', ')}.`);
    lines.push('', `### New on fal (dated in the last ${NEW_DAYS} days)`);
    if (!diff.fresh.length) lines.push('None.');
    else {
      behind = true;
      lines.push(`${diff.fresh.length} image, video or audio models: ${listed(diff.fresh)}.`);
    }
    if (lengths?.freshDerived) lines.push(`${lengths.freshDerived} more, priced per second, are not listed: fal's OpenAPI gives each a length rule serve prices it by.`);
  }
  lines.push('', '## Price shape (fal\'s pricing API)');
  if (omitted) lines.push(`No price was requested for ${omitted} ${omitted === 1 ? 'endpoint' : 'endpoints'} because the catalog no longer lists ${omitted === 1 ? 'it' : 'them'}.`);
  if (shape.skipped) lines.push(`Skipped (${shape.skipped}).`);
  else if (shape.failed) { failed = true; lines.push(`The check failed (${shape.failed}).`); }
  else if (!shape.length) {
    const checked = table.endpoints.length - omitted;
    const subject = checked === 1 ? "The checked endpoint" : omitted ? `Each of the ${checked} checked endpoints` : `Each of the table's ${checked} endpoints`;
    if (checked) lines.push(`${subject} is priced in the unit, and at the base rate, the table decided.`);
  } else {
    behind = true;
    for (const one of shape) lines.push(one.unpriced ? `- \`${one.endpoint}\`: unpriced: fal's pricing API does not know it (404 for it alone).` : one.missing ? `- \`${one.endpoint}\`: fal's pricing API answers no price serve can hold a job at (none in USD, or $0).` : `- \`${one.endpoint}\`: ${one.changes.join('; ')}.`);
  }
  const tokenBilled = table.endpoints.filter((entry) => entry.tokenRates);
  if (tokenBilled.length) {
    lines.push('', '## Token rates (fal\'s model pages)');
    if (tokens.failed) { failed = true; lines.push(`The check failed (${tokens.failed}).`); }
    else if (!tokens.length) lines.push(`Each of the table's ${tokenBilled.length} token-billed endpoints still states the rates the table decided.`);
    else {
      behind = true;
      for (const one of tokens) lines.push(`- \`${one.endpoint}\`: its page no longer states ${one.missing.join(', ')} per million tokens.`);
    }
  }
  const offerable = catalogFailed ? undefined : diff.offer.length;
  if (offerable !== undefined) {
    lines.push('', '## Could offer');
    if (offersFailed) {
      failed = true;
      lines.push(`The offers' prices could not be read (${offersFailed}).`);
    }
    lines.push(`fal lists ${offerable} image, video and audio models that the table does not name, outside the families billed by their settings and not retiring.${priced === undefined ? '' : ` fal prices ${priced} of them in a unit serve counts from a job's input alone (images, megapixels, audios or characters), so a capped run can hold them.`}${unpricedOffers ? ` ${unpricedOffers} of them are unpriced: fal's pricing API does not know them (404 for each alone).` : ''}${noPrice ? ` ${noPrice} of them have no price serve can hold a job at (none in USD, no unit, or $0).` : ''}`);
    if (lengths?.perSecond) lines.push(`fal prices ${lengths.perSecond} of them per second: ${lengths.derived} have a length rule from fal's OpenAPI, so a job is priced at the duration it names; ${lengths.refused} have none and are refused under a cap${lengths.unread ? `; ${lengths.unread} could not be read` : ''}.`);
    if (uncounted.length) {
      const total = uncounted.reduce((sum, one) => sum + one.ids.length, 0);
      lines.push(`fal prices ${total} of them in a unit serve can't count before a job runs: a job on one is refused under a cap, and booked at an unknown cost without one. By unit:`);
      for (const { unit, ids } of uncounted.slice(0, UNCOUNTED_UNITS)) {
        const shown = ids.slice(0, UNCOUNTED_SHOWN).map((id) => `\`${id}\``).join(', ');
        const rest = ids.length - UNCOUNTED_SHOWN;
        lines.push(`- ${unit === UNRECOGNISED_UNIT ? 'Units fal states in text the report does not print' : unitWords(unit)}: ${ids.length}: ${shown}${rest > 0 ? `, and ${rest} more` : ''}.`);
      }
      const others = uncounted.slice(UNCOUNTED_UNITS);
      if (others.length) lines.push(`- ${others.length} more units, ${others.reduce((sum, one) => sum + one.ids.length, 0)} models.`);
    }
  }
  return { behind, failed, text: lines.join('\n'), offerable };
}

/** What to do with the issue: `{ action: 'open' | 'update' | 'close' | 'none', number?, body? }`. Closed only when every
 *  configured check succeeded and nothing is listed; a failed check keeps it open, or opens it, with the failure in it. */
export function issuePlan({ behind, failed = false, text, open, runUrl = '' }) {
  const head = `The daily fal model check ([run](${runUrl}))`;
  if (!behind && !failed) return open === undefined ? { action: 'none' } : { action: 'close', number: open, body: `${head} finds serve's fal table current with fal's catalog.` };
  const failure = 'Some of its checks failed; each failure is below.';
  const says = behind
    ? `finds fal's catalog ahead of serve's fal table (packages/serve/src/fal-price.ts). A change to the table's prices, units or rates is a money change and is reviewed as one.${failed ? ` ${failure} More may be listed once they pass.` : ''}`
    : `could not finish, so whether serve's fal table is current is not known. ${failure}`;
  const body = `${head} ${says}\n\n${text}`;
  return open === undefined ? { action: 'open', body } : { action: 'update', number: open, body };
}

const argOf = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const out = argOf(args, '--catalog-out');
  if (out) {
    const models = await readCatalogPages();
    writeFileSync(out, `${JSON.stringify({ read_at: new Date().toISOString(), models })}\n`);
    console.log(`fal's catalog: ${models.length} models, written to ${out}`);
    process.exit(0);
  }
  // Read before serve is imported: serve's secrets module takes every secret-named variable out of the environment as it
  // loads (secrets.ts), FAL_KEY among them, so a read after the import finds none.
  const falKey = process.env.FAL_KEY;
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { falTable, priceIn, derivesLength, falRateDecided } = await import(pathToFileURL(join(root, 'packages', 'serve', 'dist', 'fal-price.js')).href);
  const { falLengthRuleOf, readFalOpenApi } = await import(pathToFileURL(join(root, 'packages', 'serve', 'dist', 'fal-length-rule.js')).href);
  const table = falTable();
  const given = argOf(args, '--catalog');
  let catalog, catalogFailed;
  try {
    catalog = given ? readFalCatalog(JSON.parse(readFileSync(given, 'utf8'))) : { read_at: new Date().toISOString(), models: await readCatalogPages() };
  } catch (error) {
    catalogFailed = error.code === 'ENOENT' ? 'the step that reads it wrote nothing' : error.message;
  }
  const diff = catalog && diffTable(table, catalog.models, Date.now());
  const checks = await pricingChecks(table, diff, falKey, { priceIn, derivesLength, falRateDecided, readFalOpenApi, falLengthRuleOf });
  let tokens;
  try { tokens = await tokenRatesShape(table, readModelPage()); } catch (error) { tokens = { failed: error.message }; }
  const { behind, failed, text } = report({ table, catalogFailed, readAt: catalog?.read_at, ...checks, tokens });
  console.log(text);
  if (args.includes('--issue')) {
    const runUrl = argOf(args, '--run-url') ?? '';
    const gh = (...rest) => execFileSync('gh', rest, { encoding: 'utf8' });
    const found = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title', '--limit', '20'))
      .filter((issue) => issue.title === ISSUE_TITLE).map((issue) => issue.number).sort((a, b) => a - b);
    const plan = issuePlan({ behind, failed, text, open: found[0], runUrl });
    if (plan.action === 'open') console.log(gh('issue', 'create', '--title', ISSUE_TITLE, '--body', plan.body).trim());
    if (plan.action === 'update') gh('issue', 'edit', String(plan.number), '--body', plan.body);
    if (plan.action === 'close') gh('issue', 'close', String(plan.number), '--comment', plan.body);
    console.log(`The fal model issue: ${plan.action}${plan.number ? ` #${plan.number}` : ''}`);
  }
}
