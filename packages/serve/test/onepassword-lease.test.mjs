// A claim's lease on 1Password (src/onepassword/lease.ts) and the slots resolved through it (resolve.ts), over the fake
// at the SDK's boundary: values read once and served from memory for the TTL, concurrent asks sharing one read, an
// Environment read once and cut to the variables asked, every failure of the connection purging what the lease holds and
// refusing by name, a rate limit keeping it, and a value too short to cut refused. No network, no store: the token is
// the runner's own (its environment), or none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { LEASE_TTL_MS, NOT_CONNECTED, VaultLease } from "../dist/onepassword/lease.js";
import { holdsRef, refIn, resolveSlots } from "../dist/onepassword/resolve.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { scratch } from "./support.mjs";

const NO_STORE = { sealedKeys: { get: async () => undefined } };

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
  assert.deepEqual(got.values, { authorization: `Bearer ${fx.values.github}`, "x-region": "eu-west-1", "x-key": fx.values.linear });
  assert.deepEqual(Object.keys(got.refused), ["x-missing"]);
  assert.deepEqual(carried.sort(), [fx.values.github, fx.values.linear].sort());
  assert.deepEqual(got.audit.map((line) => [line.name, line.to, line.outcome]), [["authorization", "mcp:echo", "granted"], ["x-key", "mcp:echo", "granted"], ["x-missing", "mcp:echo", "refused"]]);
  const text = JSON.stringify(got.audit);
  for (const secret of Object.values(fx.values)) assert.equal(text.includes(secret), false);
  assert.equal(text.includes("op://"), false);
});
