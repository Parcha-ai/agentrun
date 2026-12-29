/** OpenCode's "length" completes the turn with a cut answer. The run decides what that cut means. */
export type Outcome = { status: "completed" | "interrupted" | "failed"; error?: string; stopReason?: "length"; outputTokens?: number };
export type Evidence<T> = { kind: "unknown" | "absent" } | { kind: "present"; value: T };
type EndEvidence = { error: Evidence<string>; cut: Evidence<Pick<Outcome, "stopReason" | "outputTokens">> };
type TextPart = { id: string; text: string };
export type ReadBack = EndEvidence & { parts: readonly ({ kind: "tool" } | ({ kind: "text" } & TextPart))[] };

export type ReadScope = { readonly id: symbol; readonly signal: AbortSignal };
type Reading = ReadScope & { kind: "reading"; cancel: AbortController; done: Promise<void> };
type Aborting = { kind: "aborting"; accepted: boolean; idle: boolean; confirm: () => void; done: Promise<void> };
type Phase = { kind: "posting" | "accepted" | "owed" | "ended" } | Reading | Aborting;
type Turn = EndEvidence & {
  token: symbol;
  messageID: string;
  phase: Phase;
  busy: boolean;
  idles: number;
  busies: number;
  pendingEnd?: EndEvidence;
  refused?: boolean;
  abortMirrored?: boolean;
  text: Map<string, string>;
  finalText: string;
  end: (outcome: Outcome) => void;
  ended: Promise<Outcome>;
};
export type RoutingTurn = Readonly<Omit<Turn, "phase" | "text" | "end">> & { readonly phase: Readonly<Phase> };

type Event =
  | { kind: "accepted" | "reconnected"; catchUp: () => void }
  | { kind: "refused"; outcome: Outcome; conflict?: () => void }
  | { kind: "finished-answer"; cut: EndEvidence["cut"]; ends?: boolean }
  | { kind: "text" | "delta"; part: TextPart }
  | { kind: "tool" | "busy" | "idle" | "disconnected" | "release" }
  | { kind: "error"; error: EndEvidence["error"] }
  | { kind: "read-start"; run: (read: ReadScope) => Promise<void>; failed: (owned: boolean) => void }
  | { kind: "read-busy" | "read-release"; read: symbol }
  | { kind: "read-back"; read: symbol; recovered?: ReadBack }
  | { kind: "abort"; run: (phase: Readonly<Aborting>, idle: Promise<void>) => Promise<void> }
  | { kind: "abort-mirrored"; saved: boolean }
  | { kind: "finish"; outcome: Outcome };

export const evidenceOf = <T>(value: T | undefined): Evidence<T> => value === undefined ? { kind: "absent" } : { kind: "present", value };

function endOf(turn: Turn, recovered?: EndEvidence): Outcome {
  const streamedCut = turn.cut.kind === "unknown" ? turn.pendingEnd?.cut : turn.cut;
  const cut = recovered && recovered.cut.kind !== "unknown" ? recovered.cut : streamedCut;
  const error = recovered?.error.kind === "present" ? recovered.error.value
    : turn.error.kind === "present" ? turn.error.value
    : turn.pendingEnd?.error.kind === "present" ? turn.pendingEnd.error.value : undefined;
  return error ? { status: "failed", error } : { status: "completed", ...(cut?.kind === "present" ? cut.value : {}) };
}

