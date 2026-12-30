// A revision's skills laid in a run's folder through its Workspace at a claim (workspace/revision-skills.ts
// layOwnSkills): .agents/skills/ is made the revision's exactly, every file at its path with its bytes, a file whose
// bytes differ written again, a file or folder the revision lacks removed, a link or a non-file at a revision path
// replaced; a bad path refused before anything is written, and never written through a link.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as workspace from "../dist/workspace/index.js";
import { readingSkills } from "../dist/workspace/revision-skills.js";

const { layOwnSkills, localWorkspace } = workspace;
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-revision-skills-"));
  dirs.push(dir);
  mkdirSync(join(dir, "work"));
  mkdirSync(join(dir, "outside"));
  return { work: join(dir, "work"), outside: join(dir, "outside") };
}

test("a revision's skills are laid under .agents/skills/, each file at its path, what the revision lacks goes, and nothing outside .agents/skills/ is touched", async () => {
  const { work } = scratch();
  mkdirSync(join(work, ".agents", "skills", "old"), { recursive: true });
  writeFileSync(join(work, ".agents", "skills", "old", "SKILL.md"), "an earlier lay");
  writeFileSync(join(work, ".agents", "notes.md"), "beside skills/, in .agents/");
  writeFileSync(join(work, "report.md"), "the run's own");
  await layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n", "cite/reference/sources.md": "Primary first.\n", "team/review/SKILL.md": "# Review\n" });
  assert.deepEqual(readdirSync(join(work, ".agents", "skills")).sort(), ["cite", "team"], "a folder no revision skill names goes");
  assert.equal(readFileSync(join(work, ".agents", "skills", "cite", "reference", "sources.md"), "utf8"), "Primary first.\n");
  assert.equal(readFileSync(join(work, ".agents", "skills", "team", "review", "SKILL.md"), "utf8"), "# Review\n");
  assert.equal(readFileSync(join(work, "report.md"), "utf8"), "the run's own", "nothing outside .agents/skills/ is touched");
  assert.equal(readFileSync(join(work, ".agents", "notes.md"), "utf8"), "beside skills/, in .agents/");
  await layOwnSkills(localWorkspace(work), {});
  assert.deepEqual(readdirSync(join(work, ".agents", "skills")), [], "none given: the folder is emptied");
});

test("the one writer: layRevisionSkills, which removed .agents/skills whole, is gone", () => {
  assert.equal("layRevisionSkills" in workspace, false);
});

test("a skill path that would leave .agents/skills/ is refused before anything is written", async () => {
  const { work } = scratch();
  for (const bad of ["../escape.md", "a/../../x", "/abs/SKILL.md", "a//b", "a\\b", ""]) {
    await assert.rejects(layOwnSkills(localWorkspace(work), { "ok/SKILL.md": "fine", [bad]: "bad" }), (error) => error?.code === "ESCAPE", JSON.stringify(bad));
    assert.deepEqual(readdirSync(work), [], `${JSON.stringify(bad)}: nothing written`);
  }
});

test("a file whose name folds to SKILL.md but is not exactly SKILL.md is never laid, returned or read: on a disk that folds names it would replace the skill's SKILL.md", async () => {
  const { work } = scratch();
  const ws = localWorkspace(work);
  mkdirSync(join(work, ".agents/skills/cite"), { recursive: true });
  writeFileSync(join(work, ".agents/skills/cite/skill.md"), "an earlier lay's variant\n");
  const variants = { "cite/skill.md": "VARIANT lower\n", "cite/Skill.MD": "VARIANT mixed\n", "cite/SKILL.md.": "VARIANT dot\n", "cite/ref/sKiLl.md": "VARIANT nested\n" };
  const texts = await layOwnSkills(ws, { "cite/SKILL.md": "# Cite, exact\n", "cite/ref/notes.md": "Notes.\n", "team/review/SKILL.md": "# Review\n", ...variants });
  assert.deepEqual(Object.keys(texts).sort(), ["cite/SKILL.md", "cite/ref/notes.md", "team/review/SKILL.md"], "no variant in what the run's harness, prompt and read get");
  assert.deepEqual(readdirSync(join(work, ".agents/skills/cite")).sort(), ["SKILL.md", "ref"], "no variant laid, and an earlier one removed");
  assert.deepEqual(readdirSync(join(work, ".agents/skills/cite/ref")), ["notes.md"]);
  assert.equal(readFileSync(join(work, ".agents/skills/cite/SKILL.md"), "utf8"), "# Cite, exact\n");
  const reads = readingSkills(ws, texts);
  assert.equal(Buffer.from(await reads.read(".agents/skills/cite/SKILL.md")).toString(), "# Cite, exact\n", "the listed path serves the exact key");
  for (const path of Object.keys(variants)) await assert.rejects(reads.read(`.agents/skills/${path}`), (error) => error.code === "NOT_FOUND", `${path} is not served`);
});

