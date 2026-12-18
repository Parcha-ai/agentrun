// A claim's lease on 1Password (src/onepassword/lease.ts) and the slots resolved through it (resolve.ts), over the fake
// at the SDK's boundary: values read once and served from memory for the TTL, concurrent asks sharing one read, an
// Environment read once and cut to the variables asked, every failure of the connection purging what the lease holds and
// refusing by name, a rate limit keeping it, and a value too short to cut refused. No network, no store: the token is
// the runner's own (its environment), or none.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { dropLease, LEASE_TTL_MS, leaseFor, NOT_CONNECTED, VaultLease } from "../dist/onepassword/lease.js";
import { holdsRef, refIn, resolveSlots } from "../dist/onepassword/resolve.js";
import { putSealedKey } from "../dist/server-keys.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { scratch } from "./support.mjs";

const NO_STORE = { sealedKeys: { get: async () => undefined } };

test("pane commands prefer the runner's connection and open one consistent saved row per lookup without a vault request", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  let reads = 0;
  let row;
  const store = { sealedKeys: {
    get: async () => (reads++, row),
    put: async (_name, value) => { row = value; },
  } };
  const sealKey = randomBytes(32);
  const env = { OP_SERVICE_ACCOUNT_TOKEN: fx.token };
  const lease = new VaultLease({ env, store, sealKey, maker: async () => assert.fail("no SDK request") });
  const saved = randomBytes(24).toString("hex");
  await putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", saved);
  assert.deepEqual(await lease.paneToken(), { value: fx.token });
  assert.equal(reads, 0);
  delete env.OP_SERVICE_ACCOUNT_TOKEN;
  assert.deepEqual(await lease.paneToken(), { value: saved });
  assert.equal(reads, 1);
  await putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", fx.token);
  assert.deepEqual(await lease.paneToken(), { value: fx.token });
  assert.equal(reads, 2);
  row = undefined;
  assert.deepEqual(await lease.paneToken(), { refused: NOT_CONNECTED });
});

for (const change of ["disconnect", "rotation", "claim end"]) {
  test(`a pane command after a ${change} cannot inherit a saved token read started before it`, async () => {
    const sealKey = randomBytes(32);
    const before = randomBytes(24).toString("hex");
    const after = randomBytes(24).toString("hex");
    let row;
    let reads = 0;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const store = { sealedKeys: {
      get: async () => {
        const snapshot = row;
        if (++reads === 2) {
          started.resolve();
          await release.promise;
        }
        return snapshot;
      },
      put: async (_name, value) => { row = value; },
    } };
    const save = (token) => putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", token);
    const lease = new VaultLease({ env: {}, store, sealKey, maker: async () => assert.fail("no SDK request") });
    await save(before);
    assert.deepEqual(await lease.paneToken(), { value: before });
    const first = lease.paneToken();
    await started.promise;
    if (change === "disconnect") row = undefined;
    if (change === "rotation") await save(after);
    if (change === "claim end") lease.drop();
    const second = lease.paneToken();
    const sameGeneration = lease.paneToken();
    release.resolve();
    const ended = { refused: "the run's claim has ended" };
    const expected = change === "rotation" ? { value: after } : change === "disconnect" ? { refused: NOT_CONNECTED } : ended;
    assert.deepEqual(await first, change === "claim end" ? ended : { value: before });
    assert.deepEqual(await second, expected, "the command that joined the slow read");
    assert.deepEqual(await sameGeneration, expected, "simultaneous waiters share the fresh lookup");
    assert.deepEqual(await lease.paneToken(), expected, "the next command");
    assert.equal(reads, change === "claim end" ? 2 : 4, "at most one fresh lookup per command");
  });
}

/** Change the saved connection and let the lease observe it, even when the token text stays the same. */
function savedLease() {
  const sealKey = randomBytes(32);
  let row;
  const store = { sealedKeys: { get: async () => row, put: async (_name, value) => { row = value; } } };
  const lease = new VaultLease({ store, sealKey, env: {}, maker: async () => assert.fail("no vault request") });
  return {
    lease,
    async save(value = randomBytes(24).toString("hex")) {
      await putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", value);
      assert.deepEqual(await lease.paneToken(), { value });
      return { value, generation: lease.connectionGeneration };
    },
    async disconnect() {
      row = undefined;
      assert.deepEqual(await lease.paneToken(), { refused: NOT_CONNECTED });
    },
  };
}

test("a pane handoff refuses a different token at the current lease generation", async () => {
  const { lease, save } = savedLease();
  const { generation, value } = await save();
  assert.equal((await lease.connectionCheck(generation, value))(), true);
  assert.equal((await lease.connectionCheck(generation, value + "x"))(), false);
});

