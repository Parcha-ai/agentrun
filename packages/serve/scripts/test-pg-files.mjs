// The test files `npm run test:pg` runs (scripts/test-pg.mjs), and their shares when the suite runs in several jobs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HELPERS = /from (["'])\.\/(?:store-helpers|store-support|runner-support|store-target)\.mjs\1/;

/** Every test file under `root`'s test/ that opens the store through the tests' helpers, as `test/<name>`, sorted by name. */
export function pgTestFiles(root) {
  return readdirSync(join(root, "test"))
    .filter((name) => name.endsWith(".test.mjs"))
    .filter((name) => HELPERS.test(readFileSync(join(root, "test", name), "utf8")))
    .sort()
    .map((name) => join("test", name));
}

/** `--shard=<k>/<n>` as `{ k, n }`, the k-th of n shares; throws on any other text. */
export function parseShard(text) {
  const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(text);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`${text} is not --shard=<k>/<n>, the k-th of n shares (1/4 to 4/4, say)`);
  return { k: Number(match[1]), n: Number(match[2]) };
}

/**
 * Multi-process Postgres tests must end in -pg.test.mjs. Assign these heavy files first, then continue round-robin
 * with the rest. Each heavy file gets its own shard while there are enough shards, regardless of where ordinary
 * files sort. The CI plan test checks that the matrix has enough shards.
 */
export function shareOf(files, { k, n }) {
  const heavy = [];
  const ordinary = [];
  for (const file of files) {
    if (file.endsWith("-pg.test.mjs")) heavy.push(file);
    else ordinary.push(file);
  }
  return heavy.concat(ordinary).filter((_, index) => index % n === k - 1);
}
