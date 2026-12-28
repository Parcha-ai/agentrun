import { CornerDownLeft } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/field";
import { ClientError } from "@/lib/clientError";
import type { MessageMode } from "@/lib/runState";

// Each of serve's message modes (the contract's table for POST /v2/runs/{id}/messages) in plain words: what the box is
// for, and what sending does. The mode's own name (follow_up, steer, answer) is the API's, never shown.
const MODE: Record<MessageMode, { label: string; placeholder: string; does: string }> = {
  steer: { label: "Steer the run", placeholder: "Steer the run...", does: "The agent reads it when its current step ends." },
  answer: { label: "Answer the question", placeholder: "Answer the question...", does: "Answers what the agent asked; the run goes back to work." },
  follow_up: { label: "Ask a follow-up", placeholder: "Ask a follow-up question...", does: "Continues this run with your message; the same spend cap applies." },
};

/** What a send came to beyond taken (`true`) and failed (`false`): taken as a message after another's answer, or not sent,
 *  in the words the box says. */
export type Sent = void | boolean | { passedOn: true } | { notSent: string };

const PASSED_ON = "Somebody answered first. Your words were passed on.";

/** What the box says of a message naming the question asked at `askedAt` that the server refused because the run is past
 *  it (412); undefined for any other failure. */
export function notSentWords(e: unknown, askedAt: string | undefined): string | undefined {
  if (askedAt === undefined || !(e instanceof ClientError) || e.status !== 412) return undefined;
  const now = e.details?.question_asked_at;
  return typeof now === "string" && now !== askedAt ? "Not sent: the run asks something new. Read it, then send again." : e.message;
}

/** The follow-up box, posting to the same run (`POST /v2/runs/{id}/messages`). Sent is not done: it says "Sent"
 *  until the timeline shows the message. */
/** `purpose`: the box's words where the mode's own don't say what a send does (a message that declines a tool call
 *  waiting on its approval). `question`: the `asked_at` of the question the run shows now. A send names the one shown when
 *  its words were begun, so they never answer a question asked since. */
export function Composer({ mode, question, onSend, sending: sendingProp, sent, purpose }: { mode: MessageMode; question?: string; onSend?: (text: string, askedAt?: string) => Sent | Promise<Sent>; sending?: boolean; sent?: boolean; purpose?: { label: string; placeholder: string; does: string } }) {
  const words = purpose ?? MODE[mode];
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string>();
  const sending = sendingProp || busy;
  const begun = useRef<{ question?: string }>();
  const write = (value: string) => {
    setText(value);
    setSaid(undefined);
    begun.current = value.trim() ? begun.current ?? { question } : undefined;
  };
  // The draft stays until the server takes the message: a send that fails keeps it to send again.
  const send = async () => {
    if (!text.trim() || !onSend || sending) return;
    setBusy(true);
    const result = await onSend(text.trim(), begun.current ? begun.current.question : question);
    setBusy(false);
    const outcome = typeof result === "object" ? result : undefined;
    if (outcome && "notSent" in outcome) {
      // Said once it is read: the next send names the question shown then.
      begun.current = undefined;
      setSaid(outcome.notSent);
    } else if (result !== false) {
      begun.current = undefined;
      setText("");
      setSaid(outcome ? PASSED_ON : undefined);
    }
  };
  return (
    <form className="border bg-card focus-within:border-foreground" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <Textarea bare id="composer" rows={2} value={text} readOnly={sending} aria-busy={sending} onChange={(e) => write(e.target.value)} placeholder={words.placeholder}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
        className="block w-full resize-none px-4 pt-3" />
      <div className="flex items-center justify-between gap-3 px-3 pb-3">
        <span className="min-w-0 text-label text-muted-foreground">
          <label htmlFor="composer" className="font-semibold text-foreground">{words.label}</label> · <span role="status">{said ?? (sent ? "Sent. It appears on the timeline when the run takes it." : words.does)}</span>
        </span>
        <Button type="submit" size="sm" disabled={!text.trim() || !onSend || sending}>
          {sending ? "Sending" : "Send"} <CornerDownLeft aria-hidden />
        </Button>
      </div>
    </form>
  );
}