for (const reconnect of [false, true]) {
  test(`a pane handoff refuses the old generation when the same token is saved again${reconnect ? " after a disconnect" : ""}`, async () => {
    const { lease, save, disconnect } = savedLease();
    const { generation, value } = await save();
    const prepared = await lease.connectionCheck(generation, value);
    if (reconnect) await disconnect();
    const next = await save(value);
    assert.notEqual(next.generation, generation);
    assert.equal(prepared(), false, "a check prepared before the new save is stale");
    assert.equal((await lease.connectionCheck(generation, value))(), false);
    assert.equal((await lease.connectionCheck(next.generation, value))(), true);
  });
}

test("a pane lease treats rotation as a direct replacement and reconnection as a fresh start", async () => {
  const { lease, save, disconnect } = savedLease();
  const first = await save();
  const rotated = await save();
  assert.equal(lease.directlyReplaces(first.generation), true);
  await disconnect();
  const disconnected = lease.connectionGeneration;
  await save();
  assert.equal(lease.directlyReplaces(disconnected), false);
  assert.equal(lease.directlyReplaces(rotated.generation), false);
  assert.equal(lease.directlyReplaces(first.generation), false);
});

/** A lease over the fixture with the runner's own token, its clock `clock.at`, and a count of the SDK's reads. */
async function leaseOver(t, { env, edit } = {}) {
  const fx = onePasswordFixture(await scratch(t));
  edit?.(fx);
  const clock = { at: 1_000_000 };
  const reads = { resolveAll: 0, getVariables: 0, signIns: 0 };
  const fake = fakeMaker(fx.path);
  const maker = async (token) => {
    reads.signIns++;
    const client = await fake(token);
    return {
      secrets: { resolveAll: async (refs) => (reads.resolveAll++, client.secrets.resolveAll(refs)) },
      environments: { getVariables: async (id) => (reads.getVariables++, client.environments.getVariables(id)) },
      vaults: client.vaults,
    };
  };
  const lease = new VaultLease({ store: NO_STORE, sealKey: undefined, env: env ?? { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, now: () => clock.at, maker });
  return { fx, lease, clock, reads };
}

const grantOf = async (lease, ...refs) => Object.fromEntries(await lease.grant(refs));

test("a value is read once and served from memory until its TTL; past it, the next ask reads it again", async (t) => {
  const { fx, lease, clock, reads } = await leaseOver(t);
  const ref = "op://Panes/Linear/credential";
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { value: fx.values.linear } });
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { value: fx.values.linear } });
  assert.equal(reads.resolveAll, 1);
  clock.at += LEASE_TTL_MS;
  fx.edit((fixture) => (fixture.vaults[0].items[0].fields[0].value = "rotated_value_0123456789"));
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { value: "rotated_value_0123456789" } });
  assert.equal(reads.resolveAll, 2);
});

test("asks made together share one read, and the items asked go in one request", async (t) => {
  const { fx, lease, reads } = await leaseOver(t);
  const [a, b] = await Promise.all([lease.grant(["op://Panes/Linear/credential", "op://Shared/Sentry/credential"]), lease.grant(["op://Panes/Linear/credential"])]);
  assert.equal(a.get("op://Panes/Linear/credential").value, fx.values.linear);
  assert.equal(a.get("op://Shared/Sentry/credential").value, fx.values.shared);
  assert.equal(b.get("op://Panes/Linear/credential").value, fx.values.linear);
  assert.equal(reads.resolveAll, 1);
  assert.equal(reads.signIns, 1);
});

test("an Environment is read once for every variable asked of it, and an unknown variable or one not shared is refused by name", async (t) => {
  const { fx, lease, reads } = await leaseOver(t);
  const got = await grantOf(lease, "op-env://envpanes01/LINEAR_API_KEY", "op-env://envpanes01/SENTRY_TOKEN", "op-env://envpanes01/NOT_THERE", "op-env://envother01/OTHER_KEY");
  assert.deepEqual(got["op-env://envpanes01/LINEAR_API_KEY"], { value: fx.values.envLinear });
  assert.deepEqual(got["op-env://envpanes01/SENTRY_TOKEN"], { value: fx.values.envSentry });
  assert.deepEqual(got["op-env://envpanes01/NOT_THERE"], { refused: "no variable of that name in the Environment" });
  assert.deepEqual(got["op-env://envother01/OTHER_KEY"], { refused: "1Password refused the Environment (environment not found, or not shared with this service account)" });
  assert.equal(JSON.stringify(got).includes(fx.values.otherEnv), false);
  assert.equal(reads.getVariables, 2);
});

