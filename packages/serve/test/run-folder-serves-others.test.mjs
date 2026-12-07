// An API-only server serves others over the API alone, with no owner on its machine, and keeps no run's files on its
// own disk: they are on the agent's Archil workspace. Without valid Archil settings it refuses to start, on each of the
// three ways they silently read as none (none set, a saved row that does not read, a variable set blank), and a claim on
// its store refuses in words a person can act on, never opening or making a local run folder. Its start records whether
// it is API-only (`server.api_only`), so a runner apart reads the same rule: a runner on the server's disk and one on a
// SQLite store refuse too.
//
// Any other server keeps local run folders as its default. One that serves others (a public URL, an address past
// loopback) starts, warns once on its log, and says `run_folders: "local"` on GET /health; one for its owner alone says
// nothing. Archil settings saved in a row that does not read are an error on any server, never Mode 1.
//
// pdf_pages writes into the run's own Workspace, and refuses with none, never a folder at its work path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { agent, FAUX, follow, serve, startRun, startServe, withEnv } from "./support.mjs";

const { ARCHIL_SETTINGS_KEY, ARCHIL_SETTINGS_ENV, loadArchilSettings } = await import("../dist/archil-settings.js");
const { DATA_ROOT_FILE, DATA_ROOT_KEY, DISK_FREE_MODE_1, DISK_FREE_NO_ARCHIL, diskFreeRefusal } = await import("../dist/runner/disk-free.js");
const { RUN_ENV_KEY } = await import("../dist/runner/runner-check.js");
const { TOOLS } = await import("../dist/tools.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { serverRunWorkspace } = await import("../dist/workspace/server-run-workspace.js");
const { archilUploads } = await import("../dist/uploads-archil.js");
const { sourceWorkspace } = await import("../dist/source-sync/workspace.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { storeOn } = await import("./store-helpers.mjs");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");

/** The row a server's start writes (runner/local-run-folders.ts API_ONLY_KEY), by its literal key and shape. */
const API_ONLY = "server.api_only";
const said = (apiOnly) => ({ v: 1, api_only: apiOnly });
/** Every Archil name a server or runner reads: unset for each case here unless it sets one. */
const ARCHIL_NAMES = [ARCHIL_SETTINGS_ENV.region, ARCHIL_SETTINGS_ENV.s3Url, ARCHIL_SETTINGS_ENV.image, "ARCHIL_API_KEY"];
const noArchil = (t) => withEnv(t, {}, ARCHIL_NAMES);
const scratchDir = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `agentrun-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const WARNING = /WARNING: this server serves others/;

/** Every run folder (…/runs/<run>/work) under `data`'s disk, relative to it. */
function runFolders(data) {
  const disk = join(data, "disk");
  if (!existsSync(disk)) return [];
  const found = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!statSync(path).isDirectory()) continue;
      const here = rel ? `${rel}/${name}` : name;
      if (name === "work" && /\/runs\/[^/]+$/.test(rel)) found.push(here);
      else walk(path, here);
    }
  };
  walk(disk, "disk");
  return found;
}

/** A start of an API-only server on `data`, settled: `{ started }` (closed at the test's end) or `{ refused }`. Not the
 *  test support's default, an API-only server that keeps local run folders (apiOnlyLocalRunFoldersForTests). */
const startApiOnly = async (t, data, lines = []) => {
  const settled = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "1s", apiOnly: true, apiOnlyLocalRunFoldersForTests: false, notice: (line) => lines.push(line) }).then((started) => ({ started }), (refused) => ({ refused }));
  if (settled.started) t.after(() => settled.started.close());
  return settled;
};

/** The three ways the Archil settings silently read as none: each makes the store or environment before the start. */
const SILENT = [
  { trigger: "none set", words: /none are set: no AGENTRUN_ARCHIL_REGION/, before: async () => {} },
  {
    trigger: "a saved row that does not read",
    words: /its saved row does not read as settings/,
    before: async (t, data) => {
      mkdirSync(data, { recursive: true });
      const store = await openSqliteStore({ dataDir: data, role: "server" });
      await store.settings.put(ARCHIL_SETTINGS_KEY, { region: "", s3Url: "https://s3.example.test" });
      await store.close();
    },
  },
  { trigger: "a variable set blank", words: /AGENTRUN_ARCHIL_REGION is set blank/, before: async (t) => withEnv(t, { [ARCHIL_SETTINGS_ENV.region]: " " }) },
];

for (const { trigger, words, before } of SILENT) {
  test(`an API-only server refuses to start with Archil settings ${trigger}, in words a person can act on, and makes no run folder`, { timeout: 60_000 }, async (t) => {
    noArchil(t);
    const data = join(scratchDir(t, "api-only"), "agents");
    await before(t, data);
    const { refused } = await startApiOnly(t, data);
    assert.ok(refused, `refused to start: ${trigger}`);
    for (const said of [/API_ONLY_NO_ARCHIL/, words, /AGENTRUN_ARCHIL_REGION/, /ARCHIL_API_KEY/, /PUT \/v2\/workspace\/archil/]) assert.match(refused.message, said);
    assert.deepEqual(runFolders(data), [], "no run folder");
  });
}

test("an API-only server with valid Archil settings starts, warns of nothing, and says in the store it is API-only; a blank optional variable beside them stops nothing", { timeout: 60_000 }, async (t) => {
  noArchil(t);
  // A region serve knows gives its S3 URL: the blank one is no setting, and no run's folder falls to the disk over it.
  withEnv(t, { [ARCHIL_SETTINGS_ENV.region]: "aws-us-east-1", [ARCHIL_SETTINGS_ENV.s3Url]: "" });
  const lines = [];
  const data = join(scratchDir(t, "api-only-archil"), "agents");
  const { started, refused } = await startApiOnly(t, data, lines);
  assert.ok(started, `starts: ${refused?.message}`);
  assert.equal(lines.filter((line) => WARNING.test(line)).length, 0, "no warning");
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  t.after(() => store.close());
  assert.deepEqual(await store.settings.get(API_ONLY), said(true));
  // Never a silent local run folder: GET /health says nothing of one, and a claim's pick of the run's mode on this store,
  // with the same environment, is Archil (Mode 2) with the region's S3 URL.
  const health = await (await fetch(`${started.baseUrl}/health`)).json();
  assert.equal(health.run_folders, undefined, JSON.stringify(health));
  const { runArchilSettings } = await import("../dist/runner/local-run-folders.js");
  const picked = await runArchilSettings(store, process.env);
  assert.equal(picked?.region, "aws-us-east-1", `the claim's pick is Archil: ${JSON.stringify(picked)}`);
  assert.match(String(picked?.s3Url), /^https:\/\/s3\./);
});

