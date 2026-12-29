// The learning lane's end-of-run step on the runner (loop-contract.ts EndOfRunTurn): what a run that learns keeps
// beside its end, with no look-back turn and no grade. Two things, one merge a round on its agent's learning:
//   - its owner's feedback (a grade's words, a message after its first), appended to corrections.md as one line, with
//     no model turn;
//   - its compile turn (learn/compile.ts), when one is due, told the correction the round takes (a grade's words, say)
//     beside the owner's others: the job written as a workflow, or a revision of a held one,
//     checked (`checkDraft`: the workflow checks, its dry run, the secret and hidden-character refusals) and committed
//     directly, with the compiled record on the run's learning. A compile whose drafts all failed is recorded on the
//     agent's promotion records (compile once: `compileFailed`), never silent.
// What became of the compile, on a run whose end could ask one, is kept with its learning as `compile` (learning.ts
// LearningCompile): kept, kept nothing, refused, errored (its facts' failure logged too) or not due, and why.
// How it ended is kept beside the run's end (learning_proposals): merged with what it wrote (a correction it took kept
// whole as `correction`, which its replays' check reads: runner/promotion.ts correctionOf), or dropped with its reason
// and words. What the run must never learn (`refuse`: the host's secrets and what it was handed, its sign-in pointer
// among them) is refused by the checks and cut from everything the step keeps; a run whose list can't be read learns
// nothing.
import { cutStrings } from "../key-refusal.js";
import { type Problem, redactSecrets } from "../learn/index.js";
import { type CompileAsk, type CompiledRecord, COMPILE_TIMEOUT_MS, compileTurn, type DraftChecked, UNANSWERED } from "../learn/compile.js";
import type { CompileSkip, LearnedFile, LearningCompile } from "../learning.js";
import { type CorrectionApplies, correctionsCapOf, said, STOPPED } from "../learning-words.js";
import type { AlsoRow, EndOfRunKept, EndOfRunTurn } from "./loop-contract.js";
import { END_SIBLINGS_MS } from "./loop.js";
import type { CostApart } from "./metrics.js";

/** A turn the run's cap rule refused while it learned (the cap's refusal words, cap.ts CAP_REFUSAL_PREFIX): its admissions
 *  then read learning's ceiling (learning-work.ts learningCeilingOf), never the run's cap, so this is learning's runaway
 *  bound, the run's model key or its free-request limit, kept as `learning_bound`. */
export const CAP_REFUSAL = /^spend_cap_reached(?: \([^)]*\))?: /;

/** A draft the checks passed, as it is committed: its files whole, the README held for its owner's OK when it calls an
 *  unpriced tool (`held`), and the commit a revision was read at (`bases`, its conflict base). */
export type DraftCommit = {
  readonly name: string;
  readonly files: readonly { readonly path: string; readonly text: string }[];
  readonly held?: readonly string[];
  readonly bases?: Readonly<Record<string, string>>;
};

/** What a merge landed: the commit (the correction it left out beside its draft, and how many of corrections.md's oldest
 *  lines its kept correction dropped: learn/commit.ts LearningCommitResult `refusedCorrection`, `droppedLines`), or why
 *  it did not. */
export type Committed =
  | { readonly ok: true; readonly commit: string; readonly refusedCorrection?: readonly Problem[]; readonly droppedLines?: number }
  | { readonly ok: false; readonly reason: "conflict" | "refused" | "purged" | "unavailable"; readonly problems: readonly Problem[] };

