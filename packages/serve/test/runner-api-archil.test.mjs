// Design D3a: a runner in remote mode holds no Archil account key. A Mode 2 claim's disk is the server's to resolve (the
// run's launch's, else its agent's) and its file API, serverless exec and mount credential go through the claim's routes
// (runner-api/archil.ts), the runner's ArchilDisk being those calls (runner/remote-archil.ts). Over fakes of Archil's
// control plane and disks, in-process: the claim's own disk works end to end (files and exec, through the same Workspace
// a runner on the store opens), with the key nowhere in what the API sent; another run's disk, a released claim and a
// lapsed one are refused, nothing done; the mount credential is minted on the claim's disk alone; and the server's
// janitor asks the removes a claim left. On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiOver } from "./runner-api-support.mjs";
import { stores } from "./runner-support.mjs";
import { archilOn, claimedVia, portOf, sentBytes } from "./runner-api-proxies-support.mjs";

const { remoteArchilClaim } = await import("../dist/runner/remote-archil.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");
const { encodeWire } = await import("../dist/runner-api/wire.js");
const { leaveMountRevoke, mountRevokeKeyOf } = await import("../dist/workspace/mount-revoke-left.js");
const { nicknameOf } = await import("../dist/workspace/archil-mount-credential.js");
const { ServedArchil, STAGE_PIECE_BYTES, STAGED_UPLOADS_MAX } = await import("../dist/runner-api/archil.js");
const { createHash, randomBytes } = await import("node:crypto");

const log = () => {};
const PATH = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

/** A server store in Archil mode with agents A and B, the runner API over it, and a runner's port. */
async function setup(t, options = {}) {
  const { server, clock } = await stores({ runners: 0 });
  for (const id of ["a", "b"]) await server.agents.create({ id: `agent-${id}`, name: `Agent ${id}` }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer." } });
  const archil = await archilOn(t, server, options);
  const api = await apiOver(t, server, { opens: archil.opens, proxies: archil.proxies, ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}) });
  const port = portOf(t, api);
  return { server, clock, archil, api, port };
}

test("D3a: the claim's own disk works end to end through the server (files, grep, exec), the runner holding no Archil key; the key is in nothing the API sent", { timeout: 60_000 }, async (t) => {
  const sent = sentBytes(t);
  const { server, archil, port } = await setup(t);
  assert.equal(process.env.ARCHIL_API_KEY, undefined, "this process (the runner) has no Archil key in its environment");
  const claim = await claimedVia(server, port, "run-a", { agentId: "agent-a", revisionId: "rev-a" });
  const made = await remoteArchilClaim(port, claim, log);
  assert.ok(made, "the server keeps the claim's disk on Archil");
  assert.equal(made.diskKind, "agent", "the agent's own disk, which the server made for it");
  assert.deepEqual([...archil.disks.keys()], [made.disk.id], "the runner was told the one disk the server made");
  const { workspace, end } = await openRunWorkspace({ mode: 2, agentId: "agent-a", runId: "run-a", archil: made, log });
  await workspace.write("notes/hello.txt", "hello from the run\n");
  assert.equal(Buffer.from(await workspace.read("notes/hello.txt")).toString(), "hello from the run\n");
  assert.ok(await workspace.writeNew?.("notes/once.txt", "once"), "a create that never replaces");
  assert.equal(await workspace.writeNew?.("notes/once.txt", "twice"), false, "and refuses over a file");
  await workspace.append("notes/hello.txt", "and more\n");
  assert.deepEqual((await workspace.list("notes")).map((entry) => entry.name), ["hello.txt", "once.txt"]);
  const grep = await workspace.grep("more", { path: "notes" });
  assert.deepEqual(grep.matches.map((match) => [match.path, match.text]), [["notes/hello.txt", "and more"]]);
  const ran = await workspace.exec(["sh", "-c", "cat notes/hello.txt; echo made > notes/made.txt"], { env: PATH, timeoutMs: 20_000 });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(Buffer.from(ran.stdout).toString(), "hello from the run\nand more\n");
  assert.equal(Buffer.from(await workspace.read("notes/made.txt")).toString(), "made\n");
  await workspace.remove("notes/once.txt");
  assert.equal(await workspace.stat("notes/once.txt"), undefined);
  // The disk holds what the run wrote, under its folder, made with the server's key alone.
  const disk = archil.disks.get(made.disk.id);
  assert.ok([...disk.files.keys()].some((key) => key.endsWith("/runs/run-a/work/notes/hello.txt")), JSON.stringify([...disk.files.keys()]));
  assert.ok(archil.keysMadeWith.length > 0 && archil.keysMadeWith.every((key) => key === archil.key), "every disk was made with the server's key");
  assert.ok(!sent().includes(archil.key), "the account key is in nothing the runner API sent");
  assert.deepEqual([...made.secrets], [], "the runner holds no Archil value");
  // Ended before the API closes: its end may still call the disk.
  await end();
});

