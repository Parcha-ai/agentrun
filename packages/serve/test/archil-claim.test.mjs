// The Archil claim step (workspace/archil-claim.ts): a claim's Archil key is the one archilApiKey resolves
// (workspace/archil-key.ts, its only reader): the environment's ARCHIL_API_KEY first, as the claim is given it, else the
// store's sealed_keys row, opened with the runner's seal key. It is held in the claim's memory only and dropped at
// release; the cases here give no environment, so the key is the sealed row's. The disk
// token a mount takes is no saved row: it is minted per run at Archil's control API (a loopback fake here) when a mount
// first asks, and revoked by its identifier.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { sealColumn, sealedAt } from "../dist/store/seal.js";
import * as archilSettings from "../dist/archil-settings.js";
import { ARCHIL_API_KEY_ROW, ArchilClaimRefused, archilClaim, openRunWorkspace, RunnerClosing } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const { ARCHIL_API_KEY_ROW: SETTINGS_API_ROW, DEFAULT_ARCHIL_EXEC_IMAGE, loadArchilSettings, saveArchilSettings } = archilSettings;
import { removeRunMountTokens } from "../dist/workspace/archil-mount-credential.js";
import { sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { agentDiskStore, archilControlFake } from "./archil-control-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
/** A redactor that holds no value: what the Mode 2 Workspace writes goes as it is (held-files.ts). */
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

const KEY = randomBytes(32);
const API = "fake-test-key-api-0001";
/** The token the fake control API mints first. */
const TOKEN = "fake-minted-token-1";

/** A loopback fake of Archil's control API, closed with the test: claimOf makes it the claim's control, and the claim's
 *  mount option names the run and its epoch. */
async function controlOn(t, options) {
  const fake = await archilControlFake(options);
  t.after(() => fake.close());
  return { fake, mount: { runId: "run-1", epoch: 3, ttlMs: 86_400_000, fake } };
}
/** The control plane of a claim made with no mount (no credential to mint): a loopback fake still, so its read of the
 *  disk never leaves the process. */
let noMountControl;
after(() => noMountControl?.close());
const shared = async () => (noMountControl ??= await archilControlFake());
/** That loopback as a claim's control option. */
const loopback = async () => ({ baseUrl: (await shared()).baseUrl });
/** The Archil settings as the store keeps them (archil-settings.ts), and the disk the run's launch record names as its
 *  agent's (run-disk.ts: read at Archil once at the claim, never made). */
const SETTINGS = { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const DISK = "dsk-0000000000000001";
/** The agent's disk is stored on it (archil-settings.ts agentDiskOf), as its launch recorded it. */
const RUN = { agentId: "agent-1", launch: { diskId: DISK, kind: "agent" }, store: agentDiskStore("agent-1", DISK) };
const PINNED = `docker.io/library/debian@sha256:${"9e".repeat(32)}`;

/** The sealed_keys rows as the store holds them: each sealed under `key` for its own row. */
const rowsOf = (key = KEY, values = { [ARCHIL_API_KEY_ROW]: API }) =>
  new Map(Object.entries(values).map(([name, value]) => [name, sealColumn(key, sealedAt.sealedKey(name), value)]));

/** The store's clock in these tests, and the settings rows a claim leaves for the janitor. */
const CLOCK = 1_000_000;
const settingsOn = (rows) => ({
  all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
  putIfAbsent: async (key, value) => { if (!rows.has(key)) rows.set(key, value); return rows.get(key); },
  removeIf: async (key, was) => rows.get(key) === was && rows.delete(key),
});

/** A claim over `rows`, with the disk it makes captured instead of made (no call leaves the process). The claim reads its
 *  disk at the control plane once (run-disk.ts); that read is checked here and left out of the fake's record, so a test
 *  counts the mount credential's requests alone. */
async function claimOf({ rows = rowsOf(), settings = SETTINGS, sealKey = KEY, signal = new AbortController().signal, mount, env, disk, claimGone, leftAtLoss, olderMs, settingsRows = new Map(), clock = () => CLOCK } = {}) {
  const asked = [];
  const made = [];
  const { fake = await shared(), ...run } = mount ?? {};
  const from = fake.requests.length;
  const claim = await archilClaim({
    settings,
    keys: { get: async (name) => { asked.push(name); return rows.get(name); }, clock: async () => clock() },
    sealKey,
    signal,
    ...(claimGone ? { claimGone } : {}),
    ...(leftAtLoss ? { leftAtLoss } : {}),
    ...(olderMs ? { olderMs } : {}),
    makeDisk: (options) => { made.push(options); return disk ?? { id: options.disk, made: true }; },
    run: { ...RUN, store: { settings: { ...RUN.store.settings, ...settingsOn(settingsRows) } } },
    control: { baseUrl: fake.baseUrl },
    ...(mount ? { mount: run } : {}),
    ...(env ? { env } : {}),
  });
  assert.deepEqual(fake.requests.slice(from).map((one) => [one.method, one.path]), [["GET", `/api/disks/${DISK}`]], "the claim reads its disk once");
  fake.requests.splice(from);
  return { claim, asked, made };
}

test("archil claim: the disk is made from the settings, and its key is the sealed api key row, opened with the seal key", async () => {
  const { claim, asked, made } = await claimOf();
  assert.equal(made.length, 1);
  assert.deepEqual([made[0].disk, made[0].region, made[0].s3BaseUrl], [DISK, SETTINGS.region, SETTINGS.s3Url]);
  assert.equal(typeof made[0].key, "function", "the key is a function the seam asks on every call");
  assert.equal(await made[0].key(), API);
  assert.equal(claim.disk.id, DISK);
  assert.deepEqual([claim.region, claim.image], [SETTINGS.region, { baseImage: DEFAULT_ARCHIL_EXEC_IMAGE }], "no image saved: serve's default, not Archil's");
  assert.deepEqual(asked, [ARCHIL_API_KEY_ROW], "only the account key: no disk token row is read");
});

test("archil claim: the key rows are the store's one set of names, and a saved image is pinned by digest or refused", async () => {
  assert.equal(ARCHIL_API_KEY_ROW, SETTINGS_API_ROW);
  assert.equal(ARCHIL_API_KEY_ROW, "archil.api_key");
  assert.equal(archilSettings.ARCHIL_DISK_TOKEN_ROW, undefined, "no disk token row: the mount credential is minted per run");
  const { claim } = await claimOf({ settings: { ...SETTINGS, image: PINNED } });
  assert.deepEqual(claim.image, { baseImage: PINNED });
  for (const image of ["debian:trixie", "debian@sha256:short", ""]) {
    await assert.rejects(claimOf({ settings: { ...SETTINGS, image } }), (error) => error instanceof ArchilClaimRefused && /pinned by digest/.test(error.message), image);
  }
});

test("archil claim: with no image saved, a run's exec runs in serve's default image, one with git 2.43 or later; a saved image replaces it", async () => {
  // Archil's own exec image has git 2.34.1, below a bash policy's floor (bash-read-only.ts POLICY_GIT_FLOOR), so the
  // default is a public image pinned by digest whose git was read from its layers: buildpack-deps:trixie-scm, git 2.47.3.
  assert.match(DEFAULT_ARCHIL_EXEC_IMAGE, /^buildpack-deps@sha256:[0-9a-f]{64}$/);
  const execImages = async (settings) => {
    const disk = new FakeArchilDisk();
    const { claim } = await claimOf({ settings, disk });
    const { workspace, end } = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: "acme-0123456789abcdef", runId: "r1", log: () => {}, archil: claim });
    await workspace.exec(["true"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 10_000 });
    await end();
    return disk.calls.filter((call) => call.op === "exec").map((call) => call.image);
  };
  assert.deepEqual(await execImages(SETTINGS), [{ baseImage: DEFAULT_ARCHIL_EXEC_IMAGE }], "no image saved: the exec carries serve's default");
  assert.deepEqual(await execImages({ ...SETTINGS, image: PINNED }), [{ baseImage: PINNED }], "the owner's saved image replaces the default");
});

