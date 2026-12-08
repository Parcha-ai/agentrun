// A run's learning receipt (GET /runs/{id} `learning_receipt`): one line a person reads of what learning did on the run,
// and the facts it is made of (`items`). The server derives it from what the run's records already hold, so it reads the
// same on every harness: the run's learning rounds (store-reads/learning.ts roundsOf), its path, the learned workflow
// calls and the first choice its record keeps (pathViewOf), its agent's promotion records (learn/promote.ts), the money
// rule's two sides (store-reads/learning.ts pastRunsOverStore), its own completed runs toward the next threshold
// (learning-setting.ts thresholdOf), its learning cost (`cost.learning_usd`), and what became of the compile its end could
// ask (its rounds' `compile`, runner/reflect-hook.ts). Nothing is stored for it.
// A receipt carries counts, workflow names and dollars, never a correction's words, an input or an answer: what a purge
// takes leaves nothing here to take.
import type { Store } from "./store/store.js";
import { type CompileNotDue, compileKept, type CompileRefused, type LearningCompile, type LearningMode, type LearningReason } from "./learning.js";
import type { RunLaunch } from "./run-launch.js";
import { readLaunchBody } from "./run-launch.js";
import { answerStepDownOf, draftsEarly, runLearningOf, type Threshold, thresholdOf } from "./learning-setting.js";
import { lastOwnRuns, draftFailedOf } from "./learn/compile.js";
import { championOf, type PromotionRecord, promotionOf, promotionsOf } from "./learn/promote.js";
import { workflowCallsIn, type WorkflowCall } from "./learning-cost.js";
import { pastRunsOverStore, roundsOf } from "./store-reads/learning.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Revise, WORKFLOW_FIRST, workflowCostsOf } from "./runner/workflow-first.js";
import { CORRECTED_HOLD } from "./runner/promotion.js";
import { isTerminalStatus } from "./run-status.js";
import { runEntries } from "./store-reads/journal.js";
import { sdkBindingOf } from "./sdk/runtimes.js";
import { learningChildrenOf } from "./learning-work.js";
import { readAudits } from "./learn/audit.js";

/** Why a run of an agent that would learn learned nothing by design: `agent`, its definition turned learning off
 *  (`learning: false`); `server`, this server's learning is off; `use`, its start asked to use what its agent learned
 *  and keep nothing; `other_disk`, it ran on a disk of its own, which learns nothing. */
export type ReceiptOff = "agent" | "server" | "use" | "other_disk";
/** Why a learned workflow does not serve: `audits`, its audits disagreed; `check`, its check fell under the bar;
 *  `correction`, a correction merged after it was promoted; `draft_failed`, its draft failed its checks; `unchecked`,
 *  nothing to check it on; `cost`, the money rule stopped it (it costs as much as the agent by hand); `no_by_hand_cost`,
 *  the money rule stopped it with no cost by hand to hold it to. */
export type ReceiptHeld = "audits" | "check" | "correction" | "draft_failed" | "unchecked" | "cost" | "no_by_hand_cost";
/** The learning ends a receipt says kept nothing for a reason a person acts on (a plain `empty`, a cancel and `use` are
 *  not said this way). */
export const RECEIPT_DROPPED = ["seed_failed", "learning_bound", "no_budget", "unknown_cost", "crashed", "reflect_failed", "checker", "reset", "purged_since_seed"] as const;
export type ReceiptDropped = (typeof RECEIPT_DROPPED)[number];