/** Routes one drive's turn events. A prompt and each of its deferred reads have independent identities. */
export function turnRouting(say: (delta: string) => void) {
  let active: Turn | undefined;
  const current = (): RoutingTurn | undefined => active;
  const ownsRead = (token: symbol, read: symbol) =>
    active?.token === token && active.phase.kind === "reading" && active.phase.id === read && !active.phase.signal.aborted;
  const cancelRead = (turn: Turn) => {
    if (turn.phase.kind === "reading") turn.phase.cancel.abort();
  };
  const finish = (turn: Turn, outcome: Outcome) => {
    cancelRead(turn);
    turn.phase = { kind: "ended" };
    turn.end(outcome);
  };
  const setText = (turn: Turn, { id, text }: TextPart) => {
    turn.text.set(id, text);
    turn.finalText = text;
  };

  function open(messageID: string): RoutingTurn {
    if (active) throw new Error("OpenCode already has an active turn");
    let end!: (outcome: Outcome) => void;
    const ended = new Promise<Outcome>((resolve) => { end = resolve; });
    active = {
      token: Symbol(), messageID, busy: false, idles: 0, busies: 0, phase: { kind: "posting" },
      error: { kind: "unknown" }, cut: { kind: "unknown" }, text: new Map(), finalText: "", end, ended,
    };
    return active;
  }

  function dispatch(token: symbol, event: Event): boolean {
    const turn = active;
    if (!turn || turn.token !== token) return false;
    if (event.kind === "release") {
      cancelRead(turn);
      active = undefined;
      return true;
    }
    if (turn.phase.kind === "ended" || ("read" in event && !ownsRead(token, event.read))) return false;
    switch (event.kind) {
      case "accepted": {
        if (turn.phase.kind === "aborting") {
          turn.phase.accepted = true;
          break;
        }
        if (turn.phase.kind !== "posting" && turn.phase.kind !== "owed") return false;
        const owed = turn.phase.kind === "owed";
        turn.phase = { kind: "accepted" };
        if (owed) event.catchUp();
        else if (turn.pendingEnd) finish(turn, endOf(turn));
        break;
      }
      case "refused":
        if (turn.phase.kind === "aborting") {
          turn.phase.accepted = false;
          break;
        }
        if (turn.phase.kind !== "posting" && turn.phase.kind !== "owed") return false;
        if (event.conflict) event.conflict();
        else {
          turn.refused = true;
          finish(turn, event.outcome);
        }
        break;
      case "reconnected":
        if (turn.phase.kind === "posting") turn.phase = { kind: "owed" };
        else if (turn.phase.kind === "accepted") event.catchUp();
        break;
      case "disconnected":
        if (turn.phase.kind === "reading") {
          cancelRead(turn);
          turn.phase = { kind: "accepted" };
        }
        break;
      case "finished-answer":
        turn.cut = event.cut;
        // The turn's last answer, after an error (OpenCode summed up and went on past a refusal for length): the error is
        // not the end. An answer that calls a tool ends nothing and clears nothing.
        if (event.ends) turn.error = { kind: "absent" };
        break;
      case "text": setText(turn, event.part); break;
      case "delta": {
        const { id, text } = event.part;
        setText(turn, { id, text: (turn.text.get(id) ?? "") + text });
        say(text);
        break;
      }
      case "tool": turn.finalText = ""; break;
      case "busy":
        turn.busy = true;
        turn.busies++;
        turn.pendingEnd = undefined;
        if (turn.phase.kind === "aborting") turn.phase.idle = false;
        break;
      case "idle":
        turn.idles++;
        if (!turn.busy) break;
        turn.pendingEnd = { error: turn.error, cut: turn.cut };
        if (turn.phase.kind === "accepted") finish(turn, endOf(turn));
        if (turn.phase.kind === "aborting" && turn.phase.accepted) {
          turn.phase.idle = true;
          turn.phase.confirm();
        }
        break;
      case "error":
        turn.error = event.error;
        turn.busy = true;
        break;
      case "read-start": {
        if (turn.phase.kind !== "accepted") return false;
        const cancel = new AbortController();
        const read: Reading = { kind: "reading", id: Symbol(), cancel, signal: cancel.signal, done: Promise.resolve() };
        turn.phase = read;
        read.done = event.run(read).catch(() => event.failed(ownsRead(token, read.id)));
        break;
      }
      case "read-busy":
        turn.busy = true;
        turn.pendingEnd = undefined;
        break;
      case "read-back":
        if (event.recovered) for (const part of event.recovered.parts) {
          if (part.kind === "tool") turn.finalText = "";
          else {
            const had = turn.text.get(part.id) ?? "";
            if (part.text.length > had.length && part.text.startsWith(had)) say(part.text.slice(had.length));
            setText(turn, part);
          }
        }
        if (event.recovered || turn.pendingEnd) finish(turn, endOf(turn, event.recovered));
        break;
      case "read-release": turn.phase = { kind: "accepted" }; break;
      case "abort": {
        if (turn.phase.kind === "aborting") return false;
        const accepted = turn.phase.kind === "accepted" || turn.phase.kind === "reading";
        cancelRead(turn);
        let confirm!: () => void;
        const idle = new Promise<void>((resolve) => { confirm = resolve; });
        const phase: Aborting = { kind: "aborting", accepted, idle: false, confirm, done: Promise.resolve() };
        turn.phase = phase;
        phase.done = event.run(phase, idle);
        break;
      }
      case "abort-mirrored": turn.abortMirrored = event.saved; break;
      case "finish": finish(turn, event.outcome); break;
    }
    return true;
  }

  return { current, open, dispatch, ownsRead };
}
