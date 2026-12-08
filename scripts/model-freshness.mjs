// Says when serve's model list falls behind, in one GitHub issue, every day (.github/workflows/model-freshness.yml):
// - OpenRouter's public model list (no key), the first source: for the vendors serve's catalog covers
//   (OPENROUTER_VENDORS), the chat models it listed in the last NEW_DAYS days under an id the pinned catalog lacks, and
//   the catalog's OpenRouter models it prices otherwise than the catalog does;
// - pi-ai: the catalog serve pins against npm's latest, per provider, the chat models a newer release adds and drops (the
//   picker reads that catalog, packages/serve/src/model-form.ts, so a release it lacks is models it does not offer);
// - each vendor in VENDORS (those serve takes a key for, MODEL_KEYS, and the hosts the gateway routes to), with its key
//   in the job's environment, a cross-check of OpenRouter: the chat ids its own models list serves that the pinned
//   catalog does not list, and those the catalog lists that the vendor no longer serves. A vendor the catalog has no
//   provider for is compared with the gateway's routes to it, else only counted;
// - a model gateway (MODEL_GATEWAY_URL and MODEL_GATEWAY_KEY, LiteLLM's /model/info, else /v1/models): its chat models
//   that serve's own price lookup (packages/serve's catalogPrice) finds no metered price for, which a run behind it is
//   held and booked unpriced on.
// A source with no key or URL is not checked, and the issue says so. A check that fails (a 401, a 5xx, a timeout) keeps
// the issue open with the failure in it: only a run whose every configured check succeeds and finds nothing behind
// closes it.
//
// npm's latest pi-ai is code nobody here has reviewed, and OpenRouter's answer is input nobody here wrote, so neither is
// read where a key is. `--catalog-out` reads the catalog's ids alone and `--openrouter-out` OpenRouter's checked list,
// each written as JSON, in a job with no secrets (the workflow's first job); the report reads that JSON again, checked
// again (`--catalog`, `--openrouter`). Run without them, the report starts each reading in a child process with an empty
// environment.
//   node scripts/model-freshness.mjs                          the report, on stdout
//   node scripts/model-freshness.mjs --against 1.5.2          the same, with that release in place of npm's latest
//   node scripts/model-freshness.mjs --catalog-out <file>     npm's latest catalog ids, as JSON, and nothing else
//   node scripts/model-freshness.mjs --openrouter-out <file>  OpenRouter's model list, checked and trimmed, as JSON
//   GH_TOKEN=... node scripts/model-freshness.mjs --catalog <file> --openrouter <file> --issue --run-url <the run's URL>
// The report prices the gateway's models with serve's own lookup, so it needs serve built (packages/serve/dist).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './is-main.mjs';
import { npmSpawnSync } from './npm-command.mjs';

export const ISSUE_TITLE = 'Model list: behind pi-ai, a vendor or the gateway';
const PI_AI = '@earendil-works/pi-ai';
/** How many ids a list shows before it says how many more. */
const SHOWN = 40;

/** Each provider's chat model ids in a catalog (pi-ai's getModels()), sorted. */
export function catalogIds(models) {
  const by = {};
  for (const model of models) if ((model.type ?? 'chat') === 'chat') (by[model.provider] ??= []).push(model.id);
  for (const ids of Object.values(by)) ids.sort();
  return by;
}

/** `data` (a `--catalog` file's JSON) as `{ latest, ids }`, else an error saying what is wrong with it: it comes from a job
 *  that ran code nobody reviewed, so nothing but a version and lists of ids is taken from it. */
export function readCatalog(data) {
  const { latest, ids } = data ?? {};
  if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(latest)) throw new Error('the latest catalog names no version');
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) throw new Error('the latest catalog lists no ids');
  const out = {};
  for (const [provider, list] of Object.entries(ids)) {
    if (!Array.isArray(list) || !list.every(id => typeof id === 'string')) throw new Error(`the latest catalog's ${provider} ids are not a list of ids`);
    out[provider] = [...list].sort();
  }
  return { latest, ids: out };
}

