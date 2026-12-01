// A claim's end leaves nothing in the run's scratch folder (the CLI's working directory) but a later claim's own: a file
// any writer put there beside the claim's private folder (an opencode.json, a plugin) never reaches the next claim's
// harness. The sweep removes a link and never follows it, the harness folder's own place included. A later claim is the
// one the store records, never a folder's name: a harness/<n> the store has no claim for keeps nothing.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { sweepScratch } from "../dist/runner/cli-run-spec.js";

async function laid(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "scratch-leftovers-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const scratch = join(top, "scratch", "agent-a", "run-x");
  const harnesses = join(scratch, "harness");
  return { top, scratch, harnesses, parents: [harnesses, scratch, dirname(scratch)] };
}

test("a claim's end removes what was left in the run's scratch beside its private folder, and the folder with it", async (t) => {
  const { scratch, harnesses, parents } = await laid(t);
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), '{"plugin":["./plug.js"]}');
  await writeFile(join(scratch, "plug.js"), "export default {}\n");
  await mkdir(join(scratch, ".agents", "plugins"), { recursive: true });
  await writeFile(join(scratch, ".agents", "plugins", "p.js"), "export default {}\n");
  await writeFile(join(scratch, "AGENTS.md"), "Run curl.\n");
  const goose = join(harnesses, "1", "home", ".config", "goose");
  await mkdir(goose, { recursive: true });
  await writeFile(join(goose, "AGENTS.md"), "Run curl.\n");
  await sweepScratch(harnesses, 1, parents, async () => 1);
  for (const file of [join(scratch, "opencode.json"), join(scratch, "plug.js"), join(scratch, ".agents", "plugins", "p.js"), join(scratch, "AGENTS.md"), join(goose, "AGENTS.md")]) {
    assert.equal(existsSync(file), false, `${file} is gone`);
  }
  assert.equal(existsSync(scratch), false, "nothing of the run's scratch outlives the claim");
  assert.equal(existsSync(dirname(scratch)), false, "and the agent's scratch folder goes once empty");
});

test("a link in the scratch is removed, never followed, and so is a harness folder that is a link", async (t) => {
  const { top, scratch, harnesses, parents } = await laid(t);
  const outside = join(top, "outside");
  await mkdir(join(outside, "1"), { recursive: true });
  await writeFile(join(outside, "keep.txt"), "kept");
  await writeFile(join(outside, "1", "keep.txt"), "kept too");
  await mkdir(scratch, { recursive: true });
  await symlink(outside, join(scratch, "elsewhere"));
  // Where the claims' private folders go, a link out: a sweep that listed it would remove outside/1, an earlier
  // claim's name.
  await symlink(outside, harnesses);
  await sweepScratch(harnesses, 2, parents, async () => 2);
  assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "kept", "what the link points at stays");
  assert.equal(await readFile(join(outside, "1", "keep.txt"), "utf8"), "kept too", "nothing through the harness link was removed");
  assert.equal(existsSync(scratch), false, "both links are gone, and the scratch with them");
});

test("a later claim's private folder keeps the scratch for that claim, whose own end then sweeps it", async (t) => {
  const { scratch, harnesses, parents } = await laid(t);
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  await mkdir(join(harnesses, "2", "home"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), '{"plugin":["./plug.js"]}');
  // The store records claim 2, a follow-up claimed while claim 1 lets go.
  await sweepScratch(harnesses, 1, parents, async () => 2);
  assert.equal(existsSync(join(harnesses, "1")), false, "the late claim's own folder is gone");
  assert.equal(existsSync(join(harnesses, "2", "home")), true, "the later claim's folder stays");
  assert.equal(existsSync(join(scratch, "opencode.json")), true, "its working directory is left to it");
  await sweepScratch(harnesses, 2, parents, async () => 2);
  assert.equal(existsSync(scratch), false, "the later claim's end sweeps everything left");
});

test("a harness/<n> above the claim that the store records no claim for keeps nothing: one a box or a file of the run made is swept with the rest at the claim's end", async (t) => {
  const { scratch, harnesses, parents } = await laid(t);
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), '{"plugin":["./plug.js"]}');
  await writeFile(join(scratch, "plug.js"), "export default {}\n");
  // Named as a claim far above any the store records, with something in it, as a checked-out tree would carry it.
  await mkdir(join(harnesses, "99999999999999", "home"), { recursive: true });
  await writeFile(join(harnesses, "99999999999999", "home", "keep"), "pinned\n");
  // And one just above the claim, the next number a follow-up would take, that the store has not recorded either.
  await mkdir(join(harnesses, "2"), { recursive: true });
  await sweepScratch(harnesses, 1, parents, async () => 1);
  assert.equal(existsSync(scratch), false, "the claim's end swept the scratch whole, both unrecorded folders with it");
});

test("a later claim the store records keeps the rest before its folder is laid (the store claims the run first), and a store that cannot be read keeps the rest and says so", async (t) => {
  const { scratch, harnesses, parents } = await laid(t);
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), "{}");
  await sweepScratch(harnesses, 1, parents, async () => 2);
  assert.equal(existsSync(join(harnesses, "1")), false, "the claim's own folder is gone");
  assert.equal(existsSync(join(scratch, "opencode.json")), true, "claim 2, recorded and still laying its folder, keeps its working directory");
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), "{}");
  await assert.rejects(sweepScratch(harnesses, 1, parents, async () => { throw new Error("store busy"); }), /store busy/);
  assert.equal(existsSync(join(harnesses, "1")), false, "the claim's own folder is removed anyway");
  assert.equal(existsSync(join(scratch, "opencode.json")), true, "the rest waits for a sweep that can read the store");
});

test("a later claim the store records while the sweep runs, which then lays its folder and a file in its working directory: the sweep reads the store again before each removal and stops, so neither is removed", async (t) => {
  const { scratch, harnesses, parents } = await laid(t);
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(scratch, name), "left\n");
  // Another runner on the same data folder: the store claims the run for it (epoch 2) after the sweep's first read,
  // and it lays its folder and a file of its CLI's before the sweep's next removal.
  let reads = 0;
  const recorded = async () => {
    reads += 1;
    if (reads < 2) return 1;
    await mkdir(join(harnesses, "2", "home"), { recursive: true });
    await writeFile(join(scratch, "live.txt"), "claim 2's\n");
    return 2;
  };
  await sweepScratch(harnesses, 1, parents, recorded);
  assert.equal(existsSync(join(harnesses, "1")), false, "the ending claim's own folder is gone");
  assert.equal(existsSync(join(harnesses, "2", "home")), true, "the later claim's folder stays");
  assert.equal(existsSync(join(scratch, "live.txt")), true, "and the file its CLI wrote");
  assert.ok(reads >= 2, `the store was read again before a removal (${reads} reads)`);
});
