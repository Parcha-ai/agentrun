// AGENTRUN_OPENROUTER_DATA: which of OpenRouter's hosts the server's own requests may reach. It is held on the process's
// fetch, the one place every request leaves from (the model proxy's, the route's translations', the decision providers',
// the server's own asks): a POST to OpenRouter that carries a key the server was started with gets the fields in its
// `provider` object (https://openrouter.ai/docs/guides/routing/provider-selection), beside the request's own settings.
// A request on any other key (one saved on the server or in a workspace, a run's own) goes as it was made. Off, fetch is
// left as it is. This module imports node:crypto alone, so every entry can read it first.
import { createHash } from "node:crypto";

export const OPENROUTER_DATA_ENV = "AGENTRUN_OPENROUTER_DATA";
/** What a runner tells a run's process of its own keys: their SHA-256, never a key. A run's process is handed saved keys
 *  under the same names, so it cannot tell them apart by itself. */
export const OPENROUTER_OWN_ENV = "AGENTRUN_OPENROUTER_DATA_OWN";
/** The header a refused answer carries for the decision providers, which never read a provider's body into their words. */
export const NO_HOST_HEADER = "x-agentrun-no-host";
export const NO_HOST_WORDS = "No host for this model is allowed by this server right now.";

/** Each word the setting takes, and the `provider` fields it holds a request to. */
const POLICIES = {
  off: undefined,
  "no-training": { data_collection: "deny" },
} as const satisfies Record<string, Readonly<Record<string, unknown>> | undefined>;
export type OpenRouterData = keyof typeof POLICIES;

/** The setting as `env` gives it (unset or empty: off), refused in words when it is no word of POLICIES: a misspelling is
 *  never read as off. */
export function openRouterDataFrom(env: NodeJS.ProcessEnv = process.env): OpenRouterData {
  const given = env[OPENROUTER_DATA_ENV]?.trim() || "off";
  if (Object.hasOwn(POLICIES, given)) return given as OpenRouterData;
  throw new TypeError(`${OPENROUTER_DATA_ENV} takes ${Object.keys(POLICIES).join(" or ")}, not ${JSON.stringify(env[OPENROUTER_DATA_ENV])}`);
}

let data: OpenRouterData = "off";
let own: ReadonlySet<string> = new Set();
let installed = false;

const digest = (key: string): string => createHash("sha256").update(key).digest("hex");

/** Holds this process to `env`'s setting, read here once at its start. `keys`: the values of the secrets the server was
 *  started with; a run's process names none and is told them in OPENROUTER_OWN_ENV. */
export function holdOpenRouterData(env: NodeJS.ProcessEnv, keys: readonly (string | undefined)[] = []): void {
  data = openRouterDataFrom(env);
  own = new Set([...keys.flatMap((key) => (key ? [digest(key)] : [])), ...(env[OPENROUTER_OWN_ENV]?.split(",").filter(Boolean) ?? [])]);
  if (data === "off" || installed) return;
  installed = true;
  globalThis.fetch = held(globalThis.fetch);
}

/** What a runner adds to the environment of a run's process: nothing while the setting is off. */
export const openRouterDataChildEnv = (): Record<string, string> =>
  data === "off" ? {} : { [OPENROUTER_DATA_ENV]: data, [OPENROUTER_OWN_ENV]: [...own].join(",") };

const onOpenRouter = (url: string): boolean => {
  const host = URL.parse(url)?.hostname.replace(/\.$/, "");
  return host === "openrouter.ai" || Boolean(host?.endsWith(".openrouter.ai"));
};

const onOwnKey = (headers: Headers): boolean =>
  [headers.get("authorization")?.replace(/^Bearer\s+/i, ""), headers.get("x-api-key")].some((key) => key != null && own.has(digest(key)));

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** `body` with the fields in its `provider` object, over any of its own by those names. Its `models` (other models
 *  OpenRouter may answer with when the one asked for has no host) goes. A body that is not a JSON object is not sent:
 *  it could not be held. */
function heldBody(body: string, fields: Readonly<Record<string, unknown>>): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { /* refused below */ }
  if (!isObject(parsed)) throw new TypeError(`Not sent to OpenRouter: ${OPENROUTER_DATA_ENV} is ${data}, and the request's body is not a JSON object it can be held on.`);
  delete parsed.models;
  return JSON.stringify({ ...parsed, provider: { ...(isObject(parsed.provider) ? parsed.provider : {}), ...fields } });
}

/** Whether OpenRouter's error says no host of the model is left under the routing rules. Its errors page names a 503
 *  (https://openrouter.ai/docs/api/reference/errors-and-debugging); the data rules answer 404 naming the data policy. */
async function noHost(response: Response): Promise<boolean> {
  if (response.status !== 404 && response.status !== 503) return false;
  const text = await response.clone().text().catch(() => "");
  return /matching your (guardrail restrictions and )?data policy|no available model provider that meets|"failed_routing_step"\s*:\s*"Filter by Data Policy"/i.test(text);
}

function held(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const fields = POLICIES[data];
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (!fields || method !== "POST" || !onOpenRouter(request ? request.url : String(input))) return send(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    if (!onOwnKey(headers)) return send(input, init);
    const given = init?.body ?? (request ? await request.clone().text() : undefined);
    const text = typeof given === "string" ? given : given instanceof Uint8Array || given instanceof ArrayBuffer ? new TextDecoder().decode(given) : "";
    const body = heldBody(text, fields);
    headers.delete("content-length");
    const response = await send(input, { ...init, headers, body });
    if (!(await noHost(response))) return response;
    await response.body?.cancel().catch(() => undefined);
    // A 400: no client asks it again, and the model proxy books a refused request at nothing. The body reads as an error
    // on Messages, chat completions and Responses alike.
    return Response.json({ type: "error", error: { type: "invalid_request_error", code: 400, message: NO_HOST_WORDS } }, { status: 400, headers: { [NO_HOST_HEADER]: NO_HOST_WORDS } });
  };
}
