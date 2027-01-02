// Each runner's word that it is there (store `runners`), and what the server makes of them: whether any runner here can take
// a run. A runner that claims keeps a row with no refusal for as long as it runs (startRunner); a runner whose run isolation
// was refused (run-child-host.ts runIsolationOf) keeps one with its words, beside a server (cli.ts, through Serve.refuseRuns)
// or in a process of its own (runner/main.ts), so a server in another process, or on another host over one Postgres, reads
// it. A runner in a process of its own with a relay (dial-relay.ts) says on the same row where its relay answers, under the
// same incarnation (runner/main.ts makes one per process), so the server relays a dial only to a runner this row says is
// there. Each row is renewed every PRESENCE_RENEW_MS and read as gone once it is the store's RUNNER_STALE_MS old (three
// renewals missed, the age the claim rule reads for a kept computer's pin too): a runner that died
// without its close stops counting within that. While every runner still there refused, and one at least is, the server
// refuses a launch in their words (runs-over-store.ts prepareLaunch), says so in capabilities and health, and fails the
// runs still queued (server.ts). With no runner there at all (a server with --no-runner and its runner not started yet),
// it refuses nothing: runs queue for the runner to come, as before.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ApiError, invalid } from "../errors.js";
import { POLICY_VERSION } from "../timeline/sandbox.js";
import { HOST_LOGIN_PROVIDERS, type HostLoginProvider, isolationIssue, LOGIN_CLI_WORDS, MODEL_ACCESS_CODES } from "../model-access.js";
import { GO_HOST_LOGIN } from "../opencode-go.js";
import { needsOwnUser, ownUserRefusal } from "../harness-own-user.js";
import { HARNESS_NOT_ALLOWED } from "../harness-allow.js";
import { IMAGE_ENV } from "../place-offers.js";
import { RUNNER_DRAIN_PREFIX, RUNNER_STALE_MS, type RunnerRow, type Runners, type Settings } from "../store/store.js";
import { serveFile } from "../serve-file.js";
import { LOGIN_EGRESS_ENV, loginEgressOf, loginEgressProblem, missetEgress } from "./login-egress.js";

/** How often a runner says again that it is there. */
export const PRESENCE_RENEW_MS = 10_000;

/** A runner's row that says where its relay answers. */
export type RelayRow = RunnerRow & { readonly host: string; readonly port: number };

/** The runners whose relay takes dials now: their rows seen within RUNNER_STALE_MS on the store's clock (Runners.live,
 *  the database's on Postgres), never one process's, that say where their relay answers. The server relays a dial only
 *  to one of these (computer-attach.ts), says a dial provider is served while one answers at a host it dials (server.ts
 *  relayed), and a paired computer's route to a runner not among them is stale (workspace/paired-route.ts). */
export async function liveRelays(runners: Pick<Runners, "live">): Promise<RelayRow[]> {
  return (await runners.live(RUNNER_STALE_MS)).filter((row): row is RelayRow => row.host !== null && row.port !== null);
}

/** This build's version (the serve package's), which every runner says on its row (runners.version) for the server's
 *  capacity read (GET /v2/capacity). */
export const RUNNER_VERSION: string = (JSON.parse(readFileSync(serveFile("package.json"), "utf8")) as { version: string }).version;

/** Where a runner's relay takes the dials the server relays to it (dial-relay.ts). */
export interface RelayAt {
  readonly host: string;
  readonly port: number;
}

/** A runner's word kept in the store until its close. */
export interface Presence {
  /** The runner's process since its start, on its row: its relay's minted tokens and proofs name the same one. */
  readonly incarnation: string;
  /** Says on its row where its relay answers (`at`), or that it answers nowhere (null, the relay's close), and keeps that
   *  through every put again. Rejects when that write fails, which the renewals then try again. */
  relay(at: RelayAt | null): Promise<void>;
  /** Says on its row why this runner claims nothing now (`words`), or that it claims again (null), and keeps that through
   *  every put again: a runner that cannot serve the runs this store holds for a while (runner.ts claimGate) says so where
   *  the server reads it (runnersRefused). Rejects when that write fails, which the renewals then try again. */
  refuse(words: string | null): Promise<void>;
  /** Stops counting for drain hand-backs without refusing starts or dropping the row. */
  drain(): void;
  /** Stops renewing it and removes the row (its incarnation's alone). */
  close(): Promise<void>;
  /** Stops renewing it and leaves the row to go stale, as a crash would. */
  stop(): void;
}

/** Keeps `runner`'s row in `runners` (refused: its words, or null for a runner that claims), with this build's version
 *  (RUNNER_VERSION), the store's schema version this build knows (Runners.knows: what the runner's open checked the store
 *  against, so the server tells a runner of an earlier build by it, run-patch.ts backfillLedger) and `slots`, the most
 *  runs it holds at once (none for a refusing runner), renewed every `renewMs`; put
 *  again when it went (a row pruned, a store restored), never over a later process's of the same name while that one is
 *  live; its relay's place is written on its own row only. A write that
 *  fails is tried again at the next renewal: it never stops the runner, and `warn` hears it once. `isolation` is how its
 *  runs are kept apart, said beside the row (runnersIsolation reads it). `incarnation` is the
 *  runner process's one (runner/main.ts hands its relay the same), a new one by default. */
