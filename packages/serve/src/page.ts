// The console at "/" (apps/console, which this package's build copies into dist/console): its index.html and Vite's
// hashed assets under /assets/, public, under one strict CSP. The console signs a person in itself. With accounts it
// takes the owner's session cookie (owner.ts); without, a console session the link this start prints (`/?launch=<code>`)
// sets (ConsoleSessions): made at random, kept by the server, never computable from the API token, and the token's own
// link signs no browser in. Either stands in for the Bearer header on /v2, and for a write only from this origin with a JSON body, or
// with any body on a route that takes bytes (a PUT or POST marked `raw` in server.ts).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Owner } from "./owner.js";
import { ApiError } from "./errors.js";
import { acceptsHtml, rawPathOf } from "./http-request.js";
import { CONSOLE_MOVED, preRouteOf } from "./pre-routes.js";
import { hostFix, hostName, hostPort, hostRefusedPage, movedFix, movedPage } from "./host-check.js";
import { CONSOLE_DIR, file, HTML, refuse, SECURITY, send, SHARE_PAGE_CSP } from "./console-files.js";

export { SHARE_PAGE_CSP };

/** The page a run's own HTML runs inside (apps/console public/artifact-frame.html): the console frames it sandboxed with
 *  scripts alone, an opaque origin, and sends it the run's page, which it frames with nothing allowed (the page's scripts never
 *  run: WebRTC answers to no policy) under this policy: its own inline script, inline style, images, media and fonts as data, and nothing fetched, sent or framed from anywhere but this page's
 *  own frame. Only this server's own pages may frame it. */
export const ARTIFACT_FRAME = "/artifact-frame.html";
export const ARTIFACT_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; media-src data:; frame-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
/** Strict-Transport-Security for a server whose public address (AGENTRUN_PUBLIC_URL) is https: a browser that saw it
 *  once opens the address over https only, for a year. None over http or with no public address (a browser would pin
 *  the loopback address to https and lose the console). */
export function hstsHeaders(publicUrl: string | undefined): Record<string, string> {
  try {
    return publicUrl && new URL(publicUrl).protocol === "https:" ? { "strict-transport-security": "max-age=31536000" } : {};
  } catch {
    return {};
  }
}
/** Addresses the console had before it took "/", and the old page's setup and sign-in, which the printed setup link
 *  still names: each sends the browser to "/", which keeps the link's #code. */
const MOVED = new Set(CONSOLE_MOVED);
/** The share preview's addresses (the console's second entry, share.html): the page at /share/<run>, and the console's
 *  assets under /share/assets/, where the page's relative URLs land. */
const SHARE = "/share/";
/** A run's id as the share page's address names it: one segment, never a dot segment, a trailing slash allowed. */
const SHARE_RUN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\/?$/;
/** The share page's answer to a browser without this server's session: a fixed page under the CSP, never share.html. */
const SIGN_IN_FIRST = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" /><title>Sign in first · AgentRun</title></head>
<body><main><h1>Sign in to this server first</h1><p>A share preview shows what a run's share would publish, and only this server's owner may read it. Sign in at <a href="/">the console</a>, or open the link this server printed when it started, then open this page again.</p></main></body></html>
`;

const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected));
/** The most console sessions a server keeps at once; past it, the oldest is forgotten (its browser opens the link again). */
const CONSOLE_SESSIONS = 64;

/**
 * The console's sessions on a server with no accounts. Each start makes a launch code at random and prints its link
 * (`/?launch=<code>`, Serve's `consoleUrl`); a browser that opens it gets a session: an id made at random, kept here, in
 * memory, as its cookie. Neither the code nor an id is derived from the API token, so the token, whoever holds it, never
 * computes or fetches a session: its own link (`/?token=`) signs no browser in. A restart forgets them, and the new
 * start prints its own link.
 */
export class ConsoleSessions {
  readonly code = randomBytes(24).toString("base64url");
  /** The sessions, by the hash of their id (a lookup that reads no id), oldest first. */
  private readonly ids = new Set<string>();

  /** A new session's id when `code` is this start's, else undefined. */
  open(code: string): string | undefined {
    if (!same(code, this.code)) return undefined;
    const id = randomBytes(32).toString("base64url");
    this.ids.add(digest(id).toString("hex"));
    if (this.ids.size > CONSOLE_SESSIONS) this.ids.delete(this.ids.values().next().value!);
    return id;
  }

  /** Whether `value` is a session this server made. */
  holds(value: string): boolean {
    return this.ids.has(digest(value).toString("hex"));
  }
}
/** One name per port the browser opened: cookies are kept per host, not per port, and another server on this machine has
 *  another token. The port is the Host header's, the browser's: a server in a container sees its own port on its socket
 *  (7340, published at 7350), and so does another beside it. A Host with no port keeps the socket's. */
const browserPort = (req: IncomingMessage) => hostPort(req.headers.host) ?? req.socket.localPort;
const cookieName = (req: IncomingMessage) => `agentrun-${browserPort(req)}`;
/** The request's cookies, each name and value trimmed, in the order sent; a part with no name is left out. */
const cookiePairs = (req: IncomingMessage): Array<{ name: string; value: string }> =>
  String(req.headers.cookie ?? "").split(";").flatMap((part) => {
    const at = part.indexOf("=");
    return at > 0 && part.slice(0, at).trim() ? [{ name: part.slice(0, at).trim(), value: part.slice(at + 1).trim() }] : [];
  });
/** The values of the request's cookies named `name`, in the order sent. */
export const cookiesOf = (req: IncomingMessage, name: string) => cookiePairs(req).filter((pair) => pair.name === name).map((pair) => pair.value);
/** Whether the browser reached this server over TLS, as the proxy in front says (X-Forwarded-Proto): `https`, or `wss`,
 *  which some proxies (Traefik) send on a WebSocket upgrade. Both are the page's https origin and its `__Host-` cookie. */
export const overHttps = (req: IncomingMessage) => ["https", "wss"].includes(String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase());
export const ownOrigin = (req: IncomingMessage) => `${overHttps(req) ? "https" : "http"}://${String(req.headers.host ?? "").toLowerCase()}`;
export const isJson = (req: IncomingMessage) => String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";