test("archil claim: over the settings row the server saved (archil-settings.ts)", async (t) => {
  const { store } = await storeOn(t);
  await saveArchilSettings(store, { ...SETTINGS, image: PINNED });
  const { claim, made } = await claimOf({ settings: await loadArchilSettings(store) });
  assert.deepEqual([made[0].disk, made[0].region, made[0].s3BaseUrl, claim.image], [DISK, SETTINGS.region, SETTINGS.s3Url, { baseImage: PINNED }]);
});

test("archil claim: the mount credential is minted when a mount first asks, once, held in the redaction set, and revoked by its identifier", async (t) => {
  const { fake, mount } = await controlOn(t);
  const { claim, asked } = await claimOf({ mount });
  assert.equal(fake.requests.length, 0, "nothing minted before a mount asks");
  assert.equal(await claim.token(), TOKEN);
  assert.equal(await claim.token(), TOKEN);
  assert.deepEqual(fake.requests.map((one) => [one.method, one.body?.nickname, one.body?.ttl]), [["POST", "agentrun:run-1:3", "86400s"]], "minted once, for the run and this claim\'s epoch, with the ttl");
  assert.deepEqual(asked, [ARCHIL_API_KEY_ROW], "no disk token row is read");
  assert.deepEqual([...claim.secrets].sort(), [API, TOKEN].sort());
  await claim.revoke();
  await claim.revoke();
  assert.deepEqual(fake.requests.slice(1).map((one) => [one.method, one.query.identifier]), [["DELETE", "tok-1"], ["GET", undefined]], "removed once by its identifier, then the run's earlier epochs looked for; a second revoke has nothing to remove");
  assert.equal(fake.users.size, 0);
  assert.ok(!claim.secrets.has(TOKEN), "the token is no longer held");
});

