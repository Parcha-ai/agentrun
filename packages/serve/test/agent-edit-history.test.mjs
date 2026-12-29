import assert from "node:assert/strict";
import { test } from "node:test";
import { commitAgent, getAgent } from "../dist/agents-store.js";
import { pinMonid } from "../dist/monid.js";
import fakeMonid, { KEY, LISTING } from "./fixtures/faux-monid.mjs";
import { agent, call, serve, withEnv } from "./support.mjs";

const plain = { instructions: "Answer.", tools: [] };
const tool = "monid:faux/person/enrich";
const grant = { instructions: "Answer.", tools: [tool] };

async function fixture(t, definition = plain) {
  const outbound = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected outbound fetch"); });
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  withEnv(t, { MONID_API_KEY: KEY });
  const { port, token, store } = await serve(t, {
    runner: false, fauxMonid: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname,
  });
  function send(method, path, body, headers) {
    return call(port, {
      method, path: "/v2/agents" + path, body,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "edit-history", ...headers },
    });
  }
  const created = await send("POST", "", agent("agenda", { name: "Day planner", ...definition }));
  assert.equal(created.status, 201, created.text);

  async function history() {
    const current = await send("GET", "/agenda");
    const list = await send("GET", "/agenda/revisions");
    assert.equal(current.status, 200, current.text);
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.next_cursor, null);
    const { revision, revisions } = current.json;
    assert.equal(current.headers.etag, '"' + revision + '"');
    assert.equal(revisions, list.json.revisions.length);
    const rows = list.json.revisions.map((r) => [r.revision, r.version, r.parent, r.current]);
    return { revision, etag: current.headers.etag, rows };
  }
  return {
    store, send, history, first: created.json.revision,
    edit: (body, headers) => send("PUT", "/agenda/definition", body, headers),
  };
}

test("saving an unchanged catalog grant keeps the current revision", async (t) => {
  const { edit, history, first } = await fixture(t, grant);
  const before = await history();
  assert.deepEqual(before.rows, [[first, 1, null, true]]);
  const saved = await edit({ definition: grant });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(await history(), before, "a checked catalog no-op writes no revision");
});

test("a no-op edit still refuses a version other than the current one", async (t) => {
  const { edit, history } = await fixture(t);
  const before = await history();
  const refused = await edit({ definition: { ...plain, version: 2 } });
  assert.equal(refused.status, 422, "a no-op must check the requested version");
  assert.equal(refused.text, String.raw`{"error":{"code":"input_invalid","message":"definition.version is 1 here: the number of the revision this definition leaves current","retryable":false,"request_id":"edit-history","fields":[{"field":"definition.version","reason":"not_an_option","message":"definition.version is 1 here: the number of the revision this definition leaves current","fix":"Send 1, or leave definition.version out.","example":1}]}}`);
  assert.deepEqual(await history(), before);
});

test("repeating a description writes no further revision", async (t) => {
  const { edit, history, first } = await fixture(t);
  const body = { definition: { ...plain, description: "Organizes the day." } };
  const changed = await edit(body);
  assert.equal(changed.status, 200, changed.text);
  const before = await history();
  assert.deepEqual(before.rows, [[changed.json.revision, 2, first, true], [first, 1, null, false]]);
  const repeated = await edit(body);
  assert.equal(repeated.status, 200, repeated.text);
  assert.deepEqual(await history(), before, "the same description is unchanged");
});

test("a bare version 2 after restoring version 1 makes version 3 with version 1 as parent", async (t) => {
  const { edit, history, first, send } = await fixture(t);
  const second = await edit({ definition: { ...plain, instructions: "Plan a day." } });
  assert.equal(second.status, 200, second.text);
  const restored = await send("POST", "/agenda/current", { revision: first });
  assert.equal(restored.status, 200, restored.text);
  const current = await history();
  assert.equal(current.revision, first);
  const third = await edit({ ...plain, instructions: "Plan a week.", version: 2 }, { "if-match": current.etag });
  assert.equal(third.status, 200, "check version 2 against the restored version 1");
  const after = await history();
  assert.equal(after.revision, third.json.revision);
  assert.deepEqual(after.rows, [
    [third.json.revision, 3, first, true],
    [second.json.revision, 2, first, false],
    [first, 1, null, false],
  ]);
});

