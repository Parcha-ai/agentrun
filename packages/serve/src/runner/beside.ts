// A runner beside a server on the same data directory: the CLI start's server-and-runner, the `runner` subcommand and
// the template eval's in-process server (template-eval.ts), which would otherwise leave every run it starts queued.
import { tmpdir } from "node:os";
import { maxRunsOf } from "../host.js";
import { errLine, flushLines, type LineLevel, LINES_FLUSH_MS, outLine, runnerLine } from "../line-out.js";
import { outputsWritten } from "./output-lines.js";
import { durationMs } from "../print.js";
import { RUNNER_LOOPS, RUNNER_RENEWAL_BOUND_MS, type RunnerEvent, runnerCloseBoundMs } from "./runner.js";
import { paneSectionSources } from "./pane-instructions.js";

/** The runner's own lines on stderr, in its name: off the event loop when stderr is a file (line-out.ts). `run`: the run
 *  a line is of, its record in the run's trace (runnerLine). */
const runnerLog = (line: string, run?: string): void => runnerLine(line, run);

/** How long a busy run may finish its turn when the server stops, unless --drain-timeout says (cli.ts). */
export const DRAIN_TIMEOUT = "30s";

/** The runner beside a server holds what the server's own flags say (cli.ts): at most --max-runs runs at once (the same
 *  number maxRunsOf gives the capabilities' max_concurrent_runs: AGENTRUN_MAX_RUNS, else as many pi runs as this host's
 *  memory holds), and on its close lets each held run finish its turn for up to --drain-timeout (default DRAIN_TIMEOUT)
 *  before it stops the rest to resume. The server has checked both by the time this reads them (startServe). */
export function besideRunnerOptions(serve: { maxRuns?: number; drainTimeout?: string }, env: NodeJS.ProcessEnv): { loops: number; loopsTold: boolean; drainMs: number } {
  const drainTimeout = serve.drainTimeout ?? DRAIN_TIMEOUT;
  const drainMs = durationMs(drainTimeout);
  if (drainMs === undefined) throw new Error(`the drain timeout ${drainTimeout} is not a duration such as 8s`);
  // `loopsTold`: the number was given (--max-runs, AGENTRUN_MAX_RUNS), not the host's memory's count.
  return { loops: maxRunsOf(env, serve.maxRuns), loopsTold: serve.maxRuns !== undefined || Boolean(env.AGENTRUN_MAX_RUNS), drainMs };
}

/** What the CLI's stop waits on (stop-signals.ts StopDeps.stopping) with a runner beside the server: the server's runs
 *  and the runs the runner holds, and the longer of the server's bound and the runner's whole close (its drain, then
 *  the stop of the loops left, or a release's window from the close's start: runnerCloseBoundMs), so the stop's deadline
 *  never cuts a run's end and release short. The runner's ChatGPT renewals stop RUNNER_RENEWALS_SERVED_MS into the close
 *  at the latest, and drain for the window the close hands from then (stopRenewals for renewalDrainFor: at most
 *  RENEWAL_DRAIN_MS), so the bound is also at least RUNNER_RENEWAL_BOUND_MS: with a short drain, a renewal may outlast
 *  the close. */
export function besideStopping(server: { runs: number; boundMs: number }, held: number, drainMs: number): { runs: number; boundMs: number } {
  return { runs: server.runs + held, boundMs: Math.max(server.boundMs, runnerCloseBoundMs(drainMs), RUNNER_RENEWAL_BOUND_MS) };
}

/** A runner beside the server on the same data directory (the CLI start's server-and-runner, and the `runner` subcommand):
 *  its own store handle (role runner), and the runner's dispatch (dispatch.ts) for each claimed run — pi on the kernel's
 *  adapter loop, a learning run on the learning loop. `env`: the runs' environment (runEnv of this process's, unless a
 *  caller hands its own: the template eval's in-process server, its faux's). `loops` and `drainMs`: the runner's
 *  (RunnerOptions), the CLI start's from the server's flags (besideRunnerOptions). `janitor`: run the computer janitor
 *  too (workspace/computer-janitor.ts), as the CLI's start asks. `hub`: the server's AttachHub (Serve.attachHub), which
 *  holds each paired computer's socket in this process, so a run here takes one; with it `beside`, the name and
 *  incarnation the server gave this runner (Serve.beside), which it runs under and its run's route of a paired box names
 *  (dial-relay.ts pairedRelayOn over the server's hub), so a runner apart's take for another run is refused while the
 *  hold lasts and the server keeps the box in its hub. `dial`: the server's (Serve.dial), which
 *  a remote provider's create takes, so a machine that dials the server lands in this process's hub. Returns the runner
 *  and a close() that stops both and closes its store. `loopsTold`: `loops` was given (besideRunnerOptions), so on uid
 *  isolation a number past the helper's slots is refused rather than cut. `gaugeEveryMs`: how often its gauge line is said
 *  (a test's; RUNNER_GAUGE_EVERY_MS by default). `stdoutReport`: this process's stdout is its caller's report (the template
 *  eval's), so its close writes no note of its own there (line-out.ts flushLines). */
