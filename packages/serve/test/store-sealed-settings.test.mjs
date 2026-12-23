// A trigger source's sealed settings over the store (sealed-settings-store.ts): a given value is kept sealed in a row and
// read back, here and in the next store; one under its field's floor is refused (422) before anything is written; with no
// seal key none is read. And openServerSecretsOverStore wires each adapter's store settings into the server's redaction
// list, the deleted door token no longer a source. A real store on a temp file.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { sealedSettingsOverStore } from "../dist/sealed-settings-store.js";
import { openServerSecretsOverStore } from "../dist/server-secrets-store.js";
import { MIN_KEY_BYTES, signatureOf, verify } from "../dist/standard-webhooks.js";

const spec = { scope: "server", fields: { signing: { minBytes: MIN_KEY_BYTES }, token: {} } };
const KEY = randomBytes(32);

test("set keeps a value sealed in a row and reads it back, here and in the next store; a value under its floor is 422, nothing written", async (t) => {
  const { store } = await storeOn(t);
  const said = [];
  const settings = sealedSettingsOverStore(store, "slackish", spec, KEY, (f) => said.push(f));
  await settings.load();
  const signing = `whsec_${randomBytes(32).toString("base64")}`;
  await settings.set("server", "signing", signing);
  await settings.set("server", "token", "a-token-with-no-floor");
  assert.deepEqual([settings.get("server", "signing"), settings.get("server", "token")], [signing, "a-token-with-no-floor"]);
  const rows = await store.triggerSettings.get("slackish");
  assert.ok(!JSON.stringify(rows).includes(signing.slice("whsec_".length)) && !JSON.stringify(rows).includes("a-token-with-no-floor"), "only sealed in the rows");
  await assert.rejects(() => settings.set("server", "signing", `whsec_${randomBytes(MIN_KEY_BYTES - 1).toString("base64")}`), (e) => e.code === "input_invalid" && e.extra.fields[0].reason === "too_short");
  assert.equal(settings.get("server", "signing"), signing, "the kept value stands");
  const next = sealedSettingsOverStore(store, "slackish", spec, KEY, (f) => said.push(f));
  await next.load();
  assert.deepEqual([next.get("server", "signing"), next.get("server", "token")], [signing, "a-token-with-no-floor"], "the next store reads them back");
  assert.deepEqual(said, [], "nothing to say");
});

test("a verification key is kept only as a whsec_ secret: a raw key is 422; a whsec_ one verifies", async (t) => {
  const { store } = await storeOn(t);
  const settings = sealedSettingsOverStore(store, "slackish", spec, KEY, () => {});
  await settings.load();
  await assert.rejects(() => settings.set("server", "signing", randomBytes(32).toString("base64")), (e) => e.code === "input_invalid" && e.extra.fields[0].reason === "invalid");
  assert.equal(settings.get("server", "signing"), undefined, "nothing kept");
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  await settings.set("server", "signing", secret);
  const [id, at, body] = ["msg_1", String(Math.floor(Date.now() / 1000)), Buffer.from("{}")];
  assert.equal(verify(settings.get("server", "signing"), { "webhook-id": id, "webhook-timestamp": at, "webhook-signature": signatureOf(secret, id, at, body) }, body, Date.now()), undefined, "it verifies");
});

test("a given value the redaction would pass over is refused, 422: whitespace in it, or under 8 bytes", async (t) => {
  const { store } = await storeOn(t);
  const settings = sealedSettingsOverStore(store, "slackish", spec, KEY, () => {});
  await settings.load();
  for (const value of [" x", "short", "a token with spaces in it", "tab\there-and-long"]) {
    await assert.rejects(() => settings.set("server", "token", value), (e) => e.code === "input_invalid" && e.extra.fields[0].field === "token", JSON.stringify(value));
  }
  assert.equal(settings.get("server", "token"), undefined, "nothing kept");
});

test("mint writes a new secret sealed and returns it once; remove drops a scope's rows", async (t) => {
  const { store } = await storeOn(t);
  const triggerSpec = { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES }, token: {} } };
  const settings = sealedSettingsOverStore(store, "slackish", triggerSpec, KEY, () => {});
  await settings.load();
  const minted = await settings.mint("trg_1", "secret");
  assert.ok(minted.startsWith("whsec_"), "a Standard Webhooks secret");
  assert.equal(settings.get("trg_1", "secret"), minted);
  await settings.remove("trg_1");
  assert.equal(settings.get("trg_1", "secret"), undefined, "gone");
  assert.deepEqual((await store.triggerSettings.get("slackish")).map((row) => row.scope.replace(/:\d+$/, ":<n>")), ["retired:trg_1:<n>"], "its live row is gone; its value is kept retired");
  assert.ok(settings.values().includes(minted), "but the rotated value is still redacted this process's life");
});

