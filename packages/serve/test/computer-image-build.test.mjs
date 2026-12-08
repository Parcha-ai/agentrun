// A sandbox whose setting's image is a spec ({from, build, env}: the computer package's image-spec.ts), through the
// server's own composition: computerForClaim with the server's spec (computerSpecOf) on the computer package's
// ModalProvider, over Modal's SDK slice as a recorder that builds an image (an im- id) and refuses every create, so no
// sandbox is made. The build is pinned in the store (image-builds.ts): a second run's claim starts from the pin with no
// build; another account's keys build again, and the pin is theirs after.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { imageSpecLayers } from "../../computer/dist/index.js";
import { ModalProvider } from "../../computer/dist/modal.js";
import { accountOf, imageKey, pinImage, pinnedImage } from "../dist/image-builds.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilWorkspace, computerForClaim } from "../dist/workspace/index.js";
import { computerSpecOf } from "../dist/workspace/computer-deps.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { memoryWalks } from "./computers-held-fixture.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const SPEC = { from: "python:3.12-slim", build: ["pip install requests"], env: { HALO_MODE: "eval" } };
const DIR = mkdtempSync(join(tmpdir(), "serve-image-build-"));
const DAEMON_PATH = join(DIR, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, "a stand-in for computerd\n");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

/** Modal's SDK slice: each build answers the next im- id; every image a create is handed is recorded, every create refused. */
function recorder() {
  const builds = [];
  const opened = [];
  let made = 0;
  const image = (from, lines = []) => ({ from, lines, dockerfileCommands: (more) => image(from, more), build: async () => (builds.push({ from, lines }), { imageId: `im-built${++made}` }) });
  const sdk = {
    apps: { fromName: async (name) => ({ appId: `ap-${name}` }) },
    images: { fromRegistry: (tag) => image(tag), fromId: async (id) => (opened.push(id), image(id)) },
    sandboxes: {
      create: async () => {
        throw Object.assign(new Error("400: refused by the test's recorder"), { name: "InvalidError" });
      },
      fromId: async () => {
        throw Object.assign(new Error("Sandbox not found"), { name: "NotFoundError" });
      },
      list: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
  };
  return { sdk, builds, opened };
}

test("a sandbox's spec image: built by the provider at its run's first computer use, pinned by provider and spec digest with the account it was built in; the next claim starts from the pin with no build; another account builds again and the pin is its", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  const keysOf = async (n) => {
    await putSealedKey(store, sealKey, "MODAL_TOKEN_ID", `fake-test-modal-token-id-000${n}`);
    await putSealedKey(store, sealKey, "MODAL_TOKEN_SECRET", `fake-test-modal-token-secret-000${n}`);
  };
  await keysOf(1);
  const sdk = recorder();
  const notes = [];
  const waits = [];
  const lines = [];
  const claim = async (runId) => {
    const workspace = archilWorkspace(new FakeArchilDisk(), `agents/a/runs/${runId}/work`, { region: "aws-us-east-1", mountToken: async () => `tok-${randomBytes(16).toString("hex")}` });
    const answer = await computerForClaim({ runId, epoch: 1, computer: { kind: "sandbox", provider: "modal", image: SPEC } }, store, {
      mode: 2, kinds: KINDS, sealKey,
      providers: { modal: async ({ app }) => new ModalProvider({ sdk: sdk.sdk, app, daemonPath: DAEMON_PATH }) },
      spec: computerSpecOf({}), workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line),
      onComputerNote: (words) => notes.push(words), onImageWait: (making, tag) => waits.push([making, tag]),
    });
    await assert.rejects(bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()), /Modal could not start a sandbox computer/);
  };

  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f01");
  assert.deepEqual(sdk.builds, [{ from: "python:3.12-slim", lines: imageSpecLayers(SPEC) }], "one build: FROM the ref, its env and steps");
  assert.deepEqual(waits, [["build", "python:3.12-slim"]]);
  assert.ok(notes.some((one) => one.startsWith("Modal builds agentrun-img-")), JSON.stringify(notes));
  assert.deepEqual(sdk.opened, ["im-built1"], `the create starts from the built image by its id: ${lines.join("\n")}`);
  const pin = await pinnedImage(store.settings, "modal", SPEC);
  assert.equal(pin.id, "im-built1");
  assert.match(pin.account, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(pin).includes("fake-test-modal"), "no key in the pin");

  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f02");
  assert.equal(sdk.builds.length, 1, "the pin: no second build");
  assert.deepEqual(sdk.opened, ["im-built1", "im-built1"]);

  await keysOf(2);
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f03");
  assert.equal(sdk.builds.length, 2, "another account: built again");
  assert.deepEqual(sdk.opened.at(-1), "im-built2");
  assert.equal((await pinnedImage(store.settings, "modal", SPEC)).id, "im-built2");
});

test("image pins: one per provider and spec digest (env order aside); the first put for an account is kept; another account's is replaced only while it holds; the account is a hash of the provider and its keys, never a key", async () => {
  const settings = memoryWalks();
  const reordered = { env: { HALO_MODE: "eval" }, build: ["pip install requests"], from: "python:3.12-slim" };
  assert.equal(imageKey("modal", SPEC), imageKey("modal", reordered));
  assert.notEqual(imageKey("modal", SPEC), imageKey("daytona", SPEC));
  const a = accountOf("modal", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret" });
  assert.equal(a, accountOf("modal", { MODAL_TOKEN_SECRET: "not-a-secret", MODAL_TOKEN_ID: "fake-test-key" }), "the keys by name");
  assert.notEqual(a, accountOf("daytona", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret" }));
  assert.notEqual(a, accountOf("modal", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "another" }));
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(await pinnedImage(settings, "modal", SPEC), undefined);
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-1", account: a }, undefined), { id: "im-1", account: a });
  assert.deepEqual(await pinImage(settings, "modal", reordered, { id: "im-2", account: a }, undefined), { id: "im-1", account: a }, "a race's second put keeps the first");
  const first = await pinnedImage(settings, "modal", SPEC);
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-3", account: "b" }, first), { id: "im-3", account: "b" });
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-4", account: "c" }, first), { id: "im-3", account: "b" }, "replaced only while it holds what was read");
  await settings.replaceIf(imageKey("modal", SPEC), await settings.get(imageKey("modal", SPEC)), { id: "", account: "b" });
  assert.equal(await pinnedImage(settings, "modal", SPEC), undefined, "a row with no id is no pin");
});
