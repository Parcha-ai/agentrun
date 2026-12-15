/-!
# A recovery driver's effects

A workflow's call steps run in order over a journal (`packages/dsl/src/recovery/store.ts`,
`RecoveryJournal`). Each step's effect is admitted before it dispatches and completed with its
result after, each in one commit with the driver's state. A resumed driver answers a completed
effect from the journal and refuses one that was admitted and never completed. A crash loses only
what the process held: an admission not yet dispatched, an effect in flight. A call the host
declared a read changed nothing outside the run, so its admission may be taken back
(`RecoveryJournal.retract`) instead of left `unknown`, and the read runs again; a write never is.

`spec/receipts/Receipts.tla` states the same machine and TLC checks it at small bounds (a few steps,
a few crashes). The theorems here hold for every number of steps and every number of crashes, with a
commit failure or a crash between any two actions.

| Transition | What it is |
| --- | --- |
| `admit` | `RecoveryJournal.admit`: the effect is on the journal, `unknown`, before anything goes out |
| `dispatch` | the effect goes out; only the effect this process admitted, once (the interpreter runs no call retry under recovery) |
| `abandon` | a read this process admitted is cut or throws: its admission is taken back in one commit, and the run ends without it; whatever its adapter answers after is dropped (no step completes an effect that is not in flight) |
| `reclaim` | a resumed driver meets a read an earlier process admitted and never completed: its admission is taken back in one commit, and the read is admitted again |
| `settle` | `RecoveryJournal.complete`: the result and the driver's next state in one commit |
| `lost` | the effect's outcome is not known: the run is refused |
| `answer` | a resumed driver meets a completed effect: answered from its receipt, no dispatch |
| `refuse` | a resumed driver meets an `unknown` effect: refused, no dispatch (a read too, on a journal that cannot take an admission back) |
| `fail` | a commit fails (an admission's, a completion's, a retraction's): the run stops, and no later commit is made through that open |
| `cancel` | the host cancels: the driver applies the stop at once, and the run reports it; its commit follows |
| `commitStop` | the stop's commit lands: the journal holds the stop |
| `stopRefused` | the store refuses the stop's commit |
| `close` | the host lets go of the driver once the stop's commit landed or failed; close throws a refused one |
| `crash` | the worker dies and restarts under the same identity, from a checkpoint at or before the journal's position; a stop the journal does not hold dies with it, and the run resumes, as does a run that ended on a read it took back |

- `admit_before_dispatch`: an admission that went out is on the journal.
- `one_dispatch_per_admission`: no admission goes out twice, whatever crashed.
- `one_dispatch_per_write`: no write goes out twice, whatever crashed.
- `completed_dispatched_once`: a completed effect's admission went out exactly once, and a completed
  write went out exactly once.
- `completed_never_redispatched`: from a completed effect, no step sends it again or changes it: a
  resume answers it from its receipt.
- `admitted_elsewhere_never_resent`: a write on the journal that this process did not admit (a
  resumed driver's `unknown` write), or a completed effect, is never sent again, over any number of
  later steps, crashes and failures.
- `only_reads_taken_back`: only a read's admission is ever taken back.
- `read_resent_only_after_taken_back`: a read goes out at most once per admission: once more for each
  admission taken back.
- `never_past_uncompleted`: the driver never moves past an effect it did not complete.
- `resume_answers_completed`: a reachable state meets a completed effect on resume, so the theorems
  above cover the `answer` step.
- `stop_on_journal_or_heard`: a stop the host let go of is on the journal, or the host heard that it is
  not.
- `stop_admits_nothing`: a run with a stop applied, or whose journal holds its stop, admits and settles
  nothing.
- `cancelled_never_resumes`: once the journal holds the stop, no later step, crash or restart changes an
  effect on the journal.
- `stop_refused_heard`: a reachable state has the host told of a stop the journal does not hold and
  hearing it, so `stop_on_journal_or_heard` covers a refused stop commit.
- `abandoned_read_runs_again` and `resume_takes_back_read`: reachable states where a read cut in
  process, and a read a resume met mid-read, went out a second time, so the theorems above cover both
  ways back.
-/

namespace AgentRunRecovery
namespace Frozen

inductive Status where
  | none | unknown | completed
  deriving DecidableEq, Repr

inductive Run where
  | running | refused | faulted | done | stopped | abandoned
  deriving DecidableEq, Repr

/-- The stop this process applied: none, its commit not yet landed, landed, or refused by the store. -/
inductive Stop where
  | none | pending | landed | refused
  deriving DecidableEq, Repr

/-- The driver and the world it acts on. Steps are `0 .. n - 1`; `pos` is the step it is on; `reads i` is whether the host
    declared step `i`'s call a read. `sent i` counts the dispatches of step `i`'s effect the world saw, `cur i` those of
    its current admission, and `taken i` how many of its admissions were taken back. `memo` is the journal's effects. `stop` is the stop this process applied and
    `stopped` whether the journal holds it; `told` is whether the run reported a stop to the host, `closed` whether
    the host let go of the driver after it, and `heard` whether close threw its refused commit. -/
structure Driver where
  n : Nat
  reads : Nat → Bool
  memo : Nat → Status
  sent : Nat → Nat
  cur : Nat → Nat
  taken : Nat → Nat
  pos : Nat
  fresh : Option Nat
  flight : Option Nat
  run : Run
  stop : Stop
  stopped : Bool
  told : Bool
  closed : Bool
  heard : Bool

/-- `f` with `k` set to `v`. -/
def upd {α : Type} (f : Nat → α) (k : Nat) (v : α) : Nat → α := fun j => if j = k then v else f j

def init (n : Nat) (reads : Nat → Bool) : Driver :=
  { n, reads, memo := fun _ => .none, sent := fun _ => 0, cur := fun _ => 0, taken := fun _ => 0, pos := 0, fresh := none, flight := none, run := .running,
    stop := .none, stopped := false, told := false, closed := false, heard := false }

inductive Step : Driver → Driver → Prop where
  | admit (d : Driver) : d.run = .running → d.pos < d.n → d.flight = none → d.fresh = none → d.memo d.pos = .none →
      Step d { d with memo := upd d.memo d.pos .unknown, fresh := some d.pos }
  | dispatch (d : Driver) : d.run = .running → d.fresh = some d.pos → d.memo d.pos = .unknown →
      Step d { d with sent := upd d.sent d.pos (d.sent d.pos + 1), cur := upd d.cur d.pos (d.cur d.pos + 1),
                      flight := some d.pos, fresh := none }
  | settle (d : Driver) : d.run = .running → d.flight = some d.pos →
      Step d { d with memo := upd d.memo d.pos .completed, pos := d.pos + 1, flight := none }
  | lost (d : Driver) : d.run = .running → d.flight = some d.pos → Step d { d with run := .refused, flight := none }
  | answer (d : Driver) : d.run = .running → d.flight = none → d.fresh = none → d.pos < d.n → d.memo d.pos = .completed →
      Step d { d with pos := d.pos + 1 }
  | refuse (d : Driver) : d.run = .running → d.flight = none → d.fresh = none → d.memo d.pos = .unknown →
      Step d { d with run := .refused }
  | finish (d : Driver) : d.run = .running → d.pos = d.n → Step d { d with run := .done }
  | fail (d : Driver) : Step d { d with run := .faulted }
  | cancel (d : Driver) : d.run = .running → d.stop = .none →
      Step d { d with run := .stopped, stop := .pending, told := true, closed := false, heard := false }
  | commitStop (d : Driver) : d.stop = .pending → Step d { d with stop := .landed, stopped := true }
  | stopRefused (d : Driver) : d.stop = .pending → Step d { d with stop := .refused }
  | close (d : Driver) : (d.stop = .landed ∨ d.stop = .refused) → d.closed = false →
      Step d { d with closed := true, heard := decide (d.stop = .refused) }
  | crash (d : Driver) (p : Nat) : p ≤ d.pos →
      Step d { d with fresh := none, flight := none, pos := p, stop := .none,
                      run := if d.stopped = false ∧ (d.run = .stopped ∨ d.run = .abandoned) then .running else d.run }
  | abandon (d : Driver) : d.run = .running → d.reads d.pos = true → d.memo d.pos = .unknown →
      (d.fresh = some d.pos ∨ d.flight = some d.pos) →
      Step d { d with memo := upd d.memo d.pos .none, cur := upd d.cur d.pos 0, taken := upd d.taken d.pos (d.taken d.pos + 1),
                      fresh := none, flight := none, run := .abandoned }
  | reclaim (d : Driver) : d.run = .running → d.flight = none → d.fresh = none → d.reads d.pos = true →
      d.memo d.pos = .unknown →
      Step d { d with memo := upd d.memo d.pos .none, cur := upd d.cur d.pos 0, taken := upd d.taken d.pos (d.taken d.pos + 1) }

/-- The states a run reaches from its start, whatever the interleaving of steps, crashes and failures. -/
inductive Reach : Driver → Prop where
  | init (n : Nat) (reads : Nat → Bool) : Reach (init n reads)
  | step {d d' : Driver} : Reach d → Step d d' → Reach d'

/-- What every reachable state holds. -/
structure Inv (d : Driver) : Prop where
  none_unsent : ∀ i, d.memo i = .none → d.cur i = 0
  fresh_unsent : ∀ i, d.fresh = some i → d.memo i = .unknown ∧ d.cur i = 0
  flight_sent : ∀ i, d.flight = some i → d.memo i = .unknown ∧ d.cur i = 1
  at_most_once : ∀ i, d.cur i ≤ 1
  completed_once : ∀ i, d.memo i = .completed → d.cur i = 1
  behind_completed : ∀ i, i < d.pos → d.memo i = .completed
  cur_sent : ∀ i, d.cur i ≤ d.sent i
  sent_taken : ∀ i, d.sent i ≤ d.cur i + d.taken i
  writes_kept : ∀ i, d.reads i = false → d.taken i = 0

theorem inv_init (n : Nat) (reads : Nat → Bool) : Inv (init n reads) where
  none_unsent := by intro i _; rfl
  fresh_unsent := by intro i h; simp [init] at h
  flight_sent := by intro i h; simp [init] at h
  at_most_once := by intro i; simp [init]
  completed_once := by intro i h; simp [init] at h
  behind_completed := by intro i h; simp [init] at h
  cur_sent := by intro i; simp [init]
  sent_taken := by intro i; simp [init]
  writes_kept := by intro i _; rfl

/-- A step that takes back step `d.pos`'s admission (`abandon`, `reclaim`) keeps the invariant's journal fields. -/
theorem inv_take_back {d : Driver} (h : Inv d) (hrd : d.reads d.pos = true) (i : Nat) :
    (upd d.memo d.pos .none i = .none → upd d.cur d.pos 0 i = 0) ∧
    upd d.cur d.pos 0 i ≤ 1 ∧
    (upd d.memo d.pos .none i = .completed → upd d.cur d.pos 0 i = 1) ∧
    upd d.cur d.pos 0 i ≤ d.sent i ∧
    d.sent i ≤ upd d.cur d.pos 0 i + upd d.taken d.pos (d.taken d.pos + 1) i ∧
    (d.reads i = false → upd d.taken d.pos (d.taken d.pos + 1) i = 0) := by
  by_cases e : i = d.pos
  · subst e
    have := h.sent_taken d.pos
    have := h.at_most_once d.pos
    refine ⟨by simp [upd], by simp [upd], by simp [upd], by simp [upd], by simp [upd]; omega, ?_⟩
    intro hw; rw [hrd] at hw; cases hw
  · simp only [upd, e, if_false]
    exact ⟨h.none_unsent i, h.at_most_once i, h.completed_once i, h.cur_sent i, h.sent_taken i, h.writes_kept i⟩

theorem inv_step {d d' : Driver} (h : Inv d) (s : Step d d') : Inv d' := by
  cases s with
  | admit hr hn hfl hfr hm =>
    constructor
    · intro i hi
      by_cases e : i = d.pos
      · subst e; simp [upd] at hi
      · simp [upd, e] at hi; exact h.none_unsent i hi
    · intro i hi
      simp at hi; subst hi
      exact ⟨by simp [upd], h.none_unsent _ hm⟩
    · intro i hi; simp [hfl] at hi
    · exact h.at_most_once
    · intro i hi
      by_cases e : i = d.pos
      · subst e; simp [upd] at hi
      · simp [upd, e] at hi; exact h.completed_once i hi
    · intro i hi
      have hi : i < d.pos := hi
      have := h.behind_completed i hi
      have e : i ≠ d.pos := by omega
      simp [upd, e, this]
    · exact h.cur_sent
    · exact h.sent_taken
    · exact h.writes_kept
  | dispatch hr hfr hm =>
    have z := (h.fresh_unsent _ hfr).2
    constructor
    · intro i hi
      by_cases e : i = d.pos
      · subst e; simp [hm] at hi
      · simp [upd, e]; exact h.none_unsent i hi
    · intro i hi; simp at hi
    · intro i hi
      simp at hi; subst hi
      exact ⟨hm, by simp [upd, z]⟩
    · intro i
      by_cases e : i = d.pos
      · subst e; simp [upd, z]
      · simp [upd, e]; exact h.at_most_once i
    · intro i hi
      by_cases e : i = d.pos
      · subst e; simp [hm] at hi
      · simp [upd, e]; exact h.completed_once i hi
    · exact h.behind_completed
    · intro i
      by_cases e : i = d.pos
      · subst e; have := h.cur_sent d.pos; simp [upd]; omega
      · simp [upd, e]; exact h.cur_sent i
    · intro i
      by_cases e : i = d.pos
      · subst e; have := h.sent_taken d.pos; simp [upd]; omega
      · simp [upd, e]; exact h.sent_taken i
    · exact h.writes_kept
  | settle hr hfl =>
    have f := h.flight_sent _ hfl
    constructor
    · intro i hi
      by_cases e : i = d.pos
      · subst e; simp [upd] at hi
      · simp [upd, e] at hi; exact h.none_unsent i hi
    · intro i hi
      have hf := h.fresh_unsent i hi
      by_cases e : i = d.pos
      · subst e; exact absurd hf.2 (by omega)
      · simp [upd, e]; exact hf
    · intro i hi; simp at hi
    · exact h.at_most_once
    · intro i hi
      by_cases e : i = d.pos
      · subst e; exact f.2
      · simp [upd, e] at hi; exact h.completed_once i hi
    · intro i hi
      have hi : i < d.pos + 1 := hi
      by_cases e : i = d.pos
      · subst e; simp [upd]
      · have : i < d.pos := by omega
        simp [upd, e, h.behind_completed i this]
    · exact h.cur_sent
    · exact h.sent_taken
    · exact h.writes_kept
  | lost hr hfl =>
    exact ⟨h.none_unsent, h.fresh_unsent, by intro i hi; simp at hi, h.at_most_once, h.completed_once, h.behind_completed,
      h.cur_sent, h.sent_taken, h.writes_kept⟩
  | answer hr hfl hfr hn hm =>
    refine ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, ?_, h.cur_sent, h.sent_taken,
      h.writes_kept⟩
    intro i hi
    have hi : i < d.pos + 1 := hi
    by_cases e : i = d.pos
    · subst e; exact hm
    · exact h.behind_completed i (by omega)
  | refuse _ _ _ _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | finish _ _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | fail => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | cancel _ _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | commitStop _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | stopRefused _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | close _ _ => exact ⟨h.none_unsent, h.fresh_unsent, h.flight_sent, h.at_most_once, h.completed_once, h.behind_completed, h.cur_sent, h.sent_taken, h.writes_kept⟩
  | crash p hp =>
    exact ⟨h.none_unsent, by intro i hi; simp at hi, by intro i hi; simp at hi, h.at_most_once, h.completed_once,
      fun i hi => h.behind_completed i (Nat.lt_of_lt_of_le hi hp), h.cur_sent, h.sent_taken, h.writes_kept⟩
  | abandon hr hrd hm _ =>
    have t := inv_take_back h hrd
    refine ⟨fun i => (t i).1, by intro i hi; simp at hi, by intro i hi; simp at hi, fun i => (t i).2.1, fun i => (t i).2.2.1,
      ?_, fun i => (t i).2.2.2.1, fun i => (t i).2.2.2.2.1, fun i => (t i).2.2.2.2.2⟩
    intro i hi
    have hi : i < d.pos := hi
    have e : i ≠ d.pos := by omega
    simp [upd, e, h.behind_completed i hi]
  | reclaim hr hfl hfr hrd hm =>
    have t := inv_take_back h hrd
    refine ⟨fun i => (t i).1, ?_, ?_, fun i => (t i).2.1, fun i => (t i).2.2.1,
      ?_, fun i => (t i).2.2.2.1, fun i => (t i).2.2.2.2.1, fun i => (t i).2.2.2.2.2⟩
    · intro i hi; simp [hfr] at hi
    · intro i hi; simp [hfl] at hi
    · intro i hi
      have hi : i < d.pos := hi
      have e : i ≠ d.pos := by omega
      simp [upd, e, h.behind_completed i hi]

theorem inv_reach {d : Driver} (r : Reach d) : Inv d := by
  induction r with
  | init n reads => exact inv_init n reads
  | step _ s ih => exact inv_step ih s

/-- **F1.** An admission that went out is on the journal: it was admitted before it dispatched, and stays there until it
    is taken back. -/
theorem admit_before_dispatch {d : Driver} (r : Reach d) (i : Nat) (h : d.cur i > 0) : d.memo i ≠ .none := by
  intro hn
  have := (inv_reach r).none_unsent i hn
  omega

/-- **F2.** No admission goes out twice, for any number of steps and any number of crashes. -/
theorem one_dispatch_per_admission {d : Driver} (r : Reach d) (i : Nat) : d.cur i ≤ 1 :=
  (inv_reach r).at_most_once i

/-- **F2b.** No write goes out twice, for any number of steps and any number of crashes: a write's admission is never taken
    back, so it has one. -/
theorem one_dispatch_per_write {d : Driver} (r : Reach d) (i : Nat) (hw : d.reads i = false) : d.sent i ≤ 1 := by
  have inv := inv_reach r
  have := inv.sent_taken i
  have := inv.at_most_once i
  have := inv.writes_kept i hw
  omega

/-- **F3.** A completed effect's admission went out exactly once, and a completed write went out exactly once. -/
theorem completed_dispatched_once {d : Driver} (r : Reach d) (i : Nat) (h : d.memo i = .completed) :
    d.cur i = 1 ∧ (d.reads i = false → d.sent i = 1) := by
  have inv := inv_reach r
  have c := inv.completed_once i h
  refine ⟨c, fun hw => ?_⟩
  have := inv.sent_taken i
  have := inv.cur_sent i
  have := inv.writes_kept i hw
  omega

/-- **F4.** From a completed effect, no step sends it again or changes its receipt: a resume answers it
    from the journal. -/
theorem completed_never_redispatched {d d' : Driver} (r : Reach d) (s : Step d d') (i : Nat)
    (h : d.memo i = .completed) : d'.sent i = d.sent i ∧ d'.memo i = .completed := by
  have inv := inv_reach r
  cases s with
  | admit _ _ _ _ hm =>
    refine ⟨rfl, ?_⟩
    by_cases e : i = d.pos
    · subst e; rw [h] at hm; cases hm
    · simp [upd, e, h]
  | dispatch _ hfr hm =>
    by_cases e : i = d.pos
    · subst e; rw [h] at hm; cases hm
    · exact ⟨by simp [upd, e], h⟩
  | settle _ _ =>
    refine ⟨rfl, ?_⟩
    by_cases e : i = d.pos
    · subst e; simp [upd]
    · simp [upd, e, h]
  | lost _ _ => exact ⟨rfl, h⟩
  | answer _ _ _ _ _ => exact ⟨rfl, h⟩
  | refuse _ _ _ _ => exact ⟨rfl, h⟩
  | finish _ _ => exact ⟨rfl, h⟩
  | fail => exact ⟨rfl, h⟩
  | cancel _ _ => exact ⟨rfl, h⟩
  | commitStop _ => exact ⟨rfl, h⟩
  | stopRefused _ => exact ⟨rfl, h⟩
  | close _ _ => exact ⟨rfl, h⟩
  | crash _ _ => exact ⟨rfl, h⟩
  | abandon _ _ hm _ =>
    have e : i ≠ d.pos := by intro e; subst e; rw [h] at hm; cases hm
    exact ⟨rfl, by simp [upd, e, h]⟩
  | reclaim _ _ _ _ hm =>
    have e : i ≠ d.pos := by intro e; subst e; rw [h] at hm; cases hm
    exact ⟨rfl, by simp [upd, e, h]⟩

/-- Any number of steps, crashes and failures. -/
inductive Steps : Driver → Driver → Prop where
  | refl (d : Driver) : Steps d d
  | tail {d d' d'' : Driver} : Steps d d' → Step d' d'' → Steps d d''

/-- What carries a write admitted outside this process, or a completed effect, along every later step: it is not this
    process's admission, it stays on the journal, and it is a write or stays completed. -/
theorem held_step {d d' : Driver} (p : Nat) (s : Step d d') (hfr : d.fresh ≠ some p) (hm : d.memo p ≠ .none)
    (hk : d.reads p = false ∨ d.memo p = .completed) :
    d'.fresh ≠ some p ∧ d'.memo p ≠ .none ∧ (d'.reads p = false ∨ d'.memo p = .completed) ∧ d'.sent p = d.sent p := by
  cases s with
  | admit _ _ _ _ hnone =>
    have e : p ≠ d.pos := by intro e; subst e; exact hm hnone
    refine ⟨by simp; exact fun h => e h.symm, by simp [upd, e]; exact hm, by simp [upd, e]; exact hk, rfl⟩
  | dispatch _ hf _ =>
    have e : p ≠ d.pos := by intro e; subst e; exact hfr hf
    exact ⟨by simp, hm, hk, by simp [upd, e]⟩
  | settle _ _ =>
    by_cases e : p = d.pos
    · subst e; exact ⟨hfr, by simp [upd], Or.inr (by simp [upd]), rfl⟩
    · exact ⟨hfr, by simp [upd, e]; exact hm, by simp [upd, e]; exact hk, rfl⟩
  | lost _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | answer _ _ _ _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | refuse _ _ _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | finish _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | fail => exact ⟨hfr, hm, hk, rfl⟩
  | cancel _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | commitStop _ => exact ⟨hfr, hm, hk, rfl⟩
  | stopRefused _ => exact ⟨hfr, hm, hk, rfl⟩
  | close _ _ => exact ⟨hfr, hm, hk, rfl⟩
  | crash _ _ => exact ⟨by simp, hm, hk, rfl⟩
  | abandon _ hrd hu _ =>
    have e : p ≠ d.pos := by
      intro e; subst e
      rcases hk with hk | hk
      · rw [hk] at hrd; cases hrd
      · rw [hk] at hu; cases hu
    exact ⟨by simp, by simp [upd, e]; exact hm, by simp [upd, e]; exact hk, rfl⟩
  | reclaim _ _ _ hrd hu =>
    have e : p ≠ d.pos := by
      intro e; subst e
      rcases hk with hk | hk
      · rw [hk] at hrd; cases hrd
      · rw [hk] at hu; cases hu
    exact ⟨hfr, by simp [upd, e]; exact hm, by simp [upd, e]; exact hk, rfl⟩

/-- **F5.** A write on the journal that this process did not admit (a resumed driver's `unknown` write), or a completed
    effect, is never sent again, however many steps, crashes and failures follow. A resumed driver refuses the `unknown`
    write and answers the completed effect from its receipt. A read a resume meets `unknown` is not covered: its
    admission is taken back and it runs again (`read_resent_only_after_taken_back`). -/
theorem admitted_elsewhere_never_resent {d d' : Driver} (path : Steps d d') (p : Nat)
    (hfr : d.fresh ≠ some p) (hm : d.memo p ≠ .none) (hk : d.reads p = false ∨ d.memo p = .completed) :
    d'.sent p = d.sent p := by
  have key : d'.fresh ≠ some p ∧ d'.memo p ≠ .none ∧ (d'.reads p = false ∨ d'.memo p = .completed) ∧
      d'.sent p = d.sent p := by
    induction path with
    | refl => exact ⟨hfr, hm, hk, rfl⟩
    | tail _ s ih =>
      have ⟨f, m, k, e⟩ := ih
      have ⟨f', m', k', e'⟩ := held_step p s f m k
      exact ⟨f', m', k', e'.trans e⟩
  exact key.2.2.2

/-- **F6.** The driver never moves past an effect it did not complete. -/
theorem never_past_uncompleted {d : Driver} (r : Reach d) (i : Nat) (h : i < d.pos) : d.memo i = .completed :=
  (inv_reach r).behind_completed i h

/-- **F12.** Only a read's admission is ever taken back. -/
theorem only_reads_taken_back {d : Driver} (r : Reach d) (i : Nat) (h : d.taken i > 0) : d.reads i = true := by
  cases hw : d.reads i
  · have := (inv_reach r).writes_kept i hw; omega
  · rfl

/-- **F13.** A read goes out at most once per admission: once more for each admission taken back, never otherwise. -/
theorem read_resent_only_after_taken_back {d : Driver} (r : Reach d) (i : Nat) : d.sent i ≤ 1 + d.taken i := by
  have inv := inv_reach r
  have := inv.sent_taken i
  have := inv.at_most_once i
  omega

/-- **F7.** A resume meets a completed effect: one step admitted, sent and completed, then a crash back to
    the first step, reaches a state where `answer` is the next step. The theorems above cover that step,
    not only states where it cannot occur. -/
theorem resume_answers_completed : ∃ d d', Reach d ∧ d.memo d.pos = .completed ∧ Step d d' ∧ d'.sent = d.sent := by
  let d0 := init 1 (fun _ => false)
  have r1 := Reach.step (Reach.init 1 _) (Step.admit d0 rfl (by decide) rfl rfl rfl)
  have r2 := Reach.step r1 (Step.dispatch _ rfl rfl (by simp [upd, d0, init]))
  have r3 := Reach.step r2 (Step.settle _ rfl rfl)
  have r4 := Reach.step r3 (Step.crash _ 0 (by simp))
  exact ⟨_, _, r4, by simp [upd, d0, init], Step.answer _ (by simp [d0, init]) rfl rfl (by simp [d0, init]) (by simp [upd, d0, init]), rfl⟩

/-- **F14.** A read cut in process runs again: admitted, sent, cut and taken back, the process ends, and the resumed run
    admits, sends and completes it. Its second dispatch is reached, so F13 covers it. -/
theorem abandoned_read_runs_again : ∃ d, Reach d ∧ d.memo 0 = .completed ∧ d.sent 0 = 2 ∧ d.taken 0 = 1 := by
  let d0 := init 1 (fun _ => true)
  have r1 := Reach.step (Reach.init 1 _) (Step.admit d0 rfl (by decide) rfl rfl rfl)
  have r2 := Reach.step r1 (Step.dispatch _ rfl rfl rfl)
  have r3 := Reach.step r2 (Step.abandon _ rfl rfl rfl (Or.inr rfl))
  have r4 := Reach.step r3 (Step.crash _ 0 (Nat.zero_le _))
  have r5 := Reach.step r4 (Step.admit _ rfl (by decide) rfl rfl rfl)
  have r6 := Reach.step r5 (Step.dispatch _ rfl rfl rfl)
  have r7 := Reach.step r6 (Step.settle _ rfl rfl)
  exact ⟨_, r7, rfl, rfl, rfl⟩

/-- **F15.** A resume takes back a read an earlier process left mid-read and sends it again: admitted and sent, the process
    crashes, and the resumed driver takes the admission back, admits it and sends it. -/
theorem resume_takes_back_read : ∃ d, Reach d ∧ d.sent 0 = 2 ∧ d.taken 0 = 1 := by
  let d0 := init 1 (fun _ => true)
  have r1 := Reach.step (Reach.init 1 _) (Step.admit d0 rfl (by decide) rfl rfl rfl)
  have r2 := Reach.step r1 (Step.dispatch _ rfl rfl rfl)
  have r3 := Reach.step r2 (Step.crash _ 0 (Nat.zero_le _))
  have r4 := Reach.step r3 (Step.reclaim _ rfl rfl rfl rfl rfl)
  have r5 := Reach.step r4 (Step.admit _ rfl (by decide) rfl rfl rfl)
  have r6 := Reach.step r5 (Step.dispatch _ rfl rfl rfl)
  exact ⟨_, r6, rfl, rfl⟩

/-- What every reachable state holds of a stop. -/
structure StopInv (d : Driver) : Prop where
  landed_on_journal : d.stop = .landed → d.stopped = true
  closed_known : d.closed = true → d.stopped = true ∨ d.heard = true
  applied_not_running : d.stop ≠ .none → d.run ≠ .running
  journal_not_running : d.stopped = true → d.run ≠ .running

theorem stop_inv_init (n : Nat) (reads : Nat → Bool) : StopInv (init n reads) where
  landed_on_journal := by intro h; simp [init] at h
  closed_known := by intro h; simp [init] at h
  applied_not_running := by intro h; simp [init] at h
  journal_not_running := by intro h; simp [init] at h

theorem stop_inv_step {d d' : Driver} (h : StopInv d) (s : Step d d') : StopInv d' := by
  cases s with
  | admit _ _ _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, h.applied_not_running, h.journal_not_running⟩
  | dispatch _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, h.applied_not_running, h.journal_not_running⟩
  | settle _ _ => exact ⟨h.landed_on_journal, h.closed_known, h.applied_not_running, h.journal_not_running⟩
  | lost _ _ => exact ⟨h.landed_on_journal, h.closed_known, by intro _; simp, by intro _; simp⟩
  | answer _ _ _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, h.applied_not_running, h.journal_not_running⟩
  | refuse _ _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, by intro _; simp, by intro _; simp⟩
  | finish _ _ => exact ⟨h.landed_on_journal, h.closed_known, by intro _; simp, by intro _; simp⟩
  | fail => exact ⟨h.landed_on_journal, h.closed_known, by intro _; simp, by intro _; simp⟩
  | cancel _ _ => exact ⟨by intro e; simp at e, by intro e; simp at e, by intro _; simp, by intro _; simp⟩
  | commitStop hp =>
    have hr : d.run ≠ .running := h.applied_not_running (by rw [hp]; simp)
    exact ⟨fun _ => rfl, fun _ => Or.inl rfl, fun _ => hr, fun _ => hr⟩
  | stopRefused hp =>
    have hr : d.run ≠ .running := h.applied_not_running (by rw [hp]; simp)
    exact ⟨by intro e; simp at e, h.closed_known, fun _ => hr, h.journal_not_running⟩
  | close hl _ =>
    refine ⟨h.landed_on_journal, ?_, h.applied_not_running, h.journal_not_running⟩
    intro _
    rcases hl with hl | hl
    · exact Or.inl (h.landed_on_journal hl)
    · exact Or.inr (by simp [hl])
  | crash _ _ =>
    refine ⟨by intro e; simp at e, h.closed_known, by intro e; simp at e, ?_⟩
    intro hj
    have hj : d.stopped = true := hj
    have hr := h.journal_not_running hj
    simp [hj, hr]
  | abandon _ _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, by intro _; simp, by intro _; simp⟩
  | reclaim _ _ _ _ _ => exact ⟨h.landed_on_journal, h.closed_known, h.applied_not_running, h.journal_not_running⟩

theorem stop_inv_reach {d : Driver} (r : Reach d) : StopInv d := by
  induction r with
  | init n reads => exact stop_inv_init n reads
  | step _ s ih => exact stop_inv_step ih s

/-- **F8.** A stop the host let go of is on the journal, or the host heard that it is not: close waits for the stop's
    commit and throws it when the store refused it. -/
theorem stop_on_journal_or_heard {d : Driver} (r : Reach d) (h : d.told = true ∧ d.closed = true) :
    d.stopped = true ∨ d.heard = true :=
  (stop_inv_reach r).closed_known h.2

/-- **F9.** A run with a stop applied, or whose journal holds its stop, admits, settles and takes back nothing: every step
    that changes an effect on the journal needs a running run. -/
theorem stop_admits_nothing {d d' : Driver} (r : Reach d) (h : d.stop ≠ .none ∨ d.stopped = true) (s : Step d d') :
    d'.memo = d.memo := by
  have inv := stop_inv_reach r
  have hr : d.run ≠ .running := by
    rcases h with h | h
    · exact inv.applied_not_running h
    · exact inv.journal_not_running h
  cases s with
  | admit hrun _ _ _ _ => exact absurd hrun hr
  | dispatch _ _ _ => rfl
  | settle hrun _ => exact absurd hrun hr
  | lost _ _ => rfl
  | answer _ _ _ _ _ => rfl
  | refuse _ _ _ _ => rfl
  | finish _ _ => rfl
  | fail => rfl
  | cancel _ _ => rfl
  | commitStop _ => rfl
  | stopRefused _ => rfl
  | close _ _ => rfl
  | crash _ _ => rfl
  | abandon hrun _ _ _ => exact absurd hrun hr
  | reclaim hrun _ _ _ _ => exact absurd hrun hr

/-- **F9b.** A run with a stop applied, or whose journal holds its stop, dispatches nothing: an admitted effect does not
    go out after a stop. The driver's guard throws the stop before a dispatch, not only before an admission. -/
theorem stop_dispatches_nothing {d d' : Driver} (r : Reach d) (h : d.stop ≠ .none ∨ d.stopped = true) (s : Step d d') :
    d'.sent = d.sent := by
  have inv := stop_inv_reach r
  have hr : d.run ≠ .running := by
    rcases h with h | h
    · exact inv.applied_not_running h
    · exact inv.journal_not_running h
  cases s with
  | admit hrun _ _ _ _ => exact absurd hrun hr
  | dispatch hrun _ _ => exact absurd hrun hr
  | settle hrun _ => exact absurd hrun hr
  | lost _ _ => rfl
  | answer _ _ _ _ _ => rfl
  | refuse _ _ _ _ => rfl
  | finish _ _ => rfl
  | fail => rfl
  | cancel _ _ => rfl
  | commitStop _ => rfl
  | stopRefused _ => rfl
  | close _ _ => rfl
  | crash _ _ => rfl
  | abandon _ _ _ _ => rfl
  | reclaim _ _ _ _ _ => rfl

/-- A stop the journal holds stays held, whatever step follows. -/
theorem stopped_step {d d' : Driver} (s : Step d d') (h : d.stopped = true) : d'.stopped = true := by
  cases s <;> first | exact h | rfl

/-- A state some steps reach from a reachable one is reachable. -/
theorem reach_steps {d d' : Driver} (r : Reach d) (p : Steps d d') : Reach d' := by
  induction p with
  | refl => exact r
  | tail _ s ih => exact Reach.step ih s

/-- **F10.** A cancelled run never resumes: once the journal holds the stop, no later step, crash or restart changes an
    effect on the journal. -/
theorem cancelled_never_resumes {d d' : Driver} (r : Reach d) (h : d.stopped = true) (p : Steps d d') :
    d'.memo = d.memo := by
  have key : d'.memo = d.memo ∧ d'.stopped = true := by
    induction p with
    | refl => exact ⟨rfl, h⟩
    | tail p1 s ih => exact ⟨(stop_admits_nothing (reach_steps r p1) (Or.inr ih.2) s).trans ih.1, stopped_step s ih.2⟩
  exact key.1

/-- **F11.** A refused stop commit is reached and heard: the host is told of a stop, the store refuses its commit, and
    close throws it. `stop_on_journal_or_heard` covers that state, not only states where the stop landed. -/
theorem stop_refused_heard : ∃ d, Reach d ∧ d.told = true ∧ d.closed = true ∧ d.stopped = false ∧ d.heard = true := by
  let d0 := init 1 (fun _ => false)
  have r1 := Reach.step (Reach.init 1 _) (Step.cancel d0 rfl rfl)
  have r2 := Reach.step r1 (Step.stopRefused _ rfl)
  have r3 := Reach.step r2 (Step.close _ (Or.inr rfl) rfl)
  exact ⟨_, r3, rfl, rfl, rfl, by simp⟩

end Frozen
end AgentRunRecovery
