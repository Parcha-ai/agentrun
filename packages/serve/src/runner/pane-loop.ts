import { servedProviderOfHost } from "../model-charger.js";
import { drainReportsFor, queuedReport } from "./end-reports.js";
import { refusalMoney } from "../host-cap.js";
import { BUDGET_EXHAUSTED, turnAdmission } from "./turn-limits.js";
// EXPERIMENTAL (a run started with `pane: "codex"`, AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane, a person's own Codex
// session whose agent loop runs here on the runner, for their TUI to attach to from wherever they are.
//
// The claim runs one session (codex-attach.ts: the one thing that differs by CLI) until a person stops the run, or until nothing has used it for
// PANE_IDLE_MS: no TUI attached, no model request, no command in the sandbox. Then the run parks, and an attach wakes it
// (the server's attach route). A closed laptop is a TUI gone: the session and a turn it was in go on.
//
// What outlives the claim is the journal's: the session's files (Codex's threads in its home's sessions/, only ever
// appended to) are mirrored into the run's
// journal as they grow (MIRROR_MS) and written back into a fresh home at the next claim, so a runner's restart, a park
// and a TUI's `resume` find every thread as it was. Each model request is booked on the run (runner.request and
// runner.turn, as the native loop books them) and refused past its cap. Commands run in a sandbox made when the session
// first needs one, the agent's workspace mounted (workspace/paths.ts agentWorkspaceKey: one folder for every pane of the
// agent, never a run's own), and let go when idle (codex-attach.ts sharedBox): no sandbox is held.
//
// The agent's repository (its launch's `repo`) is cloned into that workspace at a claim when it has no .git
// (agent-repo.ts), and the session is given the agentrun MCP server (pane-mcp.ts): push_branch and open_pull_request,
// the server's own git and GitHub calls, since the agent never holds a GitHub token.
import { auditData } from "../onepassword/audit.js";
import { leaseFor } from "../onepassword/lease.js";
import { paneSecrets } from "../onepassword/pane-secrets.js";
import { FOLDER_SYNC_FAILED, HOST_PHASE, MODEL_REQUEST_UNSENT, SECRET_AUDIT } from "../timeline/index.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type StorageWrite } from "@earendil-works/pi-durable";
import type { ModelProxyHooks } from "@parcha/agentrun-kernel/host";
import { bookRequest, CUT_AT_HOLD, type InFlight, type InputRead, ratedSessions, type Refusal, RUNNER_RECORDS, type RunSessions, type SessionRecord, STOPPED_RULE, stoppedCachedOf } from "@parcha/agentrun-kernel";
import { CAP_REFUSAL_CODE, checkRaise, EndReports, planCapModel, runCap, type RunCapOptions, type RunTools, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { putAgentAttach } from "../agent-attach.js";
import { warnNoUsage } from "../print.js";
import { composePaneInstructions, generatedSections, LAYERS_LEAD } from "./pane-instructions.js";
import { archilRegionsEnabled, claimArchilEnv, keepPaneDisk, loadArchilSettings, noExecRegionOf, withArchilRegion } from "../archil-settings.js";
import { attachSlot, CLAUDE_CLI, paneMessageRefusal } from "../attach-clis.js";
import { planBeforeRun, PLAN_PROVIDER } from "../chatgpt-plan.js";
import { runRevision } from "../default-tools.js";
import { paneRaiseIssue } from "../run-limits.js";
import type { RunLaunch } from "../run-launch.js";
import type { RunPatch } from "../store/store.js";
import { archilWhereHeld, archilMount, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { scratchFolder } from "../workspace/paths.js";
import { instructionLayersRead, paneDiskOf, paneDiskRefusal, panePlacementRefusal, paneTakeOver } from "../workspace/pane-folder.js";
import { deskWriter } from "../workspace/desk-write.js";
import { refuseLinkedFolders } from "../workspace/folder-links.js";
import { openRunWorkspace } from "../workspace/run-workspace.js";
import { archilWorkspace } from "../workspace/archil.js";
import { keepMirrors, mirrorKey } from "./repo-mirror.js";
import { capSessionSpend } from "./adapter-loop.js";
import { adapterRunGate, capModelOf, claimLiveAt, mcpOriginsOf, mcpReachOf } from "./adapter-run-spec.js";
import { claimMetering, mcpWhereHeld } from "./mcp-run.js";
import { mcpNameOf } from "../tool-names.js";
import { cloneAgentRepo, type PushOptions } from "./agent-repo.js";
import { type ClaimModelKey, claimMcpGateway, claimModelEnv, claimModelKey, claimOnePasswordTokenAtStart, claimSecrets, holdRunKey, keyedAtClaim, withoutModelKeys } from "./claim-secrets.js";
import { activityClock, type ActivityClock } from "./activity-clock.js";
import { paneActivity } from "./pane-activity.js";
import type { CodexBox } from "./codex-attach.js";
import { githubAppAccess } from "./github-app.js";
import { journalEntries } from "./journal-reader.js";
import { KINDS, paneBudgetNowOf, PANE_LAYERS, PANE_LAYERS_UNREAD, PANE_TURN, toolCalls } from "./journal-kinds.js";
import { foldCapRaiseState } from "./cap-raise-state.js";
import { failureOf } from "./failure-of.js";
import { GENERATION_WAIT_MS, openRouterGenerationCost } from "./openrouter-generation.js";
import { sharedLive } from "./live-row.js";
import { endedBy, PaneUnprepared, PaneUnstarted, stopEnd, type Claim, type Command, type CommandOutcome, type LoopFactory } from "./loop-contract.js";
import { stopSignalled } from "./run-death.js";
import { LoopStop } from "./loop/loop-stop.js";
import { runCostOf } from "./metrics.js";
import { TOOL_PLANE_ENV } from "../tool-plane.js";
import { until } from "../until.js";
import { bookedIn, type Ledger, type PaidBooking } from "../paid-calls.js";
import type { ComputeLedger } from "../compute-cost.js";
import { unclosed } from "./book-cut.js";
import { journalSessions } from "./sessions.js";
import { deniedText } from "../refusal-words.js";
import { PANE_MCP_NAME, PANE_MCP_TOKEN_ENV, startPaneMcp, type PaneMcp, type PaneMcpOptions, type PaneServer, type PaneServerTool } from "./pane-mcp.js";
import { RUN_ENDED, SESSION_GONE } from "./codex-front.js";
import type { PaneSlot } from "./run-child-host.js";
import { bindDirectWeb } from "../web-run.js";
import { directFor } from "../direct-tools.js";
import { ownMcpChargers, platformAbsorbed } from "../absorbed.js";
import { capAbsorbs } from "../prices.js";
import { PANE_STATE, PANE_STATE_BUDGET, PANE_STATE_CEILING, paneDriverOf, ROLLOUT, type PaneHost, type PaneSession } from "./pane-drivers.js";
import { CHECKOUT_MS } from "./pr-checkout.js";
import { holdClaimed, mustHold } from "./redact.js";
import { SpecHolds } from "./spec-holds.js";
import { lostNote } from "./final-sync.js";
import { isFenced } from "./store-port.js";
import type { LostCopy } from "../workspace/synced-folder.js";
import { paneGetsOperatorToken, runOperatorGithub } from "./operator-github.js";
import { withRunToken } from "../onepassword/run-token.js";
import { commandGrantsAllowed } from "./run-env.js";
import { bashPolicyOf } from "../bash-read-only.js";
import { claimSubagents } from "../subagents-setting.js";
import { repoMintOf } from "./repo-token.js";
import { PANE_SESSION } from "./pane-session.js";

const ROOT = ROOT_CONVERSATION_ID;
const MARK = "agentrun.pane";
import { rolloutCover, type Open, type RolloutCover } from "./pane-rollout-cover.js";
import { withoutChangedThinking } from "../rollout-words.js";
export { paneModel, ROLLOUT, type PaneTimes } from "./pane-drivers.js";

/** A pane's end on a person's stop or a cancel: over for good either way (outcome 'cancelled'), since a pane takes no
 *  message that could reopen it; its words still say which. */
const paneEnd = (cancel: boolean | undefined) => ({ ...stopEnd(true), summary: endedBy(cancel) });

/** A pane's sandbox's mount check: an agent's sandbox mounts its run's folder, so it has one (only a computer held with
 *  no agent has none, and no pane runs on one). */
const mountCheckOf = <C>(box: { readonly check?: C }): C => {
  if (box.check === undefined) throw new Error("this pane's sandbox holds no run folder, so the workspace can't be read through it");
  return box.check;
};

/** How long a pane goes with nothing using it before it parks. */
export const PANE_IDLE_MS = 30 * 60_000;
/** How long a pane's session goes with nothing working before its turn reads ended: past the gap between a model's
 *  answer and the tool call it asks for, or the CLI's next request. */
export const PANE_TURN_SETTLE_MS = 1_500;
/** How long a runner's shutdown waits for the threads' last mirror. */
const LAST_MIRROR_MS = 10_000;
/** How often the home's thread files are read for what they gained. */
export const MIRROR_MS = 2_000;
/** Where Codex keeps its threads in its home: the default of restoreThreads and mirrorThreads, whose callers name their
 *  driver's. */
const SESSIONS = "sessions";

/** The pane's web tools, the server's own on the claim's `env` (pane-web.ts), loaded at the first search or page. */
const serverWeb = (env: NodeJS.ProcessEnv, redact: (text: string) => string): NonNullable<PaneMcpOptions["web"]> => ({
  web_search: async (args, signal) => (await import("./pane-web.js")).paneSearch(env, args, signal, redact),
  web_fetch: async (args, signal) => (await import("./pane-web.js")).paneFetch(env, args, signal, redact),
});

/** `web` with each call's paid requests booked on the run's one ledger under that call (paid-calls.ts bookedIn), as the
 *  adapter loop books a headless run's host tool calls: `ledgerOf(callId)` is the call's ledger, undefined before the
 *  pane's cap is set, where a paid request is refused unsent. */
export const bookedWeb = (web: NonNullable<PaneMcpOptions["web"]>, ledgerOf: (callId: string) => Ledger | undefined, under?: WebUnder): NonNullable<PaneMcpOptions["web"]> => ({
  web_search: (args, signal, callId) => bookedCall(ledgerOf(callId), under, "web request", (each) => web.web_search(args, each, callId), signal),
  web_fetch: (args, signal, callId) => bookedCall(ledgerOf(callId), under, "web request", (each) => web.web_fetch(args, each, callId), signal),
});

/** The agent's MCP servers served on the pane with each call booked on the run's one ledger under that call, as bookedWeb
 *  books the web tools: the claim's gateway holds a priced tool's price there before it leaves and settles it once it
 *  left, a price of 0 included, as it does for a headless run. `ledgerOf(callId)` undefined (before the pane's cap is
 *  set): a priced tool is refused unsent, an unpriced one runs as before. */
export const bookedServers = (servers: readonly PaneServer[], ledgerOf: (callId: string) => Ledger | undefined, under?: WebUnder): PaneServer[] =>
  servers.map((server) => ({
    ...server,
    tools: server.tools.map((tool) => ({ ...tool, call: (args, signal, callId) => bookedCall(ledgerOf(callId), under, "MCP call", (each) => tool.call(args, each, callId), signal) })),
  }));

/** One call of the pane's on `ledger` (paid-calls.ts bookedIn). With `under`: refused unsent once the run is ending, and
 *  stopped by it and waited for while under way. */
const bookedCall = <T>(ledger: Ledger | undefined, under: WebUnder | undefined, what: string, tool: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> => {
  if (!under) return bookedIn(ledger, () => tool(signal));
  if (under.ending.aborted) return Promise.reject(new Error(`The run is ending: no ${what} is sent.`));
  const call = bookedIn(ledger, () => tool(AbortSignal.any([signal, under.ending])));
  under.calls.add(call);
  void call.finally(() => under.calls.delete(call)).catch(() => undefined);
  return call;
};

/** The run's hold on the pane's web calls (bookedWeb): `ending` stops each under way (its provider's request aborted, so
 *  a paid one is settled at its hold) and sends no more; `calls`, those under way. */
export type WebUnder = { readonly ending: AbortSignal; readonly calls: Set<Promise<unknown>> };

/** How long the run's end waits for its paid web requests to settle once they are stopped, before it settles any still
 *  open at its hold itself. */
const PAID_SETTLE_MS = 10_000;
/** How long the run's end waits to learn whether a storage error ended its paid-tools session (reopenPaid). */
const PAID_CLOSE_WAIT_MS = 1_000;
/** How long a claim waits for the values granted to its agent (pane-secrets.ts prime) before it serves the pane anyway. */
const PRIME_MS = 10_000;

/** The run's workspace as a section source is told it: none where the run and its agent have none. */
async function paneWorkspace(store: PaneHost["store"], runId: string): Promise<{ workspace?: string }> {
  const workspace = await store.runs.workspace(runId);
  return typeof workspace === "string" ? { workspace } : {};
}

/** A pane's runner.request for model request `turn`, as its cap answered it: the charger the cap names on it whenever it
 *  names one, as a headless run's runner.request carries it (the kernel's runner.ts), so the spend of a provider this
 *  server absorbs, which holds no reservation, is told apart before any sample; and the ledger id of the turn
 *  reservation it holds. */
export function paneRequestData(turn: number, answer: { readonly reservation?: { readonly id: string }; readonly chargedBy?: string } | undefined | void, model: string, holdUsd?: number, noUsageUsd?: number) {
  return {
    turn, ...(answer?.reservation && { ledgerId: answer.reservation.id }), ...(answer?.chargedBy !== undefined && { charged_by: answer.chargedBy }),
    model, aggregate: true, ...(holdUsd !== undefined ? { heldUsd: holdUsd } : {}), ...(noUsageUsd !== undefined ? { noUsageUsd } : {}),
  };
}

/** A pane run's cap, held as a headless run's is (the kernel's runCap): a provider this server pays itself
 *  (AGENTRUN_ABSORBED_PROVIDERS, absorbed.ts absorbedProviders) counts against neither its cap nor its turn budget,
 *  unless the run's own MCP servers book under its name (`own`, absorbed.ts ownMcpChargers): absorbing applies only to
 *  chargers the platform assigns. Once the claim has held a model key of the run's own (`modelKey`), only the providers
 *  that never bill that key (prices.ts absorbedOffKey). */
export function paneCap(options: RunCapOptions, own: ReadonlySet<string>, modelKey?: Pick<ClaimModelKey, "everHeld">) {
  const providers = platformAbsorbed(process.env, own);
  const absorbs = capAbsorbs(providers, process.env, () => modelKey?.everHeld() ?? false);
  const sessions = options.rateOf ? ratedSessions(options.sessions, options.rateOf, options.servedBy) : options.sessions;
  return {
    ...runCap({ ...options, absorbs }),
    settledSpend: () => capSessionSpend(sessions, PANE_SESSION, new Set([...providers].filter(absorbs)), true),
  };
}

/**
 * The ledger a pane's sandboxes' time is booked on (compute-cost.ts ComputeLedger), as a headless run's computer time is:
 * each step through `paid()`, the pane's paid-tools session on the cap's one rule, once it is set (`opened`). Until then the
 * cap can't judge (`judges` false): nothing is held ahead, and each step waits for it. A claim that ends before then (a
 * failed setup, a runner's stop) says so (`never`): every wait fails rather than holding on for good, and what its
 * sandboxes ran stays owed, for the run's next claim to book. `pause`: the cap has no room for a sandbox's next stretch.
 * `opened` after `never`, or `never` after `opened`, changes nothing.
 */
export function paneBoxLedger(paid: () => PaidBooking | undefined, pause: (refusal: Refusal) => Promise<void>): { readonly ledger: ComputeLedger; opened(): void; never(): void } {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  ready.catch(() => undefined);
  const booking = async (): Promise<PaidBooking> => {
    await ready;
    return paid()!;
  };
  return {
    ledger: {
      paid: {
        admit: async (request) => (await booking()).admit(request),
        settle: async (id, usd, options) => (await booking()).settle(id, usd, options),
      },
      judges: () => paid() !== undefined,
      judged: () => ready,
      pause,
    },
    opened: () => open(),
    never: () => fail(new Error("the pane's claim ended before its ledger was opened")),
  };
}


/** How many claims of an open-egress pane may be handed back because its start could not read a workspace disk
 *  instruction layer (PANE_LAYERS_UNREAD), each before its CLI starts: the miss after them ends the run failed, in words
 *  that say the instruction layers could not be read. Its own count, apart from the runner's self-close budget
 *  (run-death.ts RUN_SELF_CLOSE_RESUMES), which such a hand-back never spends (LoopEnd `unstarted`). */
export const LAYER_READ_RETRIES = 4;

/** The layers an open pane's journal kept (PANE_LAYERS), or undefined where it kept none or what it kept isn't theirs. */
function layersKept(data: unknown): { workspace?: string; agent?: string } | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const { workspace, agent } = data as { workspace?: unknown; agent?: unknown };
  if ((workspace !== undefined && typeof workspace !== "string") || (agent !== undefined && typeof agent !== "string")) return undefined;
  return { ...(typeof workspace === "string" ? { workspace } : {}), ...(typeof agent === "string" ? { agent } : {}) };
}
export function createPaneLoop(launch: RunLaunch, host: PaneHost): LoopFactory {
  return (deps) => {
    const redact = mustHold(deps.redact, "A pane");
    const stop = new LoopStop("latest");
    const stopping = new AbortController();
    let wake: (() => void) | undefined;
    const idleMs = host.paneTimes?.idleMs ?? PANE_IDLE_MS;
    const mirrorMs = host.paneTimes?.mirrorMs ?? MIRROR_MS;
    // A raise of the run's cap, taken by the claim once it has read the run's records (raiseOn): one delivered before waits
    // for that (`read`), for a row answered "later" is not handed on again in this claim. A claim that ends first leaves it.
    let raiseOn: ((command: Command) => Promise<CommandOutcome>) | undefined;
    let readNow: () => void = () => {};
    const read = new Promise<void>((resolve) => (readNow = resolve));
    return {
      command: async (command) => {
        if (command.kind === "raise") {
          await read;
          return raiseOn ? raiseOn(command) : { later: "the pane ended before it read the run: its next claim takes the raise" };
        }
        return { refused: paneMessageRefusal(launch.pane) };
      },
      stop: async (reason) => {
        stop.move({ type: "stop", reason });
        stopping.abort();
        wake?.();
        const { settled } = stop.snapshot;
        await settled?.catch(() => undefined);
      },
      start(claim) {
        const work = async () => {
          // The run's own 1Password token, asked as the claim starts, before anything below awaits: a message that replaces
          // it while the pane is set up reaches the run's next claim, never this one's commands.
          const onepasswordAtClaim = claimOnePasswordTokenAtStart({ store: host.store, sealKey: host.sealKey }, claim, (values) => deps.redact!.carry(claim.runId, values));
          const journal = deps.journal(claim);
          const ctx = withAbortSignal(deps.signal, BACKGROUND_CONTEXT);
          // What the journal's writes go under: the claim's signal, but for a runner's shutdown's last mirror (lastMirror).
          let writeCtx = ctx;
          let rooted = false;
          let sequence = Promise.resolve();
          // `entries` in one commit: all of them or none (a state take's pieces and its files' records, and the words its
          // mirror said of it). The patch and the command taken are the last entry's.
          const commitEntries = (entries: readonly { readonly kind: string; readonly data: unknown }[], patch?: RunPatch, take?: number, checkActivity?: () => void) => {
            const write = async () => {
              checkActivity?.();
              const writes: StorageWrite[] = [];
              if (!rooted && !(await journal.conversation(ROOT, checkActivity ? ctx : writeCtx))) writes.push({ type: "conversation", value: { id: ROOT } } as StorageWrite);
              let id: Awaited<ReturnType<typeof journal.mintId>> | undefined;
              for (const { kind, data } of entries) {
                id = await journal.mintId();
                writes.push({ type: "entry", value: { id, conversationId: ROOT, kind, data } } as StorageWrite);
              }
              checkActivity?.();
              if (id !== undefined && (patch || take !== undefined)) journal.stage({ effect: id, ...(patch ? { run: patch } : {}), ...(take !== undefined ? { take: [{ command: take, effect: id }] } : {}) });
              const result = await journal.commit([writes], () => {}, checkActivity ? ctx : writeCtx);
              if (result.kind === "refused" && !result.stored) throw result.refused;
              rooted = true;
            };
            const written = sequence.then(write);
            sequence = written.catch(() => undefined);
            return written;
          };
          // Entries of `kind`, each of `datas`, in one commit (commitEntries).
          const appendAll = (kind: string, datas: readonly unknown[], patch?: RunPatch, take?: number) => commitEntries(datas.map((data) => ({ kind, data })), patch, take);
          const append = (kind: string, data: unknown, patch?: RunPatch, take?: number) => appendAll(kind, [data], patch, take);
          // Its sandbox's release gave up the folder's last copy: said on the run's root, under the claim. A person's stop
          // writes the run's end before that release ends, and the end lets the claim go, so the note then goes in at that
          // end (copyLostAfterEnd: this entry alone, and never once the run was claimed again).
          const sayCopyLost = async (lost: LostCopy, provider: string, deadlineMs: number): Promise<void> => {
            const note = lostNote(lost, provider, deadlineMs, redact);
            try {
              await append(FOLDER_SYNC_FAILED, note);
            } catch (error) {
              if (!isFenced(error) || !(await host.store.runs.copyLostAfterEnd(claim, note))) throw error;
            }
          };
          const interrupted = () => deps.signal.aborted || stop.snapshot.reason?.kind === "claim-lost" || stop.snapshot.reason?.kind === "shutdown";
          const previous = await journalEntries(journal, ctx);
          if (previous.some((e) => e.kind === KINDS.end)) return { state: "ended" as const };
          // A stop or a cancel that woke a parked pane ends it here, before a session (and the sandbox its eager connection
          // makes) is started only to be stopped.
          const asked = (await host.store.commands(claim.runId, 0)).find((one) => (one.kind === "stop" || one.kind === "cancel") && one.takenAt === null && one.refused === null);
          if (asked) {
            const end = paneEnd(asked.kind === "cancel");
            await append(KINDS.end, end, { ...end, costUsd: runCostOf(previous as never).usd }, asked.id);
            return { state: "stopped" as const };
          }
          const run = await host.store.runs.get(claim.runId);
          if (!run) throw new Error("The pane's run no longer exists.");
          const stored = await host.store.agents.revision(run.revisionId);
          if (!stored) throw new Error("The pane's revision no longer exists.");
          // As the run runs it (default-tools.ts runRevision): its start's own denies (RunCreate tool_settings) over its
          // agent's tool settings, which the pane's gate reads.
          const revision = runRevision(stored, launch);
          // What the run booked, this claim's requests added as they are: its spend for the cap and its end. Each added one
          // carries the conversation it is written in (the run's), as bookedSpend pairs a request with its answer by
          // conversation and turn: one without it never answers an earlier claim's request, leaving the spend unknown.
          const booked: { kind: string; conversationId?: unknown; data?: unknown }[] = [...previous];
          const bookedOne = (kind: string, data: unknown) => booked.push({ kind, conversationId: ROOT, data });
          // The run's whole cost: its model requests and its paid web requests (the paid-tools session's, booked below).
          const spend = () => runCostOf(booked as never).usd;
          // The pane's own model requests are on the root; its paid web requests in a session of their own, numbered apart.
          const atRoot = (e: { conversationId?: unknown }) => String(e.conversationId) === String(ROOT);
          const turnOf = (data: unknown) => (data as { turn?: unknown } | undefined)?.turn;
          // A request an earlier claim sent and never booked (its claim lost while it streamed) is booked cut now, at the
          // most it may have cost (its hold), or at an unknown price with none: never read as free.
          const answered = new Set(previous.filter((e) => e.kind === RUNNER_RECORDS.turn && atRoot(e)).map((e) => turnOf(e.data)));
          for (const cutOne of previous.filter((e) => e.kind === RUNNER_RECORDS.request && atRoot(e) && !answered.has(turnOf(e.data)))) {
            const { turn: cutTurn, heldUsd } = cutOne.data as { turn?: unknown; heldUsd?: unknown };
            const data = { turn: cutTurn, usd: null, cut: true, aggregate: true, ...(typeof heldUsd === "number" ? { bookedUsd: heldUsd, rule: CUT_AT_HOLD, atMost: true } : {}) };
            await append(RUNNER_RECORDS.turn, data);
            bookedOne(RUNNER_RECORDS.turn, data);
          }
          // Only the committed cap is spendable. A ceiling bounds raises but grants no room on its own.
          let { capUsd, ceilingUsd } = paneBudgetNowOf(launch, previous);
          const raised = foldCapRaiseState(previous);
          let lastRaise = raised.lastRaise;
          let waitingAt = raised.budget?.data.pending.cap_usd;
          raiseOn = async (command) => {
            const body = command.body as { capUsd?: unknown; ceilingUsd?: unknown } | null;
            const usd = typeof body?.capUsd === "number" ? body.capUsd : Number.NaN;
            const answer = checkRaise({ capUsd, ...(lastRaise ? { lastRaise } : {}) }, usd);
            if (answer.refused !== undefined) return { refused: answer.refused };
            let nextCeiling = ceilingUsd;
            if (ceilingUsd !== undefined) {
              const issue = paneRaiseIssue(ceilingUsd, usd, body?.ceilingUsd);
              if (issue) return { refused: issue.message };
              if (answer.raised && typeof body?.ceilingUsd === "number") nextCeiling = body.ceilingUsd;
            }
            // Take the row and journal the two figures together. In-flight requests keep their original holds.
            await append(KINDS.raise, { capUsd: answer.raised ? usd : capUsd, takes: [command.id], ...(nextCeiling !== undefined ? { ceilingUsd: nextCeiling } : {}) }, undefined, command.id);
            if (answer.raised) {
              capUsd = usd;
              ceilingUsd = nextCeiling;
              lastRaise = { to: usd };
            }
            return { taken: true };
          };
          readNow();
          // The raises that waited for this claim count from its first request.
          await deps.delivered;

          // What the claim holds for the sandbox (the run's Archil keys, the sandbox's own requests) outlives it: a runner's
          // stop lets the sandbox go first (recording the folder's modes and links with those keys), then drops them. A lost
          // claim drops them at once, since another runner may hold the run now.
          const held = new AbortController();
          const drop = () => held.abort(deps.signal.reason);
          const cut = () => void (stop.snapshot.reason?.kind !== "shutdown" && drop());
          deps.signal.addEventListener("abort", cut, { once: true });
          if (deps.signal.aborted) cut();
          const holds = new SpecHolds();
          holds.logTo((line) => host.log?.(`pane ${claim.runId}: ${line}`));
          const driver = paneDriverOf(launch.pane);
          const { cli, name } = driver;
          let session: PaneSession | undefined;
          // The turn's listener and its settle timer (below): let go before the session stops, on every way out, so a stop's
          // own end of work never writes a turn after the run's state is set.
          let stopTelling: (() => void) | undefined;
          let settling: ReturnType<typeof setTimeout> | undefined;
          const quietTurn = () => {
            stopTelling?.();
            stopTelling = undefined;
            clearTimeout(settling);
          };
          let scratchHome: string | undefined;
          let paneSlot: PaneSlot | undefined;
          let mirror: ((drain?: boolean, last?: boolean) => Promise<void>) | undefined;
          // The repository's mirror keep (keepMirrors, below), which may run on behind the pane with the run's token: its own
          // signal, cut with the claim's, and cut and waited out before the claim's holds go (finally), so it never fetches
          // or removes a generation after the token is revoked or the disk let go.
          const keeping = new AbortController();
          const keepCut = () => keeping.abort(held.signal.reason);
          held.signal.addEventListener("abort", keepCut, { once: true });
          let mirrored: Promise<string | undefined> | undefined;
          // A runner's shutdown aborts the claim's signal but still holds the claim until the loop returns: the threads' last
          // growth (what Codex wrote as it stopped) is mirrored under it then, bounded, before the home is deleted, so the
          // next claim restores the thread whole. A lost claim writes nothing more.
          const lastMirror = async (drained: boolean) => {
            if (stop.snapshot.reason?.kind !== "shutdown" || !mirror) return;
            writeCtx = withAbortSignal(AbortSignal.timeout(LAST_MIRROR_MS), BACKGROUND_CONTEXT);
            await mirror(drained, true).catch((error: unknown) => host.log?.(`pane ${claim.runId}: its threads' last growth could not be mirrored at the runner's stop: ${(error as Error)?.message ?? error}`));
          };
          let paneMcp: PaneMcp | undefined;
          // The run's one ledger for the pane's paid web requests (set once the cap's rule is, below), and the Harness its
          // paid-tools session is written through, once a paid request opened it.
          let panePaid: PaidBooking | undefined;
          let paidHarness: Harness | undefined;
          // The claim's MCP for the agent's own servers (below, once opened): its jobs a submit left running are settled at
          // the run's end (settlePaid).
          let agentMcp: { settleOpen(): Promise<void> } | undefined;
          // Once the paid-tools session is set up (below): opens it again when a storage error ended it, and answers whether
          // it did. A reopened session's open books each step the failed one left open, as a later claim's open would.
          let reopenPaid: (() => Promise<boolean>) | undefined;
          // The pane's sandboxes' time on the same ledger (paneBoxLedger), once the cap's rule is set (panePaid). The session's
          // sandbox's loss, told in the cap's words when the cap has no room for its next stretch: it is let go, as a sandbox
          // its provider lost is, and the next need's sandbox is refused in the cap's words until a raise gives it room
          // (computeMeter's before), as a headless run parks at its cap.
          let capLost: ((words: string) => void) | undefined;
          const boxPaid = paneBoxLedger(() => panePaid, async (refusal) => {
            host.log?.(`pane ${claim.runId}: its sandbox goes, its cap has no room for its next stretch: ${refusal.refuse}`);
            capLost?.(refusal.refuse);
          });
          // Each sandbox's claim, whose settle books its time since its last stretch and lets its hold go: run before the
          // run's cost is read (settlePaid), so the end's cost holds the sandboxes' time, as a headless run's beforeRelease.
          const boxClaims: { readonly settle?: () => Promise<void> }[] = [];
          // The pane's web calls and agent's MCP calls under way, and the paid requests admitted on the ledger and not yet
          // settled (by id, at what each was sent for). The run's end stops the calls and waits for them to settle, then
          // settles any request still open at its hold (the most it may have cost), before it books the run's cost: a stop
          // never leaves a paid request out of that cost, nor one whose provider answers after the end, when the paid-tools
          // session is closed and nothing is booked.
          const webEnding = new AbortController();
          const webCalls = new Set<Promise<unknown>>();
          const openPaid = new Map<string, number>();
          // The session's last sandbox's release while it runs (makeBox): a push waits it out, and so does the claim's end.
          let boxGoing: Promise<unknown> | undefined;
          // The bookings of requests a person stopped part way that wait on OpenRouter's record of what each cost (below,
          // afterRequest). The run's end waits for them as it does for its paid web requests (PAID_SETTLE_MS), then ends
          // their asking, so each still waiting is booked at the stop's bound before the run's cost is.
          // Every booking under way is waited for, so none is left out of the run's cost.
          const stoppedEnding = new AbortController();
          const bookings = new Set<Promise<unknown>>();
          const settleStopped = async () => {
            if (bookings.size > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([Promise.allSettled([...bookings]), new Promise((resolve) => (timer = setTimeout(resolve, PAID_SETTLE_MS)))]);
              clearTimeout(timer);
            }
            stoppedEnding.abort();
            await Promise.allSettled([...bookings]);
          };
          const reports = drainReportsFor(launch.features) ? new EndReports(deps.signal) : undefined;
          const settlePaid = async () => {
            // A command may already have started the last release before session.stop. As in makeBox, a person's
            // stop can end the run first. Otherwise settle the sandbox's time only after the delete answers.
            if (boxGoing) await until(boxGoing, stopping.signal).catch(() => undefined);
            boxPaid.never();
            await Promise.allSettled(boxClaims.map((one) => one.settle?.()));
            webEnding.abort();
            if (webCalls.size > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([Promise.allSettled([...webCalls]), new Promise((resolve) => (timer = setTimeout(resolve, PAID_SETTLE_MS)))]);
              clearTimeout(timer);
            }
            // Each job an agent's MCP call left running (a submit's) that no answer said had ended, at its hold or at an
            // unknown charge, as a headless run's end settles them (mcp-gateway.ts settleOpen): before the fallback below,
            // which knows only a number.
            await agentMcp?.settleOpen().catch((error: unknown) => host.log?.(`pane ${claim.runId}: its MCP calls' open jobs could not be settled: ${(error as Error)?.message ?? error}`));
            // A storage error (a refused write of a settle above) ends the paid-tools session, and every settle after it fails
            // on the same session. Opened again, its open books each step still open once (the kernel's bookCut): a settle
            // the store refused is written as it was asked, receipt and all, and any other step as a later claim's open
            // would book it (a pending job at its hold, or unknown with its receipt). None is left out of the run's cost,
            // and the fallback below has nothing of the failed session's left to settle.
            if (openPaid.size > 0) {
              const reopened = await reopenPaid?.().catch((error: unknown) => {
                host.log?.(`pane ${claim.runId}: its paid-tools session could not be opened again: ${(error as Error)?.message ?? error}`);
                return false;
              });
              if (reopened) openPaid.clear();
            }
            // At its hold, as a request that threw after it was sent is settled (paidRequest).
            for (const [id, heldUsd] of [...openPaid]) {
              await panePaid?.settle(id, heldUsd).then(
                () => openPaid.delete(id),
                (error: unknown) => host.log?.(`pane ${claim.runId}: its paid request ${id} (a web request or an MCP call) could not be settled at its hold: ${(error as Error)?.message ?? error}`),
              );
            }
          };
          try {
            // The session's home, fresh (Codex's home): its files written back from the journal.
            let home: string;
            if (driver.claimSlot && host.takePaneSlot) {
              paneSlot = await host.takePaneSlot();
              if (!paneSlot) return { state: "interrupted", unstarted: true } as const;
              home = paneSlot.root;
            } else {
              home = join(scratchFolder(host.data, run.agentId, claim.runId), "pane", String(claim.epoch));
              // Asked before the first removal; the home is noted for the end's removal only once it passed.
              await refuseLinkedFolders(host.data, home);
              scratchHome = home;
              await rm(home, { recursive: true, force: true });
            }
            const sessionHome = join(home, driver.home);
            const paneRun = { agentId: run.agentId, runId: claim.runId, ...(paneSlot ? { slotRoot: home } : {}) };
            const sessions = driver.sessionsOf?.(host, paneRun) ?? driver.sessions;
            const cover = rolloutCover(() => deps.redact.carried(claim.runId)?.heldValues?.() ?? []);
            const sizes = sessions !== undefined ? await restoreThreads(sessionHome, previous, sessions, cover) : new Map<string, number>();
            // The files the CLI rewrites in place (agy's SQLite conversations), written back whole from the journal's newest
            // snapshot of each.
            const stateRecords = previous.filter((entry) => entry.kind === PANE_STATE).map((entry) => (entry.data ?? {}) as Record<string, unknown>);
            const acp = driver.state ? await import("@parcha/agentrun-harness-acp") : undefined;
            // Past a claim's budget, its files come back as of the last take the journal holds, never none.
            if (driver.state && acp) acp.restoreState(sessionHome, stateRecords, { lastGood: true });
            // Its real path, taken now, before the CLI starts: the mirror reads beneath it alone (mirrorThreads).
            await mkdir(sessionHome, { recursive: true, mode: 0o700 });
            const sessionHomeReal = await realpath(sessionHome);
            // What the CLI needs before its start (Codex's runner binary), made now, while the workspace is mounted and
            // the repository cloned (it needs neither).
            // Its failure is the CLI not put in place (PaneUnprepared), never the CLI's own error nor its model's.
            const prepared = driver.prepare ? driver.prepare(host).catch((error: unknown) => Promise.reject(new PaneUnprepared(error))) : Promise.resolve(undefined);
            prepared.catch(() => undefined);

            // The run's model route, as any claim of the run reads it (adapter-run-spec.ts).
            // A pane offers the server's web_search and web_fetch whatever its agent grants (runs-over-store.ts resolves them
            // on its plane), so its keys and its gate are read as of a revision that grants both: the web keys saved in
            // Settings are scoped to the tools that use them (run-secrets.ts keysFor).
            const grants = (revision.body as { tools?: readonly string[] }).tools ?? [];
            const webRevision = { ...revision, body: { ...(revision.body as object), tools: [...new Set([...grants, "web_search", "web_fetch"])] } };
            const toolEnv = await claimSecrets({ webResult: host.webResult, store: host.store, sealKey: host.sealKey, env: host.env, redact: deps.redact, handBack: deps.handBack, signal: deps.signal }, webRevision as never, launch, claim.runId);
            const runKey = await claimModelKey({ store: host.store, sealKey: host.sealKey, env: host.env }, claim.runId);
            if (keyedAtClaim(runKey)) withoutModelKeys(toolEnv);
            if (runKey) holdRunKey(deps.redact, runKey);
            holdClaimed(deps.redact, toolEnv);
            const modelEnv = claimModelEnv(host.env, [toolEnv], runKey, claim);
            // The run's resolved tool plane (its web tools' providers, kept in its launch), as a headless claim hands it
            // (cli-run-spec.ts cliRunEnv), never the runner's own: the pane's web_search and web_fetch read it there.
            delete modelEnv[TOOL_PLANE_ENV];
            if (launch.plane && Object.keys(launch.plane).length) Object.defineProperty(modelEnv, TOOL_PLANE_ENV, { value: JSON.stringify(launch.plane), enumerable: true, writable: true, configurable: true });
            const body = revision.body as { model?: string; instructions?: unknown };
            // The CLI's model, as its driver chooses it (Codex's on Codex's wire).
            const model = await driver.model({ launch, revisionModel: body.model, env: modelEnv, host, redact });
            const modelName = model.name;
            // The session's one model as the cap prices it: every request of the session goes on it (the session's policy).
            const capModel = model.route ? capModelOf(model.route) : planCapModel(modelName, "openai-responses", null);
            await planBeforeRun(modelEnv, model.plan ? { provider: PLAN_PROVIDER } : undefined);

            // The agent's disk: its Archil disk where the server keeps one (Mode 2), else this machine.
            const archilSettings = await loadArchilSettings(host.store, host.env);
            const mode: 1 | 2 = archilSettings === undefined ? 1 : 2;
            // EXPERIMENTAL: the workspace's disk, where the run's workspace has one (pane-folder.ts): the agent's workspace
            // is there, with the disk's desk/ and repos/ read-only at /ws beside it, in place of the agent's own disk.
            const regional = archilRegionsEnabled(host.env);
            const paneDisk = archilSettings === undefined ? undefined : await paneDiskOf(host.store, claim.runId, run.agentId, archilSettings.region, regional);
            const missing = archilSettings && panePlacementRefusal(paneDisk, host.env);
            if (missing) throw new Error(missing);
            // A disk the launch names (kind launch) where the workspace keeps its panes on another: refused, never swapped
            // for the workspace's (the start refuses it too; this is for a workspace disk made after the start).
            if (paneDisk && launch.archilDisk && launch.archilDisk.kind !== "agent" && launch.archilDisk.diskId !== paneDisk.diskId) throw new Error(paneDiskRefusal(launch.archilDisk.diskId, paneDisk.diskId));
            // A workspace disk can become ready after admission checked the agent's computer.
            // Use the region checked at start, even if this runner's default is different.
            const checkedRegion = launch.paneDiskRegion ?? launch.archilDisk?.region;
            if (regional && paneDisk && checkedRegion !== paneDisk.region) {
              throw new Error(`This pane's launch did not confirm computer readiness for the workspace disk in ${paneDisk.region}. Start a new pane to check that region.`);
            }
            const diskOfRun = paneDisk ? { launch: regional
              ? { kind: "workspace" as const, diskId: paneDisk.diskId, region: paneDisk.region }
              : { kind: "launch" as const, diskId: paneDisk.diskId } } : launch.archilDisk ? { launch: launch.archilDisk } : {};
            const archil = archilSettings === undefined
              ? undefined
              : await archilWhereHeld({ settings: archilSettings, keys: host.store.sealedKeys, sealKey: host.sealKey, signal: held.signal, env: host.env, mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS }, ...(host.mountControl ? { control: host.mountControl } : {}), run: { claim, agentId: run.agentId, ...diskOfRun, store: host.store }, ...(host.makeArchilDisk ? { makeDisk: host.makeArchilDisk } : {}) });
            holds.hold({ archil, keys: archil });
            if (regional && paneDisk && launch.archilDisk?.kind !== "workspace") await keepPaneDisk(host.store.settings, claim, paneDisk);
            const noExec = noExecRegionOf(archil);
            // The workspace's and the agent's AGENTS.md on the workspace disk, read from here on, beside the pane's setup (its
            // first read on a cold disk takes seconds), and awaited where its instructions are put together.
            // A pane whose computer has open egress (or keeps one this server does not read) is told the layers its first claim
            // read, kept in its journal (PANE_LAYERS), at every later claim: a file written on the disk after its start, by a
            // caller who may not drive it, never reaches its next turn on the open network. Other panes read them at each claim.
            const openPane = launch.egress !== undefined || launch.unreadEgress !== undefined;
            // One kept that isn't readable as layers is told as none, never read from the disk again.
            const keptEntry = openPane ? previous.findLast((e) => e.kind === PANE_LAYERS && atRoot(e)) : undefined;
            const keptLayers = keptEntry === undefined ? undefined : layersKept(keptEntry.data) ?? {};
            const layersRead = keptLayers !== undefined || (paneDisk !== undefined && archil !== undefined)
              ? keptLayers !== undefined
                ? Promise.resolve({ layers: keptLayers, unread: [] as string[] })
                : instructionLayersRead(archil!.disk, run.agentId, (line) => host.log?.(`pane ${claim.runId}: ${line}`), host.paneTimes?.layerMs)
              : undefined;
            // The agent's workspace, not the run's folder: every pane of the agent mounts the one folder, so its work (its
            // repository's checkout) outlives each run. One live pane per agent (the start's rule, Runs.create `pane`).
            const ws = archil === undefined
              ? await openRunWorkspace({ mode: 1, folder: "agent", agentId: run.agentId, runId: claim.runId, data: host.data, log: (line: string) => host.log?.(line) })
              : await openRunWorkspace({ mode: 2, folder: "agent", ...(paneDisk !== undefined ? { view: true } : {}), agentId: run.agentId, runId: claim.runId, archil, redact, log: (line: string) => host.log?.(line) });
            // A pane folder found held at the mount: taken over from a dead box by the server alone, never forced.
            const archilTakeOver = paneDisk !== undefined && archil !== undefined ? paneTakeOver(archil, { signal: held.signal }) : undefined;
            holds.hold({ ws });

            // A sandbox each time the session needs one: the claim's computer, made anew (its own create request), the
            // agent's workspace mounted. Its mount credential is the claim's, revoked at the claim's end, not at each release.
            // Started now (startNow): a sandbox left for later is made at the run's first tool call of it, and a pane's
            // commands come from its Codex session, never from a tool call of the run's.
            let made = 0;
            const paneLive = deps.live && sharedLive(deps.live);
            const claimBox = async (lost?: (words: string) => void) => {
              const again = made++;
              // Its release tries the files not saved once more, but for a claim that is cut: a runner that closes, or that
              // lost the claim, has no time to give them.
              const computer = await host.computerForClaim(
                { runId: claim.runId, epoch: claim.epoch, claim, agentId: run.agentId, revisionId: run.revisionId, ...(launch.toolSettings ? { toolSettings: launch.toolSettings } : {}), place: launch.place, ...(again ? { again } : {}), ...(deps.incarnation ? { holder: { runner: claim.runner, incarnation: deps.incarnation } } : {}) },
                host.store,
                { ...host.computerDeps, mode, noExec, settings: withArchilRegion(host.computerDeps?.settings, archil, claimArchilEnv(host.env)), workspace: ws.workspace, sealKey: host.sealKey, redact, hadComputer: async () => false, startNow: true, ...(deps.passOn ? { passOn: deps.passOn } : {}), ...(paneLive ? { onComputerSilent: paneLive.silent } : {}), signal: held.signal, compute: { ledger: boxPaid.ledger, env: host.env }, ...(archil ? archilMount(archil) : {}), ...(archilTakeOver ? { archilTakeOver } : {}), ...(lost ? { onLost: lost } : {}), releaseCopy: { ...host.computerDeps?.releaseCopy, held: (ms: number) => deps.releaseHeld?.(ms), last: () => !interrupted() }, onCopyLost: sayCopyLost } as never,
              );
              boxClaims.push(computer);
              const box = computer.computer;
              if (!box || box.kind !== "sandbox") {
                await computer.release("ended").catch(() => undefined);
                throw new Error(`A ${name} pane's commands run in a sandbox, and this agent's computer is none.`);
              }
              return { box, fresh: computer.fresh === true, release: () => computer.release("ended") };
            };
            // The session's sandbox while it holds one: a push reads the workspace through it (pushFrom). The last one's
            // release while it runs: its mount holds the disk till it ends.
            let liveBox: Awaited<ReturnType<typeof claimBox>>["box"] | undefined;
            // A sandbox its provider lost is let go (the session's sharedBox), and the next need makes a new one: its commands
            // come from outside the run's tool calls, where the claim starts none in place of a lost one (lostAware).
            // A person's stop: the session's stop never waits on its sandbox's release (Archil's takes about 30 s). The
            // run's end is written first, and the claim waits for the release (boxGoing, in the finally below) before its
            // holds go and it lets the run go: the release ends once, under the claim's holds, as before. Its time is the
            // computer's interval, ended at the delete's answer whenever that comes; a crash before then leaves the
            // interval open for the run's end sweep and the janitor, as any lost runner's computer.
            const makeBox = async (lost: (words: string) => void): Promise<CodexBox> => {
              const { box, release } = await claimBox(lost);
              liveBox = box;
              capLost = lost;
              return {
                client: box.computer.client,
                release: () => {
                  if (liveBox === box) {
                    liveBox = undefined;
                    capLost = undefined;
                  }
                  const going = release();
                  boxGoing = going.catch(() => undefined);
                  if (stop.snapshot.reason?.kind !== "command") return going;
                  going.catch((error: unknown) => host.log?.(`pane ${claim.runId}: the sandbox's release failed: ${(error as Error)?.message ?? String(error)}`));
                  return Promise.resolve();
                },
              };
            };

            // The agent's repository (agent-repo.ts): cloned into the workspace once, when it has no .git, with a token
            // for that one repository the agent never sees; every thread is told what was found or made, or why not.
            // Where the region runs no command, the clone runs in a sandbox this claim starts for it, the workspace
            // mounted (a computer only this claim has run anything in), let go once the clone is done.
            // A workspace's trusted repository operations use the claim's operator tokens even when commands get
            // none. Keep their redaction and release independent of the command environment.
            const operatorGithub = paneGetsOperatorToken(launch.github, (revision.body as { toolSettings?: unknown }).toolSettings)
              ? runOperatorGithub(host, { runId: claim.runId, epoch: claim.epoch, agentId: run.agentId, labels: run.labels }, (token) => deps.redact!.carry(claim.runId, [token]))
              : undefined;
            holds.hold({ github: operatorGithub });
            const onepassword = await onepasswordAtClaim;
            const bashPolicy = bashPolicyOf((revision.body as { toolSettings?: unknown }).toolSettings);
            // Keep masking held values in the bridge and Codex relay even when the runner injects nothing.
            // An explicit agentrun-secret grant is already in env and passes through unchanged.
            const paneCommandEnv = commandGrantsAllowed(host.env, bashPolicy)
              ? withRunToken(operatorGithub?.commandEnv, onepassword)
              : undefined;
            const github = launch.repo === undefined ? undefined : await githubAppAccess(host.store, host.sealKey, launch.input, { run: claim.runId, ...(host.githubApi ? { api: host.githubApi } : {}), hold: (values) => deps.redact.hold(values), repo: launch.repo });
            const repoMint = launch.repo === undefined ? undefined : repoMintOf(github, operatorGithub);
            if (repoMint?.from === "operator") host.log?.(`pane ${claim.runId}: the workspace's run reaches ${launch.repo} with its operator's GitHub token, not the server's App`);
            const repoAccess = {
              workspace: ws.workspace,
              repo: launch.repo,
              ...(repoMint?.mint ? { mint: repoMint.mint } : {}),
              ...(repoMint?.revoke ? { revoke: repoMint.revoke } : {}),
              hold: (secrets: readonly string[]) => deps.redact.hold(secrets),
              ...(host.githubWeb ? { web: host.githubWeb } : {}),
            };
            // The run's repository kept as a full bare mirror at repos/<owner>/<name>.git on the workspace's disk, in
            // generations (repo-mirror.ts keepMirrors), told in the runner's log. Only where Archil runs the exec: in a
            // region with none, no mirror is kept (no computer is started for it). The pane waits for it only when its
            // workspace has no .git yet: then the clone borrows from the generation this keep fetched with the run's own token
            // (agent-repo.ts), and from none when the keep failed.
            if (paneDisk !== undefined && archil !== undefined && !noExec && launch.repo !== undefined && mirrorKey(launch.repo) !== undefined) {
              const say = (line: string) => host.log?.(`pane ${claim.runId}: ${line}`);
              const open = (key: string) => archilWorkspace(archil.disk, key, { image: archil.image, region: archil.region, onCleanupFailed: say, tell: { runId: claim.runId, log: say } });
              mirrored = keepMirrors({ ...repoAccess, open, repo: launch.repo, signal: keeping.signal }).then(
                (kept) => (kept.said.forEach(say), kept.current),
                (error: unknown) => (say(`no mirror kept: ${(error as Error)?.message ?? error}`), undefined),
              );
            }
            const cloning = mirrored !== undefined && (await ws.workspace.stat(".git").catch(() => ({ kind: "file" }))) === undefined;
            const borrowFrom = cloning ? await mirrored : undefined;
            const repoNote = await cloneAgentRepo({
              ...repoAccess,
              ...(borrowFrom !== undefined ? { mirror: borrowFrom } : {}),
              say: (line) => host.log?.(`pane ${claim.runId}: ${line}`),
              signal: held.signal,
              ...(mode === 2 && noExec
                ? {
                    execIn: async () => {
                      const { box, fresh, release } = await claimBox();
                      if (!fresh) {
                        await release().catch(() => undefined);
                        throw new Error("the agent's sandbox is not one this claim started, so the server hands it no GitHub token");
                      }
                      return { workspace: await ws.workspace.attach(box.computer, mountCheckOf(box)), release };
                    },
                  }
                : {}),
            });
            host.log?.(`pane ${claim.runId}: ${repoNote.cloned ? `cloned ${launch.repo} into the agent's workspace` : "no clone made"}`);
            // The revision's MCP servers and any extra servers pinned at pane start, opened as a headless run's are
            // (adapter-run-spec.ts, mcpWhereHeld): their credentials stay in the claim's gateway, here on the runner, and the
            // session reaches each through the pane's MCP server, under the server's own name. Each call passes the run's
            // one gate first, the web tools' (paneGated below). A per_run server the run was handed no credential for is
            // left out, said in the run's log.
            const body0 = revision.body as { tools?: readonly string[]; toolSettings?: unknown };
            const claimMcp = grants.some((grant) => grant.startsWith("mcp:"))
              ? await mcpWhereHeld({
                  claim,
                  store: host.store,
                  sealKey: host.sealKey,
                  grants,
                  ...(launch.paneMcpPin ? { paneMcpPin: launch.paneMcpPin } : {}),
                  // The gateway's one record on the run's root (an unpriced call's "not metered") goes in the pane's journal.
                  harness: { commit: ((change: (tx: unknown) => Promise<unknown>) => change({ appendEntry: async (_conversation: number, entry: { kind: string; data: unknown }) => void (await append(entry.kind, entry.data)) })) as never },
                  toolSettings: body0.toolSettings,
                  work: async () => ws.workspace,
                  launchInput: launch.input,
                  hold: (values) => deps.redact.hold(values),
                  redact,
                  githubAppAccess: (store, key, input) => githubAppAccess(store, key, input, { run: claim.runId, ...(host.githubApi ? { api: host.githubApi } : {}), hold: (values) => deps.redact.hold(values), ...(launch.repo !== undefined ? { repo: launch.repo } : {}) }),
                  ...mcpOriginsOf(host),
                  ...(await mcpReachOf(host)),
                  ...(await claimMcpGateway({ store: host.store, sealKey: host.sealKey, env: host.env }, claim.runId, grants)),
                  say: (words) => host.log?.(`pane ${claim.runId}: ${words}`),
                  ...claimMetering(host, undefined, launch),
                })
              : undefined;
            holds.hold({ passed: claimMcp });
            agentMcp = claimMcp;
            // Each served tool by the name the pane's journal records it under (<server>.<tool>), to its catalog name.
            const servedCatalog = new Map<string, string>();
            const agentServers = new Map<string, PaneServerTool[]>();
            for (const tool of claimMcp?.tools ?? []) {
              const catalog = claimMcp!.catalogOf(tool.name);
              const named = catalog === undefined ? undefined : mcpNameOf(catalog);
              if (!catalog || !named) continue;
              const served: PaneServerTool = {
                name: named.tool,
                description: tool.description,
                input: tool.inputSchema,
                replaySafe: tool.replay === "safe",
                catalog,
                call: async (args, signal, callId) => {
                  const answer = await tool.call(args, { callId, signal } as never);
                  return { ok: answer.isError !== true, text: answer.text };
                },
              };
              servedCatalog.set(`${named.server}.${named.tool}`, catalog);
              agentServers.set(named.server, [...(agentServers.get(named.server) ?? []), served]);
            }
            const servers: PaneServer[] = [...agentServers].map(([name, tools]) => ({ name, tools }));

            // The agentrun MCP server: web_search and web_fetch, the server's own reach of the web past the sandbox's egress, on
            // the claim's keys (the tools' env, Settings-saved web keys among them, as a headless run's web tools read it, with
            // the model's env over it and the run's plane); and, with a repository, push_branch and open_pull_request, the
            // server's git and GitHub on the agent's behalf. modelEnv's own properties are copied whole (a key read later is
            // a getter), and modelEnv itself stays the model's alone.
            const webEnv: NodeJS.ProcessEnv = { ...toolEnv };
            bindDirectWeb(webEnv, directFor(host, launch, claim));
            Object.defineProperties(webEnv, Object.getOwnPropertyDescriptors(modelEnv));
            // Each web call and each call of an agent's server asked of the run's one gate first, as a headless run's is
            // (adapter-run-spec.ts adapterRunGate): the tool settings read at each call (a deny saved since stops it; an MCP
            // tool's pin effect and arguments as the claim's MCP reads them), then the run's tool quotas, counted over the
            // calls the run's journal shows (the pane's are journaled as agentrun.<tool>, a server's as <server>.<tool>),
            // asked as of webRevision. A call the gate would put to a person is refused: a pane's call has no card to wait on.
            const catalogOf = (wire: string) => (wire.startsWith(`${PANE_MCP_NAME}.`) ? wire.slice(PANE_MCP_NAME.length + 1) : servedCatalog.get(wire));
            const paneGate = await adapterRunGate(host.store, claim, webRevision as never, ws.workspace, undefined, {
              facts: undefined,
              ...(launch.toolQuotas?.length ? { quotas: launch.toolQuotas } : {}),
              ...(claimMcp ? { effectOf: (name: string) => claimMcp.effectOf(name), argumentsOf: (name: string) => claimMcp.argumentsOf(name) } : {}),
              catalogOf,
            });
            const paneCalls = async (tool: string | ((name: string, args: unknown) => boolean)) => toolCalls(await journalEntries(journal, writeCtx), typeof tool === "string" ? (name: string) => name === tool || catalogOf(name) === tool : tool);
            const paneGated: PaneMcpOptions["gate"] = async (tool, input, callId) => {
              const answer = await paneGate({ tool, args: input, callId } as never, { ran: paneCalls });
              if (answer === "allow") return undefined;
              if (answer === "deny") return deniedText(tool, undefined, paneGate.permissions.denyFrom(tool));
              if (typeof answer === "object" && "deny" in answer) return answer.deny;
              const because = typeof answer === "object" && answer.because ? ` (${answer.because})` : "";
              return `${paneGate.askedAs?.(tool, input) ?? tool} is set to ask a person first${because}, and a pane's call has no one to ask: it was not run.`;
            };
            // The session's one activity clock: its work (a model request, a request in the sandbox, a call of the pane's MCP
            // server, a person's command) and its TUIs attached. The sandbox goes once nothing has worked for its idle time;
            // the pane parks once, besides, no TUI has been attached for idleMs.
            const clock = activityClock();
            // A web call's and an agent's MCP call's ledger: the run's one, under that call, once the pane's cap is set.
            const paneLedger = (callId: string): Ledger | undefined => (panePaid ? { call: callId, paid: panePaid, ...(launch.raises === "never" ? { raises: "never" as const } : {}) } : undefined);
            const paneUnder: WebUnder = { ending: webEnding.signal, calls: webCalls };
            paneMcp = await startPaneMcp({
              ...(launch.repo !== undefined ? { repo: { ...repoAccess, where: mode === 2 && !noExec ? "disk" : "copy" } } : {}),
              // In Mode 2 the session's sandbox mounts the agent's disk exclusively while it lives: a command on the disk waits
              // behind that mount (archil-exec.ts, past a push's time), and the disk's file API may not have what the sandbox
              // wrote. So a push while it lives copies the git folder out through the sandbox itself, and pushes from the copy
              // here; with none live, the disk is free and the push runs as before.
              ...(launch.repo !== undefined && mode === 2
                ? { pushFrom: pushThroughBox(() => clock, () => liveBox, () => boxGoing, async (live) => ({ workspace: await ws.workspace.attach(live.computer, mountCheckOf(live)), where: "copy" as const })) }
                : {}),
              ...(host.githubApi ? { api: host.githubApi } : {}),
              web: bookedWeb(host.paneWeb?.(webEnv) ?? serverWeb(webEnv, redact), paneLedger, paneUnder),
              gate: paneGated,
              ...(servers.length ? { servers: bookedServers(servers, paneLedger, paneUnder) } : {}),
              // On a workspace disk, desk_write: the server writes shared notes for the pane, whose /ws is
              // read-only (workspace/desk-write.ts).
              ...(paneDisk !== undefined && archil !== undefined ? { desk: deskWriter(archil.disk, run.agentId) } : {}),
              journal: (kind, data) => append(kind, data),
              // A web call or a call of the agent's server is the session's work while it runs, as a model request is.
              work: clock.work,
              redact,
              hold: (secrets) => deps.redact.hold(secrets),
              log: (line) => host.log?.(`pane ${claim.runId}: ${line}`),
            });

            // The turn, told to the run's view (PANE_TURN): busy as its work starts, idle once nothing has worked for the
            // settle time. A pane let go mid-turn (parked, its runner lost) said busy last: it starts between turns.
            const settleMs = host.paneTimes?.turnSettleMs ?? PANE_TURN_SETTLE_MS;
            const superseded = Symbol("pane activity write superseded");
            const turnActivity = paneActivity(
              (previous.findLast((e) => e.kind === PANE_TURN && atRoot(e))?.data as { busy?: unknown } | undefined)?.busy === true,
              (busy, allowed) => commitEntries([{ kind: PANE_TURN, data: { busy } }], undefined, undefined, () => {
                if (!allowed()) throw superseded;
              }).catch((error: unknown) => {
                if (error === superseded) return false as const;
                throw error;
              }),
              (busy, error) => host.log?.(`pane ${claim.runId}: its turn's ${busy ? "start" : "end"} could not be written: ${(error as Error)?.message ?? error}`),
              deps.signal,
            );
            turnActivity.want(false);
            const unwatch = clock.onWork((working) => {
              clearTimeout(settling);
              if (working) return turnActivity.want(true);
              settling = setTimeout(() => turnActivity.want(false), settleMs);
              settling.unref?.();
            });
            stopTelling = () => {
              unwatch();
              turnActivity.close();
            };

            // Each model request judged by the cap's one rule, through the run's booking (runCap, below): its input bound and
            // the output it asks priced at the session's model, beside what the run spent and what its requests in flight
            // hold, its output limited to what the cap has left. Admitted one at a time, so two requests at once never both
            // take room only one fits; one that fits once those in flight settle waits for them; a refusal is the request's,
            // in the rule's words, and a raise sends the next.
            let turn = previous.filter((e) => e.kind === RUNNER_RECORDS.request && atRoot(e)).length;
            const book = async (kind: string, data: Record<string, unknown>) => {
              bookedOne(kind, data);
              await append(kind, data);
            };
            // The run's cap as every run's is held (the kernel's runCap, its run booking): each request judged on what the run's
            // sessions spent (each request at the figure it was booked at, a lost or unpriced answer's among them) and what its
            // requests in flight hold, and one refused for room that those hold waits in the run's line until they settle,
            // never refused at once: Claude Code's terminal UI sends a side request beside each answer, and the one admitted
            // first may hold all the room the cap has left. The pane's model session's records are the claim's booked ones in
            // the run's conversation. `cap` is the claim's, for any other session it books (its tools(), decisions()).
            // The run's paid-tools session (its paid web requests, booked below), by the conversation its key names: an earlier
            // claim's, else this claim's once it opens it.
            const keyOf = (e: { kind: string; data?: unknown }) => (e.kind === KINDS.sessionKey ? (e.data as { key?: unknown; conversation?: unknown } | undefined) : undefined);
            const earlierPaid = booked.find((e) => keyOf(e)?.key === TOOL_SESSION);
            let paidConversation: string | undefined = earlierPaid ? String(keyOf(earlierPaid)?.conversation) : undefined;
            const recordsIn = (conversation: string) => booked.filter((e) => String(e.conversationId) === conversation && (e.kind === RUNNER_RECORDS.request || e.kind === RUNNER_RECORDS.turn || e.kind === "runner.charge")).map((e) => ({ kind: e.kind, data: (e.data ?? null) as SessionRecord["data"] }));
            const paneSessions: RunSessions = {
              keys: () => (paidConversation === undefined ? [PANE_SESSION] : [PANE_SESSION, TOOL_SESSION]),
              read: async (key) => (key === TOOL_SESSION ? (paidConversation === undefined ? [] : recordsIn(paidConversation)) : recordsIn(String(ROOT))),
            };
            const admission = turnAdmission(launch, host.store, claim);
            // The names the run's own MCP servers book under, never absorbed (absorbed.ts platformAbsorbed): the claim budget
            // the server reads (store/turn-limits.ts) leaves out the same.
            const ownChargers = ownMcpChargers((await host.store.mcp.servers()).map((one) => one.name), grants, revision.mcpPin, launch.paneMcpPin);
            const cap = paneCap({ refusalMoney: refusalMoney(launch, host.store, claim.runId), ...admission, ...(admission.turnBudget && { servedBy: servedProviderOfHost }), ...(reports && { reportSignal: reports.signal }), sessions: paneSessions, capUsd: () => capUsd, modelOf: () => capModel, stopped: deps.signal }, ownChargers, runKey);
            const rule = cap.before;
            const reservations = new Map<number, { settle(usd: number | null, provider?: string): Promise<void> }>();
            // What each request this claim sent holds, by its turn: the figure it is booked at, at most (bookRequest).
            const flying = new Map<number, InFlight>();
            // What each request this claim sent counts at if its client stops it part way, or its answer says no usage, by
            // the tokens it can have streamed (the admission's stoppedUsd), never past its hold.
            const stoppedPrices = new Map<number, (streamedTokens: number, input?: InputRead, seenOnly?: boolean, cachedInput?: number) => number>();
            // What each request is booked at, at most, if it ends with no usage reported (Admission.noUsageUsd: a raised
            // gateway model's input and its base ceiling's output), by its turn: below its hold, else absent.
            const noUsages = new Map<number, number>();
            let admitting: Promise<unknown> = Promise.resolve();
            // The pane's paid web requests (a search or a page read through a paid provider) on the run's one ledger, as a
            // headless run's paid tool calls are (adapter-loop.ts): the run booking's paid calls (cap.tools) on the run's
            // paid-tools session (TOOL_SESSION, the one tools_usd reads), so each is judged by the cap's one rule beside the
            // pane's model requests, waits in the same line for room those in flight hold, and is refused, unsent, in the
            // rule's words when it can never fit. Its records join `booked`, where paneSessions reads them for the cap and the
            // run's cost (spend) counts them. Opened at the first paid request, or at once when an earlier claim's are on the
            // journal: its open books a paid request that claim left open, at its hold.
            let toolsOpen: Promise<RunTools> | undefined;
            const openTools = () => (toolsOpen ??= (async () => {
              const harness = await Harness.open(unclosed(journal), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
              paidHarness = harness;
              const sessions = journalSessions(harness, ctx, { flush: () => deps.flush(), claim });
              const writer = await sessions.open(TOOL_SESSION);
              // Its key, on the root, names its conversation: what paneSessions and runCostOf read its records by.
              const named = (await journalEntries(journal, ctx)).find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION);
              if (!named) throw new Error("The pane's paid-tools session has no key on the run's journal.");
              if (paidConversation === undefined) booked.push({ kind: named.kind, conversationId: named.conversationId, data: named.data });
              paidConversation = String((named.data as { conversation?: unknown }).conversation);
              const conversationId = (named.data as { conversation?: unknown }).conversation;
              const teed = {
                ...writer,
                async append(records: Parameters<typeof writer.append>[0]) {
                  await writer.append(records);
                  for (const record of records) booked.push({ kind: record.kind, conversationId, data: record.data });
                },
              };
              return cap.tools(teed, { flush: () => deps.flush() });
            })().catch((error: unknown) => {
              toolsOpen = undefined;
              throw error;
            }));
            const amend: NonNullable<PaidBooking["amend"]> = async (key, price, delivery) => (await openTools()).amend?.(key, price, delivery);
            panePaid = {
              ...(reports && { queuedAmend: queuedReport(reports, amend) }),
              rememberCharge: async (id, receipt) => (await openTools()).rememberCharge?.(id, receipt),
              amend: (key, price, delivery) => reports ? reports.collect(() => amend(key, price, delivery)) : amend(key, price, delivery),
              admit: async (request) => {
                // Under the pane's model session (`under`), as a headless run's paid calls are under theirs (adapter-loop.ts
                // paidUnder): judged beside its requests in flight and never waiting on them, as the one that asked for it
                // may need its answer to end.
                const admitted = await (await openTools()).admit({ ...request, under: PANE_SESSION });
                // A ref already booked opens no step (`booked`): nothing to settle. Else what it is sent for, as paidStep sends
                // it: the admission's fit when the cap gives one (at most the price), else its price (a run with no cap holds
                // $0 and sends it at its price all the same).
                const fit = admitted.fitUsd;
                if (!admitted.booked) openPaid.set(request.id, typeof fit === "number" && Number.isFinite(fit) && fit >= 0 ? Math.min(fit, request.holdUsd) : request.holdUsd);
                return admitted;
              },
              settle: async (id, usd, options) => {
                const settled = await (await openTools()).settle(id, usd, options);
                openPaid.delete(id);
                return settled;
              },
            };
            reopenPaid = async () => {
              const current = paidHarness;
              if (!current) return false;
              // A storage error closes the Harness by itself, its end settling once that close is done: a moment after the
              // call that met the error, so it is waited for, bounded. A session that is still open never settles it.
              let timer: ReturnType<typeof setTimeout> | undefined;
              const end = await Promise.race([current.closed, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), PAID_CLOSE_WAIT_MS)))]);
              clearTimeout(timer);
              if (end?.kind !== "failed" || paidHarness !== current) return false;
              paidHarness = undefined;
              toolsOpen = undefined;
              await openTools();
              return true;
            };
            boxPaid.opened();
            if (paidConversation !== undefined) {
              await openTools().catch((error: unknown) => host.log?.(`pane ${claim.runId}: its paid-tools session could not be opened: ${(error as Error)?.message ?? error}`));
            }
            const hooks: ModelProxyHooks = {
              measures: () => admission.turnBudget !== undefined || capUsd !== undefined,
              beforeRequest: async (request) => {
                const admit = admitting.then(async () => {
                  const next = turn + 1;
                  const requestedAt = capUsd;
                  // The run booking reads the run's spend and its requests in flight itself, in place of these.
                  const answer = await rule({ ...request, key: PANE_SESSION, label: "pane", turn: next, maxTurns: null, spentUsd: 0, inFlight: [] });
                  // Refused in the rule's words, with its code and figures: the proxy tells the cap's refusal by its code,
                  // and a CLI's policy that answers it in its client's words (agy's) names the raise from its figures. A pane
                  // held to its turn's guard with no cap of its own has no raise: a refusal for room is the guard's, in the
                  // words a run's park at the guard says (turn-limits.ts BUDGET_EXHAUSTED) after the code of a refusal for room, with
                  // no figures to name one.
                  if (answer && "refuse" in answer) {
                    const atGuard = admission.turnBudget !== undefined && capUsd === undefined && answer.forGood === false;
                    if (atGuard) throw Object.assign(new Error(`${CAP_REFUSAL_CODE}${BUDGET_EXHAUSTED}`), answer.code ? { code: answer.code } : {});
                    // The pane stays open instead of journaling a budget pause. Remember a refusal for room
                    // at the requested cap only, so a raise during admission already answers it.
                    if (answer.forGood === false && answer.figures) waitingAt = requestedAt;
                    throw Object.assign(new Error(answer.refuse), { ...(answer.code ? { code: answer.code } : {}), ...(answer.figures ? { figures: answer.figures } : {}), ...(answer.hostAmounts && { hostAmounts: true }) });
                  }
                  const holdUsd = answer?.holdUsd;
                  const outputTokensMax = answer?.outputTokensMax;
                  const noUsageUsd = answer?.noUsageUsd !== undefined && holdUsd !== undefined && answer.noUsageUsd < holdUsd ? answer.noUsageUsd : undefined;
                  turn = next;
                  if (answer?.stoppedUsd) stoppedPrices.set(next, answer.stoppedUsd);
                  if (noUsageUsd !== undefined) noUsages.set(next, noUsageUsd);
                  flying.set(next, { turn: next, model: request.model, ...(request.inputTokensMax !== undefined ? { inputTokensMax: request.inputTokensMax } : {}), ...(outputTokensMax !== undefined ? { outputTokensMax } : {}), ...(holdUsd !== undefined ? { holdUsd } : {}) });
                  clock.work.start();
                  try {
                    await book(RUNNER_RECORDS.request, paneRequestData(next, answer, request.model ?? modelName, holdUsd, noUsageUsd));
                  } catch (error) {
                    flying.delete(next);
                    stoppedPrices.delete(next);
                    noUsages.delete(next);
                    clock.work.end(Date.now());
                    await answer?.reservation?.settle(0);
                    throw error;
                  }
                  // A smaller request can fit at the same cap. Once admitted, the pane is no longer waiting.
                  waitingAt = undefined;
                  if (answer?.reservation) reservations.set(next, answer.reservation);
                  // The cap's cut, when it limited the output: what a CLI's policy ends a cut answer in (agy's).
                  return { turn: next, ...(outputTokensMax !== undefined ? { outputTokensMax } : {}), ...(answer?.capCut ? { capCut: answer.capCut } : {}) };
                });
                admitting = admit.catch(() => undefined);
                return admit;
              },
              afterRequest: (usage, ticket, ended) => {
                const booked = bookAfter(usage, ticket, ended);
                bookings.add(booked);
                return booked.finally(() => bookings.delete(booked));
              },
            };
            async function bookAfter(...[usage, ticket, ended]: Parameters<ModelProxyHooks["afterRequest"]>): Promise<void> {
                const at = (ticket as { turn?: number } | undefined)?.turn ?? turn;
                try {
                  // Booked by the one rule every run's requests take (the kernel's bookRequest), at what the cap held for it:
                  // one its client stopped part way (a person's Esc, the CLI gone) counts what it can have streamed, priced
                  // as its admission prices it, and one lost counts its hold: at most its hold, never an unknown, which would
                  // refuse every later request of a capped pane.
                  const held = flying.get(at)?.holdUsd;
                  const stoppedPrice = stoppedPrices.get(at);
                  // One with no usage reported, at most its no-usage figure (noUsages), never past its hold.
                  const noUsage = noUsages.get(at);
                  const booking = ended ? bookRequest(ended, { ...(held === undefined ? {} : { hold: held }), ...(stoppedPrice ? { stoppedPrice } : {}), ...(noUsage === undefined ? {} : { noUsage }) }) : undefined;
                  // One request, as a headless run's runner books it (runner.ts): how its proxy priced it, a price table's
                  // (`estimated`) or the provider's own figure with the table's kept beside it (`tableUsd`), so the run's
                  // basis says `reported` when every request carried the provider's figure. Never `aggregate`: that is a
                  // native or SDK task's one booking for the whole task, which every reader takes as an estimate.
                  // A request a person stopped part way on a model OpenRouter charges for, whose answer's id came (the proxy's
                  // `stoppedGeneration`): booked at what OpenRouter's record of it says it cost, which is what was charged.
                  // OpenRouter stops a provider that supports it at the stop and bills what ran (an Esc during Gemini's
                  // thinking cost a quarter of the bound; one during GPT's reasoning cost nothing). The record comes later,
                  // so the booking waits for it (GENERATION_WAIT_MS), the request holding its hold on the cap meanwhile;
                  // one that never comes, or the run's end first, books the stop's bound as before, never $0. A record
                  // above the bound is booked as it is: it is what OpenRouter charged, and a cap it passes refuses the
                  // next request for room. Any other route's stop books the bound.
                  const generation = booking?.rule === STOPPED_RULE ? usage.stoppedGeneration : undefined;
                  const key = modelEnv.OPENROUTER_API_KEY;
                  const reported = generation && key && capModel.chargedBy === "openrouter" && !stoppedEnding.signal.aborted
                    ? await openRouterGenerationCost({ id: generation, key, waitMs: host.paneTimes?.generationWaitMs ?? GENERATION_WAIT_MS, signal: stoppedEnding.signal })
                    : undefined;
                  const tokens = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite ?? 0 };
                  // Booked with no usage reported (no cost of its own, a model request that went out, not a plan's): its
                  // cap_no_usage line, as a headless run's (print.ts warnNoUsage), so the count is by model and harness.
                  if (booking && booking.usd !== null && usage.usd === null && reported === undefined && !model.plan && ended?.end !== "nothing") {
                    warnNoUsage(claim.runId, driver.cli, { type: "request_end", key: "pane", turn: at, noUsage: { model: modelName, bookedUsd: booking.usd, ...(held === undefined ? {} : { heldUsd: held }), rule: booking.rule } });
                  }
                  const servedHost = admission.turnBudget ? usage.servedHost : undefined;
                  const by = servedProviderOfHost(servedHost);
                  const deployment = servedHost ? { servedHost } : {};
                  // OpenRouter's figure, the bound kept beside it as a reported figure keeps the table's (`tableUsd`).
                  if (reported !== undefined && booking) {
                    await book(RUNNER_RECORDS.turn, { turn: at, usd: reported, usage: tokens, ...deployment, tableUsd: booking.usd, bookedUsd: reported, rule: booking.rule });
                    await reservations.get(at)?.settle(reported, by);
                    return;
                  }
                  await book(RUNNER_RECORDS.turn, { turn: at, usd: usage.usd, usage: tokens, ...deployment, ...(usage.estimated ? { estimated: true } : {}), ...(usage.tableUsd === undefined ? {} : { tableUsd: usage.tableUsd }), ...(booking ? { bookedUsd: booking.usd, rule: booking.rule, ...(booking.atMost ? { atMost: true } : booking.rule === STOPPED_RULE && booking.usd !== null ? { streamed: true } : {}), ...(booking.stoppedCostUsd === undefined ? {} : { stoppedCostUsd: booking.stoppedCostUsd }) } : {}), ...stoppedCachedOf(ended) });
                  await reservations.get(at)?.settle(ended?.end === "lost" && !by ? null : usage.usd ?? booking?.usd ?? null, by);
                } finally {
                  reservations.delete(at);
                  flying.delete(at);
                  stoppedPrices.delete(at);
                  noUsages.delete(at);
                  clock.work.end(Date.now());
                }
            }

            const live = await claimLiveAt(host, claim.runId);
            const hand = {
              put: (handover: Parameters<typeof putAgentAttach>[3]) => {
                deps.redact.hold([handover.token]);
                if (!host.sealKey) throw new Error("A pane runs in its runner's process, which holds the seal key.");
                return putAgentAttach(host.store, host.sealKey, claim, handover);
              },
              drop: () => host.store.agentAttaches.drop(claim, attachSlot(cli)),
            };
            const paneLog = (line: string) => host.log?.(`pane ${claim.runId}: ${line}`);
            // The keys the owner granted this agent, for a command that asks for them: read through the claim's one lease
            // (shared with its MCP servers'), each value carried into the run's redactor before the command starts, each
            // grant or refusal on the run's root by name.
            const sealKey = host.sealKey;
            const secrets = sealKey
              ? paneSecrets({
                  agentId: run.agentId,
                  settings: host.store.settings,
                  lease: () => leaseFor(claim, { store: host.store, sealKey, env: host.env }),
                  carry: (values) => deps.redact.carry(claim.runId, values),
                  audit: (lines) => void appendAll(SECRET_AUDIT, lines.map((line) => auditData(line, Date.now()))).catch((error: unknown) => paneLog(`a key's grant could not be journaled: ${(error as Error)?.message ?? error}`)),
                  // On a workspace's disk the pane reads desk/ at /ws, which every agent's pane writes: a value another agent's
                  // pane wrote there is cut from this pane's views too.
                  ...(paneDisk !== undefined ? { seesOtherAgents: true } : {}),
                })
              : undefined;
            // Every value granted to the agent (on a workspace's disk, to any agent), cut from the start (pane-secrets.ts
            // prime): one an earlier claim's command saved in a workspace this pane reads is shown to no one. Bounded, so a
            // slow 1Password never holds the pane back. `keysUnread`: what this read left uncut, which an open pane's start
            // waits on before it keeps its layers (below).
            let keysUnread: string[] = [];
            if (secrets) {
              const primeMs = host.paneTimes?.primeMs ?? PRIME_MS;
              let timer: ReturnType<typeof setTimeout> | undefined;
              const primed = await Promise.race([secrets.prime(), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), primeMs); })]);
              clearTimeout(timer);
              if (!primed) {
                keysUnread = [`not read in ${primeMs / 1000} s`];
                paneLog(`the keys granted to this agent were not read in ${primeMs / 1000} s: a value saved in its workspace by an earlier command is not cut until a command asks for it`);
              } else if (primed.unread.length) {
                keysUnread = primed.unread;
                paneLog(`not read to cut from the pane's output: ${primed.unread.join(", ")}`);
              }
            }
            // Every pane's CLI is told its layers cut of every value the runner holds (the run's model key, the claim's tool
            // keys, each key granted to the agent once read), an open pane's snapshot as much as a listed pane's read.
            const cutLayers = (from: { workspace?: string; agent?: string }) => ({
              ...(from.workspace !== undefined ? { workspace: redact(from.workspace) } : {}),
              ...(from.agent !== undefined ? { agent: redact(from.agent) } : {}),
            });
            const read = layersRead === undefined ? undefined : await layersRead;
            let layers = read && cutLayers(read.layers);
            if (openPane && keptLayers === undefined) {
              // An open pane's start keeps its layers for good, so it keeps them whole or not at all: a layer that could not
              // be read, or not in time, keeps none, and the claim ends before its CLI starts, handed back to be tried again
              // (no turn has run), so the next claim reads the disk again as this pane's start. Handed back as unstarted (the
              // interrupted backoff, never a self-close), LAYER_READ_RETRIES times; the miss after them ends the run.
              // So too when a key granted to the agent was not read (keysUnread) and there are layers to keep: the journal
              // cuts only what the run carries, so a value in a layer is kept cut only once its key is read.
              const layersUnread = read?.unread ?? [];
              const keysMissed = read !== undefined && (read.layers.workspace !== undefined || read.layers.agent !== undefined) && keysUnread.length > 0;
              if (layersUnread.length || keysMissed) {
                const missed = previous.filter((e) => e.kind === PANE_LAYERS_UNREAD && atRoot(e)).length + 1;
                if (missed > LAYER_READ_RETRIES) {
                  throw new PaneUnstarted(new Error(layersUnread.length
                    ? `The pane's instruction layers could not be read on the workspace disk (${layersUnread.join(" and ")}) on ${missed} claims in a row. A pane with open egress keeps the instructions its start read for good, so it does not start without them.`
                    : `The keys granted to this pane's agent could not be read in 1Password (${keysUnread.join(", ")}) on ${missed} claims in a row, so they could not be cut from the instruction layers it keeps. A pane with open egress keeps the instructions its start read for good, so it does not start before they are cut.`));
                }
                await append(PANE_LAYERS_UNREAD, { unread: layersUnread, ...(keysMissed ? { keys: keysUnread } : {}) });
                paneLog(layersUnread.length
                  ? `open egress: the instructions in ${layersUnread.join(" and ")} on the workspace disk were not read, and this pane keeps its start's instructions for good, so it does not start on this claim (${missed} of ${LAYER_READ_RETRIES} handed back); the next claim reads them again`
                  : `open egress: the keys granted to this agent (${keysUnread.join(", ")}) were not read in 1Password, so they could not be cut from the instructions this pane keeps for good; it does not start on this claim (${missed} of ${LAYER_READ_RETRIES} handed back); the next claim reads them again`);
                await paneSlot?.release();
                return { state: "interrupted" as const, unstarted: true as const };
              }
              // Kept before the CLI starts (a claim that can't keep them ends here, before its first turn), and told as kept:
              // the journal cuts what the run's redactor carries, so this claim is told what every later one will be. A pane
              // with no workspace disk at its start keeps none, so a disk made later is never read for it either.
              // Cut of every value the runner holds (the run's model key, the claim's tool keys), not only what the run carries.
              await append(PANE_LAYERS, layers ?? {});
              layers = layersKept((await journalEntries(journal, ctx)).findLast((e) => e.kind === PANE_LAYERS && atRoot(e))?.data) ?? {};
            }
            if (keptLayers !== undefined) paneLog("open egress: told the workspace disk's instructions as this pane's start read them, not the disk's files now");
            const common = {
              shellBudget: {
                runId: claim.runId,
                judged: boxPaid.ledger.judged!,
                read: async () => {
                  const spentUsd = capUsd === undefined ? null : await cap.settledSpend();
                  return { capUsd, spentUsd, waitingAt };
                },
              },
              serverFacts: host.serverFacts,
              runId: claim.runId,
              ...(operatorGithub || onepassword !== undefined ? { github: {
                commandEnv: paneCommandEnv ?? (async (env: Readonly<Record<string, string>>) => env),
                shown: () => [...(operatorGithub?.shown() ?? []), ...(onepassword !== undefined ? [onepassword] : [])],
              } } : {}),
              claim: {
                signal: AbortSignal.any([deps.signal, stopping.signal]),
                underClaim: <T>(operation: () => Promise<T>) => host.store.runs.withBridgeClaim(claim, operation),
              },
              ...(secrets ? { secrets } : {}),
              makeBox,
              dir: join(home, "private"),
              ...(paneSlot ? { paneSlot } : {}),
              hooks,
              // A request its proxy refused unsent, journaled as such: the CLI's error for it is no request and no cost.
              refused: ({ status, message }: { readonly status: number; readonly message: string }) => {
                append(MODEL_REQUEST_UNSENT, { status, message: redact(message), at: Date.now() }).catch((error: unknown) => paneLog(`a refused request could not be journaled: ${(error as Error)?.message ?? error}`));
              },
              ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
              // Its sub-agents: the run's setting, then its revision's, then the server's (subagents-setting.ts).
              subagents: claimSubagents(launch, (revision.body as { subagents?: unknown }).subagents, host.env),
              ...(live ? { live: { host: live.host, bind: live.bind } } : {}),
              hand,
              clock,
              ...(host.paneTimes?.boxIdleMs !== undefined ? { boxIdleMs: host.paneTimes.boxIdleMs } : {}),
              ...(process.env.PATH ? { path: process.env.PATH } : {}),
              redact,
              log: paneLog,
              // The operator and agent instructions, then what the claim made of its repository,
              // then the sections the runner's sources generate for this claim (pane-instructions.ts).
              instructions: composePaneInstructions({
                operatorSystem: launch.operatorSystem,
                agent: typeof body.instructions === "string" ? body.instructions : "",
                repoNote: repoNote.note,
                // The workspace's and the agent's AGENTS.md on the workspace disk, where the pane is on one.
                ...(layers !== undefined ? { layers } : {}),
                generated: await generatedSections(
                  host.instructionSections ?? [],
                  { runId: claim.runId, agentId: run.agentId, cli: attachSlot(cli), epoch: claim.epoch, ...(await paneWorkspace(host.store, claim.runId)) },
                  paneLog,
                ),
              }),
            };
            // A pane MCP tool call may push or check out a branch (CHECKOUT_MS each way), so it gets their time and some.
            const mcpTimeoutSec = Math.ceil(CHECKOUT_MS / 1000) * 2 + 30;
            const mcp = paneMcp ? { name: PANE_MCP_NAME, url: paneMcp.url, token: paneMcp.token, tokenEnv: PANE_MCP_TOKEN_ENV, tools: paneMcp.tools, timeoutSec: mcpTimeoutSec, servers: paneMcp.servers } : undefined;
            // What the CLI is told, said once per start (sizes and which parts, never the words): a pane that misses a layer
            // shows it here.
            paneLog(`${driver.name} is told ${Buffer.byteLength(common.instructions)} bytes of instructions: ${layersRead === undefined ? "no workspace disk" : `workspace disk layers ${common.instructions.includes(LAYERS_LEAD) ? "in" : "none"}`}`);
            // Its start's failure is before the session: no model was called, so it is the run's setup (PaneUnstarted: its
            // jail's probe, its spawn, its initialize), never the CLI's own error nor its model's.
            session = await driver.start({ common, home: sessionHome, previous, restored: sizes, model: model.model, prepared: await prepared, ...(mcp ? { mcp } : {}), host, run: paneRun }).catch((error: unknown): never => {
              throw new PaneUnstarted(error);
            });
            clock.touched(Date.now());

            // The threads mirrored as they grow; one read at a time. A mirror that failed (its caller said why) holds up none
            // after it: `sizes` moves only past what was written, so the next one writes what it did not.
            let mirroring = Promise.resolve();
            // The state's mirror knows what the journal holds: what it held at the start and each take since that was
            // stored. A take whose append failed is forgotten (the mirror made again from what was stored), so the next
            // take sends its pieces again.
            const stored = [...stateRecords];
            // This claim's start: its mirror's budget counts from here (STATE_BASE), so a run woken or moved again and
            // again keeps its conversation. One that can't be written leaves the budget counting the run's whole journal.
            if (driver.state && acp) {
              try {
                await append(PANE_STATE, acp.STATE_BASE);
                stored.push(acp.STATE_BASE);
              } catch (error) {
                host.log?.(`pane ${claim.runId}: the state's claim base could not be written; this claim's budget counts the run's whole journal: ${(error as Error)?.message ?? error}`);
              }
            }
            // Its log line names the run and the bytes; its words (the budget or the run's ceiling passed) go in the run's
            // timeline too, once: the mirror stops at either. They are said during the take, and committed with its records
            // (snap): both are stored, or neither and the take, words and all, is made again.
            const stateLog = (message: string, fields?: Record<string, unknown>) => host.log?.(`pane ${claim.runId}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
            let stateSaid: string[] = [];
            const stateSay = (words: string) => {
              host.log?.(`pane ${claim.runId}: ${words}`);
              stateSaid.push(words);
            };
            const stateMirror = () =>
              driver.state && acp
                ? new acp.StateMirror(sessionHomeReal, driver.state.paths, new Set(driver.state.skip ?? []), stored, stateLog, stateSay, PANE_STATE_BUDGET, PANE_STATE_CEILING)
                : undefined;
            let snapshot = stateMirror();
            const snap = async () => {
              if (!snapshot) return;
              const taken: Record<string, unknown>[] = [];
              stateSaid = [];
              // Some CLIs replace a state file with a private copy. Retry a denied
              // read only after the slot made that file readable by the runner.
              const retried = new Set<string>();
              for (;;) {
                try {
                  snapshot.take({ append: (_stream: string, data: unknown) => taken.push(data as Record<string, unknown>) > 0 });
                  break;
                } catch (error) {
                  const { code, path } = error as NodeJS.ErrnoException;
                  if (code !== "EACCES" || !path?.startsWith(sessionHomeReal + "/") || retried.has(path) || retried.size >= 16 || !(await paneSlot?.share(path))) throw error;
                  retried.add(path);
                }
              }
              if (!taken.length) return;
              const said = stateSaid.map((summary) => ({ kind: HOST_PHASE, data: { summary, at: Date.now() } }));
              try {
                await commitEntries([...taken.map((data) => ({ kind: PANE_STATE, data })), ...said]);
                stored.push(...taken);
              } catch (error) {
                snapshot = stateMirror();
                throw error;
              } finally {
                stateSaid = [];
              }
            };
            // `drain` once the session has stopped and nothing writes the files (mirrorThreads): a tick reads each once.
            mirror = (drain = false, last = drain) => {
              const attempt = mirroring.catch(() => undefined).then(async () => {
                if (sessions !== undefined) await mirrorThreads(sessionHomeReal, sizes, (path, text, open) => append(ROLLOUT, { path, text, ...(open ? { open } : {}) }), { under: sessions, cover, keep: driver.keep, drain, last, ...(paneSlot && driver.cli === CLAUDE_CLI ? { share: paneSlot.share } : {}) });
                await snap();
              });
              mirroring = attempt;
              return attempt;
            };

            // Until a stop, the session's own end, or idleMs with nothing using it.
            const ended = session.ended.then((why) => `${name}'s session ended: ${why}`);
            let sessionEnd: string | undefined;
            void ended.then((why) => {
              sessionEnd = why;
              wake?.();
            });
            while (!stop.snapshot.reason && !deps.signal.aborted && sessionEnd === undefined) {
              // One wait per tick: its abort listener goes with it, whether the timer, a wake or the abort ends it, so a
              // long-lived pane holds one at a time.
              await new Promise<void>((resolve) => {
                const done = () => {
                  clearTimeout(timer);
                  deps.signal.removeEventListener("abort", done);
                  resolve();
                };
                const timer = setTimeout(done, mirrorMs);
                wake = done;
                deps.signal.addEventListener("abort", done, { once: true });
              });
              await mirror().catch((error: unknown) => host.log?.(`pane ${claim.runId}: its session files could not be mirrored: ${(error as Error)?.message ?? error}`));
              if (clock.unusedFor(Date.now()) >= idleMs) break;
            }

            // The session stopped first, so its files are whole; then their last growth mirrored. Its attached clients are
            // told why: a person's stop ends the run, anything else leaves it to attach to again.
            // Its turn is told no more: the session's end, parked or stopped, is the run's state now.
            quietTurn();
            const { reason: stopped } = stop.snapshot;
            await session.stop(stopped?.kind === "command" ? RUN_ENDED : SESSION_GONE);
            session = undefined;
            if (interrupted()) return (await lastMirror(true), { state: "interrupted" as const });
            // Its CLI ended with nobody stopping it while its runner closes, or as it begins to (RUN_GONE_CLOSE_WAIT_MS): a
            // machine's stop that signalled every process at once (Ctrl+C on the terminal a server runs in, a systemd stop),
            // the CLI's end heard first. Handed back as a run whose process is gone then is (runner.ts closesUnder), its
            // files mirrored first, for the next claim to resume; never failed for the machine's stop. A person's stop wins,
            // one that lands in that wait too (closesUnder answers no): the pane ends stopped below.
            if (sessionEnd !== undefined && !stop.snapshot.reason && (await deps.closesUnder?.())) {
              await mirror(true).catch((error: unknown) => host.log?.(`pane ${claim.runId}: its session files could not be mirrored at the runner's stop: ${(error as Error)?.message ?? error}`));
              return { state: "interrupted" as const };
            }
            await mirror(true);
            // A parked or stopped row can be observed immediately. Finish the slot cleanup
            // before publishing it, so a wake can take even a runner's only account.
            await paneSlot?.release();
            await settleStopped();
            await settlePaid();
            if (reports) await reports.finish();
            const patch = { costUsd: spend() };
            if (stop.snapshot.reason?.kind === "command") {
              const { reason: stopped } = stop.snapshot;
              const end = paneEnd(stopped.cancel);
              await append(KINDS.end, end, { ...end, ...patch }, stopped.commandId);
              return { state: "stopped" as const };
            }
            if (sessionEnd !== undefined) {
              const message = redact(sessionEnd);
              host.log?.(`pane ${claim.runId}: ${name} failed: ${message}`);
              // Its class, kept on the end the run's error is served from: the pane's CLI session ended on its own.
              await append(KINDS.end, { state: "failed", error: message, cause: "harness_error" as const }, { state: "failed", outcome: null, summary: message, ...patch });
              return { state: "failed" as const, error: { code: "pane_ended", message, cause: "harness_error" as const } };
            }
            const summary = `Nothing used the session for ${Math.round(idleMs / 60_000)} min: attach to wake it.`;
            await append(`${MARK}.parked`, { summary }, { state: "parked", summary, ...patch });
            return { state: "parked" as const };
          } catch (error) {
            quietTurn();
            // Drained only behind a stop that held: a session whose stop failed may still be writing.
            const drained = await (session ? session.stop().then(() => true, () => false) : Promise.resolve(true));
            if (interrupted()) return (await lastMirror(drained), { state: "interrupted" as const });
            // A step before its session (its CLI fetched or installed) whose process a machine's stop ended while its runner
            // closes, or as it begins to (RUN_GONE_CLOSE_WAIT_MS): the stop signals every process at once and the step's end
            // is heard first. Handed back as a CLI that ends so is (runner.ts closesUnder), for the next claim to start;
            // never failed for the machine's stop. A person's stop wins, one that lands in that wait too.
            if (!session && !stop.snapshot.reason && stopSignalled(error) && (await deps.closesUnder?.())) return (await lastMirror(drained), { state: "interrupted" as const });
            await mirror?.(drained).catch(() => undefined);
            await paneSlot?.release();
            await settleStopped().catch(() => undefined);
            await settlePaid().catch(() => undefined);
            if (reports) await reports.finish();
            const message = redact(error instanceof Error ? error.message : String(error));
            if (stop.snapshot.reason?.kind === "command") {
              const { reason: stopped } = stop.snapshot;
              const end = paneEnd(stopped.cancel);
              await append(KINDS.end, end, { ...end, costUsd: spend() }, stopped.commandId);
              return { state: "stopped" as const };
            }
            // Said in the runner's log as well as on the run's row: a pane that never came up has no other trace there.
            host.log?.(`pane ${claim.runId}: ${name} failed: ${message}`);
            // Its class by what it caught (failure-of.ts), else the pane's CLI's own.
            const cause = failureOf(error, "harness_error");
            await append(KINDS.end, { state: "failed", error: message, cause }, { state: "failed", outcome: null, summary: message, costUsd: spend() });
            return { state: "failed" as const, error: { code: "pane_failed", message, cause } };
          } finally {
            // The session has stopped on every way here, and its sandbox is let go: a person's stop's release, which the
            // run's end did not wait on (makeBox), is waited out now. The holds let go in their order (the Archil revoke,
            // the Workspace's end sweeping its spill folder, the keys last), and only then is the rest dropped.
            // Interrupted claims return above without publishing an end. Release is idempotent.
            await paneSlot?.release();
            await boxGoing;
            boxPaid.never();
            deps.signal.removeEventListener("abort", cut);
            // A claim lost or a runner's stop: the web calls under way stop too. What they leave open, the next claim books
            // cut at its hold as it opens the paid-tools session.
            webEnding.abort();
            // A stopped request's booking still asking OpenRouter (a claim lost, a runner's stop) is booked at its bound now.
            stoppedEnding.abort();
            await paneMcp?.close().catch(() => undefined);
            await paidHarness?.close(ctx).catch(() => undefined);
            // A mirror keep still under way stops now, and is waited out, before the token and the disk it uses go. A fetch cut
            // short updates no ref; the next keep removes its half-written pack (repo-mirror.ts).
            keeping.abort(new Error("the pane's claim is ending"));
            held.signal.removeEventListener("abort", keepCut);
            await mirrored?.catch(() => undefined);
            // The claim's MCP is the loop's to let go (SpecHolds.release leaves it): its credentials dropped, a GitHub App
            // token revoked and its refresh stopped, on a park, a stop, a failure and a start that threw alike.
            holds.releasePassed();
            await holds.release();
            drop();
            if (scratchHome) await rm(scratchHome, { recursive: true, force: true }).catch(() => undefined);
          }
        };
        const running = work().finally(readNow);
        stop.move({ type: "attach", settled: running });
        return running;
      },
    };
  };
}

