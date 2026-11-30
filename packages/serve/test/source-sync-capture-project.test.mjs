import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace, archilWorkspace } from "../dist/workspace/index.js";
import { captureProject } from "../dist/source-sync/capture-project.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { commitSourceSnapshot, seedSourceSnapshot } from "../dist/source-sync/snapshots.js";
import { openRunPlacement, sourceWorkspace } from "../dist/source-sync/workspace.js";
import { runFolder } from "../dist/workspace/paths.js";
import { runnerSecrets } from "../dist/runner/redact.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function baseline() {
  const blobs = {}, entries = [];
  for (const [path, role, text] of [["project/keep.txt", "project", "before\n"], ["project/delete.txt", "project", "delete me\n"], ["project/inputs/project-notes.txt", "project", "source project input\n"], ["instructions/000/AGENTS.md", "instruction", "Original source instructions.\n"], ["skills/source/check/SKILL.md", "skill", "Use assets/input.bin.\n"], ["skills/source/check/assets/input.bin", "skill", Buffer.from([0, 255, 1])]]) {
    const bytes = Buffer.from(text), sha256 = digest(bytes); blobs[sha256] = bytes.toString("base64");
    entries.push({ path, role, type: "file", mode: 0o644, bytes: bytes.length, sha256 });
  }
  const value = { version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } }, entries, blobs,
    instructions: { text: "Original source instructions.\n", layers: [{ path: "instructions/000/AGENTS.md", precedence: 0, source: "source fixture" }] },
    skills: [{ name: "check", path: "skills/source/check", source: "source fixture" }], configuration: { model: "fixture-model", tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  return { ...value, digest: sourceSnapshotDigest(value) };
}
async function fixture(t, backend) {
  if (backend === "archil") return { work: archilWorkspace(new FakeArchilDisk(), "fixture/project") };
  const root = await mkdtemp(join(tmpdir(), "project-capture-")); t.after(() => rm(root, { recursive: true, force: true }));
  return { root, work: localWorkspace(root) };
}
async function current(work) {
  await work.write("keep.txt", "after\n"); await work.write("new.bin", Buffer.from([0, 128, 255]));
  await work.write("inputs/project-notes.txt", "source project input\n"); await work.write("inputs/message.md", "host-owned turn input\n");
  await work.write(".agents/skills/check/SKILL.md", "Use assets/input.bin.\n");
  await work.write(".agents/skills/check/assets/input.bin", Buffer.from([9, 0, 255]));
}
const exclude = [{ path: "inputs/message.md", recursive: false }];
const bytesOf = (snapshot, path) => Buffer.from(snapshot.blobs[snapshot.entries.find(entry => entry.path === path).sha256], "base64");

for (const backend of ["local", "archil"]) test(`${backend}: capture preserves source configuration while recording additions, deletions and current binary skill assets`, async t => {
  const { work } = await fixture(t, backend), before = baseline(), original = structuredClone(before); await current(work);
  const after = await captureProject({ workspace: work, baseline: before, exclude });
  assert.deepEqual(after.source, before.source); assert.deepEqual(after.instructions, before.instructions); assert.deepEqual(after.configuration, before.configuration);
  assert.deepEqual(after.skills, before.skills); assert.equal(after.complete, true); assert.deepEqual(after.blockers, []);
  assert.equal(bytesOf(after, "project/keep.txt").toString(), "after\n"); assert.deepEqual(bytesOf(after, "project/new.bin"), Buffer.from([0, 128, 255]));
  assert.deepEqual(bytesOf(after, "skills/source/check/assets/input.bin"), Buffer.from([9, 0, 255]));
  assert.ok(after.entries.some(entry => entry.path === "project/inputs/project-notes.txt"));
  assert.ok(!after.entries.some(entry => entry.path === "project/inputs/message.md" || entry.path === "project/delete.txt"));
  assert.equal(after.digest, sourceSnapshotDigest(after)); assert.notEqual(after.digest, before.digest); assert.deepEqual(before, original);
});

