// A grep through the claim's skills (workspace/revision-skills.ts readingSkills) and the agent's grep tool
// (workspace/hands.ts) as the run sees them: a caller's `skip` never reaches past readingSkills, on any path; a skip
// that names the root ("" or ".") is refused in words wherever a Workspace takes one, never read as "skip everything";
// the folder's own .agents/skills/ is never shown, even through a Workspace that forgot to forward `skip`; the source
// placement's folder skips the run's .agents/skills/ under its own prefix; a grep that throws leaves no worker
// running; and the tool's text says when an answer was cut, and why.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { openRunPlacement } from "../dist/source-sync/workspace.js";
import { archilWorkspace, handsOf, localWorkspace } from "../dist/workspace/index.js";
import { readingSkills } from "../dist/workspace/revision-skills.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const skill = (body) => ({ "cite/SKILL.md": `---\nname: cite\ndescription: Cites.\n---\n${body}\n` });
const REVISION = ".agents/skills/cite/SKILL.md";
/** The run's folder: a project file at the root and one in sub/, the computer's lines under .agents/skills/ (and under
 *  a name that folds to it), and a project's own nested .agents/skills/. */
const FOLDER = {
  "notes.md": "intro\nneedle in notes\n",
  "sub/x.md": "needle in sub\n",
  "sub/.agents/skills/n/SKILL.md": "needle nested in the project\n",
  ".agents/skills/added/SKILL.md": "needle the computer added\n",
  ".AGENTS./Skills/folded/SKILL.md": "needle under a folded name\n",
};

function folder(files = FOLDER) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-grep-harden-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const paths = (found) => found.matches.map((match) => match.path);
const refusal = (promise) => promise.then(() => undefined, (error) => `${error?.code} ${error?.message}`);

test("a caller's skip never reaches past readingSkills: not from a folder below the root, not over the skills' texts", async () => {
  const reads = readingSkills(localWorkspace(folder()), skill("needle from the revision"));
  assert.deepEqual(paths(await reads.grep("needle", { path: "sub", skip: "sub" })), ["sub/.agents/skills/n/SKILL.md", "sub/x.md"], "from sub/, skip sub");
  assert.deepEqual(paths(await reads.grep("needle", { path: "sub", skip: "sub/x.md" })), ["sub/.agents/skills/n/SKILL.md", "sub/x.md"], "from sub/, skip a file");
  assert.deepEqual(paths(await reads.grep("needle", { path: "sub", skip: "" })), ["sub/.agents/skills/n/SKILL.md", "sub/x.md"], "from sub/, skip the root");
  assert.deepEqual(paths(await reads.grep("needle", { path: ".agents/skills", skip: ".agents/skills" })), [REVISION], "the revision's line, whatever skip says");
  assert.deepEqual(paths(await reads.grep("needle", { path: ".agents", skip: ".agents/skills/cite" })), [REVISION]);
  assert.deepEqual(paths(await reads.grep("needle", { skip: "notes.md" })), [REVISION, "notes.md", "sub/.agents/skills/n/SKILL.md", "sub/x.md"], "from the root");
});

test("a grep's skip names a folder below the root: \"\" and \".\" are refused in words, never read as skip-everything", async (t) => {
  const local = localWorkspace(folder());
  const archil = archilWorkspace(new FakeArchilDisk(), ROOT);
  for (const [path, text] of Object.entries(FOLDER)) await archil.write(path, text);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-grep-harden-p-"));
  dirs.push(data);
  const placed = await openRunPlacement(PLACEMENT_STORE, { agentId: "agent-1", runId: "run-1", launch: {} }, { data, sealKey: undefined, env: {} });
  await placed.workspace.write("notes.md", "needle in notes\n");
  for (const [name, work] of [["local", local], ["archil", archil], ["the source placement's folder", placed.workspace]]) {
    for (const skip of ["", "."]) {
      const refused = await refusal(work.grep("needle", { skip }));
      assert.match(refused ?? "answered", /^REFUSED .*skip/, `${name}, skip ${JSON.stringify(skip)}`);
    }
    assert.ok(paths(await work.grep("needle", { skip: ".agents/skills" })).includes("notes.md"), `${name}: a folder's skip still answers`);
  }
});

test("the folder's own .agents/skills/ is never shown by a root grep, even through a Workspace that drops skip", async () => {
  const work = localWorkspace(folder());
  // A wrapper that forgot to forward `skip`: its grep searches the computer's copy too.
  const dropping = {
    read: (path, range) => work.read(path, range), stat: (path) => work.stat(path), list: (path) => work.list(path),
    grep: (pattern, { skip, ...options } = {}) => work.grep(pattern, options),
  };
  const reads = readingSkills(dropping, skill("needle from the revision"));
  assert.deepEqual(paths(await reads.grep("needle")), [REVISION, "notes.md", "sub/.agents/skills/n/SKILL.md", "sub/x.md"]);
  assert.deepEqual(paths(await reads.grep("needle", { path: ".agents" })), [REVISION], "from .agents/, the revision's line alone");
});

