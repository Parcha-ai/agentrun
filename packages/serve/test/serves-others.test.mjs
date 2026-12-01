// Whether a server serves others is one rule (serves-others.ts), the union of its legs: the environment of the process
// deciding (API-only on or unreadable, a public URL), a server's own options (API-only, a public URL), a listener that is
// not loopback alone (decided on the addresses its name resolves to, every one of them loopback, never on how the name
// looks, and on the addresses it is bound to), more callers than its owner (two API tokens, a console API key, a store at
// a URL), a process started in the runner role, and a runner in a process of its own that can't prove what its server
// serves. Every row of the attack table
// (fixtures/serves-others-cases.mjs) answers as it expects. The server's own loopback checks read that rule's bind leg:
// a listener on a name that resolves past loopback, or on one that only looks like 127.x, gets no open setup and no
// secret write from the console, as any listener past loopback gets none.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { createServer } from "node:http";
import { test } from "node:test";
import { CASES } from "./fixtures/serves-others-cases.mjs";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

/** The module under test, or undefined before it exists (the red run). */
async function servesOthersModule() {
  try {
    return await import("../dist/serves-others.js");
  } catch {
    return undefined;
  }
}

/** A resolver that answers `addresses` for any name, as dns.lookup(name, { all: true }) does. */
const answers = (addresses) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
/** A resolver for a name that does not resolve. */
const notFound = async (name) => {
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
};

test("the env leg is #4447's rule: API-only on (1, true, any case, spaces) or unreadable, or a public URL that is not blank", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  for (const value of ["1", "true", "TRUE", " 1 ", "True\t", "yes", "on", "2"]) assert.equal(mod.servesOthersByEnv({ AGENTRUN_API_ONLY: value }), true, `AGENTRUN_API_ONLY=${JSON.stringify(value)}`);
  for (const value of [undefined, "", " ", "0", "false", "FALSE", " 0 "]) assert.equal(mod.servesOthersByEnv(value === undefined ? {} : { AGENTRUN_API_ONLY: value }), false, `AGENTRUN_API_ONLY=${JSON.stringify(value)}`);
  for (const name of ["AGENTRUN_PUBLIC_URL", "RENDER_EXTERNAL_URL"]) {
    assert.equal(mod.servesOthersByEnv({ [name]: "https://agents.example.test" }), true, `${name} set`);
    assert.equal(mod.servesOthersByEnv({ [name]: "not a url" }), true, `${name} set to anything but blank`);
    assert.equal(mod.servesOthersByEnv({ [name]: "  " }), false, `${name} blank`);
    assert.equal(mod.servesOthersByEnv({ AGENTRUN_API_ONLY: "0", [name]: "https://agents.example.test" }), true, `API-only off, ${name} set`);
  }
  assert.equal(await mod.servesOthers({ env: { AGENTRUN_API_ONLY: "1" } }), true, "the env leg in the union");
  assert.equal(await mod.servesOthers({ env: {} }), false, "an empty environment says nothing");
});

test("the options leg: a server's own API-only or public URL, read where a server object exists", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  assert.equal(await mod.servesOthers({ apiOnly: true }), true);
  assert.equal(await mod.servesOthers({ publicUrl: "https://agents.example.test" }), true);
  assert.equal(await mod.servesOthers({ apiOnly: false, publicUrl: " " }), false);
  assert.equal(await mod.servesOthers({}), false, "no facts, no leg");
});

test("the bind leg decides on resolved addresses: v4 and v6 loopback are loopback; 0.0.0.0, ::, an empty host and a LAN address are not", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  const never = async (name) => assert.fail(`no lookup for a literal (${name})`);
  for (const host of ["127.0.0.1", "127.0.0.2", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"]) assert.equal(await mod.loopbackBind(host, never), true, host); // key-gate: loopback-rule the loopback literals the rule admits
  for (const host of ["0.0.0.0", "::", "", "192.168.1.10", "10.1.2.3", "::ffff:0.0.0.0", "fe80::1"]) assert.equal(await mod.loopbackBind(host, never), false, JSON.stringify(host));
  for (const host of ["127.0.0.1", "::1"]) assert.equal(await mod.servesOthers({ host }), false, `${host} serves no one`); // key-gate: loopback-rule the loopback literals the rule admits
  for (const host of ["0.0.0.0", "::", "192.168.1.10"]) assert.equal(await mod.servesOthers({ host }), true, `${host} serves others`);
});

test("a name binds loopback only when every address it resolves to is loopback: localhost elsewhere, a mix, none, a failure, or a name that looks like 127.x serve others", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  assert.equal(await mod.loopbackBind("localhost", answers(["127.0.0.1", "::1"])), true, "localhost as usual");
  assert.equal(await mod.loopbackBind("devbox", answers(["127.0.1.1"])), true, "an own-hostname on 127/8");
  assert.equal(await mod.loopbackBind("localhost", answers(["10.1.2.3"])), false, "localhost resolving elsewhere");
  assert.equal(await mod.loopbackBind("localhost", answers(["127.0.0.1", "10.1.2.3"])), false, "any address past loopback");
  assert.equal(await mod.loopbackBind("localhost", answers([])), false, "no address");
  assert.equal(await mod.loopbackBind("localhost", notFound), false, "a name that does not resolve");
  assert.equal(await mod.loopbackBind("127.evil.example", answers(["203.0.113.8"])), false, "a name that only looks like 127.x");
  assert.equal(await mod.loopbackBind("127.evil.example", notFound), false, "the same, unresolved");
  assert.equal(await mod.servesOthers({ host: "localhost", lookup: answers(["10.1.2.3"]) }), true);
  assert.equal(mod.loopbackAddress("localhost"), false, "a name is never a loopback address");
});