test("an Environment read failing with the connection itself (a revoked token) purges the lease, as an item read does", async (t) => {
  const { fx, lease, clock } = await leaseOver(t);
  const [linear, sentry] = ["op-env://envpanes01/LINEAR_API_KEY", "op-env://envpanes01/SENTRY_TOKEN"];
  assert.ok("value" in (await lease.grant([linear, sentry])).get(linear));
  fx.edit((fixture, token) => (fixture.tokens[token].revoked = true));
  clock.at += LEASE_TTL_MS;
  for (const answer of (await lease.grant([linear])).values()) assert.match(answer.refused, /^1Password refused the connection \(.*revoked\)$/);
  fx.edit((fixture, token) => delete fixture.tokens[token].revoked);
  // Nothing held survived the purge: the Environment is read again.
  assert.deepEqual(await grantOf(lease, sentry), { [sentry]: { value: fx.values.envSentry } });
});

test("a revoked token purges every value held, and each ask is refused by name until a read succeeds", async (t) => {
  const { fx, lease, clock } = await leaseOver(t);
  const ref = "op://Panes/Linear/credential";
  assert.ok("value" in (await lease.grant([ref])).get(ref));
  fx.edit((fixture, token) => (fixture.tokens[token].revoked = true));
  clock.at += LEASE_TTL_MS;
  const refused = (await lease.grant([ref, "op://Shared/Sentry/credential"]));
  for (const answer of refused.values()) assert.match(answer.refused, /^1Password refused the connection \(.*revoked\)$/);
  // Held no more: putting the token back, the lease reads again rather than serving what it held.
  fx.edit((fixture, token) => delete fixture.tokens[token].revoked);
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { value: fx.values.linear } });
});

test("the token removed from the runner purges the lease at the next ask, whatever its TTL", async (t) => {
  const env = {};
  const { fx, lease } = await leaseOver(t, { env });
  env.OP_SERVICE_ACCOUNT_TOKEN = fx.token;
  const ref = "op://Panes/Linear/credential";
  assert.ok("value" in (await lease.grant([ref])).get(ref));
  delete env.OP_SERVICE_ACCOUNT_TOKEN;
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { refused: NOT_CONNECTED } });
});

test("a rate limit refuses what is not held and keeps what is", async (t) => {
  const { fx, lease, clock } = await leaseOver(t);
  const held = "op://Panes/Linear/credential";
  assert.ok("value" in (await lease.grant([held])).get(held));
  fx.edit((fixture) => (fixture.rateLimit = { requests: 0, windowMs: 60_000 }));
  const got = await grantOf(lease, held, "op://Shared/Sentry/credential");
  assert.deepEqual(got[held], { value: fx.values.linear });
  assert.match(got["op://Shared/Sentry/credential"].refused, /^1Password's rate limit \(rate limit exceeded\)$/);
  clock.at += 1;
  assert.deepEqual(await grantOf(lease, held), { [held]: { value: fx.values.linear } });
});

test("a value too short to cut from what a run writes is refused; a reference that does not parse is refused unread", async (t) => {
  const { lease, reads } = await leaseOver(t, { edit: (fx) => fx.edit((fixture) => (fixture.vaults[0].items[0].fields[0].value = "short")) });
  assert.match((await grantOf(lease, "op://Panes/Linear/credential"))["op://Panes/Linear/credential"].refused, /too short to cut/);
  const before = reads.resolveAll;
  assert.match((await grantOf(lease, "op://Panes/Linear"))["op://Panes/Linear"].refused, /^not a 1Password reference: /);
  assert.equal(reads.resolveAll, before);
});

test("no token set: every reference is refused as not connected, and nothing signs in", async (t) => {
  const { lease, reads } = await leaseOver(t, { env: {} });
  assert.deepEqual(await grantOf(lease, "op://Panes/Linear/credential"), { "op://Panes/Linear/credential": { refused: NOT_CONNECTED } });
  assert.equal(reads.signIns, 0);
});

test("a dropped lease forgets its values and refuses every later ask", async (t) => {
  const { lease } = await leaseOver(t);
  const ref = "op://Panes/Linear/credential";
  assert.ok("value" in (await lease.grant([ref])).get(ref));
  lease.drop();
  assert.deepEqual(await grantOf(lease, ref), { [ref]: { refused: "the run's claim has ended" } });
});

test("slots: literals pass through, references resolve alone or after Bearer, each value is carried before it returns, and the audit names slots only", async (t) => {
  const { fx, lease } = await leaseOver(t);
  assert.equal(holdsRef({ a: "plain" }), false);
  assert.equal(holdsRef({ a: "Bearer op://Panes/Linear/credential" }), true);
  assert.equal(refIn("Basic op://Panes/Linear/credential"), undefined);
  const carried = [];
  const got = await resolveSlots(
    { authorization: "Bearer op://Panes/GitHub Token/password", "x-region": "eu-west-1", "x-key": "op://Panes/Linear/credential", "x-missing": "op://Panes/Nothing/credential" },
    { lease, carry: (values) => carried.push(...values), to: "mcp:echo" },
  );
  assert.deepEqual({ ...got.values }, { authorization: `Bearer ${fx.values.github}`, "x-region": "eu-west-1", "x-key": fx.values.linear });
  assert.deepEqual(Object.keys(got.refused), ["x-missing"]);
  assert.deepEqual(carried.sort(), [fx.values.github, fx.values.linear].sort());
  assert.deepEqual(got.audit.map((line) => [line.name, line.to, line.outcome]), [["authorization", "mcp:echo", "granted"], ["x-key", "mcp:echo", "granted"], ["x-missing", "mcp:echo", "refused"]]);
  const text = JSON.stringify(got.audit);
  for (const secret of Object.values(fx.values)) assert.equal(text.includes(secret), false);
  assert.equal(text.includes("op://"), false);
});

test("references told ahead (a claim's servers) are kept from one Environment read: a second server's variable is served without reading it again", async (t) => {
  const { fx, lease, reads } = await leaseOver(t);
  const linear = "op-env://envpanes01/LINEAR_API_KEY";
  const sentry = "op-env://envpanes01/SENTRY_TOKEN";
  lease.expect([linear, sentry, "not a reference"]);
  assert.equal(reads.getVariables, 0, "told, nothing is read");
  assert.deepEqual(await grantOf(lease, linear), { [linear]: { value: fx.values.envLinear } });
  assert.deepEqual(await grantOf(lease, sentry), { [sentry]: { value: fx.values.envSentry } });
  assert.equal(reads.getVariables, 1, "one read for both");
});

test("a token changed under two asks made together: one connection is made for both, and both are answered", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const fake = fakeMaker(fx.path);
  let made = 0;
  // A slow sign-in, so the second ask comes while the first connection is still being made.
  const maker = async (token) => (made++, await new Promise((resolve) => setTimeout(resolve, 50)), fake(token));
  const env = { OP_SERVICE_ACCOUNT_TOKEN: "an-old-token-no-longer-known" };
  const lease = new VaultLease({ store: NO_STORE, sealKey: undefined, env, maker });
  assert.match((await grantOf(lease, "op://Panes/Linear/credential"))["op://Panes/Linear/credential"].refused, /refused the connection/);
  env.OP_SERVICE_ACCOUNT_TOKEN = fx.token;
  made = 0;
  const [linear, github] = await Promise.all([grantOf(lease, "op://Panes/Linear/credential"), grantOf(lease, "op://Panes/GitHub Token/password")]);
  assert.deepEqual([linear["op://Panes/Linear/credential"], github["op://Panes/GitHub Token/password"]], [{ value: fx.values.linear }, { value: fx.values.github }]);
  assert.equal(made, 1, "one connection, shared");
});

