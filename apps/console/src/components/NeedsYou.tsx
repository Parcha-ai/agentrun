import { CircleAlert, CircleDollarSign, MessageCircleQuestion, Moon } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { agentHash } from "@/components/AgentPage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { ClientError } from "@/lib/client";
import { agentArchived, type RunView } from "@/lib/runState";
import { cn } from "@/lib/utils";
import type { BudgetPending, RaiseAnswer, Run, TimelineRow } from "@/lib/v2";

/** The server takes no message for an archived run until it is unarchived (409 not_continuable). */
export function archiveWords(run: Run, purpose: "write" | "answer") {
  if (!agentArchived(run)) return purpose === "answer" ? "It is archived. Unarchive it to answer." : "It is archived and takes no message.";
  return <>Its agent is archived. <a className="underline underline-offset-2" href={agentHash(run.agent_id)}>Unarchive the agent</a>{purpose === "answer" ? " to answer." : " to write to it."}</>;
}

/** A cap in dollars as the server words it: two decimals, or as many as it takes (up to eight) to show it whole. */
export function capWords(usd: number): string {
  if (Number.isInteger(usd)) return `$${usd}`;
  for (let digits = 2; digits < 8; digits++) if (Number(usd.toFixed(digits)) === Number(usd.toFixed(8))) return `$${usd.toFixed(digits)}`;
  return `$${usd.toFixed(8)}`;
}

/** A pause at what this turn may cost (the message's `max_turn_cost_usd`), not at the run's cap: its figures are the
 *  turn's, a message goes on from it, and a raise starts from the run's cap, never from these. */
export const atTurnFigure = (pending: Pick<BudgetPending, "limit"> | null | undefined): boolean => pending?.limit === "turn";

/** "Paused at its $X spend cap", or without the figure when the run's `pending` names none (a server that sends only its
 *  kind: the console reads what is there, never a field it lacks). */
export const pausedWords = (pending: BudgetPending): string => {
  const usd = typeof pending.cap_usd === "number" && Number.isFinite(pending.cap_usd) ? capWords(pending.cap_usd) : null;
  if (atTurnFigure(pending)) return `Paused at ${usd === null ? "what" : `the ${usd}`} this turn may cost`;
  return `Paused at its ${usd === null ? "" : `${usd} `}spend cap`;
};

/** A run paused at its spend cap: why, in the cap's own words. It takes no message (409 budget_reached) until its cap is
 *  raised, so it offers no answer. One paused at what its turn may cost goes on with its next message. */
export function BudgetPaused({ pending, unwritable }: { pending: BudgetPending; unwritable: boolean }) {
  const turn = atTurnFigure(pending);
  return (
    <section className="border border-warning/50 bg-warning/5 p-4" aria-label={turn ? "Paused at what this turn may cost" : "Paused at its spend cap"}>
      <p className="caps flex items-center gap-2 text-label text-warning-text"><CircleDollarSign className="size-3.5" aria-hidden /> {pausedWords(pending)}</p>
      {(!turn || !unwritable) && <>
        {typeof pending.said === "string" && <p className="mt-2 text-prose leading-relaxed">{pending.said}</p>}
        <p className="mt-1 text-body text-muted-foreground">{turn ? "It waits for your next message, which goes on." : "It waits for its cap to be raised; a message can't go on until then."}</p>
      </>}
    </section>
  );
}

/** The server's suggested new cap for a run paused at its cap (`pending.suggested_cap_usd`), shown as served: the
 *  console computes none, and with none served (a pause that names no `spent_usd` names no raise either) the raise
 *  starts empty. */
export const suggestedCap = (pending: Pick<BudgetPending, "suggested_cap_usd" | "limit"> | null | undefined): number | null =>
  !atTurnFigure(pending) && typeof pending?.suggested_cap_usd === "number" && Number.isFinite(pending.suggested_cap_usd) ? pending.suggested_cap_usd : null;
/** The least cap that sends the refused request (`pending.least_cap_usd`), as served; none for a pause that names no least. */
export const leastCap = (pending: Pick<BudgetPending, "least_cap_usd" | "limit"> | null | undefined): number | null =>
  !atTurnFigure(pending) && typeof pending?.least_cap_usd === "number" && Number.isFinite(pending.least_cap_usd) ? pending.least_cap_usd : null;

/** Why a raise was not taken, in words: the server's own for a 422 (what it wants of the cap), an ended run and a run
 *  it no longer has in the console's, anything else by its message. */