/** One fact of a receipt. */
export type ReceiptItem =
  | { readonly kind: "off"; readonly why: ReceiptOff }
  | { readonly kind: "dropped"; readonly reason: ReceiptDropped }
  | { readonly kind: "corrections_added"; readonly count: number }
  | { readonly kind: "workflow_compiled"; readonly workflow: string | null; readonly kept: boolean; readonly draft?: true; readonly check?: "started" }
  | { readonly kind: "workflow_served"; readonly workflow: string; readonly served_usd: number | null; readonly by_hand_usd: number | null }
  | { readonly kind: "workflow_handed_back"; readonly workflow: string }
  | { readonly kind: "workflow_audited"; readonly workflow: string; readonly ended: boolean; readonly agreed: boolean | null }
  | { readonly kind: "workflow_called"; readonly workflow: string; readonly checked: boolean }
  | { readonly kind: "workflow_checking"; readonly workflow: string }
  | { readonly kind: "workflow_held"; readonly workflow: string; readonly reason: ReceiptHeld; readonly recompiling: boolean; readonly agreed?: number; readonly disagreed?: number; readonly of?: number; readonly served_usd?: number; readonly by_hand_usd?: number }
  | { readonly kind: "answer_step_down"; readonly workflow: string; readonly state: AnswerStepDown }
  | { readonly kind: "runs_until"; readonly what: Threshold["what"]; readonly n: number }
  | { readonly kind: "learning_cost_usd"; readonly usd: number | null }
  | ReceiptCompile;
/** What became of the run's ask for a compile (learning.ts LearningCompile) as a receipt carries it: its outcome with
 *  its counts, codes and workflow name, never an error's words (GET /runs/{id}/learning `compile` has those). */
export type ReceiptCompile =
  | { readonly kind: "compile"; readonly outcome: "kept"; readonly workflow: string; readonly digest: string | null }
  | { readonly kind: "compile"; readonly outcome: "kept_nothing"; readonly drafts: number }
  | { readonly kind: "compile"; readonly outcome: "refused"; readonly reason: CompileRefused }
  | { readonly kind: "compile"; readonly outcome: "errored" }
  | { readonly kind: "compile"; readonly outcome: "not_due"; readonly reason?: CompileNotDue; readonly runs?: number; readonly compile_after?: number };
export type ReceiptKind = ReceiptItem["kind"];
export const RECEIPT_KINDS = ["off", "dropped", "corrections_added", "workflow_compiled", "workflow_served", "workflow_handed_back", "workflow_audited", "workflow_called", "workflow_checking", "workflow_held", "answer_step_down", "runs_until", "learning_cost_usd", "compile"] as const satisfies readonly ReceiptKind[];
/** Where a workflow's step-down (learning.answer_step_down, learn/step-down.ts) stood for a run it served: `served`, its
 *  fast-answer revision answered it; `checking`, the revision it steps down from answered it while that one is checked;
 *  `fell_back`, that revision answered it because the fast-answer one is held. */
export const ANSWER_STEP_DOWN = ["served", "checking", "fell_back"] as const;
export type AnswerStepDown = (typeof ANSWER_STEP_DOWN)[number];
export type Receipt = { readonly text: string; readonly items: readonly ReceiptItem[] };

