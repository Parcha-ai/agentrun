import { turnRate } from "../turn-rates.js";
import { isDeepStrictEqual } from "node:util";
// A media run owns a normal claim and tool session. It never starts a model session.
// Pending jobs return the claim to the runner's ordinary wake_at queue.
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID as root, type StorageWrite } from "@earendil-works/pi-durable";
import { ratedRecords, sessionSpendOf, type RunSessions } from "@parcha/agentrun-kernel";
import { CAP_TOLERANCE, checkRaise, overCapEnd, paidRefusal, runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import type { AgenticBody } from "../agent-rows.js";
import { loadArchilSettings } from "../archil-settings.js";
import { runRevision } from "../default-tools.js";
import { falRouteOf } from "../fal-gateway.js";
import { falModelsOf, falOperatorPrices } from "../fal-gateway-models.js";
import { fetchOptions } from "../web-run.js";
import { FAUX_ENV } from "../model.js";
import { hasActiveBalanceStop } from "../store/balance-stop.js";
import { readUsageHead } from "../store/usage-snapshots.js";
import { MediaLookupWait, MediaWait } from "../media-tools.js";
import { flushToolOutcomes, permanentDeliveryFailure } from "../tool-admission.js";
import { foldCapRaiseState } from "./cap-raise-state.js";
import { ratedTurn } from "../turn-budget.js";
import { roomOf } from "../paid-calls.js";
import { GUARD_USD } from "../turn-limits.js";
import { refusalMoney, saidInMoney } from "../host-cap.js";
import { turnAdmission, turnPolicy } from "./turn-limits.js";
import { MediaBudget, MediaUsageWait, recoverMediaTurn, type MediaJobState } from "./media-job.js";
import { FAL_LENGTH_RULES } from "../fal-length-rule.js";
import { falEstimating } from "../fal-price.js";
import { servedProviderOfHost } from "../model-charger.js";
import { absorbedProviders } from "../prices.js";
import type { RunLaunch } from "../run-launch.js";
import { limitsNowOf, limitsSumUsd, rateOfLimits, runLimitsOf } from "../run-limits.js";
import { inLogOrder } from "../store-reads/journal.js";
import type { RunPatch } from "../store/store.js";
import { runGate } from "../tool-gate.js";
import { archilWhereHeld, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { LinkedFolder } from "../workspace/folder-links.js";
import { openRunWorkspace, mountRefused } from "../workspace/run-workspace.js";
import { withoutAbsorbed } from "./adapter-loop.js";
import { runAndRevision, storeSettings, type AdapterSpecDeps } from "./adapter-run-spec.js";
import { claimModelKey, holdRunKey, layGatewayRunKey } from "./claim-secrets.js";
import { KINDS, type EndData, type RaiseData } from "./journal-kinds.js";
import { capOf, protectedLedger } from "./runner-ledger.js";
import { journalEntries, newestRootEntryOf } from "./journal-reader.js";
import { LoopStop } from "./loop/loop-stop.js";
import { type Claim, type Journal, type LoopDeps, type LoopEnd, type LoopFactory, stopEnd } from "./loop-contract.js";
import { mediaEffects, type MediaEntry, type MediaHost, type MediaOutcome } from "./media-effects.js";
import { MEDIA_BINDING_VERSION, type MediaProgram } from "./media-program.js";
import { MEDIA_FAILED, MediaProblem, mediaFailureCause } from "./media-failure.js";
import { endCostOf, runCostOf } from "./metrics.js";
import { mustHold } from "./redact.js";
import { journalSessions } from "./sessions.js";
import { SpecHolds } from "./spec-holds.js";

const MEDIA = "agentrun.media";
const MEDIA_WAIT = "agentrun.media.wait";
const MEDIA_DELIVERY = "agentrun.media.delivery";

function nextDelay(previous?: number) {
  return previous !== undefined && Number.isSafeInteger(previous)
    ? Math.max(5_000, Math.min(60_000, 2 * previous)) : 5_000;
}

async function append(journal: Journal, kind: string, data: unknown, run?: RunPatch, command?: number) {
  const writes: StorageWrite[] = [];
  if (!await journal.conversation(root, ctx)) writes.push({ type: "conversation", value: { id: root } } as StorageWrite);
  const id = await journal.mintId();
  writes.push({ type: "entry", value: { id, conversationId: root, kind, data } } as StorageWrite);
  if (run) journal.stage({ effect: id, run, ...(command === undefined ? {} : { take: [{ command, effect: id }] }) });
  const result = await journal.commit([writes], () => {}, ctx);
  if (result.kind === "refused" && !result.stored) throw result.refused;
}

async function mediaWorkspace(host: AdapterSpecDeps, deps: LoopDeps, claim: Claim, launch: RunLaunch, agentId: string, holds: SpecHolds, signal: AbortSignal) {
  const { runId, epoch } = claim;
  const log = host.log ?? (() => {});
  const settings = await loadArchilSettings(host.store, host.env);
  const archil = settings && await archilWhereHeld({
    settings, keys: host.store.sealedKeys, sealKey: host.sealKey, signal, env: host.env,
    mount: { runId, epoch, ttlMs: MOUNT_TTL_MS },
    ...(host.mountControl ? { control: host.mountControl } : {}),
    run: { claim, agentId, ...(launch.archilDisk ? { launch: launch.archilDisk } : {}), store: host.store },
    ...(host.makeArchilDisk ? { makeDisk: host.makeArchilDisk } : {}),
  });
  if (archil) holds.hold({ archil, keys: archil });
  const ws = archil
    ? await openRunWorkspace({ mode: 2, agentId, runId, archil, redact: mustHold(deps.redact, "Media"), log })
    : await openRunWorkspace({ mode: 1, agentId, runId, data: host.data, log });
  holds.hold({ ws });
  return mountRefused(ws.workspace);
}

async function mediaHost(host: AdapterSpecDeps, deps: LoopDeps, claim: Claim, launch: RunLaunch, holds: SpecHolds, signal: AbortSignal, harness: Harness, journal: Journal, cancelled: () => boolean, activeTurn: string | undefined, started: boolean, pending?: MediaJobState): Promise<MediaHost> {
  const { runId } = claim;
  const { run, revision } = await runAndRevision(host, runId);
  if (!run || revision?.kind !== "agentic" || launch.native || launch.sdk || launch.hold || launch.pane ||
      launch.toolQuotas?.length || launch.replay || launch.audit || launch.trigger) throw new Error("Unsupported media launch.");
  const body = runRevision(revision, launch).body as AgenticBody;
  if (!body.tools?.includes("fal")) throw new Error("Media needs the built-in fal tool.");
  const env = { ...(host.env ?? process.env) };
  const modelKey = await claimModelKey({ store: host.store, env, sealKey: host.sealKey }, runId);
  if (!modelKey?.key()) throw new Error("Media needs a run key.");
  holdRunKey(mustHold(deps.redact, "Media"), modelKey, runId);
  const route = falRouteOf(layGatewayRunKey(env, modelKey));
  if (route?.route !== "gateway" || !route.base || !route.key?.()) throw new Error("Media needs a model gateway.");
  const settings = body.toolSettings?.fal as { models?: unknown; only_listed?: boolean } | undefined;
  const work = await mediaWorkspace(host, deps, claim, launch, run.agentId, holds, signal);
  const sessions = journalSessions(harness, ctx, { flush: () => deps.flush(), claim: { runId, runner: claim.runner } });
  const rateOf = launch.features?.turn_budget_v1 ? turnRate(launch.turnRates, claim.runId) : rateOfLimits(launch.limits);
  const allowances = launch.limits?.allowances;
  const absorbed = absorbedProviders(env);
  const cap = runCap({
    refusalMoney: refusalMoney(launch, host.store, claim.runId),
    ...turnAdmission(launch, host.store, claim),
    sessions: sessions as unknown as RunSessions, capUsd: () => launch.maxCostUsd, modelOf: () => undefined,
    stopped: signal, ...(rateOf ? { rateOf } : {}), servedBy: servedProviderOfHost,
    ...(allowances?.length ? { allowances: () => allowances } : {}), absorbs: (provider) => absorbed.has(provider),
  });
  const gateway: MediaHost["gateway"] = {
    ...route, work, models: falModelsOf(settings?.models), prices: falOperatorPrices(env), estimate: falEstimating(env),
    inputs: FAL_LENGTH_RULES.inputFor!, guard: await fetchOptions(env, FAUX_ENV),
    ...(host.saveSlots ? { slots: host.saveSlots } : {}),
    ...(host.log ? { log: host.log } : {}),
    // Only a model matched by the host's authenticated exact lookup can be submitted.
    ...(settings?.only_listed ? {} : { find: async () => ({ found: true as const }) }),
  };
  let tools: MediaHost["tools"];
  if (launch.features?.tool_admission_v1) {
    try {
      tools = await host.mediaTools?.(claim, launch, gateway);
    } catch (error) {
      if (!started) throw error;
      throw new MediaWait("route", "Protected media route unavailable.");
    }
    if (!tools || typeof tools.host?.toolOutcome !== "function") {
      if (started) throw new MediaWait("route", "Protected media route unavailable.");
      throw new Error("Protected media route unavailable.");
    }
    if (!activeTurn || tools.key.turn_id !== activeTurn ||
        (pending && pending.turn_id !== tools.key.turn_id) || tools.key.run_id !== runId || tools.key.claim_epoch !== claim.epoch ||
        !isDeepStrictEqual(tools.key.host_scope, launch.hostScope)) throw new Error("Protected media route unavailable.");
    const read = tools.read;
    tools = { ...tools, ...(launch.features?.turn_budget_v1 && { runner: protectedLedger(host.store, claim, launch, host.log) }), read: async (tx, id) => {
      if ((await readUsageHead(tx, id))?.turnId !== activeTurn) throw new Error("Media turn binding changed.");
      if (await hasActiveBalanceStop(tx, id)) throw new MediaWait("pause_balance", "Waiting for funding.");
      return read(tx, id);
    } };
  }
  const writer = await sessions.open(TOOL_SESSION);
  const recovered = pending && await recoverMediaTurn(writer, { gateway, signal, ...(tools ? { tools } : {}) }, pending);
  // Both normal and recovered settlements go through the same rated cap check. This
  // loop owns only the tool session. Even after an overrun, collect its accepted job.
  async function overrun() {
    if (launch.maxCostUsd === undefined) {
      if (launch.features?.turn_budget_v1) return false;
      throw new Error("Missing media cap.");
    }
    const records = await writer.read();
    const rated = rateOf ? ratedRecords(records, rateOf, servedProviderOfHost) : records;
    const charged = sessionSpendOf(withoutAbsorbed(rated, absorbed)).chargedUsd;
    return charged !== null && !!overCapEnd(charged, launch.maxCostUsd);
  }
  const paid = await cap.tools(writer, { flush: () => deps.flush() });
  return {
    runId, signal, paid, gateway, cancelled, overrun, ...(tools ? { tools } : {}), ...(recovered ? { recovered } : {}),
    ...(launch.maxCostUsd !== undefined || launch.features?.turn_budget_v1 ? { capUsd: launch.maxCostUsd ?? GUARD_USD } : {}),
    async allow(call) {
      const current = await storeSettings(host.store);
      const gate = runGate({ root: "/workspace", work: "/workspace", facts: undefined }, runId,
        { kind: "agentic", body }, () => current, false);
      if (await gate.decide("fal", call.args) !== "allow") throw new Error("The run cannot use fal.");
    },
    async persist(entry) {
      await append(journal, MEDIA, activeTurn ? { ...entry, turn_id: activeTurn } : entry);
      await deps.flush();
    },
  };
}

/** A payer ceiling can recover without a raise. Only a refusal at this run's
 * own limit parks it for a raise. Use the exact cut named by the decision,
 * even if another sample arrived while the host was answering. */
async function keyedBudget(error: unknown, tools: NonNullable<MediaHost["tools"]>, journal: Journal,
  host: AdapterSpecDeps, launch: RunLaunch) {
  const refusal = roomOf(error);
  if (!refusal && !(error instanceof MediaWait && error.reason === "pause_budget")) return;
  const entry = (await newestRootEntryOf(journal, [MEDIA], ctx))?.data as MediaEntry | undefined;
  if (entry?.type !== "job" || "request_id" in entry.job || entry.job.turn_id !== tools.key.turn_id) throw error;
  const { step, decision_id } = entry.job;
  const saved = await tools.journal.lookup({ ...tools.key, call_id: "media-" + step });
  if (!saved || saved.candidate.decision_id !== decision_id || saved.candidate.claim_epoch !== tools.key.claim_epoch) throw error;
  const { candidate, decision } = saved;
  const cap = launch.maxCostUsd ?? GUARD_USD;
  // A failed paid admission surrenders the unused approval before returning the refusal.
  if (saved.state !== "unsent") throw error;
  if (refusal?.figures && decision?.decision === "allow") {
    const { spentUsd, heldUsd = 0, needsUsd } = refusal.figures;
    return new MediaBudget(step, refusal, needsUsd, Math.max(0, cap - spentUsd - heldUsd));
  }
  if (decision?.decision !== "pause_budget" || "items" in decision ||
      decision.rated_cost_micros === null) throw error;
  const room = Math.min(candidate.cap_remaining_micros ?? Infinity, candidate.guard_remaining_micros ?? Infinity);
  if (decision.rated_cost_micros <= room) return;
  const cut = await host.store.usageSnapshots.cut(candidate.run_id, candidate.usage_sequence);
  if (!cut.complete || cut.turnId !== candidate.turn_id) throw new Error("Media turn binding changed.");
  const rated = ratedTurn(cut, launch.limits);
  const guard = launch.maxCostUsd === undefined;
  const spent = rated.spentMicros + (guard ? 0 : rated.earlierMicros);
  const held = (guard ? rated.turnMicros : rated.runMicros) - spent;
  const needs = decision.rated_cost_micros / 1e6;
  const { text, figures } = saidInMoney(paidRefusal(cap, spent / 1e6, held / 1e6, "media", needs, "quote"), await refusalMoney(launch, host.store, candidate.run_id)());
  return new MediaBudget(step, { refuse: text, figures }, needs, room / 1e6);
}

const LINE_WORDS = 300;
/** The runner's log line for media run `runId` ending failed on `error` (cause `cause`): the error's name and words, any URL
 *  taken out, at most LINE_WORDS characters; the host's bounded reasons (MediaProblem detail) for an output left unsaved;
 *  which refusal a refused submit was (MediaProblem refusedAs); and, for an error of no kind the host names, where it was
 *  thrown. */
export function mediaFailureLine(runId: string, cause: string, error: unknown): string {
  const bounded = (text: string) => {
    const words = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim();
    return words.length > LINE_WORDS ? `${words.slice(0, LINE_WORDS - 1)}…` : words;
  };
  const name = error instanceof Error ? error.name : typeof error;
  const words = bounded(error instanceof Error ? error.message : String(error));
  const detail = error instanceof MediaProblem && error.detail?.length ? ` unsaved=${JSON.stringify(error.detail)}` : "";
  // Which refusal of a submit it was (MediaProblem refusedAs): an input refusal's name and model, or our own refusal's words.
  const refusal = error instanceof MediaProblem && error.refusedAs ? ` refusal=${JSON.stringify(bounded(error.refusedAs))}` : "";
  const at = !(error instanceof MediaProblem) && error instanceof Error ? error.stack?.split("\n").slice(1, 3).map((frame) => bounded(frame)).join(" < ") : undefined;
  return `media run ${runId} failed: cause=${cause} kind=${error instanceof MediaProblem ? error.reason.kind : "none"} error=${name}: ${words || "(no message)"}${detail}${refusal}${at ? ` at=${at}` : ""}`;
}

export function createMediaLoop(launch: RunLaunch, program: MediaProgram & { version: number }, host: AdapterSpecDeps): LoopFactory {
  return (deps) => {
    const stop = new LoopStop("escalate");
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, deps.signal]);
    // Delivery can precede start. Take each buffered row with its raise entry
    // under the fresh claim, before either ledger or the host reads the cap.
    const raises: RaiseData[] = [];
    let collecting = true;
    const protectedTurn = launch.features?.turn_budget_v1;
    async function policyFor(runId: string) {
      const { revision } = await runAndRevision(host, runId);
      if (!revision) throw new Error("Missing media definition.");
      return turnPolicy(launch, revision.body);
    }
    async function start(claim: Claim): Promise<LoopEnd> {
      const holds = new SpecHolds();
      const journal = deps.journal(claim);
      let harness: Harness | undefined;
      let end: EndData;
      let cancelled: boolean | undefined;
      let wait: { reason?: string; budgetDelayMs?: number; receiptDelayMs?: number; delayMs?: number; turn_id?: string } | undefined;
      let receiptRejected = false;
      let activeTurn: string | undefined;
      let policy: ReturnType<typeof turnPolicy> | undefined;
      let effective = launch;
      async function takeCancel(summary: string) {
        const reason = stop.snapshot.reason;
        if (reason?.kind === "command") {
          await append(journal, MEDIA, { type: "cancel", cancel: !!reason.cancel, ...(activeTurn ? { turn_id: activeTurn } : {}) }, { summary }, reason.commandId);
        }
      }
      try {
        await deps.delivered;
        collecting = false;
        signal.throwIfAborted();
        if (program.version !== MEDIA_BINDING_VERSION) throw new Error("Unsupported media bindings.");
        const entries = await journalEntries(journal, ctx);
        if (protectedTurn) policy = await policyFor(claim.runId);
        activeTurn = launch.features?.tool_admission_v1 ? (await host.store.usageSnapshots.head(claim.runId))?.turnId : undefined;
        if (policy && launch.features?.tool_admission_v1 && !activeTurn) throw new Error("Media turn binding changed.");
        const all: (MediaEntry & { turn_id?: string })[] = [];
        for (const entry of entries) {
          if (entry.conversationId !== root) continue;
          if (entry.kind === MEDIA) all.push(entry.data as MediaEntry);
          // Keyed pauses retain the exact decision for replacement on raise.
          // A local refusal retries its unsubmitted intent from the program.
          if (!policy || launch.features?.tool_admission_v1) continue;
          const unsent = (entry.data as { unsent?: string } | null)?.unsent;
          if (entry.kind !== KINDS.budget && !(entry.kind === MEDIA_WAIT && unsent)) continue;
          const intent = all.at(-1);
          if (intent?.type !== "job" || "request_id" in intent.job || intent.job.step !== unsent) {
            throw new Error("Media pause does not match the unsent intent.");
          }
          all.pop();
        }
        // A new turn starts a new program history. Never skip an unresolved
        // intent from a previous turn and interpret its step as a fresh call.
        const previous = all.findLast(entry => entry.type === "answer" || entry.type === "job");
        if (activeTurn && previous?.type === "job" && previous.job.turn_id !== activeTurn) {
          throw new Error("Media turn binding changed.");
        }
        const history = all.filter(entry => !activeTurn || (entry.turn_id ?? launch.initialTurnId) === activeTurn);
        const state = foldCapRaiseState(entries);
        if (activeTurn && policy && state.budget) {
          const intent = history.at(-1);
          if (intent?.type !== "job" || intent.job.step !== (state.budget.data as { unsent?: string }).unsent ||
              intent.job.turn_id !== activeTurn || "request_id" in intent.job || !intent.job.decision_id) {
            throw new Error("Media pause does not match the unsent intent.");
          }
        }
        let lastRaise = state.lastRaise;
        let pause = policy && state.budget?.id;
        let capUsd = lastRaise?.to ?? launch.maxCostUsd;
        for (const raise of raises) {
          const check = policy?.checkRaise({ capUsd, pause, lastRaise }, raise.capUsd);
          if (check?.refused) throw new Error("Invalid media cap raise.");
          const resumes = check?.raised && check.resumes;
          await append(journal, KINDS.raise, resumes ? { ...raise, pause } : raise,
            resumes ? { summary: "Media budget raised." } : {}, raise.takes[0]);
          capUsd = raise.capUsd;
          if (check?.raised) lastRaise = { to: capUsd, pause };
          if (resumes) pause = undefined;
        }
        if (pause && !stop.snapshot.reason) return { state: "parked", again: true };
        cancelled = history.findLast((entry) => entry.type === "cancel")?.cancel;
        const delivery = history.findLast(entry => entry.type === "delivery");
        // A host refusal commits before the next wait or end. A reclaimed
        // run must drain its other receipts even if that entry was lost.
        const key = activeTurn && launch.hostScope
          ? { run_id: claim.runId, turn_id: activeTurn, host_scope: launch.hostScope } : undefined;
        const denied = key ? await host.store.toolAdmissions.rejectedCalls(key) : [];
        const last = history.findLast(entry => entry.type === "answer" || entry.type === "job");
        let failedCall = delivery ? delivery.failedCall : denied[0];
        let actions: MediaHost | undefined;
        let outcome: MediaOutcome;
        if (delivery || (denied.length && last?.type !== "job")) {
          // Only the receipt journal and the host sink are needed on a delivery wake.
          outcome = { state: "ended", output: delivery?.output ?? null };
        } else {
          const started = history.some(entry => entry.type === "job");
          // A prior intent can already have reached the provider. Its runner
          // can collect and drain through the tool host without a separate sink.
          if (launch.features?.tool_admission_v1) {
            if (!started && typeof host.mediaOutcomeHost?.toolOutcome !== "function") {
              throw new Error("Protected media requires a receipt sink.");
            }
            wait = entries.findLast(e => e.conversationId === root && e.kind === MEDIA_WAIT)?.data as typeof wait;
            if (wait?.turn_id !== activeTurn) wait = undefined;
            if (started && !host.mediaTools) throw new MediaWait("route", "Protected media route unavailable.");
          }
          const commands = launch.features?.tool_admission_v1 || (policy && launch.limits) ? await host.store.commands(claim.runId, 0) : [];
          effective = { ...launch, maxCostUsd: policy ? capUsd : capOf(launch.maxCostUsd, commands), limits: limitsNowOf(launch.limits, commands) };
          harness = await Harness.open(journal, { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
          actions = await mediaHost(host, deps, claim, effective, holds, signal, harness, journal,
            () => cancelled !== undefined || stop.snapshot.reason?.kind === "command", activeTurn, started, last?.type === "job" ? last.job : undefined);
          if (actions.recovered && last?.type === "job" && !("request_id" in last.job)) {
            const entry = { type: "job", job: { ...actions.recovered, polls: 0, wakeAt: Date.now() } } as const;
            await actions.persist(entry);
            history.push(entry);
          }
          if (actions.tools) {
            const tools = actions.tools;
            // A refusal can commit before either the handle or failedCall.
            // Finish collecting this job without advancing the program.
            if (last?.type === "job") failedCall = last.failedCall ?? denied.find(id => id === "media-" + last.job.step) ?? denied[0];
            tools.rejectedCall = failedCall;
            tools.onReceiptRejected = call => {
              failedCall = call;
              tools.rejectedCall = call;
            };
          }
          try {
            outcome = await mediaEffects(program, actions, history);
          } catch (error) {
            if (error instanceof MediaLookupWait) throw error;
            // A terminal receipt stops the program, but earlier calls can
            // still have a meter or credit waiting for the host.
            if (!failedCall) {
              if (policy && actions.tools) {
                const budget = await keyedBudget(error, actions.tools, journal, host, effective);
                if (budget) throw budget;
              }
              throw error;
            }
            outcome = { state: "ended", output: null };
          }
        }
        signal.throwIfAborted();
        if (outcome.state === "parked") {
          const summary = "Waiting for a media job.";
          await takeCancel(summary);
          // Release changes state and wake time atomically. Until then a lost lease is reclaimable.
          await append(journal, MEDIA_WAIT, { wakeAt: outcome.wakeAt }, { summary });
          return { ...outcome, again: true };
        }
        end = { state: "ended", summary: "Media program completed.", output: outcome.output };
        // A result read may have published the last meter or credit. Keep the
        // finished output across retries, without running the program again.
        if (actions?.tools || delivery || denied.length) {
          if (!key) throw new Error("Media turn binding changed.");
          const prior = entries.findLast(e => e.conversationId === root && e.kind === MEDIA_DELIVERY)?.data as
            { receiptDelayMs?: number; turn_id: string; rejected?: string[] } | undefined;
          const previousWait = prior?.turn_id === activeTurn ? prior : undefined;
          const rejected = new Set([...denied, ...(previousWait?.rejected ?? delivery?.rejected ?? [])]);
          if (failedCall) rejected.add(failedCall);
          const sink = actions?.tools?.host ?? host.mediaOutcomeHost;
          if (!sink) host.log?.(`media run ${claim.runId}: receipt sink unavailable`);
          const failure = sink
            ? await flushToolOutcomes(host.store.toolAdmissions, sink, key, signal, actions?.tools?.log ?? host.log, undefined, rejected)
            : { error: new Error("Media receipt delivery unavailable."), failures: undefined };
          signal.throwIfAborted();
          // Remember terminal calls across claims, but let every other call
          // finish its ordered delivery before reporting the failed receipt.
          let retry = false;
          if (failure?.failures) {
            for (const [call, error] of failure.failures) {
              if (permanentDeliveryFailure(error)) rejected.add(call);
              else retry = true;
            }
          } else if (failure) retry = !permanentDeliveryFailure(failure.error);
          if (!retry && (failure || rejected.size)) {
            receiptRejected = true;
            const summary = failedCall ? "The host could not accept the media receipts."
              : "The media program completed, but the host could not accept its receipts.";
            end = { state: "failed", cause: "platform", summary };
            host.log?.(mediaFailureLine(claim.runId, "platform", failure?.error ?? new Error("Media receipt previously rejected.")));
          } else if (retry) {
            if (actions) await actions.persist({ type: "delivery", output: outcome.output,
              ...(failedCall ? { failedCall } : {}), ...(rejected.size ? { rejected: [...rejected] } : {}) });
            signal.throwIfAborted();
            const summary = "Waiting for media receipts.";
            await takeCancel(summary);
            const receiptDelayMs = nextDelay(previousWait?.receiptDelayMs);
            const wakeAt = Date.now() + receiptDelayMs;
            await append(journal, MEDIA_DELIVERY, { wakeAt, receiptDelayMs, turn_id: activeTurn, rejected: [...rejected] }, { summary });
            return { state: "parked", again: true, wakeAt };
          }
        }
      } catch (error) {
        if (signal.aborted) return { state: "interrupted" };
        if (error instanceof MediaBudget && policy && !stop.snapshot.reason && cancelled === undefined) {
          const park = policy.park({ message: error.refusal.refuse, forGood: false, figures: error.refusal.figures },
            effective.maxCostUsd ?? GUARD_USD);
          if (park.outcome === "parked") {
            await append(journal, KINDS.budget, { pending: park.pending, words: park.words, unsent: error.step },
              { state: "parked", summary: park.words });
            return { state: "parked" };
          }
        }
        if (error instanceof MediaWait) {
          const reason = error instanceof MediaLookupWait ? "lookup" : error.reason;
          const budget = reason === "pause_budget";
          const receipt = reason === "receipt";
          const recovery = reason === "route" || reason === "lookup";
          if (!stop.snapshot.reason || receipt || recovery) {
            const summary = receipt ? "Waiting for media receipts." : recovery ? "Waiting for a media job." : "Waiting for media admission.";
            if (reason === "route") host.log?.(`media run ${claim.runId}: protected route unavailable`);
            if (receipt || recovery) await takeCancel(summary);
            // A raise wakes the run. Keep polling for other changes in room.
            // A different wait or a new turn starts again at five seconds.
            const delay = nextDelay(budget ? wait?.budgetDelayMs : receipt ? wait?.receiptDelayMs
              : recovery && wait?.reason === reason ? wait.delayMs : undefined);
            const wake = reason === "pause_balance" ? {} : { wakeAt: Date.now() + delay };
            await append(journal, MEDIA_WAIT, { ...wake, reason, turn_id: activeTurn,
              ...(error instanceof MediaUsageWait && { unsent: error.unsent }),
              ...(budget ? { budgetDelayMs: delay } : receipt ? { receiptDelayMs: delay } : recovery ? { delayMs: delay } : {}) }, { summary });
            return { state: "parked", again: true, ...wake };
          }
        }
        // Never copy vendor text, code, source references or signed URLs to the run's public summary.
        const message = error instanceof Error ? error.message : "";
        const summary = error instanceof MediaProblem || error instanceof LinkedFolder ? error.message
          : message === "Media cap exceeded." ? message
          : message.startsWith("Media submission refused") ? "Media submission refused. No job was made for that step."
          : message.startsWith("Media submit outcome unknown.")
          ? "Media submit outcome unknown. No job was sent again."
          : "The media program could not complete. Check its calls, file permissions and budget.";
        const problem = error instanceof MediaProblem ? error.reason : undefined;
        // A named kind's class is its kind's (mediaFailureCause): the caller's own program or input is `refused`; an output
        // this host could not save, a catalog that failed or a submit this server or its gateway refused is `platform`.
        const cause = problem ? mediaFailureCause(problem)
          : message === "Media cap exceeded." ? "limit"
          : error instanceof LinkedFolder ? "platform"
          : message.startsWith("Media submission refused") ? "refused" : "internal";
        end = { state: "failed", summary, cause, ...(problem ? { mediaFailure: problem } : {}) };
        // The run's error says only its class and the host's sentence; what failed is said here, on the runner's log, by
        // run id, so a reader of the run's error (and any ref a host shows with it) can find its cause.
        if (cancelled === undefined && stop.snapshot.reason?.kind !== "command") host.log?.(mediaFailureLine(claim.runId, cause, error));
      } finally {
        await harness?.close(ctx).catch(() => {});
        await holds.release();
      }
      const reason = stop.snapshot.reason;
      if (signal.aborted) return { state: "interrupted" };
      if (reason && reason.kind !== "command") return { state: "interrupted" };
      if (!receiptRejected) {
        if (reason?.kind === "command") end = stopEnd(reason.cancel);
        else if (cancelled !== undefined) end = stopEnd(cancelled);
      }
      // Closing the harness closes its journal. Finalize under a new handle to this same claim.
      const final = deps.journal(claim);
      const cost = endCostOf(runCostOf(inLogOrder(await journalEntries(final, ctx))));
      const { state, summary, outcome } = end;
      await append(final, KINDS.end, { ...end, ...cost }, { state, summary, ...(outcome ? { outcome } : {}), ...cost },
        reason?.kind === "command" ? reason.commandId : undefined);
      return state === "failed" ? { state, error: { code: MEDIA_FAILED, message: summary ?? "Media program failed.", ...(end.cause ? { cause: end.cause } : {}) } } : { state };
    }
    return {
      start(claim) {
        const settled = start(claim);
        stop.move({ type: "attach", settled });
        return settled;
      },
      async command(command) {
        if (!launch.features?.tool_admission_v1) {
          if (command.kind !== "raise" || !protectedTurn) return { refused: "A media program accepts cancellation only." };
          if (collecting && !raises.some(raise => raise.takes.includes(command.id))) raises.push({ capUsd: (command.body as { capUsd: number }).capUsd, takes: [command.id] });
          return { later: "A media raise applies at a claim boundary." };
        }
        if (command.kind !== "raise") return { refused: "A media program accepts only cancellation and budget raises." };
        if (!collecting) return { later: "The next media claim will take the raise." };
        const body = command.body as { capUsd?: unknown; limits?: unknown; ceilingUsd?: unknown } | null;
        const usd = typeof body?.capUsd === "number" ? body.capUsd : NaN;
        if (protectedTurn && raises.some(raise => raise.takes.includes(command.id))) return { taken: true };
        const entries = protectedTurn ? await journalEntries(host.store.readJournal(command.runId), ctx) : undefined;
        if (entries?.some(e => e.kind === KINDS.raise && (e.data as { takes?: number[] })?.takes?.includes(command.id))) return { taken: true };
        const capUsd = raises.at(-1)?.capUsd ?? (entries
          ? foldCapRaiseState(entries).lastRaise?.to ?? launch.maxCostUsd
          : capOf(launch.maxCostUsd, await host.store.commands(command.runId, 0)));
        const lastRaise = capUsd !== undefined && capUsd !== launch.maxCostUsd ? { to: capUsd } : undefined;
        const validate = protectedTurn ? (await policyFor(command.runId)).checkRaise : checkRaise;
        const check = validate({ capUsd, lastRaise }, usd);
        if (check.refused !== undefined) return { refused: check.refused };
        const limits = runLimitsOf(body?.limits);
        if ((launch.limits || body?.limits !== undefined) && (!limits || !launch.limits ||
            !isDeepStrictEqual(limits.rates, launch.limits.rates) || Math.abs(limitsSumUsd(limits) - usd) > CAP_TOLERANCE)) {
          return { refused: "The raised budgets must match the cap and keep the launch rates." };
        }
        raises.push({ capUsd: usd, takes: [command.id], ...(limits ? { allowances: limits.allowances } : {}),
          ...(typeof body?.ceilingUsd === "number" ? { ceilingUsd: body.ceilingUsd } : {}) });
        return { taken: true };
      },
      async stop(reason) {
        stop.move({ type: "stop", reason });
        if (reason.kind !== "command") abort.abort();
        await stop.snapshot.settled;
      },
    };
  };
}