/** The owner's session cookie: `__Host-` on https, so no other host or path can set it; else one per port the browser opened. */
export const ownerCookieName = (req: IncomingMessage) => (overHttps(req) ? "__Host-agentrun-session" : `agentrun-${browserPort(req)}-session`);
/** A Set-Cookie line for the owner's session: `value`, or an empty one that ends it (`maxAgeS` 0); under `name`, this
 *  request's own unless another is given. */
export const ownerCookie = (req: IncomingMessage, value: string, maxAgeS: number, name = ownerCookieName(req)) =>
  `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${overHttps(req) ? "; Secure" : ""}`;
/** The owner's session cookies the request holds under this request's name and under any port's (`agentrun-<port>-session`),
 *  each with its name, valid or not: a browser sends a host's cookies to every port of it, so one signed in at 7340 and
 *  again through a tunnel at 8080 sends both to either. Which are this server's is the owner's to say (Owner.valid). */
export const sessionsAtEveryPort = (req: IncomingMessage): Array<{ name: string; value: string }> => {
  const own = ownerCookieName(req);
  return cookiePairs(req).filter(({ name }) => name === own || /^agentrun-\d{1,5}-session$/.test(name));
};
/** The owner's session cookies the request holds, valid or not. */
export const heldSessions = (req: IncomingMessage) => cookiesOf(req, ownerCookieName(req));
/** Whether the request holds a session the owner signed in. */
export const signedIn = (req: IncomingMessage, owner: Owner) => heldSessions(req).some((value) => owner.valid(value));

/** A browser's answer for a Host the server refuses (host-check.ts): 403, a fixed page under the console's CSP. */
const sendHostRefused = (req: IncomingMessage, res: ServerResponse) => send(req, res, 403, HTML, hostRefusedPage(req.socket.localPort ?? 0));
/** Whether `raw` is the console's own page, or one of the addresses that send a browser to it (MOVED). */
const consoleEntry = (raw: string) => raw === "/" || MOVED.has(raw);
/** A browser's answer for the console under the server's earlier public address (public-address.ts): 308 to the new one,
 *  `to`, whose console takes the link's #fragment along (a browser keeps it across a redirect). no-store, so no browser
 *  keeps the redirect: the address may change back. */
const sendMoved = (res: ServerResponse, to: string) => (res.writeHead(308, { ...SECURITY, location: `${to}/`, "content-length": 0 }), void res.end());
/** A browser's answer for any other page under the earlier public address: 403, a fixed page that links to `to`. */
const sendMovedPage = (req: IncomingMessage, res: ServerResponse, to: string) => send(req, res, 403, HTML, movedPage(to));

/** The same loopback name check precedes HTTP routes and upgrades. */
export const refusesHost = (req: IncomingMessage, names: ReadonlySet<string> | undefined) =>
  names && !names.has(hostName(req.headers.host) ?? "");

