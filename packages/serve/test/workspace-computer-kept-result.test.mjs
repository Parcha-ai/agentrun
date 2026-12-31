import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { KEPT_METHODS } from "../dist/workspace/computer-kept.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { leaveComputer } from "../dist/workspace/computer-left.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const now = 1_764_547_200_000;
const self = { runner: "here", incarnation: "one" };
const other = { runner: "there", incarnation: "two" };
const computer = { provider: "modal", kind: "sandbox" };
const claim = { runId: "run", server: "0123456789ab", startedAt: now, holder: self, epoch: 5, computer };
const kept = { ...computer, id: "old", name: "old", epoch: 3, until: now + 100, started: now, folder: "archil" };
const key = "computer_kept:run";
const ok = (value) => ({ ok: true, value });
const ready = { provider: "Modal", kind: "sandbox", hello: { os: "linux", arch: "amd64" } };
const plain = { kind: "sandbox", folder: "bind" };

// Start directly from the row a park left. Compare the serialized rows at
// the store boundary, including the order of the fields in each receipt.
async function resume(t, options) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const root = mkdtempSync(join(tmpdir(), "kept-result-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const machine = fakeComputer(root);
  const events = [];
  const initial = { ...kept, ...(options.owner ? other : {}), ...options.row };
  const rows = new Map([[key, JSON.stringify(initial)]]);
  const settings = {
    get: async (k) => rows.has(k) ? JSON.parse(rows.get(k)) : undefined,
    async put(k, value) {
      rows.set(k, JSON.stringify(value));
      if (k === key) events.push(rows.get(k));
    },
    async putIfAbsent(k, value) {
      if (!rows.has(k)) await this.put(k, value);
      return this.get(k);
    },
    async replaceIf(k, was, value) {
      if (JSON.stringify(was) !== rows.get(k)) return false;
      if (value.ending && options.rejectRestore) return false;
      await this.put(k, value);
      return true;
    },
    async removeIf(k, was) {
      if (JSON.stringify(was) !== rows.get(k)) return false;
      events.push("remove");
      if (options.race) {
        await this.put(k, { ...initial, ending: true });
        return false;
      }
      return rows.delete(k);
    },
    remove: async (k) => void rows.delete(k),
  };
  const store = {
    settings,
    sealedKeys: { clock: async () => {
      if (options.clockFails) throw new Error("clock unavailable");
      return now;
    } },
    runners: { live: () => {
      events.push("owner");
      if (options.owner === "throws") throw new Error("unavailable");
      if (options.owner === "unreadable") return Promise.reject(new Error("unavailable"));
      return Promise.resolve(options.owner === "gone" ? [] : [other]);
    } },
  };
  const provider = {
    id: "modal", version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ok("prepared"),
    async attach({ id }) {
      events.push("attach " + id);
      if (id === "left" || !options.reached) return { ok: false, error: { code: options.code ?? "not_found", message: "unavailable" } };
      return ok({ id, name: id, spec: { mount: (await machine.readBack()).value } });
    },
    async connect({ id }) {
      events.push("connect " + id);
      const hello = { ...ready.hello, kind: "linux", groups: ["exec", "files", "processes"] };
      return ok({ client: machine.client, hello, close: async () => void events.push("close " + id) });
    },
    async list(labels) {
      events.push("list");
      return ok(options.listed ? [{ ref: { id: "old", name: "old" }, labels: { ...labels, "agentrun.epoch": "3" } }] : []);
    },
    create: async () => ok({ id: "new", name: "new" }),
    release: async ({ id }, how) => { events.push(how + " " + id); return ok(); },
  };
  if (options.left) leaveComputer({
    ...claim, ...computer, epoch: 4, folder: "archil", id: "left", name: "left",
    drop: async () => void events.push("drop left"),
  });
  const result = await computerForClaim(claim, store, {
    mode: 2, kinds: KINDS, keyOf: async () => "fixture", providers: { modal: () => provider },
    spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "open" }),
    workspace: localWorkspace(root), check: { readBackOf, epoch: 5 }, startNow: true,
    inheritMount: () => events.push("inherit"), mountDisk: () => "new-disk",
    hadComputer: async () => options.journal ?? true,
    onConnected: (phase) => events.push(JSON.stringify(phase)), log() {},
  });
  return { result, events, row: () => rows.get(key) };
}

