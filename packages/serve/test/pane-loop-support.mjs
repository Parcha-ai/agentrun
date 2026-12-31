// What the pane suites (pane-loop.test.mjs, pane-loop-tools.test.mjs, pane-loop-layers.test.mjs) share: a pane run on
// the real runner and store (paneRun; openLayersPane puts one on a workspace disk), with a stand-in app-server (fixtures/fake-codex-app-server.mjs) and a stand-in
// sandbox: a computer client whose processes run on this machine. Nothing is rented or downloaded. It loads pane-loop.js
// with its activity clock observed (workStarted), so a suite imports this before it imports pane-loop.js itself.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { onPostgres } from "./store-target.mjs";

// Observe work starting even while other work is alive, so a receipt can wait for the next admission in the retry test.
const paneLoopUrl = new URL("../dist/runner/pane-loop.js", import.meta.url).href;
const clockUrl = new URL("../dist/runner/activity-clock.js", import.meta.url).href;
export const workStarted = "agentrun.test.pane.workStarted";
const observedClock = `data:text/javascript,${encodeURIComponent(`
  import { channel } from "node:diagnostics_channel";
  import { activityClock as create } from ${JSON.stringify(clockUrl)};
  export function activityClock(...args) {
    const clock = create(...args);
    return { ...clock, work: { ...clock.work, start() { clock.work.start(); channel(${JSON.stringify(workStarted)}).publish(); } } };
  }
