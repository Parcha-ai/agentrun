// A Mode 2 Modal sandbox as a hosted server makes it, through computerForClaim on the computer package's own registry and
// its real ModalProvider: the spec computerSpecOf builds (the default box allow list, AGENTRUN_BOX_ALLOW unset), the run's
// labels (runLabels, the server's id, the run's start), the run's folder on the agent's disk (runKey) as the Archil mount,
// and the tags the provider hands Modal's SDK. Agent and run ids are UUIDs, as a hosted server's are: they barely deflate,
// so the packed map must fit Modal's 512 bytes of tags with room to spare. The SDK is a recorder that refuses every
// create after recording it; no Modal or Archil call leaves this machine.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PROVIDERS, recordedMount, SETTING_KINDS, servingRefusals } from "@parcha/agentrun-computer";
import { ModalProvider } from "@parcha/agentrun-computer/modal";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilClaim, archilWorkspace, computerForClaim, computerProviderMakers, computerSpecOf, runKey, serverIdOf } from "../dist/workspace/index.js";
import { boxAllowOf, DEFAULT_BOX_ALLOW } from "../dist/box-settings.js";
import { agentDiskStore, archilControlFake } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
/** The computer package's own codec of a sandbox's packed tags (hosted/values.ts), to read back what Modal was handed. */
import { unpackLabels } from "../../computer/dist/hosted/values.js";
import { storeOn } from "./store-helpers.mjs";

const REAL_KINDS = { SETTING_KINDS, PROVIDERS, servingRefusals };
const SETTINGS = { diskId: "dsk-00000000000fa4e0", region: "aws-us-east-1" };
const MODAL_KEYS = { MODAL_TOKEN_ID: "fake-test-modal-id-0001", MODAL_TOKEN_SECRET: "fake-test-modal-secret-0001" };
const MODAL_TAGS = 10;
const MODAL_TAG_BYTES = 512;
/** The room the packed tags must leave under Modal's 512 bytes. */
const HEADROOM_BYTES = 480;

const dir = mkdtempSync(join(tmpdir(), "serve-modal-labels-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const DAEMON_PATH = join(dir, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));

/** Modal's SDK slice as a recorder: the app is there, nothing is listed, and each sandboxes.create is recorded and refused. */
function recorder() {
  const created = [];
  const image = (from) => ({ from, dockerfileCommands: (lines) => ({ from, lines }) });
  const sdk = {
    apps: { fromName: async (name) => ({ appId: `ap-${name}` }) },
    images: { fromRegistry: (tag) => image(tag), fromId: async (id) => image(id) },
    volumes: { fromName: async (name) => ({ volumeId: `vo-${name}`, name }) },
    sandboxes: {
      create: async (_app, _image, params) => {
        created.push(params);
        throw Object.assign(new Error("400: refused by the test's recorder"), { name: "InvalidError" });
      },
      fromId: async () => {
        throw Object.assign(new Error("Sandbox not found"), { name: "NotFoundError" });
      },
      list: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
  };
  return { sdk, created };
}

const bytesOf = (tags) => Object.entries(tags).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);

test("a hosted Mode 2 Modal sandbox with an Archil mount and the default allow list reaches Modal, its packed tags within 480 of Modal's 512 bytes, for every one of 40 random UUID agents and runs", async (t) => {
  const control = await archilControlFake();
  t.after(() => control.close());
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(MODAL_KEYS)) await putSealedKey(store, sealKey, name, value);
  await putSealedKey(store, sealKey, "archil.api_key", "fake-test-key-archil-account-0001");
  const server = await serverIdOf(store);
  const sizes = [];
  const refused = [];
  for (let i = 0; i < 40; i++) {
    const agentId = randomUUID();
    const runId = randomUUID();
    const disk = new FakeArchilDisk();
    const claim = await archilClaim({ settings: { ...SETTINGS, s3Url: "https://s3.example.invalid" }, keys: store.sealedKeys, sealKey, signal: new AbortController().signal, makeDisk: () => disk, run: { agentId, launch: { diskId: SETTINGS.diskId, kind: "agent" }, store: agentDiskStore(agentId, SETTINGS.diskId) }, mount: { runId, epoch: 1, ttlMs: 86_400_000 }, control: { baseUrl: control.baseUrl } });
    const folder = runKey(agentId, runId);
    const workspace = archilWorkspace(disk, folder, { region: SETTINGS.region, mountToken: () => claim.token() });
    const rec = recorder();
    const providers = computerProviderMakers({ load: async () => new ModalProvider({ sdk: rec.sdk, app: "agentrun", daemonPath: DAEMON_PATH, timeouts: { requestMs: 2_000, createMs: 2_000, listMs: 2_000, goneMs: 200, pollMs: 5 } }) });
    const claimStore = { agents: store.agents, sealedKeys: store.sealedKeys, computerLedger: store.computerLedger, settings: store.settings, runs: { get: async () => ({ epoch: 1, runner: "runner-1" }), workspace: async () => null } };
    const startedAt = Date.UTC(2026, 11, 18) + i;
    // The launch stamped with what the server allows (run-launch.ts): AGENTRUN_BOX_ALLOW unset, the default list.
    const answer = await computerForClaim({ runId, epoch: 1, server, startedAt, agentId, boxAllow: boxAllowOf({}), computer: { kind: "sandbox", provider: "modal" } }, claimStore, {
      mode: 2, kinds: REAL_KINDS, sealKey, providers, spec: computerSpecOf({}), workspace, check: { readBackOf, epoch: 1 }, revokeMount: () => claim.revoke(),
    });
    // The recorder refuses the create, so the run's first use of its sandbox fails: what was handed Modal is what counts.
    await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()).catch(() => undefined);
    await answer.release().catch(() => undefined);
    await claim.revoke().catch(() => undefined);
    // The create never reached Modal: the provider refused its labels first. Counted, so a failure says how many of the 40.
    if (rec.created.length === 0) {
      refused.push(`agent ${agentId} run ${runId}`);
      continue;
    }
    const { tags } = rec.created[0];
    const labels = unpackLabels(tags);
    assert.ok(Object.keys(tags).length <= MODAL_TAGS, `agent ${agentId} run ${runId}: ${Object.keys(tags).length} tags, past Modal's ${MODAL_TAGS}`);
    assert.ok(bytesOf(tags) <= HEADROOM_BYTES, `agent ${agentId} run ${runId}: ${bytesOf(tags)} bytes of tags, past ${HEADROOM_BYTES} (Modal keeps ${MODAL_TAG_BYTES})`);
    // What the hosted path asked for, read back from the tags exactly: the run's labels, the default list, the folder.
    assert.equal(labels["agentrun.run"], runId);
    assert.equal(labels["agentrun.run.server"], server);
    assert.equal(labels["agentrun.computer.network"], `allow:${DEFAULT_BOX_ALLOW.join(",")}`);
    assert.equal(recordedMount(labels).folder, folder);
    sizes.push(bytesOf(tags));
  }
  assert.deepEqual(refused, [], `${refused.length} of 40 runs refused before Modal was called`);
  t.diagnostic(`packed tags: ${Math.min(...sizes)} to ${Math.max(...sizes)} bytes over 40 random agents and runs`);
});