export function keepPresence(runners: Runners, runner: string, refused: string | null, {
  renewMs = PRESENCE_RENEW_MS, warn = (_line: string) => {}, incarnation = randomUUID(), slots = null, settings, isolation, env = process.env,
}: { renewMs?: number; warn?: (line: string) => void; incarnation?: string; slots?: number | null; settings?: Settings | undefined; isolation?: "uid" | "process" | undefined; env?: NodeJS.ProcessEnv } = {}): Presence {
  let warned = false;
  const failed = (error: unknown) => {
    if (warned) return;
    warned = true;
    warn(`could not say in the store that runner ${runner} is there: ${error instanceof Error ? error.message : String(error)}`);
  };
  let at: RelayAt | null = null;
  let said = refused;
  const row = () => ({ runner, incarnation, refused: said, host: at?.host ?? null, port: at?.port ?? null, version: RUNNER_VERSION, slots, knows: runners.knows ?? null });
  // Its first put takes the name over from an earlier process's row. Every write after it (a renewal, the relay's place:
  // one Runners.renew, with the place it holds now) touches its own row only, or puts one where no other process of the
  // name is live (Runners.put unlessLiveMs): an older process overlapping a restart never takes the later one's row back,
  // nor clears its relay.
  const again = async () => {
    if (!(await runners.put(row(), { unlessLiveMs: RUNNER_STALE_MS }))) return;
    announce(true);
    await sayDrain(true);
    await sayIsolation(true);
  };
  // After the row, since a mark with no row is reaped (announceMark). Until it lands, each renewal tries it again.
  const jail = env.AGENTRUN_SCRIPT_JAIL?.trim();
  const script = jail === "required" ? "required" : !jail || jail === "off" ? "off" : "unknown";
  let isolationSaid = false;
  const sayIsolation = async (replaced: boolean) => {
    if (!settings || isolation === undefined || (isolationSaid && !replaced)) return;
    isolationSaid = false;
    try {
      await announceMark(runners, settings, ISOLATION_PREFIX, incarnation, isolation);
      await announceMark(runners, settings, POLICY_PREFIX, incarnation, script);
      isolationSaid = true;
    } catch (error) { failed(error); }
  };
  // A drain is no refusal. Say it once beside the live row, again if the row had to be restored, and retry
  // a failed write at the next renewal. A replacement of the same name has its own incarnation.
  let draining = false;
  let drainSaid = false;
  const sayDrain = async (replaced: boolean) => {
    if (!settings || !draining || (drainSaid && !replaced)) return;
    drainSaid = false;
    try {
      await announceMark(runners, settings, RUNNER_DRAIN_PREFIX, incarnation, runner);
      drainSaid = true;
    } catch (error) { failed(error); }
  };
  // A refusal changed (refuse) and not yet on the row: a renewal only marks the row seen, so until a put of the row lands
  // each renewal is that put. A put that fails leaves it unsaid, for the next renewal.
  let unsaid = false;
  const sayRefusal = async () => {
    unsaid = true;
    await again();
    unsaid = false;
  };
  const renew = async () => {
    if (unsaid) return void (await sayRefusal());
    if (!(await runners.renew(runner, incarnation, at))) return void (await again());
    announce(false);
    await sayDrain(false);
    await sayIsolation(false);
  };
  // The probe must never delay claims, the relay, or renewal of an ordinary runner.
  const media = new AbortController();
  let probe: Promise<[boolean, [prefix: string, value: string][]]> | undefined;
  let announcing: Promise<void> | undefined;
  let published = false;
  const announce = (replaced: boolean) => {
    if (!settings || said !== null || media.signal.aborted || announcing || (published && !replaced)) return;
    const scripts = env.AGENTRUN_SCRIPT_JAIL?.trim() === "required";
    const logins = loginEgressOf(env).mode !== "off";
    if (!scripts && !logins) return;
    // Probe once per process. Retry a failed store write at the next renewal.
    probe ??= Promise.all([
      scripts && checkMediaHost(env, media.signal).catch(() => {
        if (!media.signal.aborted) warn("Media programs unavailable because the script jail could not start.");
        return false;
      }),
      // Each login's CLI is asked of the jail apart: one that holds the Claude CLI may not hold Codex or OpenCode.
      Promise.all((logins ? HOST_LOGIN_PROVIDERS : []).map(async (provider): Promise<[string, string]> => {
        const problem = await loginEgressProblem(env, undefined, provider);
        if (problem !== undefined) warn(`Runs on a model login (${provider}) their host supplies are refused here: ${problem}.`);
        return [EGRESS_PREFIX[provider], problem === undefined ? EGRESS_HELD : EGRESS_CANNOT];
      })),
    ]);
    published = false;
    announcing = probe.then(async ([ready, egress]) => {
      if (ready && !media.signal.aborted) await announceMark(runners, settings, MEDIA_PREFIX, incarnation, runner);
      for (const [prefix, value] of egress) if (!media.signal.aborted) await announceMark(runners, settings, prefix, incarnation, value);
      published = true;
    }).catch(failed).finally(() => { announcing = undefined; });
  };
  let writing: Promise<unknown> = runners.put(row()).then(async (written) => {
    if (!written) return;
    announce(true);
    await sayIsolation(true);
  }).catch(failed);
  const timer = setInterval(() => {
    writing = writing.then(renew).catch(failed);
  }, renewMs);
  timer.unref();
  let stopped = false;
  return {
    incarnation,
    relay(next) {
      at = next;
      // Once closed or stopped it writes nothing more: a relay's close after its presence's never puts the row back.
      if (stopped) return Promise.resolve();
      // After any write in flight, so a renewal's put never lands over it with the place before.
      const wrote = writing.then(renew);
      writing = wrote.catch(failed);
      return wrote;
    },
    refuse(words) {
      if (words === said) return Promise.resolve();
      said = words;
      if (stopped) return Promise.resolve();
      // Its words are on the row, not on a renewal (Runners.renew writes the seen time and the relay's place alone): the
      // row is put again, its own incarnation's, never over a later process's of the same name.
      const wrote = writing.then(sayRefusal);
      writing = wrote.catch(failed);
      return wrote;
    },
    drain() {
      if (stopped || draining) return;
      draining = true;
      // Follow the first put, so a mark never precedes its row. The drain itself need not wait for the write.
      writing = writing.then(() => sayDrain(false)).catch(failed);
    },
    async close() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      media.abort();
      await writing;
      try {
        await runners.remove(runner, incarnation);
        if (draining && settings) await settings.removeIf(RUNNER_DRAIN_PREFIX + incarnation, runner);
      } catch { /* A row left behind stays marked until it goes stale. announceMark reaps orphan marks. */ }
      if (settings && isolation) await settings.removeIf(ISOLATION_PREFIX + incarnation, isolation).catch(() => undefined);
      if (settings && isolation) await settings.removeIf(POLICY_PREFIX + incarnation, script).catch(() => undefined);
      if (probe && settings) {
        await announcing;
        for (const [prefix, value] of [[MEDIA_PREFIX, runner], ...HOST_LOGIN_PROVIDERS.flatMap((provider) => [EGRESS_HELD, EGRESS_CANNOT].map((said) => [EGRESS_PREFIX[provider], said] as const))] as const) await settings.removeIf(prefix + incarnation, value).catch(() => undefined);
      }
    },
    stop() {
      stopped = true;
      media.abort();
      clearInterval(timer);
    },
  };
}

/** Why no runner here can take a run, in the runners' own words, or undefined while one can (or none is there): the rows
 *  seen within `staleMs` on the store's clock (Runners.live), when there is one at least and every one refused. */
export async function runnersRefused(runners: Pick<Runners, "live">, staleMs = RUNNER_STALE_MS): Promise<string | undefined> {
  const live = await runners.live(staleMs);
  if (live.length === 0 || live.some((row) => row.refused === null)) return undefined;
  const reasons = [...new Set(live.map((row) => row.refused as string))];
  return `No runner of this server can take a run: ${reasons.join(" ")}`;
}

/** Refuses a run no runner here can take (runner_refused, in the runners' words: runnersRefused), before anything is made
 *  for it; nothing while one can, or none is there yet. Every refusal of a start or a message is this one throw. */
export async function refuseWhileNoRunner(runners: Pick<Runners, "live">): Promise<void> {
  const refused = await runnersRefused(runners);
  if (refused !== undefined) throw new ApiError(RUNNER_REFUSED_CODE, refused);
}

/** Core versions and optional prereleases, including beta and legacy canary values. Build metadata is ignored for precedence. */
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** `a` against `b`, both matched by VERSION, in semver's precedence (2.0.0, 11): the core numerically, then a version
 *  with no pre-release above one with, then each pre-release identifier in turn (numeric ones numerically and below any
 *  other, the rest in ASCII order), more identifiers above fewer. */
function compareVersions(a: RegExpExecArray, b: RegExpExecArray): number {
  for (const i of [1, 2, 3]) if (a[i] !== b[i]) return Number(a[i]) - Number(b[i]);
  if (a[4] === undefined || b[4] === undefined) return (a[4] === undefined ? 1 : 0) - (b[4] === undefined ? 1 : 0);
  const x = a[4].split("."), y = b[4].split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i]!, q = y[i]!;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

/** Whether a runner's build (its row's `version`, RunnerRow.version) is `floor` or a later one. False for null (a row a
 *  build before runners.version wrote) and for a string that is not a version: neither says it knows anything. */
export function buildAtLeast(version: string | null, floor: string): boolean {
  const a = version === null ? null : VERSION.exec(version);
  const b = VERSION.exec(floor);
  return a !== null && b !== null && compareVersions(a, b) >= 0;
}

/** The first release that knows `learn: false` on a message (messagelearn/1): the first release that carries it. A
 *  release runner (knowsLearn) of this version or a later one keeps nothing of a marked message. Compared to this floor,
 *  never to the server's own build: a later server (beta.71) with runners of this floor or later (beta.70) still serves
 *  the mark through its roll, and a release-form string equal to the server's says nothing of the mark (main between two
 *  releases says the last release's version, as a runner of that release does).
 *  The release that carries this change sets it before it is tagged: if that is not 0.1.0-beta.70, the floor moves to
 *  the release that is. A floor set too low lets a runner that does not know the mark keep what it marks. */
export const LEARN_FLOOR = "0.1.0-beta.70";

