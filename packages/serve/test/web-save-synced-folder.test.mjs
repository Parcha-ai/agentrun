// web_save into a run's folder that a computer holds as a synced folder (synced-folder.ts): the attached Workspace
// (attach.ts) writes each file to a temporary file beside its path, then moves it into place, and every call that may
// change the folder answers once the folder's delta is on the runner's copy (syncingClient over the claim's FolderSync).
// Several saves at once share those syncs: one sync's listing finds a save's temporary file, the save moves it into
// place, and the sync then reads it. That move is no failure of anyone's: every save lands, and the computer's folder and
// the runner's copy both end with each file, byte for byte, and no temporary one. Two of the saves are bigger than a
// piece (PIECE_BYTES), so they go through the runner's pieced create (runner/big-writes.ts) on the attached Workspace,
// as a run's process hands them, and race each other and the small ones; each is written in many chunks and read by the
// syncs as a tar.
//
// The computer is the computer package's fake computerd (computer/test/fake-computerd.mjs), in this process, its
// /workspace a host folder; it has no tar calls, so the client here answers tar.pull as computerd does (a
// file or a directory looked up at tar.pull.begin; a directory's names taken at the first tar.pull.read, then each file
// opened as the archive comes to it: one gone by then ends the archive with not_found, what that read had dropped). A remote
// computer answers each call after a round trip, so a sync's listing and its read of a file it listed are apart in time,
// and a move lands between them; in one process the fs calls are too quick for that to happen on its own, so the client
// here holds a move of a temporary file until a listing that names it has answered (or GATE_MS), and a read of a
// temporary file whose move is under way until that move is done (or GATE_MS), a directory's archive that comes to one included. The network is a table (no socket).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { FolderSync, syncingClient, tarOf } from "@parcha/agentrun-computer";
import { MAX_CHUNK_BYTES } from "../../computer/dist/protocol.js";
import { attachedWorkspace, localWorkspace } from "../dist/workspace/index.js";
import { syncOf } from "../dist/workspace/synced-folder.js";
import { PIECE_BYTES, piecedWorkspace, runBigWrites } from "../dist/runner/big-writes.js";
import { saveSlots, webSave } from "../dist/web-save.js";
import { computerd } from "../../computer/test/fake-computerd.mjs";

const MIB = 1024 * 1024;
const SMALL = 6;
const BIG = [9 * MIB, 12 * MIB];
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

/** An fs error as the protocol's failure. */
const fsFailure = (error) => ({ ok: false, error: { code: error.code === "ENOENT" ? "not_found" : "invalid", message: error.message } });

/** The fake computerd over host folder `box` at /workspace, as a ComputerClient, with tar.pull and the
 *  round-trip gates above. */