test("the runner leg: a runner apart serves others unless its server's answer was reached, verified, fresh and says it serves no one; a runner beside its server takes the server's facts", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  const proven = { reach: "ok", verified: true, fresh: true, servesOthers: false };
  assert.equal(await mod.servesOthers({ runner: { placement: "separate" } }), true, "no server facts at all");
  // The hosted runner's shape: a store URL and nothing else of whom its server serves (none of the three names).
  assert.equal(await mod.servesOthers({ env: { NODE_ENV: "production", AGENTRUN_IN_IMAGE: "1", AGENTRUN_STORE_URL: "postgres://db.example.test/agents" }, runner: { placement: "separate" } }), true, "a runner apart on a store's URL");
  for (const [field, value] of [["reach", "unreachable"], ["verified", false], ["fresh", false], ["servesOthers", true], ["servesOthers", undefined]]) {
    assert.equal(await mod.servesOthers({ runner: { placement: "separate", server: { ...proven, [field]: value } } }), true, `${field}: ${value}`);
  }
  assert.equal(await mod.servesOthers({ runner: { placement: "separate", server: proven } }), false, "proven: serves no one");
  assert.equal(await mod.servesOthers({ env: { AGENTRUN_API_ONLY: "1" }, runner: { placement: "separate", server: proven } }), true, "its own env wins");
  assert.equal(await mod.servesOthers({ host: "127.0.0.1", runner: { placement: "beside" } }), false, "beside a loopback server"); // key-gate: loopback-rule the loopback server the runner is beside
  assert.equal(await mod.servesOthers({ host: "0.0.0.0", runner: { placement: "beside" } }), true, "beside a server on every interface");
});

test("the callers leg: more than one API token, any console API key, or a store at a URL (Postgres) is a server used by others", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  for (const [facts, expect] of [
    [{ tokens: 0 }, false],
    [{ tokens: 1 }, false],
    [{ tokens: 2 }, true],
    [{ apiKeys: 0 }, false],
    [{ apiKeys: 1 }, true],
    [{ storeUrl: "" }, false],
    [{ storeUrl: "  " }, false],
    [{ storeUrl: "postgres://db.invalid:5432/agentrun" }, true],
  ]) {
    assert.equal(mod.manyCallers(facts), expect, JSON.stringify(facts));
    assert.equal(await mod.servesOthers({ host: "127.0.0.1", ...facts }), expect, `on loopback: ${JSON.stringify(facts)}`); // key-gate: loopback-rule the loopback server the callers leg overrides
  }
});

test("the runner role: a process its supervisor started as a runner serves others, beside a loopback server or not", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  for (const role of ["runner", " Runner "]) assert.equal(await mod.servesOthers({ host: "127.0.0.1", supervisorRole: role, runner: { placement: "beside" } }), true, JSON.stringify(role)); // key-gate: loopback-rule the loopback server the role overrides
  for (const role of [undefined, "", "server"]) assert.equal(await mod.servesOthers({ host: "127.0.0.1", supervisorRole: role, runner: { placement: "beside" } }), false, JSON.stringify(role)); // key-gate: loopback-rule the loopback server the role overrides
});

test("the bound leg: every address the listener is bound to is loopback, else it serves others, whatever its host resolved to", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  for (const bound of [["127.0.0.1"], ["::1"], ["::ffff:127.0.0.1"], ["127.0.0.1", "::1"]]) assert.equal(mod.loopbackBound(bound), true, JSON.stringify(bound)); // key-gate: loopback-rule the loopback binds the rule admits
  for (const bound of [[], ["0.0.0.0"], ["::"], ["10.1.2.3"], ["127.0.0.1", "0.0.0.0"]]) assert.equal(mod.loopbackBound(bound), false, JSON.stringify(bound)); // key-gate: loopback-rule a loopback bind beside one past it
  const loopbackName = answers(["127.0.0.1"]); // key-gate: loopback-rule localhost's usual answer
  assert.equal(await mod.servesOthers({ host: "localhost", lookup: loopbackName, bound: ["0.0.0.0"] }), true, "localhost, bound to every interface");
  assert.equal(await mod.servesOthers({ host: "localhost", lookup: loopbackName, bound: ["127.0.0.1"] }), false, "localhost, bound to loopback"); // key-gate: loopback-rule localhost bound to loopback
  assert.equal(await mod.servesOthers({ host: "localhost", lookup: answers(["10.1.2.3"]), bound: ["127.0.0.1"] }), true, "the host leg still holds beside it"); // key-gate: loopback-rule a loopback bind under a host past it
});

