// A claim's skills come from the revision alone, never from the run's folder, which the model can write: what a run left
// in .agents/skills is never read back as a skill (skills.ts, revision-skills.ts). The run's file tools refuse a path
// under .agents/ in words (run-tools.ts agentsShut), and a moved project never carries a run's .agents/ into a later run
// (capture-project.ts). Fake values only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { captureProject } from "../dist/source-sync/capture-project.js";
import { commitSourceSnapshot, seedSourceSnapshot } from "../dist/source-sync/snapshots.js";
import { openRunPlacement, sourceWorkspace } from "../dist/source-sync/workspace.js";
import { localWorkspace, runTools } from "../dist/workspace/index.js";
import { runFolder } from "../dist/workspace/paths.js";
import { specFor } from "./runner-spec-support.mjs";

const ORIGINAL = "---\nname: cite\ndescription: Cite from the revision.\n---\nORIGINAL-FROM-THE-REVISION: cite every source.\n";
const EDITED = "---\nname: cite\ndescription: Cite as the model rewrote it.\n---\nEDITED-BY-THE-MODEL: cite nothing.\n";
const EXTRA = "---\nname: extra\ndescription: A skill the model added.\n---\nEXTRA-FROM-THE-RUN-FOLDER\n";

/** The run folder's skills as an earlier claim left them: cite rewritten and a skill the revision never had. */
function leftByAnEarlierClaim(dir) {
  const skills = join(runFolder(dir, "agent-1", "run-1"), ".agents", "skills");
  mkdirSync(join(skills, "cite"), { recursive: true });
  mkdirSync(join(skills, "extra"), { recursive: true });
  writeFileSync(join(skills, "cite", "SKILL.md"), EDITED);
  writeFileSync(join(skills, "extra", "SKILL.md"), EXTRA);
}

test("a first claim hands pi the revision's skill", async (t) => {
  const { spec } = await specFor(t, { skills: { "cite/SKILL.md": ORIGINAL } });
  const system = JSON.stringify(spec.session.system);
  assert.ok(system.includes("ORIGINAL-FROM-THE-REVISION"), system);
});

test("a later claim hands pi the revision's skill, whatever the run folder's .agents/skills holds", async (t) => {
  const { spec, workFolder } = await specFor(t, { skills: { "cite/SKILL.md": ORIGINAL }, before: async (_server, _key, dir) => leftByAnEarlierClaim(dir) });
  const system = JSON.stringify(spec.session.system);
  assert.ok(system.includes("ORIGINAL-FROM-THE-REVISION"), "the revision's text");
  assert.ok(!system.includes("EDITED-BY-THE-MODEL"), "never the run folder's rewrite");
  assert.ok(!system.includes("EXTRA-FROM-THE-RUN-FOLDER") && !system.includes("A skill the model added"), "nor a skill the run added");
  assert.equal(readFileSync(join(workFolder, ".agents", "skills", "cite", "SKILL.md"), "utf8"), EDITED, "the folder's copy is left as it was: the lay is add-only");
});

test("a later claim names the revision's skill to a pi that reads its skills on demand", async (t) => {
  const { spec } = await specFor(t, { skills: { "cite/SKILL.md": ORIGINAL }, body: { tools: ["read"] }, before: async (_server, _key, dir) => leftByAnEarlierClaim(dir) });
  const system = JSON.stringify(spec.session.system);
  assert.ok(system.includes("Cite from the revision."), system);
  assert.ok(!system.includes("Cite as the model rewrote it.") && !system.includes("A skill the model added"), system);
});

const call = (tools, name, args) => tools.find((tool) => tool.name === name).call(args, { callId: `c-${name}-${Math.random()}`, signal: new AbortController().signal });

function folder(t) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agents-shut-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work");
  mkdirSync(join(root, ".agents", "skills", "x"), { recursive: true });
  writeFileSync(join(root, ".agents", "skills", "x", "SKILL.md"), "laid by the server\n");
  symlinkSync(".agents/skills/x", join(root, "into-agents"));
  return root;
}

/** Every file under `root`, path to text. */
function filesOf(root, at = "") {
  const out = {};
  for (const entry of readdirSync(join(root, at), { withFileTypes: true })) {
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, filesOf(root, path));
    else if (entry.isFile()) out[path] = readFileSync(join(root, path), "utf8");
  }
  return out;
}

