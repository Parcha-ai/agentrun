// A run's front (codex-run-front.ts), opened once its session is open, for a run whose harness takes a TUI as a client
// (RUN_ATTACH_CLIS): where it listens, the run's door it gives its clients, its hand-over under the run's claim for the
// attach route, and its close. What differs by harness (its screen, a person's `!command` shell and its row, its
// bounds) is the spec's to say (cli-run-spec.ts).
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { putAgentAttach } from "../agent-attach.js";
import { IDLE_PAUSE_MS, IDLE_PAUSED_WORDS } from "../idle-pause.js";
import { type AttachCli, attachSlot } from "../attach-clis.js";
import type { Claim } from "../store/store.js";
import { HOST_PHASE } from "../timeline/index.js";
import type { AdapterSpecDeps } from "./adapter-run-spec.js";
import { claimLiveAt } from "./adapter-run-spec.js";
import { ATTACH_FIRST_MS, type AttachableSession, type AttachDoor, attachCheck, attachMessage, attachQuestion, attachWrote, CHECK_FAILED, DOOR_FAILED, handedAttachFd, heldDoor, type RunFront, type RunFrontOptions, startRunFront } from "./codex-run-front.js";
import { RUN_ENDED, RUN_PAUSED, SESSION_GONE } from "./codex-front.js";
import { heldOrThrow } from "./held.js";
import { HOLD_TURN, KINDS } from "./journal-kinds.js";
import { entriesOf } from "./loop.js";
import type { HeldRedact } from "./redact.js";
import { startsTurn } from "../store-view.js";
import { cutAhead } from "./run-cut-pool.js";

export interface RunFrontOpen {
  /** The CLI whose TUI the run's session takes (RUN_ATTACH_CLIS): the hand-over's. */
  readonly cli: AttachCli;
  readonly claim: Claim;
  readonly deps: Pick<AdapterSpecDeps, "env" | "sealKey" | "store" | "data" | "serverFacts">;
  /** The run's redactor and the runner's own, as one: a client's words are cut by it before they are written, and every
   *  message a client is sent. */
  readonly redact: (text: string) => string;
  /** `redact`'s two redactors in its order, for the cuts made off the event loop. */
  readonly layers: readonly HeldRedact[];
  /** The values both redactors hold, read as each streamed delta comes (codex-run-front.ts streamScreen). */
  readonly held: () => readonly string[];
  /** Holds values in the run's redactors (the front's token). */
  readonly hold: (values: string[]) => void;
  /** Whether a person's stop or cancel ended the run: its clients are told the run ended (RUN_ENDED), else that the
   *  session stopped and they may attach again (SESSION_GONE). */
  readonly endedByPerson: () => boolean;
  /** Whether the run is parking idle: its clients are told it paused (RUN_PAUSED). */
  readonly pausedIdle: () => boolean;
  /** What differs by harness: its screen, a person's `!command` shell and its row, its bounds, its notice. */
  readonly options: Pick<RunFrontOptions, "screen" | "shell" | "shellRow" | "firstMs" | "graceMs" | "idleMs" | "heldSinceEnd" | "heldAt" | "woken" | "alive" | "backgroundMs" | "notice">;
  readonly log: (line: string) => void;
  /** Whether the run spends on a model key its caller handed it (claim-secrets.ts everHeld), asked at each turn a client sends. */
  readonly ownKey: () => boolean;
  /** Called as a client presses its stop of the turn, before the turn is stopped (AdapterRun.escape). */
  readonly pressed: () => Promise<void>;
  /** A client's stop of one background command (the door's `stopTask`); absent: it is told to ask the agent. */
  readonly stopTask?: (id: string) => Promise<void>;
  /** The names a client is offered after `@` (the door's `files`); absent: it is told the run does not offer them. */
  readonly files?: AttachDoor["files"];
  readonly diff?: AttachDoor["diff"];
}

/** A client's `answers` with each one's `text` and `note` redacted. Anything else in them stays as it came, for the door's
 *  checks to refuse. */
