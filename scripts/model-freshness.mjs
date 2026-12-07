// Says when serve's model list falls behind, in one GitHub issue, every week (.github/workflows/model-freshness.yml):
// - pi-ai: the catalog serve pins against npm's latest, per provider, the chat models a newer release adds and drops (the
//   picker reads that catalog, packages/serve/src/model-form.ts, so a release it lacks is models it does not offer);
// - each vendor serve takes a key for (MODEL_KEYS), with that key in the job's environment: the ids its own models list
//   serves that the pinned catalog does not list, and those the catalog lists that the vendor no longer serves;
// - a model gateway (MODEL_GATEWAY_URL and MODEL_GATEWAY_KEY, LiteLLM's /model/info, else /v1/models): its chat models
//   that no provider in the pinned catalog lists, which a run behind it is held and booked unpriced on.
// A source with no key or URL is skipped and the issue says so. With nothing behind, the open issue is closed.
//   node scripts/model-freshness.mjs                  the report, on stdout
//   node scripts/model-freshness.mjs --against 1.5.2  the same, with that release in place of npm's latest
//   GH_TOKEN=... node scripts/model-freshness.mjs --issue --run-url <the run's URL>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

/** A vendor's own list against the catalog's ids for it: what the vendor serves that the catalog lacks (`unlisted`), and
 *  what the catalog lists that the vendor no longer serves (`gone`). */
export function diffVendor(catalog, served) {
  const listed = new Set(catalog), serving = new Set(served);
  return { unlisted: [...serving].filter(id => !listed.has(id)).sort(), gone: [...listed].filter(id => !serving.has(id)).sort() };
}

/** The gateway's chat models that no provider in the catalog lists by the same id (its last segment, `vendor/id` too). */
export function unpricedOnGateway(catalog, gateway) {
  const known = new Set(Object.values(catalog).flatMap(ids => ids.flatMap(id => [id, id.slice(id.lastIndexOf('/') + 1)])));
  return [...new Set(gateway)].filter(id => !known.has(id) && !known.has(id.slice(id.lastIndexOf('/') + 1))).sort();
}

/** `ids` as one line of code spans, cut at SHOWN. */
const listed = ids => `${ids.slice(0, SHOWN).map(id => `\`${id}\``).join(', ')}${ids.length > SHOWN ? `, and ${ids.length - SHOWN} more` : ''}`;

/** The report: `{ behind, text }`. `behind` is whether any source says the list is behind. */
export function report({ pinned, latest, release = {}, vendors = {}, gateway }) {
  const lines = [];
  let behind = false;
  lines.push('## pi-ai');
  if (!latest || latest === pinned) lines.push(`serve pins ${PI_AI} ${pinned}, npm's latest.`);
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
    if (!result.unlisted.length && !result.gone.length) { lines.push(`- **${vendor}**: the catalog matches its list.`); continue; }
    behind = true;
    lines.push(`- **${vendor}**:${result.unlisted.length ? ` serves ${listed(result.unlisted)}, which the catalog doesn't list.` : ''}${result.gone.length ? ` No longer serves ${listed(result.gone)}, which the catalog lists.` : ''}`);
  }
  lines.push('', '## Model gateway');
  if (!gateway) lines.push('Not checked (no MODEL_GATEWAY_URL).');
  else if (gateway.skipped) lines.push(`Not checked (${gateway.skipped}).`);
  else if (!gateway.unpriced.length) lines.push(`Each of its ${gateway.count} chat models is in the catalog.`);
  else { behind = true; lines.push(`Of its ${gateway.count} chat models, ${gateway.unpriced.length} are in no provider's catalog, so a run on one is unpriced: ${listed(gateway.unpriced)}.`); }
  return { behind, text: lines.join('\n') };
}

/** What to do with the issue: `{ action: 'open' | 'update' | 'close' | 'none', number?, body? }`. */
export function issuePlan({ behind, text, open, runUrl = '' }) {
  const head = `The weekly model freshness check ([run](${runUrl}))`;
  if (!behind) return open === undefined ? { action: 'none' } : { action: 'close', number: open, body: `${head} finds serve's model list current.` };
  const body = `${head} finds serve's model list behind. Bump pi-ai with the whole pi family (scripts/pi-ranges.test.mjs), regenerate retired prices (scripts/retired-prices.mjs --from <pinned>), and check the picker's FEATURED order (packages/serve/src/model-form.ts).\n\n${text}`;
  return open === undefined ? { action: 'open', body } : { action: 'update', number: open, body };
}