/** The source placement's store: no settings (this machine), no run yet. */
const PLACEMENT_STORE = { settings: { get: async () => undefined }, sealedKeys: { get: async () => undefined }, runs: { get: async () => undefined } };

test("the source placement's folder skips the run's .agents/skills/ under its own prefix: never opened, never counted", async () => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-grep-harden-p-"));
  dirs.push(data);
  const placed = await openRunPlacement(PLACEMENT_STORE, { agentId: "agent-1", runId: "run-1", launch: {} }, { data, sealKey: undefined, env: {} });
  const computer = Array.from({ length: 5 }, (_, n) => `needle ${n} the computer added`).join("\n");
  for (const [path, text] of Object.entries({ "notes.md": "needle in notes\n", ".agents/skills/added/SKILL.md": `${computer}\n`, "sub/.agents/skills/n/SKILL.md": "needle nested\n" })) {
    await placed.workspace.write(path, text);
  }
  const direct = await placed.workspace.grep("needle", { skip: ".agents/skills", max: 2 });
  assert.deepEqual(direct, { matches: [{ path: "notes.md", line: 1, text: "needle in notes" }, { path: "sub/.agents/skills/n/SKILL.md", line: 1, text: "needle nested" }], truncated: false },
    "the skipped folder's five lines take none of max's two places");
  const reads = readingSkills(placed.workspace, skill("cites sources"));
  assert.deepEqual(await reads.grep("needle", { max: 2 }), direct, "through the claim's skills, the same");
});

/** The worker threads this process runs now. */
const workers = () => readdirSync("/proc/self/task").filter((task) => {
  try {
    return readFileSync(`/proc/self/task/${task}/comm`, "utf8").trim() === "WorkerThread";
  } catch {
    return false;
  }
}).length;

test("a root grep whose folder side fails leaves no skill-grep worker running when it throws", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const work = localWorkspace(folder());
  const failing = {
    read: (path, range) => work.read(path, range), stat: (path) => work.stat(path), list: (path) => work.list(path),
    grep: () => Promise.reject(new Error("the disk's grep failed")),
  };
  // A line the regex backtracks on until grep's deadline, in the skills' texts: their grep's worker runs that long.
  const reads = readingSkills(failing, skill(`${"a".repeat(40)}!`));
  const before = workers();
  const refused = await refusal(reads.grep("(a+)+$", { timeMs: 1500 }));
  // A worker's thread outlives its "exit" event by a few ms (up to 6.5 ms measured on Node 24 under load; a third of the
  // time it is still listed at the event). A worker left running would run on to grep's 1.5 s deadline, so 500 ms tells
  // the two apart.
  const settled = Date.now() + 500;
  while (workers() > before && Date.now() < settled) await new Promise((resolve) => setTimeout(resolve, 10));
  const left = workers();
  assert.match(refused ?? "answered", /the disk's grep failed/);
  assert.equal(left, before, "the skills' grep worker ended before the grep threw");
});

/** Hands over a Workspace whose grep answers `found`. */
const handsAnswering = (found) => handsOf({ grep: async () => found }, { maxExecS: 1, env: {} });
const MATCH = (n) => ({ path: `f${n}.md`, line: n, text: `needle ${n}` });

test("the agent's grep tool says when an answer was cut, and why, in one line after the matches", async () => {
  assert.equal(await handsAnswering({ matches: [MATCH(1)], truncated: false }).grep("needle", ""), "f1.md:1:needle 1", "not cut: the lines alone");
  assert.equal(await handsAnswering({ matches: [], truncated: false }).grep("needle", ""), "");
  assert.equal(await handsAnswering({ matches: [MATCH(1), MATCH(2)], truncated: "max" }).grep("needle", ""),
    "f1.md:1:needle 1\nf2.md:2:needle 2\n(cut: more lines match than the 2 shown)");
  assert.equal(await handsAnswering({ matches: [MATCH(1)], truncated: "time" }).grep("needle", ""),
    "f1.md:1:needle 1\n(cut: the search hit its deadline; files it had not reached are not shown)");
  assert.equal(await handsAnswering({ matches: [], truncated: "time" }).grep("needle", ""),
    "(cut: the search hit its deadline; files it had not reached are not shown)");
  // On this machine's folder, with maxMatches under the matches there.
  const hands = handsOf(localWorkspace(folder({ "a.md": "needle 1\nneedle 2\nneedle 3\n" })), { maxExecS: 1, env: {} });
  assert.equal(await hands.grep("needle", "", { maxMatches: 2 }), "a.md:1:needle 1\na.md:2:needle 2\n(cut: more lines match than the 2 shown)");
  assert.equal(await hands.grep("needle", "", { maxMatches: 3 }), "a.md:1:needle 1\na.md:2:needle 2\na.md:3:needle 3");
});
