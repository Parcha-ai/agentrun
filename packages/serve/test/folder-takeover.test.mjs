// A pane's folder handed to a new pane once its box is dead (workspace/folder-takeover.ts): only when the provider confirms
// the box is gone AND Archil lists every delegation on the folder (and under it) as orphaned, twice; then each is revoked.
// Over a fetch with no port that answers Archil's delegations API and records each call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchilDelegationError, folderHeld, FolderHeld, listDelegations, takeOverFolder } from "../dist/workspace/folder-takeover.js";

const KEY = "fake-archil-account-key-0003";
const DISK = "dsk-00000000000a7a01";

/** Archil's delegations on DISK, as `delegations` lists them; a revoke removes one. `refuse`: the status every call answers. */
function delegationsFake(delegations, { refuse, listBody } = {}) {
  const held = delegations.map((one) => ({ isPending: false, ...one }));
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, auth: init.headers.Authorization });
    if (refuse) return new Response(JSON.stringify({ success: false, error: `no, ${KEY}` }), { status: refuse });
    if (init.method === "GET" && path === `/api/disks/${DISK}/delegations`) return listBody ? listBody() : Response.json({ success: true, data: { delegations: held } });
    if (init.method === "POST" && path === `/api/disks/${DISK}/revoke-delegation`) {
      const at = held.findIndex((one) => one.clientId === body.clientId && one.inodeId === body.inodeId);
      if (at < 0) return new Response(JSON.stringify({ success: false, error: "no such delegation" }), { status: 404 });
      held.splice(at, 1);
      return Response.json({ success: true });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetch, calls, held, control: { region: "aws-us-east-1", key: () => KEY, baseUrl: "https://control.test", fetch } };
}

const revokes = (fake) => fake.calls.filter((one) => one.path.endsWith("/revoke-delegation"));

test("a folder no one holds is free once the provider says its box is gone: nothing is revoked", async () => {
  const fake = delegationsFake([{ clientId: "c-other", inodeId: 7, path: "/wt/b", isOrphaned: true }]);
  let asked = 0;
  assert.deepEqual(await takeOverFolder({ control: fake.control, diskId: DISK, folder: "wt/a", boxGone: async () => (asked++, true) }), { outcome: "free" });
  assert.equal(asked, 1);
  assert.equal(revokes(fake).length, 0, "another pane's folder is never touched");
  assert.equal(fake.calls[0].auth, `Bearer ${KEY}`);
});

test("folderHeld reads whether any client holds the folder or one in it, and revokes nothing; a refused read is an error, never a free folder", async () => {
  const at = (path, isOrphaned = false) => ({ clientId: "c1", inodeId: 7, path, isPending: false, isOrphaned });
  for (const [holds, held] of [[[], false], [[at("runs/r1/work")], true], [[at("runs/r1/work/deep", true)], true], [[at("runs/r1/work2")], false], [[at("runs/r2/work")], false]]) {
    const asked = [];
    const control = { key: async () => "k", region: "aws-us-east-1", baseUrl: "http://127.0.0.1:9", fetch: async (url, init) => (asked.push(init.method), Response.json({ data: { delegations: holds } })) };
    assert.equal(await folderHeld(control, "dsk-1", "/runs/r1/work/"), held);
    assert.deepEqual(asked, ["GET"]);
  }
  await assert.rejects(folderHeld({ key: async () => "k", region: "aws-us-east-1", baseUrl: "http://127.0.0.1:9", fetch: async () => new Response("no", { status: 500 }) }, "dsk-1", "runs/r1/work"), ArchilDelegationError);
});

test("a live holder keeps its folder, and so does an orphaned one whose box the provider still has; nothing is revoked", async () => {
  const live = delegationsFake([{ clientId: "c-a", inodeId: 11, path: "wt/a", isOrphaned: false }]);
  await assert.rejects(takeOverFolder({ control: live.control, diskId: DISK, folder: "wt/a", boxGone: async () => true }), (error) => error instanceof FolderHeld && /live client/.test(error.message));
  assert.equal(revokes(live).length, 0);

  // One delegation under the folder still live is enough to keep it.
  const mixed = delegationsFake([{ clientId: "c-a", inodeId: 11, path: "wt/a", isOrphaned: true }, { clientId: "c-a", inodeId: 12, path: "wt/a/src", isOrphaned: false }]);
  await assert.rejects(takeOverFolder({ control: mixed.control, diskId: DISK, folder: "wt/a", boxGone: async () => true }), FolderHeld);
  assert.equal(revokes(mixed).length, 0);

  const paused = delegationsFake([{ clientId: "c-a", inodeId: 11, path: "wt/a", isOrphaned: true }]);
  await assert.rejects(takeOverFolder({ control: paused.control, diskId: DISK, folder: "wt/a", boxGone: async () => false }), (error) => error instanceof FolderHeld && /not confirmed gone/.test(error.message));
  assert.equal(revokes(paused).length, 0);
});