/** What the step reads of the run and the host. */
export interface ReflectDeps {
  /** Whether the run's job gave nothing new to learn from: its only tool work was its learned workflows, each answering,
   *  with nothing said after its first message. Such a run compiles nothing unless a compile is due, and its learning is
   *  dropped `empty` in said.onlyWorkflow's words. Absent, or a read that throws: none. */
  readonly nothingNew?: (runId: string) => Promise<boolean>;
  /** The run's facts: whether it learns, a person's cancel, and its cost so far as a person is shown it (`costUsd`, kept
   *  as the job's). Never its cap: the cap bounds the agent's work, not its learning, so a run that spent its whole cap
   *  is asked its compile turn all the same, its requests held only by learning's runaway bound (learning-work.ts
   *  learningCeilingOf, read where they are admitted). `apart`: while the round's compile turn is open, the run's booking
   *  told apart at its first entry (metrics.ts runCostApart: the job's requests, admitted before it, and the turn's), so
   *  a job whose own request was still out as the step began is told from its compile once that books. Absent: none told
   *  apart, and the compile's spend is the run's less the job's alone. */
  readonly facts: (runId: string) => Promise<{ learns: boolean; cancelled?: boolean; costUsd: number | null; open?: number; apart?: CostApart }>;
  /** The most the step waits, once its compile turn closed, for the run's requests still out (facts' `open`: admitted,
   *  not booked yet) before it reads what the turn cost. Default END_SIBLINGS_MS, the end's own wait for them. */
  readonly settleMs?: number;
  /** What the run's owner said of it: a grade's words, and each message they sent after its first, in order. */
  readonly feedback: (runId: string) => Promise<readonly string[]>;
  /** Why the owner's words would be refused as a line of corrections.md (learn/commit.ts correctionRefused: the line
   *  alone, since a kept line drops the file's oldest lines to fit); empty when they would be taken. */
  readonly correctionRefused: (input: { runId: string; agentId: string; round: number; text: string; refuse: readonly string[] }) => Promise<readonly Problem[]>;
  /** The compile turn's facts (learn/compile.ts CompileAsk), `refuse` cut from what they quote: undefined when the run
   *  compiles nothing (its job not due, a workflow that answered). `correction`: the owner's words this round takes as a
   *  line of corrections.md (checked already: a refused one is never given), told the compile beside the corrections it
   *  knows. Absent: no compile turn. A read that throws asks none, kept as the compile's `errored` and logged; one that
   *  asks none says why through `skipped` (the compile's `not_due` with no reason when it says nothing). */
  readonly compileFacts?: (input: { runId: string; agentId: string; outcome: "completed" | "failed"; refuse: readonly string[]; round: number; correction?: string; skipped?: (why: CompileSkip) => void }) => Promise<CompileAsk | undefined>;
  /** Where the step says what it would otherwise keep quiet: a compile's facts that failed. Absent: unsaid. */
  readonly log?: (line: string) => void;
  /** When the correction a merge kept reaches the answers of a run of its job (learning-end.ts correctionAppliesOf), as
   *  its learning says it to the person who made it: `refuse`, what the run must never learn (the workflows it reads are
   *  cut as a claim's lay cuts them); `compiled`, what the round's own compile turn did (`kept` a draft, told the
   *  correction; `revise_unkept`, asked a revise and kept none). Absent, or a read that throws or says nothing:
   *  unsaid. */
  readonly correctionApplies?: (input: { runId: string; agentId: string; refuse: readonly string[]; compiled?: "kept" | "revise_unkept" }) => Promise<CorrectionApplies | undefined>;
  /** Compile once: a compile turn whose drafts all failed their checks (one answered, none passed) is the compile's
   *  attempt, kept on a promotion record (learning-end.ts recordDraftFailed) that compileFacts reads. Its `workflow` and
   *  `errors` come cut of `refuse`. Absent: none kept. */
  readonly compileFailed?: (input: { runId: string; agentId: string; compile: CompileAsk; workflow: string; errors: readonly string[] }) => Promise<void>;
  /** The compile turn's deadline, every attempt in it. Default learn/compile.ts COMPILE_TIMEOUT_MS. */
  readonly compileDeadlineMs?: number;
  /** Keeps the run's learning deadline at least `until` (its compile turn's start + that deadline), before the turn asks a
   *  model (learning-work.ts noteLearningDeadline). A write that fails fails the step: no compile turn without its bound.
   *  Absent: none kept. */
  readonly compileStarts?: (input: { runId: string; until: number }) => Promise<void>;
  /** Whether the round's merge would refuse any draft now for a run's purge since the run's seed, or since `base`, the
   *  save a revised workflow was read at (learn/commit.ts purgedSinceRead): asked once, before the compile turn's first
   *  request of a round with no owner's correction, so a learning already refused costs no turn. Absent, or a read that
   *  throws: the turn is asked, and the merge says. */
  readonly purgedSinceRead?: (input: { runId: string; agentId: string; round: number; base?: string }) => Promise<boolean>;
  /** One compile draft through the checks (learning-end.ts checkDraftOf): its errors, else what is committed and its
   *  digest. `revised`: a revision's workflow and the commit of main it was read at, its conflict base. */
  readonly checkDraft: (input: { runId: string; agentId: string; draft: { name: string; text: string }; refuse: readonly string[]; revised?: { readonly workflow: string; readonly base: string } }) => Promise<DraftChecked<DraftCommit>>;
  /** The round's merge on the agent's learning (learning-end.ts commitDirect): its draft and its owner's
   *  correction, one commit by the run. */
  readonly commit: (input: { runId: string; agentId: string; round: number; draft?: DraftCommit; correction?: string; refuse: readonly string[] }) => Promise<Committed>;
  /** Every value the run must never learn: the host's secrets and what the run was handed, its sign-in pointer among
   *  them; `unreadable` when what it was handed can't be read back, and the run learns nothing. Absent, none. */
  readonly refuse?: (runId: string) => Promise<readonly string[] | "unreadable">;
  /** For tests: the clock. Default Date.now. */
  readonly now?: () => number;
  /** Which end of the run this is: 1, its first (the default); an end after a follow-up opened the run again is the next
   *  round, kept beside the earlier rounds' (every row the step gives carries it), with a merge of its own. */
  readonly round?: number;
}