/** Answer a redirect or a Host refusal. Return false to continue routing the request. */
export function answerHost(
  req: IncomingMessage,
  res: ServerResponse,
  moved: { from: string; to: string } | undefined,
  names: ReadonlySet<string> | undefined,
  fail: (error: ApiError) => void,
): boolean {
  // Under the server's earlier public address (public-address.ts): a browser that opens the console is sent on to the new
  // address, whatever the listener. No other route is: on loopback, the rest is refused as any other name is, in words
  // that name the new address. That name passes the Host check for this one fixed answer alone, which reads nothing of
  // the request but its path: it is a name this server's operator set before, and a page that rebound it reads no data.
  if (moved !== undefined && hostName(req.headers.host) === moved.from) {
    const browser = acceptsHtml(req);
    if (browser && (req.method === "GET" || req.method === "HEAD") && consoleEntry(rawPathOf(req))) {
      sendMoved(res, moved.to);
      return true;
    }
    if (names) {
      if (browser) sendMovedPage(req, res, moved.to);
      else fail(new ApiError("forbidden", `unexpected Host header: ${movedFix(moved.to)}`));
      return true;
    }
  }
  // On loopback, a Host that is not one of its names (host-check.ts) is a page that rebound a name of its own to this
  // address. A browser is shown a page that says which names work; a script, the same in the error.
  if (!refusesHost(req, names)) return false;
  if (acceptsHtml(req)) sendHostRefused(req, res);
  else fail(new ApiError("forbidden", `unexpected Host header: ${hostFix(req.socket.localPort ?? 0)}`));
  return true;
}

/** `takesBytes`: whether a request of `method` to `path` (under /v2) goes to a route whose body is bytes (server.ts). */
/** `publicUrl`: the address people open (AGENTRUN_PUBLIC_URL); an https one adds HSTS to every page answer (hstsHeaders). */
/** `sessions`: the console's sessions on a server with no accounts (ConsoleSessions); with `owner`, none. */
type PageServer = { token: string; authFailed?: (route: string, reason: string) => void; owner?: Owner; sessions?: ConsoleSessions; console?: string | undefined; takesBytes?: (method: string | undefined, path: string) => boolean; publicUrl?: string };

const redirect = (res: ServerResponse, location: string, headers: Record<string, string> = {}) => (res.writeHead(303, { ...SECURITY, location, "content-length": 0, ...headers }), void res.end());

async function answer(req: IncomingMessage, res: ServerResponse, raw: string, server: PageServer, held: boolean): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") return refuse(req, res, new ApiError("method_not_allowed", `the console answers GET and HEAD; ${req.method} is not one`, {}, { allow: "GET, HEAD" }));
  const dir = server.console ?? CONSOLE_DIR;
  if (raw.startsWith(SHARE)) return share(req, res, raw, dir, server, held);
  if (MOVED.has(raw)) return redirect(res, `/${(req.url ?? "").slice(raw.length)}`);
  if (raw === ARTIFACT_FRAME) return file(req, res, raw, dir, ARTIFACT_FRAME.slice(1), 200, { headers: { "content-security-policy": ARTIFACT_FRAME_CSP } });
  if (raw !== "/") return file(req, res, raw, dir, raw.slice(1));
  const given = launch(req, res, raw, server, raw);
  if (given === "answered") return;
  return file(req, res, raw, dir, "index.html", given === "wrong" ? 401 : 200);
}

/** The printed link's code in a page's address (`raw`: `/`, or `/share/<run>` the CLI opens). Without accounts, a right
 *  code gives this browser a console session (ConsoleSessions) and a redirect to the same page without it; "answered".
 *  The token is for scripts and the CLI: a token in the address signs nothing in, here or with an owner, and leaves it
 *  (the same address without it, no cookie). With an owner the console is the owner's session alone, so a code leaves
 *  the same way. A wrong code is "wrong" and sets nothing (the page answers 401); none is "none". `where` names the page
 *  in the failure log. */
function launch(req: IncomingMessage, res: ServerResponse, raw: string, server: PageServer, where: string): "answered" | "wrong" | "none" {
  const url = new URL(req.url ?? "/", "http://serve");
  const without = () => (url.searchParams.delete("token"), url.searchParams.delete("launch"), `${raw}${url.searchParams.size ? `?${url.searchParams}` : ""}`);
  const given = url.searchParams.get("launch");
  if (url.searchParams.has("token") || (server.owner && given !== null)) return redirect(res, without()), "answered";
  if (given === null) return "none";
  // A code holds no "+", but a space in the link is one that was not encoded all the same.
  const id = server.sessions?.open(given) ?? server.sessions?.open(given.replaceAll(" ", "+"));
  if (id !== undefined) return redirect(res, without(), { "set-cookie": `${cookieName(req)}=${id}; HttpOnly; SameSite=Strict; Path=/${overHttps(req) ? "; Secure" : ""}` }), "answered";
  server.authFailed?.(where, "wrong_launch_code");
  return "wrong";
}

