// A claim's listing of its skills (skill-listing.ts): laid fresh from the claim's texts at every claim, its folders 0500
// and its files 0400, a path that leaves it refused before anything is written, and removed whole with the claim's
// private folder (rmShut, sweepScratch) though it is shut. The run's file tools take a path in it as the same path under
// .agents/skills/ (paths.ts listedPortPath). Fake values only.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { sweepScratch } from "../dist/runner/cli-run-spec.js";
import { listedPortPath } from "../dist/workspace/paths.js";
import { layListedSkills, LISTED_SKILLS, listedSkillsFolder, rmShut } from "../dist/workspace/skill-listing.js";

const mode = (path) => statSync(path).mode & 0o777;

function folder(t) {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skill-listing-")));
  t.after(() => rmShut(root));
  return root;
}

test("the listing holds the claim's texts alone, each file 0400 with its bytes, each folder 0500, and a fresh lay replaces what was there, a planted link with it", async (t) => {
  const listed = join(folder(t), "harness", "3", LISTED_SKILLS);
  await layListedSkills(listed, { "cite/SKILL.md": "CITE-FROM-THE-REVISION\n", "cite/assets/ref.bin": new Uint8Array([0, 255, 128]), "team/review/SKILL.md": "REVIEW\n" });
  assert.deepEqual(readdirSync(listed).sort(), ["cite", "team"]);
  assert.equal(readFileSync(join(listed, "cite", "SKILL.md"), "utf8"), "CITE-FROM-THE-REVISION\n");
  assert.deepEqual(readFileSync(join(listed, "cite", "assets", "ref.bin")), Buffer.from([0, 255, 128]));
  for (const file of ["cite/SKILL.md", "cite/assets/ref.bin", "team/review/SKILL.md"]) assert.equal(mode(join(listed, file)), 0o400, file);
  for (const at of ["", "cite", "cite/assets", "team", "team/review"]) assert.equal(mode(join(listed, at)), 0o500, at || "the listing");
  if (process.getuid?.() !== 0) assert.throws(() => writeFileSync(join(listed, "cite", "added.md"), "x"), { code: "EACCES" }, "its folder is shut to a plain write");

  // What an earlier lay left (team, shut), and a link planted at a path of the next lay's: gone, and nothing written
  // through the link.
  const outside = join(folder(t), "target.md");
  writeFileSync(outside, "OUTSIDE\n");
  chmodSync(join(listed, "cite"), 0o700);
  rmSync(join(listed, "cite", "SKILL.md"));
  symlinkSync(outside, join(listed, "cite", "SKILL.md"));
  await layListedSkills(listed, { "cite/SKILL.md": "CITE-AGAIN\n" });
  assert.deepEqual(readdirSync(listed), ["cite"]);
  assert.deepEqual(readdirSync(join(listed, "cite")), ["SKILL.md"], "the earlier lay's asset is gone");
  assert.equal(lstatSync(join(listed, "cite", "SKILL.md")).isFile(), true, "a file, not the planted link");
  assert.equal(readFileSync(join(listed, "cite", "SKILL.md"), "utf8"), "CITE-AGAIN\n");
  assert.equal(readFileSync(outside, "utf8"), "OUTSIDE\n", "nothing written where the link pointed");
});

test("a skill path that would leave the listing, or names no file, is refused before anything is written", async (t) => {
  const root = folder(t);
  for (const path of ["../escape.md", "/abs/SKILL.md", "cite/../../x.md", "", "cite//SKILL.md"]) {
    const listed = join(root, `listing-${Buffer.from(path).toString("hex")}`);
    await assert.rejects(layListedSkills(listed, { "cite/SKILL.md": "fine\n", [path]: "EVIL\n" }), undefined, JSON.stringify(path));
    assert.equal(existsSync(listed), false, `${JSON.stringify(path)}: nothing laid`);
  }
  assert.deepEqual(readdirSync(root), [], "nothing written outside either");
});

test("rmShut removes a folder holding a shut listing, and a folder that is not there is no failure", async (t) => {
  const root = folder(t);
  const scratch = join(root, "scratch", "agent", "run");
  await layListedSkills(join(scratch, "harness", "1", LISTED_SKILLS), { "cite/SKILL.md": "x\n" });
  writeFileSync(join(scratch, "harness", "1", "session.json"), "{}");
  if (process.getuid?.() !== 0) assert.throws(() => rmSync(scratch, { recursive: true, force: true }), { code: "EACCES" }, "a plain removal cannot take it");
  await rmShut(scratch);
  assert.equal(existsSync(scratch), false);
  await rmShut(scratch);
});

test("a claim's end (sweepScratch) takes its own private folder and every earlier claim's, each with its shut listing", async (t) => {
  const root = folder(t);
  const harnesses = dirname(dirname(listedSkillsFolder(root, "agent-1", "run-1", 2)));
  const scratch = dirname(harnesses);
  assert.ok(scratch.startsWith(`${root}/scratch/`) && basename(harnesses) === "harness", harnesses);
  for (const epoch of [1, 2, 3]) await layListedSkills(listedSkillsFolder(root, "agent-1", "run-1", epoch), { "cite/SKILL.md": `claim ${epoch}\n` });
  await sweepScratch(harnesses, 2, [harnesses, scratch]);
  assert.deepEqual(readdirSync(harnesses), ["3"], "claims 1 and 2 gone; a later claim's stays");
  assert.equal(readFileSync(join(listedSkillsFolder(root, "agent-1", "run-1", 3), "cite", "SKILL.md"), "utf8"), "claim 3\n");
});

test("a path in the listing is the same path under .agents/skills/ for the run's file tools; any other path is portPath's", () => {
  const listed = "/data/scratch/agent/run/harness/2/listed-skills";
  const names = ["/data/disk/agents/agent/run/work", "/data/scratch/agent/run"];
  assert.equal(listedPortPath(`${listed}/cite/SKILL.md`, names, listed), ".agents/skills/cite/SKILL.md");
  assert.equal(listedPortPath(listed, names, listed), ".agents/skills");
  assert.equal(listedPortPath(`${listed}/../listed-skills/cite/ref.md`, names, listed), ".agents/skills/cite/ref.md");
  // Through the scratch's name, the listing's folder is never a file the run wrote at harness/2/listed-skills.
  assert.equal(listedPortPath("/data/scratch/agent/run/harness/2/other.md", names, listed), "harness/2/other.md");
  assert.equal(listedPortPath(`${listed}-x/cite/SKILL.md`, names, listed), "harness/2/listed-skills-x/cite/SKILL.md", "a sibling's name is not the listing's");
  assert.equal(listedPortPath("notes.md", names, listed), "notes.md");
  assert.equal(listedPortPath("/etc/passwd", names, listed), undefined);
  assert.equal(listedPortPath(`${listed}/cite/SKILL.md`, names, undefined), "harness/2/listed-skills/cite/SKILL.md", "no listing: portPath's");
});