function computerClient(box, own) {
  const daemon = computerd({ mounts: [{ src: box, dst: "/workspace" }], root: own });
  /** Each temporary file being moved: `seen` once a listing named it, `done` once it moved. */
  const moving = new Map();
  /** Each open tar.pull: the host path, a directory's names not come to yet (undefined before its first read; a file's own alone), and the bytes made and not read. */
  const pulls = new Map();
  let pullIds = 0;
  const answer = async (method, params, signal) => {
    try {
      return { ok: true, value: await daemon.handle(method, params, signal) };
    } catch (error) {
      return { ok: false, error: { code: error.kind ?? "invalid", message: error.message } };
    }
  };
  /** An archive's closing blocks. */
  const END = tarOf([]);
  /** The blocks of the one entry `name`, at host path `real`. */
  const entryOf = (real, name) => {
    const info = lstatSync(real);
    const mode = info.mode & 0o7777;
    const one = info.isDirectory() ? { name: `${name}/`, type: "dir", mode } : { name, type: "file", mode, body: readFileSync(real) };
    return tarOf([one]).subarray(0, -END.length);
  };
  const tar = async (method, params) => {
    if (method === "tar.pull.begin") {
      const real = join(box, relative("/workspace", params.path));
      let info;
      try {
        info = lstatSync(real);
      } catch (error) {
        return fsFailure(error);
      }
      const id = `pull-${++pullIds}`;
      pulls.set(id, { real, dir: info.isDirectory(), names: info.isDirectory() ? undefined : [basename(real)], made: Buffer.alloc(0), ended: false });
      return { ok: true, value: { id } };
    }
    if (method === "tar.pull.read") {
      const pull = pulls.get(params.id);
      if (!pull) return { ok: false, error: { code: "not_found", message: `no pull ${params.id}` } };
      const most = Math.min(params.maxBytes ?? MAX_CHUNK_BYTES, MAX_CHUNK_BYTES);
      try {
        pull.names ??= readdirSync(pull.real, { recursive: true }).sort();
        while (pull.made.length < most && !pull.ended) {
          const name = pull.names.shift();
          const real = pull.dir && name !== undefined ? join(pull.real, name) : pull.real;
          const gate = moving.get(`/workspace/${relative(box, real)}`);
          if (gate) await Promise.race([gate.done.promise, delay(GATE_MS)]);
          pull.made = Buffer.concat([pull.made, name === undefined ? END : entryOf(real, name)]);
          pull.ended = name === undefined;
        }
      } catch (error) {
        return fsFailure(error);
      }
      const data = pull.made.subarray(0, most);
      pull.made = pull.made.subarray(data.length);
      return { ok: true, value: { data: data.toString("base64"), eof: pull.ended && pull.made.length === 0 } };
    }
    pulls.delete(params.id);
    return { ok: true, value: {} };
  };
  return {
    moved: 0,
    pulled: 0,
    pulledDirs: 0,
    stopped: 0,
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
      if (method.startsWith("tar.pull.")) {
        const answered = await tar(method, params);
        if (method === "tar.pull.begin") this.pulled++;
        if (method === "tar.pull.begin" && answered.ok && pulls.get(answered.value.id).dir) this.pulledDirs++;
        if (method === "tar.pull.read" && !answered.ok && pulls.get(params.id)?.dir) this.stopped++;
        return answered;
      }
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

test(`${SMALL + BIG.length} web_saves at once into a synced folder, ${BIG.length} of them pieced, all land: a temporary file moved into place while a sync reads it fails none of them, and the computer's folder and the runner's copy end with every file, byte for byte, and no temporary one`, async (t) => {
  const box = scratch();
  // The folder already holds media/, so each changed file is pulled on its own (files.read, or a tar.pull for one over a
  // chunk); a new folder's tar pull of its tree is the computer package's sync-folder tests'.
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
  const attached = attachedWorkspace(localWorkspace(join(base, "work")), computer);
  // As a run's process holds it: a create of more than a piece goes through the runner's pieced create.
  const bigWrites = runBigWrites();
  const pieces = bigWrites.pieces(attached);
  const pieced = [];
  const ws = piecedWorkspace(attached, { ...pieces, writeNew: (path, size, pull, signal) => (pieced.push(path), pieces.writeNew(path, size, pull, signal)) });

  const bodies = [...Array.from({ length: SMALL }, (_, i) => png(40_000 + i * 50_000)), ...BIG.map(png)];
  const net = network(Object.fromEntries(bodies.map((body, i) => [`https://cdn.example/f${i}.png`, () => new Response(body, { status: 200, headers: { "content-type": "image/png" } })])));
  const slots = saveSlots(bodies.length);
  const answers = await Promise.all(bodies.map((_, i) => webSave({ url: `https://cdn.example/f${i}.png`, path: `media/f${i}.png` }, ws, { ...net, slots })));

  assert.deepEqual(answers, bodies.map((body, i) => ({ ok: true, path: `media/f${i}.png`, bytes: body.length, content_type: "image/png", url: `https://cdn.example/f${i}.png` })));
  assert.deepEqual(pieced.sort(), bodies.flatMap((body, i) => (body.length > PIECE_BYTES ? [`media/f${i}.png`] : [])).sort(), "the bodies over a piece went through the pieced create");
  assert.equal(raw.moved, bodies.length);
  t.diagnostic(`${raw.pulled} tars, ${raw.pulledDirs} of the directory, ${raw.stopped} of them stopped at a file that had gone`);
  assert.ok(raw.pulledDirs > 0, "a sync read the directory as one tar while files moved in it");
  assert.ok(raw.pulled >= BIG.length, `the syncs pulled the big files as tars (${raw.pulled} pulls)`);
  // In the computer: each file, byte for byte, and no temporary one left.
  assert.deepEqual(readdirSync(join(box, "media")).sort(), bodies.map((_, i) => `f${i}.png`).sort());
  for (const [i, body] of bodies.entries()) assert.ok(readFileSync(join(box, "media", `f${i}.png`)).equals(body), `media/f${i}.png in the computer`);
  // On the runner's copy: each file, byte for byte, and no temporary one.
  assert.deepEqual([...sink.files.keys()].sort(), bodies.map((_, i) => `media/f${i}.png`).sort());
  for (const [i, body] of bodies.entries()) assert.ok(sink.files.get(`media/f${i}.png`).equals(body), `media/f${i}.png on the runner's copy`);
  bigWrites.close();
  raw.close();
});
