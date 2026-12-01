// The hosted case that must keep working: a runner of an API-only server claims a queued run and runs it on the agent's
// Archil workspace (Mode 2). Its own environment holds the Archil settings (region, S3 URL, account key) and no
// AGENTRUN_API_ONLY, as a hosted runner's does: it reads the API-only rule from the store's stamp, which a real API-only
// start wrote (server.ts recordServesOthers), never from its environment. The runner is the runner process's own start
// (main.ts startRunnerProcess), its claim gate the one it wires (disk-free.ts diskFreeGate); only its loop is the test's,
// so the run's model is a script and its disk the Archil fake. On Postgres (the hosted topology: a runner on a disk of
// its own) when AGENTRUN_TEST_PG_URL is set, else on SQLite in the server's data directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { until } from "./runner-support.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { FAUX, startServe, withEnv } from "./support.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { ofStore, startRunnerProcess } = await import("../dist/runner/main.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { ARCHIL_SETTINGS_ENV } = await import("../dist/archil-settings.js");
const { diskFreeRefusal } = await import("../dist/runner/disk-free.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { runFolder, runKey } = await import("../dist/workspace/paths.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");
after(closeOpenSessions);

/** A test seal key, handed to the server and the runner as the launcher hands it: no real one. */
const SEAL = randomBytes(32).toString("base64");
const AGENT = "agent-1";
const RUN = "run-hosted";
const RUNNER = "runner-hosted";
/** The hosted runner's Archil settings: a region serve knows, its S3 URL, and a fake account key. */
const ARCHIL_ENV = {
  [ARCHIL_SETTINGS_ENV.region]: "aws-us-east-1",
  [ARCHIL_SETTINGS_ENV.s3Url]: "https://s3.green.us-east-1.aws.prod.archil.com",
  ARCHIL_API_KEY: "not-a-secret-canary-archil-1",
};
const WRITTEN = "hosted-note.txt";
const scratchDir = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `agentrun-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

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

/** The store as the server opens it, Postgres or SQLite: `open(role)` opens a handle on it. */
async function storeTarget(t, serverData) {
  if (!onPostgres) return { kind: "sqlite", env: {}, open: (role) => openSqliteStore({ dataDir: serverData, role }) };
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  return { kind: "postgres", schema, env: { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema }, open: (role) => openPostgresStore({ url: PG_URL, schema, role }) };
}

test("a hosted runner, with Archil settings and no AGENTRUN_API_ONLY in its environment, claims an API-only server's queued run and runs it on the agent's Archil workspace, never a local run folder", { timeout: 120_000 }, async (t) => {
  const serverData = join(scratchDir(t, "hosted-server"), "agents");
  const target = await storeTarget(t, serverData);
  // The run is queued first, by a server of this build, which then closes.
  {
    const made = await target.open("server");
    try {
      await made.agents.create({ id: AGENT, name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Write the note.", tools: ["read", "write"] } });
      await made.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: "Write the note." }, title: "hosted", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
    } finally {
      await made.close();
    }
  }

  // A real API-only start, its Archil settings in its environment: it starts, and stamps the store.
  withEnv(t, { ...ARCHIL_ENV, ...target.env, AGENTRUN_SEAL_KEY: SEAL }, ["AGENTRUN_API_ONLY", ARCHIL_SETTINGS_ENV.image]);
  const server = await startServe({ data: serverData, port: 0, faux: FAUX, drainTimeout: "1s", apiOnly: true, apiOnlyLocalRunFoldersForTests: false, notice: () => {} });
  t.after(() => server.close());
  const reader = await target.open("runner");
  t.after(() => reader.close());
  assert.deepEqual(await reader.settings.get("server.serves_others"), { v: 1, serves_others: true, api_only: true }, "the API-only start wrote the stamp");

  // The hosted runner: on Postgres a disk of its own, on SQLite the server's data directory. Its environment has the
  // Archil settings and no AGENTRUN_API_ONLY.
  const runnerData = target.kind === "postgres" ? scratchDir(t, "hosted-runner") : serverData;
  const runnerEnv = { PATH: process.env.PATH, AGENTRUN_SEAL_KEY: SEAL, ...ARCHIL_ENV, ...(target.schema ? { AGENTRUN_STORE_SCHEMA: target.schema } : {}) };
  assert.equal("AGENTRUN_API_ONLY" in runnerEnv, false, "the runner's environment has no AGENTRUN_API_ONLY");
  assert.equal(await diskFreeRefusal(reader, runnerData, runnerEnv, target.kind), undefined, `the claim gate lets it claim on ${target.kind}`);

  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const requests = [];
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin([{ call: "write", args: { path: WRITTEN, content: "kept on the agent's workspace" } }, { say: "done" }], requests) };
  const runner = await startRunnerProcess({
    dataDir: runnerData,
    name: RUNNER,
    loops: 1,
    env: runnerEnv,
    ...(target.kind === "postgres" ? { storeUrl: PG_URL } : {}),
    warn: () => {},
    createLoop: ofStore((store, sealKey) => {
      const deps = {
        env: { ...runnerEnv, [FAUX_ENV]: "faux" }, data: runnerData, journal: (claim) => store.journal(claim), store, sealKey,
        routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }),
        makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch },
      };
      return createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) });
    }),
  });
  t.after(() => runner.close());
  assert.equal(runner.store.kind, target.kind, `the runner opened the ${target.kind} store`);

  // It claims the run: not refused, not left queued.
  await until(async () => (await reader.runs.get(RUN))?.runner === RUNNER || (await reader.runs.get(RUN))?.state === "ended", "the hosted runner claims the run", 30_000);
  await until(async () => (await reader.runs.get(RUN))?.state === "ended", "the run ends", 60_000);
  const ended = await reader.runs.get(RUN);
  assert.equal(ended.error ?? null, null, `the run ended without an error: ${JSON.stringify(ended.error)}`);
  // Mode 2: what the run wrote is on the agent's Archil disk, under the run's key, and no local run folder was made.
  assert.ok(disk.files.has(`${runKey(AGENT, RUN)}/${WRITTEN}`), `the file is on the run's Archil disk: ${[...disk.files.keys()].join(", ")}`);
  assert.equal(existsSync(runFolder(runnerData, AGENT, RUN)), false, "no local run folder for the run");
  assert.deepEqual(runFolders(runnerData), [], "no local run folder at all on the runner's disk");
  assert.ok(requests.length >= 2, "the model was asked again after the write");
});
