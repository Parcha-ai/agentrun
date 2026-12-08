// The 1Password reader (src/onepassword/vault.ts) over the fake at the SDK's boundary (fake.ts): references parse as
// 1Password states them, each one that does not resolve is answered with the SDK's own error type in words, an
// Environment reads whole, and every failure of the connection (a revoked or expired token, a rate limit, 1Password
// down) is a VaultFailure raised through the SDK's own error classes. A failure drops the client, so the next read
// signs in again. No network: the fake's fixture is a file in the test's scratch folder.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthExpiredError, RateLimitExceededError } from "@1password/sdk";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { looksLikeRef, parseRef } from "../dist/onepassword/refs.js";
import { checkVaultToken } from "../dist/onepassword/check.js";
import { FAKE_ENV, failureOf, VaultFailure, vaultReader } from "../dist/onepassword/vault.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { scratch } from "./support.mjs";

const refs = (...texts) => texts.map((text) => {
  const parsed = parseRef(text);
  assert.ok(!("error" in parsed), `${text}: ${parsed.error}`);
  return parsed;
});

test("a reference parses as 1Password states it, and an Environment's variable in AgentRun's form; anything else is refused in words", () => {
  assert.deepEqual(parseRef("op://Panes/Linear/credential"), { kind: "item", ref: "op://Panes/Linear/credential", vault: "Panes", item: "Linear", field: "credential" });
  assert.deepEqual(parseRef("op://Panes/GitHub Token/API/token"), { kind: "item", ref: "op://Panes/GitHub Token/API/token", vault: "Panes", item: "GitHub Token", section: "API", field: "token" });
  assert.equal(parseRef("op://Panes/Login/one-time password?attribute=otp").query, "attribute=otp");
  assert.equal(parseRef("op://Panes/Deploy Key/private key?ssh-format=openssh").query, "ssh-format=openssh");
  assert.deepEqual(parseRef("op-env://envpanes01/LINEAR_API_KEY"), { kind: "environment", ref: "op-env://envpanes01/LINEAR_API_KEY", environment: "envpanes01", variable: "LINEAR_API_KEY" });
  for (const wrong of [
    "op://Panes/Linear", // no field
    "op://Panes/a/b/c/d", // too many parts
    "op://Panes//credential", // an empty part
    "op://Panes/Lin@ar/credential", // a character a name can't hold
    "op://Panes/Linear/credential?attribute=everything",
    "op://Panes/Linear/credential?a=1?b=2",
    " op://Panes/Linear/credential",
    "op-env://envpanes01",
    "op-env://env panes/KEY",
    "op-env://envpanes01/1KEY",
    "vault://Panes/Linear/credential",
    `op://${"a".repeat(600)}/b/c`,
  ]) assert.ok("error" in parseRef(wrong), `${wrong} is refused`);
  assert.equal(looksLikeRef("op://x"), true);
  assert.equal(looksLikeRef("OP-ENV://x"), true);
  assert.equal(looksLikeRef("sk-not-a-ref"), false);
});