`)}`;
const clockHook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === paneLoopUrl && specifier === "./activity-clock.js") return { url: observedClock, shortCircuit: true };
    return next(specifier, context);
  },
});
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { createPaneLoop, ROLLOUT } = await import("../dist/runner/pane-loop.js");
clockHook.deregister();
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { raw } = await import("./store-target.mjs");
const { SECRET_GRANTS_KEY } = await import("../dist/onepassword/grants.js");
const { localFolderOf } = await import("../dist/workspace/local.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
const { computeMeter } = await import("../dist/compute-cost.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { sealColumn, sealedAt, sealRunLaunch } = await import("../dist/store/seal.js");
const { archilControlFetch } = await import("./archil-control-fake.mjs");

export const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
export const FAKE_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
export const EXEC_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-exec-server.mjs", import.meta.url));
export const SEAL_KEY = Buffer.alloc(32, 7);
export const RUN = "run-pane";

// The folders go once every row has ended. A row's hooks run in the order they were made, so a folder removed by the row that
// made it went while the row's runner still wrote there, and the hook that failed kept the ones after it from stopping the runner.
const folders = [];
after(() => { for (const dir of folders) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
export const scratch = (_t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  folders.push(dir);
  return dir;
};
export const until = async (done, what, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// The broad pane suites are SQLite-only. `storeTest` is for the focused store-contract cases that also run in the
// Postgres shard through store-target.mjs.
export const test = (name, options, run) =>
  typeof options === "function"
    ? nodeTest(name, { skip: onPostgres ? "the broad pane suite is SQLite-only" : false }, options)
    : nodeTest(name, { ...options, skip: onPostgres ? "the broad pane suite is SQLite-only" : options.skip }, run);
export const storeTest = nodeTest;

/** A sandbox's computer client whose processes run here (process.* and exec.run as the computer protocol has them).
 *  `releaseWaits`: each release, once begun (counted in `releasing`), ends when that promise does, as a vendor's delete
 *  that takes its time (Archil's, about 30 s). `intervals`: each sandbox's interval written as the claim's provider
 *  writes it (computer-intervals.ts): opened at its create, ended when its delete answers ok, at the release's end. */
function localSandbox({ releaseWaits, intervals, metered = false, every, copyLost } = {}) {
  const procs = new Map();
  let next = 0;
  const made = { count: 0, releasing: 0, released: 0, started: [], startNow: [], waitsForOlder: [], workspaces: [], settings: [], lost: [], last: [] };
  const client = {
    async call(method, params) {
      if (method === "process.start") {
        const id = `p${++next}`;
        made.started.push(params.argv.slice(1).join(" "));
        const child = spawn(process.execPath, [EXEC_SERVER], { stdio: ["pipe", "pipe", "ignore"] });
        const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
        const wakeAll = () => p.waiters.splice(0).forEach((w) => w());
        child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wakeAll()));
        child.on("exit", () => ((p.exited = true), wakeAll()));
        procs.set(id, p);
        return { ok: true, value: { id } };
      }
      const p = procs.get(params?.id);
      if (method === "process.write") return p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
      if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
      if (method === "process.read") {
        if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
        const data = p.out.subarray(params.offset);
        return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
      }
      if (method === "exec.run") return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
      return { ok: false, error: { code: "unknown_method", method } };
    },
  };
  const computerForClaim = async (_claim, _store, deps) => {
    made.count += 1;
    // The ledger the pane hands for its sandbox's time (computer-for-claim.ts deps.compute), kept for the test to read.
    made.compute = deps.compute;
    // How the pane asked for it: a sandbox not started now is made at the run's first tool call of it
    // (computer-for-claim.ts lazyLaunch), and a pane's commands come from its Codex session, never from a tool call.
    made.startNow.push(deps.startNow === true);
    made.waitsForOlder.push(deps.waitsForOlder);
    // The folder the sandbox mounts.
    made.workspaces.push(localFolderOf(deps.workspace));
    // The provider settings it was made with (Archil's region among them in Mode 2).
    made.settings.push(deps.settings);
    // `copyLost`: the release gave up its own last copy of the folder (synced-folder.ts releaseCopy), once `until` settles.
    // What the claim tells when its provider is found to have lost the sandbox (computer-for-claim.ts onLost).
    made.lost.push(deps.onLost);
    // Whether what the claim holds (its Archil keys, its signal) was still held when the sandbox was let go.
    const id = `box-${made.count}`;
    const figures = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
    await intervals?.opened("archil", id, RUN, "sandbox", figures);
    // `metered`: its time metered as computer-for-claim.ts meters a computer it makes, on the ledger the pane handed.
    const meter = metered && deps.compute ? computeMeter({ env: deps.compute.env, ledger: deps.compute.ledger, runId: RUN, ...(intervals ? { booked: intervals.booked, owed: intervals.owed } : {}), ...(every ? { every } : {}) }) : undefined;
    meter?.start("archil", id, figures);
    return { computer: { kind: "sandbox", computer: { client } }, ...(meter ? { settle: () => meter.stopAll() } : {}), release: async () => { made.releasing += 1; made.last.push(deps.releaseCopy.last()); if (copyLost) { await copyLost.until; deps.releaseCopy.held(copyLost.held); await Promise.resolve(deps.onCopyLost({ code: "timeout", late: true }, "daytona", copyLost.waitedMs)).catch((error) => (made.noteFailed = error)); } await releaseWaits; await meter?.stop("archil", id); await intervals?.ended("archil", id); made.released += 1; made.heldAtRelease = !deps.signal.aborted; for (const p of procs.values()) p.child.kill("SIGKILL"); } };
  };
  return { computerForClaim, made };
}

/** A pane run on the real store, its runner started over createPaneLoop. The model is a loopback Responses gateway. */
export async function paneRun(t, { idleMs = 60_000, mirrorMs = 50, turnSettleMs, layerMs, primeMs, launched = {}, hosted = {}, setup, workspace, journalOf = (journal) => journal, storeOpen = openSqliteStore, instructions = "Code.", revised, ownProcesses = false, isolation, hostEnv = {}, answer, chargedBy, outputCeiling = 4096, releaseWaits, intervals = false, metered = false, every, started, unheard = false, handed, copyLost } = {}) {
  const dir = started?.data ?? scratch(t, "pane-run");
  const server = started?.store ?? await storeOpen({ dataDir: dir, role: "server" });
  const store = await storeOpen({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await store.close().catch(() => {});
    if (!started) await server.close().catch(() => {});
  });
  // A run started through the public API has its own revision, launch and seal in this same store.
  if (!started) {
    // `revised(server)`: what the test's revision adds to the body, and its MCP pin (a save's), made on the server's store.
    const { body: more = {}, ...pinned } = revised ? await revised(server, dir) : {};
    // `workspace`: the agent is a workspace's, so its runs are in that workspace (Runs.workspace).
    await server.agents.create({ id: "agent-1", name: "Pane", ...(workspace !== undefined ? { workspace } : {}) }, { id: "rev-1", kind: "agentic", body: { instructions, computer: { kind: "sandbox", provider: "e2b" }, ...more }, ...pinned });
    const launch = { input: { content: "" }, title: "pane", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4-mini" }, pane: "codex", ...launched };
    // `handed`: the secrets its start was handed (a run's own 1Password token), sealed in its launch as the server seals them.
    await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch, ...(handed ? { sealed: sealRunLaunch(SEAL_KEY, RUN, handed) } : {}) });
  }
  // What the server keeps before the claim (a Mode 2 server's Archil settings and key; a launch hook beside it).
  await setup?.(server, dir);

  const requests = [];
  const gw = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    // Only the Responses requests count: something else on the machine may probe a new loopback port.
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return void res.writeHead(404).end();
    requests.push(`${req.method} ${req.url} ${body.length}`);
    // `answer(res, n)`: the test's own answer to the n-th request instead of the whole one below (false: the whole one).
    if (answer && (await answer(res, requests.length)) !== false) return;
    const events = [
      { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  const origin = `http://127.0.0.1:${gw.address().port}`;
  const route = { provider: { api: "openai-responses", origin, credential: async () => "not-a-secret" }, model: "gpt-5.4-mini", ...(chargedBy && { chargedBy }), outputCeiling, cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 }, price: (_model, usage) => (usage.input * 1 + usage.output * 4) / 1e6 };

  const sandbox = localSandbox({ ...(copyLost ? { copyLost } : {}), releaseWaits, metered, every, ...(intervals ? { intervals: intervalWrites(store) } : {}) });
  const logged = [];
  const host = {
    serverFacts: () => ({ host: "127.0.0.1" }),
    // The model's gateway: Codex's wire sends the run's model there (paneModel), priced by the route (routeOf).
    env: { PATH: process.env.PATH, AGENT_MODEL_BASE_URL: origin, ...hostEnv },
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => route,
    computerForClaim: sandbox.computerForClaim,
    computerDeps: {},
    log: (line) => logged.push(line),
    paneTimes: { idleMs, mirrorMs, ...(turnSettleMs !== undefined ? { turnSettleMs } : {}), ...(layerMs !== undefined ? { layerMs } : {}), ...(primeMs !== undefined ? { primeMs } : {}) },
    paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex", jail: FAKE_JAIL },
    ...hosted,
  };
  // The store the runner claims through: each claim's journal as `journalOf` hands it (the pane writes its entries there).
  // `unheard`: the runner hears no command written (a store in another process) and its command poll's tick never comes, so
  // a row sent is handed on by no delivery: only a read of the close's own finds it.
  const watched = (target) => (listen) => target.watchCommands((event) => (unheard && event.what === "written" ? undefined : listen(event)));
  const claimed = new Proxy(store, { get: (target, key) => (key === "journal" ? (claim) => journalOf(target.journal(claim)) : key === "watchCommands" ? watched(target) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const runnerOf = (name, deps) => {
    const one = startRunner({
      store: claimed, name, leaseMs: 30_000, stopMarginMs: 5_000, ...(unheard ? { commandPollMs: 600_000 } : {}),
      // `ownProcesses`: claimed as a server's runner claims (run-child-host.ts childLoops), where each run that does not stay
      // in its runner is a process of its own; else the pane loop alone, in this process.
      createLoop: ownProcesses || isolation
        ? childLoops({ deps, isolation: isolation ?? { kind: "process", why: "a test's runner" }, log: host.log })
        : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => (given.pane ? createPaneLoop(given, deps) : undefined) }),
    });
    t.after(() => one.close().catch(() => {}));
    return one;
  };
  const runner = runnerOf("runner-a", host);
  // `another(hosted)`: a second runner over the same store, its host as `hosted` changes it.
  const another = (more = {}) => runnerOf("runner-b", { ...host, ...more });
  const entries = async () => (await journalEntries(server.readJournal(started?.runId ?? RUN), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  return { server, store, sandbox, logged, requests, entries, runner, another, dir };
}

/** An open-egress pane on its workspace's disk, desk/AGENTS.md written first, parking after 1.5 s idle; `told()`: what each
 *  of its CLI's starts was told, in order. */
export async function openLayersPane(t, disk, desk, { grants, noDisk = false, ...extra } = {}) {
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  // `desk` undefined: desk/ holds a file, but no AGENTS.md or CLAUDE.md.
  await disk.putObject(desk === undefined ? "desk/notes.md" : "desk/AGENTS.md", Buffer.from(desk ?? "Notes, not instructions."));
  const control = archilControlFetch();
  // `noDisk`: the pane starts on no workspace disk (no Archil settings); `diskNow(server)` makes it one later.
  const diskNow = async (server) => {
    await saveArchilSettings(server, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
    await server.settings.put(workspaceDiskKey(null), { diskId: disk.id });
  };
  const setup = async (server) => {
    if (!noDisk) await diskNow(server);
    if (grants) await server.settings.put(SECRET_GRANTS_KEY, { grants });
  };
  const run = await paneRun(t, { setup, idleMs: 1_500, turnSettleMs: 100, launched: { egress: "open" }, hosted: { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } }, ...extra });
  const told = async () => (await run.entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined).map((line) => line.instructions);
  // The run's self-closed Sessions, as the store counts them for its budget (Claim.selfCloses: cut retry, no death, no fault).
  const selfCloses = async () => {
    const db = await raw(join(run.dir, "store.sqlite"), { timeout: 30_000 });
    try {
      return Number((await db.get("SELECT count(*) AS n FROM run_attempts WHERE run_id = ? AND cut = 'retry' AND died IS NULL AND fault IS NULL", RUN)).n);
    } finally {
      await db.close();
    }
  };
  return { ...run, told, selfCloses, diskNow: () => diskNow(run.server), said: () => run.logged.join("\n") };
}
