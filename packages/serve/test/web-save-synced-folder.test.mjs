// web_save into a run's folder that a computer holds as a synced folder (synced-folder.ts): the attached Workspace
// (attach.ts) writes each file to a temporary file beside its path, then moves it into place, and every call that may
// change the folder answers once the folder's delta is on the runner's copy (syncingClient over the claim's FolderSync).
// Several saves at once share those syncs: one sync's listing finds a save's temporary file, the save moves it into
// place, and the sync then reads it. That move is no failure of anyone's: every save lands, and the copy ends with each
// file and no temporary one.
//
// The computer is the computer package's fake computerd (computer/test/fake-computerd.mjs), in this process, its
// /workspace a host folder. A remote computer answers each call after a round trip, so a sync's listing and its read of a
// file it listed are apart in time, and a move lands between them; in one process the fs calls are too quick for that to
// happen on its own, so the client here holds a move of a temporary file until a listing that names it has answered (or
// GATE_MS), and a read of a temporary file whose move is under way until that move is done (or GATE_MS). The network is a
// table (no socket).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { FolderSync, syncingClient } from "@parcha/agentrun-computer";
import { attachedWorkspace, localWorkspace } from "../dist/workspace/index.js";
import { syncOf } from "../dist/workspace/synced-folder.js";
import { saveSlots, webSave } from "../dist/web-save.js";
import { computerd } from "../../computer/test/fake-computerd.mjs";

const SAVES = 6;
const GATE_MS = 500;
const TEMP = /\/\.workspace-[0-9a-f]+\.tmp$/;

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-websave-synced-"));
  dirs.push(dir);
  return dir;
};

/** A deferred promise. */
const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => (resolve = settle));
  return { promise, resolve };
};

/** The fake computerd over host folder `box` at /workspace, as a ComputerClient, with the round-trip gates above. */
function computerClient(box, own) {
  const daemon = computerd({ mounts: [{ src: box, dst: "/workspace" }], root: own });
  /** Each temporary file being moved: `seen` once a listing named it, `done` once it moved. */
  const moving = new Map();
  const answer = async (method, params, signal) => {
    try {
      return { ok: true, value: await daemon.handle(method, params, signal) };
    } catch (error) {
      return { ok: false, error: { code: error.kind ?? "invalid", message: error.message } };
    }
  };
  return {
    moved: 0,
    async call(method, params, options) {
      if (method === "files.move" && TEMP.test(params.from)) {
        const gate = { seen: deferred(), done: deferred() };
        moving.set(params.from, gate);
        await Promise.race([gate.seen.promise, delay(GATE_MS)]);
        const result = await answer(method, params, options?.signal);
        this.moved++;
        moving.delete(params.from);
        gate.done.resolve();
        return result;
      }
      if ((method === "files.read" || method === "tar.pull.begin") && moving.has(params.path)) await Promise.race([moving.get(params.path).done.promise, delay(GATE_MS)]);
      const result = await answer(method, params, options?.signal);
      if (method === "files.list" && result.ok) for (const entry of result.value.entries) moving.get(entry.path)?.seen.resolve();
      return result;
    },
    close() { daemon.close(); },
  };
}

/** The runner's copy of the run's folder, in memory: what the syncs put there. */
function memorySink() {
  const files = new Map();
  const done = { ok: true, value: undefined };
  return {
    files,
    async put(path, body) { files.set(path, Buffer.from(body)); return done; },
    async mkdir() { return done; },
    async remove(path, type) { if (type === "file") files.delete(path); return done; },
    async meta() { return done; },
  };
}

/** A table network: every name public, each URL from `answers`. */
const network = (answers) => ({
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => answers[url.href]?.() ?? new Response("Not here.", { status: 404, headers: { "content-type": "text/plain" } }),
});
const png = (size) => Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), randomBytes(size - 8)]);

test(`${SAVES} web_saves at once into a synced folder all land: a temporary file moved into place while a sync reads it fails none of them, and the runner's copy ends with every file and no temporary one`, async () => {
  const box = scratch();
  // The folder already holds media/, so each changed file is read on its own (files.read: every file here is one chunk);
  // a new folder's tar pull, which this fake computerd has no call for, is the computer package's sync-folder tests'.
  mkdirSync(join(box, "media"));
  const raw = computerClient(box, scratch());
  const sink = memorySink();
  // The runner's clock moves a second at each sync, as it does where a sync's puts go to a remote disk: so a file written
  // within a second of a listing is read again at the next sync (sync-folder.ts, the racy rule), a save's temporary file
  // among them, by then possibly moved into place.
  let clock = 0;
  const held = { folder: new FolderSync(raw, sink, { now: () => (clock += 1000) }) };
  assert.deepEqual(await held.folder.baseline(), { ok: true, value: undefined });
  const computer = { id: "fake-1", client: syncingClient(raw, syncOf(held)), readBack: async () => ({ ok: true, value: { kind: "sync", epoch: 7 } }) };
  const base = scratch();
  mkdirSync(join(base, "work"));
  const ws = attachedWorkspace(localWorkspace(join(base, "work")), computer);

  const bodies = Array.from({ length: SAVES }, (_, i) => png(40_000 + i * 50_000));
  const net = network(Object.fromEntries(bodies.map((body, i) => [`https://cdn.example/f${i}.png`, () => new Response(body, { status: 200, headers: { "content-type": "image/png" } })])));
  const slots = saveSlots(SAVES);
  const answers = await Promise.all(bodies.map((_, i) => webSave({ url: `https://cdn.example/f${i}.png`, path: `media/f${i}.png` }, ws, { ...net, slots })));

  assert.deepEqual(answers, bodies.map((body, i) => ({ ok: true, path: `media/f${i}.png`, bytes: body.length, content_type: "image/png", url: `https://cdn.example/f${i}.png` })));
  assert.equal(raw.moved, SAVES);
  // In the computer: each file, and no temporary one left.
  assert.deepEqual(readdirSync(join(box, "media")).sort(), bodies.map((_, i) => `f${i}.png`).sort());
  // On the runner's copy: each file, byte for byte, and no temporary one.
  assert.deepEqual([...sink.files.keys()].sort(), bodies.map((_, i) => `media/f${i}.png`).sort());
  for (const [i, body] of bodies.entries()) assert.ok(sink.files.get(`media/f${i}.png`).equals(body), `media/f${i}.png on the runner's copy`);
  raw.close();
});