// A provider refusal can accompany any owner answer, including no answer.
// A failed restore leaves the taking row. An absent keeper can still be
// reported, but a live keeper can only end a row we actually gave back.
for (const [name, owner, rejectRestore, reason] of [
  ["same runner", undefined, false, {}],
  ["live runner", "live", false, { elsewhere: true }],
  ["gone runner", "gone", false, { lost: true }],
  ["live runner, restore fails", "live", true, {}],
  ["gone runner, restore fails", "gone", true, { lost: true }],
  ["runner read fails", "unreadable", false, { elsewhere: true }],
]) {
  for (const code of ["not_found", "refused"]) {
    test(`kept attach returns ${code} with ${name}`, async (t) => {
      const { result, events, row } = await resume(t, { code, owner, rejectRestore, listed: true });
      const original = { ...kept, ...(owner ? other : {}) };
      const taking = JSON.stringify({ ...original, taking: 5 });
      const ending = JSON.stringify({ ...original, ending: true });
      const ended = JSON.stringify({ ...original, ended: true });
      const replaced = { ...plain, ...reason, ...(code === "refused" ? { refused: true } : {}) };
      assert.deepEqual(events, [
        taking, "attach old", ...(rejectRestore ? [] : [ending]), ...(owner ? ["owner"] : []),
        "list", "delete old", ...(rejectRestore ? [] : [ended]), "connect new", JSON.stringify({ ...ready, replaced }),
      ]);
      assert.equal(row(), rejectRestore ? taking : ended);
      assert.equal(JSON.stringify(result.replaced), JSON.stringify(replaced));
      await result.release();
    });
  }
}

for (const [name, options, replaced] of [
  ["clock fails before taking", { row: other, clockFails: true, unswept: true }, plain],
  ["clock fails on an ending row", { row: { ending: true }, clockFails: true }, { ...plain, lapsed: true }],
  ["time is up", { row: { until: now } }, { ...plain, lapsed: true }],
  ["time alone does not prove replacement", { row: { until: now }, journal: false }, undefined],
]) {
  test(name, async (t) => {
    const { result, events, row } = await resume(t, options);
    const phase = replaced ? { ...ready, replaced } : ready;
    // A row never marked taking may still be taken by a later claim, so nothing older is listed to delete.
    assert.deepEqual(events, [...(options.unswept ? [] : ["list"]), "connect new", JSON.stringify(phase)]);
    assert.equal(row(), JSON.stringify({ ...kept, ...options.row }));
    assert.deepEqual(result.replaced, replaced);
    await result.release();
  });
}

test("another claim wins before the mount transfers", async (t) => {
  const { result, events, row } = await resume(t, { reached: true, race: true });
  const ending = JSON.stringify({ ...kept, ending: true });
  assert.deepEqual(events, [
    JSON.stringify({ ...kept, taking: 5 }), "attach old", "connect old", "remove", ending,
    "close old", "list", "connect new", JSON.stringify({ ...ready, replaced: plain }),
  ]);
  assert.equal(row(), ending);
  await result.release();
});

test("a failed local return falls back to the parked computer with its epoch and disk", async (t) => {
  const disk = "original";
  const { result, events, row } = await resume(t, { reached: true, left: true, row: { disk } });
  assert.deepEqual(events, [
    "attach left", "drop left", JSON.stringify({ ...kept, disk, taking: 5 }), "attach old",
    "connect old", "remove", "inherit", JSON.stringify({ ...ready, kept: true }),
  ]);
  assert.equal(result.replaced, undefined);
  assert.equal(row(), undefined);
  assert.equal(await result.park("answer"), true);
  assert.equal(row(), JSON.stringify({ ...kept, until: now + 600_000, disk, daemon: "0", methods: KEPT_METHODS }));
});

// No journal or listing corroborates a previous launch. The receipt drives
// cleanup. Only a refusal or a known keeper outcome proves a replacement.
for (const [name, options, reason] of [
  ["a receipt on its own", {}, undefined],
  ["a refusal without an owner", { code: "refused" }, { refused: true }],
  ["a missing keeper", { owner: "gone" }, { lost: true }],
  ["a live keeper", { owner: "live" }, { elsewhere: true }],
]) {
  test(`without a listed computer or journal entry: ${name}`, async (t) => {
    const { result, events, row } = await resume(t, { ...options, journal: false });
    const replaced = reason && { ...plain, ...reason };
    assert.deepEqual(result.replaced, replaced);
    assert.equal(events.at(-1), JSON.stringify(replaced ? { ...ready, replaced } : ready));
    assert.equal(row(), JSON.stringify({ ...kept, ...(options.owner ? other : {}), ending: true }));
    await result.release();
  });
}

test("a refusal and the restored row survive a keeper lookup that throws before returning a promise", async (t) => {
  const { result, events, row } = await resume(t, { code: "refused", owner: "throws", listed: true });
  const restored = { ...kept, ...other };
  const replaced = { ...plain, refused: true };
  assert.deepEqual(events, [
    JSON.stringify({ ...restored, taking: 5 }), "attach old", JSON.stringify({ ...restored, ending: true }),
    "owner", "list", "delete old", JSON.stringify({ ...restored, ended: true }),
    "connect new", JSON.stringify({ ...ready, replaced }),
  ]);
  assert.equal(row(), JSON.stringify({ ...restored, ended: true }));
  assert.deepEqual(result.replaced, replaced);
  await result.release();
});