const cutAnswers = (answers: unknown, redact: (text: string) => string): unknown => (!Array.isArray(answers) ? answers : answers.map((one: unknown) => (one === null || typeof one !== "object" || Array.isArray(one) ? one
  : Object.fromEntries(Object.entries(one).map(([key, value]) => [key, (key === "text" || key === "note") && typeof value === "string" ? redact(value) : value])))));

/** The front opened on `session`, a client's stop its `interrupt`: the front (none when its runner handed this process
 *  no listening socket: the run goes on with no front, and holds for no client) and its close, which takes back its
 *  hand-over and tells its clients why. */
export async function openRunFront(session: AttachableSession, interrupt: () => Promise<void>, open: RunFrontOpen): Promise<{ readonly front?: RunFront; close(): Promise<void> }> {
  const { cli, claim, deps, redact, log } = open;
  const sealKey = deps.sealKey;
  const refuseHarnessOff = async (harness: string) => (await import("./harness-loops.js")).refuseHarnessOff(deps, harness);
  // In a run's own process, the listening socket its runner made (run-child-host.ts), which the hand-over names: the
  // process never picks where the server connects. In the runner's own, its live address or loopback.
  const fd = sealKey ? undefined : handedAttachFd(process.env);
  const live = fd === undefined ? await claimLiveAt(deps, claim.runId) : undefined;
  // None handed (its runner could not make one, and said so): the run goes on with no front, as its runner hands none
  // over, so no client attaches and it holds for none.
  if (!sealKey && fd === undefined) {
    log("codex-run-front: no listening socket was handed to this process: the session has no front");
    return { close: async () => {} };
  }
  const opened = await startRunFront({
    session,
    door: {
      // A client's words are cut of what the run holds, as a console message's are, before they are written.
      // The person the server named at the client's attach (caller) is whom the turn is checked for (message-check.ts).
      // The words of the person's own among picked choices are cut as their typed words are.
      submit: (text, id, caller, again, asked, answers) => {
        const cut = cutAnswers(answers, redact);
        return sealKey ? attachMessage(deps.store, sealKey, claim.runId, redact(text), id, refuseHarnessOff, caller, deps.data, deps.env, again === true, open.ownKey(), asked, cut) : heldDoor(() => heldOrThrow("a Codex client's turn").codexAttachMessage(redact(text), id, caller, again === true, open.ownKey(), asked, cut), DOOR_FAILED);
      },
      // The question a Claude client is told while its session is held on it (a Codex hub says its own).
      question: () => (sealKey ? attachQuestion(deps.store, sealKey, claim.runId) : heldOrThrow("a session's question").codexAttachQuestion()),
      // A person's `!command`, held to the checks a turn of theirs is (the message check for the person named at its
      // attach among them), cut as its words would be, before it runs.
      check: (text, caller) => (sealKey ? attachCheck(deps.store, sealKey, claim.runId, redact(text), refuseHarnessOff, caller, deps.data) : heldDoor(() => heldOrThrow("a Codex client's command").codexAttachCheck(redact(text), caller), CHECK_FAILED)),
      wrote: (caller) => (sealKey ? attachWrote(deps.store, sealKey, claim.runId, caller) : heldOrThrow("a Codex client's command").codexAttachWrote(caller)),
      interrupt,
      stopWaiting: (id) => (sealKey ? deps.store.stopWaiting(claim, id) : heldOrThrow("a client's stop of its message").codexAttachStop(id)),
      ...(open.stopTask ? { stopTask: open.stopTask } : {}),
      ...(open.files ? { files: open.files } : {}),
      ...(open.diff ? { diff: open.diff } : {}),
    },
    ...open.options,
    pressed: open.pressed,
    listen: fd !== undefined ? { fd } : { bind: live?.bind ?? "127.0.0.1" },
    redact,
    ahead: (make) => cutAhead(open.layers, make),
    held: open.held,
    log,
  });
  open.hold([opened.token]);
  try {
    const handed = sealKey
      ? await putAgentAttach(deps.store, sealKey, claim, { cli, port: opened.port, token: opened.token, ...(live?.host !== undefined ? { host: live.host } : {}) })
      : await heldOrThrow("a Codex session's hand-over").codexAttachPut(opened.token);
    if (!handed) log("codex-run-front: the claim is stale: no hand-over");
  } catch (error) {
    await opened.close();
    throw error;
  }
  return {
    front: opened,
    close: async () => {
      await (sealKey ? deps.store.agentAttaches.drop(claim, attachSlot(cli)) : heldOrThrow("a Codex session's hand-over").codexAttachDrop()).catch(() => undefined);
      // A person's stop or cancel ends the run: its clients are told so (RUN_ENDED), and leave. A run that paused idle says
      // so (RUN_PAUSED), and they wait for a person before they attach again. Any other close (a pass
      // again, the runner's shutdown, a lost claim) leaves the run to go on: they are told the session stopped, and may
      // attach again.
      await opened.close(open.endedByPerson() ? RUN_ENDED : open.pausedIdle() ? RUN_PAUSED : SESSION_GONE);
    },
  };
}

