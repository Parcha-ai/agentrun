// The AgentRun a command sends to (`--to`): an address, or `cloud`, the shortcut for AgentRun cloud. `agentrun login --to`
// and `agentrun deploy --to` name a target the same way.

/** AgentRun cloud's address, which `--to cloud` names unless AGENTRUN_CLOUD_URL names another. */
export const CLOUD_URL = "https://api.agentrun.ai";
/** AgentRun cloud's console, where cloud's device sign-in page is. */
export const CLOUD_CONSOLE = "https://console.agentrun.ai";

/** The console of the server at `base`, where its workspaces are managed: AgentRun cloud's console for cloud's API
 *  (CLOUD_URL), else the server's own origin, where a self-hosted server serves its console. */
export function consoleOf(base) {
  const origin = new URL(base).origin;
  return origin === new URL(CLOUD_URL).origin ? CLOUD_CONSOLE : origin;
}

/** The line this CLI adds after a refusal from the server at `base` for a workspace that has neither a verified phone
 *  with a claimed offer nor funds (a 403 `forbidden` whose `details.reason` is entitlement_required), else undefined.
 *  It names the server's console (consoleOf), whose own panel offers either. */
export const entitlementLine = (base, status, error) =>
  status === 403 && error?.code === "forbidden" && error.details?.reason === "entitlement_required"
    ? `This workspace needs a verified phone and a claimed offer, or funds, to use the API. Verify a phone and claim an offer, or add funds, in the console at ${consoleOf(base)}, then run the command again.`
    : undefined;

/** What this CLI says in place of a bare 404, the body `{"detail":"Not Found"}` and no AgentRun error, which a hosted
 *  server answers to a start, or a read of the saved MCP servers, from a key that may not make it: the words for `method`
 *  on `path` (under the API base `base`), else undefined, and the answer is printed as it is. The 404 proves nothing of
 *  the key, so the words say what is likely. A pane's start prints 300 characters of them at most (pane.mjs spoken).
 *  With `list` they link the agents, not the start's own: for one that is archived once its start is refused. */
export function bare404Words(base, method, path, status, body, list = false) {
  if (status !== 404 || body?.detail !== "Not Found" || Object.keys(body).length !== 1) return undefined;
  const route = path.split(/[?#]/)[0];
  const agent = method === "POST" ? /^\/agents\/([^/]+)\/runs$/.exec(route)?.[1] : undefined;
  const read = method === "GET" && /^\/settings\/mcp-servers(?:\/[^/]+)?$/.test(route);
  if (agent === undefined && !read) return undefined;
  // The id goes into a link and to a terminal: only one a URL holds as it is. `#/agents/new` and `#/agents/connect` are
  // the console's setup forms, so an agent with such an id is linked by its Runs tab, as the console links it.
  const page = read ? "settings/mcp" : list || !/^[\w.~%-]+$/.test(agent) ? "agents" : `agents/${agent}${agent === "new" || agent === "connect" ? "/runs" : ""}`;
  const link = `${consoleOf(base)}/#/${page}`;
  const [what, may, instead] = read
    ? ["this read of the saved MCP servers", "read them", `See them in the console: ${link}. Or use a key that may read them.`]
    : ["this start", "start runs", `Start the run from the console: ${link}. Or use a key that may start runs.`];
  return `The server refused ${what} with a 404 and no reason. Most likely this API key may not ${may}. ${instead} If this key may, check the server's address.`;
}

/** The API base of a server's address, the one rule every command takes it by: the address without its trailing
 *  slashes, with /v2 added when its path holds no v2 segment, so `https://host/prefix` is `https://host/prefix/v2` and
 *  `https://host/v2/` is `https://host/v2`. Only the path's end changes: the string is never re-serialized, so the
 *  origin is the given one, byte for byte. The caller checks the address first (checkedBase). */
export function apiBase(given) {
  const url = given.replace(/\/+$/, "");
  const path = URL.canParse(url) ? new URL(url).pathname : "";
  return path.split("/").includes("v2") ? url : `${url}/v2`;
}

/** The API base (apiBase) of an address a token may be sent to: http or https, with no query, fragment, user or
 *  password, which would carry the token elsewhere or swallow the path appended to it. Undefined for any other; the
 *  caller refuses it without echoing it, as it may hold a password. */
export function checkedBase(given) {
  const url = typeof given === "string" && URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || /[?#]/.test(given) || url.username || url.password) return undefined;
  return apiBase(given);
}

/** The API base a `--to` names: `cloud` is AGENTRUN_CLOUD_URL, else CLOUD_URL; any other address is taken as every
 *  command takes one (apiBase). The caller checks the result as every base URL is checked (checkedBase), so a query,
 *  fragment, user or password is refused there. */
export function toUrl(given, env) {
  return apiBase(given === "cloud" ? env.AGENTRUN_CLOUD_URL || CLOUD_URL : given);
}

/** A share host's address (`agentrun login --share`, `agentrun share --to`): http or https with no query, fragment, user
 *  or password, as checkedBase takes a server's, written as its origin and path without trailing slashes. A link under
 *  its /r/ (or its API's /r/v2) names the same host: a share host serves everything under /r/, so the address is what
 *  comes before it. Undefined for any other; the caller refuses it without echoing it. */
export function shareBase(given) {
  const url = typeof given === "string" && URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || /[?#]/.test(given) || url.username || url.password) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/r(?:\/v2)?$/, "")}`;
}