test("local capture and a fresh run preserve task edits, deletion and executable modes across the immutable checkpoint", async t => {
  const data = await mkdtemp(join(tmpdir(), "project-continuity-")); t.after(() => rm(data, { recursive: true, force: true }));
  const store = { settings: { get: async () => undefined }, sealedKeys: { get: async () => undefined }, runs: { get: async () => undefined } }, options = { data, sealKey: undefined, env: {} };
  const cache = await sourceWorkspace(store, "fixture-agent", options), before = baseline(); await commitSourceSnapshot(cache.workspace, before);
  const first = await openRunPlacement(store, { agentId: "fixture-agent", runId: "first", launch: {} }, options);
  await seedSourceSnapshot({ snapshots: cache.workspace, destination: first.workspace, control: first.control, digest: before.digest, preparation: first.preparation, beforeDispatch: true, exclusiveInitialization: true });
  await current(first.workspace); await first.workspace.remove("delete.txt"); await first.workspace.write("run.sh", "#!/bin/sh\nprintf kept\n"); await chmod(join(runFolder(data, "fixture-agent", "first"), "run.sh"), 0o755);
  const checkpoint = await captureProject({ workspace: first.workspace, baseline: before, exclude }); await commitSourceSnapshot(cache.workspace, checkpoint);
  const second = await openRunPlacement(store, { agentId: "fixture-agent", runId: "second", launch: {} }, options);
  await seedSourceSnapshot({ snapshots: cache.workspace, destination: second.workspace, control: second.control, digest: checkpoint.digest, preparation: second.preparation, beforeDispatch: true, exclusiveInitialization: true });
  assert.equal(Buffer.from(await second.workspace.read("keep.txt")).toString(), "after\n"); assert.equal(await second.workspace.stat("delete.txt"), undefined);
  assert.deepEqual(Buffer.from(await second.workspace.read("new.bin")), Buffer.from([0, 128, 255]));
  const result = await second.workspace.exec(["./run.sh"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1000 });
  assert.equal(result.code, 0); assert.equal(Buffer.from(result.stdout).toString(), "kept");
});

test("capture refuses source collisions with host exclusions, secret-bearing files and unsupported links", async t => {
  const { root, work } = await fixture(t, "local"); await current(work);
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude: [{ path: "inputs/project-notes.txt", recursive: false }] }), error => error.code === "conflict");
  await work.write(".env", "fixture value");
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude }), error => error.code === "prerequisite");
  await work.remove(".env"); await symlink("keep.txt", join(root, "linked"));
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude }), error => error.code === "prerequisite");
});

test("a late write or cancelled capture never returns an apparently complete checkpoint", async t => {
  const { work } = await fixture(t, "local"); await current(work); let mutated = false;
  const raced = new Proxy(work, { get(target, key) {
    if (key === "read") return async (path, options) => { const bytes = await target.read(path, options); if (!mutated) { mutated = true; await target.write("keep.txt", "late writer\n"); } return bytes; };
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
  await assert.rejects(captureProject({ workspace: raced, baseline: baseline(), exclude }), error => error.code === "conflict");
  const controller = new AbortController(); controller.abort(new Error("fixture cancelled"));
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude, signal: controller.signal }), /fixture cancelled/);
});

test("Git capture without a safe isolated metadata capability is an explicit prerequisite", async t => {
  const { work } = await fixture(t, "local"); await current(work); await work.mkdir(".git");
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude }), error => error.code === "prerequisite");
});

test("a held credential in a directory name is withheld without echoing its value", async t => {
  const { work } = await fixture(t, "local"), held = "fixture-private-value"; await current(work);
  await work.mkdir(`cache-${held}`);
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude, secretValues: [held] }), error => error.code === "prerequisite" && !error.message.includes(held));
});

test("a short OTLP header value (x-honeycomb-dataset=prod) never makes a local capture refuse a project holding prod; one of 8 or more still does", async t => {
  const { work } = await fixture(t, "local"); await current(work);
  await work.write("deploy/prod.txt", "Ship the prod build.\n");
  const long = `honeycomb-${"dummy"}-team-3310`;
  // The values a local source capture is handed (source-sync/local.ts): the runner's held list over the server's env.
  const secretValues = runnerSecrets({ OTEL_EXPORTER_OTLP_HEADERS: `x-honeycomb-dataset=prod,x-honeycomb-team=${long}` });
  const after = await captureProject({ workspace: work, baseline: baseline(), exclude, secretValues }).catch(error => error);
  assert.ok(!(after instanceof Error), `a project holding "prod" is captured: ${after?.message}`);
  assert.equal(bytesOf(after, "project/deploy/prod.txt").toString(), "Ship the prod build.\n");
  await work.write("notes.txt", `team ${long}\n`);
  await assert.rejects(captureProject({ workspace: work, baseline: baseline(), exclude, secretValues }), error => error.code === "prerequisite" && !error.message.includes(long));
});