/** A dollar figure in a receipt's words: cents, "under $0.01" for less than a cent, "$0" for none. */
export const receiptUsd = (usd: number): string => (usd === 0 ? "$0" : usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const named = (workflow: string) => `\`${workflow}\``;

const OFF_WORDS: Record<ReceiptOff, string> = {
  agent: "Learning is off for this agent.",
  server: "Learning is off on this server.",
  use: "This run used what I learned and kept nothing.",
  other_disk: "This run ran on a disk of its own, so it learned nothing.",
};
const DROPPED_WORDS: Record<ReceiptDropped, string> = {
  seed_failed: "what I learned could not be read",
  learning_bound: "learning reached its safety bound for this run",
  no_budget: "its cap left too little to learn",
  unknown_cost: "its cost was not known",
  crashed: "it crashed",
  reflect_failed: "its look back failed",
  checker: "the checks refused what it learned",
  reset: "my learning was reset",
  purged_since_seed: "a run it started from was deleted",
};
const STOPPED = "; stopped until a correction or new runs";

/** A compile's outcome in a person's words, only where no other item of the receipt (`items`) says it already: a kept
 *  draft or a failed one is `workflow_compiled`'s, a cap's refusal a `dropped` item's, a count toward a threshold
 *  `runs_until`'s, a failed turn `dropped` `reflect_failed`'s; a compile not due for want of runs, a workflow, a
 *  completed run, or its revise asked already, is not said. */
function compileSentence(item: ReceiptCompile, items: readonly ReceiptItem[]): string | undefined {
  const has = (match: (one: ReceiptItem) => boolean) => items.some(match);
  switch (item.outcome) {
    case "kept": return undefined;
    case "kept_nothing": return has((one) => one.kind === "workflow_compiled") ? undefined : `My ${plural(item.drafts, "workflow draft")} failed ${item.drafts === 1 ? "its" : "their"} checks.`;
    case "refused":
      if (has((one) => one.kind === "dropped" && one.reason === item.reason)) return undefined;
      return {
        no_budget: "I did not write my workflow: its cap left too little.",
        unknown_cost: "I did not write my workflow: its cost was not known.",
        secret_in_prompt: "I did not write my workflow: what it would be told holds a secret.",
        hook_withheld: "I did not revise my workflow: the launch hook's host did not keep it.",
        learning_bound: "I did not write my workflow: learning reached its safety bound for this run.",
      }[item.reason];
    case "errored": return has((one) => one.kind === "dropped" && one.reason === "reflect_failed") ? undefined : "My workflow compile failed; the run's learning says why.";
    case "not_due":
      if (item.reason === "no_caller") return "No workflow is written from this run: it names no caller.";
      if (item.reason === "stopped" && !has((one) => one.kind === "workflow_held")) return "My workflow compile is stopped until a correction or new runs.";
      return undefined;
  }
}

/** One item in a person's words, beside the receipt's others (`items`). */
function sentenceOf(item: ReceiptItem, items: readonly ReceiptItem[]): string | undefined {
  switch (item.kind) {
    case "compile": return compileSentence(item, items);
    case "off": return OFF_WORDS[item.why];
    case "dropped": return `Learning kept nothing from this run: ${DROPPED_WORDS[item.reason]}.`;
    case "corrections_added": return `Learned ${plural(item.count, "correction")}.`;
    case "workflow_compiled":
      // A draft written before its check (`draft`: draft_after under serve_after) is said to be one. The same words for
      // a managed agent, whose learned_workflow tool offers it from its next run, and a connected SDK agent, whose starts
      // are given promoted workflows alone: what it waits for is its check.
      // Its check started at this run's end (promotion.ts checkWritten): it serves from the run after the check passes.
      if (item.kept && item.check === "started") return `Wrote my ${item.draft ? "draft " : ""}workflow ${named(item.workflow ?? "")} and started its check; it serves once the check passes.`;
      if (item.kept) return `Wrote my ${item.draft ? "draft " : ""}workflow ${named(item.workflow ?? "")}; it serves once its check passes.`;
      return item.workflow ? `My draft of workflow ${named(item.workflow)} failed its checks.` : "My workflow draft failed its checks.";
    case "workflow_served": {
      const cost = item.served_usd === null ? "" : item.by_hand_usd === null ? `: ${receiptUsd(item.served_usd)}` : `: ${receiptUsd(item.served_usd)} instead of ${receiptUsd(item.by_hand_usd)} by hand`;
      return `Served by my workflow ${named(item.workflow)}${cost}.`;
    }
    case "workflow_handed_back": return `My workflow ${named(item.workflow)} handed this run back to me.`;
    case "workflow_audited":
      if (!item.ended) return "An audit is checking this job's answer.";
      return item.agreed === null ? "An audit reran this job and reached no verdict." : `An audit reran this job and ${item.agreed ? "agreed" : "disagreed"} with the answer.`;
    case "workflow_called": return item.checked ? `Called my workflow ${named(item.workflow)}.` : `Called my draft workflow ${named(item.workflow)} (not checked yet).`;
    case "workflow_checking": return `My workflow ${named(item.workflow)} is being checked; I answered this run myself.`;
    case "workflow_held": {
      const next = item.recompiling ? "; recompiling" : STOPPED;
      const why = {
        audits: `${item.disagreed ?? 0} of ${item.of ?? 0} audits disagreed${next}`,
        check: `its check agreed on ${item.agreed ?? 0} of ${plural(item.of ?? 0, "run")}${next}`,
        correction: `a correction came after it was checked${next}`,
        draft_failed: `its draft failed its checks${next}`,
        unchecked: "it had nothing to check it on",
        cost: `it cost ${receiptUsd(item.served_usd ?? 0)} a run against ${receiptUsd(item.by_hand_usd ?? 0)} by hand`,
        no_by_hand_cost: "no run by hand has a known cost to hold it to",
      }[item.reason];
      return `My workflow ${named(item.workflow)} is held: ${why}.`;
    }
    case "answer_step_down": return {
      served: "Its answer ran on the fast model, a step-down its check and audits hold to my own answers.",
      checking: `A fast-answer revision of my workflow ${named(item.workflow)} is being checked against my own answers.`,
      fell_back: `The fast-answer revision of my workflow ${named(item.workflow)} is held, so the one that answers on my own model served.`,
    }[item.state];
    case "runs_until": return `${plural(item.n, "more run", "more runs")} until I ${{ compile: "write my workflow", draft: "write my draft workflow", check: "check my workflow to run it first" }[item.what]}.`;
    case "learning_cost_usd": return item.usd === null ? "Learning's cost is not known yet." : `Learning cost ${receiptUsd(item.usd)}.`;
  }
}

/** What learning did when it did nothing a receipt names. */
export const NOTHING_LEARNED = "Nothing new learned on this run.";

/** A receipt from its items: their sentences, in order, as one line; NOTHING_LEARNED for none. */
export function receiptOf(items: readonly ReceiptItem[]): Receipt {
  const said = items.map((item) => sentenceOf(item, items)).filter((one): one is string => Boolean(one));
  return { text: said.length ? said.join(" ") : NOTHING_LEARNED, items };
}

/** `receipt` with the run's learning cost (its run read's `cost.learning_usd`) as its last item: unknown (null) is said,
 *  $0 is not (a run whose learning spent nothing). Null stays null. */
export function withLearningCost(receipt: Receipt | null, usd: number | null | undefined): Receipt | null {
  if (!receipt || usd === undefined || usd === 0 || receipt.items.some((item) => item.kind === "off")) return receipt;
  return receiptOf([...receipt.items, { kind: "learning_cost_usd", usd }]);
}

/** A kept compile as a receipt carries it (ReceiptCompile): no error's words, its workflow cut by `name`. */
function receiptCompileOf(compile: LearningCompile, name: (workflow: string) => string): ReceiptCompile {
  switch (compile.outcome) {
    case "kept": return { kind: "compile", outcome: "kept", workflow: name(compile.workflow), digest: compile.digest };
    case "kept_nothing": return { kind: "compile", outcome: "kept_nothing", drafts: compile.drafts };
    case "refused": return { kind: "compile", outcome: "refused", reason: compile.reason };
    case "errored": return { kind: "compile", outcome: "errored" };
    case "not_due": return { kind: "compile", ...compile };
  }
}

/** A workflow hold's facts as a receipt says them, from its promotion record. */
function heldOf(workflow: string, record: PromotionRecord): ReceiptItem {
  const stopped = record.check?.stopped === true || record.audit?.stopped === true;
  const recompiling = !stopped;
  if (record.audit) return { kind: "workflow_held", workflow, reason: "audits", recompiling, disagreed: record.audit.disagreements.length, of: record.audit.rows };
  if (record.reason.startsWith(CORRECTED_HOLD)) return { kind: "workflow_held", workflow, reason: "correction", recompiling };
  if (draftFailedOf(record)) return { kind: "workflow_held", workflow, reason: "draft_failed", recompiling };
  if (record.check?.n === 0) return { kind: "workflow_held", workflow, reason: "unchecked", recompiling: false };
  return { kind: "workflow_held", workflow, reason: "check", recompiling, agreed: record.check?.agreed ?? 0, of: record.check?.n ?? 0 };
}

/** Where `workflow`'s step-down stood for a run its revision at `digest` served, over the records as of the run's end:
 *  `served` when that revision is a step-down; else, of the newest step-down from it, `checking` while it replays and
 *  `fell_back` once it is held; undefined for none (or one promoted, which serves the runs it may). */
function stepDownOf(records: readonly PromotionRecord[], workflow: string, digest: unknown): AnswerStepDown | undefined {
  if (typeof digest !== "string") return undefined;
  if (promotionOf(records, workflow, digest)?.step_down) return "served";
  const down = records.findLast((one) => one.workflow === workflow && one.step_down?.from === digest);
  const now = down ? promotionOf(records, workflow, down.digest)?.decided : undefined;
  return now === "replaying" ? "checking" : now === "hold" ? "fell_back" : undefined;
}

/** The run read's fields a receipt reads (store-view.ts viewOfRun and server.ts allInViewOf). */
export type ReceiptView = {
  readonly kind?: unknown;
  readonly agent_id?: unknown;
  readonly status?: unknown;
  readonly poll_after_ms?: unknown;
  readonly audit_of?: unknown;
  readonly imported_from?: unknown;
  readonly learning?: { readonly state?: unknown; readonly reason?: unknown } | null;
  readonly path?: unknown;
  readonly workflow?: { readonly name?: unknown } | null;
  readonly workflow_calls?: unknown;
  readonly first_choice?: unknown;
  readonly cost?: { readonly usd?: unknown; readonly upper_bound?: unknown } | null;
};
const usdOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Run `runId`'s receipt as its read gives it (`view`, the run read with its costs), less its learning cost
 *  (withLearningCost adds it): null while the run is not settled (not ended, or its end-of-run turn still at work),
 *  for a workflow's run, an imported run, a check's replay and an audit's shadow, and for a run of an agent that does not
 *  learn. `learning`: this server's switch. `shown`: the learning reads' cut, which every workflow name passes, read only
 *  for a run that learns. */
export async function receiptOverStore(store: Store, runId: string, view: ReceiptView, { learning, shown: shownOf }: { readonly learning: LearningMode; readonly shown: () => Promise<{ readonly name: (name: string) => string }> }): Promise<Receipt | null> {
  if (view.kind !== "agentic" || view.audit_of || view.imported_from || view.path === "replay") return null;
  if (typeof view.status !== "string" || !isTerminalStatus(view.status) || view.poll_after_ms !== 0) return null;
  if (view.learning?.state === "reflecting") return null;
  const row = await store.runs.get(runId);
  if (!row || typeof view.agent_id !== "string") return null;
  const launch: RunLaunch | undefined = await Promise.resolve().then(() => store.runs.launch(runId)).then((one) => readLaunchBody(one.body), () => undefined);
  if (launch?.replay || launch?.audit) return null;
  const revision = await store.agents.revision(row.revisionId);
  const setting = runLearningOf(launch, revision?.body);
  const started = launch?.learning;
  // A run that started with no learning: off when its agent turned it off, or its agent learns and this server's
  // learning is off; else its agent does not learn.
  if (!started) {
    if (setting === false) return receiptOf([{ kind: "off", why: "agent" }]);
    if (learning === "off" && (setting === true || (setting !== null && typeof setting === "object"))) return receiptOf([{ kind: "off", why: "server" }]);
    return null;
  }
  if (started.use) return receiptOf([{ kind: "off", why: "use" }]);
  if (started.seedFailed === "other_disk") return receiptOf([{ kind: "off", why: "other_disk" }]);
  const agentId = view.agent_id;
  // Whether its agent drafts before the check (draft_after under serve_after): only then is a draft said to be one, and
  // counted toward in two steps.
  const early = draftsEarly(setting);
  const shown = await shownOf();
  const name = (workflow: string) => shown.name(workflow);
  const items: ReceiptItem[] = [];

  // What its rounds kept (oldest first): its owner's corrections (a count, never their words), and its compile turns'
  // drafts. A draft is written only when its round merged: a digest says the draft passed its checks, and a round whose
  // save failed or was refused (dropped, its reason said above) keeps the record all the same, so that draft is said as
  // nothing written. The newest draft a round saved is said; with none saved, the newest that failed its checks.
  const rounds = await roundsOf(store, runId).catch(() => []);
  let corrections = 0;
  let saved: ReceiptItem | undefined;
  let savedAt: { readonly workflow: string; readonly digest: string } | undefined;
  let failed: ReceiptItem | undefined;
  let drafted = false;
  // What became of its compile asks: the newest a round kept (the revision `workflow_compiled` names), else its newest
  // round's. A compile learning's runaway bound refused says so there (`refused`, `learning_bound`), never as a draft
  // that failed its checks: its record (`stopped`) is no draft here.
  let asked: LearningCompile | undefined;
  for (const round of rounds) {
    const kept = (round.proposal ?? {}) as { state?: unknown; corrections?: unknown; compiled?: unknown; draft_errors?: unknown; compile?: unknown };
    const compile = compileKept(kept.compile);
    if (compile && (compile.outcome === "kept" || asked?.outcome !== "kept")) asked = compile;
    if (kept.state === "merged" && typeof kept.corrections === "number" && Number.isInteger(kept.corrections) && kept.corrections > 0) corrections += kept.corrections;
    const record = kept.compiled as { workflow?: unknown; digest?: unknown; stopped?: unknown } | undefined;
    if (record && typeof record === "object" && record.stopped === "learning_bound") {
      // No draft: its compile's `refused` says it.
    } else if (record && typeof record === "object" && typeof record.workflow === "string") {
      drafted = true;
      if (typeof record.digest !== "string") failed = { kind: "workflow_compiled", workflow: name(record.workflow), kept: false };
      else if (kept.state === "merged") {
        saved = { kind: "workflow_compiled", workflow: name(record.workflow), kept: true, ...(early ? { draft: true as const } : {}) };
        savedAt = { workflow: record.workflow, digest: record.digest };
      }
    } else if (Array.isArray(kept.draft_errors) && kept.draft_errors.length) {
      drafted = true;
      failed = { kind: "workflow_compiled", workflow: null, kept: false };
    }
  }
  // A revision this run wrote whose check started at this run's end (promotion.ts checkWritten): a record of its digest
  // whose replay runs are this run's learning work (learning-work.ts), whenever it was written (its learning ends after
  // its row does). One whose check waits for more runs (an early draft) is said by runs_until below, as before.
  const children = await learningChildrenOf(store.settings, runId).catch(() => []);
  const replays = new Set(children.flatMap((child) => (child.kind === "replay" && child.run !== null ? [child.run] : [])));
  if (saved && savedAt && replays.size) {
    const all = await promotionsOf(store.learning, agentId).catch(() => []);
    if (all.some((one) => one.workflow === savedAt.workflow && one.digest === savedAt.digest && one.runs?.some((run) => replays.has(run)))) saved = { ...saved, check: "started" } as ReceiptItem;
  }
  // Its newest round's reason it kept nothing, said only when no round of it kept anything (a follow-up's round that
  // was refused leaves what an earlier round kept).
  const reason = view.learning?.reason;
  if (!rounds.some((round) => (round.proposal as { state?: unknown } | null | undefined)?.state === "merged") && (RECEIPT_DROPPED as readonly unknown[]).includes(reason)) items.push({ kind: "dropped", reason: reason as ReceiptDropped });
  if (corrections > 0) items.push({ kind: "corrections_added", count: corrections });
  const compiled = saved ?? failed;
  if (compiled) items.push(compiled);
  if (asked) items.push(receiptCompileOf(asked, name));

  // What its learned workflows did on it: the platform's call first (served or handed back), the agent's own calls, and
  // why none served when one was there to.
  const calls: WorkflowCall[] = workflowCallsIn({ workflow_calls: view.workflow_calls });
  const laid = started.workflows ?? [];
  // The agent's promotion records as they stood when the run ended: a promotion or hold written since never changes what
  // an older run's receipt says (a held workflow promoted later, a newer champion of one it called).
  const asOf = row.endedAt ?? Number.POSITIVE_INFINITY;
  let records: PromotionRecord[] | undefined;
  const promotions = async () => (records ??= (await promotionsOf(store.learning, agentId).catch(() => [])).filter((one) => !(Date.parse(one.at) > asOf)));
  const servedName = typeof view.workflow?.name === "string" ? view.workflow.name : null;
  const platform = calls.find((call) => call.caller === "platform" && call.outcome !== "refused");
  if (servedName && (platform || view.first_choice === "served")) {
    if (view.path === "workflow") {
      const past = await pastRunsOverStore(store, agentId).catch(() => undefined);
      items.push({ kind: "workflow_served", workflow: name(servedName), served_usd: view.cost?.upper_bound === true ? null : usdOf(view.cost?.usd), by_hand_usd: past?.by_hand?.mean_usd ?? null });
      const down = answerStepDownOf(setting) ? stepDownOf(await promotions(), servedName, (row.metrics as { workflow_digest?: unknown } | null)?.workflow_digest) : undefined;
      if (down) items.push({ kind: "answer_step_down", workflow: name(servedName), state: down });
      // Its audit's shadow, once the run named it (learning-work.ts): over once the ledger's row of this run is written (its
      // verdict, or none), or once its shadow failed, was cancelled or is gone (no verdict comes).
      const shadow = children.find((child) => child.kind === "shadow" && child.run !== null);
      if (shadow?.run) {
        const audit = (await readAudits(store.learning, agentId).catch(() => [])).findLast((one) => one.source === "shadow" && one.run === runId && one.shadow_run === shadow.run);
        const shadowRow = audit ? undefined : await store.runs.get(shadow.run).catch(() => undefined);
        const ended = audit !== undefined || !shadowRow || shadowRow.state === "failed" || shadowRow.state === "stopped";
        items.push({ kind: "workflow_audited", workflow: name(servedName), ended, agreed: audit?.agreed ?? null });
      }
    } else if (view.path === "handed_back") items.push({ kind: "workflow_handed_back", workflow: name(servedName) });
  }
  const own = new Map<string, boolean>();
  for (const call of calls) {
    if (call.caller !== "agent" || call.outcome === "refused") continue;
    const checked = championOf(await promotions(), call.workflow)?.digest === call.digest;
    own.set(call.workflow, (own.get(call.workflow) ?? false) || checked);
  }
  for (const [workflow, checked] of own) items.push({ kind: "workflow_called", workflow: name(workflow), checked });
  // A laid workflow that did not serve for want of a promotion: `not_promoted` when its promotion's verdict served none
  // (its newest record holds it, or its check is at work or not started), `held` when a check refused it at the claim.
  // The record kept names no workflow, so it is the laid one the agent did not call itself whose newest record says why,
  // the newest such record first.
  if (view.first_choice === "held" || view.first_choice === "not_promoted") {
    const all = await promotions();
    const why = laid.filter((workflow) => !own.has(workflow)).map((workflow) => ({ workflow, record: all.findLast((one) => one.workflow === workflow) }))
      .filter(({ record }) => record === undefined || record.decided === "hold" || (view.first_choice === "not_promoted" && record.decided === "replaying"))
      .sort((a, b) => (a.record === undefined ? 1 : b.record === undefined ? -1 : a.record.at < b.record.at ? 1 : -1))[0];
    if (why?.record?.decided === "hold") items.push(heldOf(name(why.workflow), why.record));
    // An early draft no record names yet is not being checked: its check waits for serve_after runs, said below
    // (runs_until). Without early drafts, a draft's check starts on the claim after it, so it is.
    else if (why && (why.record || !early) && view.first_choice === "not_promoted") items.push({ kind: "workflow_checking", workflow: name(why.workflow) });
  }
  // The money rule's stop, as the run's claim made it: a cost stop's two numbers are kept on the run's journal (its
  // WORKFLOW_FIRST entry, needs_revision), never read again from today's costs, which runs since may have moved. A stop
  // with no such entry (the agent's own tool stopped), and no_by_hand_cost (which keeps none), name the laid workflow the
  // money rule holds; the reason is the record's either way.
  if (view.first_choice === "cost_stop" || view.first_choice === "no_by_hand_cost") {
    const kept = view.first_choice === "cost_stop" ? await runEntries(store, runId, BACKGROUND_CONTEXT).then((entries) => entries.findLast((entry) => entry.kind === WORKFLOW_FIRST && (entry.data as { outcome?: unknown } | undefined)?.outcome === "needs_revision")?.data as Partial<Revise> | undefined, () => undefined) : undefined;
    if (kept && typeof kept.workflow === "string" && typeof kept.served_usd === "number" && typeof kept.by_hand_usd === "number") {
      items.push({ kind: "workflow_held", workflow: name(kept.workflow), reason: "cost", recompiling: false, served_usd: kept.served_usd, by_hand_usd: kept.by_hand_usd });
    } else {
      const past = await pastRunsOverStore(store, agentId).catch(() => undefined);
      const line = past ? workflowCostsOf(past).find((one) => one.state === "needs_revision" && laid.includes(one.workflow)) : undefined;
      const workflow = line?.workflow ?? (laid.length === 1 ? laid[0] : undefined);
      if (workflow && view.first_choice === "cost_stop" && line?.reason === "over_line" && line.served && line.by_hand) items.push({ kind: "workflow_held", workflow: name(workflow), reason: "cost", recompiling: false, served_usd: line.served.mean_usd, by_hand_usd: line.by_hand.mean_usd });
      else if (workflow && view.first_choice === "no_by_hand_cost") items.push({ kind: "workflow_held", workflow: name(workflow), reason: "no_by_hand_cost", recompiling: false });
    }
  }

  // Counting toward the next threshold, over its own caller's completed runs up to this one (a run no caller started
  // counts toward nothing: run-caller.ts). With no learned workflow yet and nothing drafted on this run: its workflow
  // (`compile`, serve_after), or with early drafts its first draft (`draft`, draft_after). With early drafts only, a
  // draft this run wrote, or one it was offered that served none for want of a promotion (first choice `not_promoted`)
  // and no promotion record names yet (its check has not started), counts toward that check, which lets it run first
  // (`check`, serve_after). Never for a connected SDK agent's draft: its check is its native turns' shadow checks, never
  // this count, and it never runs first.
  if (!started.noWorkflows && launch?.caller !== undefined) {
    const sdk = sdkBindingOf((revision?.body as { sdk?: unknown } | undefined)?.sdk) !== undefined;
    const first = !laid.length && !drafted;
    const all = early && !sdk && laid.length && view.first_choice === "not_promoted" ? await promotions() : [];
    const unchecked = early && !sdk && (saved !== undefined || (view.first_choice === "not_promoted" && laid.some((workflow) => !all.some((one) => one.workflow === workflow))));
    const threshold = first || unchecked ? thresholdOf(setting, !first) : undefined;
    if (threshold) {
      const counted = (await lastOwnRuns(store, agentId, threshold.after, undefined, launch.caller, row).catch(() => undefined))?.length;
      if (counted !== undefined && counted < threshold.after) items.push({ kind: "runs_until", what: threshold.what, n: threshold.after - counted });
    }
  }
  return receiptOf(items);
}