test("a runner of an API-only server decides from the store's stamp alone: with no AGENTRUN_API_ONLY and no Archil settings in its own environment, it never picks Mode 1", { timeout: 60_000 }, async (t) => {
  noArchil(t);
  withEnv(t, { [ARCHIL_SETTINGS_ENV.region]: "aws-us-east-1" });
  const data = join(scratchDir(t, "api-only-runner"), "agents");
  const { started, refused } = await startApiOnly(t, data);
  assert.ok(started, `starts: ${refused?.message}`);
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  t.after(() => store.close());
  assert.deepEqual(await store.settings.get(API_ONLY), said(true), "the API-only start wrote the stamp");
  // A runner apart's environment: no AGENTRUN_API_ONLY, and here no Archil settings either.
  const runnerEnv = { PATH: process.env.PATH };
  const { runArchilSettings } = await import("../dist/runner/local-run-folders.js");
  await assert.rejects(runArchilSettings(store, runnerEnv), /This server is API-only/, "a claim's pick refuses: never Mode 1");
  // The refusal is each claim's own, never the runner's gate: a claim that keeps no run's folder still runs.
  for (const kind of ["postgres", "sqlite"]) assert.equal(await diskFreeRefusal(store, data, runnerEnv, kind), undefined, `the claim gate lets it claim on ${kind}, on the server's disk`);
});

/** The claim paths a run's mode is picked on: a pi run on the runner (adapter-run-spec.ts), a CLI harness's run
 *  (cli-run-spec.ts), and a run in a process of its own (run-child-host.ts), whose host lays its folders first. */
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const { fauxTable } = await import("./fixtures/faux-table.mjs");
const CLAIM_PATHS = [
  { path: "a pi run", options: {}, agent: {} },
  { path: "a claude-agent run", options: { harnessTable: fauxTable(FAUX_HARNESS) }, agent: { harness: "claude-agent" } },
  { path: "a run in a process of its own", options: { childRuns: {} }, agent: {} },
];