/** Legacy canary prereleases encode a workflow run number and the first seven hexadecimal digits of the commit. */
const CANARY = /^canary\.\d+\.g[0-9a-f]{7}$/;
/** A release's pre-release (a release is x.y.z, or x.y.z-beta.N). */
const BETA = /^beta\.\d+$/;

/** Whether a runner whose row says `version` (RunnerRow.version) keeps nothing of a `learn: false` message, on a server
 *  of build `server` (RUNNER_VERSION). Fails closed: only two kinds of build say they know the mark.
 *  - A release (x.y.z, or x.y.z-beta.N) of LEARN_FLOOR or later. Never for being equal to the server's build: a dev
 *    build between two releases says the last release's version (main's package.json until the release commit), the
 *    same string a released runner of that version says, and that runner does not know the mark.
 *  - A canary (x.y.z-canary.<run>.g<sha7>) that is exactly the server's build: its commit's sha makes it one build.
 *    Never compared to the floor: semver orders `canary` above `beta` in ASCII, so every canary of a core sorts above
 *    each of its betas, one built before the mark too.
 *  Anything else is a runner that does not know the mark: no version (a build before runners.version), one that does not
 *  parse, another pre-release tag (rc, alpha, dev, a tag this repository does not release), or build metadata (+...),
 *  which no release or canary carries. A dev build's own runners refuse the mark with it until the release that carries
 *  LEARN_FLOOR, whose package.json says the floor. */
export function knowsLearn(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(LEARN_FLOOR, version, server);
}

/** The first release that knows a message's `said` (messagesaid/1): its runner keeps `said` in the run's learning in
 *  place of `content`. A runner before it reads the message without it and keeps the whole `content`. */
export const SAID_FLOOR = "0.1.0-beta.64";

/** Whether a runner whose row says `version` knows a message's `said` (SAID_FLOOR), by knowsLearn's rule. */
export function knowsSaid(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(SAID_FLOOR, version, server);
}

/** The first release that knows a message's `expect_mode` (messagemode/1): its runner's end refuses a steer row marked
 *  `reopens: false` instead of opening the completed run again for it (store run-patch.ts refuseLeftovers, which runs in
 *  the end's own commit, on the runner that ends the run). Set past the release the change was written after
 *  (v0.1.0-beta.548), with room for the releases tagged before it lands: a floor at or below a release without the change
 *  lets that release's runner reopen a run for a steer marked never to, and one above the first release with it only waits
 *  for a later runner. If a release at or past this floor is tagged without it, the floor moves past that release. Every
 *  release before it reopens a run for any untaken steer. */
export const EXPECT_MODE_FLOOR = "0.1.0-beta.570";

/** Whether a runner whose row says `version` knows a message's `expect_mode` (EXPECT_MODE_FLOOR), by knowsLearn's rule. */
export function knowsExpectMode(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(EXPECT_MODE_FLOOR, version, server);
}

/** The identity the server mints for the runner it starts in its own process. */
export type BesideRunner = Pick<RunnerRow, "runner" | "incarnation">;

/** The first release whose runner journals the lower cap a message carries (lowercap/1): one before it would run the
 *  turn under the old cap. Set past the newest release as the change was written (v0.1.0-beta.1227), with room for those
 *  tagged before it lands, by RUN_TOOL_DENIES_FLOOR's rule. */
export const LOWER_CAP_FLOOR = "0.1.0-beta.1400";

/** Refuses a message sent with `max_cost_usd` while a runner that does not know it is there, by
 *  refuseExpectModeWhileEarlierRunner's rule. 503 `unavailable`, retryable: nothing is written. */
export async function refuseLowerCapWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  const compatible = (version: string | null, server: string, row: RunnerRow) =>
    knowsSince(LOWER_CAP_FLOOR, version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);
  await refuseWhileEarlierRunner(runners, build, compatible, "max_cost_usd", LOWER_CAP_FLOOR, "it would run the turn under the run's old cap");
}

/** The first release whose runner holds a turn to what a message says it may cost (turncost/1): one before it would run
 *  the turn under the run's cap alone. Set past the newest release as the change was written (v0.1.0-beta.1830), by
 *  LOWER_CAP_FLOOR's rule. */
export const TURN_COST_FLOOR = "0.1.0-beta.1870";
/** The first release that keeps a steer's limit and resumes a stopped run with a figure. */
export const TURN_COST_KEPT_FLOOR = "0.1.0-beta.1872";
const knowsTurnCost = (beside: BesideRunner | undefined, floor = TURN_COST_FLOOR) => (version: string | null, server: string, row: RunnerRow): boolean =>
  knowsSince(floor, version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);

/** Refuses a message or a raise sent with `max_turn_cost_usd` while a runner that does not know it is there. 503
 *  `unavailable`, retryable: nothing is written. */
export async function refuseTurnCostWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsTurnCost(beside), "max_turn_cost_usd", TURN_COST_FLOOR, "it would run the turn under the run's cap alone");
}
/** Both message capabilities read the same live runners. Only TURN_COST_FLOOR gates admission. */
export async function turnCostKnown(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION) {
  const live = await runners.live(RUNNER_STALE_MS);
  const known = (floor: string) => live.every((row) => knowsTurnCost(beside, floor)(row.version, build, row));
  return { turn_cost: known(TURN_COST_FLOOR), turn_cost_kept: known(TURN_COST_KEPT_FLOOR) };
}

/** The first release whose runner goes on with a run on another version of its agent (revisionmove/1): one before it takes
 *  the version and leaves a harness's conversation on the instructions and tools it began with. Set past
 *  the newest release as the change lands, by LOWER_CAP_FLOOR's rule. */
export const REVISION_MOVE_FLOOR = "0.1.0-beta.1553";
const knowsRevisionMove = (beside: BesideRunner | undefined) => (version: string | null, server: string, row: RunnerRow): boolean =>
  knowsSince(REVISION_MOVE_FLOOR, version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);
/** Refuses a message sent with `revision` while a runner that does not know it is there. 503 `unavailable`, retryable:
 *  nothing is written. */
export async function refuseRevisionMoveWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsRevisionMove(beside), "revision", REVISION_MOVE_FLOOR, "it could go on with the instructions of the version the run was on");
}
/** features.messages.revision (GET /capabilities): true while such a message is not refused for a runner there. */
export async function revisionMoveKnown(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsRevisionMove(beside)(row.version, build, row));
}

/** Refuses a message sent with `expect_mode` while a runner that does not know it (knowsExpectMode) is there, by
 *  refuseLearnWhileEarlierRunner's rule: such a runner's end would open a completed run again for a steer its host held
 *  no turn for. 503 `unavailable`, retryable: nothing is written. */
export async function refuseExpectModeWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  // A dated answer without expect_mode also needs the no-reopen guarantee. A source
  // checkout can report an old package version even though its own runner has the
  // code. Only the exact process the server started is known independently of semver.
  const compatible = (version: string | null, server: string, row: RunnerRow) =>
    knowsExpectMode(version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);
  await refuseWhileEarlierRunner(runners, build, compatible, "expect_mode", EXPECT_MODE_FLOOR, "its end could open the run again for this message");
}

/** Files on a message (POST /runs/{run_id}/messages `file_ids`) are off unless the operator starts the server with this
 *  set to 1: anything else is off. The server alone asks it. A runner delivers what was taken, with its files, also when
 *  the setting is off by then. */
export const MESSAGE_FILES_ENV = "AGENTRUN_MESSAGE_FILES";
/** The first release whose runner puts a message's `file_ids` into the run's inputs/ (messagefiles/1): one before it
 *  delivers the message without them, and says nothing. By LOWER_CAP_FLOOR's rule. */