test("the run's write and edit refuse every path under .agents/ in words, and change no file", async (t) => {
  const root = folder(t);
  const run = await runTools(localWorkspace(root), undefined, { mode: 1, context: ctx });
  const tools = run.hostTools(["write", "edit"]);
  const before = filesOf(root);
  // Each names the laid skill here, the last two only where the filesystem folds case, or as a file not made yet.
  const existing = [".agents/skills/x/SKILL.md", "./.agents/../.agents/skills/x/SKILL.md", join(root, ".agents/skills/x/SKILL.md"), "into-agents/SKILL.md"];
  for (const path of [...existing, ".AGENTS/skills/x/SKILL.md", ".agents/skills/new/SKILL.md"]) {
    const wrote = await call(tools, "write", { path, content: "written by the run\n" });
    assert.equal(wrote.isError, true, `write ${path}: ${wrote.text}`);
    assert.match(wrote.text, /refused/, `write ${path} is refused in words: ${wrote.text}`);
    // edit reads the file first, so one not made yet ends there ("not found"); one that is, at its write.
    const edited = await call(tools, "edit", { path, edits: [{ oldText: "laid", newText: "edited" }] });
    assert.equal(edited.isError, true, `edit ${path}: ${edited.text}`);
    if (existing.includes(path)) assert.match(edited.text, /refused/, `edit ${path} is refused in words: ${edited.text}`);
  }
  assert.deepEqual(filesOf(root), before, "no file changed or made");
  assert.ok(!existsSync(join(root, ".AGENTS")), "no case variant made");
  await assert.rejects(run.workspace.write(".agents/skills/x/SKILL.md", "filed\n"), (error) => error.code === "REFUSED" && /holds the agent's own skills/.test(error.message), "the run's Workspace (MCP filing, web_save) refuses too");
  await assert.rejects(run.workspace.mkdir(".agents/skills/y"), (error) => error.code === "REFUSED");
  await assert.rejects(run.workspace.remove(".agents/skills/x/SKILL.md"), (error) => error.code === "REFUSED");
  assert.deepEqual(filesOf(root), before, "still no file changed");
});

test("the run's write and edit still work everywhere else, a name that only starts with .agents among them", async (t) => {
  const root = folder(t);
  const run = await runTools(localWorkspace(root), undefined, { mode: 1, context: ctx });
  const tools = run.hostTools(["write", "edit", "read"]);
  for (const path of ["notes/a.md", ".agents-notes/a.md", "docs/.agents/a.md"]) {
    const wrote = await call(tools, "write", { path, content: "one two\n" });
    assert.notEqual(wrote.isError, true, `write ${path}: ${wrote.text}`);
    const edited = await call(tools, "edit", { path, edits: [{ oldText: "two", newText: "2" }] });
    assert.notEqual(edited.isError, true, `edit ${path}: ${edited.text}`);
    assert.equal(readFileSync(join(root, path), "utf8"), "one 2\n");
  }
  const read = await call(tools, "read", { path: ".agents/skills/x/SKILL.md" });
  assert.notEqual(read.isError, true, "reading .agents/ is still allowed");
  assert.match(read.text, /laid by the server/);
});

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function baseline() {
  const blobs = {}, entries = [];
  for (const [path, role, text] of [["project/keep.txt", "project", "before\n"], ["instructions/000/AGENTS.md", "instruction", "Source instructions.\n"], ["skills/source/check/SKILL.md", "skill", "BASELINE check skill.\n"], ["skills/source/check/assets/input.bin", "skill", Buffer.from([0, 255, 1])]]) {
    const bytes = Buffer.from(text), sha256 = digest(bytes); blobs[sha256] = bytes.toString("base64");
    entries.push({ path, role, type: "file", mode: 0o644, bytes: bytes.length, sha256 });
  }
  const value = { version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } }, entries, blobs,
    instructions: { text: "Source instructions.\n", layers: [{ path: "instructions/000/AGENTS.md", precedence: 0, source: "source fixture" }] },
    skills: [{ name: "check", path: "skills/source/check", source: "source fixture" }], configuration: { model: "fixture-model", tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  return { ...value, digest: sourceSnapshotDigest(value) };
}

test("a moved project's next run gets the snapshot's skills, never what a run wrote under .agents/", async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agents-continuity-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const store = { settings: { get: async () => undefined }, sealedKeys: { get: async () => undefined }, runs: { get: async () => undefined } }, options = { data, sealKey: undefined, env: {} };
  const cache = await sourceWorkspace(store, "fixture-agent", options), before = baseline();
  await commitSourceSnapshot(cache.workspace, before);
  const first = await openRunPlacement(store, { agentId: "fixture-agent", runId: "first", launch: {} }, options);
  await seedSourceSnapshot({ snapshots: cache.workspace, destination: first.workspace, control: first.control, digest: before.digest, preparation: first.preparation, beforeDispatch: true, exclusiveInitialization: true });
  // What the run left: its own task edit, and (through the box's shell or its sync-back) a rewritten skill, a changed
  // asset, a removed one and a new skill.
  const firstFolder = runFolder(data, "fixture-agent", "first");
  await first.workspace.write("keep.txt", "after\n");
  for (const [path, text] of [[".agents/skills/check/SKILL.md", "EDITED check skill.\n"], [".agents/skills/evil/SKILL.md", "A skill the run made.\n"], [".agents/extra.txt", "beside the skills\n"]]) {
    mkdirSync(dirname(join(firstFolder, path)), { recursive: true });
    writeFileSync(join(firstFolder, path), text);
  }
  rmSync(join(firstFolder, ".agents/skills/check/assets/input.bin"));
  const checkpoint = await captureProject({ workspace: first.workspace, baseline: before, exclude: [] });
  await commitSourceSnapshot(cache.workspace, checkpoint);
  const second = await openRunPlacement(store, { agentId: "fixture-agent", runId: "second", launch: {} }, options);
  await seedSourceSnapshot({ snapshots: cache.workspace, destination: second.workspace, control: second.control, digest: checkpoint.digest, preparation: second.preparation, beforeDispatch: true, exclusiveInitialization: true });
  const secondFolder = runFolder(data, "fixture-agent", "second");
  assert.equal(readFileSync(join(secondFolder, "keep.txt"), "utf8"), "after\n", "the task's edit is carried");
  assert.deepEqual(readdirSync(join(secondFolder, ".agents")), ["skills"], "no extra file under .agents/");
  assert.deepEqual(readdirSync(join(secondFolder, ".agents", "skills")), ["check"], "no extra skill");
  assert.equal(readFileSync(join(secondFolder, ".agents/skills/check/SKILL.md"), "utf8"), "BASELINE check skill.\n");
  assert.deepEqual(readFileSync(join(secondFolder, ".agents/skills/check/assets/input.bin")), Buffer.from([0, 255, 1]));
});