test("archil claim: an ARCHIL_API_KEY in the server's environment is the account key, for the disk and the mint alike; no row is read", async (t) => {
  const { fake, mount } = await controlOn(t);
  const ENV_KEY = "fake-test-key-archil-from-env-0001";
  const { claim, asked, made } = await claimOf({ mount, rows: new Map(), env: { ARCHIL_API_KEY: ENV_KEY } });
  assert.equal(await made[0].key(), ENV_KEY, "the disk's key");
  await claim.token();
  claim.mounted();
  await until(() => fake.requests.length === 2, "the mount asked for no list");
  assert.deepEqual(fake.requests.map((one) => one.authorization), [`Bearer ${ENV_KEY}`, `Bearer ${ENV_KEY}`], "the same key mints and lists");
  assert.deepEqual(asked, [], "no saved row is read");
  // An empty variable is no key: the saved one is read.
  const saved = await claimOf({ mount, env: { ARCHIL_API_KEY: "  " } });
  assert.equal(await saved.made[0].key(), API);
});

test("archil claim: a revoke with nothing minted removes nothing", async (t) => {
  const { fake, mount } = await controlOn(t);
  const { claim } = await claimOf({ mount });
  await claim.revoke();
  assert.deepEqual(fake.requests, []);
});

test("archil claim: a claim that cannot open its key is refused in words, before any disk is made", async () => {
  const refused = async (options, words) => {
    const made = [];
    await assert.rejects(
      archilClaim({ settings: SETTINGS, keys: { get: async (name) => options.rows?.get(name) }, sealKey: KEY, signal: new AbortController().signal, run: RUN, ...options, makeDisk: (o) => { made.push(o); return { id: o.disk }; } }),
      (error) => error instanceof ArchilClaimRefused && words.test(error.message) && !error.message.includes(API),
    );
    assert.deepEqual(made, [], "no disk was made");
  };
  await refused({ settings: undefined, rows: rowsOf() }, /Archil disk is not set up/);
  await refused({ sealKey: undefined, rows: rowsOf(), keys: { get: async () => assert.fail("no row is read without a seal key") } }, /seal key/);
  await refused({ rows: new Map() }, new RegExp(`no ${ARCHIL_API_KEY_ROW.replace(".", "\\.")} key is saved`));
  await refused({ rows: rowsOf(randomBytes(32)) }, /does not open/);
  // A value sealed for another row does not open as this one.
  const moved = new Map([[ARCHIL_API_KEY_ROW, sealColumn(KEY, sealedAt.sealedKey("archil.other"), API)]]);
  await refused({ rows: moved }, /does not open/);
  // The real disk checks its S3 endpoint when it is made (no call is sent): a bad one refuses the claim.
  await assert.rejects(
    archilClaim({ settings: { ...SETTINGS, s3Url: "http://s3.example.com" }, keys: { get: async (name) => rowsOf().get(name) }, sealKey: KEY, signal: new AbortController().signal, run: RUN, control: await loopback() }),
    (error) => error instanceof ArchilClaimRefused && /S3 endpoint/.test(error.message) && !error.message.includes(API),
  );
});

