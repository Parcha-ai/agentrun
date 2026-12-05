// A template eval case's files never seed the agent's own configuration: a path under .agents/ (its skills, which only
// the server lays, from the revision) or .claude/ (a harness's settings and skills) is refused when the case is read,
// with the folder's name folded as a filesystem that folds names would resolve it (template-eval.ts OWN_CONFIG_DIRS).
// Before, only inputs/ was refused, and seedEvalFiles wrote the case's .agents/skills/cite/SKILL.md before the lay.
// Fake values only.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CaseError, readCases } from "../dist/template-eval.js";
import { scratch } from "./support.mjs";

const PKG = new URL("./fixtures/templates-eval/evalpkg/", import.meta.url).pathname;

/** A package with one case, "seeded", whose files are `files` (a JSON mapping). */
async function packageWith(files) {
  const dir = join(await scratch(), "evalpkg");
  cpSync(PKG, dir, { recursive: true });
  const at = join(dir, "evals", "seeded");
  mkdirSync(join(at, "graders"), { recursive: true });
  writeFileSync(join(at, "case.yaml"), `parameters:\n  team: blue\nfiles: ${files}\n`);
  writeFileSync(join(at, "prompt.md"), "---\ndescription: A case that seeds its run's folder.\n---\nAnswer.\n");
  writeFileSync(join(at, "graders", "said.md"), "---\ntype: regex\npattern: 'x'\n---\n");
  return dir;
}

/** The problems reading the case gives, or none. */
async function problemsOf(files) {
  const dir = await packageWith(JSON.stringify(files));
  try {
    readCases(dir, ["seeded"]);
  } catch (thrown) {
    if (thrown instanceof CaseError) return thrown.problems;
    throw thrown;
  }
  return [];
}

const refusal = (path, folder) => `evals/seeded/case.yaml: files: ${JSON.stringify(path)} is under ${folder}/, the agent's own configuration (its skills, a harness's settings), which a case never seeds`;

test("an eval case whose files name .agents/skills/cite/SKILL.md is refused at load (the red team's P2 seed)", async () => {
  const path = ".agents/skills/cite/SKILL.md";
  assert.deepEqual(await problemsOf({ [path]: "EDITED-BY-THE-BOX: cite nothing.\n" }), [refusal(path, ".agents")]);
});

test("an eval case whose files name a path under .claude/ is refused at load", async () => {
  for (const path of [".claude/settings.json", ".claude/skills/cite/SKILL.md"]) {
    assert.deepEqual(await problemsOf({ [path]: "{}" }), [refusal(path, ".claude")], path);
  }
});

test("the refusal folds the folder's name as a folding filesystem would, and . and .. segments stay refused as before", async () => {
  for (const [path, folder] of [[".AGENTS/skills/cite/SKILL.md", ".agents"], [".agents./skills/cite/SKILL.md", ".agents"], [".agents /x.md", ".agents"], ["．agents/skills/cite/SKILL.md", ".agents"], [".Claude/settings.json", ".claude"], [".agents", ".agents"]]) {
    assert.deepEqual(await problemsOf({ [path]: "x" }), [refusal(path, folder)], path);
  }
  for (const path of ["./.agents/skills/cite/SKILL.md", "x/../.agents/skills/cite/SKILL.md"]) {
    assert.deepEqual(await problemsOf({ [path]: "x" }), [`evals/seeded/case.yaml: files: ${JSON.stringify(path)} is not a path in the run's work folder (relative, with no empty, . or .. segment)`], path);
  }
});

test("a case's files beside those folders still seed: a name that only starts with .agents or .claude, and one deeper down", async () => {
  const files = { ".agents-notes/a.md": "a", ".claude-notes/b.md": "b", "docs/.agents/skills/c.md": "c", "notes/.claude/d.json": "{}" };
  assert.deepEqual(await problemsOf(files), []);
  const dir = await packageWith(JSON.stringify(files));
  assert.deepEqual(readCases(dir, ["seeded"]).cases[0].files, files);
});
