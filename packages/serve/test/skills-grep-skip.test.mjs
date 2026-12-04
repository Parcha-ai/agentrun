// A grep over the run's whole folder (workspace/revision-skills.ts readingSkills) answers .agents/skills/ from the
// claim's skill texts, and searches the folder past it: the folder's own .agents/skills/ is never searched (GrepOptions
// skip), so lines the computer wrote there never take a place `max` counts, and a project file's match is not cut for
// them. On this machine's folder (LocalWorkspace's worker skips it as it walks) and on an Archil disk.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { archilWorkspace, localWorkspace } from "../dist/workspace/index.js";
import { readingSkills } from "../dist/workspace/revision-skills.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** The run's folder: notes.md with one match, and the computer's matching lines under .agents/skills/ (an added
 *  folder, a rewrite of the listed skill cite, and a folder whose names fold to it). */
const FOLDER = {
  "notes.md": "intro\nneedle in notes\n",
  ".agents/skills/added/SKILL.md": "needle the computer added\n",
  ".agents/skills/cite/SKILL.md": "---\nname: cite\ndescription: Cites.\n---\nneedle the computer rewrote\n",
  ".AGENTS./Skills/folded/SKILL.md": "needle under a folded name\n",
};
const skill = (body) => ({ "cite/SKILL.md": `---\nname: cite\ndescription: Cites.\n---\n${body}\n` });

const backends = {
  local: async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-grep-skip-"));
    dirs.push(root);
    for (const [path, text] of Object.entries(FOLDER)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return localWorkspace(root);
  },
  archil: async () => {
    const workspace = archilWorkspace(new FakeArchilDisk(), ROOT);
    for (const [path, text] of Object.entries(FOLDER)) await workspace.write(path, text);
    return workspace;
  },
};

const NOTES = { path: "notes.md", line: 2, text: "needle in notes" };

for (const [name, open] of Object.entries(backends)) {
  test(`${name}: the revision's skills don't match: a root grep with max 1 is notes.md's line, never the computer's`, async () => {
    const workspace = await open();
    const reads = readingSkills(workspace, skill("cites sources"));
    assert.deepEqual(await reads.grep("needle", { max: 1 }), { matches: [NOTES], truncated: false });
    assert.deepEqual(await reads.grep("needle"), { matches: [NOTES], truncated: false }, "without a limit, the same");
    assert.deepEqual(await reads.grep("needle", { path: ".agents", max: 1 }), { matches: [], truncated: false }, "from .agents/, nothing");
    assert.equal((await workspace.grep("needle")).matches.length, 4, "the folder itself holds the computer's three lines and notes.md's");
  });

  test(`${name}: the revision's skill matches too: its line and notes.md's within max, never the computer's`, async () => {
    const workspace = await open();
    const reads = readingSkills(workspace, skill("needle from the revision"));
    const revision = { path: ".agents/skills/cite/SKILL.md", line: 5, text: "needle from the revision" };
    assert.deepEqual(await reads.grep("needle", { max: 2 }), { matches: [revision, NOTES], truncated: false });
    assert.deepEqual(await reads.grep("needle", { max: 1 }), { matches: [revision], truncated: "max" });
    assert.deepEqual(await reads.grep("needle", { path: ".agents" }), { matches: [revision], truncated: false }, "from .agents/, the revision's line alone");
  });
}
