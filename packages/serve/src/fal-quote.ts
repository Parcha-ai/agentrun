// POST /v2/fal/quote: the price of one fal job at a fal unit price its caller read, by serve's one pricer (fal-price.ts
// falQuote, the rules a server's own fal key and the MCP route hold a job by). A backend that pays fal on its own key and
// charges a key for each job asks it, so its charge is the hold this server puts on the same job: the rules live here
// alone. The operator's alone (the server's own token, sent for no person and in no workspace: server.ts byHost), as it
// sets what a job costs. It holds no fal key and calls no fal API; where fal bills a job by its input media's length, that
// media is read on fal's own media alone (fal.media), as a server's own fal key reads it.
import { BODY_FIELDS } from "./body-fields.js";
import { ApiError, type InputIssue } from "./errors.js";
import { falModelIdIssue } from "./fal-gateway-models.js";
import { falQuote, type FalQuote, type MediaReader } from "./fal-price.js";

/** The largest body a quote takes (`limits.fal_quote_max_body_bytes`), over every other route's MAX_BODY: a job's input
 *  may carry its media inline, as data URIs under keys fal names its own way (`images`, `reference_images`, a keyframe's
 *  `url`), and fal takes data URIs of up to about 15 MB for some models. 32 MiB of base64 is about 24 MiB of media. Past
 *  it the body is read to its end and dropped, not kept, and the answer is 413 `payload_too_large` naming this limit
 *  (`details.limit` `fal_quote_max_body_bytes`). */
export const FAL_QUOTE_MAX_BODY = 32 * 1024 * 1024;

/** The longest unit a quote takes: fal's units are a word or two ("megapixels", "1000 characters"). */
export const FAL_QUOTE_UNIT_MAX = 64;
/** A unit as fal's pricing API states one: printable text, no control character. */
const UNIT = /^[\x20-\x7e]+$/;

/** Why a request that is not the operator's is refused. */
export const FAL_QUOTE_OPERATOR_ONLY = "A fal quote is the operator's: it takes this server's own token (AGENTRUN_TOKENS), sent for no person (no AgentRun-Caller) and in no workspace. A key made in the console, the console's session and a workspace's token are refused.";

/** A quote's body, checked: `endpoint` a fal model id (falModelIdIssue), `input` the job's input (an object), `price`
 *  fal's unit and unit price for it ({unit, unit_price}: a unit of 1 to FAL_QUOTE_UNIT_MAX printable characters, a price
 *  a finite number of USD, 0 or more), and nothing else. 400 bad_request naming each field that is not. */
export function falQuoteBody(body: Record<string, unknown>): { endpoint: string; input: Record<string, unknown>; price: { unit: string; unitPrice: number } } {
  const issues: InputIssue[] = [];
  for (const name of Object.keys(body)) if (!(BODY_FIELDS.quoteFalJob as readonly string[]).includes(name)) issues.push({ field: name, reason: "not_allowed", message: `${name} is not a field of a fal quote: endpoint, input and price are` });
  const idIssue = falModelIdIssue(body.endpoint);
  if (idIssue) issues.push({ field: "endpoint", reason: typeof body.endpoint === "string" ? "invalid" : "wrong_type", message: `endpoint is the fal model id the job is made on, such as fal-ai/flux/schnell: ${typeof body.endpoint === "string" ? JSON.stringify(body.endpoint.slice(0, 200)) : "the one given"} ${idIssue}` });
  const input = body.input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) issues.push({ field: "input", reason: input === undefined ? "missing" : "wrong_type", message: `input is the job's input as fal documents it, an object such as {"prompt": "..."}` });
  const price = body.price;
  if (typeof price !== "object" || price === null || Array.isArray(price)) {
    issues.push({ field: "price", reason: price === undefined ? "missing" : "wrong_type", message: `price is fal's price for the endpoint, as its pricing API states it: {"unit": "megapixels", "unit_price": 0.003}` });
  } else {
    const { unit, unit_price: unitPrice, ...rest } = price as Record<string, unknown>;
    for (const name of Object.keys(rest)) issues.push({ field: `price.${name}`, reason: "not_allowed", message: `price.${name} is not a field of a price: unit and unit_price are` });
    if (typeof unit !== "string" || !unit.trim() || unit.length > FAL_QUOTE_UNIT_MAX || !UNIT.test(unit)) issues.push({ field: "price.unit", reason: typeof unit === "string" ? "invalid" : "wrong_type", message: `price.unit is the unit fal's pricing API states for the endpoint ("images", "megapixels", "seconds", ...): 1 to ${FAL_QUOTE_UNIT_MAX} printable characters` });
    if (typeof unitPrice !== "number" || !Number.isFinite(unitPrice) || unitPrice < 0) issues.push({ field: "price.unit_price", reason: typeof unitPrice === "number" ? "invalid" : "wrong_type", message: "price.unit_price is fal's price of one unit in USD, as its pricing API states it: a finite number, 0 or more" });
  }
  if (issues.length) throw new ApiError("bad_request", issues[0]!.message, { fields: issues });
  const { unit, unit_price: unitPrice } = price as { unit: string; unit_price: number };
  return { endpoint: body.endpoint as string, input: input as Record<string, unknown>, price: { unit, unitPrice } };
}

/** The answer to a quote of `body` (falQuoteBody): the job's price by falQuote, or why it is unpriceable. `media` reads a
 *  job's input media on fal's own media where fal bills its length (none: such a job is unpriceable). */
export async function quoteFalJob(body: Record<string, unknown>, deps: { media?: MediaReader; signal?: AbortSignal; estimate?: boolean } = {}): Promise<FalQuote> {
  const { endpoint, input, price } = falQuoteBody(body);
  return falQuote(endpoint, input, price, deps);
}
