// The Archil round trips of a Mode 2 claim's inputs step: the run's Workspace opened (run-workspace.ts openRunWorkspace:
// its folder ensured, its exec spill folder swept) and its opening message placed (uploads.ts placeRunInputs), on a fake
// disk that answers as staging's Archil does (a put under a folder not there is 404: `parentless`). A fresh run's folder,
// just made by the open, holds nothing: its folders are put from the top down and nothing is looked for in it, six calls
// where the 404 walk took fourteen. A folder that was there (a resumed claim, a retried one, one made before) is read as
// before. The sweep runs beside the folder's check, never after it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { placeRunInputs } from "../dist/uploads.js";
import { openRunWorkspace, runKey } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
/** A redactor that holds no value: the Workspace writes each file as it is given. */
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

const AGENT = "acme";
const RUN = "r1";
const WORK = runKey(AGENT, RUN);
const RUN_DIR = WORK.slice(0, -"/work".length);
const OUT = `${RUN_DIR}/exec-out`;
const MESSAGE = `${WORK}/inputs/message.md`;
const text = (bytes) => Buffer.from(bytes).toString("utf8");
const claimOf = (disk) => ({ disk, region: "aws-us-east-1", image: undefined, secrets: new Set(), release() {} });

/** A disk as staging answers: parentless, every listing one page. `agentThere`: the agent's runs/ folder is there (a run
 *  after its first). */
function diskOf({ agentThere = true } = {}) {
  const disk = new FakeArchilDisk();
  disk.parentless = true;
  disk.pageSize = 1_000;
  if (agentThere) disk.dirs.add(RUN_DIR.slice(0, RUN_DIR.lastIndexOf("/")));
  for (const dir of [...disk.dirs]) for (let cut = dir.indexOf("/"); cut !== -1; cut = dir.indexOf("/", cut + 1)) disk.dirs.add(dir.slice(0, cut));
  return disk;
}

/** The claim's inputs step on `disk`: open, then the message placed as the runner places it. Its calls, from the open's
 *  first. */
async function inputsStep(disk, message = "Say done.") {
  disk.calls.length = 0;
  const logged = [];
  const run = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: AGENT, runId: RUN, archil: claimOf(disk), log: (line) => logged.push(line) });
  await placeRunInputs("/nonexistent-data", RUN, run.workspace, [], message, run.rootMade);
  assert.deepEqual(logged, []);
  return { run, calls: disk.calls.map(({ op, key, prefix }) => `${op} ${key ?? prefix}`) };
}

test("a fresh run's inputs step makes six Archil calls, its folders put from the top down, nothing looked for in a folder it just made", async () => {
  const disk = diskOf();
  const { run, calls } = await inputsStep(disk);
  assert.equal(run.rootMade, true, "the open made the run's folder");
  assert.equal(text(disk.files.get(MESSAGE)), "Say done.");
  assert.deepEqual(calls.toSorted(), [
    `listPage ${WORK}`,
    `listPage ${OUT}/`,
    `putObject ${RUN_DIR}/`,
    `putObject ${WORK}/`,
    `putObject ${WORK}/inputs/`,
    `putObject ${MESSAGE}`,
  ].toSorted(), calls.join("\n"));
  assert.equal(calls.filter((call) => call.startsWith("putObject")).at(-1), `putObject ${MESSAGE}`, "the message after its folder");
  // The sweep's listing goes beside the folder's own, before any put.
  const firstPut = calls.findIndex((call) => call.startsWith("putObject"));
  assert.ok(calls.indexOf(`listPage ${OUT}/`) < firstPut, calls.join("\n"));
});

test("an agent's first run (its runs/ folder not there either) is made all the same: the walk up from the folder above the run's", async () => {
  const disk = diskOf({ agentThere: false });
  const { run } = await inputsStep(disk);
  assert.equal(run.rootMade, true);
  assert.ok(disk.dirs.has(WORK));
  assert.equal(text(disk.files.get(MESSAGE)), "Say done.");
});

test("a run whose folder is gone but whose spill folder is not has it swept: the sweep runs on a fresh folder too", async () => {
  const disk = diskOf();
  disk.dirs.add(RUN_DIR);
  disk.dirs.add(OUT);
  disk.files.set(`${OUT}/old.out`, Buffer.from("left"));
  const { run } = await inputsStep(disk);
  assert.equal(run.rootMade, true);
  assert.equal([...disk.files.keys()].filter((key) => key.startsWith(`${OUT}/`)).length, 0, "the leftover is gone");
  assert.equal(text(disk.files.get(MESSAGE)), "Say done.");
});

test("a run's folder already there, its message not (made before this claim): not made again, and the message looked for first, as before", async () => {
  const disk = diskOf();
  disk.dirs.add(RUN_DIR);
  disk.dirs.add(WORK);
  const { run, calls } = await inputsStep(disk);
  assert.notEqual(run.rootMade, true);
  assert.equal(text(disk.files.get(MESSAGE)), "Say done.");
  assert.ok(calls.includes(`listPage ${WORK}/inputs/`), "the message is looked for");
  assert.equal(calls.filter((call) => call === `putObject ${WORK}/`).length, 0, "the folder is not put again");
});

test("a resumed claim (its folder and message there) makes three calls and leaves the message as it is", async () => {
  const disk = diskOf();
  for (const dir of [RUN_DIR, WORK, `${WORK}/inputs`]) disk.dirs.add(dir);
  disk.files.set(MESSAGE, Buffer.from("the first claim's"));
  const { run, calls } = await inputsStep(disk, "Say done.");
  assert.notEqual(run.rootMade, true);
  assert.equal(text(disk.files.get(MESSAGE)), "the first claim's");
  assert.deepEqual(calls.toSorted(), [`listPage ${WORK}`, `listPage ${OUT}/`, `listPage ${WORK}/inputs/`].toSorted(), calls.join("\n"));
});

test("a retried claim (an earlier attempt made the folder and stopped before the message) finds the folder there and places the message as before", async () => {
  const disk = diskOf();
  const first = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: AGENT, runId: RUN, archil: claimOf(disk), log: () => {} });
  assert.equal(first.rootMade, true);
  const { run, calls } = await inputsStep(disk);
  assert.notEqual(run.rootMade, true, "the retry's open made nothing");
  assert.ok(calls.includes(`listPage ${WORK}/inputs/`), "the message is looked for");
  assert.equal(text(disk.files.get(MESSAGE)), "Say done.");
});

test("no message: nothing placed, the folder made all the same", async () => {
  const disk = diskOf();
  const { run, calls } = await inputsStep(disk, "");
  assert.equal(run.rootMade, true);
  assert.equal(disk.files.has(MESSAGE), false);
  assert.equal(calls.some((call) => call.includes("/inputs")), false);
});