/** Per provider, the ids `later` lists and `pinned` does not (`added`) and the other way (`removed`): only providers with either. */
export function diffCatalogs(pinned, later) {
  const out = {};
  for (const provider of [...new Set([...Object.keys(pinned), ...Object.keys(later)])].sort()) {
    const was = new Set(pinned[provider] ?? []), now = new Set(later[provider] ?? []);
    const added = [...now].filter(id => !was.has(id)).sort(), removed = [...was].filter(id => !now.has(id)).sort();
    if (added.length || removed.length) out[provider] = { added, removed };
  }
  return out;
}

/** A vendor's models that are not chat models (an embedding, speech, transcription, image, video or moderation model):
 *  a vendor's own list names them beside its chat models (OpenAI's /v1/models has no field that says which is which), and
 *  so does a gateway's /v1/models, each id after its provider's prefix (`openai/whisper-1`). */
const NOT_CHAT = /(?:^|[-_./])(?:embed|embedding|tts|whisper|transcribe|dall-e|image|imagen|veo|sora|moderation|realtime|audio|search|davinci|babbage|aqa|flux|rerank|voice|guard)(?:[-_.]|$)/;
/** A dated snapshot (`-20251001`, `-2024-08-06`, `-0731`), as the picker reads it: an alias's pin, which the picker never offers. */
const DATED = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{4})$/;

/** A vendor's own list against the catalog's ids for it (or the gateway's routes to it): the current chat models the
 *  vendor serves that those lack (`unlisted`; none dated or NOT_CHAT), and what those list that the vendor no longer
 *  serves (`gone`). */
export function diffVendor(catalog, served) {
  const listed = new Set(catalog), serving = new Set(served);
  return {
    unlisted: [...serving].filter(id => !listed.has(id) && !NOT_CHAT.test(id) && !DATED.test(id)).sort(),
    gone: [...listed].filter(id => !serving.has(id)).sort(),
  };
}

/** The gateway's chat models that `priceOf` (serve's catalogPrice over its catalog, as the gateway's own models are
 *  priced) finds no price for. */
export function unpricedOnGateway(gateway, priceOf) {
  return [...new Set(gateway)].filter(id => !priceOf(id)).sort();
}

/** How recently OpenRouter listed a model for it to count as new: a week and a day, so a daily run that fails a day or
 *  two still sees it. */
export const NEW_DAYS = 8;
/** OpenRouter's vendor prefix for each vendor serve's catalog covers, with the catalog's providers that list that
 *  vendor's own ids. A model is in the catalog when its OpenRouter id is (the catalog's `openrouter` provider, which
 *  the picker offers on an OpenRouter key) or its id matches one of these providers' (modelKey). */
export const OPENROUTER_VENDORS = Object.freeze({
  anthropic: ['anthropic'], openai: ['openai'], google: ['google'], 'x-ai': ['xai'], deepseek: ['deepseek'], meta: ['meta'],
  mistralai: ['mistral'], moonshotai: ['moonshotai'], 'z-ai': ['zai'], minimax: ['minimax'], qwen: ['qwen-token-plan'],
  'particle-ai': [],
});
/** At most this many models, and bytes, are read from OpenRouter (it lists some 500 models in about 1 MB). */
const OPENROUTER_MAX_MODELS = 5000;
const OPENROUTER_MAX_BYTES = 16 * 1024 * 1024;
/** An OpenRouter id: `vendor/model`, an alias's `~`, a variant's `:free`. Nothing else is ever put in the issue. */
const OPENROUTER_ID = /^~?[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,127}(?::[a-z0-9-]{1,32})?$/;
/** The latest `created` (Unix seconds) read as a date: the year 2286. A larger one (milliseconds, say) is refused. */
const MAX_CREATED = 1e10;
/** A per-token USD price as OpenRouter writes it; `-1` is a router's, which has no fixed price. */
const PRICE = /^(?:-1|\d{1,6}(?:\.\d{1,20})?(?:e-?\d{1,2})?)$/;

