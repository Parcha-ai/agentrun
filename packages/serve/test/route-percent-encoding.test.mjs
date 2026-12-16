import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, serve } from "./support.mjs";

const malformed = ["%", "%zz", "%E0%A4"];
const words = "the path is not percent-encoded right";
const requestId = "path-contract";

async function fixture(t) {
  const { port, token, store } = await serve(t, { runner: false, accounts: true, openSetup: true });
  const headers = { origin: "http://127.0.0.1:" + port, "content-type": "application/json", "x-request-id": requestId };
  const setup = await call(port, { method: "POST", path: "/v2/setup", headers, body: { password: randomUUID() } });
  assert.equal(setup.status, 201);
  const owner = { cookie: cookieOf(setup) };

  async function check(method, path, status, code, message = words, auth = owner, payload) {
    const reply = await call(port, { method, path: "/v2" + path, headers: { ...headers, ...auth }, body: payload });
    const at = method + " " + path;
    assert.equal(reply.status, status, at + " " + reply.text);
    assert.equal(reply.headers["x-request-id"], requestId, at);
    assert.equal(reply.headers["content-type"], "application/json", at);
    assert.equal(reply.headers["cache-control"], "no-store", at);
    const body = JSON.stringify({ error: { code, message, retryable: false, request_id: requestId } });
    assert.equal(reply.text, method === "HEAD" ? "" : body, at);
  }
  return { check, port, token, headers, store, owner };
}

async function existingRun(t) {
  const server = await fixture(t);
  const { store } = server;
  await store.agents.create({ id: "keeper", name: "Keeper" }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "keeper", revisionId: "rev" }, { body: { input: {}, title: "Sample", place: { mode: "runner" } } });
  return server;
}

test("a malformed disk file path has the same refusal on reads and writes", async (t) => {
  const { check } = await fixture(t);
  for (const part of malformed) {
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      await check(method, "/workspace/disk/files/desk/" + part, 400, "invalid_file_path");
    }
  }
});

test("a malformed ID is refused before looking up a run or agent", async (t) => {
  const { check } = await fixture(t);
  for (const part of malformed) {
    for (const prefix of ["/runs/", "/agents/"]) {
      for (const method of ["GET", "HEAD"]) await check(method, prefix + part, 400, "bad_request");
    }
  }
  await check("GET", "/runs/miss%69ng", 404, "not_found", "no run missing");
  await check("GET", "/agents/missing", 404, "not_found", "no agent missing");
});

test("a malformed process ID is refused before looking up the held computer", async (t) => {
  const { check } = await fixture(t);
  for (const part of malformed) {
    for (const method of ["GET", "HEAD"]) await check(method, "/computers/held/missing/exec/" + part, 400, "bad_request");
  }
});

test("a secret-write route checks the credential before refusing the name", async (t) => {
  const { check, port, token, headers } = await fixture(t);
  const path = "/settings/mcp-servers/%";
  const bearer = { authorization: "Bearer " + token };
  const save = (auth, body) => call(port, { method: "PUT", path: "/v2" + path, headers: { ...headers, ...auth }, body });
  assert.equal((await save({ authorization: "Bearer wrong" }, {})).status, 401);
  assert.equal((await save(bearer, { auth: { token: "fixture" } })).status, 403);
  await check("PUT", path, 400, "bad_request", words, bearer);
});

test("home and run files keep their path refusal after a valid ID", async (t) => {
  const { check } = await existingRun(t);
  const home = "/agents/keeper/home/files";
  for (const part of malformed) {
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      await check(method, home + "/" + part, 400, "invalid_file_path");
    }
    await check("GET", "/runs/run-1/files/" + part, 400, "invalid_file_path");
  }
});

test("revision skills check the agent before decoding the revision", async (t) => {
  const { check } = await existingRun(t);
  for (const part of malformed) {
    for (const method of ["GET", "HEAD"]) {
      await check(method, "/agents/keeper/revisions/" + part + "/skills", 400, "bad_request");
      await check(method, "/agents/gone/revisions/" + part + "/skills", 404, "not_found", "no agent gone");
    }
  }
  await check("GET", "/agents/keeper/revisions/miss%69ng/skills", 404, "not_found", "no such revision for this agent");
});

test("an approval checks the owner and decision before decoding the call ID", async (t) => {
  const { check, port, token, headers, owner } = await existingRun(t);
  for (const part of malformed) {
    const path = "/runs/run-1/approvals/" + part;
    const answer = (auth, body) => call(port, { method: "POST", path: "/v2" + path, headers: { ...headers, ...auth }, body });
    assert.equal((await answer({ authorization: "Bearer " + token }, { decision: "deny" })).status, 403);
    assert.equal((await answer(owner, {})).status, 422);
    await check("POST", path, 400, "bad_request", words, owner, { decision: "deny" });
  }
});
