// A claim's first writes to its run's folder (run-workspace.ts openRunWorkspace, uploads.ts placeRunInputs) on a disk
// that is out for a moment: tried again until it answers, so the run starts; a disk that stays out ends the claim in
// words that say the storage was unavailable; a failure no wait mends is said at once.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { placeRunInputs } from "../dist/uploads.js";
import { firstWriteAgain } from "../dist/workspace/archil-again.js";
import { openRunWorkspace, runKey, WorkspaceError } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });
const WORK = runKey("acme", "r1");
const MESSAGE = `${WORK}/inputs/message.md`;
const QUICK = { baseMs: 1, capMs: 2, budgetMs: 5_000 };
const SHORT = { baseMs: 5, capMs: 5, budgetMs: 40 };
const answered = (status) => Object.assign(new Error("Please reduce your request rate."), { name: "ArchilS3Error", status, code: "SlowDown" });
const cut = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });

/** A disk whose puts of a key `at` matches fail with `fail()`, the first `times` of them. */
function outAt(at, times, fail = () => answered(503)) {
  const disk = new FakeArchilDisk();
  const put = disk.putObject.bind(disk);
  const met = { failed: 0 };
  disk.putObject = async (key, body) => {
    if (at(key) && met.failed < times) {
      met.failed++;
      throw fail();
    }
    return put(key, body);
  };
  return { disk, met };
}

async function start(disk, firstWrite) {
  const archil = { disk, region: "aws-us-east-1", image: undefined, secrets: new Set(), release() {} };
  const run = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: "acme", runId: "r1", archil, log: () => {}, firstWrite });
  await placeRunInputs("/nonexistent-data", "r1", run.workspace, [], "Say done.", run.rootMade, firstWrite);
}

for (const [what, at] of [["folder", (key) => key === `${WORK}/`], ["inputs folder", (key) => key === `${WORK}/inputs/`], ["message", (key) => key === MESSAGE]]) {
  for (const [how, fail] of [["answers 503", () => answered(503)], ["never answers", cut]]) {
    test(`a disk that ${how} to the run's ${what} three times and then takes it starts the run`, async () => {
      const { disk, met } = outAt(at, 3, fail);
      await start(disk, QUICK);
      assert.equal(met.failed, 3);
      assert.equal(Buffer.from(disk.files.get(MESSAGE)).toString("utf8"), "Say done.");
    });
  }

  test(`a disk that stays out at the run's ${what} ends the claim saying the storage was unavailable`, async () => {
    const { disk, met } = outAt(at, Number.POSITIVE_INFINITY);
    await assert.rejects(start(disk, SHORT), (error) => {
      assert.match(error.message, /the storage that holds the run's files was unavailable \(\d+ tries in 0 s\)\. Archil answered with an error \(HTTP 503\)\. Try again in a minute\./);
      return true;
    });
    assert.ok(met.failed > 1, `${met.failed} tries`);
  });

  test(`a disk that refuses the run's ${what} is asked once`, async () => {
    const { disk, met } = outAt(at, Number.POSITIVE_INFINITY, () => answered(403));
    await assert.rejects(start(disk, QUICK), (error) => !/was unavailable/.test(error.message));
    assert.equal(met.failed, 1);
  });
}

test("a claim let go while it waits stops waiting at once", { timeout: 10_000 }, async () => {
  const { disk, met } = outAt((key) => key === MESSAGE, Number.POSITIVE_INFINITY);
  const claim = new AbortController();
  setTimeout(() => claim.abort(), 20);
  await assert.rejects(start(disk, { baseMs: 60_000, capMs: 60_000, budgetMs: 600_000, signal: claim.signal }), /was unavailable \(1 try/);
  assert.equal(met.failed, 1);
});

for (const [what, key] of [["folder", `${WORK}/`], ["message", MESSAGE]]) {
  test(`a claim let go before its first write of the run's ${what} asks the disk for no write`, async () => {
    const { disk } = outAt(() => false, 0);
    // The message's row: the folder is there already, and only the message's write gets the let-go claim's signal.
    if (what === "message") await start(disk, QUICK);
    disk.files.delete(MESSAGE);
    const asked = [];
    const put = disk.putObject.bind(disk);
    disk.putObject = async (at, body) => {
      asked.push(at);
      return put(at, body);
    };
    const letGo = { ...QUICK, signal: AbortSignal.abort(), claim: AbortSignal.abort() };
    const archil = { disk, region: "aws-us-east-1", image: undefined, secrets: new Set(), release() {} };
    const open = (firstWrite) => openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: "acme", runId: "r1", archil, log: () => {}, firstWrite });
    const outcome = await (what === "folder"
      ? open(letGo)
      : open(QUICK).then((run) => placeRunInputs("/nonexistent-data", "r1", run.workspace, [], "Say done.", false, letGo))
    ).then(() => undefined, (error) => error);
    assert.equal(asked.filter((at) => at === key).length, 0, `the disk was asked for ${JSON.stringify(asked)}`);
    assert.ok(outcome instanceof Error, "the let-go claim's write is refused");
    assert.match(outcome.message, /the run's claim was let go before this write, so nothing was written/);
  });
}

test("a person's stop before the first write leaves it to the run's process to end: the write is made", async () => {
  const { disk } = outAt(() => false, 0);
  await start(disk, { ...QUICK, signal: AbortSignal.abort(), claim: new AbortController().signal });
  assert.equal(disk.files.has(MESSAGE), true);
});

test("a local folder's failure is said at once, a full disk's code read as no network's", async () => {
  let tries = 0;
  const full = new WorkspaceError("UNAVAILABLE", "the disk is full", { cause: Object.assign(new Error("no space left"), { code: "ENOSPC" }) });
  await assert.rejects(firstWriteAgain(async () => { tries++; throw full; }, QUICK), (error) => error === full);
  assert.equal(tries, 1);
});

test("a message already saved is left as it is on a local folder", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "first-write-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const { workspace } = await openRunWorkspace({ mode: 1, agentId: "acme", runId: "r1", data, log: () => {} });
  await placeRunInputs(data, "r1", workspace, [], "First.");
  await placeRunInputs(data, "r1", workspace, [], "Second.");
  assert.equal(Buffer.from(await workspace.read("inputs/message.md")).toString("utf8"), "First.");
});
