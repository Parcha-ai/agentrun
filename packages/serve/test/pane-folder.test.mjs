// A pane on its workspace's disk (workspace/pane-folder.ts): which disk a pane run keeps its work on, and the takeover
// its mount asks for when the agent's workspace there is held. The takeover is folder-takeover.ts's, over a fake Archil
// delegations API, read again while a hold is live (a box just released leaves a hold Archil marks orphaned in seconds).
import assert from "node:assert/strict";
import { test } from "node:test";
import { FolderHeld } from "../dist/workspace/folder-takeover.js";
import { cutLayer, LAYER_BYTES, paneDiskOf, paneTakeOver } from "../dist/workspace/pane-folder.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { workspaceDiskKey } from "../dist/workspace/workspace-disk.js";

const DISK = "dsk-00000000000a7a01";
const FOLDER = "agents/a1-0123456789abcdef/workspace";

/** A store with `rows` in its settings, run r1 in workspace `runWs` and every agent in `agentWs`. */
const storeOf = (rows, { runWs = null, agentWs = null } = {}) => ({
  settings: { get: async (key) => rows[key] },
  runs: { workspace: async () => runWs },
  agents: { workspace: async () => agentWs },
});

test("paneDiskOf: the run's workspace's disk when it has one made and available (the run's own workspace first, else its agent's); else none", async () => {
  const region = "gcp-us-central1";
  const record = { diskId: DISK, region, scope: { kind: "workspace", id: "acme" } };
  const saved = { ...record, region: "aws-us-east-1" };
  const read = (rows, scope) => paneDiskOf(storeOf(rows, scope), "r1", "a1", region);
  assert.deepEqual(await read({ [workspaceDiskKey("acme")]: saved }, { runWs: "acme", agentWs: "other" }), saved);
  assert.deepEqual(await read({ [workspaceDiskKey("acme")]: { diskId: DISK } }, { agentWs: "acme" }), record, "the agent's workspace when the run names none");
  assert.deepEqual(await read({ [workspaceDiskKey(null)]: { diskId: DISK } }), { ...record, scope: { kind: "workspace", id: null } }, "the requests with no workspace share one");
  assert.equal(await read({ [workspaceDiskKey("acme")]: { ...saved, pending: true } }, { runWs: "acme" }), undefined, "made, not yet available");
  assert.equal(await read({ [workspaceDiskKey("other")]: { diskId: DISK } }, { runWs: "acme" }), undefined, "another workspace's disk is never this pane's");
  assert.equal(await read({}, { runWs: "acme" }), undefined);
});

