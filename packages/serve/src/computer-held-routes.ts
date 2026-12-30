// A run's computer, from the owner's side: POST /v2/runs/{id}/computer/call sends it one protocol call through the
// computer call channel (computer-channel.ts) and answers what it answered, for any running run whose computer speaks the
// protocol. A run started with `hold: true` holds its computer for its owner (computer-held.ts has the contract): POST
// /v2/runs/{id}/start starts its agent, and POST /v2/runs/{id}/computer/release lets the computer go. The run read's
// computer field says where the hold is (`held`).
//
// Each route writes a command row and waits for the run's runner to deal with it: taken by the commit that writes what came
// of it to the run's journal, or refused in words. Nothing is kept in this process, so any server answers the same.
//
// They are the owner's: the server's token or the owner's session. A run never holds the server's token (runner/main.ts
// RUNNER_ONLY), so no run's agent reaches its own computer this way: it drives it through its tools.
import { browserHeld } from "./browser-hold.js";
import { callComputer, callIssues, type ChannelOptions, type ChannelStore, sendRow, TAKE_MS } from "./computer-channel.js";
import { type ComputerCallOptions, type ComputerCallStore, computerHoldOf, entriesOf, runOver } from "./computer-commands.js";
import { untilOf } from "./computers-held.js";
import { COMPUTER_RELEASE, COMPUTER_START, heldIn, heldRefused, type HeldState, holdIssues } from "./computer-held.js";
import { type Definition, settingOfDefinition } from "./computer-setting.js";
import { ApiError, invalid } from "./errors.js";
import { runComputerField } from "./run-computer.js";
import { type RunLaunch, readLaunchBody } from "./run-launch.js";
import type { RunRow, Store } from "./store/index.js";
import { liveOf } from "./store-view.js";
import { unknownFields } from "./validate.js";
import { readKept } from "./workspace/computer-kept.js";
import { existingUse } from "./workspace/existing-computer.js";
import type { ExistingMachine } from "./workspace/existing-for-claim.js";
import { BODY_FIELDS } from "./body-fields.js";

export { holdIssues };

/** The routes' names in serve's route table. */
export const HELD_ROUTES: ReadonlySet<string> = new Set(["startRun", "callRunComputer", "releaseRunComputer"]);

/** The slice of the store the routes read and write. */
export type HeldStore = ComputerCallStore & ChannelStore & Pick<Store, "runs">;

/** Where the routes read from, their clock, and how often and how long they wait for the runner (a test's own). */
export type HeldOptions = ComputerCallOptions & ChannelOptions;

/** The hold run `runId`'s launch asked for, or undefined when it holds no computer. */
async function holdOfRun(store: Pick<Store, "runs">, runId: string): Promise<RunLaunch["hold"]> {
  return store.runs.launch(runId).then((row) => readLaunchBody(row.body)?.hold, () => undefined);
}

/** The run read's `computer.held`: where the run's hold is ("starting" until its computer first comes up held), its
 *  minutes, when it lapses with no call, and why it ended when no release did; `agent: false` for a computer held with no
 *  agent (POST /v2/computers/held). Undefined for a run that holds none. */
export async function heldField(store: HeldStore, runId: string, options: HeldOptions = {}): Promise<{ state: HeldState | "starting"; minutes: number; until?: string; why?: string; agent?: false } | undefined> {
  const hold = await holdOfRun(store, runId);
  if (!hold) return undefined;
  const agent = hold.agent === false ? { agent: false as const } : {};
  const read = heldIn(await entriesOf(store, runId, options));
  if (!read) return (await runOver(store, runId)) ? { state: "released", minutes: hold.minutes, ...agent } : { state: "starting", minutes: hold.minutes, ...agent };
  // A run that ended while it held its computer (a stop, a failure) let it go with its end, its hold writing no why: a
  // cancel of the run (POST /runs/{id}/cancel) says `cancel`, a failure `lost` (the computer went with its run).
  const endedHeld = read.state !== "released" && (await runOver(store, runId));
  const state = endedHeld ? "released" : read.state;
  const row = endedHeld && !read.why ? await store.runs.get(runId) : undefined;
  const why = read.why ?? (row?.outcome === "cancelled" ? "cancel" : row?.state === "failed" ? "lost" : undefined);
  return { state, minutes: read.minutes, ...(state === "released" ? {} : { until: new Date(read.until).toISOString() }), ...(why ? { why } : {}), ...agent };
}

