// A moved project's skill folders at a claim (source-sync/claim.ts movedSkills): each folder its pinned snapshot holds
// under .agents/skills/ is laid with the snapshot's mode, an empty one (a skill's output/) included, and the run's read
// lists it from the claim's skills. A computer that removes one between claims gets it back at the next claim.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { movedSkills } from "../dist/source-sync/claim.js";
import { commitSourceSnapshot } from "../dist/source-sync/snapshots.js";
import { sourceWorkspace } from "../dist/source-sync/workspace.js";
import { localWorkspace } from "../dist/workspace/local.js";
import { runFolder } from "../dist/workspace/paths.js";
import { readingSkills } from "../dist/workspace/revision-skills.js";

const RUN = "run-1";
const AUTHORED = "---\nname: check\ndescription: Write the report to output/.\n---\nWrite output/report.md.\n";

/** A pinned snapshot whose skill `check` has SKILL.md, an empty output/ at 0755 and an empty private/ at 0700 (a mode
 *  no default folder has, so a folder with it was given the snapshot's). */
function snapshot() {
  const blobs = {}, entries = [];
  for (const [path, role, text] of [["project/keep.txt", "project", "kept\n"], ["skills/source/check/SKILL.md", "skill", AUTHORED]]) {
    const bytes = Buffer.from(text), sha256 = createHash("sha256").update(bytes).digest("hex");
    blobs[sha256] = bytes.toString("base64");
    entries.push({ path, role, type: "file", mode: 0o644, bytes: bytes.length, sha256 });
  }
  for (const [path, mode] of [["skills/source/check/output", 0o755], ["skills/source/check/private", 0o700]]) entries.push({ path, role: "skill", type: "directory", mode, bytes: 0 });
  const value = { version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } }, entries, blobs,
    instructions: { text: "", layers: [] }, skills: [{ name: "check", path: "skills/source/check", source: "source fixture" }], configuration: { model: "fixture-model", tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  return { ...value, digest: sourceSnapshotDigest(value) };
}

test("a moved claim lays the snapshot's empty skill folders with their modes, the run's read lists them, and one the computer removed is back at the next claim", async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "moved-skill-folders-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const pinned = snapshot();
  const store = { settings: { get: async () => undefined }, sealedKeys: { get: async () => undefined }, runs: { get: async () => undefined } };
  const options = { data, sealKey: undefined, env: {} };
  await commitSourceSnapshot((await sourceWorkspace(store, "agent-1", options)).workspace, pinned);
  const folder = runFolder(data, "agent-1", RUN);
  mkdirSync(folder, { recursive: true });
  const skill = join(folder, ".agents", "skills", "check");
  const claim = async () => {
    const work = localWorkspace(folder);
    const texts = await movedSkills(store, { agentId: "agent-1", id: RUN }, { sourceProject: { digest: pinned.digest } }, work, options);
    return { texts, reads: readingSkills(work, texts) };
  };

  for (const when of ["the first claim", "the next claim, after the computer removed both folders"]) {
    if (when !== "the first claim") for (const name of ["output", "private"]) rmSync(join(skill, name), { recursive: true });
    const { texts, reads } = await claim();
    assert.deepEqual(Object.keys(texts), ["check/SKILL.md"], `${when}: the skill files are the snapshot's`);
    assert.deepEqual(readdirSync(skill).sort(), ["SKILL.md", "output", "private"], `${when}: both folders are there`);
    assert.equal(statSync(join(skill, "output")).mode & 0o777, 0o755, `${when}: output/ has the snapshot's mode`);
    assert.equal(statSync(join(skill, "private")).mode & 0o777, 0o700, `${when}: private/ has the snapshot's mode`);
    assert.deepEqual(readdirSync(join(skill, "output")), [], `${when}: and is empty`);
    assert.deepEqual((await reads.list(".agents/skills/check")).map(({ name, kind }) => `${name} ${kind}`), ["SKILL.md file", "output dir", "private dir"], `${when}: the run's list names them`);
    assert.deepEqual(await reads.list(".agents/skills/check/output"), [], `${when}: and lists output/ as empty`);
    assert.equal((await reads.stat(".agents/skills/check/output"))?.kind, "dir", `${when}: the run's stat answers a folder`);
  }
});
