// AgentRun's own (not copied): how a process harness settles a turn its session left open.
import { abortedOutcome, type Drive, pendingSubmissions, SessionHalt } from "../kernel/index.js";
import { NativeJournal } from "./journal.js";
import { lastStop, openTurn, stoppedOpen } from "./records.js";

/** How a settle treats the open turn's prompts beyond those still pending. */
export interface SettleOptions {
  /** Placed prompts and follow-ups the harness's CLI never recorded (its own record, as the session keeps it): carried,
   *  as a pending one is. */
  readonly unsent?: readonly string[];
  /** The submission of a host's own prompt (`AdapterSession.settleOpenTurn`'s `opening`): withdrawn
   *  while pending, never carried, leaving other prompts alone. */
  readonly host?: string;
  /** The host sends these again, each as a turn of its own: they leave this one. Every other message of the turn that its
   *  harness never had, a steer too, is then carried (`AdapterSession.settleOpenTurn`'s `givenBack`). */
  readonly givenBack?: readonly string[];
  /** Leaves the steers still pending: the session goes on, and they are its next turn's (`settleUnread`).
   *  Explicitly false when the host returns them to its own queue, even with a named opening. */
  readonly keepSteers?: boolean;
  /** A person stopped the turn: its end says so, and how many messages it held (`lastStop`). */
  readonly stopped?: boolean;
  /** A call of the stopped turn had no result yet: its own says that it was stopped. */
  readonly inCall?: boolean;
}

/**
 * Records the session's open turn as ended in its transcript, the record a turn that ends writes (so `openTurn` finds
 * none, and the next turn carries no recovery note for it), and runs nothing. Input the turn never placed (a stop that
 * landed before the harness took its prompt) is withdrawn first, so no later open finds it pending and nothing of it
 * runs on its own; a prompt or follow-up is withdrawn with `carry`, so its text stays in the conversation, carried into
 * the next one (the kernel's pendingSubmissions). A steer is not carried. So is a placed one its harness never sent
 * (`unsent`: the adapter reads its CLI's own record), and a host's prompt (`host`) is dropped instead. It is the write behind
 * `AdapterSession.settleOpenTurn()` for a turn the person stopped, which is never resumed. The adapter checks that a
 * turn is open. The end is the kernel's for the session's own stop (`abortedOutcome` of its `SessionHalt`), the one
 * path an interrupted turn's end takes, though the turn never ran in this process.
 */
export async function settleTurn(drive: Drive, options: SettleOptions = {}): Promise<void> {
  const state = drive.state();
  // A turn that gave its CLI no message leaves the conversation as the one before it did.
  const given = new Set(openTurn(state)?.placed.filter((id) => !options.unsent?.includes(id))).size;
  const stop = !given ? lastStop(state) : options.stopped ? { stopped: given, ...(options.inCall ? { inCall: true as const } : {}) } : {};
  // A placed prompt or follow-up its CLI never recorded (the stop landed between its placement and the CLI's record of
  // it) is carried too, first, as it came first. It stays placed, so nothing sends it on its own. A host's is not.
  for (const id of options.unsent ?? []) {
    const submission = state.submissions.find((s) => s.id === id);
    if (id === options.host || !state.placed.has(id) || options.givenBack?.includes(id)) continue;
    if (submission?.kind !== "prompt" && submission?.kind !== "followUp" && !(options.givenBack && submission?.kind === "steer")) continue;
    await drive.submit({ id: `withdraw:${id}`, kind: "withdraw", target: id, carry: true, unsent: true });
  }
  const pending = pendingSubmissions(drive.state()).filter((s) => {
    if (s.kind === "steer" && options.keepSteers !== undefined) return !options.keepSteers;
    return options.host === undefined || s.id === options.host;
  });
  for (const submission of pending) {
    // A prompt or follow-up the person stopped stays in the conversation: its text is carried into the next one
    // (pendingSubmissions). A stopped steer is dropped, and so is a host's prompt: one that never ran is not sent.
    const carry = (options.givenBack ? !options.givenBack.includes(submission.id) : submission.kind !== "steer") && submission.id !== options.host;
    await drive.submit({ id: `withdraw:${submission.id}`, kind: "withdraw", target: submission.id, ...(carry ? { carry: true as const } : {}) });
  }
  const { status, error } = abortedOutcome(AbortSignal.abort(new SessionHalt("interrupted")));
  const journal = new NativeJournal(drive);
  journal.message({ type: "turn", status, ...(error === undefined ? {} : { error }), ...stop });
  await journal.flush();
}

/**
 * Withdraws the messages of `ids`, which a client stopped before the model read them: each is no turn any more, and its
 * words are carried into the next prompt, unless `unquoted`. The turn stays open, for that prompt to go on in. `unsent`:
 * the placed ones its CLI never recorded.
 */
export async function withdrawStopped(drive: Drive, ids: readonly string[], unsent: readonly string[], options: { readonly unquoted?: boolean } = {}): Promise<void> {
  for (const id of ids) {
    const placed = drive.state().placed.has(id);
    if (placed && !unsent.includes(id)) continue;
    await drive.submit({ id: `withdraw:${id}`, kind: "withdraw", target: id, carry: true, ...(placed ? { unsent: true as const } : {}), ...(options.unquoted ? { unquoted: true as const } : {}) });
  }
}

/**
 * Settles the turn a person stopped before its harness had their message, in a session that goes on: nothing of it is to
 * be resumed, so what comes next must not send the message as a turn. Its words are carried into the next prompt, as
 * `settleTurn` carries them. False, and nothing of it settled, for a turn whose message the harness had, or that lost a steer
 * its CLI was handed (`unsent`): that turn stays open, for the next message to go on in, and its log says a person
 * stopped it (`stoppedOpen`). `sentStays`: so does one whose every message was sent, though another waits: for a harness
 * whose next conversation may hold nothing of the turn, which is then told of it with the message that waits.
 */
export async function settleUnread(drive: Drive, unsent: readonly string[], options: { readonly sentStays?: boolean } = {}): Promise<boolean> {
  const state = drive.state();
  const steer = (id: string) => state.submissions.find((s) => s.id === id)?.kind === "steer";
  const stays = options.sentStays === true && unsent.length === 0 && (openTurn(state)?.placed.length ?? 0) > 0;
  if (stays || unsent.some(steer) || ![...unsent, ...pendingSubmissions(state).map((s) => s.id)].some((id) => !steer(id))) {
    // With no turn open (a steer alone waits) there is none to mark: the entry would open an empty one.
    if (openTurn(state) && stoppedOpen(state) === undefined) {
      const journal = new NativeJournal(drive);
      journal.message({ type: "stopped" });
      await journal.flush();
    }
    return false;
  }
  await settleTurn(drive, { unsent, keepSteers: true });
  return true;
}
