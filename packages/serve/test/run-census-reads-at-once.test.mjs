// A run's census reads several of its files at once (run-census.ts censusOf, CENSUS_READS_AT_ONCE). On a run's Archil
// disk each read is one HTTP request, so a census that read one file at a time ran out of its end's wait on a few
// hundred files whatever their bytes, and the run's files were withheld. Proven here:
//   - the reads overlap, never more than CENSUS_READS_AT_ONCE at once;
//   - the census, its `partial` and its tally are the ones a read of one file at a time makes, over every file a census
//     leaves out (not text, past the cap, a NUL, not UTF-8, a read that fails), with reads that answer out of order.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as runCensus from "../dist/run-census.js";
import { RUN_FILE_CUT_MAX } from "../dist/run-files.js";
import { localWorkspace } from "../dist/workspace/index.js";

const { censusOf, newTally } = runCensus;
/** The reads at once this build makes; 8 on a build before it, which read one at a time. */
const AT_ONCE = runCensus.CENSUS_READS_AT_ONCE ?? 8;
const KEY = `not-a-secret-${"census-model-key"}-41d0a7`;
const SEAL = Buffer.alloc(32, 9);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A scratch folder with `files` ({path: text | Buffer}), as a run's Workspace whose reads take `delayOf(path)` ms each
 *  and fail for the paths in `broken`; `seen` counts the reads in flight. */
async function slowFolder(t, files, { delayOf = () => 15, broken = new Set() } = {}) {
  const root = await mkdtemp(join(tmpdir(), "census-at-once-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), body);
  }
  const inner = localWorkspace(root);
  const seen = { now: 0, most: 0, reads: 0 };
  const workspace = new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "read") return typeof value === "function" ? value.bind(target) : value;
      return async (path, range) => {
        seen.now += 1;
        seen.reads += 1;
        seen.most = Math.max(seen.most, seen.now);
        try {
          await sleep(delayOf(path));
          if (broken.has(path)) throw Object.assign(new Error("not-a-secret-read-down"), { code: "EIO" });
          return await value.call(target, path, range);
        } finally {
          seen.now -= 1;
        }
      };
    },
  });
  return { workspace, seen };
}

test("a census reads several of the run's files at once, never more than CENSUS_READS_AT_ONCE", async (t) => {
  const files = Object.fromEntries(Array.from({ length: 3 * AT_ONCE }, (_, i) => [`notes/n${String(i).padStart(2, "0")}.md`, `line ${i} ${KEY}\n`]));
  const { workspace, seen } = await slowFolder(t, files);
  const tally = newTally();
  const census = await censusOf(workspace, [KEY], SEAL, tally);
  assert.equal(Object.keys(census.files).length, 3 * AT_ONCE, "every file counted");
  assert.equal(tally.files, 3 * AT_ONCE);
  assert.equal(seen.reads, 3 * AT_ONCE, "each file read once");
  assert.ok(seen.most > 1, `reads overlap: at most ${seen.most} were in flight at once`);
  assert.ok(seen.most <= AT_ONCE, `never more than ${AT_ONCE} at once: ${seen.most}`);
});

test("a census read several files at once is the one a read of one file at a time makes, files left out and a failed read too", async (t) => {
  const files = {
    "a.md": `first ${KEY} last\n`,
    "b/deep/c.txt": `multibyte é ${KEY} ü ${KEY}\n`,
    "b/empty.md": "",
    "image.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
    "big.txt": "x".repeat(RUN_FILE_CUT_MAX + 1),
    "nul.txt": "before\u0000after",
    "latin1.txt": Buffer.from([0x66, 0xe9, 0x0a]),
    "broken.md": `never read ${KEY}`,
    ...Object.fromEntries(Array.from({ length: 2 * AT_ONCE }, (_, i) => [`many/m${String(i).padStart(2, "0")}.md`, i % 3 ? `plain ${i}\n` : `held ${KEY} ${i}\n`])),
  };
  const broken = new Set(["broken.md"]);
  // Later files answer first: the reads finish out of the listing's order.
  const names = Object.keys(files).sort();
  const delayOf = (path) => 2 + (names.length - names.indexOf(path)) * 2;
  const one = await slowFolder(t, files, { delayOf, broken });
  const oneTally = newTally();
  const oneAtATime = await censusOf(one.workspace, [KEY], SEAL, oneTally, { reads: 1 });
  assert.equal(one.seen.most, 1, "reads: 1 reads one file at a time");
  const many = await slowFolder(t, files, { delayOf, broken });
  const manyTally = newTally();
  const atOnce = await censusOf(many.workspace, [KEY], SEAL, manyTally);
  assert.ok(many.seen.most > 1, `the default reads at once: ${many.seen.most}`);
  assert.equal(JSON.stringify(atOnce), JSON.stringify(oneAtATime), "the same census, its entries in the same order");
  assert.equal(atOnce.partial, true, "a read that failed leaves the census partial");
  assert.deepEqual(manyTally, oneTally, "the same tally");
  assert.equal(JSON.stringify(atOnce).includes(KEY), false, "no secret in the census");
});