// The table's own adapter (run-table.mjs toUnified): the row's env, its bind as `host`, a resolver that answers the row's
// addresses for a name (or the system's, for a literal or a numeric form, which it reads locally), and its runner.
const unified = (row) => ({
  env: { ...row.env },
  ...(row.bind !== undefined ? { host: row.bind } : {}),
  lookup: async (name) => (row.lookup ? row.lookup.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) : dns.lookup(name, { all: true })),
  ...(row.runner ? { runner: row.runner } : {}),
});

test("every row of the attack table answers as it expects (60 rows: env, binds, runners)", async () => {
  const mod = await servesOthersModule();
  assert.ok(mod, "serves-others.js exists");
  assert.equal(CASES.length, 60);
  const wrong = [];
  for (const row of CASES) {
    let got;
    try {
      got = await mod.servesOthers(unified(row));
    } catch (error) {
      got = `throws: ${error.message}`;
    }
    if (got !== row.expect) wrong.push(`${row.id} (${row.severity}) expects ${row.expect}, got ${got}: ${row.why}`);
  }
  assert.deepEqual(wrong, []);
});

const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
const json = { "content-type": "application/json" };
const planted = () => `not-a-secret-${randomBytes(12).toString("hex")}`;

/** A listener of the test's own on loopback, handed to the server (ServeOptions.listener), so a server named for any host
 *  is reached here: the server decides on `host` and its resolver alone, the listen being already made. */
async function listener(t) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); // key-gate: loopback-rule the test's own listener
  t.after(() => new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve())));
  return server;
}

/** The accounts-off console's session (the launch link's cookie) on `port`. */
async function launchSession(port, code) {
  const link = await call(port, { path: `/?launch=${code}` });
  assert.equal(link.status, 303, `the launch link sets the console's cookie: ${link.text}`);
  return { cookie: cookieOf(link), origin: `http://127.0.0.1:${port}` }; // key-gate: loopback-rule the test's own listener
}

/** A listener named so: `host`, and what the server's resolver answers for it. */
const PAST_LOOPBACK = [
  ["localhost resolving elsewhere", "localhost", answers(["10.1.2.3"])],
  ["a name that only looks like 127.x", "127.evil.example", answers(["203.0.113.8"])],
  ["a name that only looks like 127.x and does not resolve", "127.evil.example", notFound],
];

for (const [shape, host, hostLookup] of PAST_LOOPBACK) {
  test(`${shape}: no open setup; the first visit takes the printed code`, async (t) => {
    const server = await serve(t, { runner: false, accounts: true, openSetup: true, host, hostLookup, listener: await listener(t) });
    assert.equal(server.setupOpen, false, "setup takes the code");
    assert.equal((await call(server.port, { path: "/v2/auth/session" })).json?.setup_code, true);
  });

  test(`${shape}: the console's session is refused every secret write, and its session says no_accounts`, async (t) => {
    withEnv(t, SEAL);
    const server = await serve(t, { runner: false, host, hostLookup, listener: await listener(t) });
    const { cookie, origin } = await launchSession(server.port, server.launchCode);
    assert.deepEqual((await call(server.port, { path: "/v2/auth/session", headers: { cookie } })).json, { accounts: false, secrets_writable: false, secrets_reason: "no_accounts" });
    const refused = await call(server.port, { method: "PUT", path: "/v2/settings/tool-keys/monid", headers: { ...json, cookie, origin }, body: { values: { MONID_API_KEY: planted() } } });
    assert.equal(refused.status, 403, `refused past loopback: ${refused.text}`);
  });
}

test("a name that resolves to loopback alone is loopback: open setup holds, and the console's session writes a secret", async (t) => {
  withEnv(t, SEAL);
  const hostLookup = answers(["127.0.0.1", "::1"]); // key-gate: loopback-rule localhost's usual answer
  const open = await serve(t, { runner: false, accounts: true, openSetup: true, host: "localhost", hostLookup, listener: await listener(t) });
  assert.equal(open.setupOpen, true, "open setup on a loopback name");
  const server = await serve(t, { runner: false, host: "localhost", hostLookup, listener: await listener(t) });
  const { cookie, origin } = await launchSession(server.port, server.launchCode);
  assert.deepEqual((await call(server.port, { path: "/v2/auth/session", headers: { cookie } })).json, { accounts: false, secrets_writable: true });
  const saved = await call(server.port, { method: "PUT", path: "/v2/settings/tool-keys/monid", headers: { ...json, cookie, origin }, body: { values: { MONID_API_KEY: planted() } } });
  assert.equal(saved.status, 204, saved.text);
});
