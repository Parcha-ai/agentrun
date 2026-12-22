// The prices a host gives the models on its model gateway (AGENT_MODEL_PRICES): one JSON object, the gateway's model id
// to that model's price in USD per million tokens. A host that serves many models says each model's price here, once,
// and a new model on its gateway needs no change to AgentRun. A leaf module (a type import alone): the server, the runner's
// check and the run's own process all read the map through it, and nothing else reads the variable.
//
//   {"claude-sonnet-5-6": {"input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5,
//                          "tiers": [{"inputTokensAbove": 272000, "input": 4, "output": 15, "cacheRead": 0.2, "cacheWrite": 5}]},
//    "fireworks/qwen4-max": {"input": 1.2, "output": 6}}
//
// `tiers` is the model catalog's own (ModelCost): a request whose input passes `inputTokensAbove` is priced at that tier
// whole. A cache price left out is the input price (`cacheRead` and `cacheWrite`), in the base price and in each tier, so a forgotten field
// never bills cached input at $0; an explicit 0 stays 0. (AGENT_MODEL_PRICE's own rule is cacheRead 0.)
//
// A map that does not read is an issue, in words, never "no prices": the server's start refuses it, the runner's check
// says it, and a run on the gateway fails with it. The words never quote the map's text (a JSON parser's own message
// does), only a model's id and the field that is wrong.
import { createHash } from "node:crypto";
import type { ModelCost } from "@earendil-works/pi-ai";

/** The variable that holds the map. Not a run-facing name (runner-check.ts): a server says that it holds a map and a
 *  fingerprint of it (priceMapNote), never the name, so a runner of an older release, which refuses to start when it lacks
 *  a name its server lists, starts either way. */
export const MODEL_PRICES_ENV = "AGENT_MODEL_PRICES";

/** The gateway's route prefix on a model id (model.ts MODEL_PROVIDER): AgentRun's, never part of the gateway's id. */
const ROUTE_PREFIX = "agent-model/";
/** The most models a map lists, the most tiers a model lists, the longest id and the highest price (USD per million tokens)
 *  read: a figure past it is a unit slip, not a price. */
const MAX_MODELS = 2_000;
const MAX_TIERS = 8;
const MAX_ID_CHARS = 200;
const MAX_USD = 100_000;

export type PriceMap = ReadonlyMap<string, ModelCost>;
/** What AGENT_MODEL_PRICES holds: the prices, or in words why it is not read. Undefined where it is unset or blank. */
export type HostPrices = { readonly prices: PriceMap } | { readonly issue: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const SHOWN = (id: string): string => JSON.stringify(id.length > 60 ? `${id.slice(0, 60)}...` : id);

/** One rate (USD per million tokens) of `at`: a number from 0 to MAX_USD, or `fallback` where `value` is left out. */
function rate(value: unknown, at: string, fallback: number | undefined): number | string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_USD) return `${at} is a number of USD per million tokens, from 0 to ${MAX_USD}`;
  return value;
}

/** `value` as the price of the model `id`, or why it is not one. */
function costOf(id: string, value: unknown): ModelCost | string {
  const at = `${MODEL_PRICES_ENV} model ${SHOWN(id)}`;
  if (!isObject(value)) return `${at}: its price is an object, such as {"input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5}`;
  const known = new Set(["input", "output", "cacheRead", "cacheWrite", "tiers"]);
  const stray = Object.keys(value).find((key) => !known.has(key));
  if (stray !== undefined) return `${at}: ${SHOWN(stray)} is not a price field (input, output, cacheRead, cacheWrite, tiers)`;
  const input = rate(value.input, `${at}: input`, undefined);
  const output = rate(value.output, `${at}: output`, undefined);
  if (typeof input === "string") return input;
  if (typeof output === "string") return output;
  const cacheRead = rate(value.cacheRead, `${at}: cacheRead`, input);
  const cacheWrite = rate(value.cacheWrite, `${at}: cacheWrite`, input);
  if (typeof cacheRead === "string") return cacheRead;
  if (typeof cacheWrite === "string") return cacheWrite;
  if (value.tiers === undefined) return { input, output, cacheRead, cacheWrite };
  if (!Array.isArray(value.tiers) || value.tiers.length > MAX_TIERS) return `${at}: tiers is a list of at most ${MAX_TIERS} long-prompt prices`;
  const tiers: NonNullable<ModelCost["tiers"]> = [];
  for (const tier of value.tiers as unknown[]) {
    const where = `${at}: a tier`;
    if (!isObject(tier)) return `${where} is an object, such as {"inputTokensAbove": 272000, "input": 4, "output": 15}`;
    const odd = Object.keys(tier).find((key) => !["inputTokensAbove", "input", "output", "cacheRead", "cacheWrite"].includes(key));
    if (odd !== undefined) return `${where} has ${SHOWN(odd)}, which is not a tier field (inputTokensAbove, input, output, cacheRead, cacheWrite)`;
    const above = tier.inputTokensAbove;
    if (typeof above !== "number" || !Number.isSafeInteger(above) || above <= 0) return `${where}: inputTokensAbove is a whole number of input tokens above 0`;
    if (tiers.some((one) => one.inputTokensAbove === above)) return `${where}: inputTokensAbove ${above} is listed twice`;
    const tierInput = rate(tier.input, `${where}: input`, undefined);
    const tierOutput = rate(tier.output, `${where}: output`, undefined);
    if (typeof tierInput === "string") return tierInput;
    if (typeof tierOutput === "string") return tierOutput;
    const tierRead = rate(tier.cacheRead, `${where}: cacheRead`, tierInput);
    const tierWrite = rate(tier.cacheWrite, `${where}: cacheWrite`, tierInput);
    if (typeof tierRead === "string") return tierRead;
    if (typeof tierWrite === "string") return tierWrite;
    tiers.push({ inputTokensAbove: above, input: tierInput, output: tierOutput, cacheRead: tierRead, cacheWrite: tierWrite });
  }
  return { input, output, cacheRead, cacheWrite, ...(tiers.length ? { tiers } : {}) };
}

