// The fal tool's name and the one check of an agent's fal models (definition.tool_settings.fal.models): each an exact fal
// model id the model gateway serves on a route of its own, at the price of one job. A leaf module (a type import alone), so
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

/** Why `id` is no fal model id the tool sends to the gateway on (the route `/fal-queue/<id>`), or undefined when it is one:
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

/** The issues of `value` as an agent's fal models under `at`: an object of 1 to FAL_MODELS_MAX fal model ids
 *  (falModelIdIssue) to the price of one job in USD, from 0 to FAL_PRICE_MAX_USD. */
export function falModelsIssues(value: unknown, at: string): InputIssue[] {
  const example = `{"fal-ai/flux/schnell": 0.003}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [{ field: at, reason: "wrong_type", message: `${at} is an object of fal model ids to the price of one job in USD, such as ${example}` }];
  const entries = Object.entries(value);
  if (entries.length === 0) return [{ field: at, reason: "not_an_option", message: `${at} lists at least one model, such as ${example}; leave it out for none` }];
  if (entries.length > FAL_MODELS_MAX) return [{ field: at, reason: "not_an_option", message: `${at} lists at most ${FAL_MODELS_MAX} models` }];
  return entries.flatMap(([id, usd]): InputIssue[] => {
    const issue = falModelIdIssue(id);
    if (issue) return [{ field: `${at}.${id}`, reason: "not_an_option", message: `${JSON.stringify(id)} ${issue}` }];
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > FAL_PRICE_MAX_USD) return [{ field: `${at}.${id}`, reason: "wrong_type", message: `the price of one ${id} job is a number of USD from 0 to ${FAL_PRICE_MAX_USD}` }];
    return [];
  });
}

/** `value` as an agent's fal models, where it reads as one (falModelsIssues finds nothing); else none. */
export function falModelsOf(value: unknown): Readonly<Record<string, number>> | undefined {
  return value !== undefined && falModelsIssues(value, "models").length === 0 ? (value as Readonly<Record<string, number>>) : undefined;
}