test("a create after a refused edit gets the create example for a malformed name", async (t) => {
  const { edit, send, history } = await fixture(t);
  const before = await history();
  const body = { definition: { ...plain, name: 5 } };
  const edited = await edit(body);
  assert.equal(edited.status, 422);
  assert.equal(edited.text, String.raw`{"error":{"code":"input_invalid","message":"definition.name is not a non-empty string, e.g. \"Day planner\"","retryable":false,"request_id":"edit-history","fields":[{"field":"definition.name","reason":"wrong_type","message":"definition.name is not a non-empty string, e.g. \"Day planner\"","example":"Day planner"}]}}`);
  const created = await send("POST", "", body);
  assert.equal(created.status, 422);
  assert.equal(created.text, String.raw`{"error":{"code":"input_invalid","message":"definition.name is not a non-empty string, e.g. \"Due diligence\"","retryable":false,"request_id":"edit-history","fields":[{"field":"definition.name","reason":"wrong_type","message":"definition.name is not a non-empty string, e.g. \"Due diligence\"","example":"Due diligence"}]}}`, "create uses its own example");
  assert.deepEqual(await history(), before);
});

test("commitAgent: a changed Monid pin on an unchanged grant makes a new revision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const { store, history, first } = await fixture(t, grant);
  const endpoint = LISTING.find((item) => item.provider === "faux" && item.endpoint === "/person/enrich");
  const original = endpoint.price;
  // An ordinary HTTP save carries an unchanged grant's pin. Exercise the store decision
  // when the save check supplies a fresh pin for the same grant instead.
  const check = async (revision, on) => {
    assert.deepEqual(revision.body.tools, on.body.tools);
    const result = await pinMonid(revision.body.tools, { key: KEY, fetch: fakeMonid });
    assert.ok(result.pin);
    return { monidPin: result.pin };
  };
  try {
    endpoint.price = { ...original, amount: { ...original.amount, value: 0.007 } };
    t.mock.timers.tick(25 * 3_600_000);
    const read = await getAgent(store, "agenda");
    const saved = await commitAgent(store, read, { definition: grant }, { check });
    assert.equal(saved.revisions, 2, "the changed pin alone makes a revision");
    const after = await history();
    assert.deepEqual(after.rows, [[saved.revision.id, 2, first, true], [first, 1, null, false]]);
    const revisions = await store.agents.revisions("agenda");
    assert.deepEqual(revisions.map((r) => [r.id, r.monidPin[tool].usd]), [[first, 0.003], [saved.revision.id, 0.007]]);
    await assert.rejects(commitAgent(store, saved, { definition: { ...grant, version: 3 } }, { check }),
      { code: "input_invalid", status: 422 }, "a repeated pin still checks the version");
    assert.deepEqual(await history(), after);
  } finally {
    endpoint.price = original;
  }
});

test("a broken bare definition with a string version gives the version repair for a bare edit", async (t) => {
  const { edit, history } = await fixture(t);
  const before = await history();
  const refused = await edit({ ...plain, skills: ["missing"], version: "two" }, { "if-match": before.etag });
  assert.equal(refused.status, 422);
  assert.equal(refused.text, String.raw`{"error":{"code":"input_invalid","message":"definition.version is not a positive integer","retryable":false,"request_id":"edit-history","fields":[{"field":"definition.version","reason":"wrong_type","message":"definition.version is not a positive integer","fix":"Send a version greater than the current one."}]}}`, "the bare edit explains how to repair its version");
  assert.deepEqual(await history(), before);
});
