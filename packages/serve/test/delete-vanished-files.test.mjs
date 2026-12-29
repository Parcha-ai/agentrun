// DELETE /runs/{id} removes the run's folders on this machine. A run that has just ended may still clear its own files: one
// that goes away between the server's look at it and its removal is gone, as was asked, so the DELETE goes on (workspace/
// local.ts removeFolderHeld). The file system's calls are wrapped, so that the file goes away exactly then.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { runFolder } from "../dist/workspace/paths.js";
import { agent, follow, serve } from "./support.mjs";

/** `call` of node:fs/promises answered by `answer(real, path)` for each path that ends in `name`, until the test is over or
 *  the function it gives back is called. */
function wrapped(t, call, name, answer) {
  const real = fsp[call];
  const back = () => {
    fsp[call] = real;
    syncBuiltinESMExports();
  };
  fsp[call] = (path, ...rest) => (basename(String(path)) === name ? answer(real, path) : real(path, ...rest));
  syncBuiltinESMExports();
  t.after(back);
  return back;
}

/** A run that ended, with files of its own in its folder: a DELETE of it, and that folder. */
async function ended(t) {
  const { api, data } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("ends"))).status, 201);
  const run = await api("POST", "/agents/ends/runs", { input: { content: "Hi." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  const work = runFolder(data, "ends", run.body.run_id);
  await fsp.mkdir(join(work, "notes"), { recursive: true });
  for (const file of ["going.txt", "notes/a.txt", "z.txt"]) await fsp.writeFile(join(work, file), "text\n");
  return { folder: dirname(work), work, remove: () => api("DELETE", `/runs/${run.body.run_id}`) };
}

for (const [what, call, name, goes] of [
  ["a file of it", "unlink", "going.txt", (_folder, path) => fsp.rm(path)],
  ["its whole folder", "rmdir", "notes", (folder) => fsp.rm(folder, { recursive: true })],
]) test(`a run that has just ended is deleted though ${what} goes away while its folder is removed`, { timeout: 120_000 }, async (t) => {
  const { folder, remove } = await ended(t);
  let gone = 0;
  wrapped(t, call, name, async (real, path) => {
    if (gone++ === 0) await goes(folder, path);
    return real(path);
  });
  const answer = await remove();
  assert.equal(answer.status, 204, JSON.stringify(answer.body));
  assert.ok(gone >= 1, "it went away under the removal");
  assert.equal(existsSync(folder), false);
});

test("a run whose files never stop going away while its folder is removed is kept, 503 after a few starts, and the DELETE sent again deletes it", { timeout: 120_000 }, async (t) => {
  const { folder, remove } = await ended(t);
  let starts = 0;
  const back = wrapped(t, "unlink", "going.txt", (real, path) => (starts++, real(`${path}.not-there`)));
  const answer = await remove();
  assert.deepEqual([answer.status, answer.body?.error?.code, answer.body?.error?.retryable], [503, "unavailable", true], JSON.stringify(answer.body));
  assert.match(answer.body.error.message, /The run is kept: send the DELETE again to finish it\./);
  assert.ok(starts >= 2 && starts <= 5, `${starts} starts`);
  assert.equal(existsSync(folder), true);
  back();
  assert.equal((await remove()).status, 204);
  assert.equal(existsSync(folder), false);
});