export const MESSAGE_FILES_FLOOR = "0.1.0-beta.1479";
const knowsMessageFiles = (beside: BesideRunner | undefined) => (version: string | null, server: string, row: RunnerRow): boolean =>
  knowsSince(MESSAGE_FILES_FLOOR, version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);

/** Refuses a message sent with `file_ids` while a runner that does not know them is there, by
 *  refuseExpectModeWhileEarlierRunner's rule. 503 `unavailable`, retryable: nothing is written. */
export async function refuseMessageFilesWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsMessageFiles(beside), "file_ids", MESSAGE_FILES_FLOOR, "it would deliver the message without its files");
}

/** features.messages.files (GET /capabilities), on a server whose operator turned it on (MESSAGE_FILES_ENV): true while a
 *  message with `file_ids` is not refused for a runner there. */
export async function messageFilesKnown(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsMessageFiles(beside)(row.version, build, row));
}

/** The first release that knows a run's own `tool_settings` (runtooldenies/1): its runner reads the launch's denies over
 *  the run's definition at its claim (default-tools.ts runRevision), so the run's gate refuses each tool its start denied.
 *  A runner before it reads the launch without them and runs every tool its definition grants. By EXPECT_MODE_FLOOR's
 *  rule: a floor at or below a release without the change lets that release's runner run a tool a start denied, and one
 *  above the first release with it only waits for a later runner (each release between refuses a start that denies).
 *  A cut's version is the newest release its main commit carries, plus one, and never one not newer than what is out
 *  (scripts/release-cut.mjs, release-version.mjs), so once the change is on main at most one release without it can still
 *  be tagged: the cut already running then. The floor is therefore at least two past the newest release tag when the
 *  change lands. Now that it has shipped, the floor is the first release tag that carries it: v0.1.0-beta.573 (the change's
 *  commit is not in v0.1.0-beta.572). A floor above that only made runners of 573 and later wait as if earlier. */
export const RUN_TOOL_DENIES_FLOOR = "0.1.0-beta.573";

/** Whether a runner whose row says `version` knows a run's `tool_settings` (RUN_TOOL_DENIES_FLOOR), by knowsLearn's rule. */
export function knowsRunToolDenies(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(RUN_TOOL_DENIES_FLOOR, version, server);
}

/** Refuses a start that carries `tool_settings` (a run's own denies) while a runner that does not know them
 *  (knowsRunToolDenies) is there, by refuseLearnWhileEarlierRunner's rule: such a runner could claim the run and run the
 *  tools its start denied. 503 `unavailable`, retryable: nothing is written. Read at the start alone, as for
 *  expect_mode, learn: false and said: a runner claims with its own build's query (store runs.claimMany, claimableIn),
 *  so one of an earlier build that comes up while the run is still queued claims it, and nothing this server writes
 *  keeps that query from it but a raised runner floor (a migration that marks the runners it breaks). */
export async function refuseRunToolDeniesWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsRunToolDenies, "tool_settings", RUN_TOOL_DENIES_FLOOR, "it could claim this run and run the tools its start denies");
}

/** The first release whose runner reads a start's `on_model_key_spent: "wait"`: one before it fails the run on the
 *  refusal. By LOWER_CAP_FLOOR's rule. */
export const RUN_KEY_WAIT_FLOOR = "0.1.0-beta.1443";

/** Refuses a start that asks to wait on a spent key while a runner that would fail it instead is there, by
 *  refuseRunToolDeniesWhileEarlierRunner's rule. 503 `unavailable`, retryable: nothing is written. */
export async function refuseRunKeyWaitWhileEarlierRunner(runners: Pick<Runners, "live">, beside?: BesideRunner, build: string = RUNNER_VERSION): Promise<void> {
  const compatible = (version: string | null, server: string, row: RunnerRow) =>
    knowsSince(RUN_KEY_WAIT_FLOOR, version, server) || (beside !== undefined && version === server && row.runner === beside.runner && row.incarnation === beside.incarnation);
  await refuseWhileEarlierRunner(runners, build, compatible, "on_model_key_spent", RUN_KEY_WAIT_FLOOR, "it could claim this run and fail it on a spent key");
}

// One private setting per process. A restart under the same runner name must prove readiness again.
const MEDIA_PREFIX = "runner.media.v1.";
/** How a runner keeps its runs apart, in its own words (`uid` or `process`): a server with no runner of its own has no
 *  other way to know. */
const ISOLATION_PREFIX = "runner.run_isolation.v1.";
/** What a runner set to hold a login's CLI (login-egress.ts) found, for each login: its jail holds it, or it can't. A runner
 *  that is not set so, or of a build before the setting (or before its jail could hold Codex or OpenCode), says nothing. */
const EGRESS_PREFIX: Readonly<Record<HostLoginProvider, string>> = { claude: "runner.login_egress.v1.", chatgpt: "runner.login_egress_chatgpt.v1.", [GO_HOST_LOGIN]: "runner.login_egress_opencode.v1." };
const EGRESS_HELD = "held";
const EGRESS_CANNOT = "cannot";

const POLICY_PREFIX = "runner.sandbox.v1.";

/** Anonymous, conservative intersection over claimants. A mark is specific to one runner process.
 *  The script setting says what was requested. Only the existing media probe says it started. */
export async function sandboxCapabilities(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">) {
  const live = (await runners.live(RUNNER_STALE_MS)).filter(row => row.refused === null);
  if (!live.length) return { reporting: false, evidence: "no_claimants" };
  const values = async (prefix: string) => {
    const marks = new Map((await settings.all({ prefix })).map(row => [row.key, row.value]));
    return live.map(row => marks.get(prefix + row.incarnation));
  };
  const scripts = await values(POLICY_PREFIX);
  const isolation = await values(ISOLATION_PREFIX);
  const reporting = scripts.every(mode => mode === "off" || mode === "required" || mode === "unknown");
  return {
    reporting, evidence: "runner_presence", ...(reporting ? { policy_version: POLICY_VERSION } : {}),
    expires_at: new Date(live.reduce((earliest, row) => Math.min(earliest, row.seenAt), Infinity) + RUNNER_STALE_MS).toISOString(),
    user: isolation.every(mode => mode === "uid") ? "separate" : isolation.some(mode => mode === "process") ? "shared" : "unknown",
    script_jail: scripts.every(mode => mode === "required") ? "required" : scripts.every(mode => mode === "off") ? "off" : "unknown",
  };
}

async function checkMediaHost(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const { scriptChild, scriptJailOf } = await import("./script-jail.js");
  const jail = scriptJailOf(env);
  if (jail.mode !== "required") return false;
  // Wait for the host's ready message without submitting a script or touching a model.
  const host = await scriptChild(jail.binary, "javascript", 10, signal);
  host.kill("media readiness checked");
  return true;
}

async function announceMark(runners: Runners, settings: Settings, prefix: string, incarnation: string, value: string) {
  await settings.put(prefix + incarnation, value);
  // Reap markers left by crashes. Read markers first so a concurrent join cannot be
  // mistaken for a dead process. Keep even stale rows until the store prunes them.
  const marks = await settings.all({ prefix });
  const known = new Set((await runners.list()).map(row => prefix + row.incarnation));
  for (const mark of marks) {
    if (!known.has(mark.key)) await settings.removeIf(mark.key, mark.value);
  }
}

export async function mediaRunnersReady(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">, build: string = RUNNER_VERSION): Promise<boolean> {
  const live = await runners.live(RUNNER_STALE_MS);
  if (!live.some(row => row.refused === null) || live.some(row => row.version !== build)) return false;
  const marks = new Map((await settings.all({ prefix: MEDIA_PREFIX })).map(row => [row.key, row.value]));
  return live.every(row => row.refused !== null || marks.get(MEDIA_PREFIX + row.incarnation) === row.runner);
}

