import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, serve } from "./support.mjs";

const requestId = "owner-page";
const writeRefusal = "this write must come from this server's page";

function response(reply, status, body) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.text, JSON.stringify(body));
}

function refused(reply, status, code, message) {
  response(reply, status, { error: { code, message, retryable: false, request_id: requestId } });
  assert.equal(reply.headers["set-cookie"], undefined);
}

async function fixture(t) {
  const server = await serve(t, { accounts: true, runner: false, openSetup: false });
  const { origin, hash } = new URL(server.setupUrl);
  const code = new URLSearchParams(hash.slice(1)).get("code");
  assert.ok(code);
  const password = randomUUID();
  const setup = { password, code };

  const get = (path, headers) => call(server.port, { path, headers: { "x-request-id": requestId, ...headers } });
  const post = (path, body, headers) => call(server.port, {
    method: "POST", path, body,
    headers: { "content-type": "application/json", "x-request-id": requestId, origin, ...headers },
  });

  async function session(cookie) {
    const reply = await get("/v2/auth/session", { cookie });
    assert.equal(reply.status, 200, reply.text);
    return reply.json;
  }

  async function beforeSetup() {
    const state = await session();
    assert.equal(state.password_set, false);
    assert.equal(state.signed_in, false);
    assert.equal(state.setup_code, true);
  }

  async function signedIn(cookie) {
    const state = await session(cookie);
    assert.equal(state.password_set, true);
    return state.signed_in;
  }

  async function browser(reply, status) {
    response(reply, status, { signed_in: true });
    const cookie = cookieOf(reply);
    assert.ok(cookie);
    assert.equal(await signedIn(cookie), true);
    return cookie;
  }
  const setOwner = async (page = origin) => browser(await post("/v2/setup", setup, { origin: page }), 201);
  const signIn = async (page = origin) => browser(await post("/v2/auth/sign-in", { password }, { origin: page }), 200);
  return { origin, setup, password, get, post, beforeSetup, signedIn, setOwner, signIn };
}

test("setup without a Bearer refuses a null Origin before setting the owner", async (t) => {
  const { post, setup, beforeSetup } = await fixture(t);
  refused(await post("/v2/setup", setup, { origin: "null" }), 403, "forbidden", writeRefusal);
  await beforeSetup();
});

test("sign-in refuses a null Origin even with the correct password", async (t) => {
  const { post, setOwner, password, signedIn } = await fixture(t);
  const browser = await setOwner();
  refused(await post("/v2/auth/sign-in", { password }, { origin: "null" }), 403, "forbidden", writeRefusal);
  assert.equal(await signedIn(), false);
  assert.equal(await signedIn(browser), true);
});

for (const action of ["sign-out", "sign-out-everywhere"]) {
  test(action + " refuses a null Origin and keeps both browsers signed in", async (t) => {
    const { post, setOwner, signIn, signedIn } = await fixture(t);
    const first = await setOwner();
    const second = await signIn();
    refused(await post("/v2/auth/" + action, {}, { origin: "null", cookie: first }), 403, "forbidden", writeRefusal);
    assert.equal(await signedIn(first), true);
    assert.equal(await signedIn(second), true);
  });
}

test("page writes accept the server's own Origin with an uppercase scheme", async (t) => {
  const { origin, post, setOwner, signIn, signedIn } = await fixture(t);
  const upper = origin.toUpperCase();
  assert.notEqual(upper, origin);
  const first = await setOwner(upper);
  const second = await signIn(upper);
  response(await post("/v2/auth/sign-out", {}, { origin: upper, cookie: first }), 200, { signed_out: true });
  assert.equal(await signedIn(first), false);
  assert.equal(await signedIn(second), true);
  const third = await signIn(upper);
  response(await post("/v2/auth/sign-out-everywhere", {}, { origin: upper, cookie: second }), 200, { signed_out: true });
  assert.equal(await signedIn(second), false);
  assert.equal(await signedIn(third), false);
});

for (const site of ["same-site", "SAME-ORIGIN"]) {
  test("the setup import read refuses Sec-Fetch-Site " + site + " before setup", async (t) => {
    const { origin, get, beforeSetup } = await fixture(t);
    const read = (headers) => get("/v2/setup/import", headers);
    refused(await read({ "sec-fetch-site": site }), 403, "forbidden", "this read must come from this server's page");
    // A code-required setup has no import offer. The page check still runs first.
    for (const headers of [{ "sec-fetch-site": "same-origin" }, { origin }]) {
      const reply = await read(headers);
      response(reply, 200, { offer: false });
      assert.equal(reply.headers["set-cookie"], undefined);
    }
    await beforeSetup();
  });
}

test("setup refuses an unrelated Bearer and the original setup code still works", async (t) => {
  const { post, password, beforeSetup, setOwner } = await fixture(t);
  const reply = await post("/v2/setup", { password }, { authorization: "Bearer " + randomUUID() });
  refused(reply, 401, "unauthenticated", "the Bearer here is the server's token, or none");
  assert.equal(reply.headers["www-authenticate"], "Bearer");
  await beforeSetup();
  await setOwner();
});
