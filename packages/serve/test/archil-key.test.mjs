// The one Archil account-key resolver (workspace/archil-key.ts) every reader of the key goes through: the Archil routes'
// test, the server's read-only view of a run's folder, and the claim with its per-run mount credential. The server's
// environment first (ARCHIL_API_KEY, not empty), then the sealed "archil.api_key" row opened with the seal key; refused
// in words naming what to save, never a value. Over a real store on a temp file; nothing leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { putSealedKey } from "../dist/server-keys.js";
import { ARCHIL_API_KEY_ROW, ArchilClaimRefused, archilApiKey } from "../dist/workspace/index.js";
import { archilAccount } from "../dist/workspace/archil-key.js";
import { controlOf } from "../dist/workspace/archil-mount-credential.js";
import { listOneDisk } from "../dist/workspace/archil-disks.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { storeOn } from "./store-helpers.mjs";

const SAVED = "archil-saved-key-0001";
const FROM_ENV = "archil-env-key-0002";
const DEFAULTS = { region: "gcp-us-central1", s3Url: "https://s3.default.example", image: `example/exec@sha256:${"c".repeat(64)}` };
const EAST = "aws-us-east-1";

test("an extra region uses its own key, control plane, S3 and exec capability alongside the default", async (t) => {
  const { store } = await storeOn(t);
  const options = { defaults: DEFAULTS, store, sealKey: undefined, env: { ARCHIL_API_KEY: SAVED, ARCHIL_API_KEY_AWS_US_EAST_1: ` ${FROM_ENV} ` } };
  const east = await archilAccount(EAST, options);
  const home = await archilAccount(DEFAULTS.region, options);
  assert.equal(east.image, DEFAULTS.image, "the server's pinned exec image applies in every region");
  assert.deepEqual([east.region, east.s3Url, east.hasExec, controlOf(east.control)], [
    EAST, "https://s3.green.us-east-1.aws.prod.archil.com", true, "https://control.green.us-east-1.aws.prod.archil.com",
  ]);
  assert.deepEqual([home.region, home.s3Url, home.hasExec, controlOf(home.control)], [
    DEFAULTS.region, DEFAULTS.s3Url, false, "https://control.blue.us-central1.gcp.prod.archil.com",
  ]);
  const fake = archilControlFetch();
  for (const account of [east, home]) await listOneDisk({ ...account.control, fetch: fake.fetch });
  assert.deepEqual(fake.requests.map((one) => one.authorization), [`Bearer ${FROM_ENV}`, `Bearer ${SAVED}`]);
  assert.ok(!JSON.stringify([east, home]).includes(FROM_ENV), "no plain key in an account description");
  assert.deepEqual(await store.settings.all({ prefix: "archil" }), [], "environment settings never write a row");
});

for (const defaultKey of [undefined, FROM_ENV]) {
  test(`an additional account requires its own environment key even when the server has ${defaultKey ? "an environment and " : ""}saved keys`, async (t) => {
    const { store } = await storeOn(t);
    const sealKey = randomBytes(32);
    const env = { ...(defaultKey ? { ARCHIL_API_KEY: defaultKey } : {}), ARCHIL_API_KEY_AWS_US_EAST_1: "  " };
    const options = { defaults: DEFAULTS, store, sealKey, env };
    await putSealedKey(store, sealKey, ARCHIL_API_KEY_ROW, SAVED);
    await putSealedKey(store, sealKey, "archil.api_key.aws-us-east-1", "fake-unrelated");
    assert.equal((await archilAccount(DEFAULTS.region, options)).control.key(), defaultKey ?? SAVED);
    // Neither the default account's environment key nor its saved one may stand in for the region's own.
    await assert.rejects(archilAccount(EAST, options), (error) =>
      error instanceof ArchilClaimRefused && /ARCHIL_API_KEY_AWS_US_EAST_1/.test(error.message)
        && ![SAVED, FROM_ENV].some((key) => error.message.includes(key)));
  });
}

test("a key alone cannot select an unknown Archil control plane", async (t) => {
  const { store } = await storeOn(t);
  const options = { defaults: DEFAULTS, store, sealKey: undefined, env: { ARCHIL_API_KEY_OTHER_REGION: FROM_ENV } };
  await assert.rejects(archilAccount("other-region", options), (error) =>
    error instanceof ArchilClaimRefused && /Unknown Archil region/.test(error.message) && !error.message.includes(FROM_ENV));
});

test("the environment first, then the sealed row; an empty variable is not a key", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, ARCHIL_API_KEY_ROW, SAVED);
  assert.deepEqual(await archilApiKey({ env: { ARCHIL_API_KEY: FROM_ENV }, keys: store.sealedKeys, sealKey }), { value: FROM_ENV, source: "env" });
  assert.deepEqual(await archilApiKey({ env: { ARCHIL_API_KEY: "  " }, keys: store.sealedKeys, sealKey }), { value: SAVED, source: "console" });
  assert.deepEqual(await archilApiKey({ keys: store.sealedKeys, sealKey }), { value: SAVED, source: "console" });
  assert.deepEqual(await archilApiKey({ env: { ARCHIL_API_KEY: FROM_ENV }, keys: { get: () => assert.fail("the row is not read when the environment gives the key") }, sealKey: undefined }), { value: FROM_ENV, source: "env" }, "no seal key needed");
});

test("refused in words naming what to save, never a value: no key, no seal key, a row that does not open", async (t) => {
  const { store } = await storeOn(t);
  const refused = (promise, words) => assert.rejects(promise, (error) => error instanceof ArchilClaimRefused && words.test(error.message) && !error.message.includes(SAVED));
  await refused(archilApiKey({ keys: store.sealedKeys, sealKey: randomBytes(32) }), /no archil\.api_key key is saved.*ARCHIL_API_KEY/);
  await putSealedKey(store, randomBytes(32), ARCHIL_API_KEY_ROW, SAVED);
  await refused(archilApiKey({ keys: store.sealedKeys, sealKey: undefined }), /seal key/);
  await refused(archilApiKey({ keys: store.sealedKeys, sealKey: randomBytes(32) }), /does not open/);
});