test("D3a: another run's disk is refused, nothing done on it; another run's token is fenced", async (t) => {
  const { server, archil, api, port } = await setup(t);
  const a = await claimedVia(server, port, "run-a", { agentId: "agent-a", revisionId: "rev-a" });
  const b = await claimedVia(server, port, "run-b", { agentId: "agent-b", revisionId: "rev-b" });
  const diskA = (await remoteArchilClaim(port, a, log)).disk.id;
  const diskB = (await remoteArchilClaim(port, b, log)).disk.id;
  assert.notEqual(diskA, diskB, "one disk per agent");
  const before = archil.disks.get(diskB).calls.length;
  // Run A's claim naming run B's disk: refused before any call of Archil.
  const crossed = await api.call("POST", `/v2/runner/claims/${a.runId}/archil/putObject`, { runner: "runner-1", token: port.tokenOf(a), epoch: a.epoch, body: { disk: diskB, args: encodeWire(["agent-b/run-b/planted.txt", Buffer.from("x")]) } });
  assert.equal(crossed.status, 403, JSON.stringify(crossed.body));
  assert.equal(crossed.body.error.code, "archil_disk");
  // Run B's path with run A's token: the claim check refuses it.
  const fenced = await api.call("POST", `/v2/runner/claims/${b.runId}/archil/putObject`, { runner: "runner-1", token: port.tokenOf(a), epoch: b.epoch, body: { disk: diskB, args: encodeWire(["agent-b/run-b/planted.txt", Buffer.from("x")]) } });
  assert.equal(fenced.status, 409, JSON.stringify(fenced.body));
  assert.equal(archil.disks.get(diskB).calls.length, before, "nothing reached run B's disk");
  assert.ok(![...archil.disks.get(diskB).files.keys()].some((key) => key.includes("planted")));
});

test("D3a: a released claim and a lapsed one are refused at every Archil route, nothing done", async (t) => {
  const leaseMs = 30_000;
  const { server, clock, archil, api, port } = await setup(t, { leaseMs });
  const lapsing = await claimedVia(server, port, "run-lapse", { agentId: "agent-a", revisionId: "rev-a" });
  const disk = (await remoteArchilClaim(port, lapsing, log)).disk.id;
  const fake = archil.disks.get(disk);
  const calls = fake.calls.length;
  const token = port.tokenOf(lapsing);
  const routes = [["archil/putObject", { disk, args: encodeWire(["x.txt", Buffer.from("x")]) }], ["archil:open", {}], ["archil:mount", {}], ["archil:revoke", {}], ["census", {}]];
  clock.skewMs += leaseMs + 1_000;
  try {
    for (const [route, body] of routes) {
      const lapsed = await api.call("POST", `/v2/runner/claims/${lapsing.runId}/${route}`, { token, epoch: lapsing.epoch, body });
      assert.equal(lapsed.status, 409, `${route} past the lease: ${JSON.stringify(lapsed.body)}`);
    }
  } finally {
    clock.skewMs -= leaseMs + 1_000;
  }
  const released = await claimedVia(server, port, "run-released", { agentId: "agent-a", revisionId: "rev-a" });
  const releasedToken = port.tokenOf(released);
  await remoteArchilClaim(port, released, log);
  assert.equal((await api.call("POST", `/v2/runner/claims/${released.runId}:release`, { token: releasedToken, epoch: released.epoch, body: { state: "parked" } })).status, 200);
  for (const [route, body] of routes) {
    const after = await api.call("POST", `/v2/runner/claims/${released.runId}/${route}`, { token: releasedToken, epoch: released.epoch, body });
    assert.equal(after.status, 409, `${route} after the release: ${JSON.stringify(after.body)}`);
  }
  assert.equal(fake.calls.length, calls, "no refused call reached the disk");
  assert.deepEqual([...archil.control.users.values()].filter((user) => user.nickname?.startsWith("agentrun:run-")).map((user) => user.nickname), [], "no mount credential was minted for a refused claim");
});