test("archil claim: over the store's own sealed_keys rows, as the server saved them", async (t) => {
  const { store } = await storeOn(t);
  for (const [name, sealed] of rowsOf()) await store.sealedKeys.put(name, sealed);
  const made = [];
  const claim = await archilClaim({ settings: SETTINGS, keys: store.sealedKeys, sealKey: KEY, signal: new AbortController().signal, run: RUN, control: await loopback(), makeDisk: (options) => { made.push(options); return { id: options.disk }; } });
  assert.equal(await made[0].key(), API);
  assert.equal(claim.disk.id, DISK);
  await store.sealedKeys.remove(ARCHIL_API_KEY_ROW);
  await assert.rejects(
    archilClaim({ settings: SETTINGS, keys: store.sealedKeys, sealKey: KEY, signal: new AbortController().signal, run: RUN, control: await loopback(), makeDisk: () => assert.fail("no disk") }),
    (error) => error instanceof ArchilClaimRefused && /no archil\.api_key key is saved/.test(error.message),
  );
});

test("archil claim: a failed mint refuses the mount that asks for it in words, not the claim, and holds nothing", async (t) => {
  const { fake, mount } = await controlOn(t, { answer: ({ method }) => (method === "POST" ? { status: 403, body: { error: "the account may not add users to this disk", code: "forbidden" } } : undefined) });
  const { claim } = await claimOf({ mount });
  await assert.rejects(claim.token(), (error) => error instanceof ArchilClaimRefused && /This run's folder can't be mounted in its computer: Archil refused to mint the run's mount credential \(403\): the account may not add users to this disk/.test(error.message) && !error.message.includes(API));
  assert.deepEqual(fake.requests.map((one) => one.method), ["POST"]);
  assert.deepEqual([...claim.secrets], [API], "no token held");
});

/** Waits, bounded, for `done` to read true. */
async function until(done, what) {
  for (let tries = 0; !done() && tries < 2000; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), what);
}
const nicknames = (fake) => [...fake.users.values()].map((one) => one.nickname).sort();

test("archil claim: a reclaim leaves the run's earlier credentials until its own is mounted, then removes them; another run's and others are left", async (t) => {
  const existing = [
    { identifier: "tok-old", nickname: "agentrun:run-1:2" },
    { identifier: "tok-older", nickname: "agentrun:run-1:1" },
    { identifier: "tok-other-run", nickname: "agentrun:run-2:1" },
    { identifier: "tok-person", nickname: "a person's own mount" },
  ];
  const { fake, mount } = await controlOn(t, { existing });
  const { claim } = await claimOf({ mount });
  assert.equal(await claim.token(), TOKEN);
  assert.deepEqual(fake.requests.map((one) => [one.method, one.body?.nickname]), [["POST", "agentrun:run-1:3"]], "nothing removed before the mount: the older computer saves the folder under its own");
  claim.mounted();
  await until(() => fake.users.size === 3, "the earlier claims' credentials stayed after the mount");
  assert.deepEqual([...fake.users.keys()].sort(), ["tok-1", "tok-other-run", "tok-person"]);
});

test("archil claim: an older credential whose computer never lets go is removed once the wait is over, and the claim's own works on", async (t) => {
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }] });
  const { claim } = await claimOf({ mount, olderMs: 60 });
  assert.equal(await claim.token(), TOKEN);
  assert.equal(fake.users.size, 2);
  const kept = setInterval(() => {}, 1000);
  t.after(() => clearInterval(kept));
  await until(() => !fake.users.has("tok-old"), "the older credential outlived its wait");
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"]);
});

test("archil claim: a claim whose computer never came up removes its own credential at its revoke, and the older one at the end of its wait", async (t) => {
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }] });
  const { claim } = await claimOf({ mount, olderMs: 400 });
  await claim.token();
  await claim.revoke();
  claim.release();
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:2"], "the older computer may still save under it");
  const kept = setInterval(() => {}, 1000);
  t.after(() => clearInterval(kept));
  await until(() => fake.users.size === 0, "the older credential outlived its wait");
});