/** Codex's thread files written into `home`'s sessions/ from the journal's rollout pieces, in order; answers each file's
 *  size, where its mirror starts. */
/** pane-mcp's `pushFrom` for a session whose sandbox mounts the agent's disk (Mode 2). The push is work on the session's
 *  clock from before it picks where to read until it ends, so the sandbox's idle time never lets it go under the copy
 *  (codex-attach.ts sharedBox). A release already under way is waited out first: its mount holds the disk till it ends,
 *  and a push on the disk would wait behind it. Then a live sandbox is read through (`read`); with none, the disk. */
export function pushThroughBox<B>(clock: () => ActivityClock, live: () => B | undefined, going: () => Promise<unknown> | undefined, read: (box: B) => Promise<Pick<PushOptions, "workspace" | "where">>): NonNullable<PaneMcpOptions["pushFrom"]> {
  return async (push) => {
    const work = clock().work;
    work.start();
    try {
      await going();
      const box = live();
      return await push(box === undefined ? undefined : await read(box));
    } finally {
      work.end(Date.now());
    }
  };
}

export async function restoreThreads(home: string, entries: readonly { kind: string; data?: unknown }[], under: string = SESSIONS, cover?: RolloutCover): Promise<Map<string, number>> {
  const files = new Map<string, string>();
  const pieces = new Map<string, { text: string; open?: unknown }[]>();
  for (const entry of entries) {
    if (entry.kind !== ROLLOUT) continue;
    const { path, text, open } = (entry.data ?? {}) as { path?: unknown; text?: unknown; open?: unknown };
    if (typeof path !== "string" || typeof text !== "string" || !safePath(path)) continue;
    files.set(path, (files.get(path) ?? "") + text);
    (pieces.get(path) ?? pieces.set(path, []).get(path)!).push({ text, open });
  }
  const sizes = new Map<string, number>();
  await mkdir(join(home, under), { recursive: true, mode: 0o700 });
  for (const [path, text] of files) {
    const at = join(home, under, path);
    await mkdir(dirname(at), { recursive: true, mode: 0o700 });
    const back = withoutChangedThinking(text);
    await writeFile(at, back, { mode: 0o600 });
    sizes.set(path, Buffer.byteLength(back));
    cover?.seed(path, text, pieces.get(path)!);
  }
  return sizes;
}