export async function runnerBeside(dataDir: string, { loops, loopsTold, drainMs, env, janitor, ownProcesses, hub, beside, dial, mcpLoopback, mcpOwn, serverFacts, ollamaHost, evalFakes, harnessInstall, onLine, onRunEnded, readMemory, gaugeEveryMs, stdoutReport }: { loops?: number; loopsTold?: boolean; drainMs?: number; env?: NodeJS.ProcessEnv; ollamaHost?: string; janitor?: boolean; ownProcesses?: boolean; hub?: import("@parcha/agentrun-computer").AttachHub; beside?: { readonly runner: string; readonly incarnation: string }; dial?: import("@parcha/agentrun-computer").HostedDial; mcpLoopback?: boolean; mcpOwn?: readonly string[]; serverFacts?: import("./adapter-run-spec.js").AdapterSpecDeps["serverFacts"]; evalFakes?: (agentId: string) => import("./adapter-run-spec.js").EvalFakes | undefined; harnessInstall?: import("../harness-install.js").HarnessInstaller; onLine?: (line: string, level: LineLevel | null, run?: string) => void; onRunEnded?: (status: string) => void; readMemory?: () => import("./memory-pressure.js").ContainerMemory | undefined; gaugeEveryMs?: number; stdoutReport?: boolean } = {}): Promise<{ runner: Awaited<ReturnType<typeof import("./runner.js")["startRunner"]>>; close: () => Promise<void> }> {
  // A paired box in the server's hub is held under a route naming this runner, which the server must know: never one
  // without the other.
  if (hub !== undefined && beside === undefined) throw new Error("a runner beside a server takes the server's hub with the name and incarnation the server gave it (Serve.beside)");
  const { runnerName, startRunner } = await import("./runner.js");
  const { dispatchRunner } = await import("./harness-loops.js");
  const { routeOf } = await import("./model-route.js");
  const { keyRefusalsWriter } = await import("../key-refusals.js");
  const { openRunnerStore, runEnv, runnerComputers, troubleLine } = await import("./main.js");
  // The server's store, the runner's one way in (main.ts openRunnerStore, store/open.ts): Postgres when this process's
  // AGENTRUN_STORE_URL secret names one, else SQLite in the data directory; a schema it does not know is RunnerRefused.
  const { store } = await openRunnerStore(dataDir, process.env, runnerLog, undefined);
  // The server's seal key (seal-key.ts), booted the one way and checked against the store: the one handed over (read
  // through secrets.js, which moves it out of the environment as it loads), else the one in the data directory. A runner
  // never starts without it, nor with a key that is not the store's: it seals the live-viewer tokens, and there is no
  // stand-in key.
  const { bootSealKey } = await import("../seal-key.js");
  let seal: Awaited<ReturnType<typeof bootSealKey>>;
  try {
    seal = await bootSealKey(store, dataDir, { role: "runner" });
  } catch (error) {
    await store.close();
    throw error;
  }
  // The beside-runner sees the server's environment as a separate runner would (runEnv, not withoutFaux): so an API run on
  // a --faux server reaches the faux gateway and its computers. The run's claim-time computer is composed once, the one way
  // (main.ts runnerComputers, a desktop's or a phone's live view with it), from that same environment; a Docker computer's
  // mounts by where this process's Docker has the data directory (box-paths.ts), read once.
  // `ollamaHost`: the Ollama the server beside it asks (Serve.ollamaHost), the default address on one owner's own machine
  // that names none, so its runs ask the same one; a runner in its own process asks the one its environment names alone.
  const runs = env ?? runEnv(process.env);
  if (ollamaHost && !runs.OLLAMA_HOST?.trim()) runs.OLLAMA_HOST = ollamaHost;
  const { dockerPathsForRuns } = await import("../box-paths.js");
  const { hostAddressesOnce } = await import("../docker-host-addresses.js");
  const { PROVIDERS } = await import("@parcha/agentrun-computer");
  const { hostCommandRefusals } = await import("../computers.js");
  // A paired box is brought and let go over the server's hub as a runner apart's is over its own (dial-relay.ts
  // pairedRelayOn): its run's claim takes the box's route under this runner's name and incarnation, a cancel mid-bring
  // or the run's release (its loop's finally, a cancel or a throw included) drops it, and a sweep drops one whose hold
  // ended without either.
  const paired = hub && beside ? (await import("../dial-relay.js")).pairedRelayOn({ store, hub, runner: beside.runner, incarnation: beside.incarnation, log: runnerLog }) : undefined;
  const computers = runnerComputers(store, runs, seal.key, { data: dataDir, dockerPaths: () => dockerPathsForRuns(runs, dataDir), hostAddresses: () => hostAddressesOnce(runs), hostWhy: hostCommandRefusals(PROVIDERS, process.env.PATH), ...(paired ? { pairedRelay: paired.paired } : {}), ...(dial ? { dial } : {}), ...(serverFacts ? { serverFacts } : {}), runner: beside?.runner ?? runnerName() });
  // `mcpLoopback`: the server beside it is a local install (Serve.localInstall), so its runs may reach an MCP server on
  // loopback; a runner in its own process does only as its own environment says (main.ts runnerLoopback). `mcpOwn`: that server's own addresses (Serve.own), whose ports a run's
  // loopback read never goes to. A run's log lines (a sweep that failed) go to
  // stderr with the runner's other lines. `evalFakes`: the template eval's fakes (EvalFakes: a case's web, now, monid,
  // email and files), by the agent each of its runs is of; only the eval, in its own process, hands them. `harnessInstall`: what a
  // claim's first-use install installs with (the eval's sharedInstaller, which the server beside it takes too).
  // `serverFacts`: what the server beside it knows of whom it serves now (Serve.serverFacts, its own options and what it
  // is bound to); with this runner's own AGENTRUN_SERVE_HARNESSES, they decide the harnesses its claims take, and none
  // given counts as serving others (harness-allow.ts, harness-loops.ts refuseHarnessOff). Where they say it serves
  // others, and where none were given, claude-agent's skills are handed no Skill arguments (claude-skill-args.ts).
  const { installForClaim } = await import("../harness-install.js");
  const deps = { env: runs, data: dataDir, journal: (claim: Parameters<typeof store.journal>[0]) => store.journal(claim), store, sealKey: seal.key, routeOf, computerForClaim: computers.computerForClaim, computerDeps: computers.computerDeps, instructionSections: paneSectionSources(store.settings), ...(mcpLoopback ? { mcpLoopback: true } : {}), ...(mcpOwn ? { mcpOwn } : {}), ...(serverFacts ? { serverFacts } : {}), ...(evalFakes ? { evalFakes } : {}), ...(harnessInstall ? { installForClaim: ((entry, dir, pins, given) => installForClaim(entry, dir, pins, { ...given, install: harnessInstall })) satisfies typeof installForClaim } : {}), log: runnerLog,
    // What a run's provider said of the server's own model key, kept for Settings (key-refusals.ts).
    keyHeardFor: (runId: string) => keyRefusalsWriter(store, runs, runId, runnerLog) };
  // `ownProcesses`: each run a process of its own (run-child-host.ts), as a user of its own where the image's helper can
  // switch, as the CLI's start runs them; a helper that cannot is refused in words naming the setting. The template eval's
  // runner (its fakes are functions of this process) runs its runs in this one.
  let isolation: import("./run-child-host.js").RunIsolation | undefined;
  let held = loops;
  if (ownProcesses && !evalFakes && !harnessInstall) {
    const { isolationLoops, runIsolationOf } = await import("./run-child-host.js");
    try {
      isolation = await runIsolationOf(process.env, loopsTold ? loops : undefined, deps.log);
    } catch (error) {
      paired?.stop();
      await store.close();
      seal.release();
      throw error;
    }
    if (loops !== undefined && isolation.kind === "uid" && loops > isolation.slots) deps.log(`each run runs as a user of its own, and the helper reaches ${isolation.slots} slots from slot ${isolation.first}: this runner holds at most ${isolation.slots} runs at once`);
    if (loops !== undefined) held = isolationLoops(isolation, loops);
    else if (isolation.kind === "uid") held = isolation.slots;
  }
  const { childLoops } = await import("./run-child-host.js");
  const createLoop = isolation ? childLoops({ deps, isolation, log: deps.log }) : dispatchRunner(deps);
  // It claims by the host's memory as well as by --max-runs (memory-claim.ts): a heavy harness's run waits queued for room,
  // each run's own process weighed with it.
  const { runnerMemory, runProcessMib } = await import("./memory-claim.js");
  // Before it claims: the scratch folders of runs that ended after their runner died (scratch-sweep.ts).
  const { sweepEndedScratch } = await import("./scratch-sweep.js");
  await sweepEndedScratch(store, dataDir, { log: runnerLog });
  // And the folders under this machine's temporary folder that workflow runs which ended left (runner/workflow-temp.ts).
  const { sweepEndedWorkflowTemp } = await import("./workflow-temp.js");
  await sweepEndedWorkflowTemp(store, tmpdir(), { log: runnerLog });
  // The seed of Codex's state databases, made once for the binary its Codex runs load (adapters.ts startCodexStateSeed).
  // For runs of a uid of their own, on disk beside its claims: a Codex run claimed before it is made starts without it. For
  // runs in processes of this runner's own user, held in memory and made before its first claim (waited for at most
  // CODEX_SEED_WAIT_MS), as a run of that user could write any seed on disk. None for runs in this process.
  const seeding = (await import("../adapters.js")).startCodexStateSeed(dataDir, runs, runnerLog, isolation ? { runsAs: isolation.kind } : {});
  if (isolation?.kind === "process") await seeding.ready();
  // Its run start and end lines go where the server's lines do (print.ts runLine), the one stdout; `onLine` is where a
  // launcher in this process (a test) reads them instead. A claim it lost and an error (a renew or a stop that failed)
  // are said in its name as the runner subcommand says them (main.ts troubleLine: a lost claim on stdout, an error on
  // stderr), so a lapse of its claims shows its cause.
  const { runLine } = await import("../print.js");
  const { gaugeWriter, metricLine, startRunnerGauge } = await import("./runner-metrics.js");
  const name = beside?.runner ?? runnerName();
  // Said on the data folder before it claims: whether its runs on Claude Code's login stay in this process, its CLI on
  // the login's folder (claude-login-token.ts sayLoginRunner), for a runner whose runs are users of their own to read.
  const { sayLoginRunner } = await import("../claude-login-token.js");
  sayLoginRunner(dataDir, name, isolation?.kind === "uid" ? "uid" : "process");
  const said = (event: RunnerEvent) => {
    // Each a log record too (line-out.ts), at its level (besideLines), in its run's trace when it is of one; `onLine`
    // (a launcher in this process: template-eval.ts hands errLine) takes the same level and run.
    for (const { line, error, level, run } of besideLines(name, event, { metricLine, troubleLine, runLine })) {
      if (onLine) onLine(line, level, run);
      else if (error) errLine(line, level, run);
      else outLine(line, level, run);
    }
    // The server's anonymous counts (telemetry.ts) hear a run's end: its state alone, never which run or agent.
    if (event.type === "ended") onRunEnded?.(event.status);
  };
  // A run's end lets go of what its earlier claims' computers left, with the same computers (run-end-computers.ts), as the
  // runner below, whose incarnation is read once it started.
  const { runEndComputers } = await import("../workspace/run-end-computers.js");
  const { projectRunEnded } = await import("../source-sync/checkpoints.js");
  const { runCensus } = await import("../run-census.js");
  // And a workflow run's own folder under this machine's temporary folder (runner/workflow-temp.ts).
  const { removingWorkflowTemp } = await import("./workflow-temp.js");
  const runEnded = removingWorkflowTemp(tmpdir(), projectRunEnded(store, runEndComputers({ store, computers: computers.computerDeps, log: runnerLog, env: runs, sealKey: seal.key, self: () => (runner.incarnation ? { runner: name, incarnation: runner.incarnation } : undefined) })));
  // Its container's memory (memory-pressure.ts), as the runner subcommand reads it: from 85% of its limit it pauses its
  // claims until it is below 80%, and the runs queued wait; on its gauge line. `readMemory`: a test's. Its claims hold
  // back the weight of each run still starting against what the container holds (claimReserve), as the runner's do.
  const { claimReserve, containerMemory, memoryEventFiles, memoryGate, oomKillTeller, startMemoryEnder } = await import("./memory-pressure.js");
  const { endCheckApart } = await import("../workspace/checks-apart.js");
  const memoryOf = readMemory ?? (() => containerMemory());
  const memory = { ...runnerMemory(store, undefined, runs, isolation ? runProcessMib() : 0), ...claimReserve({ read: memoryOf }) };
  // Read at each claim, as the other facts are. While they can't be read a run gets no further than its claim and is claimed
  // again with pauses; here they count as those of a server that offers no shared place.
  const livePlaces = (): boolean => {
    try {
      return serverFacts?.()?.livePlaces === true;
    } catch {
      return false;
    }
  };
  const runner = startRunner({ store, name, sealKey: seal.key, usageEnv: runs, ...(beside ? { incarnation: beside.incarnation } : {}), ...(isolation ? { runsAs: isolation.kind } : {}), claimPause: memoryGate(memoryOf), createLoop, livePlaces, census: runCensus(store, { data: dataDir, sealKey: seal.key, env: runs }), memory, onEvent: said, runEnded, ...(held !== undefined ? { loops: held } : {}), ...(drainMs !== undefined ? { drainMs } : {}) });
  // The computer janitor over the same computers, when the start asks for it: never under --faux. Its lines are the
  // runner's, on stderr (a stderr whose reader closed loses them, never the process: cli.ts).
  const { startJanitor } = await import("../workspace/computer-janitor.js");
  // As the runner beside it (its name and its presence's incarnation): a kept computer pinned to another runner still
  // there is that runner's to end (computer-kept.ts sweepKept). The seal key is the claims' too: it opens the Archil key a
  // kept computer's mount credential is removed with.
  const swept = janitor ? startJanitor({ store, computers: computers.computerDeps, env: runs, sealKey: seal.key, log: runnerLog, ...(runner.incarnation ? { self: { runner: name, incarnation: runner.incarnation } } : {}) }) : undefined;
  // Its close waits for any first-use install its claims let go of to stop (its npm ended) before it lets go of the data.
  const { claimInstallsStopped } = await import("../harness-install.js");
  // The janitor's sweep is cut and waited for on a bound of its own, beside the runner's close, never before it.
  // Its gauge (runner-metrics.ts): the runs it holds of its loops, and the process's memory (the server's with it), every
  // minute until its close.
  // At 92% of that limit it ends the run whose processes hold the most, one at a time (memory-pressure.ts memoryEnder):
  // read every 250 ms, and at once on the kernel's memory.events; each OOM kill said (runner_oom_kill).
  const ender = startMemoryEnder({
    read: memoryOf,
    before: endCheckApart,
    runs: () => runner.endable(),
    write: (line) => (onLine ? onLine(line, null) : outLine(line, null)),
    runner: name,
    ...(readMemory ? {} : { events: memoryEventFiles() }),
    onRead: oomKillTeller({ runner: name, read: memoryOf, write: (line) => (onLine ? onLine(line, "warn") : outLine(line, "warn")) }),
  });
  const gauge = startRunnerGauge({ runner: name, held: () => runner.held().length, slots: held ?? RUNNER_LOOPS, write: gaugeWriter(onLine), memory: memoryOf, memoryEnds: ender.ends, ...(gaugeEveryMs === undefined ? {} : { everyMs: gaugeEveryMs }) });
  // Its close stops the ChatGPT renewals its claims' readers make on its store once the close tells it
  // (RUNNER_RENEWALS_SERVED_MS in, or the drain's end if sooner: a run the drain lets finish may need one), and drains
  // the ones out, within the window the close hands, before the store closes: a refresh token OpenAI spent leaves its
  // new pair saved (chatgpt-plan.ts stopRenewals, renewalDrainFor).
  const { closeStoreAfter, renewalDrainFor, stopRenewals } = await import("../chatgpt-plan.js");
  return {
    runner,
    close: async () => {
      ender.stop();
      gauge.stop();
      let renewalsStopped: Promise<void> | undefined;
      const stopRenewing = (by?: number) => (renewalsStopped ??= stopRenewals(store, renewalDrainFor(by)));
      // The renewals' drain and the store's close run whatever the steps before them throw (closeStoreAfter).
      await closeStoreAfter(async () => {
        // A seed's make under way is killed and waited for beside them: nothing of it outlives the runner.
        await Promise.all([swept?.close(), runner.close(stopRenewing), seeding.stop()]);
        paired?.stop();
        await claimInstallsStopped();
      }, () => stopRenewing(), store);
      seal.release();
      // A run's output still being read is written first, within LINES_FLUSH_MS (output-lines.ts outputsWritten).
      await outputsWritten(LINES_FLUSH_MS);
      // Its last lines out before its caller goes on (or exits): within LINES_FLUSH_MS, the rest on the process's exit.
      // A stdout that is its caller's report (the template eval's) is never given the close's note.
      await flushLines(LINES_FLUSH_MS, stdoutReport ? { keepOff: [1] } : {});
    },
  };
}