/** features.run_tool_denies (GET /capabilities) on a server of build `build`: true while every runner seen within
 *  RUNNER_STALE_MS knows a run's `tool_settings` (knowsRunToolDenies), or while none is there, by messageFieldsKnown's
 *  rule: the runner that claims the run reads them, never the server. */
export async function runToolDeniesKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsRunToolDenies(row.version, build));
}

/** The first release that knows a run's own 1Password token (runonepassword/1, onepassword/run-token.ts): its runner
 *  opens the token from the run's launch at each claim, hands it to the run's commands and reads the run's 1Password
 *  references with it. A runner before it ignores the sealed token: its commands get none, and on a server where the
 *  runner holds a token of its own it would read the run's references with that one. By RUN_TOOL_DENIES_FLOOR's rule:
 *  at least two past the newest release tag when the change lands (v0.1.0-beta.1086 when this was written), so no
 *  release cut before it lands counts as knowing it; once it has shipped, the floor moves down to the first release tag
 *  that carries it. A floor too high only makes runners that know the token wait as if earlier. */
export const RUN_ONEPASSWORD_FLOOR = "0.1.0-beta.1089";

/** Whether a runner whose row says `version` knows a run's own 1Password token (RUN_ONEPASSWORD_FLOOR), by knowsLearn's
 *  rule. */
export function knowsRunOnePassword(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(RUN_ONEPASSWORD_FLOOR, version, server);
}

/** Refuses a start or a message that hands `onepassword_token` while a runner that does not know it (knowsRunOnePassword)
 *  is there, by refuseRunToolDeniesWhileEarlierRunner's rule: such a runner could claim the run, hand its commands no
 *  token and read its 1Password references with its own. 503 `unavailable`, retryable: nothing is written. */
export async function refuseRunOnePasswordWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsRunOnePassword, "onepassword_token", RUN_ONEPASSWORD_FLOOR, "it could claim this run and read its 1Password references with its own token, never the run's");
}

/** features.run_onepassword (GET /capabilities) on a server of build `build`: true while every runner seen within
 *  RUNNER_STALE_MS knows a run's own 1Password token (knowsRunOnePassword), or while none is, by runToolDeniesKnown's
 *  rule. */
export async function runOnePasswordKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsRunOnePassword(row.version, build));
}

/** The first release that checks a person's Codex turn with the launch hook's host (messagecheck/1,
 *  codex-run-front.ts attachMessage): a runner before it writes each turn a client sends with no check. By
 *  RUN_TOOL_DENIES_FLOOR's rule: two past the newest release tag when the change lands (v0.1.0-beta.1093 when this was
 *  written); once it has shipped, the floor moves down to the first release tag that carries it. */
export const MESSAGE_CHECK_FLOOR = "0.1.0-beta.1095";

/** Whether a runner whose row says `version` checks a person's Codex turn (MESSAGE_CHECK_FLOOR), by knowsLearn's rule. */
export function knowsMessageCheck(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(MESSAGE_CHECK_FLOOR, version, server);
}

/** Whether every runner seen within RUNNER_STALE_MS checks a person's Codex turn (knowsMessageCheck): a run is claimed
 *  by whichever live runner takes it (a parked one by whichever wakes it), so a turn is checked only while each would. */
export async function messageCheckKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsMessageCheck(row.version, build));
}

/** The first release whose runners run a run on a model login its host supplies (modellogin/1, model-access.ts): its
 *  runner reads the launch's `model_access`, checks it again at each claim (claimRefusal), and asks the launch hook's
 *  host for the login (the `model_login` kind, runner/host-model-login.ts). A runner before the field reads the launch
 *  without it and would run the run on a key; one with the field but before the ask refuses every such claim
 *  (harness_signin). Even with the ask, a runner must expect the pinned SDK's OAuth refresh marker or it refuses
 *  to start the CLI, and must keep `billing: "plan"` on the run's usage lines (run-usage.ts) or its host reads plan
 *  tokens as key-paid ones. v0.1.0-beta.1127 is the first release tag that carries all of it: v0.1.0-beta.1126 was
 *  cut before the last two landed. */
export const MODEL_LOGIN_FLOOR = "0.1.0-beta.1127";

/** Whether a runner whose row says `version` knows `model_access` (MODEL_LOGIN_FLOOR), by knowsLearn's rule. */
export function knowsModelLogin(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(MODEL_LOGIN_FLOOR, version, server);
}

/** The first release whose runners run a run on a ChatGPT login its host supplies (`model_access` provider `chatgpt`). A
 *  runner that knows the field and not the provider can't read the launch, and refuses every such claim; one that knows
 *  neither would run it on a key. Nor does either leave out the reasoning sealed for the login once the run is on a key, so
 *  the floor holds for the run's whole life. It can also hold Codex's network (login-egress.ts): a runner before that
 *  refuses such a run at its claim where that is asked for. v0.1.0-beta.1537 is the first release tag that carries all of
 *  it: v0.1.0-beta.1536 was cut before the network hold landed. */
export const CHATGPT_LOGIN_FLOOR = "0.1.0-beta.1537";

/** Whether a runner whose row says `version` runs a run on its host's ChatGPT login (CHATGPT_LOGIN_FLOOR), by knowsLearn's
 *  rule. */
export function knowsChatGPTLogin(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(CHATGPT_LOGIN_FLOOR, version, server);
}

/** The first release whose runners run a run on an OpenCode Go login its host supplies (`model_access` provider
 *  `opencode`), holding OpenCode's network where that is asked for: a runner before it can't read the launch, and refuses
 *  every such claim. By MESSAGE_CHECK_FLOOR's rule, with more room than two tags (v0.1.0-beta.1618 was the newest when
 *  this was written, and one comes every few minutes): a floor too high only offers the login later, one too low hands a
 *  run to a runner that can't read it. */
export const OPENCODE_LOGIN_FLOOR = "0.1.0-beta.1700";

/** Whether a runner whose row says `version` runs a run on its host's OpenCode Go login (OPENCODE_LOGIN_FLOOR), by
 *  knowsLearn's rule. */
export function knowsOpenCodeLogin(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(OPENCODE_LOGIN_FLOOR, version, server);
}

const KNOWS_LOGIN: Readonly<Record<HostLoginProvider, (version: string | null, server: string) => boolean>> = { claude: knowsModelLogin, chatgpt: knowsChatGPTLogin, [GO_HOST_LOGIN]: knowsOpenCodeLogin };

/** The providers of `model_access` every runner seen within RUNNER_STALE_MS runs, or all of them with none there:
 *  features.model_login_providers, where the server takes `model_access` at all. */
export async function modelLoginProvidersKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<HostLoginProvider[]> {
  const live = await runners.live(RUNNER_STALE_MS);
  return HOST_LOGIN_PROVIDERS.filter((provider) => live.every((row) => KNOWS_LOGIN[provider](row.version, build)));
}

/** Refuses a start with `model_access` while a runner that does not know its login (KNOWS_LOGIN) is there: such a runner
 *  could claim the run and run it on a key, or fail it. 503 `unavailable`, retryable: nothing is written. */
export async function refuseModelLoginWhileEarlierRunner(runners: Pick<Runners, "live">, provider: HostLoginProvider = "claude", build: string = RUNNER_VERSION): Promise<void> {
  if (provider === "chatgpt") return refuseWhileEarlierRunner(runners, build, knowsChatGPTLogin, "model_access on a ChatGPT login", CHATGPT_LOGIN_FLOOR, "it could claim this run and can't run it on its host's ChatGPT login");
  if (provider === GO_HOST_LOGIN) return refuseWhileEarlierRunner(runners, build, knowsOpenCodeLogin, "model_access on an OpenCode Go login", OPENCODE_LOGIN_FLOOR, "it could claim this run and can't run it on its host's OpenCode Go login");
  await refuseWhileEarlierRunner(runners, build, knowsModelLogin, "model_access", MODEL_LOGIN_FLOOR, "it could claim this run and run it on a model key, never on its host's login");
}