/** A learning kept beside the run's end: its state, reason and words, and what it wrote. */
const keptRow = (proposal: Record<string, unknown>): AlsoRow => ({ table: "learning_proposals", row: { turn: null, proposal } });
const dropped = (reason: string, detail: string, extra: object = {}): AlsoRow => keptRow({ ...extra, state: "dropped", reason, detail });

/** A kept row with every string in it cut of `refuse` in every form and of every secret-shaped run (redact/secrets.ts
 *  redactSecrets), with an empty list too. */
const cutRow = (row: AlsoRow, refuse: readonly string[]): AlsoRow =>
  row.table === "learning_proposals" ? { table: row.table, row: cutStrings(row.row, (text) => redactSecrets(text, refuse, Number.POSITIVE_INFINITY)) as typeof row.row } : row;

/** `rows` with round `round` on each learning row (none on a run's first, round 1). */
const roundOf = (rows: { readonly also: readonly AlsoRow[] } | undefined, round: number): { readonly also: readonly AlsoRow[] } | undefined =>
  !rows || round === 1 ? rows : { also: rows.also.map((row): AlsoRow => (row.table === "learning_proposals" ? ({ ...row, row: { ...row.row, round } } as AlsoRow) : row)) };

/** The end-of-run step for runs that learn. */
export function createReflectHook(deps: ReflectDeps): EndOfRunTurn {
  const round = deps.round ?? 1;
  const hook: EndOfRunTurn = async (input) => {
    const facts = await deps.facts(input.runId);
    if (!facts.learns) return undefined;
    const now = deps.now ?? Date.now;
    // When the job answered and what it cost: as the step starts, the run's spend so far is the job's. A compile turn an
    // earlier claim asked first (cut by a crash or a lost claim) reads that ask's, which it kept with its prompt. A run's
    // first round answered when its job's end was kept (the run's end time), never after it.
    let answeredAt = new Date(round === 1 && input.endedAt !== undefined ? input.endedAt : now()).toISOString();
    let job = facts.costUsd;
    const firstAsk = (kept: EndOfRunKept | undefined): boolean => {
      if (typeof kept?.answered_at !== "string" || (typeof kept.job_cost_usd !== "number" && kept.job_cost_usd !== null)) return false;
      [answeredAt, job] = [kept.answered_at, kept.job_cost_usd];
      return true;
    };
    const begun = firstAsk(input.keptOf?.(round));
    // What the step's model turns cost: the run's spend once it closed less the job's, unknown when either is. Kept with
    // every end once a compile turn was asked; 0 for an end that asked none. The step's only model turn is its compile
    // turn, so this is the compile's spend: it joins the revision it drafts, or the bill's unattributed when it kept no
    // draft (learn/ledger.ts record and summarize), never the run's own.
    // A request of the run still out (its answer in, its booking not written yet) reads the run's spend unknown only for
    // now: `settle` waits for it, bounded (settleMs), so the turn's last booking is counted. One still out past the bound
    // keeps the spend `look_back_pending`, and the run's ledger takes it from the run's cost at its end once that is known
    // (learn/ledger.ts lookBackSettledOf), never $0 or a guess. An unknown with nothing out is the booking's own: kept so.
    // A job whose own request is still out past the wait before the turn (below) is told from the turn by the journal
    // (facts' `apart`): known once that request booked, during the turn say; else the turn's own figure is kept, the job
    // `job_pending`, and the run's ledger takes the job as the run's cost at its end less the turn's (learn/ledger.ts
    // jobSettledOf). A job unknown with none of its requests out is the booking's own: kept so, unmarked.
    let asked = begun;
    type Facts = Awaited<ReturnType<ReflectDeps["facts"]>>;
    // The run's facts from `first` on, read again while `waiting` (by default: its cost unknown only for a request still
    // out, admitted, not booked yet), bounded (settleMs), so a booking that lands a moment later is counted: the newest.
    const settledRead = async (first: Facts, waiting = (read: Facts) => read.costUsd === null && (read.open ?? 0) > 0) => {
      let read = first;
      for (let waited = 0, pause = 50, bound = deps.settleMs ?? END_SIBLINGS_MS; waiting(read) && waited < bound && !input.signal.aborted; pause = Math.min(pause * 2, 1_000)) {
        const ms = Math.min(pause, bound - waited);
        await new Promise((resolve) => setTimeout(resolve, ms));
        waited += ms;
        read = await deps.facts(input.runId);
      }
      return read;
    };
    const spent = async (settle: boolean) => {
      if (!asked) return { answered_at: answeredAt, job_cost_usd: job, look_back_usd: 0 };
      const first = await deps.facts(input.runId);
      // The job's figure: as the step began, else the journal's for it once its requests all booked.
      const jobOf = (read: Facts) => job ?? read.apart?.job ?? null;
      // A job still unknown waits on the turn's own requests alone: its own request waited out its bound already.
      const read = !settle ? first : jobOf(first) !== null ? await settledRead(first) : await settledRead(first, (one) => one.apart !== undefined && one.apart.turn === null && one.apart.turnOpen > 0);
      const known = jobOf(read);
      if (known === null) {
        const turn = read.apart?.turn ?? null;
        const pending = turn !== null && (read.apart?.jobOpen ?? 0) > 0;
        return { answered_at: answeredAt, job_cost_usd: null, look_back_usd: turn, ...(pending ? { job_pending: true } : {}) };
      }
      const total = read.costUsd;
      const pending = total === null && (read.open ?? 0) > 0;
      return { answered_at: answeredAt, job_cost_usd: known, look_back_usd: total === null ? null : Math.max(0, Math.round((total - known) * 1e9) / 1e9), ...(pending ? { look_back_pending: true } : {}) };
    };
    // An end that asks nothing more: its drop alone, or, when an earlier claim asked the compile turn (stopped during it),
    // with that ask's figures and what the turn spent since, so the run's cost stays the job's own and the rest learning's.
    // A cut step waits on nothing (its end books what is still out at once, and keeps the step to its own bound).
    const unasked = async (row: AlsoRow) => (begun ? { also: [keptRow({ ...(row.row as { proposal: object }).proposal, ...(await spent(false)) })] } : { also: [row] });
    // A person's stop, before or during the step, or a fault: nothing kept.
    if (input.cut === "stopped" || facts.cancelled) return unasked(dropped("cancelled", said.stopped(STOPPED.cancelled)));
    if (input.cut === "stopped-looking") return unasked(dropped("cancelled", said.stopped(STOPPED.cancelledLooking)));
    if (input.cut === "faulted") return unasked(dropped("crashed", said.stopped(STOPPED.crashed)));
    // What the run must never learn, read once, before anything: a run whose list can't be read learns nothing, never
    // over a shorter one.
    const read = deps.refuse ? await deps.refuse(input.runId).catch(() => "unreadable" as const) : [];
    if (read === "unreadable") return unasked(dropped("reflect_failed", said.stopped(STOPPED.refuseUnread)));
    const refuse = read;
    // What became of the compile (learning.ts LearningCompile): kept on the row the step closes with, once its end could
    // ask one (`compileFacts`).
    let outcome: LearningCompile | undefined;
    const close = async (row: AlsoRow) => ({ also: [cutRow(row.table === "learning_proposals" ? keptRow({ ...(row.row.proposal as object), ...(await spent(true)), ...(outcome ? { compile: outcome } : {}) }) : row, refuse)] });
    // An error the compile's row keeps is said in the log too, cut as the row is.
    const errored = (reason: string) => {
      outcome = { outcome: "errored", reason };
      deps.log?.(`learning: run ${input.runId}: its compile errored: ${redactSecrets(reason, refuse, Number.POSITIVE_INFINITY)}`);
    };
    // The owner's words: one line of corrections.md, checked against main now so a refused one never holds a draft back.
    const words = (await deps.feedback(input.runId).catch(() => [] as string[])).map((text) => text.trim()).filter(Boolean);
    const correction = words.length ? words.join(" ") : undefined;
    const refusedCorrection = correction === undefined ? [] : await deps.correctionRefused({ runId: input.runId, agentId: input.agentId, round, text: correction, refuse }).catch((): Problem[] => [{ rule: "encoding", detail: "the owner's correction could not be checked" }]);
    const taken = correction !== undefined && !refusedCorrection.length ? correction : undefined;
    // The compile turn, when one is due, whatever the job left of the run's cap: the cap bounds the agent's work, not its
    // learning (a run that spent its whole cap, or whose spend under it is unknown, is asked it all the same). It is told
    // the correction this round takes (a grade's words, say), never one refused.
    const workflowOnly = input.outcome === "completed" && deps.nothingNew !== undefined && (await deps.nothingNew(input.runId).catch(() => false));
    // Facts that fail ask no turn, never silently: their error is the compile's. Facts that ask none say why (`skipped`).
    let compile: CompileAsk | undefined;
    if (deps.compileFacts) {
      const skip: { why?: CompileSkip } = {};
      try {
        compile = await deps.compileFacts({ runId: input.runId, agentId: input.agentId, outcome: input.outcome, refuse, round, ...(taken !== undefined ? { correction: taken } : {}), skipped: (why) => void (skip.why = why) });
        if (!compile && skip.why?.outcome === "errored") errored(skip.why.reason);
        else if (!compile) outcome = skip.why ?? { outcome: "not_due" };
      } catch (error) {
        errored(`its facts could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let draft: DraftCommit | undefined;
    let compiled: { record: CompiledRecord; draft_errors?: string[] } | undefined;
    // A draft the checks refused: their problems by rule (a draft never answered refused nothing).
    let draftProblems: Problem[] = [];
    if (compile) {
      // The job's cost unknown as the step began only because a request of the job is still out (a turn beside its last
      // one answered, its booking not written yet when its end was kept): waited for, bounded, before the compile turn's
      // first request, as `spent` waits for the turn's own, so the job's figure, and with it the compile's (the run's spend
      // less the job's), is known as the turn starts. Past the bound it is unknown here: `spent` reads it from the journal
      // once its request booked (facts' `apart`), else keeps it `job_pending` for the run's ledger to settle.
      if (!begun && job === null && (facts.open ?? 0) > 0) job = (await settledRead(facts)).costUsd;
      // A run's purge since this run's seed refuses its merge whole (below), so its compile turn would be paid for nothing:
      // the learning ends here as the merge would end it, no request asked. A round with its owner's correction goes on,
      // as the correction still merges when the turn keeps no draft; so does a turn an earlier claim began. There the
      // merge decides.
      if (!begun && correction === undefined && deps.purgedSinceRead && (await deps.purgedSinceRead({ runId: input.runId, agentId: input.agentId, round, ...(compile.mode === "revise" && compile.base ? { base: compile.base } : {}) }).catch(() => false))) {
        errored("its compile turn was not asked: another run's learning was purged after this run started");
        return close(dropped("purged_since_seed", said.purgedSinceSeed));
      }
      // A revision of main's text keeps the commit of main it was read at (`compile_base`) with each attempt: an attempt
      // an earlier claim asked answers with that claim's commit, never the one this claim read (main may have moved
      // since), and it is the revised workflow's conflict base in every check of the turn.
      let revised = compile.mode === "revise" && compile.base ? { workflow: compile.workflow, base: compile.base } : undefined;
      // The words of a request of the turn refused while the run learned: its learning's runaway bound reached (its cap
      // and learningOverCapOf past it), the run's model key full, or its free-request limit reached.
      let capped: string | undefined;
      // Why the newest ask ended with no answer (its failure's words, a timeout, or what it threw).
      let unanswered: string | undefined;
      await deps.compileStarts?.({ runId: input.runId, until: now() + (deps.compileDeadlineMs ?? COMPILE_TIMEOUT_MS) });
      const result = await compileTurn<DraftCommit>({
        ask: async (prompt, attempt, left) => {
          asked = true;
          const keep: Record<string, string | number | null> = { answered_at: answeredAt, job_cost_usd: job, ...(revised ? { compile_base: revised.base } : {}) };
          const answer = await input.ask(prompt, { origin: "reflect", ...(round > 1 ? { round } : {}), deadlineMs: left, step: `compile-${attempt}`, keep }).catch((error: unknown) => {
            unanswered = error instanceof Error ? error.message : String(error);
            throw error;
          });
          if ("failed" in answer) unanswered = answer.failed.message;
          else if ("timedOut" in answer) unanswered = "it timed out";
          if ("failed" in answer && CAP_REFUSAL.test(answer.failed.message)) capped = answer.failed.message.replace(CAP_REFUSAL, "");
          firstAsk(answer.kept);
          const base = answer.kept?.compile_base;
          if (revised && typeof base === "string") revised = { ...revised, base };
          return "ended" in answer ? { answer: answer.answer } : undefined;
        },
        compile,
        refuse,
        check: (one) => deps.checkDraft({ runId: input.runId, agentId: input.agentId, draft: one, refuse, ...(revised ? { revised } : {}) }),
        ...(deps.compileDeadlineMs !== undefined ? { deadlineMs: deps.compileDeadlineMs } : {}),
        now,
      });
      if (capped !== undefined && !result.kept) {
        // Refused at learning's runaway bound: a visible outcome, never a silent drop. Its record keeps every attempt, the
        // last one's error in the bound's words; with the owner's correction, that merges as ever and says it too. The
        // compile reads refused at the bound (learning.ts COMPILE_REFUSED), never errored.
        outcome = { outcome: "refused", reason: "learning_bound" };
        const bound = said.learningBound(capped);
        const record: CompiledRecord | undefined = result.record ? { ...result.record, attempts: [...result.record.attempts.slice(0, -1), { ok: false, errors: [bound] }], stopped: "learning_bound" } : undefined;
        if (!taken) return close(dropped("learning_bound", bound, record ? { compiled: record } : {}));
        if (record) compiled = { record };
      } else if (result.kept) {
        draft = result.kept;
        compiled = { record: result.record! };
        // Kept once it merges (below): the revision is its workflow at its digest.
        outcome = { outcome: "kept", workflow: result.kept.name, digest: result.record?.digest ?? null };
      } else if (!result.drafted || !result.record) errored(unanswered === undefined ? UNANSWERED : `${UNANSWERED}: ${unanswered}`);
      else {
        // Every draft failed its checks: how many answered, and the first one's first error.
        const drafts = result.record.attempts.filter((one) => !one.ok && !(one.errors.length === 1 && one.errors[0] === UNANSWERED));
        outcome = { outcome: "kept_nothing", drafts: drafts.length, first_error: drafts[0]?.errors[0] ?? null };
      }
      if (capped === undefined && !result.kept && result.record) {
        compiled = { record: result.record, draft_errors: result.draftErrors };
        // Each error names its file already (checkDraftOf); one with no rule behind it (an answer the compile could not
        // read) is the workflow's.
        if (result.drafted) draftProblems = result.draftProblems ?? result.draftErrors.map((detail) => ({ rule: "workflow" as const, detail }));
        // Compile once: its failed drafts are the compile's attempt, on record before the learning closes. The draft's
        // name and errors are the model's words: cut of `refuse` as the proposal row is (cutRow) before they are saved
        // on the promotion record or logged, whose reads cut only the server's secrets, never this run's.
        const cut = (text: string) => redactSecrets(text, refuse, Number.POSITIVE_INFINITY);
        if (result.drafted && deps.compileFailed) await deps.compileFailed({ runId: input.runId, agentId: input.agentId, compile, workflow: cut(result.record.workflow), errors: result.draftErrors.map(cut) }).catch((error: unknown) => deps.log?.(`learning: run ${input.runId}: its failed draft's promotion record was not written: ${cut(error instanceof Error ? error.message : String(error))}`));
      }
    }
    const compiledFields = compiled ? { compiled: compiled.record, ...(compiled.draft_errors?.length ? { draft_errors: compiled.draft_errors } : {}) } : {};
    if (draft || taken !== undefined) {
      const done = await deps.commit({ runId: input.runId, agentId: input.agentId, round, ...(draft ? { draft } : {}), ...(taken !== undefined ? { correction: taken } : {}), refuse }).catch((error): Committed => ({ ok: false, reason: "unavailable", problems: [{ rule: "encoding", detail: error instanceof Error ? error.message : String(error) }] }));
      if (done.ok) {
        const readme = draft?.files.find((file) => file.path.endsWith("/README.md"));
        const json = draft?.files.find((file) => file.path.endsWith("/workflow.json"));
        const workflows: LearnedFile[] = draft && json ? [{ file: json.path, name: draft.name, ...(readme && draft.held?.includes(readme.path) ? { pending: true as const } : {}) }] : [];
        // The draft and the correction are judged apart: one the merge left out (its line past the cap alone) is reported
        // as the check before the compile reports one.
        const left = done.refusedCorrection?.length ? done.refusedCorrection : undefined;
        const corrections = taken !== undefined && !left ? 1 : 0;
        // How many of corrections.md's oldest lines the kept correction pushed out to fit the cap.
        const dropped = corrections && done.droppedLines ? done.droppedLines : 0;
        const problems = [...refusedCorrection, ...(left ?? []), ...draftProblems];
        // What this round's compile turn did: kept a draft, or asked a revise and kept none (one learning's bound refused
        // keeps its record, every attempt, its last in the bound's words).
        const turned = draft ? "kept" as const : compile?.mode === "revise" && compiled ? "revise_unkept" as const : undefined;
        const applies = corrections && deps.correctionApplies ? await deps.correctionApplies({ runId: input.runId, agentId: input.agentId, refuse, ...(turned ? { compiled: turned } : {}) }).catch(() => undefined) : undefined;
        return close(keptRow({ state: "merged", reason: null, merged: done.commit, ...(workflows.length ? { workflows } : {}), ...(corrections ? { corrections, correction: taken } : {}), ...(dropped ? { dropped_lines: dropped } : {}), ...(applies ? { correction_applies: applies } : {}), ...(problems.length ? { problems } : {}), ...compiledFields, detail: said.merged(workflows, corrections, problems, dropped, applies) }));
      }
      // A draft that passed but did not merge kept nothing: its compile is no `kept`.
      if (draft) errored(`its draft passed its checks, but its merge was not written (${done.reason})`);
      if (done.reason === "unavailable") return close(dropped("reflect_failed", said.stopped(STOPPED.failed), compiledFields));
      // A run's purge came after this run's seed: nothing of its merge was written (learn/commit.ts `purged`).
      if (done.reason === "purged") return close(dropped("purged_since_seed", said.purgedSinceSeed, compiledFields));
      return close(dropped("checker", correctionWords(done.problems), { problems: [...done.problems], ...compiledFields }));
    }
    if (refusedCorrection.length) return close(dropped("checker", correctionWords(refusedCorrection), { problems: [...refusedCorrection, ...draftProblems], ...compiledFields }));
    if (draftProblems.length) return close(dropped("checker", said.checker(draftProblems), { problems: draftProblems, ...compiledFields }));
    // A compile turn that never answered refused nothing: it failed, its attempts kept.
    if (compiled && !draft && compiled.draft_errors?.length) return close(dropped("reflect_failed", said.stopped(STOPPED.unanswered), compiledFields));
    return close(dropped("empty", workflowOnly ? said.onlyWorkflow : said.empty, compiledFields));
  };
  return async (input) => roundOf(await hook(input), round);
}

/** Why a correction (or a merge) was refused, in a person's words: the cap's own sentence when the cap refused it, else
 *  the checks'. */
function correctionWords(problems: readonly Problem[]): string {
  const cap = correctionsCapOf(problems);
  return cap ? said.correctionsFull(cap.detail) : problems.length ? said.checker(problems) : said.stopped(STOPPED.notChecked);
}
