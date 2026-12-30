// GET /computers/held?lookup_only=<key>: the run made under a start's request key, read without moving the start on.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { claimSeam, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve } from "./support.mjs";

const { heldComputersRoute, KEY_SPACE, COMPUTER_LABEL, WALK } = await import("../dist/computers-held.js");
const { inWorkspace } = await import("../dist/workspace-scope.js");

test("a request key answers its one computer while up and after release, and nothing of another workspace's", async (t) => {
  const token = randomBytes(24).toString("hex");
  const seam = claimSeam(await scratch(t));
  const server = await serve(t, { apiOnly: true, tokens: [{ id: "scoped", token }], workspaceTokens: ["scoped"], mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const key = "request/one?+&";
  const request = (workspace) => async (method, suffix, body) => {
    const headers = { authorization: `Bearer ${token}`, "agentrun-workspace": workspace, "content-type": "application/json", ...(body ? { "idempotency-key": key } : {}) };
    const response = await fetch(`${server.url}/v2/computers/held${suffix}`, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const a = request("org:one");
  const b = request("org:two");
  const lookup = "?lookup_only=" + encodeURIComponent(key);
  const none = (answer) => {
    const { request_id, ...error } = answer.body.error;
    assert.equal(typeof request_id, "string");
    return { status: answer.status, error };
  };
  const unknown = none(await a("GET", lookup));
  assert.deepEqual(unknown, { status: 404, error: { code: "not_found", message: "no held computer was started under this key", retryable: false, details: { reason: "no_start_under_key" } } });
  assert.deepEqual(seam.opened, {});
  const made = await a("POST", "", { kind: "desktop", provider: "faux-desktop" });
  assert.equal(made.status, 201, JSON.stringify(made));
  const match = { status: 200, body: { computers: [], id: made.body.id } };
  assert.deepEqual(await a("GET", lookup), match);
  assert.deepEqual(none(await b("GET", lookup)), unknown);
  assert.deepEqual(seam.released, []);
  // Without the parameter: the list, as ever, with no id beside it.
  const listed = await a("GET", "");
  assert.equal(listed.status, 200);
  assert.deepEqual(Object.keys(listed.body), ["computers"]);
  assert.deepEqual(listed.body.computers.map((one) => [one.id, one.state]), [[made.body.id, "waiting"]]);
  assert.deepEqual(await b("GET", ""), { status: 200, body: { computers: [] } });
  assert.equal((await a("DELETE", "/" + made.body.id)).body.released, true);
  assert.deepEqual(await a("GET", lookup), match);
  assert.deepEqual(none(await b("GET", lookup)), unknown);
  const other = await b("POST", "", { kind: "desktop", provider: "faux-desktop" });
  assert.equal(other.status, 201, JSON.stringify(other));
  assert.notEqual(other.body.id, made.body.id);
  assert.deepEqual(await b("GET", lookup), { status: 200, body: { computers: [], id: other.body.id } });
  assert.deepEqual(await a("GET", lookup), match);
  assert.equal((await b("DELETE", "/" + other.body.id)).body.released, true);
  // Its run deleted, a lookup by the key still says a computer was started under it; the other workspace's key says what it did.
  const purged = await fetch(`${server.url}/v2/runs/${made.body.id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "agentrun-workspace": "org:one" } });
  assert.equal(purged.status, 204);
  const deleted = none(await a("GET", lookup));
  assert.deepEqual([deleted.status, deleted.error.code, deleted.error.details], [404, "not_found", { reason: "run_deleted", id: made.body.id }]);
  assert.deepEqual(await b("GET", lookup), { status: 200, body: { computers: [], id: other.body.id } });
  assert.deepEqual(seam.opened, { "faux-desktop": 2 });
  assert.deepEqual(seam.released, [made.body.id, other.body.id]);
  // The key used again makes another computer. The lookup still names the first one, while the later is up and once it is deleted too.
  const later = await a("POST", "", { kind: "desktop", provider: "faux-desktop" });
  assert.equal(later.status, 201, JSON.stringify(later));
  assert.notEqual(later.body.id, made.body.id);
  assert.deepEqual(none(await a("GET", lookup)), deleted);
  assert.equal((await a("DELETE", "/" + later.body.id)).body.released, true);
  assert.equal((await fetch(`${server.url}/v2/runs/${later.body.id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "agentrun-workspace": "org:one" } })).status, 204);
  assert.deepEqual(none(await a("GET", lookup)), deleted);
});

const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
const route = (call, query = "lookup_only=request", mark = async () => undefined) => inWorkspace("org:one", () =>
  heldComputersRoute("listHeldComputers", call, { walks: { get: mark } }, { query: new URLSearchParams(query) }));

test("lookup of a start still waiting for a runner neither advances its walk nor starts a replacement", async () => {
  const seen = [];
  const result = await route(async (ask) => {
    seen.push(ask);
    if (ask.method === "POST") {
      assert.deepEqual(ask.headers, { "idempotency-key": KEY_SPACE + "request", "agentrun-replay-only": "true" });
      assert.deepEqual(ask.body, {});
      return answer(200, { run_id: "first" });
    }
    return answer(200, { run_id: "first", status: "queued", labels: { [COMPUTER_LABEL.key]: COMPUTER_LABEL.value, [WALK.first]: "first" }, computer: { held: { state: "starting", agent: false } } });
  });
  assert.deepEqual(seen.map((request) => [request.method, request.path]), [["POST", "/runs"], ["GET", "/runs/first"]]);
  assert.deepEqual(result.body, { computers: [], id: "first" });
});

test("lookup never answers a normal agent's ID, and passes an in-progress replay through without retrying", async () => {
  // Something is under the key, so this is not the 404 that says no start was made.
  await assert.rejects(route(async () => answer(200, { run_id: "other", status: "running" })), (error) => error.code === "not_found" && error.extra.details === undefined);
  const busy = answer(409, { error: { code: "idempotency_in_progress" } });
  assert.deepEqual(await route(async () => busy), { status: 409, body: { error: { code: "idempotency_in_progress" } } });
  for (const query of ["lookup_only=", "lookup_only=a&lookup_only=b", "name=a&lookup_only=b", "lookup_only=%0A", "lookup_only=a%20", "lookup_only=%20a", "lookup_only=" + "x".repeat(201)]) {
    await assert.rejects(route(async () => assert.fail("no dispatch for a malformed lookup"), query), { code: "input_invalid" });
  }
});

test("lookup is a workspace's alone: a server's own token gets 422 and no list", async () => {
  await assert.rejects(heldComputersRoute("listHeldComputers", async () => assert.fail("no dispatch"), {}, { query: new URLSearchParams("lookup_only=request") }), { code: "input_invalid" });
});

test("a run deleted while it is looked up answers run_deleted, purged or removed", async () => {
  const gone = (status, mark) => route(async (ask) => (ask.method === "POST" ? answer(200, { run_id: "first" }) : answer(status, { error: { code: status === 410 ? "gone" : "not_found" } })), undefined, async () => mark);
  const deleted = (error) => {
    assert.deepEqual([error.code, error.extra.details], ["not_found", { reason: "run_deleted", id: "first" }]);
    return true;
  };
  for (const status of [404, 410]) for (const mark of [undefined, { run: "first" }]) await assert.rejects(gone(status, mark), deleted);
  // The delete lands after the run's read: the mark, read last, is what stands. A failed read is not a deleted run.
  await assert.rejects(gone(200, { run: "first" }), deleted);
  assert.equal((await gone(503, undefined)).status, 503);
  // A later start still at work under the key does not hide the first run's deletion.
  await assert.rejects(route(async () => answer(409, { error: { code: "idempotency_in_progress" } }), undefined, async () => ({ run: "first" })), deleted);
});
// Played once more on this commit.
