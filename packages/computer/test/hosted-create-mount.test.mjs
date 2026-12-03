// A hosted create answers the mount it read back from inside the computer (CreatedComputer.mount): the read-back its
// inside check held to the spec before create answered, so a caller that checks it against what it asked need not ask
// the provider again (an attach, which opens a connection of its own and reads the whole inside again). The same as an
// attach then reads back; none where the spec mounts nothing; and a create of a request made already answers the one its
// read of that computer made. Over the fake host: no vendor is called.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const dir = mkdtempSync(join(tmpdir(), "computer-create-mount-"));
const DAEMON = join(dir, "computerd");
writeFileSync(DAEMON, Buffer.from("a stand-in for computerd, linux/amd64\n"));
after(() => rmSync(dir, { recursive: true, force: true }));

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const LABELS = { "agentrun.run": "r1", "agentrun.epoch": "3" };
const TOKEN = "fake-test-key-create-mount-0123456789";
const ARCHIL = { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: TOKEN };
const SPECS = {
  sync: { image: "agentrun-debian", lifetimeMs: 600_000, network: "none", labels: LABELS, mount: { kind: "sync" } },
  archil: { image: "agentrun-archil", lifetimeMs: 600_000, network: "none", labels: LABELS, mount: ARCHIL },
};

const made = (result) => {
  assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
let requests = 0;
const setup = () => {
  const fake = fakeHost({ box: { reached: [] } });
  return { fake, provider: new HostedProvider(fake.host, { daemonPath: DAEMON, timeouts: TIMEOUTS }) };
};

for (const [kind, spec] of Object.entries(SPECS)) {
  test(`a hosted create of ${kind === "sync" ? "a synced folder" : "an Archil mount"} answers the mount it read back from inside: the one an attach then reads back, with no token`, async () => {
    const { provider } = setup();
    const created = made(await provider.create(spec, { requestId: `mount-${++requests}` }));
    assert.ok(created.mount !== undefined, `create answered no mount: ${JSON.stringify(created)}`);
    const attached = made(await provider.attach({ id: created.id }));
    assert.deepEqual(created.mount, attached.spec.mount, "the read-back create made is the one attach makes");
    assert.ok(!JSON.stringify(created).includes(TOKEN), "the create's answer holds no token");
    made(await provider.release(created, "delete"));
  });
}

test("a hosted create of a computer that mounts nothing answers no mount", async () => {
  const { provider } = setup();
  const created = made(await provider.create({ image: "img", lifetimeMs: 600_000, network: "none" }, { requestId: `mount-${++requests}` }));
  assert.equal("mount" in created, false, JSON.stringify(created));
  made(await provider.release(created, "delete"));
});

test("a create of a request whose computer is made already answers the mount its read of that computer read back", async () => {
  const { fake, provider } = setup();
  const requestId = `mount-${++requests}`;
  const first = made(await provider.create(SPECS.sync, { requestId }));
  const again = made(await provider.create(SPECS.sync, { requestId }));
  assert.equal(again.id, first.id, "the same computer");
  assert.equal(fake.machines.size, 1, "never made twice");
  assert.deepEqual(again.mount, { kind: "sync", epoch: 3 });
  made(await provider.release(first, "delete"));
});