for (const { path, options, agent: extra } of CLAIM_PATHS) {
  test(`${path}: a claim on an API-only server's store, with no Archil settings, refuses in words and opens or makes no local run folder`, { timeout: 120_000 }, async (t) => {
    noArchil(t);
    const server = await serve(t, options);
    // The server stamped its own start (loopback, not API-only); the store now says API-only, as an API-only server's
    // start writes it.
    await server.store.settings.put(API_ONLY, said(true));
    const { run_id: runId } = await startRun(server.api, "refused", "Hi.", extra);
    await follow(server.api, runId, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
    assert.deepEqual(runFolders(server.data), [], "no local run folder");
    const view = (await server.api("GET", `/runs/${runId}`)).body;
    assert.equal(view.status, "failed", `the claim is refused: ${JSON.stringify({ status: view.status, error: view.error })}`);
    assert.match(JSON.stringify(view.error), /API-only/);
    assert.match(JSON.stringify(view.error), /AGENTRUN_ARCHIL_REGION/);
  });
}

test("the runner beside the server, with Archil settings saved in a row that doesn't read, claims nothing and says why: GET /health reads degraded in its words", { timeout: 60_000 }, async (t) => {
  noArchil(t);
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const server = await serve(t, { runner: false });
  await server.store.settings.put(API_ONLY, said(true));
  await server.store.settings.put(ARCHIL_SETTINGS_KEY, { region: "", s3Url: "https://s3.example.test" });
  // The CLI start's runner beside the server (runner/beside.ts), its environment with no Archil settings.
  const runner = await runnerBeside(server.data, { env: { PATH: process.env.PATH } });
  t.after(() => runner.close());
  let health;
  const from = Date.now();
  for (;;) {
    health = (await server.api("GET", "/health")).body;
    if (health.checks?.runner === "refused") break;
    if (Date.now() - from > 30_000) assert.fail(`the runner beside never said it claims nothing: ${JSON.stringify(health)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(health.status, "degraded");
  assert.match(health.runner_refused, /do not read/);
});

test("the runner beside an API-only server's store, with no Archil settings, is not refused at its gate: a run that keeps a folder is refused at its own claim, in words, with no local run folder", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const server = await serve(t, { runner: false });
  await server.store.settings.put(API_ONLY, said(true));
  const runner = await runnerBeside(server.data, { env: { PATH: process.env.PATH } });
  t.after(() => runner.close());
  const { run_id: runId } = await startRun(server.api, "beside", "Hi.");
  await follow(server.api, runId, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "failed", `the claim is refused: ${JSON.stringify({ status: view.status, error: view.error })}`);
  assert.match(JSON.stringify(view.error), /API-only/);
  assert.deepEqual(runFolders(server.data), [], "no local run folder");
  const health = (await server.api("GET", "/health")).body;
  assert.notEqual(health.checks?.runner, "refused", `the runner itself is not refused: ${JSON.stringify(health)}`);
});

test("a run in a process of its own on a server that is not API-only runs in its local folder (Mode 1), its process reading the stamp", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const server = await serve(t, { childRuns: {} });
  assert.deepEqual(await server.store.settings.get(API_ONLY), said(false));
  const { run_id: runId } = await startRun(server.api, "own-process", "Hi.");
  await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(runFolders(server.data).filter((folder) => folder.includes(`/runs/${runId}/`)).length, 1, "the run's folder is on the server's disk");
});

test("Archil settings saved in a row that doesn't read are an error on any server, never Mode 1: the load throws, and a run's claim refuses", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  for (const row of [{ region: "", s3Url: "https://s3.example.test" }, { region: "aws-us-east-1", s3Url: 7 }, ["aws-us-east-1"], "aws-us-east-1"]) {
    await assert.rejects(loadArchilSettings({ settings: { get: async () => row } }, {}), /do not read as settings/, `the row ${JSON.stringify(row)} throws`);
  }
  const server = await serve(t);
  // The agent is made while the settings read; then the row breaks.
  assert.equal((await server.api("POST", "/agents", agent("malformed"))).status, 201);
  await server.store.settings.put(ARCHIL_SETTINGS_KEY, { region: "", s3Url: "https://s3.example.test" });
  const started = await server.api("POST", "/agents/malformed/runs", { input: { content: "Hi." } });
  if (started.status === 202) {
    // Taken: its claim refuses it.
    await follow(server.api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
    const view = (await server.api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(view.status, "failed", `a malformed row refuses: ${JSON.stringify({ status: view.status, error: view.error })}`);
    assert.match(JSON.stringify(view.error), /do not read/);
  } else {
    // Refused at its start, in the row's words.
    assert.equal(started.status, 503, JSON.stringify(started.body));
    assert.match(JSON.stringify(started.body), /do not read/);
  }
  assert.deepEqual(runFolders(server.data), [], "no local run folder");
});

const SERVER_ROOT = "b".repeat(32);
const storeSaying = (rows) => {
  const all = { [DATA_ROOT_KEY]: { v: 1, id: SERVER_ROOT }, ...rows };
  return { settings: { get: async (key) => all[key] ?? null } };
};
const runnerData = (t, shared) => {
  const dir = scratchDir(t, "runner-data");
  if (shared) writeFileSync(join(dir, DATA_ROOT_FILE), `${SERVER_ROOT}\n`);
  return dir;
};

test("a claim that keeps no run's folder (a computer held with no agent) on an API-only server's store with no Archil settings is refused neither at its pick nor at the runner's gate; one that keeps a folder is refused at its pick, naming a blank variable", async (t) => {
  const { runArchilSettings } = await import("../dist/runner/local-run-folders.js");
  const apiOnly = storeSaying({ [API_ONLY]: said(true) });
  const blank = { [ARCHIL_SETTINGS_ENV.region]: "" };
  // The held computer's claim: no folder, so no settings refuse nothing, and nothing lands on a local disk either way.
  assert.equal(await runArchilSettings(apiOnly, {}, { noFolder: true }), undefined, "a claim with no folder is not refused");
  assert.equal(await runArchilSettings(apiOnly, blank, { noFolder: true }), undefined, "nor beside a blank variable");
  // The runner's gate refuses only what refuses every claim, so it never fails a held computer's queued run.
  assert.equal(await diskFreeRefusal(apiOnly, runnerData(t, true), {}, "postgres"), undefined, "a runner on the server's disk claims");
  assert.equal(await diskFreeRefusal(apiOnly, runnerData(t, false), {}, "sqlite"), undefined, "a runner on a SQLite store claims");
  assert.equal(await diskFreeRefusal(apiOnly, runnerData(t, true), blank, "postgres"), undefined, "a runner with a blank variable claims");
  // A claim that keeps a run's folder is refused at its own pick, in words.
  await assert.rejects(runArchilSettings(apiOnly, {}), /This server is API-only/, "a claim with a folder is refused");
  await assert.rejects(runArchilSettings(apiOnly, blank), /AGENTRUN_ARCHIL_REGION is set blank/, "naming the blank variable");
  // Settings saved in a row that doesn't read refuse every claim, a held computer's too, and the gate says so.
  const malformed = storeSaying({ [API_ONLY]: said(true), [ARCHIL_SETTINGS_KEY]: { region: "", s3Url: "https://s3.example.test" } });
  await assert.rejects(runArchilSettings(malformed, {}, { noFolder: true }), /do not read/, "a row that doesn't read refuses even a claim with no folder");
  assert.match(String(await diskFreeRefusal(malformed, runnerData(t, true), {}, "postgres")), /do not read/, "the gate refuses on a row that doesn't read");
  // A server that is not API-only, serving others or not: its runners keep Mode 1 (local run folders).
  const own = storeSaying({ [API_ONLY]: said(false) });
  assert.equal(await diskFreeRefusal(own, runnerData(t, true), {}, "postgres"), undefined, "not API-only, shared disk");
  assert.equal(await diskFreeRefusal(own, runnerData(t, false), {}, "sqlite"), undefined, "not API-only, SQLite");
});

test("a runner on Postgres whose server never said whether it is API-only (one older than this) pauses, never refuses: its row says nothing, the run queued waits, and the server's start lets it claim", async (t) => {
  const { runnerGates } = await import("../dist/runner/main.js");
  const { UNSTAMPED_PAUSE } = await import("../dist/runner/local-run-folders.js");
  const { runnersRefused } = await import("../dist/runner/presence.js");
  const dir = scratchDir(t, "unstamped");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "A" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-waits", agentId: "agent-1", revisionId: "rev-1" });
  // The gates a runner process on Postgres wires (main.ts runnerGates), on the server's disk, with no Archil settings.
  const gates = runnerGates(store, dir, {}, "postgres", () => undefined);
  assert.equal(await gates.claimGate(true), undefined, "no refusal: an older server's sweep fails no queued run over it");
  assert.equal(await gates.claimPause(true), UNSTAMPED_PAUSE, "a pause, in words");
  assert.equal(await runnerGates(store, dir, { [ARCHIL_SETTINGS_ENV.region]: "aws-us-east-1" }, "postgres", () => undefined).claimPause(true), undefined, "a runner with Archil settings of its own claims");
  const started = new Set();
  const createLoop = () => ({
    async start(claim) {
      started.add(claim.runId);
      return { state: "ended", outcome: "completed", summary: "done" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {},
  });
  runner = startRunner({ store, createLoop, name: "runner-new", ...gates, leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
  const from = Date.now();
  while (Date.now() - from < 1_500) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(started.size, 0, "nothing claimed while no server has said");
  assert.equal(await runnersRefused(server.runners), undefined, "its presence row says no refusal");
  assert.equal((await server.runs.get("run-waits")).state, "queued", "the run waits");
  // A server of this release starts on the store and says it is not API-only: the runner claims, at its next ask.
  await server.settings.put(API_ONLY, said(false));
  for (const end = Date.now() + 20_000; !started.has("run-waits"); ) {
    if (Date.now() > end) assert.fail("the run was never claimed after the server said it");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

// The claim's pick reads api_only alone: a server that serves others and is not API-only keeps Mode 1 on its own disk.
// A runner on a disk of its own is held by the claim gate instead, so no run of such a server lands on another host.
test("a runner on a disk of its own, for a server that serves others, is not API-only and has no Archil settings, claims nothing on Postgres", async (t) => {
  const notApiOnly = storeSaying({ [API_ONLY]: said(false) });
  assert.equal(await diskFreeRefusal(notApiOnly, runnerData(t, false), {}, "postgres"), DISK_FREE_MODE_1, "a runner apart from the server's disk is refused");
  assert.equal(await diskFreeRefusal(notApiOnly, runnerData(t, true), {}, "postgres"), undefined, "the runner on the server's own disk keeps Mode 1");
});

test("a runner on a disk of its own, for a server in Mode 2 by its environment, claims nothing without Archil settings of its own, whatever the stamp says", async (t) => {
  const region = { [ARCHIL_SETTINGS_ENV.region]: "aws-us-east-1" };
  for (const apiOnly of [false, true]) {
    const mode2 = storeSaying({ [API_ONLY]: said(apiOnly), [RUN_ENV_KEY]: { names: [ARCHIL_SETTINGS_ENV.region] } });
    const stamp = JSON.stringify(said(apiOnly));
    assert.equal(await diskFreeRefusal(mode2, runnerData(t, false), {}, "postgres"), DISK_FREE_NO_ARCHIL, `no settings of its own, stamp ${stamp}: refused`);
    assert.equal(await diskFreeRefusal(mode2, runnerData(t, false), region, "postgres"), undefined, `its own settings, stamp ${stamp}: it claims`);
  }
});

/** A one-page PDF reading `title`. */
function pdf(file, title) {
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, "-"], {
    input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n`,
  });
}

test("pdf_pages reads and draws in the run's own Workspace, never a folder at its work path, and refuses with no Workspace", async (t) => {
  const dir = scratchDir(t, "pdf-pages-own");
  // `work`: the path a run's process still hands (a local folder); `disk`: the run's Workspace (its folder on the run's
  // disk in Mode 2), a folder elsewhere here.
  const [work, disk] = [join(dir, "work"), join(dir, "disk")];
  mkdirSync(work);
  mkdirSync(disk);
  pdf(join(disk, "doc.pdf"), "ON THE RUN DISK");
  pdf(join(work, "doc.pdf"), "LOCAL LEFTOVER");
  const effect = TOOLS.pdf_pages.effect;
  const drawn = await effect({ path: "doc.pdf", maxPages: 1, dpi: 50 }, { signal: AbortSignal.timeout(30_000), env: {}, work, workspace: localWorkspace(disk) });
  assert.match(drawn.text, /ON THE RUN DISK/, "the document is the Workspace's");
  assert.ok(existsSync(join(disk, drawn.pages[0].image)), "its page is drawn in the Workspace");
  assert.deepEqual(readdirSync(work), ["doc.pdf"], "nothing is drawn at the work path");
  await assert.rejects(effect({ path: "doc.pdf", maxPages: 1, dpi: 50 }, { signal: AbortSignal.timeout(30_000), env: {}, work }), /no Workspace of its own/);
  assert.deepEqual(readdirSync(work), ["doc.pdf"], "and nothing with no Workspace either");
});

test("the server's own readers of a run's mode on an API-only server's store, with no Archil settings, refuse in words: never a folder of this machine", async (t) => {
  noArchil(t);
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "A" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const data = scratchDir(t, "readers");
  // A local folder of the run's is there (a leftover): an API-only store still never reads it.
  mkdirSync(runFolder(data, "agent-1", "run-1"), { recursive: true });
  const uploads = archilUploads({ store, sealKey: undefined, env: {} });
  await store.settings.put(API_ONLY, said(true));
  await assert.rejects(serverRunWorkspace(store, "run-1", { data, env: {} }), (error) => error.code === "UNAVAILABLE" && /API-only/.test(error.message), "the server's read of a run's folder");
  await assert.rejects(uploads.here(true), (error) => error.code === "unavailable" && /API-only/.test(error.message), "an upload's store");
  await assert.rejects(sourceWorkspace(store, "agent-1", { data, sealKey: undefined, env: {} }), (error) => error.code === "prerequisite" && /API-only/.test(error.message), "a project's placement");
  // A server that is not API-only: each is Mode 1, as before.
  await store.settings.put(API_ONLY, said(false));
  assert.ok(await serverRunWorkspace(store, "run-1", { data, env: {} }), "the run's local folder is read");
  assert.equal(await uploads.here(true), undefined, "uploads on this machine (Mode 1)");
  const placed = await sourceWorkspace(store, "agent-1", { data, sealKey: undefined, env: {} });
  assert.equal(placed.mode, "local");
  await placed.end();
});

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
/** A fal key of the server's own, a stand-in: no request is made with it. */
const FAKE_FAL_KEY = "fake-test-key";

test("the browser and fal refuse where the run's host hands them no Workspace of its own: never a folder at its work path", async (t) => {
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_BROWSER_ENV } = await import("../dist/tools.js");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const work = scratchDir(t, "no-workspace");
  const base = { where: { root: work, work, ref: { id: "run-1" } }, redact: (text) => text, install() {}, onConversation() {}, beforeResume() {}, beforeRelease() {} };
  const browserEnv = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "kernel" }) };
  await assert.rejects(TOOLS.browser.bind({ ...base, env: browserEnv }), /browser: this run has no Workspace of its own/);
  assert.ok((await TOOLS.browser.bind({ ...base, env: browserEnv, workspace: localWorkspace(work) })).tools.length > 0, "with one, it binds");
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    sent.push(String(args[0]));
    throw new Error("no request in this test");
  };
  t.after(() => (globalThis.fetch = realFetch));
  const { tools: [fal] } = await TOOLS.fal.bind({ ...base, env: { FAL_KEY: FAKE_FAL_KEY }, toolSettings: { fal: { models: { "fal-ai/flux/schnell": 0.003 } } } });
  const answer = await fal.execute({ model: "fal-ai/flux/schnell", input: { prompt: "a cat" } }, { callId: "c-1" }, undefined).then((value) => JSON.stringify(value), (error) => String(error?.message ?? error));
  assert.match(answer, /fal: this run has no Workspace of its own/);
  assert.deepEqual(sent, [], "no job is sent");
  assert.deepEqual(readdirSync(work), [], "nothing at the work path");
});

