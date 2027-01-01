import { useRef, useState } from "react";
import { ApprovalCard } from "@/components/ApprovalCard";
import { ComputerAskCard } from "@/components/ComputerAskCard";
import { leastCap, pausedWords, RaiseCap, suggestedCap, atTurnFigure } from "@/components/NeedsYou";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { approvalRefusal } from "@/lib/approval";
import { type Client, ClientError } from "@/lib/client";
import { askOf } from "@/lib/computerAsk";
import { keeper, sendOnce } from "@/lib/idempotency";
import { choicesOf } from "@/lib/needs";
import { stateWords } from "@/lib/runState";
import type { Run } from "@/lib/v2";

/** A question longer than this shows its start, and the rest on asking. */
const LONG = 280;

/** What a run of a team waits on a person for, answered where it stands: its question, the call it wants allowed, or its
 *  spend cap. Each answer goes the way the run's own page sends it, and names what it answers: a question by when it was
 *  asked, an approval by its id, so an answer never lands on another one. `onAnswered`: the team is read again, after a
 *  refused one too. `mayAnswer`: the server takes answers here; an archived run takes none.
 *  `answerNotice` explains how to answer the lead's archived question when a worker is open. */
export function NeedsAnswer({ v2, run, name, mayAnswer, onAnswered, answerNotice }: { answerNotice?: React.ReactNode; v2: Client; run: Run; name: string; mayAnswer: boolean; onAnswered: () => void }) {
  // A refused answer stays said when the run asks its next question meanwhile, and the form it was typed in is gone.
  const [refused, setRefused] = useState<string | null>(null);
  const pending = run.pending;
  const page = <a href={`#/runs/${encodeURIComponent(run.run_id)}`} className="underline underline-offset-2">Open the run</a>;
  const ask = askOf(run);
  const answer = async (text: string, askedAt: string, keys: ReturnType<typeof keeper>) => {
    setRefused(null);
    try {
      await sendOnce(keys, run.run_id, text, (id, content, key) => v2.sendMessage(id, content, key, askedAt));
      return true;
    } catch (e) {
      setRefused(e instanceof ClientError && e.status === 412 ? "Not sent: it no longer waits on that question." : `Not sent: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally { onAnswered(); }
  };
  return (
    <div className="min-w-0 space-y-3">
      {pending?.kind === "question" ? <>
          <Question key={pending.asked_at} pending={pending} name={name} onAnswer={mayAnswer && !run.archived_at ? answer : undefined} />
          {answerNotice && <p className="text-small text-muted-foreground">{answerNotice}</p>}
        </>
        : pending?.kind === "approval" ? (
          <div className="bg-background text-foreground"><ApprovalCard key={pending.id} compact pending={pending} onAnswer={async (decision, note, confirmed) => {
            try { await v2.answerApproval(run.run_id, pending.id, decision, note, confirmed); return null; } catch (e) { return approvalRefusal(e); } finally { onAnswered(); }
          }} /></div>
        ) : pending?.kind === "budget" ? <>
          <p className="text-lead font-semibold">{pausedWords(pending)}</p>
          {atTurnFigure(pending) ? <p className="text-body">It waits for your next message. {page}</p>
            : typeof pending.cap_usd === "number" ? <div className="bg-background text-foreground"><RaiseCap key={pending.at} cap={pending.cap_usd} suggested={suggestedCap(pending)} least={leastCap(pending)} paused
            onRaise={async (usd) => { const said = await v2.raiseCap(run.run_id, usd, run.after_message_id); onAnswered(); return said; }} /></div> : <p className="text-body">{page}</p>}
        </> : ask ? <div className="bg-background text-foreground"><ComputerAskCard compact ask={ask} open={page} /></div>
        : <p className="break-words text-lead">{run.review?.reason ?? stateWords(run) ?? "It waits for you."} {page}</p>}
      {refused && <p className="bg-background p-2 text-small text-destructive-text" role="alert">{refused}</p>}
    </div>
  );
}

type Asked = Extract<NonNullable<Run["pending"]>, { kind: "question" }>;

function Question({ pending, name, onAnswer }: { pending: Asked; name: string; onAnswer?: (text: string, askedAt: string, keys: ReturnType<typeof keeper>) => Promise<boolean> }) {
  const [whole, setWhole] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const keys = useRef(keeper()).current;
  const one = pending.questions?.length === 1 ? pending.questions[0]! : undefined;
  // The answers the agent offered are sent by a press. Those read out of its sentence only fill the box.
  const offered = one && !one.multiSelect ? one.options?.map((o) => o.label) ?? [] : [];
  const read = offered.length || pending.questions ? [] : choicesOf(pending.question);
  const said = one?.question ?? pending.question;
  const long = said.length > LONG;
  const send = async (answer: string) => {
    if (!answer.trim() || busy || !onAnswer) return;
    setBusy(true);
    const ok = await onAnswer(answer.trim(), pending.asked_at, keys);
    setBusy(false);
    if (ok) setSent(answer.trim());
  };
  return (
    <>
      <p className="whitespace-pre-line break-words text-base font-semibold leading-snug">{long && !whole ? `${said.slice(0, LONG).trimEnd()}…` : said}
        {long && <button type="button" className="ml-2 text-body font-normal underline underline-offset-2" aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? "Less" : "More"}</button>}</p>
      {sent !== null ? <p className="break-words text-body" role="status">Answered: {sent}</p> : onAnswer && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          {offered.length + read.length > 0 && <div className="flex flex-wrap gap-2" data-choices>
            {offered.map((c) => <Button key={c} size="sm" className="h-auto min-h-8 whitespace-normal border-transparent py-1.5 text-left text-foreground" disabled={busy} onClick={() => void send(c)} type="button">{c}</Button>)}
            {read.map((c) => <Button key={c} size="sm" className="h-auto min-h-8 whitespace-normal border-transparent py-1.5 text-left text-foreground" disabled={busy} onClick={() => setText(c)} type="button">{c}</Button>)}
          </div>}
          <div className="flex items-center gap-2">
            <Input value={text} onChange={(e) => setText(e.target.value)} disabled={busy} aria-label={`Answer ${name}`} placeholder={offered.length ? "Or in your own words" : "Your answer"} fieldSize="sm" className="min-w-0 flex-1 bg-background font-sans text-foreground" />
            <Button type="submit" size="sm" className="shrink-0 border-transparent text-foreground" disabled={busy || !text.trim()}>{busy ? "Sending" : "Send"}</Button>
          </div>
        </form>
      )}
    </>
  );
}