/** OpenRouter's /api/v1/models answer as `[{ id, created, chat, openWeight, input, output }]` (input and output in USD per
 *  1M tokens, null for a router's), else an error that says what is wrong without repeating it. Its whole answer is
 *  refused for one bad model: a list read in part could say a model is new that is not. */
export function readOpenRouter(body) {
  const data = body?.data;
  if (!Array.isArray(data) || !data.length) throw new Error('OpenRouter\'s answer lists no models');
  if (data.length > OPENROUTER_MAX_MODELS) throw new Error(`OpenRouter's answer lists more than ${OPENROUTER_MAX_MODELS} models`);
  return data.map((model, i) => {
    const id = model?.id;
    if (typeof id !== 'string' || !OPENROUTER_ID.test(id)) throw new Error(`OpenRouter's model ${i + 1} has no valid id`);
    if (!Number.isSafeInteger(model.created) || model.created <= 0 || model.created > MAX_CREATED) throw new Error(`OpenRouter's ${id} has no valid date`);
    const out = model.architecture?.output_modalities;
    if (!Array.isArray(out) || out.length > 8 || !out.every(kind => typeof kind === 'string' && /^[a-z_]{1,24}$/.test(kind))) throw new Error(`OpenRouter's ${id} has no valid output`);
    if (model.is_open_weight != null && typeof model.is_open_weight !== 'boolean') throw new Error(`OpenRouter's ${id} has no valid open-weight flag`);
    const [input, output] = [model.pricing?.prompt, model.pricing?.completion].map(price => {
      const n = typeof price === 'string' && PRICE.test(price) ? Number(price) : NaN;
      if (!Number.isFinite(n) || (n < 0 && n !== -1)) throw new Error(`OpenRouter's ${id} has no valid price`);
      return n === -1 ? null : Number((n * 1e6).toPrecision(12));
    });
    return { id, created: model.created, chat: out.length === 1 && out[0] === 'text', openWeight: model.is_open_weight === true, input, output };
  });
}

/** OpenRouter's answer trimmed to what readOpenRouter reads, for the report's job to check again. */
const trimOpenRouter = body => ({ data: body.data.map(model => ({ id: model.id, created: model.created, is_open_weight: model.is_open_weight, pricing: { prompt: model.pricing.prompt, completion: model.pricing.completion }, architecture: { output_modalities: model.architecture.output_modalities } })) });

/** OpenRouter's public model list, read with no credential, within a deadline and a size: its answer, checked
 *  (readOpenRouter), and the trimmed JSON (`raw`) that `--openrouter-out` writes. */
export async function fetchOpenRouter({ timeoutMs = 30_000, maxBytes = OPENROUTER_MAX_BYTES, raw = false } = {}) {
  const response = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`openrouter.ai answered ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`openrouter.ai answered more than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('openrouter.ai answered what is not JSON'); }
  const models = readOpenRouter(body);
  return raw ? trimOpenRouter(body) : models;
}

/** `id` as the catalog and OpenRouter both spell it: no vendor prefix, alias mark or variant (`:free`), no preview or
 *  dated suffix (DATED), lower case, dashes for dots. */
