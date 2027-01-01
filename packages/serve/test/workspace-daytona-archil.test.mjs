// A remote sandbox on the runner path with Archil on (Mode 2), through computerForClaim, on the computer package's own
// kind registry: Modal and E2B take Archil mounts there, and Daytona none by default, so a
// Mode 2 Daytona sandbox holds the run's folder as a synced folder, with no token minted, unless DAYTONA_ARCHIL_EGRESS
// names a self-hosted target's Archil egress relay and AGENTRUN_DAYTONA_SNAPSHOT names the snapshot with Archil's client:
// then it takes the same Archil path, its provider built with archilEgress. Each provider built by the computer
// package's providerFor(<id>, ...) from the server's keys by name (computerProviderMakers); the run's folder asked for as
// an Archil mount with the per-run minted token; the box's spec carrying no vendor key and no database or Redis
// credential; the kinded sandbox RunComputer, its groups from its hello, made at the run's first tool call that uses it (the
// claim makes none); release removing the token. Every boundary is a
// fake: providerFor is a stand-in, the Archil control API a loopback fake, the disk a fake; no Daytona, Modal, E2B or
// Archil call leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { computerNameFor, PROVIDERS, providerFor, SETTING_KINDS, servingRefusals } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilClaim, archilWorkspace, computerForClaim, computerProviderMakers, serverIdOf } from "../dist/workspace/index.js";
import { agentDiskStore, archilControlFake } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { storeOn } from "./store-helpers.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

/** The computer package's own kind registry, as the server's composer takes it. */
const REAL_KINDS = { SETTING_KINDS, PROVIDERS, servingRefusals };

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const DAYTONA_KEY = "fake-test-key-daytona-0001";
const MODAL_ID = `fake-test-modal-id-${"0001"}`;
const MODAL_SECRET = `fake-test-modal-secret-${"0001"}`;
const E2B_KEY = `fake-test-key-e2b-${"0001"}`;
const ARCHIL_KEY = "fake-test-key-archil-account-0001";
const PREPARED_IMAGE = "agentrun/computer:prepared";
const SETTINGS = { diskId: "dsk-00000000000fa4e0", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** Each remote sandbox's saved keys, and the options providerFor is given from them (computer-keys.ts). */
const PROVIDER_KEYS = {
  daytona: { keys: { DAYTONA_API_KEY: DAYTONA_KEY }, options: { apiKey: DAYTONA_KEY } },
  modal: { keys: { MODAL_TOKEN_ID: MODAL_ID, MODAL_TOKEN_SECRET: MODAL_SECRET }, options: { tokenId: MODAL_ID, tokenSecret: MODAL_SECRET, app: "agentrun" } },
  e2b: { keys: { E2B_API_KEY: E2B_KEY }, options: { apiKey: E2B_KEY } },
};
/** A self-hosted Daytona target's Archil egress relay (a documentation address, RFC 5737), saved as DAYTONA_ARCHIL_EGRESS. */
const EGRESS = "192.0.2.40:18100:42050";
const DAYTONA_EGRESS = { keys: { DAYTONA_API_KEY: DAYTONA_KEY, DAYTONA_ARCHIL_EGRESS: EGRESS }, options: { apiKey: DAYTONA_KEY, archilEgress: EGRESS } };
/** The snapshot with Archil's client the operator names for Daytona (its descriptor's imageEnv), saved beside its keys. */
const SNAPSHOT_NAMED = { AGENTRUN_DAYTONA_SNAPSHOT: "agentrun-box-archil" };

/** `loaded` (each provider's id and the options it was built from) without the notes hook: given to each provider whose
 *  descriptor declares notes, and to no other, since what such a provider says goes on this server's log. */
const withoutNotes = (loaded) => loaded.map(([id, options]) => {
  const { onNote, ...rest } = options;
  assert.equal(typeof onNote, PROVIDERS.find((one) => one.id === id).notes?.option === "onNote" ? "function" : "undefined", `${id}'s notes hook`);
  return [id, rest];
});

test("computerProviderMakers builds each provider through the computer package's providerFor, with the options the keys fill", async () => {
  const loaded = [];
  const makers = computerProviderMakers({ load: async (id, options) => (loaded.push([id, options]), { id }) });
  const ledger = { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} };
  const daytona = await makers.daytona({ apiKey: DAYTONA_KEY }, { ledger });
  assert.equal(daytona.id, "daytona");
  assert.deepEqual(withoutNotes(loaded), [["daytona", { apiKey: DAYTONA_KEY }]], "providerFor('daytona', its options), and nothing else");
  await makers["phone-harness"]({ apiKey: "pk" }, { ledger });
  assert.deepEqual(loaded[1], ["phone-harness", { apiKey: "pk", ledger }], "the phone provider takes the store's ledger");
  assert.deepEqual(Object.keys(makers), PROVIDERS.map(({ id }) => id), "one maker per registry provider");
  for (const { id } of PROVIDERS) assert.equal(typeof makers[id], "function", id);
});

