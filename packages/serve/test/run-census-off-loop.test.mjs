// A run's census counts the run's files off the runner's event loop (census-cut-pool.ts, its worker in
// census-cut-worker.ts), so the runner's other runs go on while it counts. Proven here: the loop stays free while a large
// list is looked for, and the census is the one the same cut makes on this thread; a value is found wherever it lies in
// a file; a file that was not checked fails the count, never counted as one with nothing to cut.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CensusCutUnserved, censusCutBy, censusCutInWorker } from "../dist/census-cut-pool.js";
import { cutOfFile } from "../dist/census-cut-worker.js";
import { censusOf, newTally } from "../dist/run-census.js";
import { RUN_FILE_CUT_MAX } from "../dist/run-files.js";
import { serveFile } from "../dist/serve-file.js";
import { localWorkspace } from "../dist/workspace/index.js";

const KEY = `not-a-secret-${"census-off-loop"}-7be1c4`;
const SEAL = Buffer.alloc(32, 7);

async function folder(t, files) {
  const root = await mkdtemp(join(tmpdir(), "census-off-loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) await writeFile(join(root, path), body);
  return localWorkspace(root);
}

/** The longest gap between ticks of a 5 ms timer while `work` runs: how long the event loop was held. */
async function loopHeldDuring(work) {
  let last = performance.now();
  let most = 0;
  const tick = () => {
    const now = performance.now();
    most = Math.max(most, now - last);
    last = now;
  };
  const timer = setInterval(tick, 5);
  try {
    const value = await work();
    tick();
    return { value, heldMs: most };
  } finally {
    clearInterval(timer);
  }
}

test("the event loop stays free while a census looks for a large list of values, and the census is the one the same cut makes here", { timeout: 120_000 }, async (t) => {
  const values = [KEY, ...Array.from({ length: 6_000 }, (_, i) => `not-a-secret-entry-${i}-${(i * 7_919).toString(36).padStart(8, "q")}`)];
  const files = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.md`, `é ${values[i * 300]} ${"a line of plain notes\n".repeat(4_000)}${KEY}\n`]));
  const workspace = await folder(t, files);
  const { value: census, heldMs } = await loopHeldDuring(() => censusOf(workspace, values, SEAL));
  const began = performance.now();
  const here = await censusOf(workspace, values, SEAL, newTally(), { cut: async (bytes, list) => cutOfFile(bytes, list) });
  const hereMs = performance.now() - began;
  assert.deepEqual(census, here);
  assert.equal(Object.keys(census.files).length, 4);
  assert.ok(Object.values(census.files).every(({ cut }) => cut.length === 2), "both values cut in each file");
  t.diagnostic(`held ${Math.round(heldMs)} ms; counted on this thread ${Math.round(hereMs)} ms`);
  assert.ok(heldMs < hereMs / 4, `the loop was held ${Math.round(heldMs)} ms of a count that takes ${Math.round(hereMs)} ms here`);
});

test("a value is found wherever it lies in the largest file a census counts, across every 4 KiB edge too", { timeout: 120_000 }, async () => {
  const half = Math.floor(KEY.length / 2);
  const bytes = Buffer.alloc(RUN_FILE_CUT_MAX, "a b\n");
  const at = [];
  for (let edge = 4_096; edge < bytes.length; edge += 4_096) at.push([edge - half, edge - half + KEY.length]);
  for (const [start] of at) bytes.write(KEY, start);
  assert.deepEqual(await censusCutInWorker(bytes, [KEY]), at);
});

const WORKERS = {
  "its worker stops": "process.exit(0);",
  "its worker throws": 'throw new Error("down");',
  "its worker says it failed": '({ id }) => ({ id, failed: "RangeError" })',
  "its answer says nothing of a cut": "({ id }) => ({ id })",
  "its answer holds a range that is none": "({ id }) => ({ id, cut: [[0, 4], [9]] })",
};
for (const [why, body] of Object.entries(WORKERS))
  test(`a file whose count is not made fails the census: ${why}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "census-worker-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "worker.mjs");
    await writeFile(file, `import { parentPort } from "node:worker_threads";\n${body.startsWith("(") ? `const answer = ${body};\nparentPort.on("message", (job) => parentPort.postMessage(answer(job)));` : `parentPort.on("message", () => { ${body} });`}\n`);
    const workspace = await folder(t, { "a.md": `plain ${KEY}\n`, "b.md": "plain\n" });
    await assert.rejects(censusOf(workspace, [KEY], SEAL, newTally(), { cut: censusCutBy(pathToFileURL(file)) }), CensusCutUnserved);
  });

test("a file whose count runs past its deadline fails the census, and the next count is made", async (t) => {
  const workspace = await folder(t, { "a.md": `plain ${KEY}\n` });
  await assert.rejects(censusOf(workspace, [KEY], SEAL, newTally(), { cut: censusCutBy(serveFile("dist/census-cut-worker.js"), 0) }), CensusCutUnserved);
  assert.equal(Object.keys((await censusOf(workspace, [KEY], SEAL)).files).length, 1);
});