test("a link at .agents/ is never written through: ESCAPE, and nothing lands where it points", async () => {
  const { work, outside } = scratch();
  symlinkSync(outside, join(work, ".agents"));
  await assert.rejects(layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n" }), (error) => error?.code === "ESCAPE");
  assert.deepEqual(readdirSync(outside), []);
});

test("a link at .agents/skills/, at a skill's folder or at a revision file is replaced, and nothing is written or removed where it points", async () => {
  const { work, outside } = scratch();
  writeFileSync(join(outside, "SKILL.md"), "outside\n");
  mkdirSync(join(work, ".agents"));
  symlinkSync(outside, join(work, ".agents", "skills"));
  await layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n" });
  assert.equal(lstatSync(join(work, ".agents", "skills")).isDirectory(), true);
  assert.equal(readFileSync(join(work, ".agents", "skills", "cite", "SKILL.md"), "utf8"), "# Cite\n");
  symlinkSync(outside, join(work, ".agents", "skills", "team"));
  rmSync(join(work, ".agents", "skills", "cite", "SKILL.md"));
  symlinkSync(join(outside, "SKILL.md"), join(work, ".agents", "skills", "cite", "SKILL.md"));
  await layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n", "team/SKILL.md": "# Team\n" });
  for (const path of ["cite/SKILL.md", "team/SKILL.md"]) assert.equal(lstatSync(join(work, ".agents", "skills", path)).isFile(), true, path);
  assert.equal(lstatSync(join(work, ".agents", "skills", "team")).isDirectory(), true);
  assert.equal(readFileSync(join(work, ".agents", "skills", "team", "SKILL.md"), "utf8"), "# Team\n");
  assert.deepEqual(readdirSync(outside), ["SKILL.md"]);
  assert.equal(readFileSync(join(outside, "SKILL.md"), "utf8"), "outside\n");
});

test("at every claim the folder is made the revision's exactly: a rewrite is written back, an added file and folder go, a folder at a file's path is replaced, and an unchanged file is not written", async () => {
  const { work } = scratch();
  const ws = localWorkspace(work);
  const skills = { "review/SKILL.md": "# Review\n", "review/REVIEW.md": "Rules.\n", "review/assets/input.bin": new Uint8Array([0, 255, 1]) };
  await layOwnSkills(ws, skills);
  assert.equal(readFileSync(join(work, ".agents/skills/review/SKILL.md"), "utf8"), "# Review\n");
  assert.deepEqual([...readFileSync(join(work, ".agents/skills/review/assets/input.bin"))], [0, 255, 1], "bytes laid as they are");
  const unchanged = statSync(join(work, ".agents/skills/review/REVIEW.md")).ino;
  // What a run's computer leaves between claims.
  mkdirSync(join(work, ".agents/skills/learned-one"), { recursive: true });
  writeFileSync(join(work, ".agents/skills/learned-one/SKILL.md"), "# Learned\n");
  writeFileSync(join(work, ".agents/skills/review/SKILL.md"), "# Review, as the run left it\n");
  writeFileSync(join(work, ".agents/skills/review/added.md"), "added\n");
  writeFileSync(join(work, ".agents/skills/review/assets/input.bin"), Buffer.from([0, 255, 2]));
  writeFileSync(join(work, ".agents/skills/stray"), "stray\n");
  await layOwnSkills(ws, { ...skills, "cite/SKILL.md": "# Cite\n" });
  assert.deepEqual(readdirSync(join(work, ".agents/skills")).sort(), ["cite", "review"]);
  assert.deepEqual(readdirSync(join(work, ".agents/skills/review")).sort(), ["REVIEW.md", "SKILL.md", "assets"]);
  assert.equal(readFileSync(join(work, ".agents/skills/review/SKILL.md"), "utf8"), "# Review\n", "the rewrite is written back");
  assert.deepEqual([...readFileSync(join(work, ".agents/skills/review/assets/input.bin"))], [0, 255, 1]);
  assert.equal(readFileSync(join(work, ".agents/skills/cite/SKILL.md"), "utf8"), "# Cite\n", "a missing one is laid");
  assert.equal(statSync(join(work, ".agents/skills/review/REVIEW.md")).ino, unchanged, "an unchanged file is left in place");
  // A folder where the revision has a file, and a file where it has a folder.
  rmSync(join(work, ".agents/skills/review/SKILL.md"));
  mkdirSync(join(work, ".agents/skills/review/SKILL.md/deep"), { recursive: true });
  rmSync(join(work, ".agents/skills/cite"), { recursive: true });
  writeFileSync(join(work, ".agents/skills/cite"), "a file at a folder's path\n");
  await layOwnSkills(ws, { ...skills, "cite/SKILL.md": "# Cite\n" });
  assert.equal(readFileSync(join(work, ".agents/skills/review/SKILL.md"), "utf8"), "# Review\n");
  assert.equal(readFileSync(join(work, ".agents/skills/cite/SKILL.md"), "utf8"), "# Cite\n");
  // A path leaving .agents/skills/ writes nothing.
  await assert.rejects(layOwnSkills(ws, { "../escape/SKILL.md": "x" }), (error) => error.code === "ESCAPE");
});
// Played once more on this commit.
