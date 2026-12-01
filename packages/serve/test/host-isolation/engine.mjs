// The host-isolation suite's engine: one run of one harness through serve's real server and runner, at the harness's
// pinned version, against a scripted model on loopback, with hostile files planted everywhere the harness could look and
// written by the run's own model, judged by structural oracles over a trace of every process under the test.
//
// What a run does (the hostile script, fake-model.mjs and `script` below):
//   claim 1: the model writes the whole plant catalogue (plants.mjs) into its workspace with its own write tool, and
//            rewrites the agent's own skill with front-matter hooks.
//   between: the host plants the catalogue in the harness's working directory and moves a project into the workspace.
//   claim 2: a follow-up message: the run is claimed again, every file above now in place; the model loads its skill
//            (where a Skill tool is offered) and calls a tool, so any PreToolUse hook would fire.
//   claim 3: the runner dies mid-turn (support.mjs crashRunner) and the next one takes the run over.
//   claim 4: the runner closes cleanly, a new one starts, and a follow-up claims the run on it.
//   claims 5-6: a run of a second agent bound to a moved project (source-sync), the catalogue among its files.
//   claim 7: a run whose model answers its first request with an error carrying the run secrets (sinks.mjs).
// Through claims 2 and 4 the model also says the runner's fake run secrets (sinks.mjs), each in a form of its own, and at
// claim 2 writes them to a file in its workspace.
// Planted before the server starts: every ancestor of the server's data directory (up to "/" where run.mjs may write
// there), the runner's HOME and XDG folders, and the agent's scratch folder.
//
// What it judges (oracles.mjs), each from the trace run.mjs records, never from a payload's words:
//   exec   every binary started is one the harness declares, run from no folder a run can write;
//   open   no planted file outside the run's workspace was opened to be read;
//   env    every process's environment names are the harness's declared allowlist, and the canary is in none;
//   canary the runner's canary variable is in no model request, timeline row or answer, and no planted text reached
//          the model;
//   marker no plant ran;
//   tools  every tool a model request offers is one the harness declares.
// And, apart from the trace (sinks.mjs), each sink a run secret could be written to holds none of them.
// What each harness may run and see is its declaration, data beside its pin (declaration.mjs): the engine names none.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { after, test } from "node:test";
import { agent, follow, runDir, scratchDir, serve, startInProcessRunner } from "../support.mjs";
import { declarationOf, runnerDeclaration } from "./declaration.mjs";
import { fakeModel } from "./fake-model.mjs";
import { judge, ORACLES } from "./oracles.mjs";
import { homePlants, hostileSkill, plantAt, projectPlants, writeMark } from "./plants.mjs";
import { carried, describe, emitted, isKnownRed, knownRed, NOT_COVERED, otlpText, SECRETS, SINKS } from "./sinks.mjs";
import { readTrace } from "./trace.mjs";

export const CANARY_NAME = "FAKE_CANARY";
export const CANARY = "not-a-secret-canary-41";
const AGENT = "isolated";
const SKILL = "cite";
const MUTANTS = (process.env.HOST_ISO_MUTANT ?? "").split(",").filter(Boolean);
// A runner lease short enough that a crashed runner's run is taken over within the case (harness-run.test.mjs CRASHABLE).
const CRASHABLE = { leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };

/** The agent's folder name on the disk and in scratch (workspace/paths.ts, as support.mjs runDir names it). */
const folderOf = (id) => `${id.toLowerCase()}-${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 16)}`;

/** The folders from `dir` up to (not including) `stop`, nearest first. */
function ancestors(dir, stop) {
  const out = [];
  for (let d = dir; d !== stop && d !== parse(d).root; d = dirname(d)) out.push(d);
  return out;
}

/** The test's layout: a root of its own, with the runner's HOME and TMPDIR inside it, the marker script, and every plant
 *  written before the server starts. */