const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const PAGES = { type: "object", required: ["pages"], properties: { pages: { type: "array" } }, additionalProperties: true };
const drawFlow = {
  v: 2, name: "draw",
  schemas: { In: { type: "object", additionalProperties: true }, Pages: PAGES },
  input: { schemaId: "In" },
  output: { schemaId: "Pages", path: "drawn" },
  root: { node: "call", label: "draw", via: "tool", tool: "pdf_pages", args: { path: "doc.pdf", maxPages: 1, dpi: 50 }, out: "Pages", as: "drawn", deadline_s: 120 },
};

/** A workflow run's claim on a runner over `dir`'s SQLite store, its server's start stamp `stamp`: the run's row once it
 *  settles, and the runner's data directory. `documents`, the launch's documents directory. */
async function workflowClaim(t, dir, stamp) {
  const [documents, data] = [join(dir, "documents"), join(dir, "data")];
  mkdirSync(documents);
  pdf(join(documents, "doc.pdf"), "A DOCUMENT");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.settings.put(API_ONLY, stamp);
  await server.agents.create({ id: "agent-1", name: "Draw" }, { id: "rev-1", kind: "workflow", body: { workflow: drawFlow, tools: ["pdf_pages"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "t", place: { mode: "runner" }, max_cost_usd: 1, documents } });
  // No node asks a model: a provider whose every request fails.
  const providerOf = () => ({
    modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-canary-1",
    policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: () => 0, capModel: PRICED, fetch: async () => { throw new Error("no model request in this test"); },
  });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, data, env: {}, providerOf })), name: "runner-a", ...TIMING });
  const from = Date.now();
  for (;;) {
    const row = await server.runs.get("run-1");
    if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) return { row, data, documents };
    if (Date.now() - from > 60_000) assert.fail("the workflow run never settled");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a workflow run's claim on an API-only server's store, with no Archil settings, refuses in words and makes no folder of its own on this machine", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const { row, data, documents } = await workflowClaim(t, scratchDir(t, "workflow-api-only"), said(true));
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary, error: row.error }));
  assert.match(JSON.stringify(row), /API-only/);
  assert.deepEqual(runFolders(data), [], "no local run folder");
  assert.deepEqual(readdirSync(documents), ["doc.pdf"], "nothing drawn into the documents directory");
});

