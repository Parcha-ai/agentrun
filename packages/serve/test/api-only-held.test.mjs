// The held computers on an API-only server (AGENTRUN_API_ONLY=1), the way a backend in front of it serves them to its
// tenants: its server token and the AgentRun-Workspace header on every request (workspace-scope.ts). Each held-computer
// route is served there, and each one keeps a workspace to its own computers: another workspace's computer answers the
// same 404 an id no computer has gets, its lists hold none of it, and nothing of it is touched. The settings routes that
// save or test a provider's keys, and the MCP endpoint, stay refused: the keys are the operator's.
//
// The computers are --faux's desktops, claimed through the runner's seam (computers-held-fixture.mjs), so nothing is
// rented and no vendor key is read.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { tarOf } from "@parcha/agentrun-computer";
import { claimSeam, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve } from "./support.mjs";

const { API_ONLY_ROUTES, WORKSPACE_ROUTES, servedApiOnly, servedScoped } = await import("../dist/api-only.js");
const { HELD_OPERATIONS } = await import("../dist/computers-held.js");
const { ROUTES } = await import("../dist/server.js");

/** Every held-computer operation: HELD_OPERATIONS and the four server.ts answers after heldRunOf. */
const HELD = [...HELD_OPERATIONS, "callHeldComputer", "execHeldComputer", "pushHeldComputer", "openHeldComputerPort"];
/** Each one's method and a path of its, with `{id}` for a computer's id. */
const PATHS = {
  listComputerProviders: ["GET", "/v2/computers/providers"],
  startHeldComputer: ["POST", "/v2/computers/held"],
  listHeldComputers: ["GET", "/v2/computers/held"],
  getHeldComputer: ["GET", "/v2/computers/held/{id}"],
  releaseHeldComputer: ["DELETE", "/v2/computers/held/{id}"],
  callHeldComputer: ["POST", "/v2/computers/held/{id}/call"],
  execHeldComputer: ["POST", "/v2/computers/held/{id}/exec"],
  getHeldComputerExec: ["GET", "/v2/computers/held/{id}/exec/p1"],
  pushHeldComputer: ["POST", "/v2/computers/held/{id}/push"],
  openHeldComputerPort: ["POST", "/v2/computers/held/{id}/ports"],
  listComputerVolumes: ["GET", "/v2/computers/volumes"],
  deleteComputerVolume: ["DELETE", "/v2/computers/volumes/cache"],
};
/** What stays refused on an API-only server, scoped or not: a provider's keys saved, tested or their choices read (the
 *  operator's keys), and the MCP endpoint. */
const KEPT_OUT = [["PUT", "/v2/computers/modal/keys"], ["POST", "/v2/computers/modal/test"], ["GET", "/v2/computers/modal/choices"], ["POST", "/v2/mcp"]];

test("an API-only server serves every held-computer operation, to its token and to a request in a workspace; a provider's keys and the MCP endpoint stay refused", () => {
  assert.deepEqual(Object.keys(PATHS).sort(), [...HELD].sort(), "the table names each operation");
  for (const name of HELD) {
    assert.ok(API_ONLY_ROUTES.has(name), `${name} is in API_ONLY_ROUTES`);
    assert.ok(WORKSPACE_ROUTES.has(name), `${name} is in WORKSPACE_ROUTES`);
    const [method, path] = PATHS[name];
    const raw = path.replace("{id}", "run_1");
    assert.equal(servedApiOnly(ROUTES, method, raw), true, `${method} ${raw} served API-only`);
    assert.equal(servedScoped(ROUTES, method, raw), "served", `${method} ${raw} served in a workspace`);
  }
  for (const [method, raw] of KEPT_OUT) {
    assert.equal(servedApiOnly(ROUTES, method, raw), false, `${method} ${raw} refused API-only`);
    assert.notEqual(servedScoped(ROUTES, method, raw), "served", `${method} ${raw} refused in a workspace`);
  }
});

const SCOPED = randomBytes(24).toString("hex");
const W1 = "org:tenant-one";
const W2 = "org:tenant-two";

