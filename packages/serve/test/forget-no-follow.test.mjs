// A run's DELETE and its agent's (server.ts forgetRun, forgetAgent) remove the run's folders on this machine while a
// computer kept for the run may still share work/: a box there that watches a folder of work/ and swaps it for a link to
// a folder outside it the moment the removal begins emptying it. The removal goes through a held folder
// (workspace/local.ts removeFolderHeld), which follows no link: the folder the link names keeps every file, and a
// DELETE the swap cut short is 503, finished by the next.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { agentFolder, runFolder } from "../dist/workspace/paths.js";
import { agent, follow, serve } from "./support.mjs";

const CANARIES = 20;
const BOXES = 2;
const FILES = 1000;

/** A box in `work` that fills a folder `name` with FILES files, the canary's names among them, and watches it: the moment
 *  a removal has begun emptying it, it moves the folder aside and puts a link to `target` in its place, so a removal
 *  that listed the folder and removes each name by its path then removes the canary's. It marks `<name>.ready` once it
 *  watches. Stopped by its process group, which only this test started. */
const SWAP = `
const fs = require("node:fs");
const [work, name, target, count] = process.argv.slice(1);
process.chdir(work);
fs.mkdirSync(name);
for (let i = 0; i < Number(count); i++) fs.writeFileSync(name + "/keep-" + i, "");
fs.writeFileSync(name + ".ready", "");
for (;;) {
  try {
    if (fs.readdirSync(name).length < Number(count)) { fs.renameSync(name, name + ".d"); fs.symlinkSync(target, name); break; }
  } catch { break; }
}
setInterval(() => {}, 1000);`;
function swapping(work, name, target) {
  return spawn(process.execPath, ["-e", SWAP, work, name, target, String(FILES)], { stdio: "ignore", detached: true });
}
const stop = (box) => {
  try {
    process.kill(-box.pid, "SIGKILL");
  } catch {}
};

/** The canary folder in the server's data folder, its files all there again; how many were missing. */
async function canaryCheck(canary) {
  const there = new Set(await readdir(canary));
  let missing = 0;
  for (let i = 0; i < CANARIES; i++) {
    if (there.has(`keep-${i}`)) continue;
    missing++;
    await writeFile(join(canary, `keep-${i}`), "kept\n");
  }
  return missing;
}

/** A run of `agentId` that ended, and its work/ folder. */
async function endedRun(api, data, agentId) {
  const run = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  const work = runFolder(data, agentId, run.body.run_id);
  await mkdir(work, { recursive: true });
  return { id: run.body.run_id, work };
}

/** `remove` run while BOXES boxes swap folders of `work` for links to `canary`; once they stop, the DELETE sent again
 *  if the first did not finish. The statuses. */
async function underSwaps(work, canary, remove) {
  const boxes = Array.from({ length: BOXES }, (_, k) => swapping(work, `sub${k}`, relative(work, canary)));
  // Each box watches its folder before the DELETE.
  for (let k = 0; k < BOXES; k++) {
    while (!(await readdir(work)).includes(`sub${k}.ready`)) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  let first;
  try {
    first = await remove();
  } finally {
    for (const box of boxes) stop(box);
  }
  const said = (answer) => (answer.status === 204 ? "204" : `${answer.status} ${answer.body?.error?.code ?? answer.body?.code ?? ""}`.trim());
  return first.status === 204 ? [said(first)] : [said(first), said(await remove())];
}

test("DELETE /runs/{id} and DELETE /agents/{id}, with a kept box swapping folders of the run's work/ for links to a folder outside it during the removal: that folder keeps every file, and a DELETE cut short is finished by the next", { timeout: 900_000 }, async (t) => {
  const { api, data } = await serve(t);
  const canary = join(data, "canary");
  await mkdir(canary);
  await canaryCheck(canary);
  let lost = 0;
  let left = 0;
  const statuses = [];
  assert.equal((await api("POST", "/agents", agent("forget-runs"))).status, 201);
  for (let i = 0; i < 40; i++) {
    const run = await endedRun(api, data, "forget-runs");
    statuses.push(...(await underSwaps(run.work, canary, () => api("DELETE", `/runs/${run.id}`))));
    lost += await canaryCheck(canary);
    left += existsSync(dirname(run.work)) ? 1 : 0;
  }
  for (let i = 0; i < 20; i++) {
    const id = `forget-agent-${i}`;
    assert.equal((await api("POST", "/agents", agent(id))).status, 201);
    const run = await endedRun(api, data, id);
    assert.equal((await api("POST", `/agents/${id}/archive`)).status, 200);
    statuses.push(...(await underSwaps(run.work, canary, () => api("DELETE", `/agents/${id}`))));
    lost += await canaryCheck(canary);
    left += existsSync(agentFolder(data, id)) ? 1 : 0;
  }
  t.diagnostic(`canary files lost: ${lost}; folders left: ${left}; DELETE statuses: ${[...new Set(statuses)].map((status) => `${status} x${statuses.filter((one) => one === status).length}`).join(", ")}`);
  assert.equal(lost, 0, "no file of the canary folder was removed through a link");
  assert.deepEqual(statuses.filter((status) => status !== "204" && status !== "503 unavailable"), [], "a DELETE the swap cut short is 503, to send again");
  assert.equal(left, 0, "the DELETE sent again removed every folder");
});