/** Whether an entry is a run's idle pause. */
const pausesIdle = (entry: { readonly kind: string; readonly data?: unknown }) => entry.kind === HOST_PHASE && (entry.data as { summary?: unknown } | undefined)?.summary === IDLE_PAUSED_WORDS;
/** When the run's hold for its clients began, while it still stands: its newest HOLD_TURN, with no turn, end or idle pause
 *  after it. A claim that takes the run over keeps that hold's clock and its row. */
export const heldSince = (entries: readonly { readonly kind: string; readonly data?: unknown }[]): number | undefined => {
  const hold = entries.findLastIndex((entry) => entry.kind === HOLD_TURN);
  if (hold < 0 || entries.slice(hold + 1).some((entry) => startsTurn(entry.kind) || entry.kind === KINDS.end || pausesIdle(entry))) return undefined;
  const at = (entries[hold]!.data as { at?: unknown } | undefined)?.at;
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
};

/** The idle pause of a run whose session takes clients (idle-pause.ts, `attaches`), a CLI's and pi's alike. `woken`: this
 *  claim woke a paused run. `pausedOnce`: it was paused since its last end. `options`: its front's bounds for both. */
export async function idlePauseOf(deps: Pick<AdapterSpecDeps, "journal">, claim: Claim, run: { readonly checkout?: unknown; readonly summary?: string | null }, attaches: boolean) {
  // A pull request's checkout is removed at every claim's release and fetched anew, so a pause would lose what was edited
  // in it: such a run stays held (idle-pause.ts), for a message left for its next claim too.
  const pauses = run.checkout !== "pull_request";
  const woken = run.summary === IDLE_PAUSED_WORDS;
  // A woken claim writes the pause's words off the row, so one handed back after that leaves the next only the journal's
  // entry of the pause: its front still waits as a woken run's does, and the run pauses, never ends for want of a client.
  // Only a pause since the run's last end: one a message reopened ends with its answer, as any reopened run does.
  // A message can reopen an ended run. Neither a hold nor a pause before that end carries over.
  let pausedOnce = woken;
  let heldSinceEnd = false;
  let heldAt: number | undefined;
  if (attaches && claim.epoch > 1) {
    const journal = deps.journal(claim);
    if (await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) {
      const entries = await entriesOf(journal, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
      const end = entries.findLastIndex((entry) => entry.kind === KINDS.end);
      pausedOnce ||= pauses && entries.findLastIndex(pausesIdle) > end;
      heldSinceEnd = entries.findLastIndex((entry) => entry.kind === HOLD_TURN) > end;
      heldAt = heldSince(entries);
    }
  }
  return {
    pauses,
    woken,
    pausedOnce,
    options: (bounds?: { readonly attachIdleMs?: number; readonly attachFirstMs?: number }) => ({
      heldSinceEnd,
      ...(heldAt !== undefined ? { heldAt } : {}),
      ...(pauses ? { idleMs: bounds?.attachIdleMs ?? IDLE_PAUSE_MS } : {}),
      ...(pausedOnce ? { woken: true, firstMs: bounds?.attachFirstMs ?? ATTACH_FIRST_MS } : {}),
    }),
  };
}