/** A Mode 2 claim of a sandbox on `provider` on the fakes, on the real registry: its saved keys and the Archil account key
 *  sealed, a fake control API, a fake disk. */
async function archilSandbox(t, provider = "modal", { existing = [], saved = PROVIDER_KEYS[provider], named = {}, settings, checked = false, older } = {}) {
  const control = await archilControlFake({ existing });
  t.after(() => control.close());
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries({ ...saved.keys, ...named })) await putSealedKey(store, sealKey, name, value);
  await putSealedKey(store, sealKey, "archil.api_key", ARCHIL_KEY);
  const disk = new FakeArchilDisk();
  const controller = new AbortController();
  const claim = await archilClaim({ settings: SETTINGS, keys: store.sealedKeys, sealKey, signal: controller.signal, makeDisk: () => disk, run: { agentId: "a", launch: { diskId: SETTINGS.diskId, kind: "agent" }, store: agentDiskStore("a", SETTINGS.diskId) }, mount: { runId: "run-1", epoch: 3, ttlMs: 86_400_000 }, control: { baseUrl: control.baseUrl } });
  const workspace = archilWorkspace(disk, "agents/a/runs/run-1/work", { region: SETTINGS.region, mountToken: () => claim.token() });
  const scratch = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-archil-sandbox-")));
  dirs.push(scratch);
  // A synced folder reads back as one under the claim's epoch; an Archil mount as the mount it was given.
  const synced = (provider === "daytona" && !named.AGENTRUN_DAYTONA_SNAPSHOT) || settings?.modalConnect === "dial";
  const computer = fakeComputer(scratch, synced ? { readBack: { kind: "sync", epoch: 3 } } : {});
  const record = { loaded: [], created: [], released: [] };
  let listed = older;
  // `checked`: each spec is first held to the check of the provider the computer package builds from the same options,
  // as its create holds it before any vendor call.
  let real;
  const stand = {
    id: provider, version: "0", capabilities: () => ({ lifetime: "vendor", mount: "archil" }), check: () => [],
    list: async (labels) => ({
      ok: true,
      value: listed && Object.entries(labels).every(([key, value]) => listed.labels[key] === value) ? [listed] : [],
    }),
    create: async (spec) => {
      record.created.push(spec);
      const problems = real ? real.check(spec) : [];
      if (problems.length > 0) return { ok: false, error: { code: "invalid", message: problems.map((one) => one.message).join("; ") } };
      return { ok: true, value: { id: "d1", name: "d1" } };
    },
    connect: async () => ({ ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } }),
    attach: async () => ({ ok: true, value: { id: "d1", name: "d1", spec: { image: "i", user: "1000:1000", network: "none" } } }),
    release: async (ref, how) => {
      record.released.push([ref.id, how]);
      if (listed?.ref.id === ref.id) listed = undefined;
      return { ok: true, value: undefined };
    },
    // Modal's and E2B's descriptors declare prepareImage: their computers start from the box image (E2B's public template).
    ...(provider === "modal" || provider === "e2b" ? { prepareImage: async () => ({ ok: true, value: PREPARED_IMAGE }) } : {}),
  };
  const providers = computerProviderMakers({
    load: async (id, options) => {
      record.loaded.push([id, options]);
      if (checked) real = await providerFor(id, options);
      return stand;
    },
  });
  // The run's row as the claim's own (epoch 3, its runner), which fences the claim's writes of the run's folder.
  const claimStore = { agents: store.agents, sealedKeys: store.sealedKeys, computerLedger: store.computerLedger, settings: store.settings, runs: { get: async () => ({ epoch: 3, runner: "runner-3" }), workspace: async () => null } };
  const server = await serverIdOf(store);
  // The claim makes no sandbox: it starts at the run's first tool call that uses it, made here as that call makes it.
  const run = async () => {
    const answer = await computerForClaim({ runId: "run-1", epoch: 3, server, startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider } }, claimStore, {
      mode: 2, kinds: REAL_KINDS, sealKey, providers, ...(settings ? { settings } : {}),
      spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
      workspace, check: { readBackOf, epoch: 3 }, revokeMount: () => claim.revoke(), folderMounted: () => claim.mounted(),
    });
    assert.deepEqual(record.created, [], "the claim made no sandbox");
    await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());
    return answer;
  };
  return { run, record, control, controller, server };
}