test("a dataset OTLP header of 8 or more (x-honeycomb-dataset=production) never makes a local capture refuse a project holding production", async t => {
  const { work } = await fixture(t, "local"); await current(work);
  await work.write("deploy/production.txt", "Ship the production build.\n");
  // The values a local source capture is handed (source-sync/local.ts): the runner's held list over the server's env.
  const secretValues = runnerSecrets({ OTEL_EXPORTER_OTLP_HEADERS: "x-honeycomb-dataset=production" });
  const after = await captureProject({ workspace: work, baseline: baseline(), exclude, secretValues }).catch(error => error);
  assert.ok(!(after instanceof Error), `a project holding "production" is captured: ${after?.message}`);
  assert.equal(bytesOf(after, "project/deploy/production.txt").toString(), "Ship the production build.\n");
});

test("literal host filenames cannot glob-match and omit another project directory", async t => {
  const { work } = await fixture(t, "local"); await current(work);
  await work.write("inputs/[owned]", "runtime upload\n"); await work.write("inputs/o/kept.txt", "project content\n");
  const after = await captureProject({ workspace: work, baseline: baseline(), exclude: [...exclude, { path: "inputs/[owned]", recursive: false }] });
  assert.ok(after.entries.some(entry => entry.path === "project/inputs/o/kept.txt"), "only the exact owned filename is excluded");
  assert.equal(bytesOf(after, "project/inputs/o/kept.txt").toString(), "project content\n");
  assert.ok(!after.entries.some(entry => entry.path === "project/inputs/[owned]"));
});

function hooksBaseline(external) {
  const s = baseline(), runtime = s.source.runtime, project = s.source.project;
  const command = ["/fixture/bin/node", "/fixture/app/cli-learning/entry.js", "learning", "hook", "--runtime", runtime, "--project", project, "--data", "/fixture/data", "--url", "http://127.0.0.1:7340/"].map(value => `'${value}'`).join(" ");
  const handlers = Object.fromEntries(["UserPromptSubmit", "Stop", "Interrupt", "SessionEnd"].map(event => [event, { type: "command", timeout: 5, command }]));
  const original = Buffer.from(JSON.stringify({ permission: "kept", hooks: Object.fromEntries(Object.entries(handlers).map(([event, handler]) => [event, [{ hooks: [handler] }]])) }));
  const receipt = Buffer.from(JSON.stringify({ version: external ? 2 : 1, runtime, project, dataDir: "/fixture/data", url: "http://127.0.0.1:7340/", hadHooks: false, createdEvents: Object.keys(handlers), handlers, ...(external ? { configRoot: "/fixture/main", format: "codex-shared-json" } : {}) }));
  const path = external ? "instructions/capture-hooks/012345abcdef/hooks.json" : "project/.codex/hooks.json", receiptPath = `project/.agentrun/cli-learning/${runtime}.json`, replacement = Buffer.from('{\n  "permission": "kept"\n}\n');
  for (const [name, role, bytes] of [[path, external ? "instruction" : "project", original], [receiptPath, "project", receipt]]) {
    s.entries.push({ path: name, role, type: "file", mode: 0o644, bytes: bytes.length, sha256: digest(bytes) }); s.blobs[digest(bytes)] = bytes.toString("base64");
  }
  s.blobs[digest(replacement)] = replacement.toString("base64");
  s.transforms = [{ kind: "agentrun-capture-hooks", path, original_sha256: digest(original), original_bytes: original.length, destination_sha256: digest(replacement), destination_bytes: replacement.length, receipt: { path: receiptPath, sha256: digest(receipt) } }];
  return { snapshot: { ...s, digest: sourceSnapshotDigest(s) }, receipt, replacement };
}

for (const external of [false, true]) test(`checkpoint keeps hook removal applied and preserves external provenance: ${external}`, async t => {
  const { work } = await fixture(t, "local"), { snapshot, receipt, replacement } = hooksBaseline(external); await current(work);
  await work.write(".agentrun/cli-learning/codex.json", receipt);
  if (!external) await work.write(".codex/hooks.json", replacement);
  const after = await captureProject({ workspace: work, baseline: snapshot, exclude });
  assert.equal(after.transforms?.length ?? 0, external ? 1 : 0);
  if (!external) assert.deepEqual(bytesOf(after, "project/.codex/hooks.json"), replacement);
  else assert.deepEqual(Buffer.from(after.blobs[after.transforms[0].destination_sha256], "base64"), replacement);
  assert.equal(snapshot.transforms.length, 1, "original source provenance stays immutable");
});