/** Refuses what brings a run already started back to a claim (a message, a raise of its cap, an approval's answer, an
 *  attach that wakes it), its launch on `login`'s provider, while a runner that can't read that launch is there: such a
 *  runner could claim the turn and fail it. Never a Claude login's: every runner such a run started among reads its
 *  launch. 503 `unavailable`, retryable: called before anything is written. A stop or cancel never waits on it. */
export async function refuseLoginTurnWhileEarlierRunner(runners: Pick<Runners, "live">, login: HostLoginProvider | undefined, build: string = RUNNER_VERSION): Promise<void> {
  if (login !== undefined && login !== "claude") await refuseModelLoginWhileEarlierRunner(runners, login, build);
}

/** Refuses what brings run `moment` back to a claim while a runner that can't read its launch is there: its host's model
 *  login (refuseLoginTurnWhileEarlierRunner), or the computer it works on (EXISTING_COMPUTER_FLOOR). */
export async function refuseTurnWhileEarlierRunner(runners: Pick<Runners, "live">, moment: { readonly modelLogin?: HostLoginProvider; readonly existingComputer?: true; readonly wholeDisk?: true }, build: string = RUNNER_VERSION): Promise<void> {
  if (moment.wholeDisk) await refuseWholeDiskWhileEarlierRunner(runners, build);
  await refuseLoginTurnWhileEarlierRunner(runners, moment.modelLogin, build);
  if (moment.existingComputer) await refuseExistingComputerWhileEarlierRunner(runners, build);
}

/** Refuses a run's move from its host's login to a model key (model-access-move.ts) while such a runner is there: what the
 *  login's turns used is on their journal entries as the plan's, which it does not read, so it could count it as paid. */
export async function refuseLoginMoveWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsModelLogin, "model_access", MODEL_LOGIN_FLOOR, "it could claim this run and count what its login used as paid for");
}

/** The first release whose runner mounts a run's whole disk (run-places.ts mountsOf): an earlier one gives such a run a
 *  copy of its agent's folder instead. */
export const WHOLE_DISK_FLOOR = "0.1.0-beta.2000";
const knowsWholeDisk = (version: string | null, server: string, row: RunnerRow): boolean => knowsSince(WHOLE_DISK_FLOOR, version, server) || ownRunners.has(runnerKeyOf(row));

/** Refuses what would open a turn of a run that has the whole disk while such a runner is there. */
export async function refuseWholeDiskWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsWholeDisk, "one_file_system", WHOLE_DISK_FLOOR, "it could claim this run and give it a copy of its agent's folder in place of the disk");
}

/** Whether every runner seen within RUNNER_STALE_MS knows `model_access` (knowsModelLogin), or none is there: half of
 *  features.model_login. */
export async function modelLoginKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsModelLogin(row.version, build));
}

/** How the runners that can claim here keep their runs apart, by their own word: `uid` when every one says so; `process`
 *  when one says it runs them as one user; `unsaid` when one has said neither (one of a build before it said so, or one
 *  that is starting); `none` when none is there. `named`: the runners it rests on. */
export type RunnersIsolation = { readonly kind: "uid" | "none" } | { readonly kind: "process" | "unsaid"; readonly named: string };
export async function runnersIsolation(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">): Promise<RunnersIsolation> {
  const live = (await runners.live(RUNNER_STALE_MS)).filter((row) => row.refused === null);
  if (live.length === 0) return { kind: "none" };
  const marks = new Map((await settings.all({ prefix: ISOLATION_PREFIX })).map((row) => [row.key, row.value]));
  const saying = (keep: (said: unknown) => boolean) => live.filter((row) => keep(marks.get(ISOLATION_PREFIX + row.incarnation))).map((row) => row.runner).join(", ");
  const shared = saying((said) => said === "process");
  if (shared) return { kind: "process", named: shared };
  const unsaid = saying((said) => said !== "uid");
  return unsaid ? { kind: "unsaid", named: unsaid } : { kind: "uid" };
}

/** Refuses a start with `model_access` on a server with no runner of its own while a runner here does not keep each run
 *  as a user of its own (runnersIsolation): 422 where one says it doesn't, as a server beside such a runner answers; 503,
 *  retryable, where one has not said. With none there it refuses nothing, as for every other field: the run queues, and
 *  the runner that claims it checks its own isolation first (model-access.ts claimRefusal). */
export async function refuseModelLoginWhileShared(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">): Promise<void> {
  const kept = await runnersIsolation(runners, settings);
  if (kept.kind === "process") throw invalid([isolationIssue(`a runner here (${kept.named}) runs every run as one user`)]);
  if (kept.kind === "unsaid") {
    throw new ApiError("unavailable", `model_access needs each run to run as a user of its own, and a runner here has not said that its runs do (${kept.named}): one that is starting says so within seconds, one of an earlier build never does. Send it again once every runner runs this server's build.`, { retry_after_ms: PRESENCE_RENEW_MS, details: { reason: MODEL_ACCESS_CODES.isolation, field: "model_access" } });
  }
}

/** Why a run on its host's model login would not have its CLI's network held here as it is set to be (login-egress.ts), or
 *  undefined: a runner that claims says it can't hold it, or this server is set to `required` and a runner has not said
 *  that it does, one of a build before the setting among them, which would run the CLI on its open network. Half of
 *  features.model_login for a `claude` login; features.model_login_providers leaves out a provider it answers for. */
export async function loginEgressUnkept(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">, env: NodeJS.ProcessEnv, provider: HostLoginProvider = "claude"): Promise<string | undefined> {
  const asked = loginEgressOf(env);
  if (asked.mode === "misset") return missetEgress(asked.value);
  const live = (await runners.live(RUNNER_STALE_MS)).filter((row) => row.refused === null);
  if (live.length === 0) return undefined;
  const prefix = EGRESS_PREFIX[provider];
  const marks = new Map((await settings.all({ prefix })).map((row) => [row.key, row.value]));
  const named = (rows: typeof live) => rows.map((row) => row.runner).join(", ");
  const cannot = live.filter((row) => marks.get(prefix + row.incarnation) === EGRESS_CANNOT);
  if (cannot.length > 0) return `a runner's jail can't hold its network (${named(cannot)}; its log says why)`;
  const silent = asked.mode === "required" ? live.filter((row) => marks.get(prefix + row.incarnation) !== EGRESS_HELD) : [];
  if (silent.length > 0) return `${LOGIN_EGRESS_ENV} is required here and a runner has not said that it holds it (${named(silent)}): one that is starting says so within seconds, one of an earlier build or without the setting never does`;
  return undefined;
}

/** Refuses a start with `model_access` while its CLI's network would not be held as set (loginEgressUnkept). 503
 *  `unavailable`, retryable: nothing is written. */
export async function refuseLoginEgressUnkept(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">, env: NodeJS.ProcessEnv, provider: HostLoginProvider = "claude"): Promise<void> {
  const why = await loginEgressUnkept(runners, settings, env, provider);
  if (why !== undefined) throw new ApiError("unavailable", `A run on a model login its host supplies runs ${LOGIN_CLI_WORDS[provider]}, and ${why}.`, { retry_after_ms: PRESENCE_RENEW_MS, details: { reason: MODEL_ACCESS_CODES.egress, field: "model_access" } });
}

/** The first release whose runners run a run on a computer that exists already (RunCreate `computer`, run-launch.ts
 *  existingComputer), in the region its launch names. It keeps such a run from a runner of an earlier release while a
 *  server and its runners are updated: one that reads the launch without `computer` would give the run another computer,
 *  and one that reads it without the region would look for the computer in the wrong one. It is no feature switch:
 *  AGENTRUN_EXISTING_COMPUTER_TOKENS is. A few releases past the newest tag when it landed (v0.1.0-beta.1660), by
 *  OPENCODE_LOGIN_FLOOR's rule. */