export function modelKey(id) {
  let key = id.toLowerCase().replace(/^~/, '').replace(/:[a-z0-9-]+$/, '').replace(/^[^/]+\//, '');
  for (let was; was !== key;) { was = key; key = key.replace(/-preview$/, '').replace(DATED, ''); }
  return key.replace(/\./g, '-');
}

/** Same within a cent in a dollar (and a twentieth of a cent per 1M tokens): OpenRouter's prices are per token, so a
 *  catalog's $0.051 reads back as 0.050999…. */
const samePrice = (a, b) => Math.abs(a - b) <= Math.max(0.0005, 0.01 * Math.max(a, b));

/** OpenRouter's models (readOpenRouter) against the pinned catalog (`ids` per provider, `costs` its `openrouter` models'
 *  per-1M prices): `added`, the chat models from a vendor it covers listed in the last NEW_DAYS days that it lacks under
 *  any spelling (one per model, not one per variant); `repriced`, each of the catalog's OpenRouter models, from any
 *  vendor, whose list price OpenRouter gives otherwise. An open-weight model is not compared: OpenRouter prices it by
 *  whichever host serves it. */
export function diffOpenRouter(models, ids, costs, now = Date.now()) {
  const listed = new Set(ids.openrouter ?? []);
  const known = {};
  for (const [prefix, providers] of Object.entries(OPENROUTER_VENDORS)) {
    known[prefix] = new Set([...providers.flatMap(provider => ids[provider] ?? []), ...[...listed].filter(id => id.replace(/^~/, '').startsWith(`${prefix}/`))].map(modelKey));
  }
  const since = now / 1000 - NEW_DAYS * 86_400;
  const added = new Map(), repriced = [];
  for (const model of [...models].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!model.chat) continue;
    const prefix = model.id.replace(/^~/, '').split('/')[0];
    const key = `${prefix}/${modelKey(model.id)}`;
    if (known[prefix] && model.created >= since && !listed.has(model.id) && !known[prefix].has(modelKey(model.id)) && !added.has(key)) {
      added.set(key, { id: model.id, created: model.created, input: model.input, output: model.output });
    }
    const cost = costs[model.id];
    if (cost && !model.openWeight && model.input !== null && model.output !== null && !(samePrice(model.input, cost.input) && samePrice(model.output, cost.output))) {
      repriced.push({ id: model.id, listed: { input: model.input, output: model.output }, catalog: { input: cost.input, output: cost.output } });
    }
  }
  return { added: [...added.values()], repriced };
}

/** USD per 1M tokens as the report writes it. */
const usd = n => (n === null ? 'no fixed price' : `$${Number(n.toPrecision(6))}`);
const day = seconds => new Date(seconds * 1000).toISOString().slice(0, 10);