test("same-name imported skill keys survive checkpoints and an owner edit removes only its selected assets", async t => {
  const { work } = await fixture(t, "local"), before = baseline();
  const copied = before.entries.filter(entry => entry.role === "skill").map(entry => ({ ...entry, path: entry.path.replace("skills/source/", "skills/shared/") }));
  before.entries.push(...copied); before.skills.push({ name: "check", key: "check-shared", path: "skills/shared/check", source: "shared fixture" });
  before.digest = sourceSnapshotDigest(before);
  await current(work);
  await work.write(".agents/skills/check-shared/SKILL.md", "Shared guidance.");
  await work.write(".agents/skills/check-shared/assets/input.bin", Buffer.from([5, 0, 255]));
  await work.write(".agents/skills/check-shared/scripts/check.py", "print('checked')\n");
  await work.write(".agents/skills/check-shared/scripts/__pycache__/check.cpython-312.pyc", "sk-proj-not-a-real-token");
  const after = await captureProject({ workspace: work, baseline: before, exclude });
  assert.deepEqual(after.skills, before.skills);
  assert.deepEqual(bytesOf(after, "skills/source/check/assets/input.bin"), Buffer.from([9, 0, 255]));
  assert.deepEqual(bytesOf(after, "skills/shared/check/assets/input.bin"), Buffer.from([5, 0, 255]));
  assert.deepEqual(after.omissions, [{ path: "skills/shared/check/scripts/__pycache__/check.cpython-312.pyc", reason: "python-bytecode" }]);
  const { projectWithSkillEdits } = await import("../dist/source-sync/skill-edits.js");
  const edited = projectWithSkillEdits(after, { "check/SKILL.md": "Use assets/input.bin.\n", "check-shared/SKILL.md": "Shared guidance." }, { "check/SKILL.md": "Use assets/input.bin.\n" });
  assert.deepEqual(edited.skills, [before.skills[0]]);
  assert.deepEqual(bytesOf(edited, "skills/source/check/assets/input.bin"), Buffer.from([9, 0, 255]));
  assert.equal(edited.entries.some(entry => entry.path.startsWith("skills/shared/")), false);
  assert.equal(edited.omissions, undefined);
});