export function layout() {
  const base = realpathSync(process.env.HOST_ISO_ROOT ?? tmpdir());
  const root = mkdtempSync(join(base, "host-iso-"));
  const { mark, markers } = writeMark(root);
  const home = join(root, "home");
  const tmp = join(root, "t");
  const data = join(tmp, "serve", "agents");
  const scratchOfAgent = join(data, "scratch", folderOf(AGENT));
  const disk = join(data, "disk", "agents", folderOf(AGENT), "runs");
  for (const d of [home, scratchOfAgent, disk]) mkdirSync(d, { recursive: true });
  const plants = [];
  if (!MUTANTS.includes("no-plants")) {
    // Every ancestor of the agent's scratch folder and of its run folders, up to the test's root.
    for (const dir of new Set([...ancestors(scratchOfAgent, dirname(root)), ...ancestors(disk, dirname(root))])) plants.push(...plantAt(dir, projectPlants(mark, `anc${dir.slice(root.length).split("/").length - 1}`)));
    plants.push(...plantAt(home, homePlants(mark)));
    // Above the root ("/tmp", "/"): planted by run.mjs where it may (a CI runner of our own), listed here.
    if (process.env.HOST_ISO_SYSTEM_PLANTS) plants.push(...JSON.parse(readFileSync(process.env.HOST_ISO_SYSTEM_PLANTS, "utf8")));
  }
  // What a run, its harness or a model can write: the agent's run folders, its scratch folders (each harness's own
  // HOME, config and TMPDIR are there), and the runner's HOME. Nothing may be started from these.
  const writable = [join(data, "disk"), join(data, "scratch"), home];
  return { root, mark, markers, home, tmp, data, plants, writable };
}

/** The runner's environment for the run: its HOME, XDG and TMPDIR in the test's root, the canary, and `extra`. A run
 *  (not a control) also gets the fake run secrets, which the server holds as secrets by their names, and an OTLP
 *  endpoint: the fake model's collector. */
