// The files of a run that goes on where what its earlier turns were handed isn't known (folder-mounted.ts "continued").
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { checkedFile, EARLIER_TURNS_HEADER } from "../dist/run-file-checked.js";
import { RUN_FILE_CUT_MAX } from "../dist/run-files.js";
import { launchBody } from "../dist/run-launch.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { runFolder } from "../dist/workspace/paths.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const NOW = "not-a-secret-of-this-turn-0123456789";
const THEN = "not-a-secret-of-an-old-turn-0123456789";
const BIG = "x".repeat(RUN_FILE_CUT_MAX + 1);
const handed = (key) => ({ model: { key, origin: "https://mcp.example.test" } });

/** A run whose first turn was counted by an earlier version (its census says nothing of what the turn was handed). */
async function world(t) {
  const { store, dir, file } = await storeOn(t);
  await agentWithRevision(store);
  const sealKey = randomBytes(32);
  const options = { data: dir, sealKey, env: {}, log: () => {} };
  const census = runCensus(store, options);
  const write = async (files) => {
    await mkdir(runFolder(dir, "agent-1", "r"), { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(runFolder(dir, "agent-1", "r"), path), text);
  };
  const turn = async (files, { counted = true } = {}) => {
    const claim = await store.claim("r", "by-hand", { leaseMs: 60_000 });
    for (const command of await store.commands("r", 0)) await store.take(claim, command.id);
    await write(files);
    return async () => {
      const watch = { files: 0, bytes: 0, capped: false };
      const made = counted ? await census("r", watch) : undefined;
      await store.runs.update(claim, { state: "ended", ...(made ? { census: made } : {}) });
      // The files its end doesn't wait for are counted after it, as the runner does.
      for (let over = made, more = watch.more; more; ) {
        const next = await more(watch, 10_000);
        assert.equal(await store.runs.recensus("r", next.made.json, { ...over, follows: true }), "written");
        [over, more] = [next.made, next.more];
      }
    };
  };
  // The folder was mounted, so every file is counted, whatever its size.
  await store.settings.put("run-folder:r", { by: "computer", before: true });
  await store.runs.create({ id: "r", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Go." }, place: { mode: "runner" } }), sealed: sealRunLaunch(sealKey, "r", handed(THEN)) });
  await (await turn({ "old.txt": "old", "changed.txt": "first" }))();
  const db = await raw(file);
  t.after(() => db.close());
  const { census: made } = await store.runs.launchWithCensus("r");
  const { held: _held, waits: _waits, soon: _soon, ...without } = JSON.parse(made);
  await db.run("UPDATE run_launch SET census = ? WHERE run_id = ?", JSON.stringify(without), "r");
  const again = async (files, more) => {
    await store.runs.reopen("r", { kind: "steer", body: { text: "Go on." } }, { launchSealed: sealRunLaunch(sealKey, "r", handed(NOW)) });
    return turn(files, more);
  };
  const cutValues = (id) => runCutValues({ serverSecrets: () => [], sealKey }, store, id);
  /** What a read of `path` answers: its text's start and whether it says "not-said", or why it is refused. */
  const read = async (path, mounted) => {
    try {
      const from = await checkedFile(store, "r", await serverRunWorkspace(store, "r", options), path, { sealKey, cutValues, ...mounted });
      return [Buffer.from(await from.read(path)).toString().slice(0, 12), from.headers?.[EARLIER_TURNS_HEADER]];
    } catch (error) {
      return error.code;
    }
  };
  return { again, read, person: (path) => read(path, { uncounted: true, continued: { reads: true } }), other: (path) => read(path, { uncounted: true, continued: { reads: false } }), strict: (path) => read(path, {}), resting: (path) => read(path, { uncounted: true }), store };
}

test("a file such a conversation changed goes to its own person, named, and to nobody else; one still as counted goes as before", async (t) => {
  const { again, person, other, strict } = await world(t);
  await (await again({ "changed.txt": "second", "new.txt": "new", "big.txt": BIG }))();
  for (const [path, text] of [["changed.txt", "second"], ["new.txt", "new"], ["big.txt", BIG.slice(0, 12)]]) {
    assert.deepEqual(await person(path), [text, "not-said"], path);
    assert.equal(await other(path), "forbidden", path);
    assert.equal(await strict(path), "forbidden", path);
  }
  for (const as of [person, other]) assert.deepEqual(await as("old.txt"), ["old", undefined]);
});

test("a file that holds what the later turn was handed goes to nobody, whatever its size", async (t) => {
  const { again, person, other } = await world(t);
  await (await again({ "small.txt": `key ${NOW}`, "big.txt": `${BIG}${NOW}`, "clean.txt": "clean" }))();
  for (const as of [person, other]) for (const path of ["small.txt", "big.txt"]) assert.equal(await as(path), "forbidden", path);
  assert.deepEqual(await person("clean.txt"), ["clean", "not-said"]);
});

test("while the later turn works, and after one that ended with no count, its person reads on", async (t) => {
  const { again, person } = await world(t);
  const end = await again({ "changed.txt": "second", "holds.txt": `key ${NOW}` }, { counted: false });
  assert.equal((await person("changed.txt"))[0], "second");
  assert.equal((await person("old.txt"))[0], "old");
  assert.equal((await person("holds.txt"))[0], "key [redacte");
  await end();
  assert.equal((await person("changed.txt"))[0], "second");
  await (await again({ "third.txt": "third" }))();
  for (const path of ["old.txt", "changed.txt", "third.txt"]) assert.equal(typeof (await person(path))[0], "string", path);
});

test("one nobody went on with is sent as before, with no such header", async (t) => {
  const { resting } = await world(t);
  for (const [path, text] of [["old.txt", "old"], ["changed.txt", "first"]]) assert.deepEqual(await resting(path), [text, undefined]);
});