function raiseRefusal(e: unknown): string {
  if (e instanceof ClientError) {
    if (e.status === 422) return e.fields?.[0]?.message ?? e.message;
    if (e.status === 409) return "This run has ended, so its cap can't be raised.";
    if (e.status === 404) return "This run is no longer on the server.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/** A new spend cap for a run, and its raise: beside a budget pause's banner (BudgetPaused) and in the run header.
 *  `suggested`: the server's suggestion, prefilled and editable before it is sent; none, an empty input that says what
 *  the cap must be above. `paused`: a run paused at its cap, whose raise continues it ("Raise the cap and continue");
 *  else a working run's ("Raise the cap"). Sent once (PATCH /v2/runs/{id}; a click while it posts sends nothing more).
 *  A refusal is said under the input and the cap stays to change; a working run's `note` is said. `onRaise` reads the
 *  run again once raised, which ends a pause. */
export function RaiseCap({ cap, suggested, least = null, paused, onRaise }: { cap: number; suggested: number | null; least?: number | null; paused: boolean; onRaise: (usd: number) => Promise<RaiseAnswer> }) {
  const [value, setValue] = useState(suggested === null ? "" : String(suggested));
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Set before the state: two clicks in one tick see it, so a double click is one raise.
  const posting = useRef(false);
  const usd = Number(value);
  const named = value.trim() !== "" && Number.isFinite(usd) && usd > 0;
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!named || posting.current) return;
    posting.current = true;
    setBusy(true); setRefused(null); setNote(null);
    try {
      const answer = await onRaise(usd);
      if (answer.note) setNote(answer.note);
    } catch (err) {
      setRefused(raiseRefusal(err));
    } finally {
      posting.current = false;
      setBusy(false);
    }
  };
  return (
    <form className="border border-warning/50 p-4" aria-label="Raise the cap" onSubmit={(e) => void send(e)}>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 font-mono text-body">
          <span className="text-muted-foreground">$</span>
          <Input aria-label="New cap in dollars" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy}
            placeholder={`more than ${capWords(cap)}`} className="h-9 w-32" />
        </label>
        <Button type="submit" size="sm" variant="solid" disabled={busy || !named}>{busy ? "Raising" : paused ? "Raise the cap and continue" : "Raise the cap"}</Button>
      </div>
      {/* The least that sends the refused request and the raise offered, apart and labelled: side by side unnamed, the
          server's "at least $X" and a larger prefill read as a contradiction. */}
      {(least !== null || suggested !== null) && (
        <ul className="mt-2 space-y-0.5 font-mono text-small" aria-label="Cap figures">
          {least !== null && <li data-cap-figure="least">Least to continue: {capWords(least)}</li>}
          {suggested !== null && <li data-cap-figure="suggested">Suggested: {capWords(suggested)}</li>}
        </ul>
      )}
      {suggested !== null && <p className="mt-1 text-small text-muted-foreground">The suggestion is prefilled; change it before you raise, if you like.</p>}
      {refused && <p className="mt-2 text-body text-destructive-text" role="alert">{refused}</p>}
      {note && <p className="mt-2 text-body text-muted-foreground" role="status">{note}</p>}
    </form>
  );
}

/** What a run shows above the composer while no turn is under way: the agent's question, or why it needs somebody or
 *  rests (`why`: lib/runState stateWords). `unwritable`: the page offers no box to write to it in.
 *  `archived` keeps the question visible without highlighting it as actionable. */
export function NeedsYou({ waiting, state, why, unwritable = false, archived = false }: { archived?: boolean; waiting: Pick<TimelineRow, "text" | "summary"> | null; state: Pick<RunView, "label" | "tone" | "cause">; why: string | null; unwritable?: boolean }) {
  if (waiting) {
    const question = (waiting.text ?? waiting.summary ?? "").replace(/^Waiting for you:\s*/, "");
    return (
      <section className={cn("border p-4", !archived && "border-warning/50 bg-warning/5")} aria-label="The agent asks">
        <p className={cn("caps flex items-center gap-2 text-label", archived ? "text-muted-foreground" : "text-warning-text")}><MessageCircleQuestion className="size-3.5" aria-hidden /> Needs you</p>
        <p className="mt-2 whitespace-pre-line text-prose leading-relaxed">{question}</p>
      </section>
    );
  }
  const needs = state.label === "Needs you", red = state.tone === "error", Icon = needs ? CircleAlert : Moon;
  return (
    <section className={cn("border p-4", red ? "border-destructive/50" : needs ? "border-warning/50 bg-warning/5" : "border-border-strong/60")} aria-label={state.label}>
      <p className={cn("caps flex items-center gap-2 text-label", red ? "text-destructive-text" : needs ? "text-warning-text" : "text-muted-foreground")}><Icon className="size-3.5" aria-hidden /> {state.label}</p>
      <p className={cn("mt-2 break-words text-lead", !needs && "text-muted-foreground")}>{why ?? "It waits for you."}{state.cause === "broke_off" && !unwritable && <span className="text-muted-foreground"> Send a message to go on.</span>}</p>
    </section>
  );
}