/** A claim whose takeOverFolder answers each of `answers` in turn (an Error is thrown), recording each call. */
function claimOf(answers) {
  const calls = [];
  return {
    calls,
    takeOverFolder: async (folder, boxGone, signal) => {
      calls.push({ folder, gone: await boxGone(), signal });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}
const noWait = async () => {};

test("paneTakeOver: a free folder or a dead box's hold taken is ok; boxGone is the mount's own", async () => {
  for (const answer of [{ outcome: "free" }, { outcome: "taken", revoked: 2 }]) {
    const claim = claimOf([answer]);
    const done = await paneTakeOver(claim, { sleep: noWait })({ disk: DISK, folder: FOLDER, boxGone: async () => true });
    assert.deepEqual(done, { ok: true, value: undefined });
    assert.deepEqual(claim.calls.map(({ folder, gone }) => ({ folder, gone })), [{ folder: FOLDER, gone: true }]);
  }
});

test("paneTakeOver: a hold read live is read again until it is orphaned and taken, within the wait; past it, refused in the takeover's words", async () => {
  const live = new FolderHeld(`The folder ${FOLDER} is checked out by a live client (1 delegation not orphaned): its pane is still running, so it is not taken.`, true);
  const settles = claimOf([live, live, { outcome: "taken", revoked: 1 }]);
  const waits = [];
  const done = await paneTakeOver(settles, { everyMs: 5, sleep: async (ms) => { waits.push(ms); } })({ disk: DISK, folder: FOLDER, boxGone: async () => true });
  assert.deepEqual(done, { ok: true, value: undefined });
  assert.equal(settles.calls.length, 3);
  assert.deepEqual(waits, [5, 5]);

  const stays = claimOf([live]);
  const refused = await paneTakeOver(stays, { waitMs: 0, sleep: noWait })({ disk: DISK, folder: FOLDER, boxGone: async () => true });
  assert.deepEqual(refused, { ok: false, error: { code: "refused", message: live.message } });
  assert.equal(stays.calls.length, 1);
});

test("paneTakeOver: an orphaned hold whose box is not confirmed gone, or Archil refusing, is refused at once, never read again", async () => {
  for (const error of [new FolderHeld(`The folder ${FOLDER}'s holder is orphaned at Archil, and its box is not confirmed gone: a paused box keeps its folder, so it is not taken.`, false), new Error("Archil refused to list the delegations on the disk (503): busy")]) {
    const claim = claimOf([error]);
    const done = await paneTakeOver(claim, { sleep: noWait })({ disk: DISK, folder: FOLDER, boxGone: async () => false });
    assert.deepEqual(done, { ok: false, error: { code: "refused", message: error.message } });
    assert.equal(claim.calls.length, 1);
  }
  const none = await paneTakeOver({}, { sleep: noWait })({ disk: DISK, folder: FOLDER, boxGone: async () => true });
  assert.equal(none.ok, false);
});

test("openRunWorkspace with view: an agent's workspace whose computer mount has its shared folders at /ws too; never a run's folder, never Mode 1", async () => {
  await assert.rejects(openRunWorkspace({ mode: 1, folder: "agent", view: true, agentId: "a1", runId: "r1", data: "/nonexistent", log: () => {} }), /Mode 2 alone/);
  const { keepText } = await import("../dist/runner/redact.js");
  await assert.rejects(openRunWorkspace({ mode: 2, folder: "run", view: true, agentId: "a1", runId: "r1", archil: { disk: {}, region: "aws-us-east-1" }, redact: keepText, log: () => {} }), /agent's workspace alone/);
});

test("instructionLayers: the workspace's desk/AGENTS.md and the agent's agents/<agent>/AGENTS.md (CLAUDE.md where there is no AGENTS.md), cut at 64 KiB; one that can't be read is said and left out", async () => {
  const { instructionLayers, LAYER_BYTES } = await import("../dist/workspace/pane-folder.js");
  const { agentFolderKey } = await import("../dist/workspace/workspace-disk.js");
  const notFound = () => Object.assign(new Error("NoSuchKey"), { status: 404 });
  const diskOf = (files, { broken } = {}) => ({
    asked: [],
    async getRange(key, range) {
      this.asked.push({ key, range });
      if (broken && key.startsWith(broken)) throw Object.assign(new Error("Archil answered 503"), { status: 503 });
      if (!(key in files)) throw notFound();
      return files[key] === "" ? { status: 416, body: new Uint8Array() } : { status: 206, body: Buffer.from(files[key]) };
    },
  });
  const agentFolder = agentFolderKey("claude");
  const disk = diskOf({ "desk/AGENTS.md": "Run pnpm test before a push.", [`${agentFolder}/CLAUDE.md`]: "You are claude: review, never merge." });
  const lines = [];
  assert.deepEqual(await instructionLayers(disk, "claude", (line) => lines.push(line)), { workspace: "Run pnpm test before a push.", agent: "You are claude: review, never merge." });
  assert.ok(disk.asked.every(({ range }) => range === `bytes=0-${LAYER_BYTES - 1}`));
  assert.deepEqual(lines, [`the instructions on the workspace disk at this pane's start: desk/ 28 bytes, ${agentFolder}/ 36 bytes`], "what was read is said at every start");
  lines.length = 0;
  assert.deepEqual(await instructionLayers(diskOf({ "desk/AGENTS.md": "" }), "codex", () => {}), { workspace: "" }, "an empty file is an empty layer; none is no layer");
  const failing = diskOf({ [`${agentFolder}/AGENTS.md`]: "mine" }, { broken: "desk/" });
  assert.deepEqual(await instructionLayers(failing, "claude", (line) => lines.push(line)), { agent: "mine" });
  assert.match(lines.join("\n"), /desk\/ on the workspace disk could not be read, so the pane starts without them: Archil answered 503/);

  // A disk that never answers holds the pane's start no longer than the deadline: the late layer is said and left out.
  const slow = { getRange: (key) => (key.startsWith("desk/") ? new Promise(() => {}) : Promise.resolve({ status: 206, body: Buffer.from("mine") })) };
  const late = [];
  const started = Date.now();
  assert.deepEqual(await instructionLayers(slow, "claude", (line) => late.push(line), 50), { agent: "mine" });
  assert.ok(Date.now() - started < 2_000, "the start waited past the deadline");
  assert.match(late.join("\n"), /desk\/ on the workspace disk were not read in 50 ms, so the pane starts without them/);
  assert.match(late.join("\n"), /at this pane's start: desk\/ none, /, "a layer left out is said as none");
});

test("instructionLayers: a first read on a cold disk (a key minted, the gateway reached) that takes several seconds still gives the pane its layers; only a disk that never answers is left out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { instructionLayers } = await import("../dist/workspace/pane-folder.js");
  const { agentFolderKey } = await import("../dist/workspace/workspace-disk.js");
  const notFound = () => Object.assign(new Error("NoSuchKey"), { status: 404 });
  const files = { "desk/AGENTS.md": "When asked for the workspace word, say BANANA.", [`${agentFolderKey("claude")}/AGENTS.md`]: "You are claude." };
  // Each read answers 6 s after it is asked: a cold start's, as a pane's first request to Archil's gateway can take.
  const cold = { getRange: (key) => new Promise((resolve, reject) => setTimeout(() => (key in files ? resolve({ status: 206, body: Buffer.from(files[key]) }) : reject(notFound())), 6_000)) };
  const lines = [];
  const reading = instructionLayers(cold, "claude", (line) => lines.push(line));
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  assert.deepEqual(await reading, { workspace: files["desk/AGENTS.md"], agent: "You are claude." }, `the layers a cold disk gives in 6 s: ${lines.join(" | ")}`);
});

// The head of a held value left out at a full read's end is looked for in time that grows with the value and the text,
// not with their product: a long value of one repeated character, and a last word nearly that value, takes milliseconds.
test("cutLayer: a full read whose last whole word is nearly a long held value of one repeated character is cut in time linear in both", () => {
  const value = `b${"a".repeat(32_768)}`;
  const cut = Object.assign((text) => text, { offered: () => [value] });
  const head = `Say MARK-FIRST. ${"filler words ".repeat(5_000)}`;
  const text = `${head}c${"a".repeat(32_768)} ${"z".repeat(2 * LAYER_BYTES)}`;
  const started = performance.now();
  const kept = cutLayer(text, cut);
  const ms = performance.now() - started;
  assert.ok(kept.startsWith("Say MARK-FIRST.") && Buffer.byteLength(kept) <= LAYER_BYTES, "cut and trimmed");
  assert.ok(ms < 1_000, `cut in ${Math.round(ms)} ms`);
});

// A layer is trimmed to LAYER_BYTES at a character's start: a character the limit falls inside is left out whole, never
// kept as a replacement character.
test("cutLayer: a layer whose read limit falls inside a character keeps none of it", () => {
  const kept = cutLayer(`${"a".repeat(LAYER_BYTES - 2)}\u{1F600} tail`, Object.assign((text) => text));
  assert.ok(!kept.includes("\uFFFD") && kept === "a".repeat(LAYER_BYTES - 2), `kept ${Buffer.byteLength(kept)} bytes ending ${JSON.stringify(kept.slice(-3))}`);
});

// A runner that holds many values (each with its JSON and base64 forms) still cuts a full read: the forms are never
// spread into one call's arguments.
test("cutLayer: a full read cut by a redactor offering 80,000 values is cut", () => {
  const values = Array.from({ length: 80_000 }, (_, at) => `unheld-value-${at}-abcdefgh`);
  const cut = Object.assign((text) => text, { offered: () => values });
  const kept = cutLayer(`Say MARK-FIRST. ${"filler words ".repeat(5_000)} ${"z".repeat(2 * LAYER_BYTES)}`, cut);
  assert.ok(kept.startsWith("Say MARK-FIRST."), "cut and trimmed");
});