test("leases are a claim's: a run claimed again gets a new lease and the earlier one forgets its values; the earlier claim's end leaves the later lease alone", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const deps = { store: NO_STORE, sealKey: undefined, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) };
  const ref = "op://Panes/Linear/credential";
  const first = leaseFor({ runId: "run-lease", epoch: 1 }, deps);
  assert.equal(leaseFor({ runId: "run-lease", epoch: 1 }, deps), first, "one lease per claim");
  assert.deepEqual(await grantOf(first, ref), { [ref]: { value: fx.values.linear } });
  const second = leaseFor({ runId: "run-lease", epoch: 2 }, deps);
  assert.notEqual(second, first);
  assert.deepEqual(await grantOf(first, ref), { [ref]: { refused: "the run's claim has ended" } }, "the earlier claim's values serve nothing");
  dropLease({ runId: "run-lease", epoch: 1 });
  assert.equal(leaseFor({ runId: "run-lease", epoch: 2 }, deps), second, "the earlier claim's end left the later lease");
  assert.deepEqual(await grantOf(leaseFor({ runId: "run-lease", epoch: 1 }, deps), ref), { [ref]: { refused: "the run's claim has ended" } }, "an earlier claim asking late gets nothing");
  dropLease({ runId: "run-lease", epoch: 2 });
  assert.deepEqual(await grantOf(second, ref), { [ref]: { refused: "the run's claim has ended" } });
});

test("a slot named __proto__ is a slot like any other: its value or its refusal is kept", async (t) => {
  const { fx, lease } = await leaseOver(t);
  const got = await resolveSlots(Object.fromEntries([["__proto__", "Bearer op://Panes/Linear/credential"]]), { lease, carry: () => undefined, to: "mcp:x" });
  assert.equal(Object.hasOwn(got.values, "__proto__"), true);
  assert.equal(got.values.__proto__, `Bearer ${fx.values.linear}`);
  const refused = await resolveSlots(Object.fromEntries([["__proto__", "op://Panes/Nope/credential"]]), { lease, carry: () => undefined, to: "mcp:x" });
  assert.equal(Object.hasOwn(refused.refused, "__proto__"), true);
});