/** The host's price map as `env` holds it (MODEL_PRICES_ENV): undefined where it is unset or blank; `{ issue }` where it
 *  is set and does not read (not JSON, not an object of id to price, an id the gateway cannot be sent, a price that is not
 *  a number of USD); else the prices by id, each a ModelCost the catalog's own entries are. */
export function hostModelPrices(env: NodeJS.ProcessEnv): HostPrices | undefined {
  const raw = env[MODEL_PRICES_ENV]?.trim();
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { issue: `${MODEL_PRICES_ENV} is not JSON: it is an object of the gateway's model id to its price, such as {"claude-sonnet-5-6": {"input": 2, "output": 10}}` };
  }
  if (!isObject(value)) return { issue: `${MODEL_PRICES_ENV} is an object of the gateway's model id to its price, such as {"claude-sonnet-5-6": {"input": 2, "output": 10}}` };
  const entries = Object.entries(value);
  if (entries.length > MAX_MODELS) return { issue: `${MODEL_PRICES_ENV} lists at most ${MAX_MODELS} models` };
  const prices = new Map<string, ModelCost>();
  for (const [id, price] of entries) {
    if (!id || id !== id.trim() || id.length > MAX_ID_CHARS || /[\s\u0000-\u001f]/.test(id)) return { issue: `${MODEL_PRICES_ENV} names a model id ${SHOWN(id)} that is empty, has a space, or is over ${MAX_ID_CHARS} characters: it is the id the gateway serves` };
    if (id.startsWith(ROUTE_PREFIX)) return { issue: `${MODEL_PRICES_ENV} names ${SHOWN(id)}: ${ROUTE_PREFIX} is AgentRun's route prefix, never part of the gateway's id, so a price under it would never apply; name the id the gateway serves` };
    const cost = costOf(id, price);
    if (typeof cost === "string") return { issue: cost };
    prices.set(id, cost);
  }
  return { prices };
}

/** `id`'s price in the host's map, by the id as a run carries it and no other: the id whole, with AgentRun's route prefix
 *  (`agent-model/`) off it; and, where a ref named its provider (`named`) and the gateway took the id bare, that provider's
 *  and the id (`fireworks/qwen4-max`, as the revision wrote it). Never a looser match: not another id, not the id's last
 *  segment, not its version written the other way, so one model's price is never another's. */
export function hostPriceOf(prices: PriceMap, id: string, named?: string): ModelCost | undefined {
  const own = id.startsWith(ROUTE_PREFIX) ? id.slice(ROUTE_PREFIX.length) : id;
  const found = prices.get(own);
  if (found) return found;
  if (named !== undefined && named !== "agent-model" && named.length > 0 && !own.includes("/")) return prices.get(`${named}/${own}`);
  return undefined;
}

/** The price map as `env` holds it, or undefined where none is set; throws, with the issue, where one is set and does not
 *  read: a run on the gateway fails loudly, never as one with no price. */
export function hostPricesOrThrow(env: NodeJS.ProcessEnv): PriceMap | undefined {
  const held = hostModelPrices(env);
  if (held === undefined) return undefined;
  if ("issue" in held) throw new Error(held.issue);
  return held.prices;
}

/** A fingerprint of the prices a map holds, however its text was spaced or ordered: 12 hex digits of the SHA-256 of the
 *  prices by id, in id order. Two processes with equal fingerprints price every model alike; it says nothing else. */
export function priceFingerprint(prices: PriceMap): string {
  const body = [...prices].sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0)).map(([id, cost]) => [id, cost.input, cost.output, cost.cacheRead, cost.cacheWrite, (cost.tiers ?? []).map((tier) => [tier.inputTokensAbove, tier.input, tier.output, tier.cacheRead, tier.cacheWrite]).sort((a, b) => a[0]! - b[0]!)]);
  return createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 12);
}

/** What a server says of its price map, in the store at each start (runner-check.ts recordRunEnv): how many models and the
 *  fingerprint, never a price; null where it holds none. Undefined where the map does not read. */
export type PriceNote = { readonly models: number; readonly fingerprint: string } | null;

/** `env`'s price map as a PriceNote: null with none set, undefined where it does not read. */
export function priceMapNote(env: NodeJS.ProcessEnv): PriceNote | undefined {
  const held = hostModelPrices(env);
  if (held === undefined) return null;
  if ("issue" in held) return undefined;
  return { models: held.prices.size, fingerprint: priceFingerprint(held.prices) };
}
