#!/usr/bin/env node
// Writes src/trustedrouter-models.ts: TrustedRouter's limits and prices for each chat model serve lists on OpenRouter
// (pi-ai's OpenRouter catalog with serve's ADDED_MODELS, local-models.ts) that TrustedRouter also serves, read from
// TrustedRouter's public model list (GET https://api.trustedrouter.com/v1/models, no key). TrustedRouter takes
// OpenRouter's model ids and request shapes, so serve's trustedrouter provider (src/trustedrouter-provider.ts) lists those
// entries on TrustedRouter's API at these prices. Run it from packages/serve, after a build, when pi-ai moves or to pick
// up TrustedRouter's price changes (a price raised since the last run is held at the old one until then):
//   pnpm run build && node scripts/trustedrouter-models.mjs
// A model priced in a way a token price cannot hold (a per-request fee, a minimum charge, a price that can rise past the
// listed one, a prompt tier with no bound) is left out, so no run on it is held below its bill: it is not served here.
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const LIST = "https://api.trustedrouter.com/v1/models";
const OUT = fileURLToPath(new URL("../src/trustedrouter-models.ts", import.meta.url));

/** One $/token price as USD per million tokens, or undefined where it is missing or not a price. */
export const perMillion = (value) => {
  const perToken = Number.parseFloat(value ?? "");
  return Number.isFinite(perToken) && perToken >= 0 ? Number((perToken * 1_000_000).toFixed(6)) : undefined;
};

/** A cache write TrustedRouter's list does not price, at pi-ai's OpenRouter price for it scaled by TrustedRouter's input
 *  price over OpenRouter's (each listed model's fee is on its input as on its output), else at TrustedRouter's input price:
 *  never a write booked at $0 that a provider bills. */
export const cacheWriteOf = (listed, input, catalog) => {
  if (listed !== undefined) return listed;
  if (catalog.cost.input > 0 && catalog.cost.cacheWrite > 0) return Number(((catalog.cost.cacheWrite * input) / catalog.cost.input).toFixed(6));
  return input;
};

const charged = (value) => value !== undefined && value !== null && value !== "" && Number.parseFloat(value) !== 0;
const above = (max, price) => max !== undefined && max !== null && (perMillion(max) ?? Infinity) > (perMillion(price) ?? 0);

/** Why `entry` (one model of TrustedRouter's list) cannot be held at a token price, or undefined where it can. */
export function unpriceable(entry) {
  const pricing = entry.pricing ?? {}, own = entry.trustedrouter ?? {};
  if (charged(pricing.request) || charged(own.request_price_microdollars)) return "a per-request fee";
  if (charged(pricing.minimum) || charged(own.minimum_charge_microdollars)) return "a minimum charge";
  if (above(pricing.prompt_max, pricing.prompt) || above(pricing.completion_max, pricing.completion)) return "a price that can rise past the listed one";
  const bands = Array.isArray(pricing.tiers) ? pricing.tiers : [];
  if (bands.slice(0, -1).some((band) => !Number.isSafeInteger(band?.max_prompt_tokens))) return "a prompt tier with no bound";
  return undefined;
}

/** `entry`'s row: its limits (else `catalog`'s, pi-ai's OpenRouter entry) and its price, USD per million tokens, with
 *  each prompt tier past the first; undefined where it lists no token price (a router that picks a model per request). */
export function rowOf(entry, catalog) {
  const pricing = entry.pricing ?? {};
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  if (input === undefined || output === undefined) return undefined;
  const cost = { input, output, cacheRead: perMillion(pricing.input_cache_read) ?? input, cacheWrite: cacheWriteOf(perMillion(pricing.input_cache_write), input, catalog) };
  // TrustedRouter's prompt-length tiers: each tier past the first prices a request whose input passes the tier before.
  const tiers = [];
  const bands = Array.isArray(pricing.tiers) ? pricing.tiers : [];
  for (let i = 1; i < bands.length; i++) {
    const tierInput = perMillion(bands[i].prompt) ?? input;
    // A cache price the tier doesn't list moves with the tier's input price, as TrustedRouter's listed ones do.
    const scaled = (base) => (input > 0 ? Number(((base * tierInput) / input).toFixed(6)) : base);
    tiers.push({
      inputTokensAbove: bands[i - 1].max_prompt_tokens,
      input: tierInput,
      output: perMillion(bands[i].completion) ?? output,
      cacheRead: perMillion(bands[i].input_cache_read) ?? scaled(cost.cacheRead),
      cacheWrite: perMillion(bands[i].input_cache_write) ?? scaled(cost.cacheWrite),
    });
  }
  const contextWindow = entry.top_provider?.context_length || entry.context_length || catalog.contextWindow;
  const maxTokens = entry.top_provider?.max_completion_tokens || catalog.maxTokens;
  return { contextWindow, maxTokens, cost: tiers.length ? { ...cost, tiers } : cost };
}

async function main() {
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const { withLocalModels } = await import("../dist/local-models.js");
  const response = await fetch(LIST, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${LIST} answered ${response.status}`);
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error(`${LIST} answered no data list`);
  const served = new Map(data.filter((entry) => typeof entry?.id === "string").map((entry) => [entry.id, entry]));
  const rows = [];
  const listed = withLocalModels(builtinModels()).getProvider("openrouter").getModels().filter((model) => model.api === "openai-completions" || model.api === "anthropic-messages");
  for (const catalog of [...listed].sort((a, b) => a.id.localeCompare(b.id))) {
    const entry = served.get(catalog.id);
    if (!entry?.pricing) continue;
    const why = unpriceable(entry);
    if (why) {
      console.warn(`${catalog.id} left out: TrustedRouter prices it with ${why}`);
      continue;
    }
    const row = rowOf(entry, catalog);
    if (row) rows.push([catalog.id, row]);
  }
  const read = new Date().toISOString().slice(0, 10);
  const lines = rows.map(([id, row]) => `  ${JSON.stringify(id)}: ${JSON.stringify(row)},`);
  writeFileSync(OUT, `// Generated by scripts/trustedrouter-models.mjs from ${LIST} (read ${read}). Do not edit by hand: run the script.
// TrustedRouter's context window, output ceiling and price, USD per million tokens, for each chat model serve lists on
// OpenRouter that TrustedRouter serves under the same id (trustedrouter-provider.ts).
import type { ModelCost } from "@earendil-works/pi-ai";

export const TRUSTEDROUTER_MODELS_READ = "${read}";

export const TRUSTEDROUTER_MODELS: Readonly<Record<string, { readonly contextWindow: number; readonly maxTokens: number; readonly cost: ModelCost }>> = {
${lines.join("\n")}
};
`);
  console.log(`${rows.length} models written to ${OUT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
