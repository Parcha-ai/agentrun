// The run's grep over its skills (workspace/revision-skills.ts readingSkills) answers from the claim's skill texts, and
// runs the caller's regex where the folder's grep runs it: in grep's worker (local.ts grepTexts), stopped at the
// deadline and at the requested limit. A regex that backtracks without end costs that worker, never the run's thread,
// and the answer is the one the folder's grep gives over the same files.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { localWorkspace } from "../dist/workspace/local.js";
import { readingSkills } from "../dist/workspace/revision-skills.js";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A folder holding `skills` under .agents/skills/ as files, for the folder's own grep, and a read over an empty run
 *  folder answering .agents/skills/ from the same texts. */
function both(skills) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-grep-bounded-"));
  dirs.push(root);
  const folder = join(root, "folder"), run = join(root, "run");
  mkdirSync(run);
  for (const [path, text] of Object.entries(skills)) {
    mkdirSync(dirname(join(folder, ".agents", "skills", path)), { recursive: true });
    writeFileSync(join(folder, ".agents", "skills", path), text);
  }
  return { folder: localWorkspace(folder), reads: readingSkills(localWorkspace(run), skills) };
}

/** When a timer set now for `ms` fires: late by as long as the run's thread was blocked. */
const timerAt = (ms) => new Promise((resolve) => setTimeout(() => resolve(Date.now()), ms));

// 2^28 steps of backtracking for (a+)+$: seconds of a blocked event loop on the thread that runs it.
const LONG = `${"a".repeat(28)}!`;
const DEADLINE_MS = 400;

test("a skill line that makes the regex backtrack: the grep returns by its deadline with the folder grep's timeout answer, and the run's thread keeps running", async () => {
  const { folder, reads } = both({ "slow/SKILL.md": `---\nname: slow\ndescription: A long line.\n---\n${LONG}\n` });
  const options = { path: ".agents/skills", timeMs: DEADLINE_MS };
  const started = Date.now();
  const tick = timerAt(50);
  const answer = await reads.grep("(a+)+$", options);
  const took = Date.now() - started;
  assert.ok(took < DEADLINE_MS + 1500, `returned by the deadline: ${took} ms`);
  const fired = await tick;
  assert.ok(fired - started < 50 + 300, `a timer set before the call fired on time, the event loop not blocked: ${fired - started} ms`);
  assert.deepEqual(answer, { matches: [], truncated: "time" }, "the timeout answer");
  assert.deepEqual(answer, await folder.grep("(a+)+$", options), "the folder grep's own answer over the same file");
});

// Five matches in needles/, then slow/'s backtracking line: a search that stops at the limit never reaches slow/, so it
// answers at once; one that collects every match first runs slow/'s line too.
test("the skills' grep stops at the requested limit: max matches, truncated \"max\", at once, as the folder grep", async () => {
  const needles = Array.from({ length: 5 }, (_, n) => `needle ${n}`).join("\n");
  const { folder, reads } = both({ "needles/SKILL.md": `---\nname: needles\ndescription: Needles.\n---\n${needles}\n`, "slow/SKILL.md": `---\nname: slow\ndescription: A long line.\n---\n${LONG}\n` });
  const options = { path: ".agents/skills", max: 4 };
  const started = Date.now();
  const tick = timerAt(50);
  const answer = await reads.grep("^needle|(a+)+$", options);
  const took = Date.now() - started;
  assert.deepEqual(answer.matches.map((match) => `${match.path}:${match.line}`), [5, 6, 7, 8].map((line) => `.agents/skills/needles/SKILL.md:${line}`), "the limit caps the matches");
  assert.equal(answer.truncated, "max");
  assert.ok(took < 1500, `answered at the limit, slow/'s line never searched: ${took} ms`);
  const fired = await tick;
  assert.ok(fired - started < 50 + 300, `a timer set before the call fired on time, the event loop not blocked: ${fired - started} ms`);
  assert.deepEqual(answer, await folder.grep("^needle|(a+)+$", options), "the folder grep's own answer over the same files");
  const all = await reads.grep("^needle", { path: ".agents/skills" });
  assert.deepEqual({ found: all.matches.length, truncated: all.truncated }, { found: 5, truncated: false }, "without a limit, every match");
});