test("references resolve by name (any case) or ID, with a section; each one that doesn't is answered with the SDK's error type, never failing the others", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const reader = vaultReader(fx.token, fakeMaker(fx.path));
  const got = await reader.resolve(refs(
    "op://Panes/Linear/credential",
    "op://panes/linear/CREDENTIAL",
    "op://vpanes0001/ilinear001/credential",
    "op://Panes/GitHub Token/API/token",
    "op://Shared/Sentry/credential",
    "op://Panes/Linear/credential?attribute=id",
    "op://Panes/Linear/credential?attribute=type",
    "op://Panes/Linear/username?attribute=purpose",
    "op://Panes/Linear/username?attribute=type",
    "op://Panes/Linear/credential?attribute=otp",
    "op://Panes/Linear/one-time password?attribute=otp",
    "op://Panes/Linear/credential?ssh-format=openssh",
    "op://Ops/Deploy Host/credential",
    "op://Panes/Nope/credential",
    "op://Panes/Linear/nope",
    "op://Panes/Twin/credential",
    "op://Panes/GitHub Token/Nope/token",
  ));
  assert.deepEqual(Object.fromEntries(got), {
    "op://Panes/Linear/credential": { value: fx.values.linear },
    "op://panes/linear/CREDENTIAL": { value: fx.values.linear },
    "op://vpanes0001/ilinear001/credential": { value: fx.values.linear },
    "op://Panes/GitHub Token/API/token": { value: fx.values.sectioned },
    "op://Shared/Sentry/credential": { value: fx.values.shared },
    "op://Panes/Linear/credential?attribute=id": { value: "credential" },
    "op://Panes/Linear/credential?attribute=type": { value: "concealed" },
    "op://Panes/Linear/username?attribute=purpose": { value: "USERNAME" },
    "op://Panes/Linear/username?attribute=type": { value: "text" },
    // A query the fake can't answer as 1Password does is refused in the SDK's words, never answered with the value.
    "op://Panes/Linear/credential?attribute=otp": { refused: "?attribute=otp reads a one-time password field, and this field is not one" },
    "op://Panes/Linear/one-time password?attribute=otp": { refused: "1Password could not make the one-time code" },
    "op://Panes/Linear/credential?ssh-format=openssh": { refused: "?ssh-format reads an SSH key field, and this field is not one" },
    // A vault the token can't read is not found, as 1Password answers a service account.
    "op://Ops/Deploy Host/credential": { refused: "no vault of that name or ID that the service account can read" },
    "op://Panes/Nope/credential": { refused: "no item of that name or ID in the vault" },
    "op://Panes/Linear/nope": { refused: "no field of that name or ID in the item" },
    "op://Panes/Twin/credential": { refused: "more than one item has that name: use its ID" },
    "op://Panes/GitHub Token/Nope/token": { refused: "no section of that name or ID in the item" },
  });
  assert.equal((await reader.resolve([])).size, 0, "nothing asked, nothing read");
});

test("an Environment reads whole; one not shared with the service account is a failure of the read, not an empty one", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const reader = vaultReader(fx.token, fakeMaker(fx.path));
  assert.deepEqual(Object.fromEntries(await reader.environment("envpanes01")), { LINEAR_API_KEY: fx.values.envLinear, SENTRY_TOKEN: fx.values.envSentry });
  await assert.rejects(reader.environment("envother01"), (error) => error instanceof VaultFailure && error.kind === "unreachable" && /not shared/.test(error.message));
});

test("a connection that fails fails as the SDK fails: an expired token is its AuthExpiredError, a rate limit its RateLimitExceededError, and each is a VaultFailure that holds no value", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const maker = fakeMaker(fx.path);
  // The fake raises through the SDK's own throwError: the classes are the SDK's.
  fx.edit((f, token) => void (f.tokens[token].expired = true));
  await assert.rejects(maker(fx.token), AuthExpiredError);
  await assert.rejects(vaultReader(fx.token, maker).check(), (error) => error instanceof VaultFailure && error.kind === "refused");

  fx.edit((f, token) => { delete f.tokens[token].expired; f.rateLimit = { requests: 3, windowMs: 60_000 }; });
  const limited = fakeMaker(fx.path);
  const client = await limited(fx.token); // sign-in is one request
  await client.vaults.list();
  await client.vaults.list();
  await assert.rejects(client.vaults.list(), RateLimitExceededError);
  assert.equal(failureOf(new RateLimitExceededError("rate limit exceeded")).kind, "rate_limited");

  for (const [change, words] of [[(f, token) => void (f.tokens[token].revoked = true), /revoked/], [(f) => void (f.down = true), /connection refused/], [(f, token) => void delete f.tokens[token], /invalid service account token/]]) {
    fx.edit((f, token) => { delete f.rateLimit; delete f.down; f.tokens[token] ??= { vaults: ["Panes"] }; delete f.tokens[token].revoked; change(f, token); });
    const failure = await vaultReader(fx.token, fakeMaker(fx.path)).resolve(refs("op://Panes/Linear/credential")).then(() => undefined, (error) => error);
    assert.ok(failure instanceof VaultFailure && failure.kind === "unreachable" && words.test(failure.message), `${words}: ${failure?.message}`);
    for (const value of Object.values(fx.values)) assert.ok(!failure.message.includes(value), "a failure holds no value");
  }
});