/** The share preview (share.html) at /share/<run>, the owner's alone: a browser without this server's session (`held`:
 *  the owner's signed-in session with accounts, the printed link's without) gets SIGN_IN_FIRST, a 401, and so does a
 *  wrong launch code; a right one opens the session here as on `/` (launch). The page reads the run's export with that
 *  session (GET /v2/runs/<run>/export) and nothing else. Its assets are the console's, public. */
async function share(req: IncomingMessage, res: ServerResponse, raw: string, dir: string, server: PageServer, held: boolean): Promise<void> {
  const rest = raw.slice(SHARE.length);
  if (rest.startsWith("assets/")) return file(req, res, raw, dir, rest);
  if (!SHARE_RUN.test(rest)) return refuse(req, res, new ApiError("not_found", `no page ${raw}: a share preview is /share/<run id>`));
  // share.html's assets are relative (./assets/): under /share/<run>/ they resolve to /share/<run>/assets/, which is no
  // file. So the slash goes, with the query kept, before anything else is asked.
  if (rest.endsWith("/")) return redirect(res, `${raw.slice(0, -1)}${new URL(req.url ?? "/", "http://serve").search}`);
  // The CLI opens /share/<run>?launch=<code> when it knows the code: the same session as `/?launch=`, landing here.
  const given = launch(req, res, raw, server, "/share");
  if (given === "answered") return;
  if (given === "wrong" || !held) {
    if (given === "none") server.authFailed?.("/share", "no_session");
    return send(req, res, 401, HTML, SIGN_IN_FIRST);
  }
  return file(req, res, raw, dir, "share.html", 200, { headers: { "content-security-policy": SHARE_PAGE_CSP } });
}

/** The requests the owner's password session sends from the page (a write only from this server's own origin, with a
 *  JSON body), never under an accounts-off console session. */
const ownerSessions = new WeakSet<IncomingMessage>();
/** Whether `req` came from the owner's page under their password session (answerPage). A token, whoever holds it, never
 *  did. */
export const byOwnerSession = (req: IncomingMessage): boolean => ownerSessions.has(req);
/** The requests the console sends under an accounts-off console session (ConsoleSessions: the launch link's, made at
 *  random, never from the token), held to this server's own origin and a JSON body as every page write is: a fact
 *  secret-writes.ts reads (mayWriteSecrets), never an owner. */
const consoleSessions = new WeakSet<IncomingMessage>();
/** Whether `req` came from the accounts-off console's page session (answerPage). */
export const byConsoleSession = (req: IncomingMessage): boolean => consoleSessions.has(req);

/**
 * Answers the console's paths ("/" and its /assets/*, the addresses that moved to "/", and the share preview under
 * /share/), and returns true; returns false for every other path. On a /v2 path with no Authorization header, the browser's cookie
 * becomes the Bearer header for a GET or HEAD, and for any other method only when the request's Origin is this server's
 * own origin and its body is application/json, or the request is a PUT or POST to a route that takes bytes, with any
 * content type.
 */
export function answerPage(req: IncomingMessage, res: ServerResponse, raw: string, server: PageServer): boolean {
  const held = server.owner ? signedIn(req, server.owner) : cookiesOf(req, cookieName(req)).some((value) => server.sessions?.holds(value) === true);
  if (raw.startsWith("/v2/")) {
    const safe = req.method === "GET" || req.method === "HEAD";
    const bytes = (req.method === "PUT" || req.method === "POST") && server.takesBytes?.(req.method, raw.slice(3)) === true;
    if (held && req.headers.authorization === undefined && (safe || (req.headers.origin?.toLowerCase() === ownOrigin(req) && (isJson(req) || bytes)))) {
      req.headers.authorization = `Bearer ${server.token}`;
      // The owner's password session (accounts on), never a cookie a token mints: what approving a note asks for, and
      // what capabilities read to say whether this caller may (byOwnerSession).
      if (server.owner) ownerSessions.add(req);
      else consoleSessions.add(req);
    }
    return false;
  }
  if (preRouteOf(raw) !== "page") return false;
  // Every page answer (the console, its assets, its redirects) at an https public address: HSTS.
  for (const [name, value] of Object.entries(hstsHeaders(server.publicUrl))) res.setHeader(name, value);
  answer(req, res, raw, server, held).catch(() => {
    if (!res.headersSent) refuse(req, res, new ApiError("internal", "the console could not be read"));
    else res.destroy();
  });
  return true;
}
