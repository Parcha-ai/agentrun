// Archil's sandbox on a Mode 2 server takes what the server already holds for Archil: its region from the Archil
// settings (archil-settings.ts archilProviderSettings, providerSettingsNow), and its ARCHIL_API_KEY from the account key
// Mode 2 keeps (key-meta.ts: the archil.api_key row when no key is saved under the provider's own name). Each place a
// provider is built or judged reads them so: the claim's readiness (resolve-computer.ts computerReadiness), the boxes
// (place-offers.ts), and every maker outside a claim (the janitor's sweeps, a run's end). In Mode 1 it is not set up,
// naming its region. No vendor is called.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { ARCHIL_API_KEY_ROW, archilProviderSettings, providerSettingsNow, saveArchilSettings } = await import("../dist/archil-settings.js");
const { keyMetaOf, keyReader } = await import("../dist/key-meta.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { placeOffers } = await import("../dist/place-offers.js");
const { claimKinds, computerReadiness } = await import("../dist/workspace/index.js");

const SEAL = Buffer.from(randomBytes(32));

test("the Archil sandbox's ARCHIL_API_KEY is the account key Mode 2 keeps, when none is saved under its own name; the environment's wins, and its own row wins over the account's", async (t) => {
  const { store } = await storeOn(t);
  const read = keyReader(store, SEAL, {});
  assert.equal(await read("ARCHIL_API_KEY"), undefined, "nothing saved");
  await putSealedKey(store, SEAL, ARCHIL_API_KEY_ROW, "account-key");
  assert.equal(await read("ARCHIL_API_KEY"), "account-key", "the account key Mode 2 keeps");
  assert.equal(await keyReader(store, SEAL, { ARCHIL_API_KEY: "env-key" })("ARCHIL_API_KEY"), "env-key", "the environment's first");
  assert.equal(await keyReader(store, undefined, {})("ARCHIL_API_KEY"), undefined, "no seal key opens nothing");
  assert.equal(await read("E2B_API_KEY"), undefined, "no other key reads another row");
  await putSealedKey(store, SEAL, "ARCHIL_API_KEY", "own-key");
  assert.equal(await read("ARCHIL_API_KEY"), "own-key", "a key saved under its own name");
  const [meta] = await keyMetaOf(store, [{ secret: "computer:archil:ARCHIL_API_KEY", env: "ARCHIL_API_KEY", row: "ARCHIL_API_KEY" }], {});
  assert.equal(meta.set, true);
});

test("Settings shows the Archil sandbox's key set from the account key alone, as the console saved it", async (t) => {
  const { store } = await storeOn(t);
  const slot = { secret: "computer:archil:ARCHIL_API_KEY", env: "ARCHIL_API_KEY", row: "ARCHIL_API_KEY" };
  assert.equal((await keyMetaOf(store, [slot], {}))[0].set, false);
  await putSealedKey(store, SEAL, ARCHIL_API_KEY_ROW, "account-key");
  const [meta] = await keyMetaOf(store, [slot], {});
  assert.deepEqual([meta.set, meta.source], [true, "console"]);
});

test("Archil's region is Mode 2's: none in Mode 1, the saved row's, the environment's over it", async (t) => {
  const { store } = await storeOn(t);
  assert.deepEqual(archilProviderSettings(undefined), {});
  assert.deepEqual(await providerSettingsNow({ modalApp: "app" }, store, {}), { modalApp: "app" }, "Mode 1: none added");
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.example/a" });
  assert.deepEqual(await providerSettingsNow({ modalApp: "app" }, store, {}), { modalApp: "app", archilRegion: "aws-us-east-1" });
  assert.deepEqual(await providerSettingsNow(undefined, store, { AGENTRUN_ARCHIL_REGION: "aws-eu-west-1" }), { archilRegion: "aws-eu-west-1" }, "the environment's settings win");
  assert.deepEqual(await providerSettingsNow(undefined, {}, { AGENTRUN_ARCHIL_REGION: "aws-eu-west-1" }), { archilRegion: "aws-eu-west-1" }, "no store: the environment's");
  const broken = { settings: { get: async () => { throw new Error("store down"); } } };
  assert.deepEqual(await providerSettingsNow({ modalApp: "app" }, broken, {}), { modalApp: "app" }, "a store that can't be read adds none");
});

test("the Archil box is available with its key and the region Mode 2 names, and not set up without the region", async () => {
  const env = { AGENTRUN_BOXES: "archil", ARCHIL_API_KEY: "fake-test-key" };
  const offer = async (settings) => (await placeOffers(env, { ...(settings ? { settings } : {}) })).find((one) => one.id === "archil");
  const none = await offer(undefined);
  assert.equal(none.available, false);
  assert.match(none.reason, /archilRegion/);
  assert.deepEqual(await offer(archilProviderSettings({ region: "aws-us-east-1" })), { id: "archil", available: true, reason: "configured; not probed at start" });
});

test("a run's readiness takes the server's settings: an Archil sandbox in Mode 2 is refused naming its region without them, and ready with Mode 2's", async () => {
  const keyOf = async (name) => (name === "ARCHIL_API_KEY" ? "fake-test-key" : undefined);
  const setting = { kind: "sandbox", provider: "archil" };
  const without = await computerReadiness(setting, 2, claimKinds({}), keyOf);
  assert.match(without.refused ?? "", /archilRegion/, JSON.stringify(without));
  assert.deepEqual(await computerReadiness(setting, 2, claimKinds({}), keyOf, undefined, undefined, undefined, archilProviderSettings({ region: "aws-us-east-1" })), { ok: true });
});

test("a Mode 2 region with no serverless exec names no region for Archil's sandbox: it is not set up there until one is proven", () => {
  assert.deepEqual(archilProviderSettings({ region: "gcp-us-central1" }), {});
  assert.deepEqual(archilProviderSettings({ region: "aws-us-west-2" }), { archilRegion: "aws-us-west-2" });
});
