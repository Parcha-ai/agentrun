// The marks a run's files are checked by, kept in the store's settings and its census, over two connections to one store.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { earlierRuns } from "../dist/earlier-run.js";
import { runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { checkedFile } from "../dist/run-file-checked.js";
import { endKeys, keyEnded, keysEnded, keySum, mayCompare, sha256Of } from "../dist/run-keys-ended.js";
import { launchBody } from "../dist/run-launch.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { folderMarks, runFolderMounted } from "../dist/workspace/folder-mounted.js";
import { runFolder } from "../dist/workspace/paths.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const HELD = "not-a-secret-one-0123456789";
const LATER = "not-a-secret-two-0123456789";
const AFTER = 2 * 3_600_000;

/** One store, open twice, with one agent. */
async function twice(t) {
  const one = await storeOn(t);
  const other = await storeOn(t, { file: one.file, clock: one.clock, role: "runner" });
  await agentWithRevision(one.store);
  const sealKey = randomBytes(32);
  const options = { data: one.dir, sealKey, env: {}, log: () => {} };
  const run = async (store, id, key, files, from) => {
    const sealed = sealRunLaunch(sealKey, id, { model: { key, origin: "https://mcp.example.test" } });
    const taken = from && { run: from, epoch: (await store.runs.get(from)).epoch };
    const carried = taken ? await earlierRuns({ store, sealKey, outOfScope: async () => false }).carried(id, taken, sealed) : {};
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Go on." }, place: { mode: "runner" }, ...(taken ? { filesFromRun: taken } : {}) }), sealed, ...carried });
    const claim = await store.claim(id, "by-hand", { leaseMs: 60_000 });
    const folder = runFolder(one.dir, "agent-1", id);
    await mkdir(folder, { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(folder, path), text);
    await store.runs.update(claim, { state: "ended", census: await runCensus(store, options)(id) });
  };
  const read = async (store, id, path) => {
    const cutValues = (which) => runCutValues({ serverSecrets: () => [], sealKey }, store, which);
    try {
      return Buffer.from(await (await checkedFile(store, id, await serverRunWorkspace(store, id, options), path, { sealKey, cutValues })).read(path)).toString();
    } catch (error) {
      return error.code;
    }
  };
  /** Whether run `id` reads as mounted, its one computer on a provider that can mount. */
  const mounted = (store, id) => runFolderMounted({ settings: store.settings, runs: store.runs, computerIntervals: { forRun: async () => [{ provider: "e2b", gpuType: null, kind: "sandbox" }] } }, id);
  return { a: one.store, b: other.store, clock: one.clock, sealKey, run, read, mounted };
}

test("files checked as read, 44", async (t) => {
  const { a, b, clock, sealKey, run, read, mounted } = await twice(t);
  await run(a, "r1", HELD, { "a.txt": `a ${HELD}` });
  const written = (await a.runs.launchWithCensus("r1")).census;
  assert.ok(written.includes("held"));
  assert.equal((await b.runs.launchWithCensus("r1")).census, written);
  const marks = folderMarks(a.settings, "r1", 1, () => clock.now - AFTER);
  await marks.opened();
  assert.equal(await mounted(b, "r1"), false);
  await marks.computer();
  assert.equal(await mounted(b, "r1"), true);
  await run(b, "r2", LATER, { "a.txt": `a ${HELD}`, "b.txt": `b ${LATER}` }, "r1");
  for (const store of [a, b]) assert.deepEqual([await read(store, "r2", "a.txt"), await read(store, "r2", "b.txt")], ["a [redacted]", "unavailable"]);
  const sum = keySum(sealKey, "r1", sha256Of(HELD));
  await keyEnded(a, "r1", [sum]);
  assert.deepEqual([...await keysEnded(b.settings, "r1")], [sum]);
  for (const store of [a, b]) assert.equal(await read(store, "r2", "b.txt"), "b [redacted]");
});

test("files checked as read, 45", async (t) => {
  const { a, b, clock, sealKey, run, mounted } = await twice(t);
  await run(a, "r1", HELD, {});
  const sums = Array.from({ length: 24 }, (_, n) => keySum(sealKey, "r1", sha256Of(`value ${n}`)));
  const pair = [sums[0], sums[1]];
  const wrote = await Promise.all([...sums.map((sum, n) => endKeys((n % 2 ? a : b).settings, "r1", [sum])), mayCompare(b, "r1", [pair])]);
  assert.ok(wrote.slice(0, -1).every((all) => all === true));
  for (const store of [a, b]) {
    assert.deepEqual([...await keysEnded(store.settings, "r1")].sort(), [...sums].sort());
    assert.deepEqual(await mayCompare(store, "r1", []), { [pair[0]]: [pair[1]] });
  }
  for (let n = 0; n < 8; n++) {
    const id = `m${n}`;
    const [first, second] = [folderMarks(a.settings, id, 1, () => clock.now), folderMarks(b.settings, id, 1, () => clock.now)];
    await Promise.all([first.opened(), second.computer(), first.exec(), second.opened()]);
    assert.equal(await mounted(a, id), true, id);
    assert.equal(await mounted(b, id), true, id);
  }
});

test("files checked as read, 46", async (t) => {
  const { a, b, clock, sealKey, run, read, mounted } = await twice(t);
  await folderMarks(a.settings, "first", 1, () => clock.now - AFTER).opened();
  await run(a, "r1", HELD, { "a.txt": "a" });
  assert.equal(await mounted(b, "r1"), true);
  for (const row of ["computer", 7, [], {}, { by: "nobody" }]) {
    await a.settings.put("run-folder:r1", row);
    assert.equal(await mounted(b, "r1"), true, JSON.stringify(row));
  }
  await run(a, "r2", LATER, { "b.txt": `b ${LATER}` }, "r1");
  assert.equal(await read(b, "r2", "b.txt"), "unavailable");
  const sum = keySum(sealKey, "r1", sha256Of(HELD));
  for (const row of [sum, 7, [], [sum], {}, { sums: sum }, { sums: { 0: sum } }]) {
    await a.settings.put("run-keys-ended:r1", row);
    assert.equal(await read(b, "r2", "b.txt"), "unavailable", JSON.stringify(row));
  }
  await a.settings.put("run-keys-ended:r1", { sums: [sum] });
  assert.equal(await read(b, "r2", "b.txt"), "b [redacted]");
});