test("archil claim: two claims one after the other leave exactly one credential, and one that ended between its mount and the remove leaves its own to the next", async (t) => {
  let refuse = false;
  const { fake, mount } = await controlOn(t, { answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const claims = [];
  for (const epoch of [1, 2, 3]) {
    const { claim } = await claimOf({ mount: { ...mount, epoch } });
    await claim.token();
    // Epoch 2 ends right after its mount, its remove of epoch 1's never done.
    refuse = epoch === 2;
    const asked = fake.requests.length;
    claim.mounted();
    await until(() => fake.requests.slice(asked).some((one) => one.method === (epoch === 1 ? "GET" : "DELETE")), "the mount asked for no remove");
    claims.push(claim);
  }
  await until(() => fake.users.size === 1, "more than one credential stands");
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"]);
  await claims.at(-1).revoke();
  assert.equal(fake.users.size, 0, "the run's end leaves none");
});

/** The janitor's pass over the removes left in `rows`, at `now` on the store's clock. */
const janitorAt = (rows, fake, now) => sweepMountRevokes({ settings: settingsOn(rows), start: {}, now,
  revoke: (runId, left) => removeRunMountTokens({ baseUrl: fake.baseUrl, region: "aws-us-east-1", key: () => API, disk: left.disk }, runId, left.epoch) });

test("archil claim: a runner gone in the middle of the wait, with no later claim: the janitor removes the older credential once the wait is over, not before", async (t) => {
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }] });
  const settingsRows = new Map();
  const { claim } = await claimOf({ mount, olderMs: 60_000, settingsRows });
  await claim.token();
  await until(() => settingsRows.size === 1, "the wait was not written down");
  // The runner is gone here: neither the claim's end nor its timer comes.
  assert.deepEqual((await janitorAt(settingsRows, fake, CLOCK + 59_000)).failed, []);
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:2", "agentrun:run-1:3"], "the older computer may still save under it");
  assert.deepEqual((await janitorAt(settingsRows, fake, CLOCK + 60_000)).failed, []);
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"]);
  assert.equal(settingsRows.size, 0);
});

test("archil claim: a mount takes the written wait away, and so does a lost claim's revoke", async (t) => {
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }] });
  const settingsRows = new Map();
  const controller = new AbortController();
  const { claim } = await claimOf({ mount, signal: controller.signal, settingsRows });
  const token = await claim.token();
  await until(() => settingsRows.size === 1, "the wait was not written down");
  claim.mounted();
  await until(() => settingsRows.size === 0, "the row stayed after the mount");
  controller.abort(new RunnerClosing());
  await until(() => settingsRows.size === 1, "the lost claim's own wait was not written down");
  assert.ok(claim.secrets.has(token), "the credential stays in the redaction set while it works");
  await claim.revoke();
  assert.ok(!claim.secrets.has(token));
  await until(() => settingsRows.size === 0, "the row stayed after the revoke");
  assert.equal(fake.users.size, 0);
});

test("archil claim: a computer kept over a pause longer than the wait keeps its credential: no waiting remove touches it, before or after the next claim takes it back", async (t) => {
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }] });
  const settingsRows = new Map();
  const controller = new AbortController();
  const parked = await claimOf({ mount, signal: controller.signal, leftAtLoss: () => true, olderMs: 60, settingsRows });
  await parked.claim.token();
  parked.claim.mounted();
  await until(() => fake.users.size === 1 && settingsRows.size === 0, "the earlier claim's credential stayed");
  controller.abort(new RunnerClosing());
  parked.claim.release();
  // Longer than the claim's own timers would wait, then a pass long after every wait's time.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const later = CLOCK + 3_600_000;
  assert.deepEqual((await janitorAt(settingsRows, fake, later)).failed, []);
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"], "the kept computer's credential works on");
  const next = await claimOf({ mount: { ...mount, epoch: 4 }, olderMs: 60, settingsRows });
  next.claim.inherit();
  next.claim.mounted();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(settingsRows.size, 0, "taking it back leaves no waiting remove");
  assert.deepEqual((await janitorAt(settingsRows, fake, later)).failed, []);
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"], "and after it was taken back");
  await next.claim.revoke();
  assert.equal(fake.users.size, 0, "removed at the run's end");
});