/** The lines runner `name` beside a server says for `event`, in order, each with whether it goes to stderr (`error`), its
 *  log record's level and the event's run (main.ts eventRun): its metric line (runner-metrics.ts metricLine: a claim, a
 *  hand-back by cause, a lost claim, the drain), then its trouble (main.ts troubleLine: a lost claim or a refusal at
 *  `warn`, an error at `error`) or else its run's start or end (print.ts runLine). A lost claim says both its metric and
 *  its trouble. The three are handed in, as runnerBeside imports them on its start. */
/** The run an event of a runner is of, when it is of one: a claim's, a lost claim's, an error's while it held one. */
export const eventRun = (event: RunnerEvent): string | undefined => (event.type === "claimed" ? event.claim.runId : "runId" in event ? event.runId : undefined);

/** A line of a runner beside a server: its text, whether it goes to stderr, its log record's level, and its run. */
export interface BesideLine {
  readonly line: string;
  readonly error: boolean;
  readonly level: LineLevel;
  readonly run?: string;
}

export function besideLines(name: string, event: RunnerEvent, say: { metricLine: (name: string, event: RunnerEvent) => string | undefined; troubleLine: (name: string, event: RunnerEvent) => string | undefined; runLine: (event: RunnerEvent) => string | undefined }): BesideLine[] {
  const run = eventRun(event);
  const lines: BesideLine[] = [];
  const metric = say.metricLine(name, event);
  if (metric) lines.push({ line: metric, error: false, level: "info", ...(run ? { run } : {}) });
  const trouble = say.troubleLine(name, event);
  if (trouble) lines.push({ line: trouble, error: event.type === "error", level: event.type === "error" ? "error" : "warn", ...(run ? { run } : {}) });
  else {
    const line = say.runLine(event);
    if (line) lines.push({ line, error: false, level: "info", ...(run ? { run } : {}) });
  }
  return lines;
}