/** `ids` as one line of code spans, cut at SHOWN. */
const listed = ids => `${ids.slice(0, SHOWN).map(id => `\`${id}\``).join(', ')}${ids.length > SHOWN ? `, and ${ids.length - SHOWN} more` : ''}`;

/** The report: `{ behind, failed, text }`. `behind`: a source says the list is behind. `failed`: a source that is
 *  configured could not be checked, so whether it is behind is not known. A source that is not configured is neither. */
export function report({ pinned, latest, release = {}, catalogFailed, vendors = {}, gateway, openrouter }) {
  const lines = [];
  let behind = false, failed = false;
  lines.push('## OpenRouter');
  if (!openrouter) lines.push('Not checked.');
  else if (openrouter.failed) { failed = true; lines.push(`The check failed (${openrouter.failed}).`); }
  else if (!openrouter.added.length && !openrouter.repriced.length) lines.push(`No new model in the last ${NEW_DAYS} days that serve's catalog lacks, and every catalog model it prices is at the catalog's price.`);
  else {
    behind = true;
    if (openrouter.added.length) {
      lines.push(`New in the last ${NEW_DAYS} days, and not in serve's catalog:`);
      for (const m of openrouter.added.slice(0, SHOWN)) lines.push(`- \`${m.id}\`: ${usd(m.input)} in, ${usd(m.output)} out per 1M tokens, listed ${day(m.created)}. https://openrouter.ai/${m.id}`);
      if (openrouter.added.length > SHOWN) lines.push(`- and ${openrouter.added.length - SHOWN} more.`);
    }
    if (openrouter.repriced.length) {
      lines.push('Priced otherwise than serve\'s catalog says (open-weight models, priced by their host, are not compared):');
      for (const m of openrouter.repriced.slice(0, SHOWN)) lines.push(`- \`${m.id}\`: OpenRouter ${usd(m.listed.input)} in, ${usd(m.listed.output)} out per 1M tokens; the catalog ${usd(m.catalog.input)} in, ${usd(m.catalog.output)} out. https://openrouter.ai/${m.id}`);
      if (openrouter.repriced.length > SHOWN) lines.push(`- and ${openrouter.repriced.length - SHOWN} more.`);
    }
  }
  lines.push('', '## pi-ai');
  if (catalogFailed) { failed = true; lines.push(`serve pins ${PI_AI} ${pinned}. npm's latest could not be read: ${catalogFailed}.`); }
  else if (!latest || latest === pinned) lines.push(`serve pins ${PI_AI} ${pinned}, npm's latest.`);
  else {
    behind = true;
    lines.push(`serve pins ${PI_AI} ${pinned}; npm's latest is ${latest}. Its catalog, per provider:`);
    for (const [provider, { added, removed }] of Object.entries(release)) {
      lines.push(`- **${provider}**: ${[added.length ? `adds ${listed(added)}` : '', removed.length ? `drops ${listed(removed)}` : ''].filter(Boolean).join('; ')}`);
    }
  }
  lines.push('', '## Vendors');
  for (const [vendor, result] of Object.entries(vendors)) {
    if (result.skipped) { lines.push(`- **${vendor}**: not checked (${result.skipped}).`); continue; }
    if (result.failed) { failed = true; lines.push(`- **${vendor}**: the check failed (${result.failed}).`); continue; }
    if (result.listed !== undefined) { lines.push(`- **${vendor}**: lists ${result.listed} models; nothing to compare (pi-ai has no provider for it, and ${result.routesUnknown ? "the gateway's /model/info, which names its routes, could not be read" : 'no gateway is configured'}).`); continue; }
    const [other, has, lacks] = result.against === 'gateway' ? ['the gateway', 'routes', "doesn't route"] : ['the catalog', 'lists', "doesn't list"];
    if (!result.unlisted.length && !result.gone.length) { lines.push(`- **${vendor}**: ${other} matches its list.`); continue; }
    behind = true;
    lines.push(`- **${vendor}**:${result.unlisted.length ? ` serves ${listed(result.unlisted)}, which ${other} ${lacks}.` : ''}${result.gone.length ? ` No longer serves ${listed(result.gone)}, which ${other} ${has}.` : ''}`);
  }
  lines.push('', '## Model gateway');
  if (!gateway) lines.push('Not checked (no MODEL_GATEWAY_URL).');
  else if (gateway.failed) { failed = true; lines.push(`The check failed (${gateway.failed}).`); }
  else if (!gateway.unpriced.length) lines.push(`serve's catalog prices each of its ${gateway.count} chat models.`);
  else { behind = true; lines.push(`Of its ${gateway.count} chat models, serve's catalog has no metered price for ${gateway.unpriced.length}, so a run on one is unpriced unless the server sets one (AGENT_MODEL_PRICE): ${listed(gateway.unpriced)}.`); }
  return { behind, failed, text: lines.join('\n') };
}

/** What to do with the issue: `{ action: 'open' | 'update' | 'close' | 'none', number?, body? }`. Closed only when every
 *  configured check succeeded and none is behind; a failed check keeps it open, or opens it, with the failure in it. */
export function issuePlan({ behind, failed = false, text, open, runUrl = '' }) {
  const head = `The daily model freshness check ([run](${runUrl}))`;
  if (!behind && !failed) return open === undefined ? { action: 'none' } : { action: 'close', number: open, body: `${head} finds serve's model list current.` };
  const failure = 'Some of its configured checks failed; each failure is below.';
  const says = behind
    ? `finds serve's model list behind. Bump pi-ai with the whole pi family (scripts/pi-ranges.test.mjs), regenerate retired prices (scripts/retired-prices.mjs --from <pinned>), and check the picker's FEATURED order (packages/serve/src/model-form.ts).${failed ? ` ${failure} More may be behind.` : ''}`
    : `could not finish, so whether serve's model list is current is not known. ${failure}`;
  const body = `${head} ${says}\n\n${text}`;
  return open === undefined ? { action: 'open', body } : { action: 'update', number: open, body };
}