/** Each conversation file under `home`'s `under` folder (sessions/; those `keep` takes, when given) read past what was
 *  mirrored (`sizes`, by path), up to its last whole line, that growth handed to `put` and counted, the files in the
 *  order they were last written (oldest first). A file that shrank (replaced) is not read again. `cover` covers a value
 *  said over several lines and may leave the last of them for a later mirror, never for one after the `last`.
 *
 *  The runner reads here what the pane's CLI writes: everything beneath `home` is the CLI's to change, links and renames
 *  included, while this reads. So `home` is the real path the runner made, taken before the CLI started (its parent is
 *  not the CLI's to write, so it stays put); `under` must be a folder there, not a link; and each file is read from a
 *  handle opened without following a link, that is a regular file with one name, at the very path it was looked up at
 *  (no folder on the way swapped for a link). Anything else is skipped: nothing it names reaches the journal. */
export async function mirrorThreads(home: string, sizes: Map<string, number>, put: (path: string, text: string, open?: Open) => Promise<void>, opts: { cover?: RolloutCover; under?: string; keep?: (path: string) => boolean; share?: PaneSlot["share"]; drain?: boolean; last?: boolean } = {}): Promise<void> {
  const { under = SESSIONS, keep } = opts;
  const root = join(home, under);
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  // Oldest-written first (then by name), so the journal's last piece is the conversation the CLI wrote last: the one a
  // driver goes on with at the next claim (pane-drivers.ts), whatever the files are named. The time orders alone; what
  // is read is checked below as ever.
  const found = await filesUnder(root);
  const written = new Map(await Promise.all(found.map(async (at) => [at, (await lstat(at).catch(() => undefined))?.mtimeMs ?? 0] as const)));
  found.sort((x, y) => written.get(x)! - written.get(y)! || (x < y ? -1 : x > y ? 1 : 0));
  for (const at of found) {
    const path = relative(root, at).split(sep).join("/");
    if (!safePath(path) || (keep && !keep(path))) continue;
    // One read a file, at most MIRROR_READ_MAX (two, up to MIRROR_LINE_MAX, for one line longer than that), at a tick:
    // the CLI is live and may write a file in place for as long as it likes, so a tick that read on until a file was
    // whole could last as long, its loop's checks (a stop, the idle limit) waiting on it. With `drain`, the mirrors after the CLI's session stopped (nothing writes any more) read on,
    // read by read, to the last whole line, so the last mirror before the home goes leaves nothing behind.
    for (;;) {
      const from = sizes.get(path) ?? 0;
      let grown = await ownGrowth(at, from, PROC_FD, MIRROR_READ_MAX, opts.share);
      if (!grown) break;
      // Up to its last whole line. A read that reached MIRROR_READ_MAX with no line's end in it (one line longer than a
      // read) is read again up to MIRROR_LINE_MAX, so the line goes whole, in one piece: the journal's carried cut reads a
      // rollout piece line by line (redact.ts rolloutCut), and half a line is no JSON it can cut as a record, so a half it
      // answered whole came back as "[redacted]" with the rest of the line glued on, a line no CLI could read. A line
      // longer still goes up to its last character's start, in pieces, joined again by restoreThreads.
      let end = grown.lastIndexOf(0x0a) + 1;
      if (!end && grown.length === MIRROR_READ_MAX) {
        grown = (await ownGrowth(at, from, PROC_FD, MIRROR_LINE_MAX)) ?? grown;
        end = grown.lastIndexOf(0x0a) + 1 || (grown.length === MIRROR_LINE_MAX ? charStart(grown) : 0);
      }
      if (end === 0) break;
      const text = grown.subarray(0, end).toString("utf8");
      const taken = opts.cover?.take(path, from, text, opts.last ?? opts.drain ?? false) ?? { text, bytes: end, open: undefined, written: undefined };
      if (!taken.bytes) break;
      await put(path, taken.text, taken.open);
      sizes.set(path, from + taken.bytes);
      taken.written?.();
      if (taken.bytes < end) break;
      if (!opts.drain || grown.length < MIRROR_READ_MAX) break;
    }
  }
}