/** Waits (bounded) for the remove on its way to land: the fake's users to come to `size`. */
async function usersAt(control, size) {
  for (let tries = 0; control.users.size !== size && tries < 2000; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  return control.users.size;
}

/** The full Archil path of a Mode 2 sandbox on `provider`, on the real registry: built by providerFor from its saved keys,
 *  the Archil mount with the minted token (there alone), the run's labels, no key or credential in the box, the kinded
 *  sandbox, the read-back under the claim's epoch, and the token removed with the computer. */
async function fullArchilPath(t, provider, keyed = PROVIDER_KEYS[provider], named = {}) {
  const saved = { DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL };
  process.env.DATABASE_URL = "postgres://sentinel-db-credential@db.invalid/app";
  process.env.REDIS_URL = ["redis", "://:sentinel-redis-credential@redis.invalid:6379"].join("");
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const { run, record, control, server } = await archilSandbox(t, provider, { saved: keyed, named });
  const answer = await run();
  assert.deepEqual(withoutNotes(record.loaded), [[provider, keyed.options]], `built by providerFor('${provider}') from its saved keys`);
  const spec = record.created[0];
  // The mount's exact shape (the computer package's archil mount, #1994): the per-run minted token goes only here.
  assert.deepEqual(spec.mount, { kind: "archil", disk: SETTINGS.diskId, region: SETTINGS.region, folder: "agents/a/runs/run-1/work", token: "fake-minted-token-1" });
  // The labels are the run's, the claim epoch's, the server's and the run's start (runLabels), and never agentrun.mount, which the provider
  // writes itself.
  assert.deepEqual(spec.labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": server, "agentrun.run.start": "1764547200000" });
  assert.ok(!Object.hasOwn(spec.labels, "agentrun.mount"), "agentrun.mount is the provider's own label");
  assert.equal(spec.env, undefined, "the box is given no environment of ours");
  // Modal and E2B start from the image their prepareImage() answers; Daytona from the one the server names (spec()).
  assert.equal(spec.image, provider === "daytona" ? "agentrun/computer:test" : PREPARED_IMAGE, `${provider}'s image`);
  const outsideMount = JSON.stringify({ ...spec, mount: undefined });
  assert.ok(!outsideMount.includes("fake-minted-token-1"), "the token is in the mount alone: not in labels, env or anything else");
  const text = JSON.stringify(spec);
  for (const secret of [...Object.values(keyed.keys).filter((value) => value !== EGRESS), ARCHIL_KEY, "sentinel-db-credential", "sentinel-redis-credential"]) assert.ok(!text.includes(secret), `no ${secret} in the box's spec`);
  assert.equal(answer.computer.kind, "sandbox");
  // The mount check reads back under the claim's epoch (readBackOf(mount, epoch)).
  assert.equal(answer.computer.check.epoch, 3);
  assert.deepEqual(answer.computer.check.readBackOf(spec.mount, 3), { kind: "archil", disk: SETTINGS.diskId, region: SETTINGS.region, folder: "agents/a/runs/run-1/work", exclusive: true, epoch: 3 });
  assert.ok(answer.computer.computer.client, "its computerd client");
  assert.equal(control.users.size, 1, "one token user while the run holds its computer");
  await answer.release();
  assert.deepEqual(record.released, [["d1", "delete"]]);
  assert.equal(control.users.size, 0, "the token removed with the computer");
}

test("a Modal run's lost claim removes its token once its computer let the folder go; a reclaim removes an earlier claim's once its own is mounted", async (t) => {
  const lost = await archilSandbox(t);
  const held = await lost.run();
  assert.equal(lost.control.users.size, 1);
  lost.controller.abort(new Error("the claim was fenced"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(lost.control.users.size, 1, "its computer still saves the folder under it");
  await held.release();
  assert.equal(await usersAt(lost.control, 0), 0, "removed with the lost claim's computer");
  const reclaim = await archilSandbox(t, "modal", { existing: [{ identifier: "tok-epoch-2", nickname: "agentrun:run-1:2" }] });
  const answer = await reclaim.run();
  const order = reclaim.control.requests.map((one) => one.method);
  assert.equal(await usersAt(reclaim.control, 1), 1);
  assert.ok(!reclaim.control.users.has("tok-epoch-2"));
  assert.ok(!order.includes("DELETE") || order.indexOf("POST") < order.indexOf("DELETE"), `epoch 3's minted, then epoch 2's removed: ${order.join(", ")}`);
  await answer.release();
  assert.equal(reclaim.control.users.size, 0);
});

test("Settings → Computers' factories are built from the same makers: one place builds a provider", async () => {
  const { computerProviderFactories } = await import("../dist/workspace/index.js");
  const loaded = [];
  const ledgers = [];
  const factories = computerProviderFactories(computerProviderMakers({ load: async (id, options) => (loaded.push([id, options]), { id }) }), (id) => (ledgers.push(id), { id }));
  assert.equal((await factories.daytona({ apiKey: DAYTONA_KEY })).id, "daytona");
  await factories["phone-harness"]({ apiKey: "pk" });
  assert.deepEqual(withoutNotes(loaded), [["daytona", { apiKey: DAYTONA_KEY }], ["phone-harness", { apiKey: "pk", ledger: { id: "phone-harness" } }]]);
  assert.deepEqual(ledgers, ["daytona", "phone-harness"]);
});

test("the computer package's registry gives Modal and E2B Archil mounts, the remote sandboxes Mode 2 runs on; Daytona none, saying why", () => {
  for (const id of ["modal", "e2b"]) assert.deepEqual(PROVIDERS.find((one) => one.id === id)?.mounts, ["archil", "sync"], id);
  const daytona = PROVIDERS.find((one) => one.id === "daytona");
  assert.deepEqual(daytona?.mounts, ["sync"]);
  assert.deepEqual(daytona?.unmounted, { archil: "Daytona uses a synced folder by default. To mount an Archil folder, set DAYTONA_ARCHIL_EGRESS" });
});

test("a Mode 2 Modal sandbox on the real registry: providerFor with its saved token pair by name, the Archil mount with the minted token, no key or credential in the box, the kinded sandbox, release removes the token", async (t) => {
  await fullArchilPath(t, "modal");
});

test("a Mode 2 Daytona sandbox on the real registry holds the run's folder as a synced folder: no token minted, launched with a sync mount, read back as one", async (t) => {
  // Hosted Daytona, and an egress with no snapshot named (the default image has no Archil client): both sync.
  for (const saved of [PROVIDER_KEYS.daytona, DAYTONA_EGRESS]) {
    const { run, record, control } = await archilSandbox(t, "daytona", { saved });
    const answer = await run();
    assert.deepEqual(withoutNotes(record.loaded), [["daytona", saved.options]], "built by providerFor('daytona') from its saved keys");
    assert.deepEqual(record.created[0].mount, { kind: "sync" }, "no disk, region or token goes to the computer");
    assert.equal(answer.computer.check.sync, true, "attach reads back a synced folder");
    assert.equal(control.users.size, 0, "no token minted");
    await answer.release();
    assert.deepEqual(record.released, [["d1", "delete"]]);
  }
});

test("a Mode 2 Modal run whose machines dial this server (modalConnect dial) gets a synced folder, not a refusal: no Archil mount its provider refuses, no token minted", async (t) => {
  const { run, record, control } = await archilSandbox(t, "modal", { settings: { modalConnect: "dial" }, checked: true });
  const answer = await run();
  assert.deepEqual(withoutNotes(record.loaded), [["modal", { ...PROVIDER_KEYS.modal.options, connect: "dial" }]], "built on dial");
  assert.deepEqual(record.created[0].mount, { kind: "sync" }, "a synced folder, which a machine that dials takes");
  assert.equal(answer.computer.check.sync, true);
  assert.equal(control.users.size, 0, "no token minted");
  await answer.release();
  assert.deepEqual(record.released, [["d1", "delete"]]);
});

test("a restarted runner leaves a legacy computer without a run scope and starts its own", async (t) => {
  const name = computerNameFor("run-1#2");
  const older = { ref: { id: name, name }, labels: { "agentrun.run": "run-1", "agentrun.epoch": "2" }, state: "running", network: "none" };
  const { run, record, server } = await archilSandbox(t, "daytona", { older });
  const answer = await run();
  assert.deepEqual(record.released, []);
  assert.deepEqual(record.created[0].labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": server, "agentrun.run.start": "1764547200000" });
  await answer.release();
});

test("a Mode 2 Daytona sandbox with DAYTONA_ARCHIL_EGRESS and AGENTRUN_DAYTONA_SNAPSHOT saved takes the same Archil path: its provider built with archilEgress, the Archil mount with the minted token", async (t) => {
  await fullArchilPath(t, "daytona", DAYTONA_EGRESS, SNAPSHOT_NAMED);
});

test("a Mode 2 E2B sandbox on the real registry takes the same Archil path, built from its saved key", async (t) => {
  await fullArchilPath(t, "e2b");
});

test("a claim's final sync says whether the run's folder is mounted in its computer, so the run's end knows which to end its programs before", async (t) => {
  for (const [provider, mounted] of [["modal", true], ["daytona", undefined]]) {
    const { run } = await archilSandbox(t, provider);
    const answer = await run();
    assert.deepEqual([answer.finalSync?.provider, answer.finalSync?.mounted], [provider, mounted]);
    await answer.release();
  }
});