export const EXISTING_COMPUTER_FLOOR = "0.1.0-beta.1670";

/** The runners started in this process (server.ts beside): their code is this process's, whatever version it says. */
const ownRunners = new Set<string>();
const runnerKeyOf = ({ runner, incarnation }: BesideRunner): string => `${runner}\n${incarnation}`;
export const noteOwnRunner = (runner: BesideRunner): void => void ownRunners.add(runnerKeyOf(runner));

/** Whether the runner of `row` knows a run's `computer` (EXISTING_COMPUTER_FLOOR), by knowsLearn's rule; one started in
 *  this process does. */
export const knowsExistingComputer = (version: string | null, server: string, row: RunnerRow): boolean =>
  knowsSince(EXISTING_COMPUTER_FLOOR, version, server) || ownRunners.has(runnerKeyOf(row));

/** Refuses a start with `computer` while a runner that does not know it is there. 503 `unavailable`, retryable: nothing
 *  is written. */
export async function refuseExistingComputerWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsExistingComputer, "computer", EXISTING_COMPUTER_FLOOR, "it could claim this run and give it another computer");
}

/** Whether every runner seen within RUNNER_STALE_MS knows a run's `computer`, or none is there: half of
 *  features.existing_computer. */
export async function existingComputerKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsExistingComputer(row.version, build, row));
}

/** A runner below this floor would end the command silently. Local runners know this build. */
export const COMMAND_SECONDS_FLOOR = "0.1.0-beta.1880";
const knowsCommandSeconds = (version: string | null, server: string, row: RunnerRow): boolean =>
  knowsSince(COMMAND_SECONDS_FLOOR, version, server) || ownRunners.has(runnerKeyOf(row));

export async function refuseCommandWhileEarlierRunner(runners: Pick<Runners, "live">, build = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsCommandSeconds, "command_seconds", COMMAND_SECONDS_FLOOR, "it could end the command with the turn");
}

export async function commandSecondsKnown(runners: Pick<Runners, "live">, build = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every(row => knowsCommandSeconds(row.version, build, row));
}

/** The first release whose runner puts an earlier run's folder in a run's own (RunCreate `files_from_run`,
 *  runner/earlier-folder.ts): one before it would start the run on an empty folder. By OPENCODE_LOGIN_FLOOR's
 *  rule (v0.1.0-beta.1681 was the newest when this was written): it stays above every tag cut before this landed. */
export const FILES_FROM_RUN_FLOOR = "0.1.0-beta.1700";
const knowsFilesFromRun = (version: string | null, server: string, row: RunnerRow): boolean => knowsSince(FILES_FROM_RUN_FLOOR, version, server) || ownRunners.has(runnerKeyOf(row));
/** Refuses a start with `files_from_run` while a runner that does not know it is there. 503 `unavailable`, retryable:
 *  nothing is written. */
export async function refuseFilesFromRunWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsFilesFromRun, "files_from_run", FILES_FROM_RUN_FLOOR, "it could claim this run and start it without the earlier run's files");
}
/** features.files_from_run: true while such a start is not refused for a runner there. */
export async function filesFromRunKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsFilesFromRun(row.version, build, row));
}

/** A disk with a separate server folder needs a runner that reads its mark. */
export const SERVER_FILES_FLOOR = "0.1.0-beta.1850";
export const knowsServerFiles = (row: Pick<RunnerRow, "runner" | "incarnation" | "version">): boolean =>
  knowsSince(SERVER_FILES_FLOOR, row.version, RUNNER_VERSION) || ownRunners.has(runnerKeyOf(row));

export const OPERATOR_SYSTEM_FLOOR = "0.1.0-beta.735";

export function knowsOperatorSystem(version: string | null, server: string = RUNNER_VERSION): boolean {
  return knowsSince(OPERATOR_SYSTEM_FLOOR, version, server);
}

export async function refuseOperatorSystemWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsOperatorSystem, "operator_system", OPERATOR_SYSTEM_FLOOR, "it could claim this run without applying the operator instructions");
}

export async function operatorSystemKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<boolean> {
  return (await runners.live(RUNNER_STALE_MS)).every((row) => knowsOperatorSystem(row.version, build));
}

/** knowsLearn's rule for any field's `floor`: a release of `floor` or later, or a canary that is the server's own build. */
export function knowsSince(floor: string, version: string | null, server: string): boolean {
  if (version === null) return false;
  const parsed = VERSION.exec(version);
  if (parsed === null) return false;
  if (version.includes("+")) return false;
  const pre = parsed[4];
  if (pre !== undefined && CANARY.test(pre)) return version === server;
  if (pre !== undefined && !BETA.test(pre)) return false;
  return buildAtLeast(version, floor);
}

/** features.messages.said and .learn (GET /capabilities) on a server of build `build`: true while every runner seen within
 *  RUNNER_STALE_MS (Runners.live, refusing or not) knows the field (knowsSaid, knowsLearn). The runner that ends a run
 *  reads both, never the server: in a deploy that rolls the server before its runners, an earlier runner keeps the
 *  message's whole `content`, so the server offers neither field until every live runner knows it. A stale row (a runner
 *  that died without its close) does not count. With no runner there both are true: nothing runs until one comes, and
 *  learn: false is taken then too (refuseLearnWhileEarlierRunner). The runner beside a server (no --no-runner) says this
 *  build on its row, and is read by the same rule as any other, as learn: false's refusal reads it. */
export async function messageFieldsKnown(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<{ said: boolean; learn: boolean; expect_mode: boolean }> {
  const live = await runners.live(RUNNER_STALE_MS);
  return { said: live.every((row) => knowsSaid(row.version, build)), learn: live.every((row) => knowsLearn(row.version, build)), expect_mode: live.every((row) => knowsExpectMode(row.version, build)) };
}

/** Refuses a message sent with `learn: false` (runs-over-store.ts message, messagelearn/1) while a runner that does not
 *  know the mark (knowsLearn, against `build`, this server's RUNNER_VERSION) is there: such a runner reads the message
 *  without the mark and keeps its whole content in the run's learning (runner/learning-end.ts), the one thing the field
 *  promises never happens. A host's deploy that rolls the server before its runners (runners in processes of their own)
 *  opens that window.
 *  Every live row counts (Runners.live, within RUNNER_STALE_MS), not the run's current claim alone: the learning end runs
 *  on whichever runner ends the run, which may be a later claim than the one holding it now (a runner drained or
 *  crashed, a lost lease, a follow-up's next claim), and a refusing runner claims again once its words clear. With no
 *  runner there, nothing is refused, as refuseWhileNoRunner: the run queues for the runners a roll starts.
 *  A runner's build is its row's version, the one word on the row that moves with each release (no schema change: the
 *  row's `knows` moves only with a migration). Only a release of LEARN_FLOOR or later, or a canary of this server's own
 *  build, counts (knowsLearn): a server built from main between two releases refuses the mark, its own runners beside it
 *  included, until the release that carries the floor. The refusal is 503 `unavailable`, retryable: nothing is written,
 *  and once every runner knows the mark the same message is taken. */
export async function refuseLearnWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsLearn, "learn: false", LEARN_FLOOR);
}

/** Refuses a message sent with `said` (runs-over-store.ts message, messagesaid/1) while a runner that does not know the
 *  field (knowsSaid, a release of SAID_FLOOR or later or a canary of this server's own build) is there, by
 *  refuseLearnWhileEarlierRunner's rule: such a runner reads the message without `said` and keeps its whole `content`,
 *  the host's text around the person's words, as the owner's correction. Every live row counts, refusing or not; with
 *  no runner there nothing is refused. 503 `unavailable`, retryable: nothing is written, and once every runner knows
 *  `said` the same message is taken. */
