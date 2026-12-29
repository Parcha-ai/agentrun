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

const named = (seconds) => Object.fromEntries(Object.entries(seconds).map(([name, s]) => [`test/${name}.test.mjs`, s]));

/** A stopgap: each of these has many stores open at once (most of them over 30 connections, by the line "most connections at once"),
 *  and a share's four files at a time then take the database over its limit of 100. scripts/test-pg.mjs runs them one at a time.
 *  Their seconds on Postgres in the merge queue, which measured two pairs together (180 s for the first two below, 703 s for the
 *  last two): the first pair split evenly, the second as the files' times on SQLite (scripts/ci-timings.json). */
export const ALONE = named({ "answer-at-question": 90, "message-at-stop": 90, "message-at-approval": 192, "question-beside-a-tool": 660, "run-child-pinned-key": 43 });

/** The other slow files. No Postgres time of one file is measured for them: these are their seconds on SQLite in the merge
 *  queue (scripts/ci-timings.json, the files of 100 s and more), which keeps them apart. */
const SLOW = named({
  "model-key-spent": 303, "codex-run-attach": 286, "final-sync-early-answer": 206, "pi-run-attach": 194, "run-wake-tool": 150,
  "run-wake-hosted": 144, "claude-run-attach": 131, "sign-ins": 114, "pi-message-row-late": 110, "host-model-login": 101,
});

/** Every file the seconds are listed for, by `test/<name>`. */
export const TIMED = { ...ALONE, ...SLOW };

/** What a file with no listed time counts as, in seconds. */
const OTHER_SECONDS = 20;

/** The time `file` is expected to add to its share: all of it for a file that runs alone, a fourth for one of the four at a time. */
export const expectedSeconds = (file) => (file in ALONE ? ALONE[file] : (SLOW[file] ?? OTHER_SECONDS) / 4);

/**
 * The files of the k-th of n shares, in the order given. The files are dealt largest expected time first (then by name),
 * each to the share with the least so far (then the first). Multi-process Postgres tests must end in -pg.test.mjs: they are
 * dealt before the others and each gets its own share while there are enough shares. The CI plan test checks that the
 * matrix has enough shares.
 */
export function shareOf(files, { k, n }) {
  const shares = Array.from({ length: n }, () => ({ files: new Set(), heavy: 0, seconds: 0 }));
  const heavy = (file) => Number(file.endsWith("-pg.test.mjs"));
  const order = [...files].sort((a, b) => heavy(b) - heavy(a) || expectedSeconds(b) - expectedSeconds(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of order) {
    const [least] = [...shares].sort((a, b) => (heavy(file) && a.heavy - b.heavy) || a.seconds - b.seconds);
    least.files.add(file);
    least.heavy += heavy(file);
    least.seconds += expectedSeconds(file);
  }
  return files.filter((file) => shares[k - 1].files.has(file));
}