test("D3a: the run's mount credential is minted by the server on the claim's disk alone, under the claim's epoch, and revoked there", async (t) => {
  const { server, archil, port } = await setup(t);
  const a = await claimedVia(server, port, "run-a", { agentId: "agent-a", revisionId: "rev-a" });
  const b = await claimedVia(server, port, "run-b", { agentId: "agent-b", revisionId: "rev-b" });
  const madeA = await remoteArchilClaim(port, a, log);
  const madeB = await remoteArchilClaim(port, b, log);
  const token = await madeA.token();
  assert.deepEqual([...madeA.secrets], [token], "the runner's redactor holds the token it was handed");
  assert.equal(archil.control.accepts(madeA.disk.id, token), true, "the claim's disk takes it");
  assert.equal(archil.control.accepts(madeB.disk.id, token), false, "another run's disk refuses it");
  assert.deepEqual([...archil.control.users.values()].filter((user) => user.nickname?.startsWith("agentrun:")).map((user) => user.nickname), [nicknameOf("run-a", a.epoch)]);
  await madeA.revoke();
  assert.equal(archil.control.accepts(madeA.disk.id, token), false, "revoked at Archil by the server");
});

test("D3a: the janitor's Archil work runs on the server: a remove a claim left is asked with the server's key and its row cleared", { timeout: 30_000 }, async (t) => {
  const { server, archil, port } = await setup(t, { janitorEveryMs: 200 });
  const claim = await claimedVia(server, port, "run-left", { agentId: "agent-a", revisionId: "rev-a" });
  const made = await remoteArchilClaim(port, claim, log);
  const token = await made.token();
  // The claim ended with its remove owed: left for the janitor, as a claim whose last revoke failed leaves it.
  await leaveMountRevoke(server.settings, "run-left", { epoch: claim.epoch, disk: made.disk.id, until: await server.sealedKeys.clock() });
  const end = Date.now() + 20_000;
  while ((await server.settings.get(mountRevokeKeyOf("run-left"))) !== undefined && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await server.settings.get(mountRevokeKeyOf("run-left")), undefined, "the server's janitor cleared the left remove");
  assert.equal(archil.control.accepts(made.disk.id, token), false, "and removed the credential at Archil");
});

test("D3a: two runs of one agent share its disk: one's release leaves the other's calls working", async (t) => {
  const { server, api, port } = await setup(t);
  const a = await claimedVia(server, port, "run-a1", { agentId: "agent-a", revisionId: "rev-a" });
  const b = await claimedVia(server, port, "run-a2", { agentId: "agent-a", revisionId: "rev-a" });
  const madeA = await remoteArchilClaim(port, a, log);
  const madeB = await remoteArchilClaim(port, b, log);
  assert.equal(madeA.disk.id, madeB.disk.id, "the agent's one disk");
  assert.equal((await api.call("POST", `/v2/runner/claims/${b.runId}:release`, { token: port.tokenOf(b), epoch: b.epoch, body: { state: "parked" } })).status, 200);
  await madeA.disk.putObject("agents/agent-a/runs/run-a1/work/after.txt", Buffer.from("still here"));
  assert.equal(Buffer.from((await madeA.disk.getRange("agents/agent-a/runs/run-a1/work/after.txt", "bytes=0-99")).body).toString(), "still here");
});