test("archil claim: Archil refuses the remove at the mount once: the wait's end removes the older credential", async (t) => {
  let refusals = 1;
  const { fake, mount } = await controlOn(t, { existing: [{ identifier: "tok-old", nickname: "agentrun:run-1:2" }], answer: ({ method }) => (method === "DELETE" && refusals-- > 0 ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const settingsRows = new Map();
  const { claim } = await claimOf({ mount, olderMs: 500, settingsRows });
  await claim.token();
  claim.mounted();
  await until(() => refusals === 0, "the mount asked for no remove");
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:2", "agentrun:run-1:3"]);
  const kept = setInterval(() => {}, 1000);
  t.after(() => clearInterval(kept));
  await until(() => fake.users.size === 1, "the wait's end removed nothing");
  assert.deepEqual(nicknames(fake), ["agentrun:run-1:3"]);
  await until(() => settingsRows.size === 0, "the row stayed");
});

test("archil claim: a sandbox made again keeps the lost one's credential until the new one is mounted", async (t) => {
  const { fake, mount } = await controlOn(t);
  const { claim } = await claimOf({ mount });
  await claim.token();
  claim.mounted();
  claim.renew();
  await claim.token();
  assert.equal(fake.users.size, 2, "the lost sandbox may still save under its own");
  claim.mounted();
  await until(() => fake.users.size === 1, "the lost sandbox's credential stayed");
  assert.deepEqual([...fake.users.keys()], ["tok-2"]);
  await claim.revoke();
  assert.equal(fake.users.size, 0);
});

test("archil claim: a sandbox still being made again keeps its credential however long that takes, and one whose claim has ended is the janitor's", async (t) => {
  const { fake, mount } = await controlOn(t);
  const settingsRows = new Map();
  let now = CLOCK;
  const kept = setInterval(() => {}, 1000);
  t.after(() => clearInterval(kept));
  const { claim } = await claimOf({ mount, olderMs: 300, settingsRows, clock: () => now });
  await claim.token();
  claim.mounted();
  claim.renew();
  const token = await claim.token();
  await until(() => settingsRows.size === 1, "no waiting remove was written");
  now += 10_000;
  await until(() => [...settingsRows.values()].some((row) => row.until > now), "the waiting remove's time stayed");
  assert.deepEqual((await janitorAt(settingsRows, fake, now)).failed, []);
  assert.ok(fake.users.has("tok-2"), "the next start mounts under a credential that stands");
  assert.equal(await claim.token(), token, "the one it had");
  claim.release();
  // A start that was reading the folder as the claim ended asks for its own credential after it.
  claim.renew();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await until(() => settingsRows.size === 1, "the waiting remove went with the claim");
  now += 10_000;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok([...settingsRows.values()].every((row) => row.until < now), "no claim moves it on");
  assert.deepEqual((await janitorAt(settingsRows, fake, now)).failed, []);
  assert.equal(fake.users.size, 0);
});

test("archil claim: a lost claim whose computer holds the folder keeps its credential for the computer's last save: removed by the release's revoke, or once the wait is over", async (t) => {
  for (const released of [true, false]) {
    const { fake, mount } = await controlOn(t);
    const controller = new AbortController();
    const { claim } = await claimOf({ signal: controller.signal, mount, olderMs: released ? 60_000 : 150 });
    await claim.token();
    claim.mounted();
    controller.abort(new RunnerClosing());
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fake.users.size, 1, "removed before the computer's last save");
    if (released) await claim.revoke();
    const kept = setInterval(() => {}, 1000);
    t.after(() => clearInterval(kept));
    await until(() => fake.users.size === 0, "the credential stayed");
  }
});

test("archil claim: the workspace view mounts with a read-only disk user of its own: minted read-only with the run's ttl, never the run's token, refused a checkout by Archil, and removed at the revoke", async (t) => {
  const { fake, mount } = await controlOn(t);
  const { claim } = await claimOf({ mount });
  const token = await claim.token();
  const view = await claim.viewToken();
  assert.equal(await claim.viewToken(), view, "minted once per claim");
  assert.notEqual(view, token, "the view never mounts with the run's own token");
  const mints = fake.requests.filter((one) => one.method === "POST");
  assert.deepEqual(mints.map((one) => one.body), [
    { type: "token", nickname: "agentrun:run-1:3", ttl: "86400s" },
    { type: "token", nickname: "agentrun:run-1:3:view", ttl: "86400s", readOnly: true },
  ], "the view's user is read-only, named for the run and its epoch, with the run's lifetime bound");
  assert.equal(fake.checkout(DISK, view), "refused", "Archil refuses a read-only user's client a write delegation: the holder keeps its folder");
  assert.equal(fake.checkout(DISK, token), "taken", "the fake tells the two apart: the run's own token would take it");
  assert.ok(claim.secrets.has(view), "the view's token is in the redaction set");
  await claim.revoke();
  assert.equal(fake.users.size, 0, "both users removed at the revoke");
  assert.ok(!claim.secrets.has(view));
});

test("archil claim: an Archil that answers the view's mint without readOnly: the view is refused in words and that user removed", async (t) => {
  const { fake, mount } = await controlOn(t, { ignoreReadOnly: true });
  const { claim } = await claimOf({ mount });
  await assert.rejects(claim.viewToken(), (error) => error instanceof ArchilClaimRefused && /read-only disk user without readOnly set/.test(error.message) && !error.message.includes("fake-minted-token"));
  assert.equal(fake.users.size, 0, "the writable user it got was removed");
});

test("archil claim: a view mint whose reply was lost, after the folder's was heard: the revoke reads the users list again past Archil's lag and removes the view's user too", async (t) => {
  const { fake, mount } = await controlOn(t, { lagging: 1, loseReply: (body) => typeof body?.nickname === "string" && body.nickname.endsWith(":view") });
  const { claim } = await claimOf({ mount });
  await claim.token();
  await assert.rejects(claim.viewToken(), ArchilClaimRefused);
  assert.deepEqual([...fake.users.values()].map((one) => one.nickname).sort(), ["agentrun:run-1:3", "agentrun:run-1:3:view"], "Archil made the view's user though its reply was lost");
  await claim.revoke();
  assert.deepEqual([...fake.users.keys()], [], "the view's user, missed by the first list, is removed by the read after the lag");
});

test("archil claim: a reclaim removes an earlier epoch's view user too; another run's view user is left", async (t) => {
  const existing = [
    { identifier: "tok-old-view", nickname: "agentrun:run-1:2:view" },
    { identifier: "tok-other-view", nickname: "agentrun:run-2:2:view" },
  ];
  const { fake, mount } = await controlOn(t, { existing });
  const { claim } = await claimOf({ mount });
  await claim.token();
  claim.mounted();
  await until(() => !fake.users.has("tok-old-view"), "the earlier view's user stayed");
  assert.deepEqual([...fake.users.keys()].sort(), ["tok-1", "tok-other-view"]);
});

test("archil claim: a reclaim whose list lags the earlier epoch's mint misses its user; the newer claim's revoke removes it with its own", async (t) => {
  // Archil's list, read right after a mint, may not hold that user yet (the live reclaim of mint-3; mint-4 saw it lag):
  // neither the next claim's read of its disk nor its reclaim's list, both right after.
  const { fake, mount } = await controlOn(t, { lagging: 2 });
  const first = await claimOf({ mount: { ...mount, epoch: 1 } });
  await first.claim.token();
  // A crashed runner: epoch 1's claim is neither revoked nor released. Epoch 2's list is the first read after its mint.
  const second = await claimOf({ mount: { ...mount, epoch: 2 } });
  await second.claim.token();
  const listed = fake.requests.length;
  second.claim.mounted();
  await until(() => fake.requests.length > listed, "the mount asked for no remove");
  assert.deepEqual([...fake.users.values()].map((one) => one.nickname).sort(), ["agentrun:run-1:1", "agentrun:run-1:2"], "the reclaim's list missed epoch 1's user, as live");
  // By the run's end the list holds it: the newer claim's revoke removes its own, then the run's earlier epochs.
  await second.claim.revoke();
  assert.deepEqual([...fake.users.keys()], [], "epoch 2's user and epoch 1's are both gone");
  assert.deepEqual(fake.requests.filter((one) => one.method === "DELETE").map((one) => one.query.identifier), ["tok-2", "tok-1"]);
});

test("archil claim: a claim that attached the desktop a park kept takes on its credential: nothing minted, and its revoke removes it with the run's earlier epochs", async (t) => {
  const { fake, mount } = await controlOn(t);
  // Epoch 3 parks with its desktop kept: its credential is neither revoked nor released.
  const parked = await claimOf({ mount });
  assert.equal(await parked.claim.token(), TOKEN);
  const resumed = await claimOf({ mount: { ...mount, epoch: 5 } });
  resumed.claim.inherit();
  assert.deepEqual([...fake.users.values()].map((one) => one.nickname), ["agentrun:run-1:3"], "nothing new minted");
  await resumed.claim.revoke();
  assert.deepEqual([...fake.users.keys()], [], "the inherited credential removed at the run's end");
  assert.deepEqual(fake.requests.slice(1).map((one) => [one.method, one.query.identifier]), [["GET", undefined], ["DELETE", "tok-1"]], "one read of the run's users, no second read: the inherited user is long listed");
});

test("archil claim: a claim that took on a parked credential and parks again, whose remove Archil refuses: its revoke rejects in Archil's words, and a later revoke removes it", async (t) => {
  let refuse = false;
  const { fake, mount } = await controlOn(t, { answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const parked = await claimOf({ mount });
  assert.equal(await parked.claim.token(), TOKEN);
  const resumed = await claimOf({ mount: { ...mount, epoch: 5 } });
  resumed.claim.inherit();
  refuse = true;
  await assert.rejects(resumed.claim.revoke(), /Archil is down/, "a remove refused is the revoke's failure, not a credential left to its ttl unsaid");
  assert.deepEqual([...fake.users.values()].map((one) => one.nickname), ["agentrun:run-1:3"], "still at Archil");
  refuse = false;
  await resumed.claim.revoke();
  assert.deepEqual([...fake.users.keys()], [], "the revoke after the refusal tries again");
});

test("archil claim: a lost claim removes the run's mount credential at once, not at its ttl", async (t) => {
  const { fake, mount } = await controlOn(t);
  const controller = new AbortController();
  const { claim } = await claimOf({ signal: controller.signal, mount });
  await claim.token();
  assert.equal(fake.users.size, 1);
  controller.abort(new Error("the claim was fenced"));
  // The remove, and the list read after it, are requests on their way: wait for both to land (bounded), not for a time.
  const settled = () => fake.users.size === 0 && fake.requests.at(-1)?.method === "GET";
  for (let tries = 0; !settled() && tries < 2000; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fake.users.size, 0, "removed when the claim was lost");
  assert.deepEqual(fake.requests.slice(-2).map((one) => one.method), ["DELETE", "GET"], "its own removed, then the run's earlier epochs looked for");
  assert.equal(claim.secrets.size, 0);
});

test("archil claim: a claim made with no mount credential to mint refuses a mount in words", async () => {
  const { claim } = await claimOf();
  await assert.rejects(claim.token(), (error) => error instanceof ArchilClaimRefused && /without a mount credential to mint/.test(error.message));
});

test("archil claim: release(), or the claim's signal aborting, drops both values: the disk's key and the token are refused after", async (t) => {
  for (const end of ["release", "abort"]) {
    const controller = new AbortController();
    const { mount } = await controlOn(t);
    const { claim, made } = await claimOf({ signal: controller.signal, mount });
    await claim.token();
    if (end === "release") claim.release();
    else controller.abort();
    await assert.rejects(Promise.resolve().then(() => made[0].key()), /released/, `${end}: the key`);
    await assert.rejects(claim.token(), /released/, `${end}: the token`);
    assert.equal(claim.secrets.size, 0, `${end}: nothing held`);
  }
});

test("archil claim: no Archil or agentrun setting is read from the environment", async (t) => {
  const { mount } = await controlOn(t);
  const realEnv = process.env;
  const readNames = [];
  process.env = new Proxy(realEnv, { get: (target, name) => { if (typeof name === "string") readNames.push(name); return Reflect.get(target, name); } });
  try {
    const { claim, made } = await claimOf({ mount });
    await made[0].key();
    await claim.token();
    claim.release();
  } finally {
    process.env = realEnv;
  }
  assert.deepEqual(readNames.filter((name) => /ARCHIL|AGENTRUN/i.test(name)), []);
});

test("archil claim: a runner's close keeps the keys for the park of a computer it keeps, until the claim is gone; no mount is asked with them; a lost claim drops them at once", async () => {
  const closed = async ({ reason = new RunnerClosing(), kept = true, gone = new AbortController() } = {}) => {
    const stop = new AbortController();
    const { claim, made } = await claimOf({ signal: stop.signal, claimGone: gone.signal, leftAtLoss: () => kept, mount: (await controlOn({ after }, {})).mount });
    stop.abort(reason);
    return { claim, key: made[0].key, gone };
  };
  const parking = await closed();
  assert.equal(parking.key(), API, "the park still writes");
  await assert.rejects(parking.claim.token(), /keys were released/);
  await assert.rejects(parking.claim.viewToken(), /keys were released/);
  await assert.rejects(parking.claim.takeOverFolder("folder", async () => true), /keys were released/);
  parking.gone.abort();
  assert.throws(() => parking.key(), /keys were released/, "the claim lost, or the close's window over");
  const over = new AbortController();
  over.abort();
  for (const at of [{ reason: new Error("claim lost") }, { kept: false }, { gone: over }]) {
    const dropped = await closed(at);
    assert.throws(() => dropped.key(), /keys were released/, JSON.stringify(Object.keys(at)));
  }
});
