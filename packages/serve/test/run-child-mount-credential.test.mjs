// A Mode 2 run's process never holds its disk's mount credential. Archil's mount tokens reach a whole disk (a token user
// has no path: https://docs.archil.com/api-reference/disk-users/add-user), and a mount names its folder on the client's
// side, so a token in a run's hands would mount every other run's folder on that disk. The runner mints the token for the
// computer that mounts the run's folder, and that computer's root helper alone takes it (computer/box/agentrun-archil):
// the Workspace the runner hands the run's process (held.ts archil) refuses mountSpec, on itself and on any Workspace its
// attach answers, and mints nothing. The run's own folder still reads, writes and lists through it.
//
// The mount is the control fake's (`accepts(disk, token)`, as Archil decides it: a live token user of that disk, whatever
// folder the mount names) over the in-memory disk: no call leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW, archilWorkspace } = await import("../dist/workspace/index.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { saveSlots } = await import("../dist/web-save.js");
const { setHeld } = await import("../dist/runner/held.js");
const { archilWhereHeld } = await import("../dist/workspace/archil-claim.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");

const KEY = randomBytes(32);
const AGENT = "agent-own";
const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const folderOf = (run) => runKey(AGENT, run);

/** `archil mount <disk>:/<folder>` with a spec's token, as Archil takes it: the token is checked against the disk alone. */
function mountWith(control, disk, spec, folder) {
  if (spec?.kind !== "archil" || !control.accepts(spec.disk, spec.token)) throw new Error("Archil refused the mount: not a token of this disk");
  return archilWorkspace(disk, folder);
}

/** Two runs of one agent on its one disk. Run A's folder holds a file; run B is a run's own process, holding its folder
 *  by handle through its runner (heldFor over a channel), as a Mode 2 run in its own process does. */
async function twoRunsOneDisk(t) {
  const { store } = await storeOn(t);
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, AGENT, { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  const control = archilControlFetch();
  await archilWorkspace(disk, folderOf("run-a")).write("secret.txt", "run A's own");
  const deps = { store, sealKey: KEY, env: {}, data: "/nonexistent-data", makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  const reads = { claim: { runId: "run-b", epoch: 1 }, run: { agentId: AGENT, revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: {} }, claimed: {} };
  const side = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  const [runnerEnd, childEnd] = duplexPair();
  const runner = host.runChannel(runnerEnd, () => {}, saveSlots(4));
  runner.expose("held", (method, args) => side.held[method](...args));
  const child = new Channel(childEnd);
  t.after(async () => { setHeld(undefined); child.close(); runner.close(); await side.release(); });
  setHeld(child.remote("held"));
  const claim = await archilWhereHeld({ signal: new AbortController().signal });
  const ws = (await openRunWorkspace({ mode: 2, agentId: AGENT, runId: "run-b", archil: claim, log: () => {} })).workspace;
  return { disk, control, ws, child };
}

const mints = (control) => control.requests.filter((one) => one.method === "POST" && /\/users$/.test(one.path));

test("a Mode 2 run's process can't get its disk's mount credential, so it can't mount another run's folder on that disk", async (t) => {
  const { disk, control, ws } = await twoRunsOneDisk(t);
  const asked = await ws.mountSpec().then((spec) => ({ spec }), (error) => ({ error }));
  if (asked.spec) {
    // What the run would do with it: mount run A's folder with run B's token, list it, read it, write in it.
    const other = mountWith(control, disk, asked.spec, folderOf("run-a"));
    const listed = (await other.list("")).map((entry) => entry.name ?? entry.path ?? entry);
    const read = Buffer.from(await other.read("secret.txt")).toString();
    await other.write("planted.txt", "from run B");
    assert.fail(`run B's process got a mount token for the whole disk: it listed run A's folder (${JSON.stringify(listed)}), read ${JSON.stringify(read)} and wrote planted.txt there`);
  }
  assert.equal(asked.error?.name, "WorkspaceError", String(asked.error));
  assert.equal(asked.error?.code, "REFUSED", asked.error?.message);
  assert.match(asked.error.message, /runner/, "the refusal says the credential is the runner's");
  assert.equal(mints(control).length, 0, "nothing was minted at Archil for the run's process");
  assert.equal(control.users.size, 0, "no token user stands on the disk");
});

test("a Workspace the run's process attaches answers no mount credential either", async (t) => {
  const { control, ws } = await twoRunsOneDisk(t);
  // A computer whose read-back shows the run's folder mounted, as the computer module's read-back gives it (no token).
  const { readBackOf } = await import("@parcha/agentrun-computer");
  const unmintedSpec = { kind: "archil", disk: DISK.diskId, region: DISK.region, folder: folderOf("run-b") };
  const attachable = { id: "c1", client: { call: async () => ({ ok: true, value: {} }) }, readBack: async () => ({ ok: true, value: readBackOf(unmintedSpec, 1) }) };
  const attached = await ws.attach(attachable, { readBackOf: (spec, epoch) => readBackOf(spec, epoch), epoch: 1 }).then((value) => ({ value }), (error) => ({ error }));
  assert.ok(attached.value, `the run's process attaches its folder in a computer that mounts it: ${attached.error?.message}`);
  const asked = await attached.value.mountSpec().then((spec) => ({ spec }), (error) => ({ error }));
  assert.ok(asked.error, `the attached Workspace answered a mount spec${asked.spec?.token ? " with a token" : ""}`);
  assert.equal(asked.error.code, "REFUSED", asked.error.message);
  assert.equal(mints(control).length, 0, "nothing was minted at Archil for the run's process");
});

test("the run's own folder still reads, writes and lists through the Workspace its runner hands it", async (t) => {
  const { disk, ws } = await twoRunsOneDisk(t);
  await ws.write("notes/mine.txt", "run B's own");
  assert.equal(Buffer.from(await ws.read("notes/mine.txt")).toString(), "run B's own");
  assert.ok((await ws.list("notes")).some((entry) => JSON.stringify(entry).includes("mine.txt")), "listed in its own folder");
  assert.equal(Buffer.from(await archilWorkspace(disk, folderOf("run-b")).read("notes/mine.txt")).toString(), "run B's own", "landed in run B's folder on the disk");
  await assert.rejects(ws.read("../../run-a/work/secret.txt"), (error) => error?.name === "WorkspaceError", "a path out of its folder is refused");
});
