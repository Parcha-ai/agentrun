// The fal tool's name, the one check of an agent's fal models (definition.tool_settings.fal.models: the exact fal model ids
// its tool may make a job on, each one the model gateway serves on a route of its own) and the operator's prices of those
// jobs on the gateway (AGENT_FAL_PRICES, the server's config). An agent never prices a job. A leaf module (a type import alone), so
// the tool table, the settings check (tool-plane.ts settingsIssues) and the tool (fal-gateway.ts) share it without a cycle.
import type { InputIssue } from "./errors.js";

/** The built-in tool that makes one fal job through the model gateway on the run's own model key (fal-gateway.ts). */
export const FAL_TOOL = "fal";
/** The most models an agent lists. */
export const FAL_MODELS_MAX = 200;
/** The most one job may be priced at, in USD: a price past it is a typo, not a model. */
export const FAL_PRICE_MAX_USD = 100;
/** The longest model id. */
export const FAL_MODEL_MAX_CHARS = 200;
/** One segment of a fal model id: a letter or digit, then letters, digits, dots, dashes and underscores. So never empty,
 *  never `.` or `..`, and never a character that could end the path or turn it (`%`, `?`, `#`, `\`, a space, `:`). */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Why `id` is no fal model id the tool sends to the gateway on (the route `/fal-submit/<id>`), or undefined when it is one:
 *  <owner>/<app>[/<path>], each segment SEGMENT, and no `requests` segment past the app's (that subtree is fal's request
 *  routes, which the tool builds itself). So no id can reach any route but its own model's, whatever an agent lists. */
export function falModelIdIssue(id: unknown): string | undefined {
  if (typeof id !== "string" || id === "") return "is empty";
  if (id.length > FAL_MODEL_MAX_CHARS) return `is longer than ${FAL_MODEL_MAX_CHARS} characters`;
  const segments = id.split("/");
  if (segments.length < 2) return "names no app: a fal model id is <owner>/<app>[/<path>], such as fal-ai/flux/schnell";
  if (!segments.every((segment) => SEGMENT.test(segment))) return "is not a fal model id: each of its segments starts with a letter or digit and holds only letters, digits, dots, dashes and underscores, with no empty segment";
  if (segments.slice(2).includes("requests")) return "names fal's request routes, not a model";
  return undefined;
}

/** The server's config that holds the operator's price of one job of each fal model on the model gateway (a JSON object of
 *  fal model id to USD), changed only where the server is configured: never in an agent. */
export const FAL_PRICES_ENV = "AGENT_FAL_PRICES";
/** The most models the operator's price list holds. */
export const FAL_PRICES_MAX = 1000;

/** The issues of `value` as an agent's fal models under `at`: a list of 1 to FAL_MODELS_MAX fal model ids (falModelIdIssue),
 *  each once. The shape before, an object of those ids to a price of one job (from 0 to FAL_PRICE_MAX_USD), still reads,
 *  for its ids alone: no price an agent writes is used (falModelsPriced warns of one). */
export function falModelsIssues(value: unknown, at: string): InputIssue[] {
  const example = `["fal-ai/flux/schnell"]`;
  if (Array.isArray(value)) {
    if (value.length === 0) return [{ field: at, reason: "not_an_option", message: `${at} lists at least one model, such as ${example}; leave it out for none` }];
    if (value.length > FAL_MODELS_MAX) return [{ field: at, reason: "not_an_option", message: `${at} lists at most ${FAL_MODELS_MAX} models` }];
    return value.flatMap((id, index): InputIssue[] => {
      const issue = falModelIdIssue(id);
      if (issue) return [{ field: `${at}[${index}]`, reason: "not_an_option", message: `${typeof id === "string" ? JSON.stringify(id) : "the model id"} ${issue}` }];
      return value.indexOf(id) === index ? [] : [{ field: `${at}[${index}]`, reason: "not_an_option", message: `${JSON.stringify(id)} is listed twice` }];
    });
  }
  if (typeof value !== "object" || value === null) return [{ field: at, reason: "wrong_type", message: `${at} is a list of fal model ids, such as ${example}` }];
  const entries = Object.entries(value);
  if (entries.length === 0) return [{ field: at, reason: "not_an_option", message: `${at} lists at least one model, such as ${example}; leave it out for none` }];
  if (entries.length > FAL_MODELS_MAX) return [{ field: at, reason: "not_an_option", message: `${at} lists at most ${FAL_MODELS_MAX} models` }];
  return entries.flatMap(([id, usd]): InputIssue[] => {
    const issue = falModelIdIssue(id);
    if (issue) return [{ field: `${at}.${id}`, reason: "not_an_option", message: `${JSON.stringify(id)} ${issue}` }];
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > FAL_PRICE_MAX_USD) return [{ field: `${at}.${id}`, reason: "wrong_type", message: `${at} is a list of fal model ids, such as ${example}; the shape before it, {"<id>": <USD>}, still reads for its ids, each with a number of USD from 0 to ${FAL_PRICE_MAX_USD}, which is not used` }];
    return [];
  });
}

/** The fal model ids `value` lists as an agent's fal models (either shape), where it reads as one (falModelsIssues finds
 *  nothing); else none. Never a price: a job's price is the operator's (falOperatorPrices) or fal's own (direct). */
export function falModelsOf(value: unknown): readonly string[] | undefined {
  if (value === undefined || falModelsIssues(value, "models").length) return undefined;
  return Array.isArray(value) ? [...(value as string[])] : Object.keys(value as object);
}

/** Whether `value` is the shape before ({id: price}): its prices are not used, and a save says so. */
export const falModelsPriced = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** The operator's prices of fal jobs on the model gateway, as `env` holds them (FAL_PRICES_ENV): a map of fal model id to the
 *  USD of one job, each above 0 and at most FAL_PRICE_MAX_USD; `{ issue }`, in words, for a list that does not read (every
 *  gateway job is then refused unsent); undefined where none is set. */
export function falOperatorPrices(env: NodeJS.ProcessEnv): { prices: ReadonlyMap<string, number> } | { issue: string } | undefined {
  const raw = env[FAL_PRICES_ENV]?.trim();
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { issue: `${FAL_PRICES_ENV} is not JSON: it is an object of fal model id to the USD of one job, such as {"fal-ai/flux/schnell": 0.003}` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { issue: `${FAL_PRICES_ENV} is an object of fal model id to the USD of one job, such as {"fal-ai/flux/schnell": 0.003}` };
  const entries = Object.entries(value);
  if (entries.length > FAL_PRICES_MAX) return { issue: `${FAL_PRICES_ENV} lists at most ${FAL_PRICES_MAX} models` };
  for (const [id, usd] of entries) {
    const issue = falModelIdIssue(id);
    if (issue) return { issue: `${FAL_PRICES_ENV} names ${JSON.stringify(id.slice(0, FAL_MODEL_MAX_CHARS))}, which ${issue}` };
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > FAL_PRICE_MAX_USD) return { issue: `${FAL_PRICES_ENV} prices ${id} at ${JSON.stringify(usd)}: each price is a number of USD above 0 and at most ${FAL_PRICE_MAX_USD}` };
  }
  return { prices: new Map(entries as [string, number][]) };
}