test("a value sealed under another seal key does not open here: unset, marked unopened and said once, until it is set again; removing its scope drops its rows", async (t) => {
  const { store } = await storeOn(t);
  const minting = { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES } } };
  const before = sealedSettingsOverStore(store, "hookish", minting, randomBytes(32), () => {});
  await before.load();
  await before.mint("trg_one", "secret");
  await before.mint("trg_two", "secret");
  const said = [];
  const here = sealedSettingsOverStore(store, "hookish", minting, KEY, (f) => said.push(f));
  await here.load();
  assert.equal(here.get("trg_one", "secret"), undefined, "unset here");
  assert.deepEqual([here.unopenedAt("trg_one", "secret"), here.unopenedAt("trg_none", "secret")], [true, false]);
  assert.deepEqual(said.map((f) => [f.condition, f.scope]), [["trigger_setting_unopened", "trg_one"], ["trigger_setting_unopened", "trg_two"]]);
  const fresh = await here.mint("trg_one", "secret");
  assert.deepEqual([here.get("trg_one", "secret"), here.unopenedAt("trg_one", "secret")], [fresh, false], "a new one opens");
  await here.remove("trg_two");
  assert.equal(here.unopenedAt("trg_two", "secret"), false);
  assert.deepEqual((await store.triggerSettings.get("hookish")).map((row) => row.scope), ["trg_one"], "the unopened scope's rows went with it");
});

test("store conformance: a retired secret (rotated, or its trigger deleted) is kept sealed in its own retired scope, survives the delete and a restart, and is never a setting", async (t) => {
  const { store } = await storeOn(t);
  const minting = { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES } } };
  const settings = sealedSettingsOverStore(store, "hookish", minting, KEY, () => {});
  await settings.load();
  const first = await settings.mint("trg_one", "secret");
  const second = await settings.mint("trg_one", "secret");
  const gone = await settings.mint("trg_two", "secret");
  await settings.remove("trg_two");
  const rows = await store.triggerSettings.get("hookish");
  // Retired rows each keep a scope a trigger's delete never matches; no row holds a value in the clear.
  const retired = rows.filter((row) => row.scope.startsWith("retired:"));
  assert.deepEqual(retired.map((row) => [row.scope.split(":")[1], row.field]).sort(), [["trg_one", "secret"], ["trg_two", "secret"]]);
  assert.ok(!JSON.stringify(rows).includes(first.slice("whsec_".length)) && !JSON.stringify(rows).includes(gone.slice("whsec_".length)), "sealed");
  assert.deepEqual(rows.filter((row) => !row.scope.startsWith("retired:")).map((row) => row.scope), ["trg_one"], "the live rows: trg_one's current secret alone");
  // The next store (a restart): each retired value is in the redaction list again, and none is a setting.
  const next = sealedSettingsOverStore(store, "hookish", minting, KEY, () => {});
  await next.load();
  for (const value of [first, second, gone]) assert.ok(next.values().includes(value), "redacted after a restart");
  assert.deepEqual([next.get("trg_one", "secret"), next.get("trg_two", "secret")], [second, undefined], "a retired value is never a setting");
  assert.ok(![...rows.map((row) => row.scope)].some((scope) => scope.startsWith("retired:") && next.get(scope, "secret") !== undefined), "nor read under its retired scope");
  // Each retired row is sealed under its own scope: opened under the live row's, it does not open.
  const aside = sealedSettingsOverStore({ triggerSettings: { get: async () => retired.map((row) => ({ ...row, scope: "trg_one" })), put: async () => {}, removeScope: async () => {} }, flush: async () => {} }, "hookish", minting, KEY, () => {});
  await aside.load();
  assert.equal(aside.get("trg_one", "secret"), undefined, "its AAD is its own");
});

test("store conformance: two rotations of one trigger's secret at once each retire the value they replace, in two distinct retired rows, both cut after a restart", async (t) => {
  const { store } = await storeOn(t);
  const minting = { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES } } };
  const settings = sealedSettingsOverStore(store, "hookish", minting, KEY, () => {});
  await settings.load();
  const first = await settings.mint("trg_one", "secret");
  // Two Rotates of the same trigger in the same moment: neither waits for the other.
  const [a, b] = await Promise.all([settings.mint("trg_one", "secret"), settings.mint("trg_one", "secret")]);
  const now = settings.get("trg_one", "secret");
  assert.ok([a, b].includes(now), "one of the two is the secret now");
  const replaced = [first, a, b].filter((value) => value !== now);
  const retired = (await store.triggerSettings.get("hookish")).filter((row) => row.scope.startsWith("retired:"));
  assert.equal(new Set(retired.map((row) => row.scope)).size, 2, "two distinct retired rows, one per value replaced");
  const next = sealedSettingsOverStore(store, "hookish", minting, KEY, () => {});
  await next.load();
  for (const value of replaced) assert.ok(next.values().includes(value), "each value replaced is cut after a restart");
  assert.equal(next.get("trg_one", "secret"), now);
});

test("openServerSecretsOverStore wires each adapter's store settings into the redaction list", async (t) => {
  const { store } = await storeOn(t);
  const data = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "server-secrets-store-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const adapters = [{ id: "slackish", settings: spec }];
  const { secrets, settings } = await openServerSecretsOverStore(store, data, { AGENTRUN_SEAL_KEY: KEY.toString("base64") }, adapters, () => {});
  const slack = settings.get("slackish");
  assert.ok(slack, "the adapter's settings are returned");
  await slack.set("server", "token", "a-secret-bot-token-value");
  assert.ok(secrets.values().includes("a-secret-bot-token-value"), "the set value is in the redaction list");
});