test("a workflow run on a server that is not API-only keeps its own local folder (Mode 1), as before", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const { row, data } = await workflowClaim(t, scratchDir(t, "workflow-mode-1"), said(false));
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary, error: row.error }));
  const folders = runFolders(data);
  assert.equal(folders.length, 1, `its folder: ${JSON.stringify(folders)}`);
  assert.ok(existsSync(join(data, folders[0], "pages")), "its pages are in its own folder");
});

test("a server that serves others and is not API-only, with no Archil settings, starts on local run folders: it warns once, GET /health says so, and a run runs", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const lines = [];
  const server = await serve(t, { publicUrl: "https://runs.example.test", notice: (line) => lines.push(line) });
  assert.equal(lines.filter((line) => WARNING.test(line)).length, 1, `warned once: ${JSON.stringify(lines)}`);
  assert.deepEqual(await server.store.settings.get(API_ONLY), said(false), "its start says it is not API-only");
  const health = await server.api("GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.run_folders, "local", JSON.stringify(health.body));
  const { run_id: runId } = await startRun(server.api, "serves-others", "Hi.");
  await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(runFolders(server.data).filter((folder) => folder.includes(`/runs/${runId}/`)).length, 1, "the run's folder is on the server's disk");
  // Saved Archil settings clear it at the next answer.
  await server.store.settings.put(ARCHIL_SETTINGS_KEY, { region: "aws-us-east-1", s3Url: "https://s3.example.test" });
  assert.equal((await server.api("GET", "/health")).body.run_folders, undefined, "Archil settings saved: no run_folders");
});

test("a server for one owner (loopback, no public URL, not API-only) with no Archil settings runs Mode 1 as before: no warning, nothing on GET /health", { timeout: 120_000 }, async (t) => {
  noArchil(t);
  const lines = [];
  const server = await serve(t, { notice: (line) => lines.push(line) });
  assert.equal(lines.filter((line) => WARNING.test(line)).length, 0, "no warning");
  assert.deepEqual(await server.store.settings.get(API_ONLY), said(false), "its start says it is not API-only");
  assert.equal((await server.api("GET", "/health")).body.run_folders, undefined);
  const { run_id: runId } = await startRun(server.api, "one-owner", "Hi.");
  await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(runFolders(server.data).filter((folder) => folder.includes(`/runs/${runId}/`)).length, 1, "the run's folder is on the server's disk");
});