/** Whether parked run `runId`'s computer of `kind` was let go: a park's claim releases it but for a desktop, a phone or a
 *  sandbox kept for the resume, until its keep's time (workspace/computer-kept.ts). A browser's is said on its own read.
 *  The keep's `until` was stamped on the store's clock (Kept.until), so its time is judged on it, as the run's computer
 *  view judges it (server.ts getRunComputer); a clock that can't be read judges no time, as that view does. */
async function releasedAtPark(store: Pick<Store, "settings" | "sealedKeys">, runId: string, kind: string): Promise<boolean> {
  if (kind === "browser") return false;
  const kept = await readKept(store.settings, runId).catch(() => undefined);
  if (!kept || kept.kind !== kind || kept.ended === true || kept.ending === true) return true;
  const at = await store.sealedKeys.clock().catch(() => undefined);
  return at !== undefined && at >= kept.until;
}

/** The run read's `computer` field (`{ computer }`, or nothing for a run with none): its revision's computer setting, else
 *  the one its place says; released once a stop let it go, or while the run is parked with it let go (releasedAtPark); taken_over while the owner holds its desktop or phone (computerHoldOf, read from the run's
 *  journal only while that computer is up) or its browser (browserHeld, one settings read while it is up); with `held` for a run that holds its computer for its owner. The journal is
 *  read at most once, and not at all for a run that neither can be taken over nor holds. A run on a computer that exists
 *  already: existingRead. A computer held with no agent has the `until` its held read names (computers-held.ts untilOf):
 *  its limits.max_seconds' time where that is before its minutes' end. `view` is the run read so far; `existing`: false where the caller knows that its start named none. */
export async function runComputerRead(store: HeldStore & Pick<Store, "agents" | "settings" | "sealedKeys">, runId: string, view: Record<string, unknown>, { existing: named = true, ...options }: HeldOptions & { readonly existing?: boolean } = {}): Promise<{ computer?: Record<string, unknown> }> {
  const run = await store.runs.get(runId);
  const existing = run && named ? await existingOf(store, runId) : undefined;
  if (run && existing) return { computer: await existingRead(store, run, existing, view) };
  const setting = run ? settingOfDefinition(((await store.agents.revision(run.revisionId))?.body ?? {}) as Definition)?.computer : undefined;
  if (!setting) return {};
  const error = view.error as { code?: unknown; message?: unknown } | null | undefined;
  // A stop lets the run's computer go (the run's row is final until a follow-up queues it again); a park keeps a desktop,
  // a phone or a sandbox only for its keep's time.
  const released = run?.state === "stopped" || (run?.state === "parked" && (await releasedAtPark(store, runId, setting.kind)));
  const read = { id: runId, status: String(view.status), ...(error && typeof error.code === "string" ? { error: { code: error.code, message: String(error.message ?? "") } } : {}), ...(released ? { released } : {}) };
  // The run's journal, read at most once for the whole field (the hold and `held` both read it), and only when one needs
  // it: a long run's every poll would pay for a read that grows with it.
  let journal: Promise<Awaited<ReturnType<typeof entriesOf>>> | undefined;
  const once: HeldOptions = { ...options, entries: () => (journal ??= entriesOf(store, runId, options)) };
  // Who drives, only while the computer is up: a desktop's or a phone's hold from the run's journal; a browser's from the
  // one row its live view's take keeps (browser-hold.ts); a sandbox is never taken over.
  const takeable = setting.kind === "desktop" || setting.kind === "phone";
  const up = runComputerField(setting, read)?.state === "ready";
  const hold = !up ? "agent" : takeable ? await computerHoldOf(store, runId, once) : setting.kind === "browser" && (await browserHeld(store.settings, runId)) ? "person" : "agent";
  const field = runComputerField(setting, read, (_, state) => (hold === "person" ? "taken_over" : state));
  if (!field) return {};
  const held = await heldField(store, runId, once);
  // An agent's held run keeps its hold's `until`: its labels are its caller's own, and its runner holds it to none.
  const until = held?.agent === false && held.until !== undefined ? untilOf({ run_id: runId, status: read.status, labels: run!.labels, computer: { held } }) : undefined;
  return { computer: { ...field, ...(held ? { held: { ...held, ...(until ? { until } : {}) } } : {}) } };
}

/** The computer that exists already which run `runId`'s launch names (RunCreate `computer`), or undefined. */
const existingOf = (store: Pick<Store, "runs">, runId: string): Promise<ExistingMachine | undefined> =>
  store.runs.launch(runId).then((row) => readLaunchBody(row.body)?.existingComputer, () => undefined);