export async function refuseSaidWhileEarlierRunner(runners: Pick<Runners, "live">, build: string = RUNNER_VERSION): Promise<void> {
  await refuseWhileEarlierRunner(runners, build, knowsSaid, "said", SAID_FLOOR);
}

/** The first release whose runners run each harness added since runners said their build (runners.version), by the id
 *  its entry registers: agy from 0.1.0-beta.105, the first image it is baked into (#4604); Muse from
 *  0.1.0-beta.1180, a few releases past the latest as it was added, so none without it counts; Grok
 *  Build from the release that carries it. A runner of an earlier build
 *  refuses its claim of one, and the run fails for good (harness_not_allowed): in a deploy that rolls the server before
 *  its runners, the server offers the harness while they cannot run it. A harness added later is named here, by the
 *  release that carries it, before that release is tagged. A harness not named here runs on every runner. */
export const HARNESS_FLOORS: ReadonlyMap<string, string> = new Map([
  ["agy", "0.1.0-beta.105"],
  ["muse", "0.1.0-beta.1180"],
  ["grok", "0.1.0-beta.1200"],
]);

/** Whether a runner whose row says `version` runs `harness` on a server of build `server` (RUNNER_VERSION): one with no
 *  floor (HARNESS_FLOORS), on any runner; else on a runner of the server's own build, or one that knows the floor by
 *  knowsLearn's rule (a release of the floor or later, or a canary of the server's own build). The server's own build
 *  counts as such: a dev build's runner beside it says the same version (main's package.json, the last release's), and
 *  runs every harness its server offers. */
export function runsHarness(version: string | null, harness: string, server: string = RUNNER_VERSION): boolean {
  const floor = HARNESS_FLOORS.get(harness.trim().toLowerCase());
  return floor === undefined || version === server || knowsSince(floor, version, server);
}

/** Why a run of `harness` would fail on a runner here now, or undefined: the words name each live runner (Runners.live,
 *  within RUNNER_STALE_MS, refusing or not) that does not run it (runsHarness, against `build`, this server's
 *  RUNNER_VERSION). Every live row counts: any of them may claim the run, and each of its later turns. With no runner
 *  there, nothing: the run queues for the runners a roll starts. A harness with no floor reads no row. */
export async function harnessBehind(runners: Pick<Runners, "live">, harness: string, build: string = RUNNER_VERSION): Promise<string | undefined> {
  const floor = HARNESS_FLOORS.get(harness.trim().toLowerCase());
  if (floor === undefined) return undefined;
  const earlier = (await runners.live(RUNNER_STALE_MS)).filter((row) => !runsHarness(row.version, harness, build));
  if (earlier.length === 0) return undefined;
  const which = earlier.map((row) => `${row.runner} at ${row.version || "no version"}`).join(", ");
  return `A runner of an earlier build is there (${which}): it does not run the harness ${harness}, so a run of it would fail (a release ${floor} or later runs it, as does a runner of this server's own build; this server is ${build}). Try again once every runner runs such a build.`;
}

/** Refuses a start of, or a message to, a run of `harness` while a runner that does not run it is there (harnessBehind):
 *  such a runner would claim it and fail it for good. 503 `unavailable`, retryable: nothing is written, and once every
 *  runner runs it the same request is taken. */
export async function refuseHarnessWhileEarlierRunner(runners: Pick<Runners, "live">, harness: string, build: string = RUNNER_VERSION): Promise<void> {
  const why = await harnessBehind(runners, harness, build);
  if (why !== undefined) throw new ApiError("unavailable", why, { retry_after_ms: PRESENCE_RENEW_MS });
}

/** Why a run of `harness` is not run here for the user its runs have (harness-own-user.ts), as the runners that can claim
 *  say they keep them (runnersIsolation), and whether that can change by itself (`unsaid`: one that is starting says so
 *  within seconds); undefined where it is run. With none there, nothing: the run queues, and the runner that claims it
 *  checks itself. A harness that needs no user of its own, or a server not in the image, reads no row. */
export async function harnessSharesUser(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">, harness: string, env: NodeJS.ProcessEnv = process.env): Promise<{ readonly why: string; readonly unsaid: boolean } | undefined> {
  if (!needsOwnUser(harness) || env[IMAGE_ENV] !== "1") return undefined;
  const { kind } = await runnersIsolation(runners, settings);
  const why = kind === "none" ? undefined : ownUserRefusal(harness, kind, true);
  return why === undefined ? undefined : { why, unsaid: kind === "unsaid" };
}

/** Refuses a start of, or a message to, a run of `harness` that is not run here for its user (harnessSharesUser), nothing
 *  written: 409 `harness_not_allowed`, or 503 `unavailable`, retryable, while a runner has not said. */
export async function refuseHarnessSharingUser(runners: Pick<Runners, "live">, settings: Pick<Settings, "all">, harness: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const shares = await harnessSharesUser(runners, settings, harness, env);
  if (shares?.unsaid) throw new ApiError("unavailable", shares.why, { retry_after_ms: PRESENCE_RENEW_MS });
  if (shares) throw new ApiError(HARNESS_NOT_ALLOWED, shares.why, { details: { harness } });
}

/** Capabilities' `harnesses` with each one a live runner of an earlier build does not run (harnessBehind), or that is not
 *  run here for its runs' user (harnessSharesUser), served `available: false`, its `reason` those words, as a start of it
 *  is refused then. One already unavailable keeps its own reason (what its owner does about it); a read that fails leaves
 *  the offer as it was, but for one that needs a user of its own: how its runs are kept is then not known. */
export async function offersRunnersRun<T extends { readonly id: string; readonly available: boolean; readonly reason?: string }>(runners: Pick<Runners, "live">, offers: readonly T[], build: string = RUNNER_VERSION, settings?: Pick<Settings, "all">, env: NodeJS.ProcessEnv = process.env): Promise<T[]> {
  return Promise.all(offers.map(async (offer) => {
    if (!offer.available) return offer;
    const why = (await harnessBehind(runners, offer.id, build).catch(() => undefined))
      ?? (settings && await harnessSharesUser(runners, settings, offer.id, env).then((shares) => shares?.why, () => ownUserRefusal(offer.id, "unsaid", true)));
    return why === undefined ? offer : { ...offer, available: false, reason: why };
  }));
}

/** The refusal both fields share: 503 `unavailable` naming each live runner whose build does not know `field`. */
async function refuseWhileEarlierRunner(runners: Pick<Runners, "live">, build: string, knows: (version: string | null, server: string, row: RunnerRow) => boolean, field: string, floor: string, harm = "it could apply this message and would keep its content in the run's learning"): Promise<void> {
  const earlier = (await runners.live(RUNNER_STALE_MS)).filter((row) => !knows(row.version, build, row));
  if (earlier.length === 0) return;
  const which = earlier.map((row) => `${row.runner} at ${row.version || "no version"}`).join(", ");
  throw new ApiError("unavailable", `A runner of an earlier build is there (${which}): ${harm}, as it does not know ${field} (a release ${floor} or later knows it, as does a canary of this server's own build; this server is ${build}). Send it again once every runner runs such a build.`, { retry_after_ms: PRESENCE_RENEW_MS });
}

/** The code a run fails with when no runner here could take it (its error's code, and a launch's refusal's). */
export const RUNNER_REFUSED_CODE = "runner_refused";
const REFUSED_END = `${RUNNER_REFUSED_CODE}: `;
/** The summary of a queued run failed because no runner here can take it (Runs.failUnclaimed): the code, then `words`. */
export const refusedEnd = (words: string): string => `${REFUSED_END}${words}`;
/** The words of a summary refusedEnd wrote, or undefined for any other (store-view.ts errorOfRow). */
export const refusedEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(REFUSED_END) ? summary.slice(REFUSED_END.length) : undefined;