/** An OpenAI-shaped list's ids (`{ data: [{ id }] }`), read with `key` as a Bearer token. */
const openAiList = url => key => fetchIds(url, { authorization: `Bearer ${key}` }, body => body.data.map(m => m.id));

/** The vendors checked against their own lists: serve's key vendors (MODEL_KEYS) and the hosts a gateway routes to. Each
 *  has the environment variable its key is in (the workflow's MODEL_FRESHNESS_<that name> secret), the catalog provider
 *  its ids are compared with (`catalog`), how a gateway route reaches it (its API's `host`, or LiteLLM's provider prefix
 *  `litellm` with no API base), and how to list its models (ids, as its API names them). */
export const VENDORS = {
  anthropic: { key: 'ANTHROPIC_API_KEY', catalog: 'anthropic', host: 'api.anthropic.com', litellm: 'anthropic', list: key => fetchIds('https://api.anthropic.com/v1/models?limit=1000', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body => body.data.map(m => m.id)) },
  openai: { key: 'OPENAI_API_KEY', catalog: 'openai', host: 'api.openai.com', litellm: 'openai', list: openAiList('https://api.openai.com/v1/models') },
  google: { key: 'GEMINI_API_KEY', catalog: 'google', host: 'generativelanguage.googleapis.com', litellm: 'gemini', list: key => fetchIds('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { 'x-goog-api-key': key }, body => body.models.filter(m => (m.supportedGenerationMethods ?? []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''))) },
  xai: { key: 'XAI_API_KEY', catalog: 'xai', host: 'api.x.ai', litellm: 'xai', list: openAiList('https://api.x.ai/v1/models') },
  deepseek: { key: 'DEEPSEEK_API_KEY', catalog: 'deepseek', host: 'api.deepseek.com', litellm: 'deepseek', list: openAiList('https://api.deepseek.com/models') },
  meta: { key: 'META_API_KEY', catalog: 'meta', host: 'api.meta.ai', litellm: 'meta', list: openAiList('https://api.meta.ai/v1/models') },
  groq: { key: 'GROQ_API_KEY', catalog: 'groq', host: 'api.groq.com', litellm: 'groq', list: openAiList('https://api.groq.com/openai/v1/models') },
  cerebras: { key: 'CEREBRAS_API_KEY', catalog: 'cerebras', host: 'api.cerebras.ai', litellm: 'cerebras', list: openAiList('https://api.cerebras.ai/v1/models') },
  fireworks: { key: 'FIREWORKS_API_KEY', catalog: 'fireworks', host: 'api.fireworks.ai', litellm: 'fireworks_ai', list: openAiList('https://api.fireworks.ai/inference/v1/models') },
  baseten: { key: 'BASETEN_API_KEY', catalog: 'baseten', host: 'inference.baseten.co', litellm: 'baseten', list: openAiList('https://inference.baseten.co/v1/models') },
};

/** A model id as a vendor or gateway may name one; any other is refused, never put in the issue. */
const SAFE_ID = /^[\w.:/@+-]{1,200}$/;

async function fetchIds(url, headers, pick) {
  const host = new URL(url).host;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${host} answered ${response.status}`);
  let ids;
  try { ids = pick(await response.json()); } catch { throw new Error(`${host} answered no list of models`); }
  if (!Array.isArray(ids) || ids.length > 20_000) throw new Error(`${host} answered no list of models`);
  if (!ids.every(id => typeof id === 'string' && SAFE_ID.test(id))) throw new Error(`${host} answered an id that is not a model id`);
  return ids;
}

/** Each vendor's check (`env` holding its key): against the catalog's provider for it, else the gateway's `routes` to it
 *  (when a gateway is configured and its /model/info names them), else only how many models it lists. A gateway that
 *  is configured but could not be read (`gatewayFailed`) fails the check of a vendor that would be compared with it. */
export async function checkVendors({ env, catalog, routes, gatewayFailed = false, vendors = VENDORS }) {
  const out = {};
  for (const [vendor, { key, list, ...where }] of Object.entries(vendors)) {
    if (!env[key]) { out[vendor] = { skipped: `no ${key}` }; continue; }
    let served;
    try { served = await list(env[key]); } catch (error) { out[vendor] = { failed: error.message }; continue; }
    if (catalog[where.catalog]) out[vendor] = { against: 'catalog', ...diffVendor(catalog[where.catalog], served) };
    else if (gatewayFailed) out[vendor] = { failed: 'pi-ai has no provider for it, and the gateway it is compared with could not be read' };
    else if (routes === null) out[vendor] = { listed: served.length, routesUnknown: true };
    else if (routes) out[vendor] = { against: 'gateway', ...diffVendor(routedIds(routes, where), served) };
    else out[vendor] = { listed: served.length };
  }
  return out;
}

/** The vendor's ids the gateway routes to: a route to its API's host, or with its LiteLLM prefix and no API base, the
 *  model past that prefix. */
function routedIds(routes, { host, litellm }) {
  const ids = new Set();
  for (const { model, apiBase } of routes) {
    const [prefix, ...rest] = model.split('/');
    let at;
    try { at = apiBase ? new URL(apiBase).host : undefined; } catch { continue; }
    if (rest.length && (at ? at === host : prefix === litellm)) ids.add(rest.join('/'));
  }
  return [...ids].sort();
}

/** The gateway's chat models: `ids`, from LiteLLM's /model/info (mode chat, or none), with each one's `routes` (its
 *  provider-prefixed model and API base); else /v1/models less what is NOT_CHAT, since that list names no mode, and
 *  `routes` null: not known. */
export async function gatewayModels(base, key) {
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, '');
  const headers = { authorization: `Bearer ${key}` };
  let routes;
  try {
    const ids = await fetchIds(`${root}/model/info`, headers, body => {
      const chat = body.data.filter(m => (m.model_info?.mode ?? 'chat') === 'chat');
      routes = chat.filter(m => typeof m.litellm_params?.model === 'string' && SAFE_ID.test(m.litellm_params.model)).map(m => ({ model: m.litellm_params.model, apiBase: typeof m.litellm_params.api_base === 'string' ? m.litellm_params.api_base : undefined }));
      return chat.map(m => m.model_name);
    });
    return { ids, routes };
  } catch {
    return { ids: await fetchIds(`${root}/v1/models`, headers, body => body.data.map(m => m.id).filter(id => !NOT_CHAT.test(id))), routes: null };
  }
}

/** The gateway's chat model ids (gatewayModels). */
export const gatewayIds = async (base, key) => (await gatewayModels(base, key)).ids;

const modelsAt = async dir => (await import(pathToFileURL(join(dir, 'node_modules', PI_AI, 'dist/providers/all.js')).href)).builtinModels().getModels();
const catalogAt = async dir => catalogIds(await modelsAt(dir));
/** The catalog's `openrouter` chat models' list prices, per 1M tokens, by id. */
const openRouterCosts = models => Object.fromEntries(models.filter(m => m.provider === 'openrouter' && (m.type ?? 'chat') === 'chat' && m.cost).map(m => [m.id, { input: m.cost.input, output: m.cost.output }]));

/** npm's latest pi-ai (or `against`): `{ latest, ids }`, its ids read in a directory of its own. */
async function latestCatalog(against) {
  let latest = against;
  if (!latest) {
    const view = npmSpawnSync(['view', PI_AI, 'version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (view.status !== 0) throw new Error(`npm view ${PI_AI} failed (${view.error?.message ?? `status ${view.status}`})`);
    latest = String(view.stdout).trim();
  }
  const dir = mkdtempSync(join(tmpdir(), 'model-freshness-'));
  try {
    const install = npmSpawnSync(['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir, `${PI_AI}@${latest}`], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (install.status !== 0) throw new Error(`npm install of ${PI_AI}@${latest} failed (${install.error?.message ?? `status ${install.status}`})`);
    return { latest, ids: await catalogAt(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const argOf = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const against = argOf(args, '--against');
  const out = argOf(args, '--catalog-out');
  if (out) {
    writeFileSync(out, `${JSON.stringify(await latestCatalog(against))}\n`);
    process.exit(0);
  }
  const orOut = argOf(args, '--openrouter-out');
  if (orOut) {
    writeFileSync(orOut, `${JSON.stringify(await fetchOpenRouter({ raw: true }))}\n`);
    process.exit(0);
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const pinned = JSON.parse(readFileSync(join(root, 'node_modules', PI_AI, 'package.json'), 'utf8')).version;
  const models = await modelsAt(root);
  const current = catalogIds(models);
  /** What `given` holds (else what a child, run with `flag` and `extra` where no key is, writes), checked by `check`. */
  const readUntrusted = (given, flag, check, extra = []) => {
    const scratch = given ? undefined : mkdtempSync(join(tmpdir(), 'model-freshness-read-'));
    try {
      const file = given ?? join(scratch, 'read.json');
      if (scratch) {
        // Read where no key is: a child whose environment is only the PATH and HOME npm needs.
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), flag, file, ...extra], { stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } });
        if (child.status !== 0) throw new Error(`reading it failed (${child.error?.message ?? `status ${child.status}`})`);
      }
      return check(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? 'the job that reads it wrote nothing' : error instanceof SyntaxError ? 'what it wrote is not JSON' : error.message);
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  };
  let openrouter;
  try {
    openrouter = diffOpenRouter(readUntrusted(argOf(args, '--openrouter'), '--openrouter-out', readOpenRouter), current, openRouterCosts(models));
  } catch (error) {
    openrouter = { failed: error.message };
  }
  let latest, release = {}, catalogFailed;
  try {
    const read = readUntrusted(argOf(args, '--catalog'), '--catalog-out', readCatalog, against ? ['--against', against] : []);
    latest = read.latest;
    if (latest !== pinned) release = diffCatalogs(current, read.ids);
  } catch (error) {
    catalogFailed = error.message;
  }
  let gateway, routes;
  if (process.env.MODEL_GATEWAY_URL) {
    try {
      const { catalogPrice, catalogPrices } = await import(pathToFileURL(join(root, 'packages', 'serve', 'dist', 'model.js')).href);
      const prices = await catalogPrices();
      const read = await gatewayModels(process.env.MODEL_GATEWAY_URL, process.env.MODEL_GATEWAY_KEY ?? '');
      routes = read.routes;
      gateway = { count: read.ids.length, unpriced: unpricedOnGateway(read.ids, id => catalogPrice(prices, id, undefined)) };
    } catch (error) { gateway = { failed: error.message }; }
  }
  const vendors = await checkVendors({ env: process.env, catalog: current, routes, gatewayFailed: Boolean(gateway?.failed) });
  const { behind, failed, text } = report({ pinned, latest, release, catalogFailed, vendors, gateway, openrouter });
  console.log(text);
  if (args.includes('--issue')) {
    const runUrl = argOf(args, '--run-url') ?? '';
    const gh = (...rest) => execFileSync('gh', rest, { encoding: 'utf8' });
    const found = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title', '--limit', '20'))
      .filter(issue => issue.title === ISSUE_TITLE).map(issue => issue.number).sort((a, b) => a - b);
    const plan = issuePlan({ behind, failed, text, open: found[0], runUrl });
    if (plan.action === 'open') console.log(gh('issue', 'create', '--title', ISSUE_TITLE, '--body', plan.body).trim());
    if (plan.action === 'update') gh('issue', 'edit', String(plan.number), '--body', plan.body);
    if (plan.action === 'close') gh('issue', 'close', String(plan.number), '--comment', plan.body);
    console.log(`The model freshness issue: ${plan.action}${plan.number ? ` #${plan.number}` : ''}`);
  }
}
