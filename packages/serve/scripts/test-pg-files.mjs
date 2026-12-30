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
 *  Their seconds on Postgres, each measured by itself in the merge queue. */
export const ALONE = named({ "answer-at-question": 66, "message-at-stop": 110, "message-at-approval": 191, "question-beside-a-tool": 205, "run-child-pinned-key": 8 });

/** The other slow files, those of 60 s and more: the seconds their tests took together on Postgres in the merge queue, four
 *  files at a time (the tests' own times in the job's log, by name). */
const SLOW = named({
  "final-sync-early-answer": 595, "message-at-cancel": 485, "stop-past-message": 464, "own-key-wakes": 416, "codex-run-attach": 407,
  "goes-on-ends": 400, "run-team": 319, "claude-run-attach": 311, "usage-pause-wake": 292, "fal-meter": 265, "model-key-spent": 201,
  "run-end-inflight": 183, "view-build-outside-snapshot": 176, "run-team-who": 169, "run-wake-hosted": 165,
  "workspace-computer-reconnect": 161, "phone-calls-pg": 159, "host-model-login": 150, "pi-run-attach": 146, "runner-hand-back-pg": 144,
  "stopped-answer-told": 135, "stop-ends-while-copying": 129, "run-wake-restart": 121, "sign-ins": 113, "server-postgres": 108,
  "decisions-operator-child": 104, "background-end-tells-agent": 101, "run-goal-ends": 101, "runner-close-releases": 100,
  "taken-over-cli-run": 100, "run-wake-connection-gather": 97, "message-lower-cap": 96, "workflow-cap": 92, "store-postgres": 86,
  "stop-right-after-a-message": 81, "server-shared-pg": 76, "webhooks-outbox": 76, "run-news": 74, "pi-message-row-late": 73,
  "stop-before-recovery": 73, "workflow-read-restart": 67, "runner-ask-browser-wait": 65, "media-chain": 63, "run-stop-wake-store": 63,
  "direct-tools": 62, "runner-computer-note-kept": 62, "chatgpt-plan": 61, "trigger-servers": 61, "harness-recipe-runs": 60,
});

/** Every file the seconds are listed for, by `test/<name>`. */
export const TIMED = { ...ALONE, ...SLOW };

/** What a file with no listed time counts as, in seconds: about the mean of the others in the same run. */
const OTHER_SECONDS = 7;

/** How many seconds of tests a share gets through in one second, its files run four at a time (measured in the merge queue). */
const AT_ONCE = 3.5;

/** The time `file` is expected to add to its share: all of it for a file that runs alone, a part of it for one of the four at a time. */
export const expectedSeconds = (file) => (file in ALONE ? ALONE[file] : (SLOW[file] ?? OTHER_SECONDS) / AT_ONCE);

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