test("D3a: a write bigger than one request crosses in staged pieces and is made on the disk in one call; a create of one stays a create", { timeout: 60_000 }, async (t) => {
  const { server, archil, port } = await setup(t);
  const claim = await claimedVia(server, port, "run-big", { agentId: "agent-a", revisionId: "rev-a" });
  const made = await remoteArchilClaim(port, claim, log);
  const { workspace, end } = await openRunWorkspace({ mode: 2, agentId: "agent-a", runId: "run-big", archil: made, log });
  const big = randomBytes(5 * STAGE_PIECE_BYTES + 12_345);
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const disk = archil.disks.get(made.disk.id);
  const puts = () => disk.calls.filter((one) => one.op === "putObject" || one.op === "createObject").length;
  const before = puts();
  await workspace.write("big.bin", big);
  assert.equal(sha(await workspace.read("big.bin")), sha(big), "read back whole");
  assert.equal(puts() - before, 1, "one put on the disk");
  assert.equal(await workspace.writeNew("big-new.bin", big), true);
  assert.equal(await workspace.writeNew("big-new.bin", randomBytes(STAGE_PIECE_BYTES + 1)), false, "a second create over it is refused, the first kept");
  assert.equal(sha(await workspace.read("big-new.bin")), sha(big));
  await end();
});

test("D3a: a claim whose lease ran out with no release has its Archil claim let go by the server's sweep", async (t) => {
  const { server, clock, archil, port } = await setup(t);
  const claim = await claimedVia(server, port, "run-lapsed", { agentId: "agent-a", revisionId: "rev-a" });
  const served = new ServedArchil({ store: server, ...archil.opens, ...archil.proxies.archil, log }, 50);
  t.after(() => served.close());
  assert.ok(await served.open({ ...claim, until: 0, from: "running" }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(served.size, 1, "kept while its lease holds");
  clock.skewMs += 3_600_000;
  try {
    const end = Date.now() + 5_000;
    while (served.size > 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(served.size, 0, "let go once its lease ran out");
  } finally {
    clock.skewMs -= 3_600_000;
  }
});

test("D3a: staging is bounded per upload, never shared: big writes at once all land, an empty piece and an upload past the cap are refused, and a discarded upload frees its room", { timeout: 60_000 }, async (t) => {
  const { server, archil, api, port } = await setup(t);
  const claim = await claimedVia(server, port, "run-stage", { agentId: "agent-a", revisionId: "rev-a" });
  const made = await remoteArchilClaim(port, claim, log);
  const bodies = Array.from({ length: STAGED_UPLOADS_MAX }, () => randomBytes(2 * STAGE_PIECE_BYTES + 7));
  await Promise.all(bodies.map((body, i) => made.disk.putObject(`agents/agent-a/runs/run-stage/work/at-once-${i}.bin`, body)));
  const disk = archil.disks.get(made.disk.id);
  for (const [i, body] of bodies.entries()) assert.ok(Buffer.from(disk.files.get(`agents/agent-a/runs/run-stage/work/at-once-${i}.bin`)).equals(body), `write ${i} landed whole`);
  const stage = (upload, bytes) => api.call("POST", `/v2/runner/claims/${claim.runId}/archil:stage`, { token: port.tokenOf(claim), epoch: claim.epoch, body: { upload, bytes: encodeWire(bytes) } });
  assert.equal((await stage("empty-upload-1", Buffer.alloc(0))).status, 400, "an empty piece is refused");
  for (let i = 0; i < STAGED_UPLOADS_MAX; i++) assert.equal((await stage(`held-upload-${i}`, Buffer.from("x"))).status, 200);
  const over = await stage("one-too-many", Buffer.from("x"));
  assert.equal(over.status, 429, JSON.stringify(over.body));
  assert.equal((await api.call("POST", `/v2/runner/claims/${claim.runId}/archil:unstage`, { token: port.tokenOf(claim), epoch: claim.epoch, body: { upload: "held-upload-0" } })).status, 200);
  assert.equal((await stage("one-too-many", Buffer.from("x"))).status, 200, "a discarded upload frees its room");
});
