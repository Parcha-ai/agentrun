// A Mode 2 run on Modal through the server's own composition: computerForClaim with the server's spec (computerSpecOf),
// the run's labels and its Archil folder (archilWorkspace's mountSpec), on the computer package's ModalProvider, over the
// slice of Modal's SDK as a recorder: it keeps the tags sandboxes.create is handed (at the run's first tool call that
// uses the sandbox), and refuses the create, so no sandbox is made. Modal holds a sandbox's tags to 512 bytes: qa36's live run was refused there ("a sandbox's cumulative tags
// size (533 bytes) cannot exceed 512 bytes") for an agent id of 20 characters; this one has the longest an agent may
// have (agents-store.ts ID_PATTERN, 128) and a run id of a run's shape (a UUID).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordedMount } from "../../computer/dist/index.js";
import { unpackLabels } from "../../computer/dist/hosted/values.js";
import { ModalProvider } from "../../computer/dist/modal.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilWorkspace, computerForClaim } from "../dist/workspace/index.js";
import { computerSpecOf } from "../dist/workspace/computer-deps.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const RUN = "01a1d0b9-3e8b-7352-9497-a407e2909f53";
const AGENT = "a".repeat(128);
const TOKEN = `tok-${randomBytes(16).toString("hex")}`;

/** The SDK's slice as a recorder: the app, an image, an empty listing, and a create it keeps the params of and refuses. */
function recorder() {
  const created = [];
  const image = { dockerfileCommands: () => image };
  const sdk = {
    apps: { fromName: async (name) => ({ appId: `ap-${name}` }) },
    images: { fromRegistry: () => image, fromId: async () => image },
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

const DIR = mkdtempSync(join(tmpdir(), "serve-modal-tags-"));
const DAEMON_PATH = join(DIR, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, "a stand-in for computerd\n");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

test("a Modal sandbox with the run's Archil folder, for the longest agent id, is asked for within Modal's 512 bytes of tags", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "MODAL_TOKEN_ID", "fake-test-modal-token-id-0001");
  await putSealedKey(store, sealKey, "MODAL_TOKEN_SECRET", "fake-test-modal-token-secret-0001");
  const sdk = recorder();
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, `agents/${AGENT}/runs/${RUN}/work`, { region: "aws-us-east-1", mountToken: async () => TOKEN });
  // The recorder refuses the create, as Modal refuses one, so the run's first tool call gets no computer: what was asked
  // is the point. The run reads serve's words; the recorder's are on the runner log line.
  const lines = [];
  // Open: under none Modal takes no Archil mount, since nothing holds the sandbox to Archil alone (archilNetwork).
  const answer = await computerForClaim({ runId: RUN, epoch: 1, network: "open", computer: { kind: "sandbox", provider: "modal" } }, store, {
    mode: 2, kinds: KINDS, sealKey,
    providers: { modal: async ({ app }) => new ModalProvider({ sdk: sdk.sdk, app, daemonPath: DAEMON_PATH }) },
    spec: computerSpecOf({}),
    workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line),
  });
  assert.equal(sdk.created.length, 0, "the claim asked for no sandbox: it starts at the run's first tool call that uses it");
  await assert.rejects(
    bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()),
    (error) => error.message === "Modal could not start a sandbox computer: Modal answered with an error. The server log has the details.",
  );
  assert.equal(lines.filter((line) => /refused by the test's recorder/.test(line)).length, 1, "the recorder's words on one runner log line");
  assert.ok(lines.every((line) => !line.includes(TOKEN)), "no mount token on the log");
  assert.equal(sdk.created.length, 1, "the provider asked Modal for one sandbox");
  const [{ tags }] = sdk.created;
  const bytes = Object.entries(tags).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
  assert.ok(bytes <= 512, `${bytes} bytes of tags`);
  // Modal keeps its tags packed: the labels are the map the tags hold.
  const labels = unpackLabels(tags);
  assert.equal(labels["agentrun.run"], RUN);
  assert.equal(recordedMount(labels).folder, `agents/${AGENT}/runs/${RUN}/work`, "the run's folder, as the tags record it");
  assert.ok(!JSON.stringify(tags).includes(TOKEN), "no tag holds the token");
});