const { privateKey: PEM_KEY } = (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const appSpec = { scope: "server", fields: { app_id: { public: true }, installations: { public: true }, private_key: { format: "pem" }, webhook_secret: {} } };

test("a public field is kept sealed of any length and whitespace, and never listed as a secret; a PEM field takes only a PEM key and lists it whole and by its lines", async (t) => {
  const { store } = await storeOn(t);
  const settings = sealedSettingsOverStore(store, "github", appSpec, KEY, () => {});
  await settings.load();
  await settings.set("server", "app_id", "42");
  await settings.set("server", "installations", '[{"id":7, "account":"acme"}]');
  await settings.set("server", "private_key", PEM_KEY);
  await settings.set("server", "webhook_secret", "a-webhook-secret-of-the-app");
  await assert.rejects(() => settings.set("server", "private_key", "not a key"), (e) => e.code === "input_invalid" && e.extra.fields[0].field === "private_key");
  assert.equal(settings.get("server", "app_id"), "42");
  assert.deepEqual(settings.values(), ["a-webhook-secret-of-the-app"], "public fields and the PEM key are not in the floored list");
  const lines = PEM_KEY.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("-----"));
  assert.deepEqual(settings.pemValues(), [PEM_KEY, ...lines], "the key whole and each base64 line, the short last one too");
  const next = sealedSettingsOverStore(store, "github", appSpec, KEY, () => {});
  await next.load();
  assert.equal(next.get("server", "private_key"), PEM_KEY, "read back in the next store");
  await next.remove("server");
  assert.deepEqual(next.pemValues(), [PEM_KEY, ...lines], "a removed key is still listed");
});

test("openServerSecretsOverStore lists a PEM key whole and by its lines, with no floor", async (t) => {
  const { store } = await storeOn(t);
  const data = await mkdtemp(join(tmpdir(), "sss-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const adapters = [{ id: "github", settings: appSpec }];
  const { secrets, settings } = await openServerSecretsOverStore(store, data, { AGENTRUN_SEAL_KEY: KEY.toString("base64") }, adapters, () => {});
  await settings.get("github").set("server", "private_key", PEM_KEY);
  const last = PEM_KEY.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("-----")).at(-1);
  assert.ok(secrets.values().includes(PEM_KEY) && secrets.values().includes(last), "whole, and the short last line");
});

test("a scope read again is as another server on the store left it: a value set, one replaced (still redacted), one removed; the other scopes stand", async (t) => {
  const { store } = await storeOn(t);
  const open = async () => {
    const settings = sealedSettingsOverStore(store, "slackish", spec, KEY, () => {});
    await settings.load();
    return settings;
  };
  const one = await open();
  await one.set("trg_a", "token", "the-first-token");
  const two = await open();
  await one.set("trg_a", "token", "the-second-token");
  await one.set("trg_b", "token", "another-token-b");
  assert.equal(two.get("trg_a", "token"), "the-first-token");
  await two.refresh("trg_a");
  assert.deepEqual([two.get("trg_a", "token"), two.get("trg_b", "token")], ["the-second-token", undefined]);
  assert.deepEqual(two.values().sort(), ["the-first-token", "the-second-token"]);
  await one.remove("trg_a");
  await two.refresh("trg_a");
  assert.equal(two.get("trg_a", "token"), undefined);
  assert.ok(two.values().includes("the-second-token"));
});

test("a scope another server made is removed by one that never read it", async (t) => {
  const { store } = await storeOn(t);
  const two = sealedSettingsOverStore(store, "slackish", spec, KEY, () => {});
  await two.load();
  const one = sealedSettingsOverStore(store, "slackish", spec, KEY, () => {});
  await one.set("trg_a", "token", "a-token-of-server-one");
  await two.remove("trg_a");
  assert.deepEqual((await store.triggerSettings.get("slackish", "trg_a")), []);
  assert.ok(two.values().includes("a-token-of-server-one"));
});

test("store conformance: a secret one server rotated and another then replaced or removed is cut after a restart, each in a row of its own", async (t) => {
  const { store } = await storeOn(t);
  const minting = { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES } } };
  const server = async () => {
    const settings = sealedSettingsOverStore(store, "hookish", minting, KEY, () => {});
    await settings.load();
    return settings;
  };
  // Both start before the trigger is made on the first.
  const [one, two] = [await server(), await server()];
  const held = [await one.mint("trg_one", "secret"), await one.mint("trg_one", "secret"), await two.mint("trg_one", "secret")];
  await one.remove("trg_one");
  const rows = await store.triggerSettings.get("hookish");
  assert.equal(rows.filter((row) => row.scope.startsWith("retired:trg_one:")).length, 3);
  const values = (await server()).values();
  for (const [i, value] of held.entries()) assert.ok(values.includes(value), `secret ${i + 1}`);
});
