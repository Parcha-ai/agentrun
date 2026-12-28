// Routes without sign-in are listed: every route asks for this server's sign-in, or is on the list below with the reason
// it does not. A new route that is on neither fails here, and so does a line whose route now asks for the sign-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PRE_ROUTES } from "../dist/pre-routes.js";
import { ROUTES } from "../dist/server.js";
import { call, serve } from "./support.mjs";

/** Answers anyone. */
const PUBLIC = {
  getLive: "liveness, for a platform's check",
  getHealth: "health, for a platform's check",
  getCapabilities: "what this server offers",
  getOpenapi: "the API's document",
  getAuthSession: "whether this browser is signed in, read by the console before it is",
  mcpOAuthClient: "this server's client metadata, read by an authorization server",
};

/** A browser or a device on its way back into a sign-in or pairing that was started here. */
const RETURNS = {
  mcpOAuthCallback: "an authorization server's redirect, tied to the browser that started it",
  gitHubCallback: "GitHub's redirect, tied to the browser that started it",
  gitHubInstalled: "GitHub's redirect after an install",
  pairComputer: "a one-use pairing code",
  registerRemoteConnector: "a one-use connection code",
};

/** Takes a credential of its own, never the server's token. */
const OWN_CREDENTIAL = {
  receiveHook: "the trigger's signature",
  receiveBoardEvent: "the paired device's token",
  getComputerDaemon: "the hosted machine's token",
  callMcp: "the server's token, refused in JSON-RPC",
  importRemoteTarget: "the connector's token",
  importRemoteHistory: "the connector's token",
  grantSourceSync: "the connector's token",
  publishSourceSync: "the connector's token",
  sourceSyncFailure: "the connector's token",
  pollRemoteConnector: "the connector's token",
  remoteCommandEvents: "the connector's token",
  completeRemoteCommand: "the connector's token",
  startCliLearningRun: "the learning connection's token",
  getCliLearningRun: "the run's token",
  cliLearningEvents: "the run's token",
  completeCliLearningRun: "the run's token",
  getSdkRun: "the run's token",
  sdkRunEvents: "the run's token",
  completeSdkRun: "the run's token",
};

/** A credential of its own on an API-only server; every other server asks for its sign-in first. */
const API_ONLY = {
  pairEmbeddedDevice: "a one-use pairing code",
  receiveEmbeddedEvent: "the paired device's token",
};

/** The addresses answered before the route table (pre-routes.ts), and what each asks for. */
const EARLY = {
  share: "the share link's own token, on the share host",
  owner: "the setup code or the owner's password, from this server's page",
  mcp: "the server's token",
  llms: "nothing: the API in brief",
  skill: "nothing: the published skills",
  page: "nothing: the console's page and assets",
  observations: "the connector's token",
  fileContent: "a server token",
  live: "the owner's session",
};

const LISTED = { ...PUBLIC, ...RETURNS, ...OWN_CREDENTIAL };

/** A path the route's pattern takes, each parameter `x`. */
function pathOf({ name, pattern }) {
  const path = pattern.source
    .replace(/^\^|\$$/g, "")
    .replace(/\\([/.])/g, "$1")
    .replace(/\(\?:.*\)\?$/, "")
    .replace(/\((?:\[\^\/\]|\.)[+*]\)/g, "x");
  assert.match(path, pattern, `no sample path for ${name}: teach pathOf its pattern`);
  return path;
}

/** A request to the route, with an empty JSON body where its method carries one. */
function request(port, route, headers = {}) {
  const { method } = route;
  const bodied = method !== "GET" && method !== "DELETE";
  return call(port, { method, path: "/v2" + pathOf(route), headers: { ...headers, ...(bodied ? { "content-type": "application/json" } : {}) }, ...(bodied ? { body: "{}" } : {}) });
}

/** Whether the answer is the refusal every signed-in route gives, or an API-only server's for a route it does not serve. */
const refused = ({ status, json }) =>
  (status === 401 && json?.error?.message?.startsWith("this route needs Authorization: Bearer")) ||
  (status === 404 && json?.error?.message?.startsWith("this server serves the run API only"));

for (const [mode, options] of [["a server", {}], ["a server with accounts", { accounts: true }], ["an API-only server", { apiOnly: true }]]) {
  test(`every route of ${mode} asks for a sign-in or is listed`, async (t) => {
    const { port } = await serve(t, { runner: false, ...options });
    const open = await Promise.all(ROUTES.map(async (route) => (refused(await request(port, route)) ? [] : [route.name])));
    const listed = options.apiOnly ? { ...LISTED, ...API_ONLY } : LISTED;
    const unlisted = open.flat().filter((name) => !Object.hasOwn(listed, name));
    assert.deepEqual(unlisted, [], "a route answers without a sign-in: ask for one before it, or list it above with the reason");
    // An API-only server serves fewer routes, so only the others can show a line that is no longer needed.
    if (!options.apiOnly) assert.deepEqual(open.flat().sort(), Object.keys(listed).sort(), "a listed route now asks for a sign-in: take its line out");
  });
}

/** No credential, one of no known shape, and one of each shape the routes above take, given to nobody. */
const MADE_UP = [undefined, "made-up", "art_made-up", "ar_connector_made-up", "ar_cli_made-up", "ar_cli_run_made-up", "ar_sdk_made-up"];

test("every route with a credential of its own refuses a missing and a made-up one", async (t) => {
  const { port } = await serve(t, { runner: false });
  const routes = ROUTES.filter(({ name }) => Object.hasOwn(OWN_CREDENTIAL, name));
  assert.deepEqual([...new Set(routes.map(({ name }) => name))].sort(), Object.keys(OWN_CREDENTIAL).sort());
  const answers = await Promise.all(routes.flatMap((route) => MADE_UP.map(async (credential) => {
    const { status } = await request(port, route, credential === undefined ? {} : { authorization: `Bearer ${credential}` });
    return status === 401 ? [] : [`${route.name} with ${credential ?? "no credential"}: ${status}`];
  })));
  assert.deepEqual(answers.flat(), []);
});

test("every address answered before the route table is listed", () => {
  assert.deepEqual(PRE_ROUTES.map(({ name }) => name).sort(), Object.keys(EARLY).sort());
});