/** The most one read of a thread file holds: a larger growth is read over the next ticks, or read by read by a mirror
 *  that drains (after the CLI's session stopped). */
const MIRROR_READ_MAX = 16 * 1024 * 1024;

/** The longest line a mirror reads whole, in one piece (one read again past MIRROR_READ_MAX); a longer one goes in
 *  pieces. As long as the carried cut's whole-text bound (secret-cut.ts SCRUB_MAX_CHARS), in bytes. */
const MIRROR_LINE_MAX = 32 * 1024 * 1024;

/** Where the last UTF-8 character in `bytes` starts (the index of its last byte that continues none). */
const charStart = (bytes: Buffer): number => {
  let at = bytes.length - 1;
  while (at > 0 && (bytes[at]! & 0xc0) === 0x80) at--;
  return at;
};

/** Whether a handle's path is checked through /proc/self/fd: everywhere but macOS, which has none. A Linux host without
 *  /proc keeps this check, which then reads nothing. */
const PROC_FD = process.platform !== "darwin";

/** A thread file's bytes past `from` (up to `max`, MIRROR_READ_MAX unless a mirror reads one long line whole), read from a handle that is the file at `at` itself: opened
 *  without following a link (or waiting on a pipe), a regular file with no other name, its path `at` exactly. Where the
 *  host names a handle's path (`procFd`), that path must be `at`; elsewhere (macOS), `at` must be its own real path (no
 *  link above it) and the file there the handle's own, by device and inode: with no other name, a file a link led the
 *  open to elsewhere is never the one at `at`. The macOS check doesn't hold against a folder above `at` swapped for a
 *  link while it reads (the open can go through the link while the checks after it see the real folder); it runs only on macOS,
 *  where a pane has no jail. */