/** One request with the scoped token, in `workspace`: its status and parsed body. `raw` sends a buffer as it is. */
async function send(server, method, path, workspace, body, { raw } = {}) {
  const headers = { authorization: `Bearer ${SCOPED}`, "agentrun-workspace": workspace };
  if (body !== undefined) headers["content-type"] = raw ? "application/x-tar" : "application/json";
  const res = await fetch(`${server.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body: json };
}

/** The words an API-only server refuses an address it does not serve in (apiOnlyRefusal). */
const REFUSED = /serves the run API only/;

test("on an API-only server, a workspace starts, calls, lists, reads and lets go its own held computer; another workspace's reads as one no computer has, and nothing of it is touched", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const server = await serve(t, { apiOnly: true, tokens: [{ id: "v2", token: SCOPED }], workspaceTokens: ["v2"], mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const inW1 = (method, path, body, options) => send(server, method, path, W1, body, options);
  const inW2 = (method, path, body, options) => send(server, method, path, W2, body, options);

  const providers = await inW1("GET", "/v2/computers/providers?kind=desktop");
  assert.equal(providers.status, 200, providers.text);
  assert.deepEqual(providers.body.picks.map((one) => one.provider), ["faux-dial", "faux-desktop"]);

  const started = await inW1("POST", "/v2/computers/held", { kind: "desktop", hold_minutes: 5 });
  assert.equal(started.status, 201, started.text);
  const id = started.body.id;
  const ran = await inW1("POST", `/v2/computers/held/${id}/call`, { method: "exec.run", params: { argv: ["true"], timeoutMs: 5_000 } });
  assert.equal(ran.status, 200, ran.text);
  assert.deepEqual((await inW1("GET", "/v2/computers/held")).body.computers.map((one) => one.id), [id], "W1 lists its own");
  assert.equal((await inW1("GET", `/v2/computers/held/${id}`)).status, 200);

  // W2: every route on W1's computer is the 404 an id no computer has gets, never the profile's refusal, and lists none.
  const calls = () => seam.boxes[0].calls.length;
  const before = calls();
  const tar = tarOf([{ name: "a.txt", type: "file", mode: 0o644, body: Buffer.from("hi") }]);
  for (const [method, path, body, options] of [
    ["GET", `/v2/computers/held/${id}`], ["DELETE", `/v2/computers/held/${id}`],
    ["POST", `/v2/computers/held/${id}/call`, { method: "ping" }], ["POST", `/v2/computers/held/${id}/exec`, { argv: ["true"] }],
    ["GET", `/v2/computers/held/${id}/exec/p1`], ["POST", `/v2/computers/held/${id}/push`, tar, { raw: true }],
    ["POST", `/v2/computers/held/${id}/ports`, { port: 8080 }],
  ]) {
    const theirs = await inW2(method, path, body, options);
    assert.deepEqual([theirs.status, theirs.body?.error?.code], [404, "not_found"], `${method} ${path} in W2: ${theirs.text}`);
    assert.doesNotMatch(theirs.text, REFUSED, `${method} ${path} in W2 is served, then not found`);
  }
  assert.equal(calls(), before, "nothing reached W1's computer");
  assert.deepEqual((await inW2("GET", "/v2/computers/held")).body.computers, [], "W2 lists none of W1's");
  const volumes = await inW2("GET", "/v2/computers/volumes");
  assert.deepEqual([volumes.status, volumes.body.volumes], [200, []], volumes.text);
  const noVolume = await inW2("DELETE", "/v2/computers/volumes/cache");
  assert.deepEqual([noVolume.status, noVolume.body?.error?.code], [404, "not_found"], noVolume.text);
  assert.doesNotMatch(noVolume.text, REFUSED);

  const still = await inW1("GET", `/v2/computers/held/${id}`);
  assert.deepEqual([still.status, still.body.state], [200, "waiting"], `W1's computer is still held: ${still.text}`);
  const released = await inW1("DELETE", `/v2/computers/held/${id}`);
  assert.deepEqual([released.status, released.body.released], [200, true], released.text);

  // A provider's keys and the MCP endpoint stay refused in a workspace.
  for (const [method, path] of KEPT_OUT) {
    const refused = await inW1(method, path, method === "GET" ? undefined : {});
    assert.notEqual(refused.status, 200, `${method} ${path}: ${refused.text}`);
  }
});