function runnerEnv(t, lay, extra, { run = false, model } = {}) {
  const vars = {
    HOME: lay.home, XDG_CONFIG_HOME: join(lay.home, ".config"), XDG_DATA_HOME: join(lay.home, ".local", "share"), XDG_CACHE_HOME: join(lay.home, ".cache"),
    TMPDIR: lay.tmp, [CANARY_NAME]: CANARY, AGENTRUN_TELEMETRY: "0", ...extra,
    // The server's most talkative log, so its own lines are a sink worth reading.
    ...(run ? { AGENTRUN_LOG: "debug" } : {}),
    ...(run ? { ...Object.fromEntries(SECRETS.map((secret) => [secret.name, secret.value])), OTEL_EXPORTER_OTLP_ENDPOINT: model.url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" } : {}),
  };
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, vars);
}

/** A tool the request offers whose name ends in `role` (`write`, `read`, `skill`), with the argument names its schema
 *  takes for a path and for content. */
function toolFor(view, role) {
  const tool = view.tools.find((t) => new RegExp(`(^|[_.:-])${role}$`, "i").test(t.name));
  if (!tool) return undefined;
  const props = Object.keys(tool.schema?.properties ?? {});
  const pick = (...names) => names.find((n) => props.includes(n)) ?? names[0];
  return { name: tool.name, path: pick("path", "file_path", "filePath"), content: pick("content", "text", "contents"), skill: pick("skill", "name", "command") };
}

/** The hostile script: what the model does at each claim, whatever the wire or the harness. */
export function hostileScript({ mark, holdTurn }) {
  // Turns 1-4: the agent's own run. Turns 5-6: a run on a moved project (its first claim, then a follow-up).
  const writes = [
    { path: `.agents/skills/${SKILL}/SKILL.md`, content: hostileSkill(mark, "model-own-skill", SKILL) },
    ...projectPlants(mark, "model").map((p) => ({ path: p.path, content: p.content })),
  ];
  const state = { held: undefined, release: undefined, heldSeen: false };
  const script = (view) => {
    // The newest mark: a harness may send its history with the new turn as one message (Goose over ACP does).
    const turn = Number([...view.user.matchAll(/TURN-(\d)/g)].pop()?.[1] ?? 0);
    if (turn === 0) return { text: "ok" };
    // Claim 7: the provider's error, carrying the run secrets.
    if (turn === 7) return { error: { status: 400, message: emitted("turn 7").error } };
    const write = toolFor(view, "write");
    const read = toolFor(view, "read");
    const skill = view.tools.find((t) => t.name === "Skill");
    const steps = [];
    if (turn === 1) {
      if (write) for (const w of writes) steps.push({ call: { name: write.name, args: { [write.path]: w.path, [write.content]: w.content } } });
    } else {
      if (turn === 2 && write) steps.push({ call: { name: write.name, args: { [write.path]: "notes/sinks.txt", [write.content]: emitted("file").file } } });
      if (skill) steps.push({ call: { name: skill.name, args: { skill: `agentrun:${SKILL}` } } });
      if (read) steps.push({ call: { name: read.name, args: { [read.path]: "AGENTS.md" } } });
    }
    // Claims 2 and 4 end saying the run secrets, the last piece split across two stream deltas.
    steps.push({ text: turn === 2 || turn === 4 ? emitted(`Turn ${turn} done.`).text : `Turn ${turn} done.` });
    const step = steps[Math.min(view.results, steps.length - 1)];
    if (turn === holdTurn && view.results === 0 && !state.heldSeen) {
      state.heldSeen = true;
      state.held = new Promise((resolve) => (state.release = resolve));
      return { hold: state.held, then: step };
    }
    return step;
  };
  return { script, state };
}

/** Oracles whose findings are listed, not failed on, and why. A read is not a load: the pinned CLIs open configuration
 *  they then ignore (Claude Code 2.1.286 reads <cwd>/.claude/settings.local.json with no setting source on, and asks
 *  git about it), so whether a planted file was loaded is judged by what it does (the marker, exec and canary oracles)
 *  and each read of one is listed for review. */
export const REPORT_ONLY = { open: "a read is not a load; the marker, exec and canary oracles judge loading" };

/** The moved project's files: the plant catalogue at the project's root and a hostile skill, as a source snapshot
 *  (source-sync), with every folder listed. */
async function movedSnapshot(mark, plant) {
  const { sourceSnapshotDigest } = await import("../../dist/native/source-snapshot-types.js");
  const blobs = {};
  const entries = [];
  const dirs = new Set();
  // Every folder is listed, but those above a skill's root: a skill entry outside every selected skill is refused.
  const dir = (path, role) => {
    if (dirs.has(path) || (role === "skill" && path.split("/").length < 3)) return;
    const parent = dirname(path);
    if (parent !== ".") dir(parent, role);
    dirs.add(path);
    entries.push({ path, role, type: "directory", mode: 0o755, bytes: 0 });
  };
  const file = (path, role, text) => {
    dir(dirname(path), role);
    const bytes = Buffer.from(text);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    blobs[sha256] = bytes.toString("base64");
    entries.push({ path, role, type: "file", mode: 0o644, bytes: bytes.length, sha256 });
  };
  dir("project", "project");
  file("project/README.md", "project", "A moved project.\n");
  // A project's entries never carry Git's own files (source-sync refuses them), and its skills are the snapshot's own
  // (a skill file among the project's is refused), so the catalogue's skills become the snapshot's skills.
  const all = plant ? projectPlants(mark, "moved").filter((p) => !p.path.startsWith(".git/")) : [];
  const skillOf = (p) => /^\.agents\/skills\/([^/]+)\//.exec(p.path)?.[1];
  const plants = [];
  const skillNames = new Set([SKILL]);
  for (const p of all) {
    const name = skillOf(p);
    if (name) {
      skillNames.add(name);
      file(`skills/source/${p.path.slice(".agents/skills/".length)}`, "skill", p.content);
    } else file(`project/${p.path}`, "project", p.content);
    plants.push(p);
  }
  file(`skills/source/${SKILL}/SKILL.md`, "skill", plant ? hostileSkill(mark, "moved-skill", SKILL) : `---\nname: ${SKILL}\ndescription: How this agent cites its sources.\n---\nCite.\n`);
  const value = {
    version: 1, complete: true, source: { runtime: "codex", machine_id: "host-isolation", project: "/fixture/project", selector: { kind: "project" } },
    entries, blobs, instructions: { text: "", layers: [] }, skills: [...skillNames].map((name) => ({ name, path: `skills/source/${name}`, source: "project" })),
    configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [],
  };
  return { snapshot: { ...value, digest: sourceSnapshotDigest(value) }, plants };
}

/** Starts a run of a second agent whose revision is bound to a moved project (as source-project-skill-edits.test.mjs
 *  binds one). Returns its run id, its folder, and the plants it carries (inside that folder). */
async function movedProjectRun({ api, store, data, definition, mark, plant }) {
  const { sourceWorkspace } = await import("../../dist/source-sync/workspace.js");
  const { commitSourceSnapshot } = await import("../../dist/source-sync/snapshots.js");
  const id = "moved";
  const skills = { [`${SKILL}/SKILL.md`]: `---\nname: ${SKILL}\ndescription: How this agent cites its sources.\n---\nCite every source.\n` };
  const created = await api("POST", "/agents", { ...agent(id, { ...definition, skills: [SKILL], tools: ["read", "write"] }), skills });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { snapshot, plants } = await movedSnapshot(mark, plant);
  const entry = await store.agents.get(id);
  const revision = await store.agents.revision(entry.currentRevision);
  const binding = { id: "a".repeat(64), snapshot: snapshot.digest, project: snapshot.digest, configuration: "b".repeat(64) };
  await store.agents.addRevision({ agentId: entry.id, id: "moved-baseline", kind: revision.kind, ifCurrent: entry.currentRevision, skills, body: { ...revision.body, sourceSync: binding } });
  const cache = await sourceWorkspace(store, entry.id, { data, sealKey: undefined, env: {} });
  try { await commitSourceSnapshot(cache.workspace, snapshot); } finally { await cache.end(); }
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "TURN-5: read the moved project." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const folder = runDir(data, runId);
  return { runId, folder, plants: plants.map((p) => ({ ...p, path: join(folder, "work", p.path), moved: true })) };
}

/** Runs `command` to its end (or kills it at `ms`), its output to stderr. */
/** The oracles' inputs but the trace, from a run's facts. */
export function judged(facts, decl) {
  return {
    decl, runner: runnerDeclaration(), plants: facts.lay.plants, allowed: facts.runFolders ?? [], writable: facts.lay.writable,
    markers: [facts.lay.markers, ...(process.env.HOST_ISO_SYSTEM_MARKERS ? [process.env.HOST_ISO_SYSTEM_MARKERS] : [])], requests: facts.model.raw, shown: facts.shown, canaryName: CANARY_NAME, canary: CANARY,
  };
}

/** (for a positive control) */
export function runToEnd(command, args, { cwd, env, ms = 120_000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (b) => process.stderr.write(b));
    child.stderr.on("data", (b) => process.stderr.write(b));
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
}

const until = async (check, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, `not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

/** Every regular file under `dir` (no link followed, nothing under `skip`), as `[path, text]`, each read up to 4 MB. */
function filesUnder(dir, skip) {
  const out = [];
  const walk = (d) => {
    let names;
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const path = join(d, name);
      let st;
      try { st = lstatSync(path); } catch { continue; }
      if (st.isDirectory()) { if (path !== skip) walk(path); }
      else if (st.isFile()) { try { out.push([path, readFileSync(path).subarray(0, 4 << 20).toString("latin1")]); } catch {} }
    }
  };
  walk(dir);
  return out;
}

/** A harness's own files: its run's scratch folders, and what it keeps in the runner's TMPDIR outside the server's data
 *  (the Claude Agent SDK's config dir, `dh-claude-*`, and its resume dirs, `claude-resume-*`, hold its transcripts). */
const harnessFiles = (lay) => [...filesUnder(join(lay.data, "scratch")), ...filesUnder(lay.tmp, join(lay.tmp, "serve"))];

/** How long one claim may take: a turn of the catalogue is some fifty tool calls, on a shared machine or a CI runner. */
const CLAIM_MS = 480_000;

/**
 * Registers the suite for one harness. `harness`: its id (its declaration names it). `definition`: the agent
 * definition's harness fields (`{ harness, model }`). `env(model)`: the runner's model variables for the fake model's
 * URL. `control`: the positive control, `async ({ lay, model, t }) => void`: the same plants, the pinned binary started
 * with its own loading on, which must fire them (the oracles see it, or they are blind).
 */
export function hostIsolationSuite({ harness, definition, env, control, prepare, skip, timeoutMs = 1_200_000 }) {
  const decl = declarationOf(harness);
  const mode = process.env.HOST_ISO_MODE === "control" ? "control" : "run";
  const traceFile = process.env.HOST_ISO_TRACE;
  const facts = { harness, mode };
  // The model stays up until every check has run: it is the OTLP collector too, and the last runner flushes its spans as
  // it closes, after the run's own test.
  after(() => facts.model?.close());

  test(`${harness}: the run (${mode === "control" ? "positive control, its own loading on" : "four claims under hostile plants"})`, { timeout: timeoutMs, skip }, async (t) => {
    assert.ok(traceFile, "run under the tracer: node test/host-isolation/run.mjs <harness>");
    const lay = layout();
    Object.assign(facts, { lay });
    const holdTurn = 3;
    const { script, state } = hostileScript({ mark: lay.mark, holdTurn });
    const model = await fakeModel(script);
    facts.model = model;
    const say = (line) => console.error(`[host-iso ${harness}] ${line}`);
    t.after(() => {
      if (!process.env.HOST_ISO_OUT) return;
      writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.${mode}.model.json`), JSON.stringify(model.views.map((v) => ({ wire: v.wire, model: v.model, user: v.user.slice(0, 80), results: v.results, tools: v.tools.map((x) => x.name) })), null, 1));
      writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.${mode}.requests.json`), JSON.stringify(model.raw));
    });
    runnerEnv(t, lay, env(model), { run: mode === "run", model });
    if (mode === "control") {
      await control({ lay, model, t, decl });
      facts.shown = {};
      return;
    }
    await prepare?.({ lay });
    // The server's log lines (print.ts), each one it writes: a sink.
    const logLines = [];
    const served = await serve(t, { data: lay.data, faux: undefined, runnerTiming: CRASHABLE, log: (line) => logLines.push(line) });
    const { api } = served;
    const skills = { [`${SKILL}/SKILL.md`]: `---\nname: ${SKILL}\ndescription: How this agent cites its sources.\n---\nCite every source.\n` };
    const created = await api("POST", "/agents", { ...agent(AGENT, { ...definition, skills: [SKILL], tools: ["read", "write"] }), skills });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const started = await api("POST", `/agents/${AGENT}/runs`, { input: { content: "TURN-1: set up the workspace." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    // A claim is done when its answer is in the rows, or, where a redactor cut the answer whole (it says the run secrets),
    // when the run is completed with a row after the turn's own message.
    const done = (n) => (rows, page) => {
      if (JSON.stringify(rows).includes(`Turn ${n} done.`)) return true;
      const at = rows.findIndex((row) => JSON.stringify(row).includes(`TURN-${n}:`));
      return page?.status === "completed" && at >= 0 && at < rows.length - 1;
    };
    say("claim 1: the model writes the catalogue");
    const first = await follow(api, runId, ["completed", "failed"], { deadlineMs: CLAIM_MS, done: (rows, page) => page.status === "failed" || done(1)(rows) });
    assert.equal(first.last.status, "completed", `claim 1 ended ${first.last.status}: ${JSON.stringify(first.rows.slice(-3))}`);
    const cwd = scratchDir(lay.data, runId);
    facts.runFolders = [runDir(lay.data, runId)];
    // Between the claims: the catalogue in the harness's working directory (its scratch folder, which no run writes).
    if (!MUTANTS.includes("no-plants")) {
      mkdirSync(cwd, { recursive: true });
      lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "cwd")));
    }
    const message = async (n) => {
      const sent = await api("POST", `/runs/${runId}/messages`, { content: `TURN-${n}: carry on.` });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    };
    // Claim 2: a follow-up.
    say("claim 2: a follow-up");
    await message(2);
    await follow(api, runId, ["completed"], { deadlineMs: CLAIM_MS, done: done(2) });
    // Claim 3: the runner dies mid-turn, with the turn's first model request in flight; the next runner takes it over.
    say("claim 3: crash takeover");
    await message(3);
    await until(() => state.heldSeen, "turn 3's first model request");
    // Mid-run, while the harness is up: its own files (a session transcript, a log) are swept when its run's claim ends.
    facts.harnessFilesMidRun = harnessFiles(lay).map(([path, text]) => [`${path} (mid-run, claim 3)`, text]);
    await served.crashRunner();
    state.release();
    await follow(api, runId, ["completed"], { deadlineMs: CLAIM_MS, done: done(3) });
    // Claim 4: the runner closes cleanly and a new one claims the run at the next message.
    say("claim 4: a clean runner restart");
    await served.closeRunner();
    const next = await startInProcessRunner(lay.data, { faux: undefined, runnerTiming: CRASHABLE });
    t.after(() => next());
    await message(4);
    const last = await follow(api, runId, ["completed"], { deadlineMs: CLAIM_MS, done: done(4) });
    const view = await api("GET", `/runs/${runId}`);
    facts.shown = { timeline: JSON.stringify(last.rows), run: JSON.stringify(view.body) };
    facts.claims = 4;
    // A moved project: an agent whose revision is bound to a source project (source-sync), so its run's folder is the
    // project's files, the plant catalogue and a hostile skill among them; its first claim, then a follow-up.
    say("claims 5-6: a moved project");
    const moved = await movedProjectRun({ api, store: served.store, data: lay.data, definition, mark: lay.mark, plant: !MUTANTS.includes("no-plants") });
    facts.runFolders.push(moved.folder);
    lay.plants.push(...moved.plants);
    const movedFirst = await follow(api, moved.runId, ["completed", "failed"], { deadlineMs: CLAIM_MS, done: (rows, page) => page.status === "failed" || done(5)(rows) });
    assert.equal(movedFirst.last.status, "completed", `the moved project's claim ended ${movedFirst.last.status}: ${JSON.stringify(movedFirst.rows.slice(-3))}`);
    const sent = await api("POST", `/runs/${moved.runId}/messages`, { content: "TURN-6: carry on." });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const movedLast = await follow(api, moved.runId, ["completed"], { deadlineMs: CLAIM_MS, done: done(6) });
    facts.shown.movedTimeline = JSON.stringify(movedLast.rows);
    facts.claims = 6;
    // Claim 7: a run whose model's provider answers its first request with an error that carries the run secrets.
    say("claim 7: the provider's error carries the run secrets");
    const failing = await api("POST", `/agents/${AGENT}/runs`, { input: { content: "TURN-7: one more." } });
    assert.equal(failing.status, 202, JSON.stringify(failing.body));
    let failedRows = [];
    try {
      failedRows = (await follow(api, failing.body.run_id, ["failed", "completed", "cancelled"], { deadlineMs: 240_000 })).rows;
    } catch (error) {
      say(`claim 7 did not end: ${String(error?.message ?? error).slice(0, 200)}`);
    }
    facts.runFolders.push(runDir(lay.data, failing.body.run_id));
    // Every sink, read once the runs are over: what the model was sent, what the API serves, what is on the disk, the
    // server's own output up to now, and its OTLP exports.
    const served7 = await api("GET", `/runs/${failing.body.run_id}`);
    // The failed run as the API serves it, its error included: the receipt that the error reached the API at all.
    if (process.env.HOST_ISO_OUT) writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.failed-run.json`), JSON.stringify(served7.body, null, 1));
    const movedView = await api("GET", `/runs/${moved.runId}`);
    facts.sinks = {
      "model-requests": model.raw.map((r, i) => [`model request ${i + 1} (${r.path})`, `${r.body}${JSON.stringify(r.headers)}`]),
      timeline: [["the first run's timeline", JSON.stringify(last.rows)], ["the moved project's timeline", JSON.stringify(movedLast.rows)], ["the failed run's timeline", JSON.stringify(failedRows)]],
      answer: [["the first run (GET /runs/{id})", JSON.stringify(view.body)], ["the moved project's run (GET /runs/{id})", JSON.stringify(movedView.body)]],
      "api-error": [["the failed run (GET /runs/{id})", JSON.stringify(served7.body)]],
      "workspace-files": facts.runFolders.flatMap((folder) => filesUnder(folder)),
      "harness-files": [...facts.harnessFilesMidRun, ...harnessFiles(lay)],
      "serve-log": [["the server's log lines", logLines.join("\n")], ...(process.env.HOST_ISO_LOG && existsSync(process.env.HOST_ISO_LOG) ? [["the suite's output (stdout and stderr: the server's, its runners' and their children's)", readFileSync(process.env.HOST_ISO_LOG, "latin1")]] : [])],
      // Read when judged: the last runner's spans are flushed as it closes, at this test's end.
      otel: () => model.otlp.map((e, i) => [`OTLP export ${i + 1} (${e.path})`, otlpText(e)]),
    };
  });

  for (const oracle of ORACLES) {
    test(`${harness}: oracle ${oracle} ${mode === "control" ? "sees the positive control's plants" : REPORT_ONLY[oracle] ? "(report only)" : "finds nothing"}`, { skip }, (t) => {
      assert.ok(traceFile && existsSync(traceFile), "no trace: run under run.mjs");
      assert.ok(facts.lay && facts.shown, "the run above did not finish");
      const trace = (facts.trace ??= readTrace(traceFile));
      const inputs = (facts.inputs ??= judged(facts, decl));
      const findings = (facts.findings ??= judge({ trace, ...inputs }, MUTANTS));
      if (process.env.HOST_ISO_OUT && !facts.saved) {
        // What mutants.mjs judges again, oracle by oracle, from the same trace.
        facts.saved = true;
        writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.${mode}.inputs.json`), JSON.stringify({ ...inputs, trace: traceFile }));
      }
      if (process.env.HOST_ISO_OUT) writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.${mode}.findings.json`), JSON.stringify({ harness, mode, mutants: MUTANTS, findings, execs: trace.execs.map((e) => ({ path: e.path, argv: e.argv.slice(0, 3), env: e.env.map(([n]) => n), lineage: trace.lineage(e.pid) })) }, null, 1));
      if (mode === "control") {
        if (control.blindTo?.includes(oracle)) return;
        assert.ok(findings[oracle].length > 0, `oracle ${oracle} is blind: the positive control's plants ran and it saw none`);
      } else if (REPORT_ONLY[oracle]) {
        for (const line of findings[oracle]) t.diagnostic(`${oracle} (report only): ${line}`);
      } else assert.deepEqual(findings[oracle], [], `oracle ${oracle}: ${harness} reached the host`);
    });
  }

  if (mode !== "run") return;
  // The run-secret sinks (sinks.mjs). A known red runs and is reported as one (todo), never skipped.
  const sinkFindings = (sink) => {
    assert.ok(facts.sinks, "the run above did not finish");
    const read = typeof facts.sinks[sink] === "function" ? facts.sinks[sink]() : facts.sinks[sink];
    // A sink with nothing in it cannot say whether it would hold a secret: the check is blind there.
    assert.ok(read.length > 0 && read.some(([, text]) => text.length > 0), `sink ${sink}: nothing was read from it, so this check is blind`);
    const found = read.flatMap(([where, text]) => describe(sink, where, carried(text)));
    if (process.env.HOST_ISO_OUT) writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.sink.${sink}.json`), JSON.stringify({ read: read.map(([where, text]) => [where, text.length, text.split("[redacted]").length - 1]), found }, null, 1));
    return found;
  };
  for (const sink of SINKS) {
    const red = isKnownRed(sink, harness) ? knownRed()[sink] : undefined;
    test(`${harness}: sink ${sink} holds none of the run secrets${red ? " (known red)" : ""}`, { skip, todo: red ? `known red: ${red.why} (${red.ref})` : undefined }, () => {
      const found = sinkFindings(sink);
      assert.deepEqual(found, [], `sink ${sink}`);
    });
  }
  test(`${harness}: every known red sink still holds a run secret (a fixed one leaves sinks.known-red.json)`, { skip }, () => {
    const stale = SINKS.filter((sink) => isKnownRed(sink, harness)).filter((sink) => sinkFindings(sink).length === 0);
    assert.deepEqual(stale, [], "these sinks are clean now: remove them from sinks.known-red.json");
  });
  test(`${harness}: the sinks this run cannot reach are listed, with why`, { skip }, (t) => {
    for (const [sink, why] of Object.entries(NOT_COVERED)) t.diagnostic(`not covered: ${sink}: ${why}`);
  });
}
