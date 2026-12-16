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
const { volumeOwnerOf } = await import("../dist/workspace/computer-for-claim.js");
const { ownedVolumes, providerVolumeName } = await import("../dist/volume-owner.js");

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
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:tenant-one";
const W2 = "org:tenant-two";

/** One request in `workspace` (unscoped with the operator token when undefined): its status and parsed body. `raw` sends a buffer as it is. */
async function send(server, method, path, workspace, body, { raw } = {}) {
  const headers = workspace === undefined ? { authorization: `Bearer ${OPERATOR}` } : { authorization: `Bearer ${SCOPED}`, "agentrun-workspace": workspace };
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

/** An API-only server with scoped and operator tokens, its claims through `seam`. */
const scopedHeldServer = (t, seam) => serve(t, { apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"], mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });

test("a held computer's claim, as the runner makes it, mounts its volumes as its run's workspace's: two workspaces' starts share one held agent, and each names its own volume at the provider, the one its own delete deletes", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const claimed = [];
  const claimOf = seam.computerForClaim;
  // The runner's own claim (adapter-run-spec.ts): its launch carries the run's agent, and the store is the server's.
  seam.computerForClaim = async (launch, store) => {
    claimed.push({ runId: launch.runId, agentId: launch.agentId, owner: await volumeOwnerOf(launch, store) });
    return claimOf(launch, store);
  };
  const server = await scopedHeldServer(t, seam);
  const one = await send(server, "POST", "/v2/computers/held", W1, { kind: "desktop" });
  const two = await send(server, "POST", "/v2/computers/held", W2, { kind: "desktop" });
  assert.equal(one.status, 201, one.text);
  assert.equal(two.status, 201, two.text);
  const of = (id) => claimed.find((each) => each.runId === id);
  const [a, b] = [of(one.body.id), of(two.body.id)];
  assert.ok(a && b, `each start's run was claimed: ${JSON.stringify(claimed)}`);
  assert.equal(typeof a.agentId, "string", "the claim carries the run's agent");
  assert.equal(a.agentId, b.agentId, "one held agent for both workspaces' computers of a kind and provider");
  assert.deepEqual([a.owner, b.owner], [W1, W2], "each claim's volumes are its run's workspace's, never the shared agent's (none)");
  const mounted = (owner) => ownedVolumes({ "/data": "cache" }, owner)["/data"];
  assert.notEqual(mounted(a.owner), mounted(b.owner), "two workspaces naming one volume mount two at the provider");
  assert.equal(mounted(a.owner), providerVolumeName(W1, "cache"), "W1's mount is the volume W1's delete deletes (computers-held.ts deleteVolumeAnswer)");
  assert.notEqual(mounted(a.owner), providerVolumeName(W2, "cache"), "never W2's");
  assert.notEqual(mounted(b.owner), providerVolumeName(null, "cache"), "and never the server's own");
  for (const [workspace, id] of [[W1, one.body.id], [W2, two.body.id]]) await send(server, "DELETE", `/v2/computers/held/${id}`, workspace);
});

test("held starts in W2 and unscoped refuse a held agent that belongs to W1", { timeout: 240_000 }, async (t) => {
  const server = await scopedHeldServer(t, claimSeam(await scratch(t)));
  const { agents, runs } = server.store;
  const start = (workspace) => send(server, "POST", "/v2/computers/held", workspace, { kind: "desktop", provider: "faux-desktop" });
  const first = await start();
  assert.equal(first.status, 201, first.text);
  const id = first.body.id;
  const released = await send(server, "DELETE", `/v2/computers/held/${id}`);
  assert.equal(released.status, 200, released.text);

  // A backfill took the shared reference for W1. Neither caller may start another run on that agent.
  const agent = await agents.byExternal("computers:held:desktop-faux-desktop");
  assert.equal(agent.id, (await runs.get(id)).agentId);
  assert.equal(await agents.workspace(agent.id), null);
  assert.equal(await agents.adoptWorkspace(agent.id, W1), W1);
  for (const workspace of [W2, undefined]) {
    const refused = await start(workspace);
    assert.equal(refused.status, 404, refused.text);
    assert.equal(refused.body.error.code, "not_found");
    for (const word of [W1, agent.id, agent.currentRevision, id]) assert.ok(!refused.text.includes(word), refused.text);
    assert.deepEqual((await runs.list({ agentId: agent.id })).map((run) => run.id), [id]);
  }
});

test("in a workspace, a held start takes only a provider of the server's held list: an operator's paired computer or any other name is refused in words, nothing claimed and no run made", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const server = await scopedHeldServer(t, seam);
  for (const provider of ["cmp-desk", "no-such-provider"]) {
    const refused = await send(server, "POST", "/v2/computers/held", W1, { kind: "desktop", provider });
    assert.deepEqual([refused.status, refused.body?.error?.code, refused.body?.error?.fields?.[0]?.field, refused.body?.error?.fields?.[0]?.reason], [422, "input_invalid", "provider", "not_an_option"], `${provider}: ${refused.text}`);
    assert.match(refused.body.error.fields[0].message, new RegExp(`${provider} is not one of this server's providers`));
  }
  assert.deepEqual(seam.opened, {}, "nothing claimed");
  assert.deepEqual((await send(server, "GET", "/v2/runs", W1)).body.runs, [], "no run made");
  // A provider of the list, named, starts as before.
  const named = await send(server, "POST", "/v2/computers/held", W1, { kind: "desktop", provider: "faux-desktop" });
  assert.deepEqual([named.status, named.body.provider], [201, "faux-desktop"], named.text);
  await send(server, "DELETE", `/v2/computers/held/${named.body.id}`, W1);
});