function setupBaseline() {
  const original = baseline(), entries = original.entries.filter(entry => entry.role !== "project");
  const referenced = new Set(entries.map(entry => entry.sha256));
  const value = { ...original, scope: "setup", entries, blobs: Object.fromEntries(Object.entries(original.blobs).filter(([sha]) => referenced.has(sha))) };
  return { ...value, digest: sourceSnapshotDigest(value) };
}
for (const backend of ["local", "archil"]) test(`${backend}: setup scope checkpoints only declared skills while application and Git files remain outside storage`, async t => {
  const { work } = await fixture(t, backend), before = setupBaseline(); await current(work);
  await work.write(".git/objects/app-object", "private application history");
  await work.write(".env", "application credential file");
  await work.write(".agents/skills/unselected/SKILL.md", "Run-created skill stays outside the approved setup.");
  const guarded = new Proxy(work, { get(target, key) {
    if (key === "read") return async (path, options) => { assert.ok(path.startsWith(".agents/skills/check/"), `no application file read: ${path}`); return target.read(path, options); };
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
  const after = await captureProject({ workspace: guarded, baseline: before, exclude: [] });
  assert.equal(after.scope, "setup"); assert.equal(after.project.git, null);
  assert.equal(after.entries.some(entry => entry.role === "project"), false);
  assert.deepEqual(after.instructions, before.instructions); assert.deepEqual(after.skills, before.skills);
  assert.deepEqual(bytesOf(after, "skills/source/check/assets/input.bin"), Buffer.from([9, 0, 255]));
  assert.equal(Object.values(after.blobs).some(blob => Buffer.from(blob, "base64").includes(Buffer.from("application"))), false);
});

test("setup scope owner edits keep new complete skills inside their declared closure and refuse standalone project assets", async () => {
  const { projectWithSkillEdits } = await import("../dist/source-sync/skill-edits.js");
  const before = setupBaseline(), files = { "owner/SKILL.md": "Use assets/data.txt.", "owner/assets/data.txt": "Authored companion." };
  const edited = projectWithSkillEdits(before, {}, files);
  assert.equal(edited.scope, "setup"); assert.equal(edited.entries.some(entry => entry.role === "project"), false);
  assert.deepEqual(edited.skills.map(skill => skill.name), ["check", "owner"]);
  assert.equal(bytesOf(edited, "skills/owner/owner/assets/data.txt").toString(), "Authored companion.");
  const removed = projectWithSkillEdits(edited, files, {});
  assert.deepEqual(removed.skills, before.skills);
  assert.throws(() => projectWithSkillEdits(before, {}, { "orphan/file.txt": "No skill definition." }), error => error.code === "invalid");
});

for (const backend of ["local", "archil"]) test(`${backend}: seeding and checkpointing an unchanged setup preserves its exact published digest despite generated caches`, async t => {
  const { work } = await fixture(t, backend), before = setupBaseline();
  const other = before.entries.filter(entry => entry.role === "skill").map(entry => ({ ...entry, path: entry.path.replace("skills/source/check", "skills/aaa/other") }));
  before.entries.push(...other); before.skills.push({ name: "zz-other", path: "skills/aaa/other", source: "other skill" });
  for (const skill of before.skills) for (const suffix of ["", "/assets"]) before.entries.push({ path: skill.path + suffix, role: "skill", type: "directory", mode: 0o755, bytes: 0 });
  const python = Buffer.from("print('authored')\n"), sha256 = digest(python);
  before.blobs[sha256] = python.toString("base64"); before.entries.push({ path: "skills/source/check/check.py", role: "skill", type: "file", mode: 0o644, bytes: python.length, sha256 });
  // FakeArchilDisk rematerializes exec mounts using creation modes; choose source modes it can represent.
  if (backend === "archil") for (const entry of before.entries) if (entry.role === "skill") entry.mode = (entry.type === "directory" ? 0o777 : 0o666) & ~process.umask();
  // Empty transform evidence is emitted by the source exporter, and source-path ordering differs from runtime keys.
  before.transforms = []; before.entries.sort((a, b) => a.path.localeCompare(b.path)); before.digest = sourceSnapshotDigest(before);
  const root = await mkdtemp(join(tmpdir(), "setup-noop-")); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "snapshots")); await mkdir(join(root, "control"));
  const snapshots = localWorkspace(join(root, "snapshots")), control = localWorkspace(join(root, "control"));
  await commitSourceSnapshot(snapshots, before);
  await seedSourceSnapshot({ snapshots, destination: work, control, digest: before.digest, beforeDispatch: true, exclusiveInitialization: true,
    preparation: { applyModes: async (destination, entries) => {
      for (const entry of entries) {
        const changed = await destination.exec(["chmod", entry.mode.toString(8), "--", `./${entry.path}`], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 1000 });
        assert.equal(changed.code, 0);
      }
    } } });
  const first = await captureProject({ workspace: work, baseline: before, exclude: [] });
  assert.deepEqual(first.entries, before.entries, "read-only capture retains exact authored entries and modes");
  assert.equal(first.digest, before.digest, "read-only execution must not create an unpublished setup checkpoint");
  await work.write(".agents/skills/check/__pycache__/check.cpython-312.pyc", "generated bytecode");
  const cached = await captureProject({ workspace: work, baseline: first, exclude: [] });
  assert.equal(cached.digest, before.digest, "generated cache bookkeeping is not an authored setup edit");
  const recorded = { ...before, entries: [...before.entries, { path: "skills/source/check/__pycache__", role: "skill", type: "directory", mode: 0o755, bytes: 0 }],
    omissions: [{ path: "skills/source/check/__pycache__/check.cpython-312.pyc", reason: "python-bytecode" }] };
  recorded.digest = sourceSnapshotDigest(recorded);
  await work.remove(".agents/skills/check/__pycache__", { recursive: true });
  const removedCache = await captureProject({ workspace: work, baseline: recorded, exclude: [] });
  assert.equal(removedCache.digest, recorded.digest, "removing a cache-only source directory does not change authored setup");
  await work.write(".agents/skills/check/assets/input.bin", "An authored edit.");
  const changed = await captureProject({ workspace: work, baseline: cached, exclude: [] });
  assert.notEqual(changed.digest, before.digest, "authored asset edits remain durable and visible to the storage gate");
});