export async function ownGrowth(at: string, from: number, procFd = PROC_FD, max = MIRROR_READ_MAX, share?: PaneSlot["share"]): Promise<Buffer | undefined> {
  const read = () => open(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const file = await read().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code === "EACCES" && await share?.(at)) return read().catch(() => undefined);
    return undefined;
  });
  if (!file) return undefined;
  try {
    const held = await file.stat();
    if (!held.isFile() || held.nlink !== 1 || held.size <= from) return undefined;
    if (procFd) {
      if ((await readlink(`/proc/self/fd/${file.fd}`).catch(() => undefined)) !== at) return undefined;
    } else {
      if ((await realpath(at).catch(() => undefined)) !== at) return undefined;
      const there = await lstat(at).catch(() => undefined);
      if (!there || there.dev !== held.dev || there.ino !== held.ino) return undefined;
    }
    const grown = Buffer.alloc(Math.min(held.size - from, max));
    const { bytesRead } = await file.read(grown, 0, grown.length, from);
    return grown.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** A path under sessions/ that stays there: relative, no `..`, no empty part. */
const safePath = (path: string) => path.length > 0 && !path.startsWith("/") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const at = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(at)));
    else if (entry.isFile()) out.push(at);
  }
  return out.sort();
}

export type { Claim };