/** The vendors serve takes a key for, each with its key's name and how to list its models (ids, as its API names them). */
export const VENDORS = {
  anthropic: { key: 'ANTHROPIC_API_KEY', list: key => fetchIds('https://api.anthropic.com/v1/models?limit=1000', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body => body.data.map(m => m.id)) },
  openai: { key: 'OPENAI_API_KEY', list: key => fetchIds('https://api.openai.com/v1/models', { authorization: `Bearer ${key}` }, body => body.data.map(m => m.id)) },
  google: { key: 'GEMINI_API_KEY', list: key => fetchIds('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { 'x-goog-api-key': key }, body => body.models.filter(m => (m.supportedGenerationMethods ?? []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''))) },
  xai: { key: 'XAI_API_KEY', list: key => fetchIds('https://api.x.ai/v1/models', { authorization: `Bearer ${key}` }, body => body.data.map(m => m.id)) },
  deepseek: { key: 'DEEPSEEK_API_KEY', list: key => fetchIds('https://api.deepseek.com/models', { authorization: `Bearer ${key}` }, body => body.data.map(m => m.id)) },
};

async function fetchIds(url, headers, pick) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return pick(await response.json());
}

/** The gateway's chat model ids: LiteLLM's /model/info (mode chat, or none), else /v1/models. */
async function gatewayIds(base, key) {
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, '');
  const headers = { authorization: `Bearer ${key}` };
  try {
    return await fetchIds(`${root}/model/info`, headers, body => body.data.filter(m => (m.model_info?.mode ?? 'chat') === 'chat').map(m => m.model_name));
  } catch {
    return fetchIds(`${root}/v1/models`, headers, body => body.data.map(m => m.id));
  }
}

const catalogAt = async dir => catalogIds((await import(pathToFileURL(join(dir, 'node_modules', PI_AI, 'dist/providers/all.js')).href)).builtinModels().getModels());

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const root = fileURLToPath(new URL('..', import.meta.url));
  const pinned = JSON.parse(readFileSync(join(root, 'node_modules', PI_AI, 'package.json'), 'utf8')).version;
  const current = await catalogAt(root);
  const against = args.includes('--against') ? args[args.indexOf('--against') + 1] : undefined;
  let latest = against;
  if (!latest) {
    const view = npmSpawnSync(['view', PI_AI, 'version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (view.status !== 0) throw new Error(`npm view ${PI_AI} failed (${view.error?.message ?? `status ${view.status}`})`);
    latest = String(view.stdout).trim();
  }
  let release = {};
  if (latest !== pinned) {
    const dir = mkdtempSync(join(tmpdir(), 'model-freshness-'));
    try {
      const install = npmSpawnSync(['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir, `${PI_AI}@${latest}`], { stdio: ['ignore', 'ignore', 'inherit'] });
      if (install.status !== 0) throw new Error(`npm install of ${PI_AI}@${latest} failed (${install.error?.message ?? `status ${install.status}`})`);
      release = diffCatalogs(current, await catalogAt(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const vendors = {};
  for (const [vendor, { key, list }] of Object.entries(VENDORS)) {
    if (!process.env[key]) { vendors[vendor] = { skipped: `no ${key}` }; continue; }
    try { vendors[vendor] = diffVendor(current[vendor] ?? [], await list(process.env[key])); } catch (error) { vendors[vendor] = { skipped: error.message }; }
  }
  let gateway;
  if (process.env.MODEL_GATEWAY_URL) {
    try {
      const ids = await gatewayIds(process.env.MODEL_GATEWAY_URL, process.env.MODEL_GATEWAY_KEY ?? '');
      gateway = { count: ids.length, unpriced: unpricedOnGateway(current, ids) };
    } catch (error) { gateway = { skipped: error.message }; }
  }
  const { behind, text } = report({ pinned, latest, release, vendors, gateway });
  console.log(text);
  if (args.includes('--issue')) {
    const runUrl = args[args.indexOf('--run-url') + 1] ?? '';
    const gh = (...rest) => execFileSync('gh', rest, { encoding: 'utf8' });
    const found = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title', '--limit', '20'))
      .filter(issue => issue.title === ISSUE_TITLE).map(issue => issue.number).sort((a, b) => a - b);
    const plan = issuePlan({ behind, text, open: found[0], runUrl });
    if (plan.action === 'open') console.log(gh('issue', 'create', '--title', ISSUE_TITLE, '--body', plan.body).trim());
    if (plan.action === 'update') gh('issue', 'edit', String(plan.number), '--body', plan.body);
    if (plan.action === 'close') gh('issue', 'close', String(plan.number), '--comment', plan.body);
    console.log(`The model freshness issue: ${plan.action}${plan.number ? ` #${plan.number}` : ''}`);
  }
}