test("orphaned and the box confirmed gone: the checkout and every delegation under the folder are revoked, no other", async () => {
  const fake = delegationsFake([
    { clientId: "c-a", inodeId: 11, path: "/wt/a", isOrphaned: true },
    { clientId: "c-a", inodeId: 12, path: "wt/a/src/new", isOrphaned: true },
    { clientId: "c-b", inodeId: 21, path: "wt/ab", isOrphaned: true },
    { clientId: "c-b", inodeId: 22, path: "wt/b", isOrphaned: false },
  ]);
  assert.deepEqual(await takeOverFolder({ control: fake.control, diskId: DISK, folder: "wt/a/", boxGone: async () => true }), { outcome: "taken", revoked: 2 });
  assert.deepEqual(revokes(fake).map((one) => one.body), [{ clientId: "c-a", inodeId: 11 }, { clientId: "c-a", inodeId: 12 }]);
  assert.deepEqual(fake.held.map((one) => one.path), ["wt/ab", "wt/b"], "wt/ab is not under wt/a");
});

test("Archil's refusal is an error in words with no key", async () => {
  const fake = delegationsFake([], { refuse: 403 });
  await assert.rejects(listDelegations(fake.control, DISK), (error) => error instanceof ArchilDelegationError && error.status === 403 && !error.message.includes(KEY));
});

test("only a whole list Archil answered counts: a body that breaks off, no list, or an entry that is not a delegation is an error, never a free folder", async () => {
  const cases = {
    "a body that breaks off": () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"success":true,"data":{"delegations":[{"clientId":"c-a",')); controller.error(new Error("the connection was reset")); } }), { status: 200, headers: { "content-type": "application/json" } }),
    "a body that is not JSON": () => new Response("<html>gateway</html>", { status: 200 }),
    "no list": () => Response.json({ success: true, data: {} }),
    "an entry with no isOrphaned": () => Response.json({ success: true, data: { delegations: [{ clientId: "c-a", inodeId: 11, path: "wt/a" }] } }),
    "an entry that is null": () => Response.json({ success: true, data: { delegations: [null] } }),
  };
  for (const [name, listBody] of Object.entries(cases)) {
    const fake = delegationsFake([], { listBody });
    let asked = 0;
    await assert.rejects(takeOverFolder({ control: fake.control, diskId: DISK, folder: "wt/a", boxGone: async () => (asked++, true) }), (error) => error instanceof ArchilDelegationError && !error.message.includes(KEY), name);
    assert.equal(asked, 1, `${name}: the provider was asked first`);
    assert.equal(revokes(fake).length, 0, `${name}: nothing is revoked`);
  }
  // An explicit empty list is a free folder.
  const empty = delegationsFake([], { listBody: () => Response.json({ success: true, data: { delegations: [] } }) });
  assert.deepEqual(await takeOverFolder({ control: empty.control, diskId: DISK, folder: "wt/a", boxGone: async () => true }), { outcome: "free" });
});

test("an empty list is no free folder while the box is not confirmed gone, and Archil's list is not even read", async () => {
  const fake = delegationsFake([]);
  await assert.rejects(takeOverFolder({ control: fake.control, diskId: DISK, folder: "wt/a", boxGone: async () => false }), (error) => error instanceof FolderHeld && !error.live && /not confirmed gone/.test(error.message));
  assert.equal(fake.calls.length, 0);
});

test("only what two readings both list as orphaned is revoked: a hold that came, went, changed hands or came alive between them stops the takeover", async () => {
  const dead = { clientId: "c-a", inodeId: 11, path: "wt/a", isPending: false, isOrphaned: true };
  const second = {
    "one more hold": [dead, { ...dead, clientId: "c-new", inodeId: 12, path: "wt/a/src" }],
    "another client's hold in its place": [{ ...dead, clientId: "c-new" }],
    "the hold is gone": [],
    "the hold is live again": [{ ...dead, isOrphaned: false }],
  };
  for (const [name, then] of Object.entries(second)) {
    let reads = 0;
    const fake = delegationsFake([dead], { listBody: () => Response.json({ success: true, data: { delegations: reads++ === 0 ? [dead] : then } }) });
    await assert.rejects(takeOverFolder({ control: fake.control, diskId: DISK, folder: "wt/a", boxGone: async () => true }), (error) => error instanceof FolderHeld && error.live, name);
    assert.deepEqual([reads, revokes(fake).length], [2, 0], name);
  }
});
