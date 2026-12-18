// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a Codex pane on E2B in Mode 2 mounts its agent's workspace
// (agents/<agent>/workspace), not its run's folder. The pane's own Workspace (openRunWorkspace, folder "agent", as
// runner/pane-loop.ts opens it) goes through the server's composition (computerForClaim, the run's labels, the server's
// spec) to the computer package's E2BProvider, whose check() is the one a live create runs. E2B's SDK is a recorder: it
// keeps what Sandbox.create is handed and refuses it, so no sandbox is made. A live pane was refused there
// ("mount.folder is agents/<agent>/runs/<run>/work, nothing else") before its sandbox was asked for.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordedMount } from "../../computer/dist/index.js";
import { unpackLabels } from "../../computer/dist/hosted/values.js";
import { E2BProvider } from "../../computer/dist/e2b.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim } from "../dist/workspace/index.js";
import { computerSpecOf } from "../dist/workspace/computer-deps.js";
import { agentWorkspaceKey } from "../dist/workspace/paths.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
/** A redactor that holds no value: the Workspace writes each file as it is given. */
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

const RUN = "01a1d0b9-3e8b-7352-9497-a407e2909f53";
const AGENT = "coder";
const TOKEN = `tok-${randomBytes(16).toString("hex")}`;
/** A stand-in E2B key, made here: the recorder never sends it anywhere. */
const E2B_KEY = `e2b_${randomBytes(16).toString("hex")}`;

const DIR = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "serve-pane-archil-"));
const DAEMON_PATH = join(DIR, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, "a stand-in for computerd\n");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

/** E2B's Sandbox slice as a recorder: an empty listing, and a create it keeps the arguments of and refuses. */
function recorder() {
  const created = [];
  const refuse = (name) => async () => {
    throw new Error(`${name}: not in this test`);
  };
  const Sandbox = {
    create: async (template, opts) => {
      created.push({ template, opts });
      throw Object.assign(new Error("400: refused by the test's recorder"), { name: "InvalidArgumentError" });
    },
    connect: refuse("Sandbox.connect"),
    getInfo: refuse("Sandbox.getInfo"),
    setTimeout: refuse("Sandbox.setTimeout"),
    kill: refuse("Sandbox.kill"),
    list: () => ({ hasNext: false, nextItems: async () => [] }),
  };
  return { Sandbox, created };
}

test("a pane's own Mode 2 Workspace, its agent's workspace, passes the E2B provider's check: the sandbox is asked for with that folder recorded, never the token", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", E2B_KEY);
  const sdk = recorder();
  const disk = new FakeArchilDisk();
  const lines = [];
  const opened = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, folder: "agent", agentId: AGENT, runId: RUN, archil: { disk, region: "aws-us-east-1", token: async () => TOKEN }, log: (line) => lines.push(line) });
  t.after(() => opened.end());
  const workspace = opened.workspace;
  const mount = await workspace.mountSpec();
  assert.equal(mount.folder, agentWorkspaceKey(AGENT), "the pane mounts its agent's workspace");
  // The recorder refuses the create, so no computer comes of it, at the claim or at the first tool call that uses it
  // (where the provider makes it then): what the provider was asked, past its check, is the point.
  const made = (async () => {
    const answer = await computerForClaim({ runId: RUN, epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "e2b" } }, store, {
      mode: 2, kinds: KINDS, sealKey,
      providers: { e2b: async () => new E2BProvider({ apiKey: E2B_KEY, Sandbox: sdk.Sandbox, daemonPath: DAEMON_PATH, kind: "linux" }) },
      spec: computerSpecOf({}),
      workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line),
    });
    if (answer.computer?.lazy) await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());
  })();
  await assert.rejects(made, /E2B could not start a sandbox computer/);
  assert.ok(!lines.some((line) => /mount\.folder/.test(line)), `the provider's check took the folder: ${lines.join("\n")}`);
  assert.equal(sdk.created.length, 1, `E2B was asked for one sandbox, past the check: ${lines.join("\n")}`);
  // E2B keeps metadata as given where it fits, packed (as Modal's tags are) where it does not.
  const { metadata } = sdk.created[0].opts;
  const labels = unpackLabels(metadata) ?? metadata;
  assert.equal(labels["agentrun.run"], RUN);
  assert.equal(recordedMount(labels).folder, agentWorkspaceKey(AGENT), "the agent's workspace, as the labels record it");
  assert.ok(!JSON.stringify(sdk.created).includes(TOKEN), "no label or option holds the token");
  assert.ok(lines.every((line) => !line.includes(TOKEN)), "no mount token on the log");
});