/** The run read's `computer` for a run on `machine`, one that exists already: the provider it is at, never its id. It is
 *  `starting` until it has answered the run's claim, whether the run is queued or its runner waits for the machine, and
 *  `released` while the run waits on its person, a stopped turn's included: the runner has let go of it, and the run has it
 *  still. */
async function existingRead(store: Pick<Store, "settings">, run: RunRow, machine: ExistingMachine, view: Record<string, unknown>): Promise<Record<string, unknown>> {
  const error = view.error as { code?: unknown; message?: unknown } | null | undefined;
  const read = { id: run.id, status: String(view.status), ...(error && typeof error.code === "string" ? { error: { code: error.code, message: String(error.message ?? "") } } : {}), released: run.state === "parked" || run.state === "stopped" };
  const use = await existingUse(store.settings, machine, run, liveOf(run, Date.now()));
  const { state, why } = runComputerField({ kind: "sandbox", provider: machine.provider }, read, (_, now) => (use.in_use && use.answered_at !== undefined ? now : "starting"))!;
  return { kind: "sandbox", provider: machine.provider, existing: true, state, ...use, ...(why === undefined ? {} : { why }) };
}

/** The body as an object: 422 otherwise. */
function fieldsOf(body: unknown): Record<string, unknown> {
  const given = body ?? {};
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new ApiError("input_invalid", "the body is a JSON object");
  return given as Record<string, unknown>;
}

/**
 * One of the routes (HELD_ROUTES, by its name in serve's route table) for run `runId`.
 * - callRunComputer: the channel's answer (callComputer), the computer's own: `{ ok: true, value }` or `{ ok: false,
 *   error }`. 422 for a method the protocol does not have.
 * - startRun, releaseRunComputer: 404 for a run that holds no computer, and for a release of one already let go; 409
 *   computer_not_live when the hold is not where the route needs it (not up yet, already started, released). A start of a
 *   run whose model kept it from running at its create: 409 agent_not_runnable, in its create's words (hold.refused).
 * Either: 503 when the runner took no row in time.
 */
export async function heldRoute(name: string, runId: string, body: unknown, store: HeldStore, options: HeldOptions = {}): Promise<unknown> {
  const fields = fieldsOf(body);
  if (name === "callRunComputer") {
    const issues = callIssues(fields);
    if (issues.length) throw invalid(issues);
    if (await existingOf(store, runId)) throw new ApiError("computer_not_live", `run ${runId} works on a computer that exists already, and this server sends it the agent's calls alone: call it where it was made`);
    return callComputer(store, runId, { method: fields.method as string, params: (fields.params ?? {}) as Record<string, unknown>, ...(typeof fields.sealed_as === "string" ? { sealed_as: fields.sealed_as } : {}) }, options);
  }
  const issues = unknownFields(fields, name === "startRun" ? BODY_FIELDS.startRun : BODY_FIELDS.releaseRunComputer);
  if (issues.length) throw invalid(issues);
  const hold = await holdOfRun(store, runId);
  if (!hold) throw new ApiError("not_found", `run ${runId} holds no computer: a run started with hold: true holds one`);
  // Its model kept it from running at its create: its agent never starts, in the words its create would have said, and
  // nothing is sent, so its computer still takes calls and its release (computer-held.ts).
  if (name === "startRun" && hold.refused) throw heldRefused(hold.refused);
  const read = heldIn(await entriesOf(store, runId, options));
  const over = await runOver(store, runId);
  if (name === "releaseRunComputer" && (over || read?.state === "released")) throw new ApiError("not_found", `run ${runId}'s computer was already let go`);
  if (over || read?.state === "released") throw new ApiError("computer_not_live", `run ${runId}'s computer was let go${read?.why === "timeout" ? `: no call came for ${read.minutes} minutes` : ""}`);
  if (read === undefined) throw new ApiError("computer_not_live", `run ${runId}'s computer is not up yet: the run waits for a runner to claim it`);
  if (name === "startRun" && read.state !== "waiting") throw new ApiError("computer_not_live", `run ${runId}'s agent has already started`);
  const start = name === "startRun";
  await sendRow(store, runId, { kind: start ? COMPUTER_START : COMPUTER_RELEASE, body: {} }, options.takeMs ?? TAKE_MS, options.pollMs);
  return { held: { state: start ? "started" : "released" } };
}