/** A server and one runner beside it, both in this process, as the CLI's start composes them (cli.ts): the runner holds
 *  what the server's options say (besideRunnerOptions) and sees the server's test switches (fauxEnvOf), so a --faux
 *  server's runs reach its fakes. For a launcher that starts serve in-process (a demo, a smoke): a server alone leaves
 *  every run queued. close() stops both. */
export async function serveWithRunner(options: import("../server.js").ServeOptions): Promise<{ serve: import("../server.js").Serve; close(): Promise<void> }> {
  const { fauxEnvOf, startServe } = await import("../server.js");
  const { besideRunEnv } = await import("./main.js");
  const { loops, loopsTold, drainMs } = besideRunnerOptions(options, process.env);
  const serve = await startServe(options);
  // Each run a process of its own, as a user of its own where the image's helper can switch, as the CLI's start runs
  // them (cli.ts): the isolation the server's capabilities say (runIsolationOf over the same helper) is the runner's.
  const beside = await runnerBeside(options.data, { loops, loopsTold, drainMs, env: besideRunEnv(process.env, fauxEnvOf(options)), ownProcesses: true, hub: serve.attachHub, beside: serve.beside, dial: serve.dial, mcpLoopback: serve.localInstall, mcpOwn: serve.own, serverFacts: serve.serverFacts, ollamaHost: serve.ollamaHost, ...(options.log ? { onLine: options.log } : {}) }).catch(async (error: unknown) => {
    await serve.close();
    throw error;
  });
  // Once: a second call (a SIGTERM and a SIGINT both) is the first one's promise, so the runner's store is never closed
  // under a run still finishing.
  let closing: Promise<void> | undefined;
  return { serve, close: () => (closing ??= Promise.all([beside.close(), serve.close()]).then(() => undefined)) };
}