test("a reader signs in once and keeps its client; a failure drops it, so a token revoked since fails at once and one restored reads again", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  let signIns = 0;
  const maker = fakeMaker(fx.path);
  const reader = vaultReader(fx.token, (token) => (signIns++, maker(token)));
  await reader.check();
  await reader.resolve(refs("op://Panes/Linear/credential"));
  assert.equal(signIns, 1, "one sign-in for both reads");
  fx.edit((f, token) => void (f.tokens[token].revoked = true));
  await assert.rejects(reader.resolve(refs("op://Panes/Linear/credential")), VaultFailure);
  fx.edit((f, token) => void delete f.tokens[token].revoked);
  assert.deepEqual(Object.fromEntries(await reader.resolve(refs("op://Panes/Linear/credential"))), { "op://Panes/Linear/credential": { value: fx.values.linear } });
  assert.equal(signIns, 2, "the failed client was dropped, and the next read signed in again");
});

test("a check whose stop was already given asks 1Password nothing and answers at once, not checked", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  const env = { [FAKE_ENV]: fx.path };
  assert.equal((await checkVaultToken(fx.token, env)).state, "accepted");
  // An aborted signal never fires its listener again: without the early answer, a stalled read would wait out the limit.
  fx.edit((f) => void (f.down = true));
  const started = Date.now();
  const stopped = await checkVaultToken(fx.token, env, 60_000, AbortSignal.abort());
  assert.deepEqual([stopped.state, stopped.reason], ["not_checked", "the check was stopped before 1Password was asked"]);
  assert.ok(Date.now() - started < 5_000);
});

test("a failure drops only the client it came from: a late failure on an older client leaves the one made since, so no read signs in again for nothing", async () => {
  // Each client's resolveAll waits until the test settles it, so the order of failures is the test's.
  const made = [];
  const maker = async () => {
    const pending = [];
    const client = { name: `client-${made.length + 1}`, pending, secrets: { resolveAll: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) } };
    made.push(client);
    return client;
  };
  const answer = { individualResponses: { "op://v/i/f": { content: { secret: "a-value-long-enough" } } } };
  const ref = refs("op://v/i/f");
  const reader = vaultReader("a-token", maker);
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  // Ops 1 and 2 share client A.
  const op1 = reader.resolve(ref).catch((error) => error);
  const op2 = reader.resolve(ref).catch((error) => error);
  await turn();
  assert.equal(made.length, 1);
  assert.equal(made[0].pending.length, 2);
  // Op 1 fails on A: A is dropped, and op 3 makes client B.
  made[0].pending[0].reject(new Error("A failed"));
  assert.ok((await op1) instanceof VaultFailure);
  const op3 = reader.resolve(ref);
  await turn();
  assert.equal(made.length, 2, "B made after A's failure");
  // Op 2's late failure on A must not drop B.
  made[0].pending[1].reject(new Error("A failed late"));
  assert.ok((await op2) instanceof VaultFailure);
  made[1].pending[0].resolve(answer);
  assert.equal((await op3).get("op://v/i/f").value, "a-value-long-enough");
  const op4 = reader.resolve(ref);
  await turn();
  assert.equal(made.length, 2, "op 4 reuses B: the maker called twice, not three times");
  made[1].pending[1].resolve(answer);
  assert.equal((await op4).get("op://v/i/f").value, "a-value-long-enough");
});
