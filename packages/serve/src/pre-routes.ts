// The addresses the server answers before its route table (server.ts ROUTES): what the request listener hands to a
// handler of its own ahead of `route`, in the order it does. Each is one entry here, with the paths it takes, so the
// listener and openapi.test.mjs read the same list: a path is either an operation of the served document (at its path
// without the /v2 base) or in UNPUBLISHED with the reason it is left out. A path's `{name}` is one segment; `{...name}`
// is the rest of the address, empty or more (the prefix the listener checks with startsWith).

/** The handlers the listener reaches before its route table. */
export type PreRouteName = "share" | "owner" | "mcp" | "llms" | "skill" | "page" | "observations" | "fileContent" | "live";

/** The console's earlier addresses, each a redirect to `/` (page.ts). */
export const CONSOLE_MOVED: readonly string[] = ["/console", "/console/", "/setup", "/sign-in"];

/** Each pre-route and its paths, in the listener's order. `share` is the share host's (share-host.ts): on that host it
 *  takes every address, and answers these; `owner` is taken only on a server with an owner (accounts on), else its paths fall through to
 *  the route table, as every other /v2 path does. */
export const PRE_ROUTES: readonly { name: PreRouteName; paths: readonly string[] }[] = [
  { name: "share", paths: ["/r/{...path}"] },
  { name: "owner", paths: ["/v2/setup", "/v2/setup/import", "/v2/setup/code", "/v2/auth/{...path}"] },
  { name: "mcp", paths: ["/v2/mcp"] },
  { name: "llms", paths: ["/llms.txt"] },
  { name: "skill", paths: ["/skills/agentrun-serve/SKILL.md", "/skills/agentrun-create/{...path}"] },
  { name: "page", paths: ["/", "/assets/{...path}", "/artifact-frame.html", ...CONSOLE_MOVED, "/share/{...path}"] },
  { name: "observations", paths: ["/api/v2/control", "/api/v2/control/{...path}"] },
  { name: "fileContent", paths: ["/v2/files/{file_id}/content"] },
  { name: "live", paths: ["/v2/runs/{run_id}/computer/live/{...path}", "/v2/runs/{run_id}/browser/live/{...path}"] },
];

/** The pre-route paths the served document leaves out, each with why. Every other pre-route path is an operation of it. */
export const UNPUBLISHED: Readonly<Record<string, string>> = {
  "/r/{...path}": "The share host's own addresses (agentrun-serve --share-host), a separate server mode with no /v2; the serve README's share host section documents them.",
  "/v2/setup": "The owner's first sign-up, from the console's setup page or the server's own token once; not an API a client calls.",
  "/v2/setup/import": "What setup offers to import, read by the console's setup page before the owner exists.",
  "/v2/setup/code": "The setup code's check, by the console's setup page before the owner exists.",
  "/v2/auth/{...path}": "The owner's password sign-in, sign-out and session, for the console's own origin; GET /auth/session alone is in the document, as the console reads it.",
  "/llms.txt": "Plain text at the server's root, the API in brief for a coding agent; not under /v2.",
  "/skills/agentrun-create/{...path}": "The shared creation skill and its manifest-listed files from this server build, for coding agents; not under /v2.",
  "/skills/agentrun-serve/SKILL.md": "The serve skill's text at the server's root, for a coding agent; not under /v2.",
  "/": "The console's page, for a person's browser.",
  "/assets/{...path}": "The console's built assets, for its page.",
  "/artifact-frame.html": "The page a run's own HTML runs inside, framed by the console's page under its own policy (page.ts ARTIFACT_FRAME); not an API a client calls.",
  "/console": "An earlier console address: a redirect to /.",
  "/console/": "An earlier console address: a redirect to /.",
  "/setup": "An earlier console address: a redirect to /.",
  "/sign-in": "An earlier console address: a redirect to /.",
  "/share/{...path}": "A shared run's page in the console.",
  "/api/v2/control": "The source connector's control protocol (observation/http.ts), versioned with the connector, not part of /v2.",
  "/api/v2/control/{...path}": "The source connector's control protocol (observation/http.ts), versioned with the connector, not part of /v2.",
  "/v2/files/{file_id}/content": "A ready upload's bytes, for a server token alone (file-content.ts): the backend in front of the server reads a run's files before it admits the run. Not an API a client calls; a client reads what a run wrote under /runs/{run_id}/files.",
  "/v2/runs/{run_id}/computer/live/{...path}": "A run's live computer view, proxied for the console's viewer behind the session GET /runs/{run_id}/computer opens.",
  "/v2/runs/{run_id}/browser/live/{...path}": "A run's live browser view, proxied for the console's viewer behind the session GET /runs/{run_id}/browser opens.",
};

/** A pre-route path as a pattern over a raw path: `{name}` one segment, `{...name}` the rest (empty or more). */
export function pathPattern(path: string): RegExp {
  const source = path
    .split(/(\{\.\.\.[A-Za-z_]+\}|\{[A-Za-z_]+\})/)
    .map((part) => (part.startsWith("{...") ? ".*" : part.startsWith("{") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
}

const MATCHERS = PRE_ROUTES.map(({ name, paths }) => ({ name, patterns: paths.map(pathPattern), paths }));

/** The pre-route whose paths take `raw` (the path as sent), or undefined: the route table's, or nobody's. */
export function preRouteOf(raw: string): PreRouteName | undefined {
  return MATCHERS.find(({ patterns }) => patterns.some((pattern) => pattern.test(raw)))?.name;
}

/** The PRE_ROUTES path that takes `raw`, as written there (`/v2/files/{file_id}/content`), or undefined. */
export function preRouteTemplate(raw: string): string | undefined {
  for (const { patterns, paths } of MATCHERS) {
    const at = patterns.findIndex((pattern) => pattern.test(raw));
    if (at >= 0) return paths[at];
  }
  return undefined;
}
